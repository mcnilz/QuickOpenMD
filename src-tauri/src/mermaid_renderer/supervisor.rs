use super::{
    DiagramRequest, Failure, MAX_REPLY_BYTES, MAX_SOURCE_BYTES, Reply, platform, validate_reply,
};
use std::{
    env, fs, io,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdout},
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const MEMORY_LIMIT: usize = 768 * 1024 * 1024;
const DEADLINE: Duration = Duration::from_secs(10);
const POLL_DELAY: Duration = Duration::from_millis(25);
const SAMPLE_INTERVAL: Duration = Duration::from_millis(500);
const MIB: u64 = 1024 * 1024;

pub(super) fn render(
    request: DiagramRequest,
    cancelled: impl Fn() -> bool,
    pressure: &mut Pressure,
) -> Reply {
    if request.source.len() > MAX_SOURCE_BYTES {
        return Reply::Error(Failure::Size);
    }
    if cancelled() {
        return Reply::Error(Failure::Interrupted);
    }
    pressure.observe(None);
    if pressure.paused {
        return Reply::Deferred(true);
    }
    match run(request, cancelled, pressure, DEADLINE, MEMORY_LIMIT, "") {
        Ok(reply) => reply,
        Err(error) => {
            #[cfg(debug_assertions)]
            eprintln!("Mermaid supervisor: {error}");
            let _ = error;
            Reply::Error(Failure::Unavailable)
        }
    }
}

#[cfg(debug_assertions)]
pub(super) enum Probe {
    Render,
    Interrupt,
    Timeout,
    Memory,
    Crash,
    InvalidOutput,
    Boundary,
}

#[cfg(debug_assertions)]
impl Probe {
    pub(super) fn from_flag(flag: &str) -> Option<Self> {
        Some(match flag.strip_prefix("--probe-mermaid-")? {
            "renderer" => Self::Render,
            "interrupt" => Self::Interrupt,
            "timeout" => Self::Timeout,
            "memory" => Self::Memory,
            "crash" => Self::Crash,
            "invalid-output" => Self::InvalidOutput,
            "boundary" => Self::Boundary,
            _ => return None,
        })
    }
}

#[cfg(debug_assertions)]
pub(super) fn probe(request: DiagramRequest, mode: Probe) -> Reply {
    let mut pressure = Pressure::default();
    let started = Instant::now();
    match mode {
        Probe::Interrupt => render(
            request,
            || started.elapsed() >= Duration::from_millis(250),
            &mut pressure,
        ),
        Probe::Timeout => run(
            request,
            || false,
            &mut pressure,
            Duration::from_secs(3),
            MEMORY_LIMIT,
            "stall",
        )
        .unwrap_or(Reply::Error(Failure::Unavailable)),
        Probe::Memory => run(
            request,
            || false,
            &mut pressure,
            DEADLINE,
            384 * MIB as usize,
            "memory",
        )
        .unwrap_or(Reply::Error(Failure::Unavailable)),
        Probe::Crash => run(
            request,
            || false,
            &mut pressure,
            DEADLINE,
            MEMORY_LIMIT,
            "crash",
        )
        .unwrap_or(Reply::Error(Failure::Unavailable)),
        Probe::InvalidOutput => run(
            request,
            || false,
            &mut pressure,
            DEADLINE,
            MEMORY_LIMIT,
            "invalid-output",
        )
        .unwrap_or(Reply::Error(Failure::Unavailable)),
        Probe::Boundary => run(
            request,
            || false,
            &mut pressure,
            DEADLINE,
            MEMORY_LIMIT,
            "boundary",
        )
        .unwrap_or(Reply::Error(Failure::Unavailable)),
        Probe::Render => render(request, || false, &mut pressure),
    }
}

fn run(
    request: DiagramRequest,
    cancelled: impl Fn() -> bool,
    pressure: &mut Pressure,
    budget: Duration,
    memory: usize,
    probe: &str,
) -> io::Result<Reply> {
    let deadline = Instant::now() + budget;
    let profile = Profile::new()?;
    let executable = env::current_exe()?;
    let (child, group) = platform::Group::launch(&executable, &profile.0, memory, budget, probe)?;
    let mut process = RenderProcess { child, group };
    let mut input = process
        .child
        .stdin
        .take()
        .ok_or_else(|| io::Error::other("Missing renderer input"))?;
    let output = process
        .child
        .stdout
        .take()
        .ok_or_else(|| io::Error::other("Missing renderer output"))?;
    let (messages, receive) = mpsc::sync_channel(2);
    thread::spawn(move || read_output(output, messages));

    input.write_all(&[1])?;
    let mut input = Some(input);
    let mut baseline = None;
    loop {
        if cancelled() {
            return Ok(Reply::Error(Failure::Interrupted));
        }
        if process.group.memory_exhausted() {
            return Ok(Reply::Error(Failure::Memory));
        }
        if Instant::now() >= deadline {
            return Ok(Reply::Error(Failure::Timeout));
        }
        if pressure.sample_due() {
            let usage =
                baseline.and_then(|idle| process.group.usage().map(|current| current.above(idle)));
            pressure.observe(usage);
        }
        match receive.recv_timeout(POLL_DELAY) {
            Ok(message) => {
                if cancelled() {
                    return Ok(Reply::Error(Failure::Interrupted));
                }
                if Instant::now() >= deadline {
                    return Ok(Reply::Error(Failure::Timeout));
                }
                if let Some(mut input) = input.take() {
                    process.group.verify(&message)?;
                    baseline = process.group.usage();
                    let mut payload = serde_json::to_vec(&request)?;
                    payload.push(b'\n');
                    // A hung child can leave its input pipe full. The supervisor must remain free to kill it.
                    thread::spawn(move || {
                        let _ = input.write_all(&payload);
                    });
                } else {
                    if process.group.memory_exhausted() {
                        return Ok(Reply::Error(Failure::Memory));
                    }
                    if let Some((idle, used)) = baseline.zip(process.group.usage()) {
                        trace_usage(used.above(idle));
                    }
                    return Ok(validate_reply(&message));
                }
            }
            Err(error)
                if error == mpsc::RecvTimeoutError::Disconnected
                    || process.child.try_wait()?.is_some() =>
            {
                return Ok(Reply::Error(if process.group.exited_for_memory() {
                    Failure::Memory
                } else {
                    Failure::Unavailable
                }));
            }
            Err(_) => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_cpu_spike_does_not_pause_and_sustained_pressure_requires_recovery() {
        let mut pressure = Pressure::default();
        let mut previous = SystemUsage {
            cpu_total: 0,
            cpu_idle: 0,
            memory_total: 4096 * MIB,
            memory_available: 2048 * MIB,
        };
        let mut sample = |idle| {
            let current = SystemUsage {
                cpu_total: previous.cpu_total + 100,
                cpu_idle: previous.cpu_idle + idle,
                ..previous
            };
            pressure.evaluate(Some(current), Some(previous), None);
            previous = current;
            pressure.paused
        };

        for (idle, paused) in [
            (7, false),
            (45, false),
            (8, false),
            (8, false),
            (9, true),
            (20, true),
            (50, true),
            (25, true),
            (40, true),
            (41, false),
        ] {
            assert_eq!(sample(idle), paused);
        }
    }

    #[test]
    fn renderer_growth_and_low_system_memory_are_independent_pressure_signals() {
        let mut pressure = Pressure::default();
        let system = SystemUsage {
            cpu_total: 0,
            cpu_idle: 0,
            memory_total: 4096 * MIB,
            memory_available: 2048 * MIB,
        };
        let large_renderer = RenderUsage {
            cpu: Duration::ZERO,
            memory: 625 * MIB,
            growth: 160 * MIB,
        };
        for _ in 0..3 {
            pressure.evaluate(Some(system), None, Some(large_renderer));
        }
        assert!(pressure.paused);

        let low_system = SystemUsage {
            memory_available: 600 * MIB,
            ..system
        };
        for _ in 0..3 {
            pressure.evaluate(Some(low_system), None, None);
        }
        assert!(pressure.paused);

        let next = SystemUsage {
            cpu_total: 100,
            cpu_idle: 60,
            ..system
        };
        let later = SystemUsage {
            cpu_total: 200,
            cpu_idle: 120,
            ..system
        };
        pressure.evaluate(Some(next), Some(system), None);
        assert!(pressure.paused);
        pressure.evaluate(None, Some(next), None);
        pressure.evaluate(None, None, None);
        assert!(pressure.paused);
        pressure.evaluate(Some(next), Some(system), None);
        pressure.evaluate(Some(later), Some(next), None);
        assert!(!pressure.paused);
    }
}

#[derive(Clone, Copy)]
pub(super) struct GroupUsage {
    pub cpu: Duration,
    pub memory: u64,
}

#[derive(Clone, Copy)]
struct RenderUsage {
    cpu: Duration,
    memory: u64,
    growth: u64,
}

impl GroupUsage {
    fn above(self, baseline: Self) -> RenderUsage {
        RenderUsage {
            cpu: self.cpu.saturating_sub(baseline.cpu),
            memory: self.memory,
            growth: self.memory.saturating_sub(baseline.memory),
        }
    }
}

#[derive(Clone, Copy)]
pub(super) struct SystemUsage {
    pub cpu_total: u64,
    pub cpu_idle: u64,
    pub memory_total: u64,
    pub memory_available: u64,
}

#[derive(Default)]
pub(super) struct Pressure {
    previous: Option<SystemUsage>,
    last_sample: Option<Instant>,
    consecutive: u8,
    paused: bool,
}

impl Pressure {
    fn sample_due(&self) -> bool {
        self.last_sample
            .is_none_or(|last| last.elapsed() >= SAMPLE_INTERVAL)
    }

    fn observe(&mut self, renderer: Option<RenderUsage>) {
        if !self.sample_due() {
            return;
        }
        let host = platform::system_usage();
        let last = self.last_sample.replace(Instant::now());
        if last.is_some_and(|last| last.elapsed() >= SAMPLE_INTERVAL * 3) {
            self.consecutive = 0;
            self.previous = None;
        }
        let previous = self.previous;
        self.previous = host;
        self.evaluate(host, previous, renderer);
        if let Some(renderer) = renderer {
            trace_usage(renderer);
        }
    }

    fn evaluate(
        &mut self,
        host: Option<SystemUsage>,
        previous: Option<SystemUsage>,
        renderer: Option<RenderUsage>,
    ) {
        let cpu_busy = host.zip(previous).and_then(|(current, previous)| {
            let total = current.cpu_total.saturating_sub(previous.cpu_total);
            let idle = current.cpu_idle.saturating_sub(previous.cpu_idle);
            (total > 0).then(|| total.saturating_sub(idle) * 100 / total)
        });
        let busy_cpu = cpu_busy.is_some_and(|busy| busy >= if self.paused { 70 } else { 85 });
        let low_memory = host.is_some_and(|system| {
            let limit = if self.paused {
                (768 * MIB).max(system.memory_total * 12 / 100)
            } else {
                (512 * MIB).max(system.memory_total * 8 / 100)
            };
            system.memory_available < limit
        });
        let large_renderer = renderer.is_some_and(|usage| {
            usage.memory >= MEMORY_LIMIT as u64 * 3 / 4 && usage.growth >= 128 * MIB
        });
        if !busy_cpu
            && !low_memory
            && !large_renderer
            && (host.is_none() || self.paused && cpu_busy.is_none())
        {
            self.consecutive = 0;
            return;
        }
        if (busy_cpu || low_memory || large_renderer) == self.paused {
            self.consecutive = 0;
        } else {
            self.consecutive += 1;
            if self.consecutive >= if self.paused { 2 } else { 3 } {
                self.paused = !self.paused;
                self.consecutive = 0;
                trace(format_args!("queue paused: {}", self.paused));
            }
        }
    }
}

fn trace_usage(renderer: RenderUsage) {
    trace(format_args!(
        "job CPU {:?}, group memory {} MiB, growth {} MiB",
        renderer.cpu,
        renderer.memory / MIB,
        renderer.growth / MIB
    ));
}

pub(super) fn trace(message: std::fmt::Arguments<'_>) {
    if cfg!(debug_assertions) && env::var_os("QUICKOPENMD_TRACE_RENDERER").is_some() {
        eprintln!("Mermaid renderer: {message}");
    }
}

fn read_output(output: ChildStdout, messages: mpsc::SyncSender<Vec<u8>>) {
    let mut output = BufReader::new(output);
    for limit in [4096, MAX_REPLY_BYTES + 1] {
        let mut line = Vec::new();
        match output.by_ref().take(limit).read_until(b'\n', &mut line) {
            Ok(size) if size > 0 => {
                if messages.send(line).is_err() {
                    break;
                }
            }
            _ => break,
        }
    }
}

struct RenderProcess {
    child: Child,
    group: platform::Group,
}

impl Drop for RenderProcess {
    fn drop(&mut self) {
        self.group.terminate();
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

struct Profile(PathBuf);

impl Profile {
    fn new() -> io::Result<Self> {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let sequence = NEXT.fetch_add(1, Ordering::Relaxed);
        let time = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let profile = env::temp_dir().join(format!(
            "quickopenmd-mermaid-{}-{time:x}-{sequence:x}",
            std::process::id()
        ));
        fs::create_dir(&profile)?;
        Ok(Self(profile))
    }
}

impl Drop for Profile {
    fn drop(&mut self) {
        fn cleanup(path: &Path) -> bool {
            fs::remove_dir_all(path).is_ok_and(|_| true) || !path.exists()
        }
        if !cleanup(&self.0) {
            let path = self.0.clone();
            // WebView2 processes may still be releasing handles after termination.
            thread::spawn(move || {
                for _ in 0..10 {
                    thread::sleep(Duration::from_millis(100));
                    if cleanup(&path) {
                        break;
                    }
                }
            });
        }
    }
}

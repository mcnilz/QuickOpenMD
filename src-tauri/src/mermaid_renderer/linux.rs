use super::supervisor::{GroupUsage, SystemUsage, trace};
use std::{
    fs, io,
    path::{Component, Path, PathBuf},
    process::{Child, Command, Stdio},
    time::Duration,
};
use tauri::{Url, WebviewWindow};

pub(super) struct Group {
    unit: String,
    directory: Option<PathBuf>,
    memory: usize,
}

impl Group {
    pub(super) fn launch(
        executable: &Path,
        profile: &Path,
        memory: usize,
        deadline: Duration,
        probe: &str,
    ) -> io::Result<(Child, Self)> {
        let unit = format!("{}.scope", profile.file_name().unwrap().to_string_lossy());
        let child = Command::new("systemd-run")
            .args(["--user", "--scope", "--quiet", "--unit", &unit])
            .arg(format!("--property=MemoryMax={memory}"))
            .arg(format!(
                "--property=RuntimeMaxSec={}s",
                deadline.as_secs() + 2
            ))
            .args([
                "--property=MemorySwapMax=0",
                "--property=OOMPolicy=kill",
                "--property=TasksMax=128",
                "--",
            ])
            .arg(executable)
            .arg("--mermaid-renderer-child")
            .arg(profile)
            .env_remove("WEBKIT_INSPECTOR_HTTP_SERVER")
            .env("QUICKOPENMD_RENDERER_PROBE", probe)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        Ok((
            child,
            Self {
                unit,
                directory: None,
                memory,
            },
        ))
    }

    pub(super) fn verify(&mut self, message: &[u8]) -> io::Result<()> {
        let group: String = serde_json::from_slice(message)?;
        let group = Path::new(&group);
        let relative = group.strip_prefix("/").map_err(io::Error::other)?;
        if relative
            .file_name()
            .is_none_or(|name| name != self.unit.as_str())
            || !relative
                .components()
                .all(|part| matches!(part, Component::Normal(_)))
        {
            return Err(io::Error::other("Renderer is outside its assigned cgroup"));
        }
        let directory = Path::new("/sys/fs/cgroup").join(relative);
        if fs::read_to_string(directory.join("memory.max"))?
            .trim()
            .parse::<usize>()
            .ok()
            != Some(self.memory)
            || fs::read_to_string(directory.join("memory.swap.max"))?.trim() != "0"
            || fs::read_to_string(directory.join("memory.oom.group"))?.trim() != "1"
        {
            return Err(io::Error::other(
                "Renderer cgroup limits could not be verified",
            ));
        }
        fs::OpenOptions::new()
            .write(true)
            .open(directory.join("cgroup.kill"))?;
        trace(format_args!(
            "cgroup {} has PIDs {}",
            directory.display(),
            fs::read_to_string(directory.join("cgroup.procs"))?
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(", ")
        ));
        self.directory = Some(directory);
        Ok(())
    }

    pub(super) fn exited_for_memory(&self) -> bool {
        let in_cgroup = self.memory_exhausted();
        let unit = self.unit.clone();
        let (send, receive) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let result = Command::new("systemctl")
                .args(["--user", "show", "--property=Result", "--value", &unit])
                .stderr(Stdio::null())
                .output()
                .ok();
            let _ = send.send(result.is_some_and(|output| output.stdout == b"oom-kill\n"));
            reset_failed_scope(&unit);
        });
        in_cgroup
            || receive
                .recv_timeout(Duration::from_millis(100))
                .unwrap_or(false)
    }

    pub(super) fn usage(&self) -> Option<GroupUsage> {
        let path = self.directory.as_ref()?;
        let cpu = fs::read_to_string(path.join("cpu.stat")).ok()?;
        let micros = cpu
            .lines()
            .find_map(|line| line.strip_prefix("usage_usec "))?
            .parse()
            .ok()?;
        let memory = fs::read_to_string(path.join("memory.current"))
            .ok()?
            .trim()
            .parse()
            .ok()?;
        Some(GroupUsage {
            cpu: Duration::from_micros(micros),
            memory,
        })
    }

    pub(super) fn memory_exhausted(&self) -> bool {
        let exhausted = self
            .directory
            .as_ref()
            .and_then(|directory| fs::read_to_string(directory.join("memory.events")).ok())
            .is_some_and(|events| {
                events.lines().any(|line| {
                    line.strip_prefix("oom_kill ")
                        .is_some_and(|value| value != "0")
                })
            });
        if exhausted {
            let unit = self.unit.clone();
            std::thread::spawn(move || reset_failed_scope(&unit));
        }
        exhausted
    }

    pub(super) fn terminate(&self) {
        if self
            .directory
            .as_ref()
            .is_some_and(|directory| fs::write(directory.join("cgroup.kill"), b"1").is_ok())
        {
            return;
        }
        // The helper may be stopped before it can report the scope's cgroup path.
        let unit = self.unit.clone();
        std::thread::spawn(move || {
            let _ = Command::new("systemctl")
                .args(["--user", "kill", "--signal=KILL", &unit])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        });
    }
}

fn reset_failed_scope(unit: &str) {
    let _ = Command::new("systemctl")
        .args(["--user", "reset-failed", unit])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

pub(super) fn system_usage() -> Option<SystemUsage> {
    let cpu = fs::read_to_string("/proc/stat").ok()?;
    let mut ticks = [0u64; 8];
    for (tick, value) in ticks
        .iter_mut()
        .zip(cpu.lines().next()?.split_whitespace().skip(1))
    {
        *tick = value.parse().ok()?;
    }
    let memory = fs::read_to_string("/proc/meminfo").ok()?;
    let memory_bytes = |field: &str| {
        let kb = memory
            .lines()
            .find_map(|line| line.strip_prefix(field))?
            .split_whitespace()
            .next()?;
        Some(kb.parse::<u64>().ok()? * 1024)
    };
    Some(SystemUsage {
        cpu_total: ticks.iter().sum(),
        cpu_idle: ticks[3] + ticks[4],
        memory_total: memory_bytes("MemTotal:")?,
        memory_available: memory_bytes("MemAvailable:")?,
    })
}

pub(super) fn prepare_webview(_window: &WebviewWindow, _page: &Url) -> io::Result<String> {
    let groups = fs::read_to_string("/proc/self/cgroup")?;
    groups
        .lines()
        .find_map(|group| group.strip_prefix("0::"))
        .map(str::to_owned)
        .ok_or_else(|| io::Error::other("Renderer has no cgroup v2 scope"))
}

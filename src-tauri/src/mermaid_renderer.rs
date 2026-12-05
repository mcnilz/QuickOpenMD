#[cfg(target_os = "linux")]
#[path = "mermaid_renderer/linux.rs"]
mod platform;
#[cfg(windows)]
#[path = "mermaid_renderer/windows.rs"]
mod platform;
#[path = "mermaid_renderer/supervisor.rs"]
mod supervisor;

use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    env, io,
    io::{BufRead, Read, Write},
    net::{Ipv4Addr, TcpListener},
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU32, Ordering},
    },
    time::Duration,
};
use tauri::{Manager, Url, WebviewUrl, WebviewWindowBuilder, webview::NewWindowResponse};

const MAX_SOURCE_BYTES: usize = 64 * 1024;
const MAX_REQUEST_BYTES: u64 = 512 * 1024;
const MAX_SVG_BYTES: usize = 2 * 1024 * 1024;
const MAX_REPLY_BYTES: u64 = 4 * 1024 * 1024;
const MAX_DIMENSION: u32 = 16_384;
const RENDERER_PAGE: &str = "mermaid-renderer.html";
const CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; \
    connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DiagramRequest {
    source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    layout: Option<Layout>,
    #[serde(skip_serializing_if = "Option::is_none")]
    edge_routing: Option<EdgeRouting>,
    #[serde(skip_serializing_if = "Option::is_none")]
    curve: Option<Curve>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
enum Layout {
    Elk,
    Dagre,
    Layered,
    CompactElk,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum EdgeRouting {
    Rounded,
    Curved,
    Stepped,
    Straight,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum Curve {
    Basis,
    Linear,
    Step,
    StepBefore,
    StepAfter,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Image {
    svg: String,
    width: u32,
    height: u32,
    description: String,
    labels: String,
    diagram_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    document_layout: Option<String>,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Failure {
    Invalid,
    Size,
    Timeout,
    Memory,
    Unavailable,
    Interrupted,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Reply {
    Image(Image),
    Error(Failure),
    Deferred(bool),
}

#[derive(Default)]
pub(crate) struct DiagramJobs {
    serial: Arc<Mutex<supervisor::Pressure>>,
    windows: Mutex<HashMap<String, Arc<AtomicU32>>>,
}

impl DiagramJobs {
    fn for_window(&self, label: &str) -> Arc<AtomicU32> {
        self.windows
            .lock()
            .unwrap()
            .entry(label.into())
            .or_default()
            .clone()
    }

    pub(crate) fn close(&self, label: &str) {
        if let Some(window) = self.windows.lock().unwrap().remove(label) {
            window.store(u32::MAX, Ordering::Relaxed);
        }
    }
}

#[tauri::command]
pub(crate) async fn render_mermaid(
    window: tauri::WebviewWindow,
    jobs: tauri::State<'_, DiagramJobs>,
    job: u32,
    request: DiagramRequest,
) -> Result<Reply, ()> {
    let cancelled_before = jobs.for_window(window.label());
    let serial = jobs.serial.clone();
    Ok(tauri::async_runtime::spawn_blocking(move || {
        let cancelled = || cancelled_before.load(Ordering::Relaxed) >= job;
        let mut pressure = serial.lock().unwrap();
        supervisor::render(request, cancelled, &mut pressure)
    })
    .await
    .unwrap_or(Reply::Error(Failure::Unavailable)))
}

#[tauri::command]
pub(crate) fn cancel_mermaid(
    window: tauri::WebviewWindow,
    jobs: tauri::State<'_, DiagramJobs>,
    job: u32,
) {
    jobs.for_window(window.label())
        .fetch_max(job, Ordering::Relaxed);
}

fn validate_reply(payload: &[u8]) -> Reply {
    if payload.len() as u64 > MAX_REPLY_BYTES {
        return Reply::Error(Failure::Size);
    }
    match serde_json::from_slice::<Reply>(payload) {
        Ok(Reply::Image(image)) => {
            if image.svg.len() > MAX_SVG_BYTES
                || !(1..=MAX_DIMENSION).contains(&image.width)
                || !(1..=MAX_DIMENSION).contains(&image.height)
            {
                Reply::Error(Failure::Size)
            } else if !image.svg.starts_with("<svg ") || image.description.is_empty() {
                Reply::Error(Failure::Invalid)
            } else {
                Reply::Image(image)
            }
        }
        Ok(Reply::Error(error)) => Reply::Error(error),
        Ok(Reply::Deferred(_)) | Err(_) => Reply::Error(Failure::Invalid),
    }
}

pub(crate) fn handle_process_mode() -> bool {
    let mut args = env::args_os().skip(1);
    match args.next().as_deref().and_then(|mode| mode.to_str()) {
        Some("--mermaid-renderer-child") => {
            if let Some(profile) = args.next()
                && let Err(error) = run_child(profile.into())
            {
                eprintln!("Mermaid renderer: {error}");
            }
            true
        }
        #[cfg(debug_assertions)]
        Some(flag) => {
            let Some(probe) = supervisor::Probe::from_flag(flag) else {
                return false;
            };
            let source = args
                .next()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned();
            let request = DiagramRequest {
                source,
                layout: None,
                edge_routing: None,
                curve: None,
            };
            let outcome = supervisor::probe(request, probe);
            write_line(&outcome).expect("write renderer probe result");
            true
        }
        _ => false,
    }
}

fn write_line(value: &impl Serialize) -> io::Result<()> {
    let mut stdout = io::stdout().lock();
    serde_json::to_writer(&mut stdout, value)?;
    stdout.write_all(b"\n")?;
    stdout.flush()
}

fn run_child(profile: PathBuf) -> Result<(), Box<dyn std::error::Error>> {
    // The supervisor releases this gate after installing the operating system limits.
    let mut gate = [0];
    io::stdin().read_exact(&mut gate)?;
    if gate != [1] {
        return Err(io::Error::other("Missing renderer start signal").into());
    }

    let render_url = Url::parse(if cfg!(windows) {
        "http://mermaid.localhost/mermaid-renderer.html"
    } else {
        "mermaid://localhost/mermaid-renderer.html"
    })?;
    let page_url = render_url.clone();
    let proxy = offline_proxy()?;
    #[cfg(debug_assertions)]
    let testing_boundary = env::var("QUICKOPENMD_RENDERER_PROBE").as_deref() == Ok("boundary");
    let app = tauri::Builder::default()
        .invoke_system("")
        .register_uri_scheme_protocol("mermaid", move |ctx, incoming| {
            use tauri::http::{Method, Response, StatusCode};
            let response = Response::builder()
                .header("Content-Security-Policy", CSP)
                .header("X-Content-Type-Options", "nosniff")
                .header("X-DNS-Prefetch-Control", "off")
                .header("Cache-Control", "no-store");
            let path = incoming.uri().path().trim_start_matches('/');
            #[cfg(debug_assertions)]
            if testing_boundary && incoming.method() == Method::GET {
                match path {
                    RENDERER_PAGE => return response
                        .header("Content-Type", "text/html")
                        .body(
                            b"<!doctype html><script type=module src=/boundary-probe.js></script>"
                                .to_vec(),
                        )
                        .unwrap(),
                    "boundary-probe.js" => {
                        return response
                            .header("Content-Type", "text/javascript")
                            .body(include_bytes!("mermaid_renderer/boundary_probe.js").to_vec())
                            .unwrap();
                    }
                    _ => {}
                }
            }
            match (incoming.method(), path) {
                (&Method::GET, "request") => {
                    if let Some(bytes) = ctx
                        .app_handle()
                        .state::<RendererInput>()
                        .0
                        .lock()
                        .unwrap()
                        .take()
                    {
                        let response = response.header("Content-Type", "application/json");
                        #[cfg(target_os = "linux")]
                        let response = response.header("QuickOpenMD-Svg-Labels", "true");
                        return response.body(bytes).unwrap();
                    }
                }
                (&Method::POST, "result") => {
                    let reply = validate_reply(incoming.body());
                    if write_line(&reply).is_err() {
                        ctx.app_handle().exit(1);
                    }
                    return response
                        .status(StatusCode::NO_CONTENT)
                        .body(Vec::new())
                        .unwrap();
                }
                (&Method::GET, path) if is_renderer_asset(path) => {
                    if let Some(asset) = ctx.app_handle().asset_resolver().get(path.into()) {
                        // WebKit requires a JavaScript MIME type for ES modules on custom schemes.
                        let mime = if path.ends_with(".js") {
                            "text/javascript"
                        } else {
                            &asset.mime_type
                        };
                        return response
                            .header("Content-Type", mime)
                            .body(asset.bytes)
                            .unwrap();
                    }
                }
                _ => {}
            }
            response
                .status(StatusCode::NOT_FOUND)
                .body(Vec::new())
                .unwrap()
        })
        .setup(move |app| {
            let navigation = page_url.clone();
            let builder = WebviewWindowBuilder::new(
                app,
                "mermaid-renderer",
                WebviewUrl::External(Url::parse("about:blank")?),
            )
            .visible(false)
            .focused(false)
            .incognito(true)
            .data_directory(profile)
            .disable_drag_drop_handler()
            .on_navigation(move |url| url.as_str() == "about:blank" || *url == navigation)
            .on_new_window(|_, _| NewWindowResponse::Deny);
            #[cfg(windows)]
            let builder = builder.additional_browser_args(&format!(
                "--proxy-server={proxy} --proxy-bypass-list=<-loopback> --disable-background-networking \
                 --host-resolver-rules=\"MAP * ~NOTFOUND\""
            ));
            #[cfg(target_os = "linux")]
            let builder = builder.proxy_url(proxy);
            let window = builder.build()?;
            let ready = platform::prepare_webview(&window, &page_url)?;
            write_line(&ready)?;

            let mut payload = Vec::new();
            io::stdin()
                .lock()
                .take(MAX_REQUEST_BYTES + 1)
                .read_until(b'\n', &mut payload)?;
            let parsed: DiagramRequest = serde_json::from_slice(&payload)?;
            if payload.len() as u64 > MAX_REQUEST_BYTES || parsed.source.len() > MAX_SOURCE_BYTES {
                return Err(io::Error::other("Mermaid request exceeds its size limit").into());
            }
            #[cfg(debug_assertions)]
            simulate_renderer_fault()?;
            *app.state::<RendererInput>().0.lock().unwrap() = Some(payload);
            window.navigate(page_url)?;
            Ok(())
        })
        .manage(RendererInput(Mutex::new(None)))
        .build(crate::app_context())?;

    app.run(|_, _| {});
    Ok(())
}

struct RendererInput(Mutex<Option<Vec<u8>>>);

fn offline_proxy() -> io::Result<Url> {
    // Both engines can open speculative connections before navigation policy callbacks.
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
    let address = listener.local_addr()?;
    std::thread::Builder::new()
        .name("mermaid-offline-proxy".into())
        .spawn(move || {
            for mut connection in listener.incoming().map_while(Result::ok) {
                let _ = connection.set_write_timeout(Some(Duration::from_millis(100)));
                let _ = connection.write_all(
                    b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
                );
            }
        })?;
    Url::parse(&format!("http://{address}")).map_err(io::Error::other)
}

#[cfg(debug_assertions)]
fn simulate_renderer_fault() -> io::Result<()> {
    match env::var("QUICKOPENMD_RENDERER_PROBE").as_deref() {
        Ok("crash") => std::process::exit(42),
        Ok("invalid-output") => write_line(&"incomplete render"),
        Ok("memory") => {
            // The probe runs only after its supervisor verifies a 384 MiB group ceiling.
            let mut committed = Vec::<Vec<u8>>::new();
            for _ in 0..32 {
                let mut chunk = Vec::new();
                if chunk.try_reserve_exact(16 * 1024 * 1024).is_err() {
                    break;
                }
                chunk.resize(16 * 1024 * 1024, 1);
                committed.push(chunk);
            }
            std::hint::black_box(&committed);
            loop {
                std::thread::park();
            }
        }
        Ok("stall") => loop {
            std::thread::park();
        },
        _ => Ok(()),
    }
}

fn is_renderer_asset(path: &str) -> bool {
    path == RENDERER_PAGE
        || path.strip_prefix("assets/").is_some_and(|name| {
            (name.ends_with(".js") || name.ends_with(".css"))
                && name
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
        })
}

#![cfg(debug_assertions)]

use serde_json::Value;
use std::{env, fs, io::Read, net::TcpListener, process::Command};

fn probe(mode: &str, source: &str) -> Value {
    let output = Command::new(env!("CARGO_BIN_EXE_QuickOpenMD"))
        .args([mode, source])
        .env("QUICKOPENMD_TRACE_RENDERER", "1")
        .output()
        .expect("start the native renderer supervisor");
    let diagnostics = String::from_utf8_lossy(&output.stderr);
    eprint!("{diagnostics}");
    assert!(output.status.success(), "{diagnostics}");
    serde_json::from_slice(&output.stdout).expect("native supervisor reply")
}

#[test]
#[ignore = "requires a native graphical session"]
fn native_renderer_returns_an_image_without_opening_diagram_links() {
    let observer = TcpListener::bind("127.0.0.1:0").unwrap();
    observer.set_nonblocking(true).unwrap();
    let destination = format!("http://{}/diagram", observer.local_addr().unwrap());
    let source = format!(
        "flowchart LR\nA[Start] --> B[End]\nclick A href \"{destination}\" \"Local observer\" _blank"
    );
    let result = probe("--probe-mermaid-renderer", &source);
    let svg = result["image"]["svg"]
        .as_str()
        .unwrap_or_else(|| panic!("{result}"));
    assert!(svg.starts_with("<svg "));
    assert!(svg.contains("Start"));
    assert!(!svg.contains(&destination));
    if let Ok((mut stream, _)) = observer.accept() {
        let mut bytes = [0; 1024];
        stream.set_nonblocking(true).unwrap();
        let size = stream.read(&mut bytes).unwrap_or_default();
        panic!(
            "Unexpected renderer connection: {}",
            String::from_utf8_lossy(&bytes[..size])
        );
    }
}

#[test]
#[ignore = "requires a native graphical session"]
fn native_renderer_blocks_file_and_viewer_access_and_outbound_requests() {
    let file = env::temp_dir().join(format!("quickopenmd-boundary-{}.txt", std::process::id()));
    fs::write(&file, "File access fixture").unwrap();
    let observer = TcpListener::bind("127.0.0.1:0").unwrap();
    observer.set_nonblocking(true).unwrap();
    let path = file.to_string_lossy().replace('\\', "/");
    let result = probe(
        "--probe-mermaid-boundary",
        &serde_json::json!({
            "file": format!("file:///{}", path.trim_start_matches('/')),
            "observer": format!("http://{}", observer.local_addr().unwrap()),
        })
        .to_string(),
    );
    fs::remove_file(file).unwrap();
    assert_eq!(
        result["image"]["description"], "All boundary checks blocked",
        "{result}"
    );
    if let Ok((mut stream, _)) = observer.accept() {
        stream.set_nonblocking(true).unwrap();
        let mut bytes = [0; 1024];
        let size = stream.read(&mut bytes).unwrap_or_default();
        panic!(
            "Unexpected renderer connection: {}",
            String::from_utf8_lossy(&bytes[..size])
        );
    }
}

#[test]
#[ignore = "requires a native graphical session"]
fn native_renderer_recovers_after_cancellation_timeout_and_invalid_source() {
    let source = "flowchart LR\nA[Start] --> B[End]";
    assert_eq!(
        probe("--probe-mermaid-interrupt", source)["error"],
        "interrupted"
    );
    assert_eq!(probe("--probe-mermaid-timeout", source)["error"], "timeout");
    assert_eq!(probe("--probe-mermaid-memory", source)["error"], "memory");
    assert_eq!(
        probe("--probe-mermaid-crash", source)["error"],
        "unavailable"
    );
    assert_eq!(
        probe("--probe-mermaid-invalid-output", source)["error"],
        "invalid"
    );
    assert_eq!(
        probe("--probe-mermaid-renderer", "flowchart LR\nA --> [")["error"],
        "invalid"
    );
    assert!(probe("--probe-mermaid-renderer", source)["image"].is_object());
}

#[test]
#[ignore = "requires a native graphical session"]
fn native_renderer_fits_complex_flowcharts_and_sequences_within_its_limits() {
    let mut flowchart = String::from("---\nconfig:\n  layout: elk\n---\nflowchart TD\n");
    for level in 0..18 {
        flowchart.push_str(&format!(
            "A{level}[Review change {level}] --> B{level}[Collect evidence]\n\
             A{level} --> C{level}[Check deployment status]\n\
             B{level} --> A{}\nC{level} --> A{}\n",
            level + 1,
            level + 1,
        ));
    }
    let mut sequence = String::from(
        "sequenceDiagram\nparticipant R as Reader\nparticipant V as Viewer\nparticipant H as Renderer\n",
    );
    for step in 0..50 {
        sequence.push_str(&format!(
            "R->>V: Open document {step}\nV->>H: Render diagram\nH-->>V: Return image\n"
        ));
    }
    for source in [flowchart, sequence] {
        let result = probe("--probe-mermaid-renderer", &source);
        assert!(result["image"].is_object(), "{result}");
    }
}

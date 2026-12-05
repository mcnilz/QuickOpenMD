# Mermaid renderer verification

The reader sends one Mermaid block and its layout settings to a native supervisor. A separate instance of QuickOpenMD starts a WebView with its own profile, serves the bundled renderer from a dedicated origin, and receives the source only after the supervisor verifies process containment. The helper registers no viewer commands or plugins. The renderer origin serves bundled JavaScript and CSS, one request, and one result. Content policy blocks file and external resources, and the WebView blocks navigation and pop-ups. The helper routes speculative HTTP and HTTPS connections through a local proxy that rejects every request. The reader decodes the resulting SVG as an image and keeps the original Markdown for copying and fallback.

| Platform | Process ownership and resource accounting |
| --- | --- |
| Windows | A Job Object owns the helper, its separate WebView2 browser, and browser children. The supervisor checks the browser PID and the process list WebView2 reports. The job reports CPU time and current committed memory for the group. Closing the job terminates its processes. |
| Linux | The systemd user manager starts the helper in a dedicated cgroup v2 scope. The helper and WebKitGTK children inherit the scope. The supervisor verifies the scope's memory configuration and reads `cpu.stat` and `memory.current`. It terminates the scope through `cgroup.kill`. The scope has a backup deadline in case the reader stops unexpectedly. |

WebKitGTK uses Mermaid's SVG text labels because it omits HTML labels when decoding SVG images.

The limits are 64 KiB of source per diagram, 2 MiB of SVG, 16,384 pixels per image dimension, 768 MiB of renderer-group memory, and 10 seconds from renderer launch. On Windows the memory limit applies to job commit. On Linux it applies to charged cgroup memory, with no swap allowance. If a platform cannot establish the group, the reader displays the source.

The supervisor checks host CPU, available memory, and renderer-group usage at roughly 500 ms intervals when a job is active or waiting. Three high samples pause subsequent jobs. Two recovery samples resume them. Host CPU thresholds are 85% to pause and below 70% to recover. Host available memory thresholds are the greater of 512 MiB or 8% to pause and the greater of 768 MiB or 12% to recover. Renderer memory adds pressure when it reaches 75% of the hard limit and has grown at least 128 MiB above its idle baseline. Pressure pauses new work while the active job keeps its existing deadline and memory limit.

## Repeat the checks

Run the frontend build, then execute the native renderer tests from a graphical session on each platform.

```text
npm run build
cargo test --locked --manifest-path src-tauri/Cargo.toml --test mermaid_renderer -- --ignored --nocapture --test-threads=1
```

The graphical tests render a flowchart with a link to a controlled loopback observer. A debug fixture also checks the helper's policy against a temporary file, an external request, a pop-up, navigation, and a call to a viewer command. The failure probes interrupt a render, exercise a stall, exhaust a controlled memory budget, simulate a crash and malformed output, and render a subsequent diagram. The complex fixtures render a branching ELK flowchart and a 150-message sequence diagram. `QUICKOPENMD_TRACE_RENDERER=1` enables process and resource measurements in debug builds. The standard Rust tests exercise the pause and recovery thresholds with repeatable CPU and memory samples. The browser tests exercise passive images, labels, layout and routing, zoom, source copying, and refresh.

On a four-vCPU Ubuntu 24.04 VM with 8 GiB of RAM, the complex flowchart used about 236 MiB of group memory and the sequence diagram about 174 MiB. On Windows the same fixtures used about 226 MiB and 178 MiB of job commit. The two platforms report different memory measures. These samples informed the initial limits and pressure thresholds.

Both native viewers displayed an ordinary diagram and a diagram with an inactive link. The controlled observer received no connection during the native boundary checks. The viewers refreshed diagrams on save, displayed the original source for an invalid block, and let the reader scroll, copy, and open another file with a complex render pending. The fault probes passed on both platforms, including the 384 MiB memory limit and recovery with a new renderer.

On the Ubuntu VM, four CPU-bound processes loaded the system while 15 diagrams were queued. The viewer paused with two images displayed. After the load stopped, all 15 rendered without user action, and the renderer produced no further resource samples once the queue emptied.

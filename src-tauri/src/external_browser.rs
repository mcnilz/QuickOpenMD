use tauri::{Url, WebviewWindow};

fn web_url(value: &str) -> Option<Url> {
    let (scheme, authority_and_path) = value.split_once("://")?;
    if !(scheme.eq_ignore_ascii_case("https") || scheme.eq_ignore_ascii_case("http"))
        || authority_and_path.starts_with(['/', '?', '#'])
        || value
            .chars()
            .any(|c| c.is_whitespace() || c.is_ascii_control() || c == '\\')
    {
        return None;
    }
    let url = Url::parse(value).ok()?;
    url.has_host().then_some(url)
}

#[tauri::command]
pub(crate) async fn open_external_url(window: WebviewWindow, url: String) -> Result<(), String> {
    let url = web_url(&url).ok_or("Only valid HTTP and HTTPS URLs can open in the browser.")?;
    launch_in_browser(window, url).await
}

#[cfg(windows)]
async fn launch_in_browser(window: WebviewWindow, url: Url) -> Result<(), String> {
    use std::ptr::null;
    use windows_core::w;
    use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};

    let (sender, mut result) = tauri::async_runtime::channel(1);
    window
        .run_on_main_thread(move || {
            let url: Vec<u16> = url.as_str().encode_utf16().chain([0]).collect();
            // SAFETY: The WebView2 thread has COM initialized, and both strings are NUL-terminated.
            let status = unsafe {
                ShellExecuteW(
                    std::ptr::null_mut(),
                    w!("open").as_ptr(),
                    url.as_ptr(),
                    null(),
                    null(),
                    SW_SHOWNORMAL,
                )
            } as isize;
            let _ = sender.try_send(if status > 32 {
                Ok(())
            } else {
                Err(format!("The Windows browser launcher returned {status}."))
            });
        })
        .map_err(|error| error.to_string())?;
    result
        .recv()
        .await
        .ok_or_else(|| String::from("The browser launcher did not respond."))?
}

#[cfg(not(windows))]
async fn launch_in_browser(_window: WebviewWindow, url: Url) -> Result<(), String> {
    let launcher = if cfg!(target_os = "macos") {
        "open"
    } else {
        "xdg-open"
    };
    tauri::async_runtime::spawn_blocking(move || {
        let status = std::process::Command::new(launcher)
            .arg(url.as_str())
            .status()
            .map_err(|error| error.to_string())?;
        if status.success() {
            Ok(())
        } else {
            Err(format!("{launcher} returned {status}."))
        }
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::web_url;

    #[test]
    fn only_absolute_http_and_https_urls_reach_the_browser_launcher() {
        for value in [
            "http://example.test:8080/guide",
            "https://example.test/guide?topic=markdown#links",
        ] {
            assert_eq!(web_url(value).unwrap().as_str(), value);
        }

        for value in [
            "https://",
            "https:///example.test",
            "https:example.test/path://other",
            "http://[bad",
            "https://exa\nmple.test",
            "https://example.test\\guide",
            "mailto:reader@example.test",
            "file:///C:/example.md",
            "javascript:void(0)",
            "//example.test/guide",
            "notes.md",
        ] {
            assert!(web_url(value).is_none(), "{value:?}");
        }
    }
}

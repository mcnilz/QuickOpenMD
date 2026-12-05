use tauri::{AppHandle, Url, WebviewWindow, WebviewWindowBuilder, webview::NewWindowResponse};

pub(crate) fn build_viewer(app: &AppHandle, label: &str) -> tauri::Result<WebviewWindow> {
    let mut config = app.config().app.windows[0].clone();
    config.label = label.into();

    let packaged_url = if cfg!(windows) {
        if config.use_https_scheme {
            "https://tauri.localhost/"
        } else {
            "http://tauri.localhost/"
        }
    } else {
        "tauri://localhost/"
    };
    let app_url = if tauri::is_dev() {
        app.config().build.dev_url.clone()
    } else {
        None
    }
    .unwrap_or_else(|| Url::parse(packaged_url).expect("The viewer URL is valid"));

    let navigation_url = app_url.clone();
    let builder = WebviewWindowBuilder::from_config(app, &config)?
        .on_navigation(move |url| allows_navigation(&navigation_url, url))
        .on_new_window(|_, _| NewWindowResponse::Deny);

    #[cfg(windows)]
    {
        let window = builder.visible(false).build()?;
        use webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT;
        if let Err(error) = protect_webview2_requests(
            &window,
            COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT,
            move |url| allows_navigation(&app_url, url),
        ) {
            let _ = window.destroy();
            return Err(error);
        }
        if config.visible {
            window.show()?;
        }
        Ok(window)
    }
    #[cfg(not(windows))]
    builder.build()
}

fn allows_navigation(app: &Url, destination: &Url) -> bool {
    let mut page = destination.clone();
    page.set_fragment(None);
    *app == page
}

#[cfg(windows)]
pub(crate) fn protect_webview2_requests(
    window: &WebviewWindow,
    context: webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_WEB_RESOURCE_CONTEXT,
    allows_request: impl Fn(&Url) -> bool + Send + 'static,
) -> tauri::Result<()> {
    use std::{io, sync::mpsc};
    use webview2_com::{WebResourceRequestedEventHandler, take_pwstr};
    use windows_core::{PWSTR, w};

    // The filter is moved to the webview thread and used only on that thread.
    let (installed, result) = mpsc::channel();
    window.with_webview(move |platform| {
        // NavigationStarting can cancel the page change after WebView2 starts a GET.
        // Respond to document requests locally so they cannot reach an external origin.
        // SAFETY: with_webview runs these COM calls on the WebView2 thread.
        let setup = unsafe {
            (|| -> windows_core::Result<()> {
                let webview = platform.controller().CoreWebView2()?;
                let blocked = platform.environment().CreateWebResourceResponse(
                    None,
                    403,
                    w!("Forbidden"),
                    w!("Content-Length: 0"),
                )?;
                webview.add_WebResourceRequested(
                    &WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
                        if let Some(args) = args {
                            let mut uri = PWSTR::null();
                            args.Request()?.Uri(&mut uri)?;
                            let allowed =
                                Url::parse(&take_pwstr(uri)).is_ok_and(|url| allows_request(&url));
                            if !allowed {
                                args.SetResponse(&blocked)?;
                            }
                        }
                        Ok(())
                    })),
                    &mut 0,
                )?;
                for pattern in [w!("http://*"), w!("https://*")] {
                    webview.AddWebResourceRequestedFilter(pattern, context)?;
                }
                Ok(())
            })()
        };
        let _ = installed.send(setup.map_err(|error| error.to_string()));
    })?;
    result
        .recv()
        .map_err(io::Error::other)?
        .map_err(io::Error::other)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_viewer_page_and_its_fragments_can_navigate() {
        for app in [
            "http://tauri.localhost/",
            "tauri://localhost/",
            "http://127.0.0.1:1420/",
        ] {
            let app = Url::parse(app).unwrap();
            assert!(allows_navigation(&app, &app));
            let mut section = app.clone();
            section.set_fragment(Some("chapter"));
            assert!(allows_navigation(&app, &section));

            for destination in [
                "https://example.test/",
                "http://tauri.localhost.example.test/",
                "http://127.0.0.1:1421/",
                "tauri://elsewhere/",
                "mailto:reader@example.test",
                "file:///tmp/other.md",
                "about:blank",
            ] {
                assert!(!allows_navigation(&app, &Url::parse(destination).unwrap()));
            }
        }
    }
}

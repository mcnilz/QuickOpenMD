#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod document_watcher;
mod documents;
mod external_browser;
mod file_associations;
mod fonts;
mod mermaid_renderer;
mod project_sidebar;
mod viewer_window;

use documents::{
    MAIN_WINDOW, ViewerWindows, browse_project, choose_markdown, focus_window,
    follow_document_link, git_changes, go_back, open_activation, open_drop, open_project_file,
    project_folder, read_document, refresh_project, resolve_drop, stop_project_scan,
    subscribe_to_documents, viewer_windows, watch_documents,
};
use file_associations::set_file_associations;
use std::{path::PathBuf, sync::Mutex};
use tauri::{DragDropEvent, Manager, RunEvent, WindowEvent};

fn main() {
    if mermaid_renderer::handle_process_mode() {
        return;
    }
    let mut viewers = ViewerWindows::default();
    let startup = std::env::args_os()
        .nth(1)
        .map(|path| (viewers.begin_startup(), PathBuf::from(path)));

    tauri::Builder::default()
        .manage(Mutex::new(viewers))
        .manage(mermaid_renderer::DiagramJobs::default())
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            if let Some(path) = args.get(1) {
                open_activation(app, PathBuf::from(cwd).join(path));
            } else if let Some(window) = app
                .get_webview_window(MAIN_WINDOW)
                .or_else(|| app.webview_windows().into_values().next())
            {
                focus_window(&window);
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .on_window_event(|window, event| match event {
            WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) => {
                open_drop(window.app_handle(), window.label().into(), paths.clone());
            }
            WindowEvent::Destroyed => {
                window
                    .state::<mermaid_renderer::DiagramJobs>()
                    .close(window.label());
                viewer_windows(window.app_handle()).remove(window.label());
            }
            _ => (),
        })
        .invoke_handler(tauri::generate_handler![
            subscribe_to_documents,
            choose_markdown,
            follow_document_link,
            git_changes,
            browse_project,
            refresh_project,
            stop_project_scan,
            open_project_file,
            project_folder,
            external_browser::open_external_url,
            go_back,
            resolve_drop,
            set_file_associations,
            fonts::installed_fonts,
            mermaid_renderer::render_mermaid,
            mermaid_renderer::cancel_mermaid
        ])
        .setup(move |app| {
            watch_documents(app.handle());
            viewer_window::build_viewer(app.handle(), MAIN_WINDOW)?;
            if let Some((request, path)) = startup {
                read_document(app.handle(), request, path);
            }
            Ok(())
        })
        .build(app_context())
        .expect("Could not start QuickOpenMD")
        .run(|app, event| {
            if matches!(event, RunEvent::Exit)
                && let Some(watcher) = app
                    .state::<Option<document_watcher::DocumentWatcher>>()
                    .inner()
            {
                watcher.stop();
            }
            if let RunEvent::ExitRequested {
                code: None, api, ..
            } = event
                && !viewer_windows(app).is_empty()
            {
                // A new document may still be loading when the last window closes.
                api.prevent_exit();
            }
        });
}

fn app_context() -> tauri::Context<tauri::Wry> {
    tauri::generate_context!()
}

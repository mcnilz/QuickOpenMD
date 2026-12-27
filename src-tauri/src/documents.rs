use crate::document_watcher::{DocumentWatch, DocumentWatcher};
use crate::project_sidebar::{
    Changes, FolderView, ProjectItem, ProjectLocation, ProjectScanEvent, ProjectTree,
    ProjectUpdate, git_marks, watch_project,
};
use crate::viewer_window::build_viewer;
use serde::Serialize;
use std::{
    collections::HashMap,
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, MutexGuard,
        atomic::{AtomicBool, Ordering},
    },
};
use tauri::{AppHandle, Manager, WebviewWindow, ipc::Channel};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

pub(crate) const MAIN_WINDOW: &str = "main";
const MAX_DOCUMENT_MIB: u64 = 10;
const MAX_DOCUMENT_BYTES: u64 = MAX_DOCUMENT_MIB * 1024 * 1024;
const PROJECT_FILE_UNAVAILABLE: &str = "The project file is no longer available.";

pub(crate) struct OpenRequest {
    label: String,
    id: u64,
}

struct NewWindowSource {
    label: String,
    document_id: Option<u64>,
    latest_request: u64,
}

enum OpenDestination {
    Current(OpenRequest),
    NewWindow(NewWindowSource),
}

enum OpenOutcome {
    KeepDestination,
    Reuse(WindowReuse),
    DiscardDestination,
}

impl OpenOutcome {
    fn focus_existing(self) {
        if let Self::Reuse(window) = self {
            window.focus();
        }
    }
}

enum WindowReuse {
    Available(WebviewWindow),
    WhenBuilt,
}

impl WindowReuse {
    fn focus(self) {
        if let Self::Available(window) = self {
            focus_window(&window);
        }
    }
}

impl OpenDestination {
    fn open(self, app: &AppHandle, path: PathBuf) {
        match self {
            Self::Current(request) => read_document(app, request, path),
            Self::NewWindow(source) => open_in_new_window(app, path, Some(source)),
        }
    }
}

pub(crate) struct ViewerWindows {
    next_window: u64,
    windows: HashMap<String, OpenRequests>,
}

impl Default for ViewerWindows {
    fn default() -> Self {
        Self {
            next_window: 0,
            windows: HashMap::from([(MAIN_WINDOW.into(), OpenRequests::default())]),
        }
    }
}

impl ViewerWindows {
    pub(crate) fn begin_startup(&mut self) -> OpenRequest {
        let requests = self
            .windows
            .get_mut(MAIN_WINDOW)
            .expect("Main window state is missing");
        OpenRequest {
            label: MAIN_WINDOW.into(),
            id: requests.begin(Navigation::Direct),
        }
    }

    pub(crate) fn remove(&mut self, label: &str) {
        self.windows.remove(label);
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.windows.is_empty()
    }

    fn reserve_window(&mut self) -> OpenRequest {
        self.next_window += 1;
        let label = format!("viewer-{}", self.next_window);
        let mut requests = OpenRequests {
            window_build: WindowBuild::Building,
            ..OpenRequests::default()
        };
        let id = requests.begin(Navigation::Direct);
        self.windows.insert(label.clone(), requests);
        OpenRequest { label, id }
    }

    fn window_showing(&mut self, app: &AppHandle, path: &DocumentPath) -> Option<WindowReuse> {
        self.windows.iter_mut().find_map(|(label, requests)| {
            let active = requests.active_document.as_ref()?;
            if !active.path.matches(path) {
                return None;
            }
            if let Some(window) = app.get_webview_window(label) {
                return Some(WindowReuse::Available(window));
            }
            match requests.window_build {
                WindowBuild::Ready => None,
                WindowBuild::Building | WindowBuild::FocusWhenBuilt => {
                    requests.window_build = WindowBuild::FocusWhenBuilt;
                    Some(WindowReuse::WhenBuilt)
                }
            }
        })
    }

    fn destination_for(
        &mut self,
        app: &AppHandle,
        request: &OpenRequest,
        path: &DocumentPath,
    ) -> Result<&mut OpenRequests, OpenOutcome> {
        if self.pending_request(request).is_none() {
            return Err(OpenOutcome::DiscardDestination);
        }
        let existing = self.window_showing(app, path);
        let requests = self
            .pending_request(request)
            .expect("The request is pending");
        if let Some(window) = existing {
            requests.finish_reopen();
            return Err(OpenOutcome::Reuse(window));
        }
        Ok(requests)
    }

    fn pending_request(&mut self, request: &OpenRequest) -> Option<&mut OpenRequests> {
        self.windows
            .get_mut(&request.label)
            .filter(|requests| requests.latest == request.id)
    }

    fn report_new_window_error(&mut self, source: &NewWindowSource, message: String) {
        if let Some(requests) = self.windows.get_mut(&source.label) {
            requests.report_new_window_error(source, message);
        }
    }
}

pub(crate) fn viewer_windows(app: &AppHandle) -> MutexGuard<'_, ViewerWindows> {
    app.state::<Mutex<ViewerWindows>>()
        .inner()
        .lock()
        .expect("Could not lock viewer window state")
}

#[derive(Clone, Serialize)]
#[cfg_attr(test, derive(serde::Deserialize))]
struct Document {
    id: u64,
    name: String,
    text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    position: Option<ReadingPosition>,
    #[serde(skip_serializing_if = "Option::is_none")]
    project: Option<ProjectLocation>,
}

#[derive(Clone, serde::Deserialize, Serialize)]
#[cfg_attr(test, derive(Default))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReadingPosition {
    scroll_top: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    block: Option<ReadingBlock>,
}

#[derive(Clone, serde::Deserialize, Serialize)]
struct ReadingBlock {
    index: usize,
    offset: f64,
}

fn dropped_markdown(paths: Vec<PathBuf>) -> Result<PathBuf, String> {
    let [path]: [PathBuf; 1] = paths
        .try_into()
        .map_err(|_| "Drop exactly one Markdown file.")?;
    if !is_markdown(&path) || fs::metadata(&path).is_ok_and(|metadata| !metadata.is_file()) {
        return Err("Drop a file with the .md or .markdown extension.".into());
    }
    Ok(path)
}

pub(crate) fn is_markdown(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            extension.eq_ignore_ascii_case("md") || extension.eq_ignore_ascii_case("markdown")
        })
}

fn filename(path: &Path) -> String {
    path.file_name()
        .unwrap_or(path.as_os_str())
        .to_string_lossy()
        .into_owned()
}

#[derive(Serialize)]
#[cfg_attr(test, derive(serde::Deserialize))]
#[serde(rename_all = "camelCase")]
pub(crate) struct DocumentView {
    document: Option<Document>,
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    refresh_warning: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    dropped_file: Option<String>,
}

struct DocumentPath {
    requested: PathBuf,
    canonical: Option<PathBuf>,
    project: Option<ProjectLocation>,
}

impl DocumentPath {
    fn new(requested: impl Into<PathBuf>) -> Self {
        let requested = requested.into();
        let canonical = fs::canonicalize(&requested).ok();
        let project = ProjectLocation::find(&requested).ok().flatten();
        Self {
            requested,
            canonical,
            project,
        }
    }

    fn matches(&self, other: &Self) -> bool {
        self.requested == other.requested
            || self
                .canonical
                .as_ref()
                .is_some_and(|path| other.canonical.as_ref() == Some(path))
    }
}

struct ActiveDocument {
    path: DocumentPath,
    document: Document,
    oversized: bool,
    watch: Option<DocumentWatch>,
}

enum OpenPrompt {
    FileDialog,
    CheckingDrop,
    DroppedFile(PathBuf),
}

#[derive(Default)]
enum Navigation {
    #[default]
    Direct,
    FollowLink(ReadingPosition),
    Back,
}

struct HistoryEntry {
    path: PathBuf,
    position: ReadingPosition,
}

#[derive(Default)]
enum WindowBuild {
    #[default]
    Ready,
    Building,
    FocusWhenBuilt,
}

#[derive(Default)]
struct OpenRequests {
    latest: u64,
    navigation: Navigation,
    history: Vec<HistoryEntry>,
    prompt: Option<OpenPrompt>,
    active_document: Option<ActiveDocument>,
    project_scan: Option<ProjectScan>,
    error: Option<String>,
    subscriber: Option<Channel<DocumentView>>,
    window_build: WindowBuild,
}

struct ProjectScan {
    changes: Arc<Mutex<Changes>>,
    tree: Option<Arc<Mutex<ProjectTree>>>,
    marks: HashMap<String, &'static str>,
    channel_id: u32,
    cancelled: Arc<AtomicBool>,
}

impl Drop for ProjectScan {
    fn drop(&mut self) {
        self.cancelled.store(true, Ordering::Relaxed);
    }
}

impl OpenRequests {
    fn finish_drop_validation(
        &mut self,
        result: Result<DocumentPath, String>,
    ) -> Option<(u64, DocumentPath)> {
        match result {
            Ok(path) if self.active_document.is_none() => {
                self.prompt = None;
                return Some((self.begin(Navigation::Direct), path));
            }
            Ok(path) => self.prompt = Some(OpenPrompt::DroppedFile(path.requested)),
            Err(message) => {
                self.error = Some(message);
                self.prompt = None;
            }
        }
        self.publish();
        None
    }

    fn begin_prompt(&mut self, prompt: OpenPrompt) -> bool {
        if self.prompt.is_some() {
            return false;
        }

        self.prompt = Some(prompt);
        true
    }

    fn begin(&mut self, navigation: Navigation) -> u64 {
        self.latest += 1;
        self.navigation = navigation;
        self.latest
    }

    fn current_request(&mut self, label: &str, navigation: Navigation) -> OpenRequest {
        OpenRequest {
            label: label.into(),
            id: self.begin(navigation),
        }
    }

    fn active_document_id(&self) -> Option<u64> {
        self.active_document
            .as_ref()
            .map(|active| active.document.id)
    }

    fn active_project(&self) -> Option<&ProjectLocation> {
        self.active_document.as_ref()?.path.project.as_ref()
    }

    fn new_window_source(&self, label: &str) -> NewWindowSource {
        NewWindowSource {
            label: label.into(),
            document_id: self.active_document_id(),
            latest_request: self.latest,
        }
    }

    fn report_new_window_error(&mut self, source: &NewWindowSource, message: String) {
        if self.latest == source.latest_request && self.active_document_id() == source.document_id {
            self.error = Some(message);
            self.publish();
        }
    }

    fn navigation_source(&self, document_id: u64) -> Option<&ActiveDocument> {
        self.active_document
            .as_ref()
            .filter(|active| active.document.id == document_id && self.prompt.is_none())
    }

    fn begin_back(&mut self, document_id: u64) -> Option<(u64, PathBuf)> {
        self.navigation_source(document_id)?;
        let path = self.history.last()?.path.clone();
        Some((self.begin(Navigation::Back), path))
    }

    fn finish_reopen(&mut self) {
        if matches!(self.navigation, Navigation::Back) {
            self.history.pop();
        }
    }

    fn finish(
        &mut self,
        request: u64,
        result: Result<(DocumentPath, String), String>,
        watch: Option<DocumentWatch>,
    ) {
        if request != self.latest {
            return;
        }

        match result {
            Ok((path, text)) => {
                let position = match &self.navigation {
                    Navigation::Direct => {
                        self.history.clear();
                        None
                    }
                    Navigation::FollowLink(position) => {
                        if let Some(active) = &self.active_document {
                            self.history.push(HistoryEntry {
                                path: active.path.requested.clone(),
                                position: position.clone(),
                            });
                        }
                        None
                    }
                    Navigation::Back => self.history.pop().map(|entry| entry.position),
                };
                let name = filename(&path.requested);
                let project = path.project.clone();
                if self.active_project().map(|project| &project.id)
                    != project.as_ref().map(|project| &project.id)
                {
                    self.project_scan = None;
                }
                let active = self.active_document.insert(ActiveDocument {
                    path,
                    document: Document {
                        id: request,
                        name,
                        text,
                        position,
                        project,
                    },
                    oversized: false,
                    watch,
                });
                if let Some(watch) = &active.watch {
                    watch.activate();
                }
                self.error = None;
            }
            Err(message) => {
                if matches!(self.navigation, Navigation::Back) {
                    // A missing history document must not block older entries.
                    self.history.pop();
                }
                self.error = Some(message);
            }
        }

        self.publish();
    }

    fn refresh(&mut self, id: u64, canonical: Option<PathBuf>, result: Result<String, ReadError>) {
        let Some(active) = self
            .active_document
            .as_mut()
            .filter(|active| active.document.id == id)
        else {
            return;
        };
        active.path.canonical = canonical;
        match result {
            Ok(text) if active.oversized || text != active.document.text => {
                active.oversized = false;
                active.document.text = text;
            }
            Err(ReadError::TooLarge) if !active.oversized => active.oversized = true,
            _ => return,
        }
        self.publish();
    }

    fn view(&self) -> DocumentView {
        DocumentView {
            document: self
                .active_document
                .as_ref()
                .map(|active| active.document.clone()),
            error: self.error.clone(),
            refresh_warning: self.active_document.as_ref().and_then(|active| {
                active.oversized.then(|| {
                    format!(
                        "{} The displayed version is out of date.",
                        size_limit_message()
                    )
                })
            }),
            dropped_file: match &self.prompt {
                Some(OpenPrompt::DroppedFile(path)) => Some(filename(path)),
                _ => None,
            },
        }
    }

    fn publish(&self) {
        if let Some(channel) = &self.subscriber {
            let _ = channel.send(self.view());
        }
    }
}

#[tauri::command]
pub(crate) fn subscribe_to_documents(
    window: WebviewWindow,
    channel: Channel<DocumentView>,
) -> Result<ViewerCapabilities, String> {
    let mut viewers = viewer_windows(window.app_handle());
    let requests = viewers
        .windows
        .get_mut(window.label())
        .ok_or("The viewer window is closed.")?;
    channel
        .send(requests.view())
        .map_err(|error| error.to_string())?;
    requests.subscriber = Some(channel);
    Ok(ViewerCapabilities {
        can_set_file_associations: cfg!(windows),
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ViewerCapabilities {
    can_set_file_associations: bool,
}

#[tauri::command]
pub(crate) fn choose_markdown(window: WebviewWindow) {
    let app = window.app_handle().clone();
    let label = window.label().to_owned();
    {
        let mut viewers = viewer_windows(&app);
        let Some(requests) = viewers.windows.get_mut(&label) else {
            return;
        };
        if !requests.begin_prompt(OpenPrompt::FileDialog) {
            return;
        }
    }

    let handle = app.clone();
    app.dialog()
        .file()
        .set_parent(&window)
        .set_title("Open a Markdown file")
        .add_filter("Markdown files", &["md", "markdown"])
        .pick_file(move |selection| {
            let (request, selection) = {
                let mut viewers = viewer_windows(&handle);
                let Some(requests) = viewers.windows.get_mut(&label) else {
                    return;
                };
                requests.prompt = None;
                let Some(selection) = selection else { return };
                let request = OpenRequest {
                    label,
                    id: requests.begin(Navigation::Direct),
                };
                (request, selection)
            };
            match selection.into_path() {
                Ok(path) => read_document(&handle, request, path),
                Err(_) => {
                    if let Some(requests) = viewer_windows(&handle).pending_request(&request) {
                        requests.finish(
                            request.id,
                            Err("The selected file path is invalid.".into()),
                            None,
                        );
                    }
                }
            }
        });
}

#[derive(serde::Deserialize)]
#[serde(tag = "window", rename_all = "camelCase")]
pub(crate) enum LinkTarget {
    CurrentWindow { position: ReadingPosition },
    NewWindow,
}

#[tauri::command]
pub(crate) async fn follow_document_link(
    window: WebviewWindow,
    document_id: u64,
    path: String,
    target: LinkTarget,
) -> Result<Option<Vec<ProjectItem>>, String> {
    let relative_path = Path::new(&path);
    if path.is_empty() || relative_path.has_root() || path.starts_with('\\') || path.contains(':') {
        return Err("The link must use a relative path.".into());
    }
    let markdown = is_markdown(relative_path);
    let current_window = matches!(target, LinkTarget::CurrentWindow { .. });

    let app = window.app_handle();
    let label = window.label();
    let (path, project, destination, latest) = {
        let mut viewers = viewer_windows(app);
        let Some(requests) = viewers.windows.get_mut(label) else {
            return Ok(None);
        };
        let Some(active) = requests.navigation_source(document_id) else {
            return Ok(None);
        };
        let directory = active
            .path
            .requested
            .parent()
            .unwrap_or_else(|| Path::new(""));
        let path = directory.join(relative_path);
        let project = active.path.project.clone();
        let destination = markdown.then(|| match target {
            LinkTarget::CurrentWindow { position } => OpenDestination::Current(
                requests.current_request(label, Navigation::FollowLink(position)),
            ),
            LinkTarget::NewWindow => OpenDestination::NewWindow(requests.new_window_source(label)),
        });
        (path, project, destination, requests.latest)
    };

    let (path, is_directory, folders) = tauri::async_runtime::spawn_blocking(move || {
        let directory = fs::canonicalize(&path).ok().filter(|path| path.is_dir());
        let folders = directory
            .as_deref()
            .filter(|_| current_window)
            .and_then(|directory| project?.folders_to_directory(directory));
        (path, directory.is_some(), folders)
    })
    .await
    .map_err(|error| error.to_string())?;

    if is_directory {
        return Ok(folders.filter(|_| {
            viewer_windows(app)
                .windows
                .get(label)
                .is_some_and(|requests| {
                    requests.latest == latest && requests.navigation_source(document_id).is_some()
                })
        }));
    }
    if let Some(destination) = destination {
        destination.open(app, path);
    }
    Ok(None)
}

#[tauri::command]
pub(crate) async fn git_changes(
    window: WebviewWindow,
    document_id: u64,
) -> Option<Vec<crate::project_sidebar::GitChange>> {
    tauri::async_runtime::spawn_blocking(move || {
        let (root, path) = {
            let viewers = viewer_windows(window.app_handle());
            let active = viewers
                .windows
                .get(window.label())?
                .active_document
                .as_ref()?;
            if active.document.id != document_id || active.oversized {
                return None;
            }
            (
                active.path.project.as_ref()?.root.clone(),
                active.path.canonical.clone()?,
            )
        };
        crate::project_sidebar::document_changes(&root, &path)
    })
    .await
    .ok()?
}

#[tauri::command]
pub(crate) fn browse_project(
    window: WebviewWindow,
    project_id: String,
    channel: Channel<ProjectScanEvent>,
) -> bool {
    let app = window.app_handle().clone();
    let label = window.label().to_owned();
    let cancelled = Arc::new(AtomicBool::new(false));
    let (root, changes) = {
        let mut viewers = viewer_windows(&app);
        let Some(requests) = viewers.windows.get_mut(&label) else {
            return false;
        };
        let Some(project) = requests
            .active_project()
            .filter(|project| project.id == project_id)
        else {
            return false;
        };
        let root = project.root.clone();
        let changes = Arc::default();
        requests.project_scan = Some(ProjectScan {
            changes: Arc::clone(&changes),
            tree: None,
            marks: HashMap::new(),
            channel_id: channel.id(),
            cancelled: Arc::clone(&cancelled),
        });

        (root, changes)
    };

    tauri::async_runtime::spawn_blocking(move || {
        let events = channel.clone();
        let watcher = watch_project(&root, changes, move || {
            let _ = events.send(ProjectScanEvent::Changed);
        })
        .ok();
        let tree = ProjectTree::new(root, watcher, cfg!(windows));
        let started = tree.started();
        {
            let mut viewers = viewer_windows(&app);
            let Some(scan) = viewers
                .windows
                .get_mut(&label)
                .and_then(|requests| requests.project_scan.as_mut())
                .filter(|scan| Arc::ptr_eq(&scan.cancelled, &cancelled))
            else {
                return;
            };
            scan.tree = Some(Arc::new(Mutex::new(tree)));
        }
        let _ = channel.send(started);
    });
    true
}

#[tauri::command]
pub(crate) async fn project_folder(
    window: WebviewWindow,
    channel_id: u32,
    folder_id: String,
    open: bool,
) -> Option<FolderView> {
    tauri::async_runtime::spawn_blocking(move || {
        let tree = {
            let viewers = viewer_windows(window.app_handle());
            let scan = viewers.windows.get(window.label())?.project_scan.as_ref()?;
            if scan.channel_id != channel_id {
                return None;
            }
            Arc::clone(scan.tree.as_ref()?)
        };
        let mut tree = tree.lock().unwrap();
        if open {
            tree.load(folder_id).ok()
        } else {
            tree.close(&folder_id);
            None
        }
    })
    .await
    .ok()
    .flatten()
}

#[tauri::command]
pub(crate) async fn refresh_project(
    window: WebviewWindow,
    channel_id: u32,
    force: bool,
) -> Option<ProjectUpdate> {
    tauri::async_runtime::spawn_blocking(move || {
        let (root, changes, cancelled) = {
            let viewers = viewer_windows(window.app_handle());
            let requests = viewers.windows.get(window.label())?;
            let scan = requests
                .project_scan
                .as_ref()
                .filter(|s| s.channel_id == channel_id)?;
            let root = requests.active_project()?.root.clone();
            let changes = std::mem::take(&mut *scan.changes.lock().unwrap());
            (root, changes, Arc::clone(&scan.cancelled))
        };
        let folders = changes.folders(&root);
        let marks = (force || changes.git || !changes.paths.is_empty()).then(|| git_marks(&root));
        let mut viewers = viewer_windows(window.app_handle());
        let requests = viewers.windows.get_mut(window.label())?;
        if cancelled.load(Ordering::Relaxed) {
            return None;
        }
        let scan = requests.project_scan.as_mut()?;
        let marks = marks.filter(|marks| *marks != scan.marks);
        if let Some(new_marks) = &marks {
            scan.marks.clone_from(new_marks);
        }
        Some(ProjectUpdate { marks, folders })
    })
    .await
    .ok()
    .flatten()
}

#[tauri::command]
pub(crate) fn stop_project_scan(window: WebviewWindow, channel_id: u32) {
    let mut viewers = viewer_windows(window.app_handle());
    if let Some(requests) = viewers.windows.get_mut(window.label())
        && requests
            .project_scan
            .as_ref()
            .is_some_and(|scan| scan.channel_id == channel_id)
    {
        requests.project_scan = None;
    }
}

#[tauri::command]
pub(crate) fn open_project_file(
    window: WebviewWindow,
    document_id: u64,
    file_id: String,
    position: ReadingPosition,
) -> Result<(), String> {
    let app = window.app_handle().clone();
    let label = window.label();
    let (request, tree) = {
        let mut viewers = viewer_windows(&app);
        let Some(requests) = viewers.windows.get_mut(label) else {
            return Ok(());
        };
        if requests.navigation_source(document_id).is_none() {
            return Ok(());
        }
        let tree = requests
            .project_scan
            .as_ref()
            .and_then(|scan| scan.tree.clone())
            .ok_or(PROJECT_FILE_UNAVAILABLE)?;
        let request = requests.current_request(label, Navigation::FollowLink(position));
        (request, tree)
    };
    tauri::async_runtime::spawn_blocking(move || {
        let file = tree.lock().unwrap().file(&file_id);
        let Some(file) = file else {
            if let Some(requests) = viewer_windows(&app).pending_request(&request) {
                requests.finish(request.id, Err(PROJECT_FILE_UNAVAILABLE.into()), None);
            }
            return;
        };
        let path = DocumentPath::new(file.requested);
        // A file or its enclosing directory may have been replaced by a link since the scan.
        if path.canonical.as_ref() == Some(&file.canonical) && file.canonical.is_file() {
            load_into_destination(&app, &request, path, None).focus_existing();
        } else if let Some(requests) = viewer_windows(&app).pending_request(&request) {
            requests.finish(request.id, Err(PROJECT_FILE_UNAVAILABLE.into()), None);
        }
    });
    Ok(())
}

#[tauri::command]
pub(crate) fn go_back(window: WebviewWindow, document_id: u64) {
    let app = window.app_handle();
    let label = window.label();
    let back = viewer_windows(app)
        .windows
        .get_mut(label)
        .and_then(|requests| requests.begin_back(document_id));
    if let Some((id, path)) = back {
        read_document(
            app,
            OpenRequest {
                label: label.into(),
                id,
            },
            path,
        );
    }
}

pub(crate) fn open_activation(app: &AppHandle, path: PathBuf) {
    open_in_new_window(app, path, None);
}

pub(crate) fn open_drop(app: &AppHandle, label: String, paths: Vec<PathBuf>) {
    {
        let mut viewers = viewer_windows(app);
        let Some(requests) = viewers.windows.get_mut(&label) else {
            return;
        };
        if !requests.begin_prompt(OpenPrompt::CheckingDrop) {
            return;
        }
    }
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let result = dropped_markdown(paths).map(DocumentPath::new);
        let open = {
            let mut viewers = viewer_windows(&app);
            if !viewers.windows.contains_key(&label) {
                return;
            }
            let existing = result
                .as_ref()
                .ok()
                .and_then(|path| viewers.window_showing(&app, path));
            let Some(requests) = viewers.windows.get_mut(&label) else {
                return;
            };
            if let Some(existing) = existing {
                requests.prompt = None;
                drop(viewers);
                existing.focus();
                return;
            }
            requests.finish_drop_validation(result)
        };
        if let Some((id, path)) = open {
            load_into_destination(&app, &OpenRequest { label, id }, path, None).focus_existing();
        }
    });
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum DropChoice {
    Replace,
    NewWindow,
    Cancel,
}

#[tauri::command]
pub(crate) fn resolve_drop(window: WebviewWindow, choice: DropChoice) {
    let app = window.app_handle();
    let label = window.label();
    let (path, destination) = {
        let mut viewers = viewer_windows(app);
        let Some(requests) = viewers.windows.get_mut(label) else {
            return;
        };
        let Some(OpenPrompt::DroppedFile(path)) = &requests.prompt else {
            return;
        };
        let path = path.clone();
        requests.prompt = None;
        let destination = match choice {
            DropChoice::Replace => Some(OpenDestination::Current(
                requests.current_request(label, Navigation::Direct),
            )),
            DropChoice::NewWindow => Some(OpenDestination::NewWindow(
                requests.new_window_source(label),
            )),
            DropChoice::Cancel => None,
        };
        requests.publish();
        (path, destination)
    };

    if let Some(destination) = destination {
        destination.open(app, path);
    }
}

pub(crate) fn read_document(app: &AppHandle, request: OpenRequest, path: PathBuf) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        load_into_destination(&app, &request, DocumentPath::new(path), None).focus_existing();
    });
}

pub(crate) fn focus_window(window: &WebviewWindow) {
    let _ = window.unminimize();
    let _ = window.set_focus();
}

fn load_into_destination(
    app: &AppHandle,
    request: &OpenRequest,
    path: DocumentPath,
    source: Option<&NewWindowSource>,
) -> OpenOutcome {
    if let Err(outcome) = viewer_windows(app).destination_for(app, request, &path) {
        return outcome;
    }

    let watch = app
        .state::<Option<DocumentWatcher>>()
        .as_ref()
        .and_then(|watcher| {
            watcher.watch(path.requested.clone(), (request.label.clone(), request.id))
        });
    let result = read_markdown(&path.requested).map_err(|error| error.message(&path.requested));
    let mut viewers = viewer_windows(app);
    // Another request may have finished opening this file while it was being read.
    let requests = match viewers.destination_for(app, request, &path) {
        Ok(requests) => requests,
        Err(outcome) => return outcome,
    };
    if let (Err(message), Some(source)) = (&result, source) {
        viewers.report_new_window_error(source, message.clone());
        return OpenOutcome::DiscardDestination;
    }
    requests.finish(request.id, result.map(|text| (path, text)), watch);
    OpenOutcome::KeepDestination
}

fn open_in_new_window(app: &AppHandle, path: PathBuf, source: Option<NewWindowSource>) {
    let request = viewer_windows(app).reserve_window();
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let outcome =
            load_into_destination(&app, &request, DocumentPath::new(path), source.as_ref());
        if !matches!(outcome, OpenOutcome::KeepDestination) {
            outcome.focus_existing();
            viewer_windows(&app).remove(&request.label);
            exit_if_no_windows(&app);
            return;
        }
        // WebView2 window creation must run outside the Windows event callback.
        if let Ok(window) = build_viewer(&app, &request.label) {
            let build = viewer_windows(&app)
                .windows
                .get_mut(&request.label)
                .map(|requests| std::mem::take(&mut requests.window_build));
            if matches!(build, Some(WindowBuild::FocusWhenBuilt)) {
                focus_window(&window);
            }
        } else {
            viewer_windows(&app).remove(&request.label);
            let message = "Could not open a new viewer window.";
            if let Some(source) = source {
                viewer_windows(&app).report_new_window_error(&source, message.into());
                exit_if_no_windows(&app);
            } else {
                let handle = app.clone();
                app.dialog()
                    .message(message)
                    .kind(MessageDialogKind::Error)
                    .show(move |_| exit_if_no_windows(&handle));
            }
        }
    });
}

fn exit_if_no_windows(app: &AppHandle) {
    let empty = viewer_windows(app).is_empty();
    if empty {
        app.exit(0);
    }
}

#[derive(Debug)]
enum ReadError {
    TooLarge,
    Io(io::Error),
}

fn size_limit_message() -> String {
    format!("The file exceeds the {MAX_DOCUMENT_MIB} MiB size limit.")
}

impl ReadError {
    fn message(&self, path: &Path) -> String {
        let reason = match self {
            Self::TooLarge => size_limit_message(),
            Self::Io(error) => match error.kind() {
                io::ErrorKind::NotFound => "The file was not found.",
                io::ErrorKind::PermissionDenied => "Access was denied.",
                io::ErrorKind::InvalidData => "The file is not valid UTF-8 text.",
                _ => "Could not read the file.",
            }
            .into(),
        };
        format!("{} – {reason}", path.display())
    }
}

fn read_markdown(path: &Path) -> Result<String, ReadError> {
    let file = fs::File::open(path).map_err(ReadError::Io)?;
    if file.metadata().map_err(ReadError::Io)?.len() > MAX_DOCUMENT_BYTES {
        return Err(ReadError::TooLarge);
    }
    read_text(file)
}

fn read_text(reader: impl Read) -> Result<String, ReadError> {
    let mut bytes = Vec::new();
    // The extra byte detects growth beyond the limit after the metadata check.
    reader
        .take(MAX_DOCUMENT_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(ReadError::Io)?;
    if bytes.len() as u64 > MAX_DOCUMENT_BYTES {
        return Err(ReadError::TooLarge);
    }
    let mut text = String::from_utf8(bytes)
        .map_err(|error| ReadError::Io(io::Error::new(io::ErrorKind::InvalidData, error)))?;
    if text.starts_with('\u{feff}') {
        text.drain(..'\u{feff}'.len_utf8());
    }
    Ok(text)
}

pub(crate) fn watch_documents(app: &AppHandle) {
    let handle = app.clone();
    app.manage(
        DocumentWatcher::start(move |(label, id), canonical| {
            let path = viewer_windows(&handle)
                .windows
                .get(label)
                .and_then(|requests| requests.active_document.as_ref())
                .filter(|active| active.document.id == *id)
                .map(|active| active.path.requested.clone());
            if let Some(path) = path {
                let result = read_markdown(&path);
                if let Some(requests) = viewer_windows(&handle).windows.get_mut(label) {
                    requests.refresh(*id, canonical, result);
                }
            }
        })
        .ok(),
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn document_reads_accept_the_limit_and_stop_one_byte_past_it() {
        #[derive(Default)]
        struct GrowingFile(usize);

        impl io::Read for GrowingFile {
            fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
                buffer.fill(b'x');
                self.0 += buffer.len();
                Ok(buffer.len())
            }
        }

        let valid = vec![b'x'; 10 * 1024 * 1024];
        assert_eq!(read_text(valid.as_slice()).unwrap().as_bytes(), valid);
        let oversized = valid.into_iter().chain([b'x']).collect::<Vec<_>>();
        assert!(matches!(
            read_text(oversized.as_slice()),
            Err(ReadError::TooLarge)
        ));

        let mut growing = GrowingFile::default();
        assert!(matches!(read_text(&mut growing), Err(ReadError::TooLarge)));
        assert_eq!(growing.0, 10 * 1024 * 1024 + 1);
    }

    #[test]
    fn an_oversized_refresh_keeps_the_last_readable_document_until_the_next_valid_save() {
        let mut requests = OpenRequests::default();
        let id = requests.begin(Navigation::Direct);
        requests.finish(
            id,
            Ok((DocumentPath::new("chapter.md"), "# Chapter".into())),
            None,
        );

        requests.refresh(id, None, Err(ReadError::TooLarge));
        let oversized = requests.view();
        assert_eq!(oversized.document.unwrap().text, "# Chapter");
        assert!(oversized.refresh_warning.unwrap().contains("10 MiB"));

        requests.refresh(id, None, Ok("# Chapter".into()));
        let recovered = requests.view();
        assert!(recovered.refresh_warning.is_none());
        assert_eq!(recovered.document.unwrap().id, id);
    }

    #[test]
    fn asks_for_a_drop_choice_only_when_a_document_is_open() {
        let mut requests = OpenRequests::default();
        let markdown = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../tests/fixtures/Markdown sample 世界.md");
        assert!(requests.begin_prompt(OpenPrompt::CheckingDrop));
        let open = requests.finish_drop_validation(Ok(DocumentPath::new(markdown)));
        assert!(requests.view().dropped_file.is_none());
        let (id, path) = open.expect("The drop opens directly");
        let text = read_markdown(&path.requested).unwrap();
        requests.finish(id, Ok((path, text)), None);
        assert_eq!(
            requests.view().document.unwrap().name,
            "Markdown sample 世界.md"
        );

        assert!(requests.begin_prompt(OpenPrompt::CheckingDrop));
        assert!(
            requests
                .finish_drop_validation(Ok(DocumentPath::new("Dropped.md")))
                .is_none()
        );
        assert_eq!(requests.view().dropped_file.as_deref(), Some("Dropped.md"));
        assert_eq!(
            requests.view().document.unwrap().name,
            "Markdown sample 世界.md"
        );
    }

    #[test]
    fn reads_only_one_markdown_file_from_a_drop() {
        let read_drop = |paths| {
            let path = dropped_markdown(paths)?;
            let text = read_markdown(&path).map_err(|error| error.message(&path))?;
            Ok::<_, String>((path, text))
        };
        let project = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
        let fixtures = project.join("tests").join("fixtures");
        let markdown = fixtures.join("Markdown sample 世界.md");
        let (path, text) = read_drop(vec![markdown.clone()]).unwrap();
        assert_eq!(path, markdown);
        assert!(text.contains("# Markdown and Mermaid sample"));

        assert!(
            read_drop(vec![markdown.clone(), markdown.clone()])
                .err()
                .unwrap()
                .contains("Drop exactly one Markdown file.")
        );
        assert!(read_drop(vec![fixtures]).is_err());
        assert!(read_drop(vec![project.join("package.json")]).is_err());
        assert!(
            read_drop(vec![markdown.with_file_name("Missing.markdown")])
                .err()
                .unwrap()
                .contains("The file was not found.")
        );
    }

    #[test]
    fn keeps_back_history_across_read_errors_and_restores_the_reading_position() {
        let mut requests = OpenRequests::default();
        let home = requests.begin(Navigation::Direct);
        requests.finish(
            home,
            Ok((DocumentPath::new("Overview.md"), "# Overview".into())),
            None,
        );

        let missing = requests.begin(Navigation::FollowLink(ReadingPosition::default()));
        requests.finish(missing, Err("The file was not found.".into()), None);
        assert_eq!(requests.view().document.unwrap().id, home);
        assert!(requests.begin_back(home).is_none());

        let intermediate = requests.begin(Navigation::FollowLink(ReadingPosition {
            scroll_top: 840.5,
            block: Some(ReadingBlock {
                index: 12,
                offset: 7.5,
            }),
        }));
        requests.finish(
            intermediate,
            Ok((
                DocumentPath::new("Intermediate.md"),
                "# Intermediate".into(),
            )),
            None,
        );
        let target = requests.begin(Navigation::FollowLink(ReadingPosition::default()));
        requests.finish(
            target,
            Ok((DocumentPath::new("Destination.md"), "# Destination".into())),
            None,
        );
        assert!(requests.begin_back(home).is_none());

        let (failed_back, path) = requests.begin_back(target).expect("The reader can go back");
        assert_eq!(path, Path::new("Intermediate.md"));
        requests.finish(failed_back, Err("The file was not found.".into()), None);
        assert_eq!(requests.view().document.unwrap().id, target);
        assert!(requests.view().error.is_some());

        let (back, path) = requests
            .begin_back(target)
            .expect("Older documents are still reachable");
        assert_eq!(path, Path::new("Overview.md"));
        requests.finish(
            back,
            Ok((DocumentPath::new(path), "# Updated overview".into())),
            None,
        );
        let previous = requests.view().document.unwrap();
        assert_eq!(previous.text, "# Updated overview");
        let position = previous.position.unwrap();
        assert_eq!(position.scroll_top, 840.5);
        let block = position.block.unwrap();
        assert_eq!(block.index, 12);
        assert_eq!(block.offset, 7.5);
        assert!(requests.begin_back(back).is_none());
    }

    #[test]
    fn going_back_can_continue_after_focusing_a_document_in_another_window() {
        let mut requests = OpenRequests::default();
        let first = requests.begin(Navigation::Direct);
        requests.finish(
            first,
            Ok((DocumentPath::new("First.md"), String::new())),
            None,
        );
        let second = requests.begin(Navigation::FollowLink(ReadingPosition::default()));
        requests.finish(
            second,
            Ok((DocumentPath::new("Second.md"), String::new())),
            None,
        );
        let third = requests.begin(Navigation::FollowLink(ReadingPosition::default()));
        requests.finish(
            third,
            Ok((DocumentPath::new("Third.md"), String::new())),
            None,
        );

        let (_, previous) = requests.begin_back(third).unwrap();
        assert_eq!(previous, Path::new("Second.md"));
        requests.finish_reopen();

        assert_eq!(requests.view().document.unwrap().id, third);
        let (_, previous) = requests.begin_back(third).unwrap();
        assert_eq!(previous, Path::new("First.md"));
    }

    #[test]
    fn a_new_window_error_only_appears_on_its_source_document() {
        let mut requests = OpenRequests::default();
        let source_document = requests.begin(Navigation::Direct);
        requests.finish(
            source_document,
            Ok((DocumentPath::new("Source.md"), String::new())),
            None,
        );
        let pending = requests.begin(Navigation::FollowLink(ReadingPosition::default()));
        let source = requests.new_window_source("main");
        let message = "The file was not found.";

        requests.report_new_window_error(&source, message.into());
        assert_eq!(requests.view().error.as_deref(), Some(message));

        requests.finish(
            pending,
            Ok((DocumentPath::new("Destination.md"), String::new())),
            None,
        );
        requests.report_new_window_error(&source, message.into());
        assert_eq!(requests.view().document.unwrap().id, pending);
        assert!(requests.view().error.is_none());
    }

    #[test]
    fn publishes_only_the_newest_overlapping_open_result_to_the_reader() {
        let document = |name: &str| (DocumentPath::new(name), String::new());
        let (sender, updates) = mpsc::channel::<DocumentView>();
        let mut requests = OpenRequests {
            subscriber: Some(Channel::new(move |message| {
                sender
                    .send(message.deserialize()?)
                    .expect("reader is listening");
                Ok(())
            })),
            ..OpenRequests::default()
        };

        let baseline = requests.begin(Navigation::Direct);
        requests.finish(baseline, Ok(document("Previous.md")), None);
        assert_eq!(
            updates.try_recv().unwrap().document.unwrap().name,
            "Previous.md"
        );

        let older = requests.begin(Navigation::Direct);
        let newer = requests.begin(Navigation::Direct);
        requests.finish(newer, Err("The new file was not found.".into()), None);
        requests.finish(older, Ok(document("Too late.md")), None);
        let failed_open = updates.try_recv().unwrap();
        assert_eq!(failed_open.document.unwrap().name, "Previous.md");
        assert_eq!(
            failed_open.error.as_deref(),
            Some("The new file was not found.")
        );

        let older_success = requests.begin(Navigation::Direct);
        let older_error = requests.begin(Navigation::Direct);
        let newer = requests.begin(Navigation::Direct);
        requests.finish(newer, Ok(document("Current.markdown")), None);
        requests.finish(older_success, Ok(document("Too late.md")), None);
        requests.finish(older_error, Err("Late read error".into()), None);
        let successful_open = updates.try_recv().unwrap();
        assert_eq!(successful_open.document.unwrap().name, "Current.markdown");
        assert!(successful_open.error.is_none());
        assert!(updates.try_recv().is_err());

        requests.refresh(baseline, None, Ok("Late change".into()));
        requests.refresh(newer, None, Ok(String::new()));
        assert!(updates.try_recv().is_err());

        requests.refresh(newer, None, Ok("Saved change".into()));
        let refreshed = updates.try_recv().unwrap().document.unwrap();
        assert_eq!(refreshed.id, newer);
        assert_eq!(refreshed.text, "Saved change");
        requests.refresh(newer, None, Ok("Saved change".into()));
        assert!(updates.try_recv().is_err());
    }
}

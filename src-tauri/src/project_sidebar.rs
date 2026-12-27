use crate::documents::is_markdown;
use serde::Serialize;
use std::{
    collections::{HashMap, HashSet},
    ffi::OsStr,
    fmt::Write,
    fs, io,
    path::{Path, PathBuf},
};

#[derive(Clone)]
pub(crate) struct ProjectFile {
    pub(crate) requested: PathBuf,
    pub(crate) canonical: PathBuf,
}

#[derive(Clone, Serialize)]
#[cfg_attr(test, derive(serde::Deserialize))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectLocation {
    #[serde(skip)]
    pub(crate) root: PathBuf,
    pub(crate) id: String,
    current_file_id: Option<String>,
    current_folder_ids: Vec<String>,
}

#[derive(Serialize)]
pub(crate) struct ProjectItem {
    id: String,
    name: String,
}

struct FolderListing {
    directories: Vec<ProjectItem>,
    files: Vec<ProjectItem>,
    paths: HashMap<String, ProjectFile>,
    children: HashMap<String, PathBuf>,
}

fn read_folder(root: &Path, directory: &Path) -> io::Result<FolderListing> {
    if !is_project_path(root, directory) || directory.canonicalize()? != directory {
        return Err(io::Error::other("The folder has moved."));
    }
    let mut listing = FolderListing {
        directories: Vec::new(),
        files: Vec::new(),
        paths: HashMap::new(),
        children: HashMap::new(),
    };
    for entry in fs::read_dir(directory)?.flatten() {
        let Some((folder, file)) = project_entry(root, entry) else {
            continue;
        };
        let id = entry_id(root, &file.requested);
        let item = ProjectItem {
            id: id.clone(),
            name: display_name(&file.requested),
        };
        if folder {
            listing.directories.push(item);
            listing.children.insert(id, file.requested);
        } else {
            listing.files.push(item);
            listing.paths.insert(id, file);
        }
    }
    Ok(listing)
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum ProjectScanEvent {
    Started {
        root: String,
        name: String,
        #[serde(rename = "pollGit")]
        poll_git: bool,
    },
    Changed,
}

pub(crate) struct ProjectTree {
    root: PathBuf,
    watcher: Option<notify::RecommendedWatcher>,
    recursive: bool,
    watched: HashMap<String, PathBuf>,
    open: HashMap<String, FolderListing>,
}

impl ProjectTree {
    pub(crate) fn new(
        root: PathBuf,
        watcher: Option<notify::RecommendedWatcher>,
        recursive: bool,
    ) -> Self {
        Self {
            root,
            watcher,
            recursive,
            watched: HashMap::new(),
            open: HashMap::new(),
        }
    }

    pub(crate) fn started(&self) -> ProjectScanEvent {
        ProjectScanEvent::Started {
            root: self.root.to_string_lossy().into_owned(),
            name: display_name(&self.root),
            poll_git: !self.recursive && self.root.join(".git").exists(),
        }
    }

    // Only IDs issued by a currently open parent may be used for navigation.
    fn directory(&self, id: &str) -> Option<&PathBuf> {
        if id.is_empty() {
            return Some(&self.root);
        }
        self.open
            .values()
            .find_map(|listing| listing.children.get(id))
    }

    pub(crate) fn file(&self, id: &str) -> Option<ProjectFile> {
        self.open
            .values()
            .find_map(|listing| listing.paths.get(id))
            .cloned()
    }

    pub(crate) fn load(&mut self, id: String) -> io::Result<FolderView> {
        use notify::{RecursiveMode, Watcher};
        let path = self
            .directory(&id)
            .cloned()
            .ok_or_else(|| io::Error::other("Unknown folder"))?;
        if path.canonicalize()? != path {
            return Err(io::Error::other("The folder has moved."));
        }
        let key = if self.recursive { "" } else { id.as_str() };
        let target = if self.recursive { &self.root } else { &path };
        let mode = if self.recursive {
            RecursiveMode::Recursive
        } else {
            RecursiveMode::NonRecursive
        };
        // Subscribe first so a change during enumeration schedules another read.
        if !self.watched.contains_key(key)
            && let Some(watcher) = &mut self.watcher
            && watcher.watch(target, mode).is_ok()
        {
            self.watched.insert(key.to_owned(), target.clone());
        }
        let mut listing = read_folder(&self.root, &path)?;
        let view = FolderView {
            directories: std::mem::take(&mut listing.directories),
            files: std::mem::take(&mut listing.files),
            watching: self.watched.contains_key(key),
        };
        self.open.insert(id, listing);
        Ok(view)
    }

    pub(crate) fn close(&mut self, id: &str) {
        use notify::Watcher;
        if let Some(listing) = self.open.remove(id) {
            for child in listing.children.keys() {
                if self.open.contains_key(child) {
                    self.close(child);
                }
            }
        }
        if !self.recursive
            && let Some(path) = self.watched.remove(id)
        {
            if let Some(watcher) = &mut self.watcher {
                let _ = watcher.unwatch(&path);
            }
        }
    }
}

#[derive(Serialize)]
pub(crate) struct FolderView {
    directories: Vec<ProjectItem>,
    files: Vec<ProjectItem>,
    watching: bool,
}

impl ProjectLocation {
    pub(crate) fn find(document: &Path) -> io::Result<Option<Self>> {
        let directory = document
            .parent()
            .filter(|path| !path.as_os_str().is_empty());
        let directory = std::path::absolute(directory.unwrap_or_else(|| Path::new(".")))?;
        let mut ancestor = directory.as_path();
        let resolved = loop {
            match fs::canonicalize(ancestor) {
                Ok(path) => break path,
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    // The viewer may still show the last readable version after a directory moved.
                    let Some(parent) = ancestor.parent() else {
                        return Ok(None);
                    };
                    ancestor = parent;
                }
                Err(error) => return Err(error),
            }
        };
        let project_root = resolved.ancestors().find(|path| path.join(".git").exists());
        let Some(root) =
            project_root.or_else(|| (ancestor == directory).then_some(resolved.as_path()))
        else {
            return Ok(None);
        };

        let current_file_id = document
            .file_name()
            .filter(|_| ancestor == directory)
            .map(|name| {
                let current_file = resolved.join(name);
                #[cfg(windows)]
                let current_file = windows_entry_name(&current_file)
                    .map_or(current_file, |name| resolved.join(name));
                entry_id(root, &current_file)
            });
        Ok(Some(Self {
            root: root.into(),
            id: path_id(root),
            current_file_id,
            current_folder_ids: folder_items(root, &resolved)
                .into_iter()
                .map(|item| item.id)
                .collect(),
        }))
    }

    pub(crate) fn folders_to_directory(&self, canonical: &Path) -> Option<Vec<ProjectItem>> {
        is_project_path(&self.root, canonical).then(|| folder_items(&self.root, canonical))
    }
}

fn project_entry(root: &Path, entry: fs::DirEntry) -> Option<(bool, ProjectFile)> {
    if is_git_metadata(&entry.file_name()) {
        return None;
    }
    let path = entry.path();
    let markdown = is_markdown(&path);
    if !markdown && !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
        return None;
    }

    let metadata = entry.metadata().ok()?;
    let canonical = if can_redirect(&metadata) {
        let canonical = fs::canonicalize(&path).ok()?;
        if !is_project_path(root, &canonical) {
            return None;
        }
        canonical
    } else {
        path.clone()
    };
    // Avoid following directory aliases, which can create cycles and duplicate trees.
    let is_directory = metadata.is_dir() && canonical == path;
    let is_markdown_file =
        markdown && (metadata.is_file() || (metadata.is_symlink() && canonical.is_file()));
    (is_directory || is_markdown_file).then_some((
        is_directory,
        ProjectFile {
            requested: path,
            canonical,
        },
    ))
}

fn folder_items(root: &Path, directory: &Path) -> Vec<ProjectItem> {
    let mut folders: Vec<_> = directory
        .ancestors()
        .take_while(|path| *path != root)
        .map(|path| ProjectItem {
            id: entry_id(root, path),
            name: display_name(path),
        })
        .collect();
    folders.reverse();
    folders
}

fn display_name(path: &Path) -> String {
    path.file_name()
        .unwrap_or(path.as_os_str())
        .to_string_lossy()
        .into_owned()
}

fn is_git_metadata(name: &OsStr) -> bool {
    name == ".git" || (cfg!(windows) && name.eq_ignore_ascii_case(".git"))
}

fn is_project_path(root: &Path, canonical: &Path) -> bool {
    canonical.strip_prefix(root).is_ok_and(|relative| {
        !relative
            .components()
            .any(|part| is_git_metadata(part.as_os_str()))
    })
}

#[cfg(windows)]
fn windows_entry_name(path: &Path) -> Option<std::ffi::OsString> {
    use std::{
        ffi::OsString,
        os::windows::ffi::{OsStrExt, OsStringExt},
    };
    use windows_sys::Win32::{
        Foundation::INVALID_HANDLE_VALUE,
        Storage::FileSystem::{FindClose, FindFirstFileW, WIN32_FIND_DATAW},
    };

    let name = path.file_name()?;
    if name
        .as_encoded_bytes()
        .iter()
        .any(|byte| matches!(byte, 0 | b'*' | b'?'))
    {
        return None;
    }
    let pattern: Vec<_> = path.as_os_str().encode_wide().chain([0]).collect();
    let mut entry = WIN32_FIND_DATAW::default();
    // SAFETY: The lookup takes a NUL-terminated path and writes to the initialized result buffer.
    let handle = unsafe { FindFirstFileW(pattern.as_ptr(), &mut entry) };
    if handle == INVALID_HANDLE_VALUE {
        return None;
    }
    // SAFETY: A successful search returned this handle, which is closed exactly once.
    unsafe { FindClose(handle) };
    let end = entry.cFileName.iter().position(|&unit| unit == 0)?;
    Some(OsString::from_wide(&entry.cFileName[..end]))
}

#[cfg(windows)]
fn can_redirect(metadata: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
fn can_redirect(metadata: &fs::Metadata) -> bool {
    metadata.is_symlink()
}

fn entry_id(root: &Path, path: &Path) -> String {
    path_id(
        path.strip_prefix(root)
            .expect("Project entry is inside its root"),
    )
}

fn path_id(path: &Path) -> String {
    // Keep distinct native paths separate even if their display names lose encoding information.
    let bytes = path.as_os_str().as_encoded_bytes();
    let mut id = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        write!(&mut id, "{byte:02x}").expect("Writing to a string cannot fail");
    }
    id
}

fn git_command(root: &Path) -> Option<std::process::Command> {
    if !root.join(".git").exists() {
        return None;
    }
    let mut git = std::process::Command::new("git");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        git.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    git.current_dir(root)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_LAZY_FETCH", "1")
        .args(["--no-optional-locks", "-c", "core.fsmonitor=false"]);
    Some(git)
}

fn git_status(root: &Path) -> Option<Vec<u8>> {
    let output = git_command(root)?
        .args([
            "status",
            "--porcelain=v1",
            "-z",
            "--no-renames",
            "--untracked-files=all",
            "--ignore-submodules=all",
            "--",
            ":(icase)*.md",
            ":(icase)*.markdown",
        ])
        .output()
        .ok()?;
    output.status.success().then_some(output.stdout)
}

#[derive(Serialize)]
pub(crate) struct ProjectUpdate {
    pub(crate) marks: Option<HashMap<String, &'static str>>,
    pub(crate) folders: Option<HashSet<String>>,
}

fn status_paths(bytes: &[u8]) -> impl Iterator<Item = (PathBuf, &'static str)> {
    bytes.split(|byte| *byte == 0).filter_map(|record| {
        let [x, y, b' ', name @ ..] = record else {
            return None;
        };
        #[cfg(unix)]
        let path = {
            use std::os::unix::ffi::OsStrExt;
            PathBuf::from(OsStr::from_bytes(name))
        };
        #[cfg(not(unix))]
        let path = PathBuf::from(std::str::from_utf8(name).ok()?.replace('/', "\\"));
        if !is_markdown(&path)
            || !path
                .components()
                .all(|part| matches!(part, std::path::Component::Normal(_)))
        {
            return None;
        }
        let mark = match (*x, *y) {
            (b'?', b'?') | (b'A', b' ' | b'M') | (b' ', b'A') => "new",
            _ => "modified",
        };
        Some((path, mark))
    })
}

pub(crate) fn git_marks(root: &Path) -> HashMap<String, &'static str> {
    project_marks(root, &git_status(root).unwrap_or_default())
}

#[derive(Debug, PartialEq, Serialize)]
pub(crate) struct GitChange {
    start: usize,
    end: usize,
    kind: &'static str,
}

fn changed_lines(patch: &[u8]) -> Vec<GitChange> {
    patch
        .split(|&byte| byte == b'\n')
        .filter_map(|line| {
            let header = std::str::from_utf8(line.strip_prefix(b"@@ -")?).ok()?;
            let (old, rest) = header.split_once(" +")?;
            let (new, _) = rest.split_once(" @@")?;
            let (start, count) = new.split_once(',').unwrap_or((new, "1"));
            let start = start.parse::<usize>().ok()?;
            let count = count.parse::<usize>().ok()?;
            Some(GitChange {
                start,
                end: start.checked_add(count.saturating_sub(1))?,
                // For an empty new range Git gives the line just before the gap.
                kind: if count == 0 {
                    "deleted"
                } else if old.ends_with(",0") {
                    "new"
                } else {
                    "modified"
                },
            })
        })
        .collect()
}

pub(crate) fn document_changes(root: &Path, path: &Path) -> Option<Vec<GitChange>> {
    if !is_project_path(root, path) {
        return None;
    }
    let output = git_command(root)?
        .args([
            "--literal-pathspecs",
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--no-renames",
            "--unified=0",
            "--inter-hunk-context=0",
            "HEAD",
            "--",
        ])
        .arg(path.strip_prefix(root).ok()?)
        .output()
        .ok()?;
    output
        .status
        .success()
        .then(|| changed_lines(&output.stdout))
}

#[test]
fn reads_current_line_ranges_and_deletion_gaps() {
    let changes = changed_lines(
        b"@@ -1 +0,0 @@\n@@ -3 +2 @@\n-old\n+new\n@@ -4,0 +4,2 @@ title\n@@ -9,2 +10,0 @@\n",
    );
    assert_eq!(
        changes,
        [
            GitChange {
                start: 0,
                end: 0,
                kind: "deleted"
            },
            GitChange {
                start: 2,
                end: 2,
                kind: "modified"
            },
            GitChange {
                start: 4,
                end: 5,
                kind: "new"
            },
            GitChange {
                start: 10,
                end: 10,
                kind: "deleted"
            },
        ]
    );
}

fn project_marks(root: &Path, status: &[u8]) -> HashMap<String, &'static str> {
    let mut marks = HashMap::new();
    for (path, mark) in status_paths(status) {
        if !root.join(&path).is_file() {
            continue;
        }
        // Relative ancestors include the file itself and the empty project root.
        for ancestor in path.ancestors() {
            let current = marks.entry(path_id(ancestor)).or_insert(mark);
            if *current != mark {
                *current = "both";
            }
        }
    }
    marks
}

#[derive(Default)]
pub(crate) struct Changes {
    pub(crate) paths: HashSet<PathBuf>,
    pub(crate) git: bool,
}

impl Changes {
    fn record(&mut self, root: &Path, result: notify::Result<notify::Event>) -> bool {
        use notify::{EventKind, event::ModifyKind};
        let pending = self.git || !self.paths.is_empty();
        let Ok(event) = result else {
            self.paths.insert(root.to_owned());
            return !pending;
        };
        if event.need_rescan() {
            self.paths.insert(root.to_owned());
        }
        let structural = matches!(
            event.kind,
            EventKind::Create(_)
                | EventKind::Remove(_)
                | EventKind::Modify(ModifyKind::Name(_))
                | EventKind::Any
        );
        for path in event.paths {
            if let Ok(meta) = path.strip_prefix(root.join(".git")) {
                self.git |= matches!(meta.to_str(), Some("index" | "HEAD" | "packed-refs"))
                    || meta.starts_with("refs/heads")
                    || meta == Path::new("info/exclude");
            } else if path.ends_with(".gitignore") || path.ends_with(".git") {
                self.git = true;
            } else if !is_project_path(root, &path) {
                continue;
            } else if !structural {
                // Content edits affect Git colors but not directory listings.
                self.git |= is_markdown(&path);
            } else {
                if self.paths.len() >= 4096 {
                    self.paths.clear();
                    self.paths.insert(root.to_owned());
                }
                if !self.paths.contains(root) {
                    self.paths.insert(path);
                }
            }
        }
        !pending && (self.git || !self.paths.is_empty())
    }

    pub(crate) fn folders(&self, root: &Path) -> Option<HashSet<String>> {
        if self.paths.contains(root) {
            return None;
        }
        Some(
            self.paths
                .iter()
                .filter_map(|path| path.parent())
                .map(|parent| entry_id(root, parent))
                .collect(),
        )
    }
}

pub(crate) fn watch_project(
    root: &Path,
    changes: std::sync::Arc<std::sync::Mutex<Changes>>,
    signal: impl Fn() + Send + 'static,
) -> notify::Result<notify::RecommendedWatcher> {
    use notify::{Config, EventKindMask, RecommendedWatcher, Watcher};
    let project = root.to_owned();
    let config = Config::default()
        .with_follow_symlinks(false)
        .with_event_kinds(
            EventKindMask::CREATE
                | EventKindMask::REMOVE
                | EventKindMask::MODIFY_NAME
                | EventKindMask::MODIFY_DATA,
        );
    RecommendedWatcher::new(
        move |event| {
            if changes.lock().unwrap().record(&project, event) {
                signal();
            }
        },
        config,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture(PathBuf);

    impl Fixture {
        fn new(name: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "quick-open-md-project-{}-{name}",
                std::process::id()
            ));
            fs::create_dir(&path).unwrap();
            Self(path)
        }

        fn write(&self, path: &str) -> PathBuf {
            let path = self.0.join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, "# Fixture").unwrap();
            path
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn reveals_empty_project_directories_without_including_git_metadata_or_outside_folders() {
        let fixture = Fixture::new("linked-folders");
        let current = fixture.write("manual/docs/index.md");
        fixture.write("manual/.git/config");
        let project = ProjectLocation::find(&current).unwrap().unwrap();
        let empty = project.root.join("docs").join("empty folder");
        fs::create_dir(&empty).unwrap();
        let folders = project
            .folders_to_directory(&empty.canonicalize().unwrap())
            .unwrap();

        assert_eq!(
            folders
                .iter()
                .map(|folder| folder.name.as_str())
                .collect::<Vec<_>>(),
            ["docs", "empty folder"]
        );
        let listing = read_folder(&project.root, &project.root).unwrap();
        assert_eq!(folders[0].id, listing.directories[0].id);
        assert!(
            project
                .folders_to_directory(&project.root)
                .unwrap()
                .is_empty()
        );
        assert!(
            project
                .folders_to_directory(&project.root.join(".git"))
                .is_none()
        );
        assert!(
            project
                .folders_to_directory(project.root.parent().unwrap())
                .is_none()
        );
    }

    #[test]
    fn watches_ignored_files_without_marking_them_as_new() {
        use std::{
            process::Command,
            sync::{Arc, Mutex, mpsc},
        };
        let fixture = Fixture::new("watch");
        let root = fixture.0.canonicalize().unwrap();
        assert!(
            Command::new("git")
                .current_dir(&root)
                .args(["init", "-q"])
                .status()
                .unwrap()
                .success()
        );
        fs::write(root.join(".gitignore"), "private/\n").unwrap();
        fs::create_dir(root.join("private")).unwrap();
        fixture.write("Guide.MARKDOWN");
        let changes = Arc::new(Mutex::new(Changes::default()));
        let (send, receive) = mpsc::channel();
        let watcher = watch_project(&root, changes.clone(), move || {
            let _ = send.send(());
        })
        .unwrap();
        use std::time::{Duration, Instant};
        let mut tree = ProjectTree::new(root.clone(), Some(watcher), false);
        let view = tree.load(String::new()).unwrap();
        assert_eq!(tree.watched.len(), 1);
        let private = view.directories[0].id.clone();
        assert!(tree.load(private.clone()).unwrap().watching);
        assert_eq!(tree.watched.len(), 2);
        let note = root.join("private/note.md");
        fs::write(&note, "draft").unwrap();
        let next = || {
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                receive
                    .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                    .unwrap();
                let pending = std::mem::take(&mut *changes.lock().unwrap());
                if pending.paths.contains(&note) {
                    assert!(pending.folders(&root).unwrap().contains(&private));
                    break;
                }
            }
        };
        next();
        let file = tree.load(private.clone()).unwrap().files.remove(0);
        assert_eq!(tree.file(&file.id).unwrap().requested, note);
        let marks = git_marks(&root);
        assert_eq!(marks.len(), 2);
        assert_eq!(marks[""], "new");
        assert_eq!(marks[&path_id(Path::new("Guide.MARKDOWN"))], "new");
        fs::remove_file(&note).unwrap();
        next();
        assert!(tree.load(private.clone()).unwrap().files.is_empty());
        tree.close(&private);
        assert_eq!(tree.watched.len(), 1);
        assert!(tree.file(&file.id).is_none());
    }

    #[test]
    fn propagates_both_git_states_to_common_ancestors_only() {
        let fixture = Fixture::new("folder-marks");
        fixture.write("docs/guides/new.md");
        fixture.write("docs/other/edited.md");
        let marks = project_marks(
            &fixture.0,
            b"?? docs/guides/new.md\0 M docs/other/edited.md\0",
        );
        let docs = Path::new("docs");
        assert_eq!(marks[""], "both");
        assert_eq!(marks[&path_id(docs)], "both");
        assert_eq!(marks[&path_id(&docs.join("guides"))], "new");
        assert_eq!(marks[&path_id(&docs.join("other"))], "modified");
        assert!(project_marks(&fixture.0, b"").is_empty());
    }

    #[test]
    fn identifies_git_changes() {
        let changes: HashMap<_, _> =
            status_paths(b"?? docs/new file.MD\0 M edited.markdown\0AM added.md\0?? ignore.txt\0")
                .collect();
        assert_eq!(changes.len(), 3);
        assert_eq!(changes[&Path::new("docs").join("new file.MD")], "new");
        assert_eq!(changes[Path::new("edited.markdown")], "modified");
        assert_eq!(changes[Path::new("added.md")], "new");
    }

    #[test]
    fn browses_only_markdown_in_the_nearest_git_project() {
        let fixture = Fixture::new("git");
        fixture.write("outer/.git/hidden.md");
        fixture.write("outer/outside.md");
        fixture.write("outer/manual/.git/hidden.md");
        fixture.write("outer/manual/vendor/.git/hidden.md");
        fixture.write("outer/manual/src/data.txt");
        fixture.write("outer/manual/README.MD");
        let guide_path = fixture.write("outer/manual/docs/section/deep/Guide.MARKDOWN");
        let current = fixture.write("outer/manual/docs/index.md");

        let location = ProjectLocation::find(&current).unwrap().unwrap();
        let guide_location = ProjectLocation::find(&guide_path).unwrap().unwrap();
        assert_eq!(location.id, guide_location.id);
        assert_ne!(location.current_file_id, guide_location.current_file_id);
        let mut tree = ProjectTree::new(location.root, None, false);
        let view = tree.load(String::new()).unwrap();
        assert_eq!(view.files.len(), 1);
        assert_eq!(view.files[0].name, "README.MD");
        assert_eq!(view.directories.len(), 3);
        assert!(
            tree.load(guide_location.current_folder_ids[2].clone())
                .is_err()
        );
        for id in guide_location.current_folder_ids {
            tree.load(id).unwrap();
        }
        assert!(
            tree.file(guide_location.current_file_id.as_ref().unwrap())
                .is_some()
        );
        assert!(
            tree.file(location.current_file_id.as_ref().unwrap())
                .is_some()
        );
        tree.close(&location.current_folder_ids[0]);
        assert_eq!(tree.open.len(), 1);
        assert!(
            tree.file(guide_location.current_file_id.as_ref().unwrap())
                .is_none()
        );
    }

    #[test]
    fn browses_from_the_document_folder_when_there_is_no_git_directory() {
        let fixture = Fixture::new("standalone");
        fixture.write("parent/Outside.md");
        fixture.write("parent/sibling/Other.md");
        let current = fixture.write("parent/docs/Current.md");
        fixture.write("parent/docs/.git");
        fixture.write("parent/docs/nested/Guide.MARKDOWN");

        let location = ProjectLocation::find(&current).unwrap().unwrap();
        assert_eq!(
            location.root,
            current.parent().unwrap().canonicalize().unwrap()
        );
        let view = read_folder(&location.root, &location.root).unwrap();
        assert_eq!(view.files.len(), 1);
        assert_eq!(view.files[0].name, "Current.md");
        assert_eq!(view.directories[0].name, "nested");
        let vanished = fixture.0.join("missing/notes.md");
        assert!(ProjectLocation::find(&vanished).unwrap().is_none());
    }

    #[cfg(windows)]
    #[test]
    fn identifies_the_scanned_file_when_opened_with_different_casing() {
        let fixture = Fixture::new("filename-casing");
        let current = fixture.write("repo/Docs/Guide.md");
        fixture.write("repo/.git/config");
        let requested = current.with_file_name("guide.MD");
        assert!(requested.is_file());

        let location = ProjectLocation::find(&requested).unwrap().unwrap();
        let view = read_folder(&location.root, &location.root.join("Docs")).unwrap();
        let files = &view.files;
        assert_eq!(files[0].name, "Guide.md");
        assert_eq!(location.current_file_id.as_ref(), Some(&files[0].id));
    }

    #[cfg(windows)]
    #[test]
    fn identifies_the_scanned_alias_when_opened_with_different_casing() {
        use std::os::windows::fs::symlink_file;
        use windows_sys::Win32::Foundation::ERROR_PRIVILEGE_NOT_HELD;

        let fixture = Fixture::new("alias-casing");
        let target = fixture.write("repo/Docs/Guide.md");
        fixture.write("repo/.git/config");
        if let Err(error) = symlink_file(&target, target.with_file_name("Alias.md")) {
            if error.raw_os_error() == Some(ERROR_PRIVILEGE_NOT_HELD as i32) {
                eprintln!("Skipping the symlink check because Windows denied symlink creation.");
                return;
            }
            panic!("Could not create the Markdown symlink: {error}");
        }

        let requested = target.with_file_name("alias.MD");
        assert!(requested.is_file());
        let location = ProjectLocation::find(&requested).unwrap().unwrap();
        let view = read_folder(&location.root, &location.root.join("Docs")).unwrap();
        let alias = view
            .files
            .iter()
            .find(|file| file.name == "Alias.md")
            .unwrap();
        assert_eq!(location.current_file_id.as_ref(), Some(&alias.id));
    }

    #[test]
    fn loads_only_expanded_folders_and_rereads_on_reopen() {
        let fixture = Fixture::new("lazy");
        let current = fixture.write("repo/index.md");
        fixture.write("repo/.git/hidden.md");
        fixture.write("repo/node_modules/package/Guide.md");
        let root = ProjectLocation::find(&current).unwrap().unwrap().root;
        let mut tree = ProjectTree::new(root, None, false);
        let view = tree.load(String::new()).unwrap();
        let modules = view.directories[0].id.clone();
        assert_eq!(tree.open.len(), 1);
        assert_eq!(view.files.len(), 1);
        let package = tree.load(modules.clone()).unwrap().directories[0]
            .id
            .clone();
        assert_eq!(tree.load(package.clone()).unwrap().files.len(), 1);
        tree.close(&modules);
        assert_eq!(tree.open.len(), 1);
        fixture.write("repo/node_modules/package/new.md");
        tree.load(modules).unwrap();
        assert_eq!(tree.load(package).unwrap().files.len(), 2);
    }

    #[cfg(unix)]
    #[test]
    fn follows_only_markdown_file_aliases_within_the_root() {
        use std::os::unix::fs::symlink;

        let fixture = Fixture::new("aliases");
        let readme = fixture.write("repo/README.MD");
        fixture.write("repo/.git/hidden.md");
        let outside = fixture.write("outside.md");
        let root = ProjectLocation::find(&readme).unwrap().unwrap().root;
        symlink(&readme, root.join("alias.md")).unwrap();
        symlink(outside, root.join("escape.md")).unwrap();
        symlink(root.join(".git/hidden.md"), root.join("metadata.md")).unwrap();
        symlink(&root, root.join("cycle")).unwrap();

        let listing = read_folder(&root, &root).unwrap();
        assert_eq!(listing.paths.len(), 2);
        let alias = listing
            .paths
            .values()
            .find(|file| file.requested.ends_with("alias.md"))
            .unwrap();
        assert_eq!(alias.canonical, readme.canonicalize().unwrap());
    }
}

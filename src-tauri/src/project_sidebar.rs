use crate::documents::is_markdown;
use serde::Serialize;
use std::{
    collections::VecDeque,
    ffi::OsStr,
    fmt::Write,
    fs, io,
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::{Duration, Instant},
};

const ENTRIES_PER_BATCH: usize = 64;
const SCAN_TIME_PER_BATCH: Duration = Duration::from_millis(8);
const SCAN_PAUSE: Duration = Duration::from_millis(40);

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
}

#[derive(Serialize)]
pub(crate) struct ProjectItem {
    id: String,
    name: String,
}

#[derive(Serialize)]
pub(crate) struct ProjectFolderFiles {
    folders: Vec<ProjectItem>,
    files: Vec<ProjectItem>,
}

pub(crate) struct ProjectBatch {
    pub(crate) groups: Vec<ProjectFolderFiles>,
    pub(crate) paths: Vec<(String, ProjectFile)>,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum ProjectScanEvent {
    Started { root: String, name: String },
    Found { groups: Vec<ProjectFolderFiles> },
    Finished,
    Failed,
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
        let project_root = resolved.ancestors().find(|path| path.join(".git").is_dir());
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
        }))
    }

    pub(crate) fn folders_to_directory(&self, canonical: &Path) -> Option<Vec<ProjectItem>> {
        is_project_path(&self.root, canonical).then(|| folder_items(&self.root, canonical))
    }
}

impl ProjectScanEvent {
    pub(crate) fn started(root: &Path) -> Self {
        Self::Started {
            root: root.to_string_lossy().into_owned(),
            name: display_name(root),
        }
    }
}

pub(crate) fn scan_project(
    root: &Path,
    cancelled: &AtomicBool,
    mut publish: impl FnMut(ProjectBatch) -> bool,
) -> io::Result<()> {
    let mut pending = VecDeque::from([root.to_owned()]);
    let mut files = Vec::new();
    let mut entries = 0;
    let mut started = Instant::now();

    let mut checkpoint = |files: &mut Vec<ProjectFile>| {
        if cancelled.load(Ordering::Relaxed) {
            return false;
        }
        if entries >= ENTRIES_PER_BATCH || started.elapsed() >= SCAN_TIME_PER_BATCH {
            if !files.is_empty() && !publish(batch(root, std::mem::take(files))) {
                return false;
            }
            thread::sleep(SCAN_PAUSE);
            entries = 0;
            started = Instant::now();
        }
        entries += 1;
        !cancelled.load(Ordering::Relaxed)
    };

    // Finish examining each level before opening any directories found on that level.
    while let Some(directory) = pending.pop_front() {
        if !checkpoint(&mut files) {
            return Ok(());
        }
        let listing = fs::canonicalize(&directory).and_then(|canonical| {
            if canonical == directory {
                fs::read_dir(&directory)
            } else {
                Err(io::Error::other("The folder has moved."))
            }
        });
        let listing = match listing {
            Ok(listing) => listing,
            Err(error) if directory == root => return Err(error),
            Err(_) => continue,
        };
        for entry in listing {
            if !checkpoint(&mut files) {
                return Ok(());
            }
            if let Some((is_directory, file)) =
                entry.ok().and_then(|entry| project_entry(root, entry))
            {
                if is_directory {
                    pending.push_back(file.requested);
                } else {
                    files.push(file);
                }
            }
        }
    }

    if !files.is_empty() && !cancelled.load(Ordering::Relaxed) {
        publish(batch(root, files));
    }
    Ok(())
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

fn batch(root: &Path, files: Vec<ProjectFile>) -> ProjectBatch {
    let mut groups: Vec<ProjectFolderFiles> = Vec::new();
    let mut paths = Vec::with_capacity(files.len());
    let mut current_directory = PathBuf::new();

    for file in files {
        let directory = file.requested.parent().expect("The file has a parent");
        if current_directory != directory {
            current_directory = directory.to_owned();
            groups.push(ProjectFolderFiles {
                folders: folder_items(root, directory),
                files: Vec::new(),
            });
        }
        let id = entry_id(root, &file.requested);
        groups
            .last_mut()
            .expect("The file has a folder group")
            .files
            .push(ProjectItem {
                id: id.clone(),
                name: display_name(&file.requested),
            });
        paths.push((id, file));
    }
    ProjectBatch { groups, paths }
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

    fn scan_fixture(root: &Path) -> Vec<ProjectBatch> {
        let mut batches = Vec::new();
        scan_project(root, &AtomicBool::new(false), |batch| {
            batches.push(batch);
            true
        })
        .unwrap();
        batches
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
        let batches = scan_fixture(&project.root);
        assert_eq!(folders[0].id, batches[0].groups[0].folders[0].id);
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
        let batches = scan_fixture(&location.root);
        let groups: Vec<_> = batches.iter().flat_map(|batch| &batch.groups).collect();
        let files: Vec<_> = groups
            .iter()
            .flat_map(|group| &group.files)
            .map(|file| file.name.as_str())
            .collect();
        assert_eq!(files, ["README.MD", "index.md", "Guide.MARKDOWN"]);
        let guide = groups.last().unwrap();
        assert_eq!(
            guide
                .folders
                .iter()
                .map(|folder| folder.name.as_str())
                .collect::<Vec<_>>(),
            ["docs", "section", "deep"]
        );
        assert_eq!(
            Some(&guide.files[0].id),
            guide_location.current_file_id.as_ref()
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
        let batches = scan_fixture(&location.root);
        let files: Vec<_> = batches
            .iter()
            .flat_map(|batch| &batch.groups)
            .flat_map(|group| &group.files)
            .map(|file| file.name.as_str())
            .collect();
        assert_eq!(files, ["Current.md", "Guide.MARKDOWN"]);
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
        let batches = scan_fixture(&location.root);
        let files = &batches[0].groups[0].files;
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
        let batches = scan_fixture(&location.root);
        let alias = batches[0].groups[0]
            .files
            .iter()
            .find(|file| file.name == "Alias.md")
            .unwrap();
        assert_eq!(location.current_file_id.as_ref(), Some(&alias.id));
    }

    #[test]
    fn reports_shallow_files_before_descending_and_honors_cancellation() {
        let fixture = Fixture::new("breadth");
        let current = fixture.write("repo/index.md");
        fixture.write("repo/.git/hidden.md");
        for package in 0..80 {
            fixture.write(&format!(
                "repo/node_modules/package-{package:02}/Guide.MARKDOWN"
            ));
        }
        fixture.write("repo/docs/Shallow.md");
        fixture.write("repo/docs/section/Deep.md");

        let root = ProjectLocation::find(&current).unwrap().unwrap().root;
        let batches = scan_fixture(&root);
        assert!(batches.len() > 1);
        let depths: Vec<_> = batches
            .iter()
            .flat_map(|batch| &batch.paths)
            .map(|(_, file)| {
                file.requested
                    .strip_prefix(&root)
                    .unwrap()
                    .components()
                    .count()
            })
            .collect();
        assert_eq!(depths.len(), 83);
        assert!(depths.is_sorted());

        let cancelled = AtomicBool::new(false);
        let mut files = 0;
        scan_project(&root, &cancelled, |batch| {
            files += batch.paths.len();
            cancelled.store(true, Ordering::Relaxed);
            true
        })
        .unwrap();
        assert!(files > 0 && files < depths.len());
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

        let batches = scan_fixture(&root);
        let paths: Vec<_> = batches.iter().flat_map(|batch| &batch.paths).collect();
        assert_eq!(paths.len(), 2);
        let alias = paths
            .iter()
            .find(|(_, file)| file.requested.ends_with("alias.md"))
            .unwrap();
        assert_eq!(alias.1.canonical, readme.canonicalize().unwrap());
    }
}

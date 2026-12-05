use notify::{
    Config, Event, EventKind, EventKindMask, RecommendedWatcher, RecursiveMode, Watcher,
    event::{AccessKind, AccessMode, ModifyKind},
};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

const SAVE_SETTLE_TIME: Duration = Duration::from_millis(150);
type ViewerDocument = (String, u64);

enum Message {
    Watch(PathBuf, ViewerDocument, mpsc::SyncSender<bool>),
    Activate(ViewerDocument),
    Unwatch(ViewerDocument),
    Event(Event),
    Stop,
}

pub(crate) struct DocumentWatcher(mpsc::Sender<Message>);

impl DocumentWatcher {
    pub(crate) fn start(
        refresh: impl Fn(&ViewerDocument, Option<PathBuf>) + Send + 'static,
    ) -> notify::Result<Self> {
        let (send, receive) = mpsc::channel();
        let events = send.clone();
        let config = Config::default().with_event_kinds(
            EventKindMask::CREATE
                | EventKindMask::MODIFY_NAME
                | EventKindMask::MODIFY_DATA
                | EventKindMask::ACCESS_CLOSE,
        );
        let native = RecommendedWatcher::new(
            move |result: notify::Result<Event>| {
                if let Ok(event) = result {
                    let _ = events.send(Message::Event(event));
                }
            },
            config,
        )?;
        thread::spawn(move || {
            WatchLoop {
                native,
                documents: HashMap::new(),
            }
            .run(receive, refresh)
        });
        Ok(Self(send))
    }

    pub(crate) fn watch(&self, path: PathBuf, key: ViewerDocument) -> Option<DocumentWatch> {
        let (acknowledge, result) = mpsc::sync_channel(0);
        self.0
            .send(Message::Watch(path, key.clone(), acknowledge))
            .ok()?;
        result.recv().ok()?.then(|| DocumentWatch {
            key,
            send: self.0.clone(),
        })
    }

    pub(crate) fn stop(&self) {
        let _ = self.0.send(Message::Stop);
    }
}

impl Drop for DocumentWatcher {
    fn drop(&mut self) {
        self.stop();
    }
}

pub(crate) struct DocumentWatch {
    key: ViewerDocument,
    send: mpsc::Sender<Message>,
}

impl DocumentWatch {
    pub(crate) fn activate(&self) {
        let _ = self.send.send(Message::Activate(self.key.clone()));
    }
}

impl Drop for DocumentWatch {
    fn drop(&mut self) {
        let _ = self.send.send(Message::Unwatch(self.key.clone()));
    }
}

struct WatchedDocument {
    requested: PathBuf,
    paths: Vec<PathBuf>,
    active: bool,
    refresh_after: Option<Instant>,
    modified: bool,
}

impl WatchedDocument {
    fn directories(&self) -> impl Iterator<Item = &Path> {
        self.paths.iter().filter_map(|path| path.parent())
    }
}

struct WatchLoop {
    native: RecommendedWatcher,
    documents: HashMap<ViewerDocument, WatchedDocument>,
}

impl WatchLoop {
    fn run(
        mut self,
        receive: mpsc::Receiver<Message>,
        refresh: impl Fn(&ViewerDocument, Option<PathBuf>),
    ) {
        loop {
            let now = Instant::now();
            let mut ready = Vec::new();
            for (key, document) in self
                .documents
                .iter_mut()
                .filter(|(_, document)| document.active)
            {
                if document.refresh_after.is_some_and(|after| after <= now) {
                    document.refresh_after = None;
                    ready.push(key.clone());
                }
            }
            for key in ready {
                let canonical = self.update_target(&key);
                refresh(&key, canonical);
            }

            let deadline = self
                .documents
                .values()
                .filter(|document| document.active)
                .filter_map(|document| document.refresh_after)
                .min();
            let message = match deadline {
                Some(after) => {
                    receive.recv_timeout(after.saturating_duration_since(Instant::now()))
                }
                None => receive
                    .recv()
                    .map_err(|_| mpsc::RecvTimeoutError::Disconnected),
            };
            match message {
                Ok(Message::Watch(path, key, acknowledge)) => {
                    let _ = acknowledge.send(self.watch(path, key));
                }
                Ok(Message::Activate(key)) => {
                    if let Some(document) = self.documents.get_mut(&key) {
                        document.active = true;
                    }
                }
                Ok(Message::Unwatch(key)) => self.unwatch(&key),
                Ok(Message::Event(event)) => self.schedule_refresh(&event),
                Err(mpsc::RecvTimeoutError::Timeout) => (),
                Ok(Message::Stop) | Err(mpsc::RecvTimeoutError::Disconnected) => return,
            }
        }
    }

    fn watch(&mut self, requested: PathBuf, key: ViewerDocument) -> bool {
        let canonical = fs::canonicalize(&requested).ok();
        let paths = self.watch_paths(&requested, canonical.as_deref());
        if paths.is_empty() {
            return false;
        }
        // Register before reading the initial contents, and hold any events until the view is active.
        self.documents.insert(
            key,
            WatchedDocument {
                requested,
                paths,
                active: false,
                refresh_after: None,
                modified: false,
            },
        );
        true
    }

    fn update_target(&mut self, key: &ViewerDocument) -> Option<PathBuf> {
        let requested = self.documents[key].requested.clone();
        let canonical = fs::canonicalize(&requested).ok();
        let paths = self.watch_paths(&requested, canonical.as_deref());
        let document = self
            .documents
            .get_mut(key)
            .expect("The document is still watched");
        if paths != document.paths {
            let previous = std::mem::replace(&mut document.paths, paths);
            document.modified = false;
            self.release_directories(&previous);
        }
        canonical
    }

    fn watch_paths(&mut self, requested: &Path, canonical: Option<&Path>) -> Vec<PathBuf> {
        // The directory entry detects replacement. The resolved path detects saves through a link.
        let mut paths: Vec<_> = canonical.into_iter().map(Path::to_owned).collect();
        if let (Some(parent), Some(name)) = (requested.parent(), requested.file_name()) {
            let directory = if parent.as_os_str().is_empty() {
                Path::new(".")
            } else {
                parent
            };
            if let Ok(parent) = fs::canonicalize(directory) {
                let entry = parent.join(name);
                if !paths.contains(&entry) {
                    paths.push(entry);
                }
            }
        }
        let directories: HashSet<_> = paths
            .iter()
            .filter_map(|path| path.parent().map(Path::to_owned))
            .collect();
        let watched: HashSet<_> = directories
            .into_iter()
            .filter(|directory| {
                self.directory_is_watched(directory)
                    || self
                        .native
                        .watch(directory, RecursiveMode::NonRecursive)
                        .is_ok()
            })
            .collect();
        paths.retain(|path| path.parent().is_some_and(|parent| watched.contains(parent)));
        paths
    }

    fn unwatch(&mut self, key: &ViewerDocument) {
        if let Some(document) = self.documents.remove(key) {
            self.release_directories(&document.paths);
        }
    }

    fn release_directories(&mut self, paths: &[PathBuf]) {
        for dir in paths
            .iter()
            .filter_map(|path| path.parent())
            .collect::<HashSet<_>>()
        {
            if !self.directory_is_watched(dir) {
                let _ = self.native.unwatch(dir);
            }
        }
    }

    fn directory_is_watched(&self, directory: &Path) -> bool {
        self.documents
            .values()
            .any(|document| document.directories().any(|path| path == directory))
    }

    fn schedule_refresh(&mut self, event: &Event) {
        let after = Instant::now() + SAVE_SETTLE_TIME;
        for document in self.documents.values_mut() {
            if event.need_rescan() || event.paths.iter().any(|path| document.paths.contains(path)) {
                if cfg!(target_os = "linux") {
                    match event.kind {
                        // Wait for the writer to finish before reading. Closing a writable
                        // descriptor alone does not mean the file was modified.
                        EventKind::Modify(ModifyKind::Data(_)) => {
                            document.modified = true;
                            document.refresh_after = None;
                            continue;
                        }
                        EventKind::Access(AccessKind::Close(AccessMode::Write))
                            if !std::mem::take(&mut document.modified) =>
                        {
                            continue;
                        }
                        _ => (),
                    }
                }
                document.refresh_after = Some(after);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, io::Write, time::SystemTime};

    fn test_directory() -> PathBuf {
        let directory = std::env::temp_dir().join(format!(
            "quick-open-md-watch-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&directory).unwrap();
        fs::canonicalize(directory).unwrap()
    }

    #[test]
    fn only_saves_to_watched_documents_request_content_reads() {
        let directory = test_directory();
        let first = directory.join("First.md");
        let second = directory.join("Second.md");
        let temporary = directory.join("Editor.tmp");
        fs::write(&first, "First").unwrap();
        fs::write(&second, "Second").unwrap();

        let (reads, observed) = mpsc::channel();
        let files = HashMap::from([
            (("main".into(), 1), first.clone()),
            (("viewer-1".into(), 1), second.clone()),
        ]);
        let watcher = DocumentWatcher::start(move |key, _| {
            let contents = fs::read_to_string(&files[key]).unwrap();
            reads.send((key.clone(), contents)).unwrap();
        })
        .unwrap();
        let first_watch = watcher.watch(first.clone(), ("main".into(), 1)).unwrap();
        let second_watch = watcher
            .watch(second.clone(), ("viewer-1".into(), 1))
            .unwrap();
        first_watch.activate();
        second_watch.activate();
        let expect_quiet = || {
            assert_eq!(
                observed.recv_timeout(Duration::from_millis(450)),
                Err(mpsc::RecvTimeoutError::Timeout)
            )
        };
        let expect_read = |label: &str, text: &str| {
            assert_eq!(
                observed.recv_timeout(Duration::from_secs(5)).unwrap(),
                ((label.into(), 1), text.into())
            )
        };

        expect_quiet();
        fs::read(&first).unwrap();
        drop(fs::OpenOptions::new().write(true).open(&first).unwrap());
        fs::write(&temporary, "unrelated").unwrap();
        expect_quiet();

        let mut save = fs::File::create(&first).unwrap();
        if cfg!(target_os = "linux") {
            expect_quiet();
        }
        save.write_all(b"First saved").unwrap();
        drop(save);
        expect_read("main", "First saved");
        expect_quiet();

        fs::write(&temporary, "Second replaced").unwrap();
        fs::rename(&temporary, &second).unwrap();
        expect_read("viewer-1", "Second replaced");
        expect_quiet();

        fs::write(&second, "Second saved again").unwrap();
        expect_read("viewer-1", "Second saved again");

        drop(first_watch);
        fs::write(&first, "Closed viewer").unwrap();
        expect_quiet();
        drop(second_watch);
        drop(watcher);
        fs::remove_dir_all(directory).unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn follows_the_current_target_after_a_watched_symlink_is_replaced() {
        let directory = test_directory();
        let link = directory.join("Chapter.md");
        let temporary = directory.join("Editor.tmp");
        let targets = directory.join("targets");
        fs::create_dir(&targets).unwrap();
        let old = targets.join("Old.md");
        let new = targets.join("New.md");
        fs::write(&old, "Old target").unwrap();
        fs::write(&new, "New target").unwrap();
        std::os::unix::fs::symlink(&old, &link).unwrap();

        let (reads, observed) = mpsc::channel();
        let reader = link.clone();
        let watcher = DocumentWatcher::start(move |_, _| {
            reads.send(fs::read_to_string(&reader).unwrap()).unwrap();
        })
        .unwrap();
        let watch = watcher.watch(link.clone(), ("main".into(), 1)).unwrap();
        watch.activate();

        std::os::unix::fs::symlink(&new, &temporary).unwrap();
        fs::rename(&temporary, &link).unwrap();
        assert_eq!(
            observed.recv_timeout(Duration::from_secs(5)).unwrap(),
            "New target"
        );
        fs::write(&old, "Unrelated save").unwrap();
        assert_eq!(
            observed.recv_timeout(Duration::from_millis(450)),
            Err(mpsc::RecvTimeoutError::Timeout)
        );
        fs::write(&new, "Updated target").unwrap();
        assert_eq!(
            observed.recv_timeout(Duration::from_secs(5)).unwrap(),
            "Updated target"
        );

        drop(watch);
        drop(watcher);
        fs::remove_dir_all(directory).unwrap();
    }
}

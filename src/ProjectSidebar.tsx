import { Channel, invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

export interface ProjectItem { id: string; name: string }

interface FolderView {
  directories: ProjectItem[];
  files: ProjectItem[];
  watching: boolean;
}

type GitMarks = Record<string, "new" | "modified" | "both">;
interface ProjectUpdate {
  marks: GitMarks | null;
  folders: string[] | null;
}

type ProjectScanEvent =
  | { kind: "started"; root: string; name: string; pollGit: boolean }
  | { kind: "changed" };

export interface DocumentProject {
  id: string;
  currentFileId: string | null;
  currentFolderIds?: string[];
}

export type ProjectSidebarReveal = { kind: "current-file" } | { kind: "directory-link"; folders: ProjectItem[] };

interface ProjectSidebarProps {
  project?: DocumentProject;
  reveal?: ProjectSidebarReveal;
  onClose: () => void;
  onOpen: (fileId: string) => void;
}

export function ProjectSidebar({ project, reveal, onClose, onOpen }: ProjectSidebarProps) {
  const [folder, setFolder] = useState<{ root: string; name: string; session: Session }>();
  const [marks, setMarks] = useState<GitMarks>({});
  const [failed, setFailed] = useState(false);
  const tree = useRef<HTMLDivElement>(null);
  const keepRevealInView = useRef(false);
  const projectId = project?.id;
  const linked = reveal?.kind === "directory-link" ? reveal.folders : undefined;
  const parents = useMemo(() => new Set(reveal ? [
    ...project?.currentFolderIds ?? [],
    ...linked?.slice(0, -1).map(({ id }) => id) ?? [],
  ] : []), [project, reveal, linked]);

  const scrollToReveal = useCallback(() => {
    const sidebar = tree.current;
    if (!sidebar || !keepRevealInView.current) return;
    if (linked?.length === 0) sidebar.scrollTop = 0;
    sidebar.querySelector("[data-revealed-directory]")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    sidebar.querySelector('[aria-current="page"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [linked]);

  useLayoutEffect(() => {
    keepRevealInView.current = Boolean(reveal);
    scrollToReveal();
  }, [reveal, scrollToReveal]);

  function stopFollowingReveal() {
    keepRevealInView.current = false;
  }

  useEffect(() => {
    if (projectId === undefined) return;
    let active = true;
    let session: Session | undefined;
    const channel = new Channel<ProjectScanEvent>((event) => {
      if (!active) return;
      if (event.kind === "started") {
        session = projectSession(channel.id, event, setMarks);
        setFolder({ root: event.root, name: event.name, session });
      } else {
        session?.changed();
      }
    });
    void invoke<boolean>("browse_project", { projectId, channel }).then(
      (started) => { if (!started && active) setFailed(true); },
      () => { if (active) setFailed(true); },
    );
    return () => {
      active = false;
      session?.stop();
      void invoke("stop_project_scan", { channelId: channel.id }).catch(() => undefined);
    };
  }, [projectId]);

  return (
    <aside className="project-sidebar" aria-label="Project files">
      <div className="project-sidebar-header">
        <h2 {...gitAttributes(marks[""], folder?.root)}>{folder?.name ?? "Project files"}</h2>
        <button type="button" title="Hide Project Sidebar" aria-label="Hide Project Sidebar" onClick={onClose}>×</button>
      </div>
      {!project && <p role="status">Could not locate the document folder.</p>}
      {failed && <p role="alert">Could not open the project folder.</p>}
      {folder && (
        <div className="project-sidebar-tree" ref={tree}
          onPointerDown={stopFollowingReveal} onWheel={stopFollowingReveal} onKeyDown={stopFollowingReveal}>
          <FolderContents id="" session={folder.session} marks={marks} currentFileId={project?.currentFileId}
            parents={parents} linkedId={linked?.at(-1)?.id} onOpen={onOpen} onLoaded={scrollToReveal} />
        </div>
      )}
    </aside>
  );
}

type Session = ReturnType<typeof projectSession>;

function projectSession(channelId: number, options: Extract<ProjectScanEvent, { kind: "started" }>,
  setMarks: (marks: GitMarks) => void) {
  const folders = new Map<string, () => void>();
  const fallback = new Set<string>();
  let queue = Promise.resolve();
  let timer: number | undefined;
  let polling: number | undefined;
  let pending = false;
  let dirty = false;
  let force = false;
  let focused = false;
  let stopped = false;

  // Serialize subscription changes so a late close cannot remove a reopened watch.
  function subscribe(id: string, render: (view: FolderView | null) => void) {
    let queued = false;
    function load() {
      if (queued) return;
      queued = true;
      queue = queue.then(async () => {
        queued = false;
        if (stopped || folders.get(id) !== load) return;
        const view = await invoke<FolderView | null>("project_folder", { channelId, folderId: id, open: true })
          .catch(() => null);
        if (stopped || folders.get(id) !== load) return;
        if (view?.watching) fallback.delete(id);
        else fallback.add(id);
        updatePolling();
        render(view);
      });
    }
    folders.set(id, load);
    load();
    return () => {
      folders.delete(id);
      fallback.delete(id);
      updatePolling();
      queue = queue.then(async () => {
        if (!stopped) await invoke("project_folder", { channelId, folderId: id, open: false }).catch(() => undefined);
      });
    };
  }

  function updatePolling() {
    const needed = focused && (options.pollGit || fallback.size > 0);
    if (!needed) {
      window.clearInterval(polling);
      polling = undefined;
    } else if (polling === undefined) {
      polling = window.setInterval(() => {
        for (const id of fallback) folders.get(id)?.();
        force = true;
        void refresh();
      }, 4000);
    }
  }

  function changed() {
    dirty = true;
    if (focused && !pending && timer === undefined) timer = window.setTimeout(refresh, 300);
  }

  async function refresh() {
    window.clearTimeout(timer);
    timer = undefined;
    if (pending || !focused) return;
    pending = true;
    dirty = false;
    const request = invoke<ProjectUpdate | null>("refresh_project", { channelId, force });
    force = false;
    try {
      const update = await request;
      if (!stopped && update) {
        if (update.marks) setMarks(update.marks);
        for (const id of update.folders ?? folders.keys()) folders.get(id)?.();
      }
    } catch {
      force = true;
    } finally {
      pending = false;
      if (dirty || force) changed();
    }
  }

  function pause() {
    focused = false;
    window.clearTimeout(timer);
    timer = undefined;
    updatePolling();
  }
  function resume() {
    if (document.hidden || !document.hasFocus()) return pause();
    if (focused) return;
    focused = force = true;
    for (const id of fallback) folders.get(id)?.();
    updatePolling();
    void refresh();
  }
  window.addEventListener("focus", resume);
  window.addEventListener("blur", pause);
  document.addEventListener("visibilitychange", resume);
  resume();
  return {
    subscribe, changed,
    stop() {
      stopped = true;
      pause();
      window.removeEventListener("focus", resume);
      window.removeEventListener("blur", pause);
      document.removeEventListener("visibilitychange", resume);
    },
  };
}

interface Actions {
  session: Session;
  marks: GitMarks;
  currentFileId?: string | null;
  parents: ReadonlySet<string>;
  linkedId?: string;
  onOpen: ProjectSidebarProps["onOpen"];
  onLoaded: () => void;
}

function byName(a: ProjectItem, b: ProjectItem) {
  return a.name.localeCompare(b.name);
}

function FolderContents({ id, ...actions }: Actions & { id: string }) {
  const [view, setView] = useState<FolderView | null>();
  const { session, onLoaded } = actions;
  useEffect(() => session.subscribe(id, (next) => {
    next?.directories.sort(byName);
    next?.files.sort(byName);
    setView(next);
  }), [session, id]);
  useLayoutEffect(() => { if (view) onLoaded(); }, [view, onLoaded]);
  if (view === undefined) return <p role="status">Loading folder…</p>;
  if (!view) return <p role="alert">Could not read this folder.</p>;
  if (!view.directories.length && !view.files.length) return <p role="status">No folders or Markdown files.</p>;
  return (
    <ul>
      {view.directories.map((entry) => (
        <li key={entry.id}><ProjectDirectory entry={entry} {...actions} /></li>
      ))}
      {view.files.map((file) => (
        <li key={file.id}>
          <button type="button" aria-current={file.id === actions.currentFileId ? "page" : undefined}
            {...gitAttributes(actions.marks[file.id])} onClick={() => actions.onOpen(file.id)}>
            {file.name}
          </button>
        </li>
      ))}
    </ul>
  );
}

function ProjectDirectory({ entry, ...actions }: Actions & { entry: ProjectItem }) {
  const { parents } = actions;
  const [open, setOpen] = useState(() => parents.has(entry.id));
  useLayoutEffect(() => {
    if (parents.has(entry.id)) setOpen(true);
  }, [parents, entry.id]);
  return (
    <details open={open}>
      <summary data-revealed-directory={entry.id === actions.linkedId || undefined}
        onClick={(event) => { event.preventDefault(); setOpen((value) => !value); }}
        {...gitAttributes(actions.marks[entry.id])}>{entry.name}</summary>
      {open && <FolderContents id={entry.id} {...actions} />}
    </details>
  );
}

const gitDescriptions = {
  new: "New in Git",
  modified: "Modified in Git",
  both: "Contains new and modified files in Git",
};

function gitAttributes(mark?: GitMarks[string], path?: string) {
  const description = mark && gitDescriptions[mark];
  return {
    "data-git": mark,
    "aria-description": description,
    title: path && description ? `${path}\n${description}` : path ?? description,
  };
}

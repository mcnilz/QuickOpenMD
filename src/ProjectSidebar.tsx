import { Channel, invoke } from "@tauri-apps/api/core";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

export interface ProjectItem { id: string; name: string }

type ProjectEntry = ProjectItem & (
  { kind: "directory"; children: ProjectEntry[] } | { kind: "file" }
);

export interface ProjectFolderFiles {
  folders: ProjectItem[];
  files: ProjectItem[];
}

export type ProjectScanEvent =
  | { kind: "started"; root: string; name: string }
  | { kind: "found"; groups: ProjectFolderFiles[] }
  | { kind: "finished" }
  | { kind: "failed" };

export interface DocumentProject {
  id: string;
  currentFileId: string | null;
}

interface ProjectSidebarProps {
  project?: DocumentProject;
  revealedFolders?: ProjectItem[];
  onClose: () => void;
  onOpen: (fileId: string) => void;
}

export function ProjectSidebar({ project, revealedFolders, onClose, onOpen }: ProjectSidebarProps) {
  const [folder, setFolder] = useState<{ root: string; name: string }>();
  const [entries, setEntries] = useState<ProjectEntry[]>([]);
  const [status, setStatus] = useState<"searching" | "finished" | "failed">("searching");
  const tree = useRef<HTMLDivElement>(null);
  const keepDirectoryInView = useRef(false);
  const projectId = project?.id;
  const revealedId = revealedFolders?.at(-1)?.id;
  const revealedParents = useMemo(() => new Set(revealedFolders?.slice(0, -1).map(({ id }) => id)), [revealedFolders]);
  // The target may be empty or may not have arrived in a scan batch yet.
  const visibleEntries = useMemo(() => revealedId && revealedFolders
    ? mergeFolderFiles(entries, { folders: revealedFolders, files: [] })
    : entries, [entries, revealedFolders, revealedId]);

  useLayoutEffect(() => {
    const sidebarTree = tree.current;
    keepDirectoryInView.current = Boolean(revealedId);
    if (!sidebarTree || !revealedFolders) return;
    for (const parent of sidebarTree.querySelectorAll<HTMLDetailsElement>("[data-reveal-parent]")) {
      parent.open = true;
    }
    if (revealedFolders.length === 0) sidebarTree.scrollTop = 0;
  }, [revealedFolders, revealedId]);

  useLayoutEffect(() => {
    if (keepDirectoryInView.current) {
      tree.current?.querySelector("[data-revealed-directory]")
        ?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [revealedFolders, visibleEntries]);

  function stopFollowingDirectory() {
    keepDirectoryInView.current = false;
  }

  useEffect(() => {
    if (projectId === undefined) return;
    let active = true;
    const channel = new Channel<ProjectScanEvent>((event) => {
      if (!active) return;
      switch (event.kind) {
        case "started":
          setFolder({ root: event.root, name: event.name });
          break;
        case "found":
          setEntries((current) => event.groups.reduce((next, group) => mergeFolderFiles(next, group), current));
          break;
        case "finished":
        case "failed":
          setStatus(event.kind);
          break;
      }
    });
    void invoke<boolean>("browse_project", { projectId, channel }).then(
      (started) => { if (!started && active) setStatus("failed"); },
      () => { if (active) setStatus("failed"); },
    );
    return () => {
      active = false;
      void invoke("stop_project_scan", { channelId: channel.id }).catch(() => undefined);
    };
  }, [projectId]);

  return (
    <aside className="project-sidebar" aria-label="Project files">
      <div className="project-sidebar-header">
        <h2 title={folder?.root}>{folder?.name ?? "Project files"}</h2>
        <button type="button" title="Hide Project Sidebar" aria-label="Hide Project Sidebar" onClick={onClose}>×</button>
      </div>
      {!project && <p role="status">Could not locate the document folder.</p>}
      {visibleEntries.length > 0 && (
        <div className="project-sidebar-tree" ref={tree}
          onPointerDown={stopFollowingDirectory} onWheel={stopFollowingDirectory} onKeyDown={stopFollowingDirectory}>
          <ProjectEntries entries={visibleEntries} currentFileId={project?.currentFileId ?? null}
            revealedId={revealedId} revealedParents={revealedParents} onOpen={onOpen} />
        </div>
      )}
      {project && status === "searching" && <p role="status">Finding project files…</p>}
      {status === "failed" && <p role="alert">Could not finish scanning the project files.</p>}
      {status === "finished" && entries.length === 0 && <p role="status">No Markdown files found.</p>}
    </aside>
  );
}

function sortEntries(left: ProjectEntry, right: ProjectEntry) {
  if (left.kind !== right.kind) return left.kind === "directory" ? -1 : 1;
  return left.name.localeCompare(right.name);
}

function mergeFolderFiles(entries: ProjectEntry[], group: ProjectFolderFiles, depth = 0): ProjectEntry[] {
  const { folders, files } = group;
  const folder = folders[depth];
  if (!folder) {
    return entries.concat(files.map<ProjectEntry>((file) => ({ ...file, kind: "file" }))).sort(sortEntries);
  }

  const next = entries.slice();
  const index = next.findIndex((entry) => entry.id === folder.id);
  const old = next[index];
  const children = mergeFolderFiles(old?.kind === "directory" ? old.children : [], group, depth + 1);
  const directory: ProjectEntry = { ...folder, kind: "directory", children };
  if (index >= 0) {
    next[index] = directory;
    return next;
  }
  return next.concat(directory).sort(sortEntries);
}

interface ProjectEntryActions {
  currentFileId: string | null;
  revealedId?: string;
  revealedParents: ReadonlySet<string>;
  onOpen: ProjectSidebarProps["onOpen"];
}

const ProjectEntries = memo(function ProjectEntries({ entries, ...actions }: { entries: ProjectEntry[] } & ProjectEntryActions) {
  return (
    <ul>
      {entries.map((entry) => (
        <li key={entry.id}>
          {entry.kind === "directory" ? (
            <ProjectDirectory entry={entry} {...actions} />
          ) : (
            <button type="button" aria-current={entry.id === actions.currentFileId ? "page" : undefined}
              onClick={() => actions.onOpen(entry.id)}>{entry.name}</button>
          )}
        </li>
      ))}
    </ul>
  );
});

function ProjectDirectory({ entry, ...actions }: {
  entry: Extract<ProjectEntry, { kind: "directory" }>;
} & ProjectEntryActions) {
  const [visited, setVisited] = useState(false);
  const revealParent = actions.revealedParents.has(entry.id);
  return (
    <details data-reveal-parent={revealParent || undefined}
      onToggle={(event) => { if (event.currentTarget.open) setVisited(true); }}>
      <summary data-revealed-directory={entry.id === actions.revealedId || undefined}>{entry.name}</summary>
      {(visited || revealParent) && <ProjectEntries entries={entry.children} {...actions} />}
    </details>
  );
}

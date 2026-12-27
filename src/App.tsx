import { Channel, invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";
import { MarkdownDocument } from "./MarkdownDocument";
import type { LinkDestination } from "./MarkdownDocument";
import { ProjectSidebar } from "./ProjectSidebar";
import type { DocumentProject, ProjectItem, ProjectSidebarReveal } from "./ProjectSidebar";
import { selectedMarkdown } from "./markdownSelection";

interface ReadingPosition {
  scrollTop: number;
  block?: { index: number; offset: number };
}

export interface DocumentView {
  document: { id: number; name: string; text: string; position?: ReadingPosition; project?: DocumentProject } | null;
  error: string | null;
  refreshWarning?: string;
  droppedFile?: string;
}

export type DropChoice = "replace" | "newWindow" | "cancel";
type FileAssociationAction = "register" | "remove";
const linkWithPreview = ":is([data-link-preview], [data-external-url])";

function readLinkPreview(target: EventTarget | null | undefined): string | undefined {
  if (!(target instanceof Element)) return;
  const link = target.closest<HTMLElement>(linkWithPreview);
  return link?.dataset.linkPreview ?? link?.dataset.externalUrl;
}

function captureReadingPosition(reader: HTMLElement | null): ReadingPosition {
  const scrollTop = reader?.scrollTop ?? 0;
  if (!reader || scrollTop === 0) return { scrollTop };

  const viewportTop = reader.getBoundingClientRect().top + reader.clientTop;
  const blocks = reader.querySelector("article")?.children;
  for (let index = 0; blocks && index < blocks.length; index++) {
    const bounds = blocks[index].getBoundingClientRect();
    if (bounds.bottom > viewportTop) {
      return { scrollTop, block: { index, offset: viewportTop - bounds.top } };
    }
  }
  return { scrollTop };
}

function restoreReadingPosition(reader: HTMLElement, position: ReadingPosition, done: () => void) {
  function restore() {
    let top = position.scrollTop;
    if (position.block) {
      const block = reader.querySelector("article")?.children[position.block.index];
      if (block) {
        const bounds = block.getBoundingClientRect();
        const viewportTop = reader.getBoundingClientRect().top + reader.clientTop;
        const offset = Math.min(position.block.offset, Math.max(0, bounds.height - 1));
        top = reader.scrollTop + bounds.top - viewportTop + offset;
      }
    }
    reader.scrollTop = top;
    return (!position.block && top - reader.scrollTop < 1) ||
      !reader.querySelector('[data-diagram-loading="true"]');
  }

  if (restore()) {
    done();
    return;
  }

  // Rendering a diagram can shift the saved block or briefly shorten the document.
  const observer = new MutationObserver(() => {
    if (restore()) stop();
  });
  observer.observe(reader, { childList: true, subtree: true, attributeFilter: ["data-diagram-loading"] });

  const listeners = new AbortController();
  for (const event of ["pointerdown", "wheel", "keydown"]) {
    window.addEventListener(event, stop, { signal: listeners.signal });
  }

  function cleanup() {
    observer.disconnect();
    listeners.abort();
  }

  function stop() {
    cleanup();
    done();
  }

  return cleanup;
}

export function App() {
  const [view, setView] = useState<DocumentView | null>(null);
  const [showChanges, setShowChanges] = useState(true);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [dropError, setDropError] = useState(false);
  const [copyError, setCopyError] = useState(false);
  const [projectSidebar, setProjectSidebar] = useState<ProjectSidebarReveal | "keep-position">();
  const [linkPreview, setLinkPreview] = useState<string>();
  const [licenseNotices, setLicenseNotices] = useState<string>();
  const [canSetFileAssociations, setCanSetFileAssociations] = useState(false);
  const [associationFeedback, setAssociationFeedback] = useState<{ message: string; error: boolean } | null>(null);
  const reader = useRef<HTMLElement>(null);
  const contextMenu = useRef<HTMLDivElement>(null);
  const copyButton = useRef<HTMLButtonElement>(null);
  const browserButton = useRef<HTMLButtonElement>(null);
  const contextSelection = useRef<{ document: DocumentView["document"]; markdown: string } | null>(null);
  const contextWebLink = useRef<{ documentId: number | undefined; url: string } | null>(null);
  const dropDialog = useRef<HTMLDialogElement>(null);
  const licensesDialog = useRef<HTMLDialogElement>(null);
  const cancelDrop = useRef<HTMLButtonElement>(null);
  const latestDocument = useRef<DocumentView["document"]>(null);
  const latestLinkRequest = useRef(0);
  const readingPosition = useRef<ReadingPosition | null>(null);
  const hasOpenDialog = useCallback(() => Boolean(dropDialog.current?.open || licensesDialog.current?.open), []);

  useEffect(() => {
    const channel = new Channel<DocumentView>((next) => {
      const previous = latestDocument.current;
      if (previous?.id !== next.document?.id) {
        contextMenu.current?.hidePopover();
        setProjectSidebar((sidebar) => sidebar ? "keep-position" : undefined);
        readingPosition.current = next.document?.position ?? null;
      } else if (previous?.text !== next.document?.text) {
        readingPosition.current ??= { scrollTop: reader.current?.scrollTop ?? 0 };
      }
      latestDocument.current = next.document;
      setView(next);
    });
    void invoke<{ canSetFileAssociations: boolean }>("subscribe_to_documents", { channel }).then(
      ({ canSetFileAssociations }) => setCanSetFileAssociations(canSetFileAssociations),
      () => setConnectionError("Could not initialize the document view."),
    );
  }, []);

  const chooseFile = useCallback(() => {
    if (hasOpenDialog()) return;
    contextMenu.current?.hidePopover();
    setConnectionError(null);
    setAssociationFeedback(null);
    void invoke("choose_markdown").catch(() => {
      setConnectionError("Could not open the file picker.");
    });
  }, [hasOpenDialog]);

  const currentDocument = view?.document;
  const documentId = currentDocument?.id;

  function toggleProjectSidebar() {
    contextMenu.current?.hidePopover();
    if (projectSidebar) {
      latestLinkRequest.current += 1;
      setProjectSidebar(undefined);
      reader.current?.focus({ preventScroll: true });
    } else if (currentDocument) {
      setProjectSidebar({ kind: "current-file" });
    }
  }

  function openProjectFile(fileId: string) {
    setConnectionError(null);
    const position = captureReadingPosition(reader.current);
    void invoke("open_project_file", { documentId, fileId, position }).catch(() => {
      if (latestDocument.current?.id === documentId) setConnectionError("Could not open the project Markdown file.");
    });
  }

  const openLink = useCallback((path: string, destination: LinkDestination) => {
    if (documentId === undefined) return;
    setConnectionError(null);
    const request = ++latestLinkRequest.current;
    const target = destination === "currentWindow"
      ? { window: destination, position: captureReadingPosition(reader.current) }
      : { window: destination };
    const isCurrent = () => latestDocument.current?.id === documentId && latestLinkRequest.current === request;
    void invoke<ProjectItem[] | null>("follow_document_link", { documentId, path, target }).then((folders) => {
      if (!folders || !isCurrent()) return;
      setProjectSidebar({ kind: "directory-link", folders });
    }).catch(() => {
      if (isCurrent()) setConnectionError("Could not follow the link.");
    });
  }, [documentId]);

  const goBack = useCallback(() => {
    if (documentId === undefined || hasOpenDialog()) return;
    setConnectionError(null);
    void invoke("go_back", { documentId }).catch(() => {
      setConnectionError("Could not open the previous document.");
    });
  }, [documentId, hasOpenDialog]);

  async function setFileAssociations(action: FileAssociationAction) {
    contextMenu.current?.hidePopover();
    setAssociationFeedback(null);
    try {
      await invoke("set_file_associations", { action });
      setAssociationFeedback({
        message: action === "register"
          ? "QuickOpenMD is registered for .md and .markdown."
          : "File associations for .md and .markdown were removed.",
        error: false,
      });
    } catch (error) {
      setAssociationFeedback({
        message: typeof error === "string" ? error : "Could not change file associations.",
        error: true,
      });
    }
  }

  function resolveDrop(choice: DropChoice) {
    setDropError(false);
    if (choice !== "cancel") setConnectionError(null);
    void invoke("resolve_drop", { choice }).catch(() => setDropError(true));
  }

  const readSelectedMarkdown = useCallback(() => {
    if (dropDialog.current?.open) return;
    return selectedMarkdown(reader.current?.querySelector("article") ?? null);
  }, []);

  function showContextMenu(event: ReactMouseEvent) {
    event.preventDefault();
    const menu = contextMenu.current;
    const copy = copyButton.current;
    const browser = browserButton.current;
    if (!menu || !copy || !browser || hasOpenDialog()) return;

    const markdown = readSelectedMarkdown();
    contextSelection.current = markdown ? { document: latestDocument.current, markdown } : null;
    copy.hidden = !markdown;
    const url = event.target instanceof Element
      ? event.target.closest<HTMLElement>("[data-external-url]")?.dataset.externalUrl
      : undefined;
    contextWebLink.current = url ? { documentId: latestDocument.current?.id, url } : null;
    browser.hidden = !url;
    menu.showPopover();
    menu.style.left = `${Math.max(0, Math.min(event.clientX, window.innerWidth - menu.offsetWidth))}px`;
    menu.style.top = `${Math.max(0, Math.min(event.clientY, window.innerHeight - menu.offsetHeight))}px`;
    menu.querySelector<HTMLButtonElement>("button:not([hidden])")?.focus({ preventScroll: true });
  }

  async function openInBrowser() {
    const link = contextWebLink.current;
    contextMenu.current?.hidePopover();
    if (!link || link.documentId !== latestDocument.current?.id) return;

    setConnectionError(null);
    try {
      await invoke("open_external_url", { url: link.url });
    } catch {
      setConnectionError("Could not open the link in the external browser.");
    }
  }

  async function copyFromMenu() {
    const selection = contextSelection.current;
    contextMenu.current?.hidePopover();
    if (!selection || selection.document !== latestDocument.current) return;

    setCopyError(false);
    try {
      await navigator.clipboard.writeText(selection.markdown);
    } catch {
      setCopyError(true);
    }
  }

  function showLicenses() {
    contextMenu.current?.hidePopover();
    licensesDialog.current?.showModal();
    void import("../THIRD-PARTY-NOTICES.txt?raw").then(
      ({ default: notices }) => setLicenseNotices(notices),
      () => setLicenseNotices("Could not read the embedded third-party license notices."),
    );
  }

  useLayoutEffect(() => {
    function copySelection(event: ClipboardEvent) {
      if (licensesDialog.current?.open) return;
      event.preventDefault();
      const markdown = readSelectedMarkdown();
      if (markdown === undefined) return;
      event.clipboardData?.setData("text/plain", markdown);
      setCopyError(false);
    }

    window.addEventListener("copy", copySelection);
    return () => window.removeEventListener("copy", copySelection);
  }, [readSelectedMarkdown]);

  useLayoutEffect(() => {
    function handleShortcut(event: KeyboardEvent) {
      if (event.key === "BrowserBack" || (event.key === "ArrowLeft" && event.altKey &&
        !event.ctrlKey && !event.shiftKey && !event.metaKey)) {
        event.preventDefault();
        if (!event.repeat) goBack();
        return;
      }
      if (event.ctrlKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "o") {
        event.preventDefault();
        if (!event.repeat) chooseFile();
      }
    }

    function handleBackButton(event: MouseEvent) {
      if (event.button !== 3) return;
      event.preventDefault();
      // Edge can consume auxclick for native navigation. Mouseup handles the viewer action.
      if (event.type === "mouseup") goBack();
    }

    window.addEventListener("keydown", handleShortcut);
    window.addEventListener("mouseup", handleBackButton);
    window.addEventListener("auxclick", handleBackButton, true);
    return () => {
      window.removeEventListener("keydown", handleShortcut);
      window.removeEventListener("mouseup", handleBackButton);
      window.removeEventListener("auxclick", handleBackButton, true);
    };
  }, [chooseFile, goBack]);

  const error = connectionError ?? view?.error;
  const filename = currentDocument?.name;
  const text = currentDocument?.text;
  const droppedFile = view?.droppedFile;

  useLayoutEffect(() => {
    const dialog = dropDialog.current;
    if (droppedFile === undefined) {
      dialog?.close();
    } else {
      contextMenu.current?.hidePopover();
      licensesDialog.current?.close();
      dialog?.showModal();
      cancelDrop.current?.focus();
    }
  }, [droppedFile]);

  useLayoutEffect(() => {
    reader.current?.scrollTo(0, 0);
  }, [documentId]);

  useLayoutEffect(() => {
    if (reader.current && readingPosition.current !== null) {
      return restoreReadingPosition(reader.current, readingPosition.current, () => {
        readingPosition.current = null;
      });
    }
  }, [documentId, text]);

  useLayoutEffect(() => {
    const hoveredLink = reader.current?.querySelector(`${linkWithPreview}:hover`);
    setLinkPreview((preview) => preview && readLinkPreview(hoveredLink));
  }, [documentId, text]);

  useEffect(() => {
    if (filename) {
      void getCurrentWindow().setTitle(filename).catch((error: unknown) => console.error(error));
    }
  }, [filename]);

  return (
    <div className="viewer" onContextMenu={showContextMenu}>
      <div ref={contextMenu} popover="auto" className="context-menu">
        <button ref={copyButton} type="button" hidden onClick={() => void copyFromMenu()} aria-keyshortcuts="Control+C Control+Insert">
          Copy <kbd aria-hidden="true">Ctrl+C</kbd>
        </button>
        <button ref={browserButton} type="button" hidden onClick={() => void openInBrowser()}>
          Open in External Browser
        </button>
        <button type="button" onClick={chooseFile} aria-keyshortcuts="Control+O">
          Open File <kbd aria-hidden="true">Ctrl+O</kbd>
        </button>
        {documentId !== undefined && (
          <button type="button" onClick={toggleProjectSidebar}>
            {projectSidebar ? "Hide Project Sidebar" : "Show Project Sidebar"}
          </button>
        )}
        {documentId !== undefined && (
          <button type="button" onClick={() => {
            contextMenu.current?.hidePopover();
            setShowChanges(value => !value);
            reader.current?.focus({ preventScroll: true });
          }}>
            {showChanges ? "Hide Git Changes" : "Show Git Changes"}
          </button>
        )}
        {canSetFileAssociations && (
          <>
            <button type="button" onClick={() => void setFileAssociations("register")}>Register File Associations</button>
            <button type="button" onClick={() => void setFileAssociations("remove")}>Remove File Associations</button>
          </>
        )}
        <button type="button" onClick={showLicenses}>Third-Party Licenses</button>
      </div>

      <div>
        {error && <div className="read-error" role="alert">{error}</div>}
        {view?.refreshWarning && <div className="read-error" role="alert">{view.refreshWarning}</div>}
        {copyError && <div className="read-error" role="alert">Could not copy the selection to the clipboard.</div>}
        {associationFeedback && (
          <div className={associationFeedback.error ? "read-error" : "association-status"}
            role={associationFeedback.error ? "alert" : "status"}>
            {associationFeedback.message}
          </div>
        )}
      </div>

      <div className="reading-area">
        {currentDocument && (
          <button type="button" className="sidebar-toggle" onClick={toggleProjectSidebar}
            aria-label="Toggle Project Sidebar" aria-expanded={!!projectSidebar}
            title={projectSidebar ? "Hide Project Sidebar" : "Show Project Sidebar"}>
            <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
              <rect x="2.5" y="4" width="19" height="16" rx="2" />
              <path d="M9 4v16" />
            </svg>
          </button>
        )}
        {projectSidebar && currentDocument && (
          <ProjectSidebar key={currentDocument.project?.id} project={currentDocument.project}
            reveal={projectSidebar === "keep-position" ? undefined : projectSidebar}
            onClose={toggleProjectSidebar} onOpen={openProjectFile} />
        )}
        <main className="reader" ref={reader} aria-label="Document view" tabIndex={0}
          onPointerOver={(event) => {
            if (event.pointerType !== "touch") setLinkPreview(readLinkPreview(event.target));
          }}
          onPointerLeave={() => setLinkPreview(undefined)}>
          {text !== undefined ? (
            <MarkdownDocument key={documentId} text={text} reader={reader} openLink={openLink}
              diffDocumentId={showChanges ? documentId : undefined} />
          ) : (
            <div className="welcome">
              <span className="document-icon" aria-hidden="true" />
              <h1>Open a Markdown file</h1>
              <p>Drop a Markdown file here, right-click to open one, or press <kbd>Ctrl+O</kbd>.</p>
            </div>
          )}
        </main>
      </div>
      {linkPreview && (
        <div className="link-preview" role="status" aria-label="Link destination" tabIndex={0}>{linkPreview}</div>
      )}

      <dialog
        ref={dropDialog}
        className="drop-dialog"
        aria-labelledby="drop-title"
        aria-describedby="drop-filename"
        onCancel={(event) => {
          event.preventDefault();
          resolveDrop("cancel");
        }}
      >
        <h2 id="drop-title">Where should the file open?</h2>
        <p id="drop-filename">{droppedFile}</p>
        {dropError && <p role="alert">Could not apply your choice.</p>}
        <div className="drop-actions">
          <button type="button" onClick={() => resolveDrop("replace")}>Replace</button>
          <button type="button" onClick={() => resolveDrop("newWindow")}>Open in New Window</button>
          <button type="button" ref={cancelDrop} onClick={() => resolveDrop("cancel")}>Cancel</button>
        </div>
      </dialog>

      <dialog ref={licensesDialog} className="licenses-dialog" aria-labelledby="licenses-title">
        <h2 id="licenses-title">Third-Party Licenses</h2>
        <pre role="region" aria-label="License notices and source code" tabIndex={0}>
          {licenseNotices ?? "Loading license notices…"}
        </pre>
        <div className="drop-actions">
          <button type="button" onClick={() => licensesDialog.current?.close()}>Close</button>
        </div>
      </dialog>
    </div>
  );
}

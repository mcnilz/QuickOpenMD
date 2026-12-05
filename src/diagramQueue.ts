import { invoke } from "@tauri-apps/api/core";
import type { DiagramReply, DiagramRequest, DiagramResult } from "./mermaidRenderTypes";

type Job = {
  request: DiagramRequest;
  element: HTMLElement;
  onResult: (result: DiagramResult) => void;
  cancelled?: boolean;
  id?: number;
};

const pending = new Set<Job>();
let running = false;
let scheduled = false;
let nextId = 0;

function visible(element: HTMLElement) {
  const { top, bottom } = element.getBoundingClientRect();
  const reader = element.closest("main")?.getBoundingClientRect();
  return bottom > (reader?.top ?? 0) && top < (reader?.bottom ?? window.innerHeight);
}

function schedule(delay = 0) {
  if (running || scheduled || !pending.size) return;
  // React commits the document together. Use live positions when picking the next block.
  scheduled = true;
  const start = () => { void renderNext(); };
  if (delay) window.setTimeout(start, delay);
  else window.requestAnimationFrame(start);
}

async function renderNext() {
  scheduled = false;
  const job = [...pending].find(({ element }) => visible(element)) ?? pending.values().next().value;
  if (!job) return;
  pending.delete(job);
  running = true;
  job.id = ++nextId;
  let result: DiagramReply;
  try {
    result = await invoke<DiagramReply>("render_mermaid", { job: job.id, request: job.request });
  } catch {
    result = { error: "unavailable" };
  } finally {
    job.id = undefined;
    running = false;
  }
  if ("deferred" in result) {
    if (!job.cancelled) pending.add(job);
    schedule(500);
    return;
  }
  if (!job.cancelled) job.onResult(result);
  schedule();
}

export function queueDiagram(request: DiagramRequest, element: HTMLElement, onResult: Job["onResult"]) {
  const job: Job = { request, element, onResult };
  pending.add(job);
  schedule();
  return () => {
    job.cancelled = true;
    pending.delete(job);
    if (job.id !== undefined) void invoke("cancel_mermaid", { job: job.id }).catch(() => undefined);
  };
}

// A document can remount a block when surrounding Markdown is edited.
export class DiagramCache {
  private readonly images = new Map<string, { source: string; result: DiagramResult; size: number; documentLayout: boolean }>();
  private readonly failures = new Map<string, { source: string; result: DiagramResult }>();
  private readonly sources = new Map<string, number>();
  private readonly activeKeys = new Map<string, number>();
  private size = 0;

  retain(source: string, key: string) {
    addReference(this.sources, source);
    addReference(this.activeKeys, key);
    return () => {
      removeReference(this.sources, source);
      removeReference(this.activeKeys, key);
      // The same block can remount during refresh when Markdown's sibling keys shift.
      queueMicrotask(() => {
        if (this.sources.has(source)) return;
        for (const [key, entry] of this.images) {
          if (entry.source === source) this.deleteImage(key);
        }
        for (const [key, entry] of this.failures) {
          if (entry.source === source) this.failures.delete(key);
        }
      });
    };
  }

  get(key: string) {
    return this.images.get(key)?.result ?? this.failures.get(key)?.result;
  }

  set(source: string, key: string, result: DiagramResult) {
    this.deleteImage(key);
    if ("error" in result) {
      if (result.error !== "interrupted") this.failures.set(key, { source, result });
      return;
    }
    const size = 2 * (key.length + result.image.svg.length + result.image.labels.length);
    this.size += size;
    this.failures.delete(key);
    this.images.set(key, { source, result, size, documentLayout: key === JSON.stringify({ source }) });
    // Keep active images and the document layout even when older variants exceed the cache budget.
    for (const [oldKey, old] of this.images) {
      if (this.size <= 16 * 1024 * 1024) break;
      if (this.activeKeys.has(oldKey) || old.documentLayout) continue;
      this.deleteImage(oldKey);
    }
  }

  private deleteImage(key: string) {
    this.size -= this.images.get(key)?.size ?? 0;
    this.images.delete(key);
  }
}

function addReference(references: Map<string, number>, key: string) {
  references.set(key, (references.get(key) ?? 0) + 1);
}

function removeReference(references: Map<string, number>, key: string) {
  const count = references.get(key) ?? 0;
  if (count > 1) references.set(key, count - 1);
  else references.delete(key);
}

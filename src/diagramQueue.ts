import { invoke } from "@tauri-apps/api/core";
import type { DiagramRequest, DiagramResult } from "./mermaidRenderTypes";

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

function schedule() {
  if (running || scheduled || !pending.size) return;
  // React commits the document together. Use live positions when picking the next block.
  scheduled = true;
  window.requestAnimationFrame(() => { void renderNext(); });
}

async function renderNext() {
  scheduled = false;
  const job = [...pending].find(({ element }) => visible(element)) ?? pending.values().next().value;
  if (!job) return;
  pending.delete(job);
  running = true;
  job.id = ++nextId;
  let result: DiagramResult;
  try {
    result = await invoke<DiagramResult>("render_mermaid", { job: job.id, request: job.request });
  } catch {
    result = { error: "unavailable" };
  } finally {
    job.id = undefined;
    running = false;
    schedule();
  }
  if (!job.cancelled) job.onResult(result);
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
  private readonly images = new Map<string, { result: DiagramResult; size: number }>();
  private readonly failures = new Map<string, DiagramResult>();
  private size = 0;

  get(key: string) {
    return this.images.get(key)?.result ?? this.failures.get(key);
  }

  set(key: string, result: DiagramResult) {
    this.size -= this.images.get(key)?.size ?? 0;
    this.images.delete(key);
    if ("error" in result) {
      if (result.error !== "interrupted") this.failures.set(key, result);
      return;
    }
    const size = 2 * (key.length + result.image.svg.length + result.image.description.length);
    this.size += size;
    this.failures.delete(key);
    this.images.set(key, { result, size });
    for (const [oldKey, old] of this.images) {
      if (this.size <= 16 * 1024 * 1024) break;
      this.images.delete(oldKey);
      this.size -= old.size;
    }
  }
}

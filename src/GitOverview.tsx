import { useLayoutEffect, useRef, useState } from "react";

interface Mark {
  kind: string;
  top: number;
  height: number;
}

export function GitOverview({ changes }: { changes: readonly { kind: string }[] }) {
  const rail = useRef<HTMLDivElement>(null);
  const [marks, setMarks] = useState<Mark[]>([]);

  useLayoutEffect(() => {
    const reader = rail.current?.parentElement;
    const article = reader?.querySelector("article");
    if (!reader || !article) return;

    const measure = () => {
      const bounds = article.getBoundingClientRect();
      const height = reader.clientHeight;
      if (!height || bounds.height <= height) {
        setMarks([]);
        return;
      }

      const scale = height / bounds.height;
      const blocks: Mark[] = [];
      const deletions: Mark[] = [];
      for (const node of article.querySelectorAll<HTMLElement>("[data-change], [data-deletion]")) {
        const rect = node.getBoundingClientRect();
        const top = (rect.top - bounds.top) * scale;
        if (node.dataset.change && !node.querySelector("[data-change]")) {
          blocks.push({ kind: node.dataset.change, top: Math.min(top, height - 3), height: Math.max(3, rect.height * scale) });
        }
        for (const offset of node.dataset.deletion?.split(" ") ?? []) {
          const y = top + Number(offset) * rect.height * scale;
          deletions.push({ kind: "deleted", top: Math.max(0, Math.min(height - 3, y - 1.5)), height: 3 });
        }
      }
      setMarks([...blocks, ...deletions]);
    };

    const observer = new ResizeObserver(measure);
    observer.observe(reader);
    observer.observe(article);
    return () => observer.disconnect();
  }, [changes]);

  return (
    <div ref={rail} className="git-overview" aria-hidden="true" data-markdown-copy-ignore>
      {marks.map(({ kind, top, height }, index) => (
        <span key={index} data-change={kind} style={{ top, height }} />
      ))}
    </div>
  );
}

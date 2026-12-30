import { memo, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { Root, Element } from "hast";
import type { RefObject } from "react";
import Markdown from "react-markdown";
import type { Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { markdownDetails } from "./markdownDetails";
import { DocumentMetadata, readFrontmatter } from "./DocumentMetadata";
import { MermaidDiagram } from "./MermaidDiagram";
import { DiagramCache } from "./diagramQueue";
import { GitOverview } from "./GitOverview";

const markdownExtension = /\.(md|markdown)$/i;

interface GitChange { start: number; end: number; kind: "new" | "modified" | "deleted" }

function useGitChanges(documentId: number | undefined, text: string) {
  const [result, setResult] = useState<{ text: string; changes: GitChange[] }>();
  useEffect(() => {
    setResult(undefined);
    if (documentId === undefined) return;
    let active = true;
    let request = 0;
    async function refresh() {
      const current = ++request;
      const changes = await invoke<GitChange[] | null>("git_changes", { documentId }).catch(() => null);
      if (active && current === request) setResult(changes ? { text, changes } : undefined);
    }
    void refresh();
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      window.removeEventListener("focus", refresh);
    };
  }, [documentId, text]);
  return documentId !== undefined && result?.text === text ? result.changes : undefined;
}

function gitMarkers(changes: GitChange[], gaps: number[], offset: number) {
  // Both the Markdown blocks and Git hunks arrive in source order.
  return () => (tree: Root) => {
    let index = 0;
    let gap = 0;
    function visit(node: Root | Element) {
      if (node.type === "element" && node.position && /^(h[1-6]|p|pre|li|tr|hr)$/.test(node.tagName)) {
        const { start, end } = node.position;
        while (changes[index]?.end < start.line + offset) index++;
        const change = changes[index];
        if (change && change.start <= end.line + offset) node.properties["data-change"] = change.kind;
        // Let nested blocks handle gaps within a list item.
        const limit = node.tagName === "li" ? start.line : end.line;
        const marks: number[] = [];
        while (gaps[gap] < limit + offset) {
          const line = gaps[gap++] - offset - start.line + 1;
          marks.push(Math.max(0, line) / (end.line - start.line + 1));
        }
        if (marks.length) {
          const target = node.tagName === "tr"
            ? node.children.find(child => child.type === "element") : node;
          if (target) {
            target.properties["data-deletion"] = marks.join(" ");
            const lines = marks.map(position =>
              `linear-gradient(currentColor, currentColor) 0 ${position * 100}% / 100% 3px no-repeat`);
            target.properties.style = `--deletions: ${lines.join(",")}`;
          }
        }
        if (node.tagName !== "li") return;
      }
      for (const child of node.children) if (child.type === "element") visit(child);
    }
    visit(tree);
    if (gap < gaps.length) {
      tree.children.push({
        type: "element", tagName: "div", properties: { "data-deletion": "0" }, children: [],
      });
    }
  };
}

function relativeDocumentPath(href: string): string | undefined {
  try {
    const path = decodeURIComponent(href.split(/[?#]/, 1)[0]);
    if (path && !/^[\\/]|:/.test(path)) return path;
  } catch {
    // Omit links with malformed URL encoding.
  }
}

function externalWebUrl(href: string): string | undefined {
  if (!/^https?:\/\/[^/?#]/i.test(href) || /[\s\u0000-\u001f\u007f\\]/.test(href)) return;
  try {
    if (new URL(href).hostname) return href;
  } catch {
    // Omit malformed web destinations.
  }
}

export type LinkDestination = "currentWindow" | "newWindow";
type OpenLink = (path: string, destination: LinkDestination) => void;

function markdownComponents(reader: RefObject<HTMLElement | null>, openLink: OpenLink, diagrams: DiagramCache): Components {
  return {
    a({ children, href }) {
      const path = href && relativeDocumentPath(href);
      if (path) {
        const markdown = markdownExtension.test(path);
        return (
          <a
            className="document-link"
            href={href}
            title={markdown ? undefined : href}
            data-link-preview={markdown ? path : undefined}
            onClick={(event) => {
              event.preventDefault();
              openLink(path, "currentWindow");
            }}
            onMouseDown={(event) => {
              if (event.button === 1) event.preventDefault();
            }}
            onAuxClick={(event) => {
              if (event.button === 1) {
                event.preventDefault();
                if (markdown) openLink(path, "newWindow");
              }
            }}
            onDragStart={(event) => event.preventDefault()}
          >
            {children}
          </a>
        );
      }
      const externalUrl = href && externalWebUrl(href);
      return (
        <span className="document-link" title={externalUrl ? undefined : href}
          data-markdown-href={href} data-external-url={externalUrl || undefined}>
          {children}
        </span>
      );
    },
    img({ alt }) {
      return alt ? <span className="image-description">{alt}</span> : null;
    },
    pre({ children, node, ...props }) {
      const code = node?.children[0];
      if (
        code?.type === "element" && code.tagName === "code" &&
        Array.isArray(code.properties.className) && code.properties.className.includes("language-mermaid")
      ) {
        const source = code.children.map((part) => part.type === "text" ? part.value : "").join("");
        return (
          <div data-change={node?.properties["data-change"]}
            data-deletion={node?.properties["data-deletion"]} style={props.style}>
            <MermaidDiagram key={source} source={source} reader={reader} cache={diagrams} />
          </div>
        );
      }
      if (node?.properties["data-deletion"]) {
        return <div data-deletion={node.properties["data-deletion"]} style={props.style}><pre {...props}>{children}</pre></div>;
      }
      return <pre {...props}>{children}</pre>;
    },
    table({ children }) {
      return (
        <div className="table-scroll" role="region" aria-label="Table" tabIndex={0}>
          <table>{children}</table>
        </div>
      );
    },
  };
}

export const MarkdownDocument = memo(function MarkdownDocument({
  diffDocumentId,
  text,
  reader,
  openLink,
}: {
  diffDocumentId?: number;
  text: string;
  reader: RefObject<HTMLElement | null>;
  openLink: OpenLink;
}) {
  const [diagrams] = useState(() => new DiagramCache());
  const components = useMemo(() => markdownComponents(reader, openLink, diagrams), [reader, openLink, diagrams]);
  const frontmatter = useMemo(() => readFrontmatter(text), [text]);
  const changes = useGitChanges(diffDocumentId, text);
  const offset = frontmatter?.lines ?? 0;
  const ranges = changes?.filter(change => change.kind !== "deleted");
  const gaps = changes?.filter(change => change.kind === "deleted").map(change => change.start) ?? [];
  const first = ranges?.[0];
  return (
    <>
      {!!changes?.length && <GitOverview changes={changes} />}
      <article className="markdown-body">
        {frontmatter && <DocumentMetadata fields={frontmatter.metadata}
          deletion={gaps[0] < offset}
          change={first && first.start <= frontmatter.lines ? first.kind : undefined} />}
        <Markdown skipHtml remarkPlugins={[remarkGfm]} components={components}
          rehypePlugins={ranges ? [markdownDetails, gitMarkers(ranges, gaps.filter(line => line >= offset), offset)] : [markdownDetails]}>
          {frontmatter?.body ?? text}
        </Markdown>
      </article>
    </>
  );
});

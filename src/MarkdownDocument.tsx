import { memo, useMemo, useState } from "react";
import type { RefObject } from "react";
import Markdown from "react-markdown";
import type { Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { DocumentMetadata, readFrontmatter } from "./DocumentMetadata";
import { MermaidDiagram } from "./MermaidDiagram";
import { DiagramCache } from "./diagramQueue";

const markdownExtension = /\.(md|markdown)$/i;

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
    pre({ children, node }) {
      const code = node?.children[0];
      if (
        code?.type === "element" && code.tagName === "code" &&
        Array.isArray(code.properties.className) && code.properties.className.includes("language-mermaid")
      ) {
        const source = code.children.map((part) => part.type === "text" ? part.value : "").join("");
        return <MermaidDiagram key={source} source={source} reader={reader} cache={diagrams} />;
      }
      return <pre>{children}</pre>;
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
  text,
  reader,
  openLink,
}: {
  text: string;
  reader: RefObject<HTMLElement | null>;
  openLink: OpenLink;
}) {
  const [diagrams] = useState(() => new DiagramCache());
  const components = useMemo(() => markdownComponents(reader, openLink, diagrams), [reader, openLink, diagrams]);
  const frontmatter = useMemo(() => readFrontmatter(text), [text]);
  return (
    <article className="markdown-body">
      {frontmatter && <DocumentMetadata fields={frontmatter.metadata} />}
      <Markdown skipHtml remarkPlugins={[remarkGfm]} components={components}>
        {frontmatter?.body ?? text}
      </Markdown>
    </article>
  );
});

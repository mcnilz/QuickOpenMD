import type { Element, ElementContent, Root } from "hast";

// A raw Markdown block can contain several tags. Never pass its HTML or
// attributes to the browser. Only the boolean open attribute is supported.
const tags = /(<details(?:\s+open(?:\s*=\s*(?:"(?:open)?"|'(?:open)?'|open))?)?\s*>|<summary\s*>|<\/(?:details|summary)\s*>)/i;

export function markdownDetails() {
  return function group(parent: Root | Element) {
    const stack: Element[] = [];
    const children: ElementContent[] = [];
    const current = () => stack.at(-1)?.children ?? children;

    for (const node of parent.children) {
      if (node.type === "element" && ["blockquote", "ul", "ol", "li"].includes(node.tagName)) group(node);
      if (node.type !== "raw" || !/^\s*<\/?(?:details|summary)\b/i.test(node.value)) {
        if (node.type !== "doctype") current().push(node);
        continue;
      }

      for (const [index, part] of node.value.split(tags).entries()) {
        const top = stack.at(-1);
        if (index % 2 === 0) {
          if (top && part.trim() && !part.includes("<")) top.children.push({ type: "text", value: part });
          continue;
        }
        const tag = part.toLowerCase();
        if (tag.startsWith("<details") && top?.tagName !== "summary") {
          // Leave pathological nesting to skipHtml instead of overflowing the JSX renderer.
          if (stack.length >= 64) return;
          stack.push({ type: "element", tagName: "details", properties: { open: /\sopen/.test(tag) }, children: [] });
        } else if (tag.startsWith("<summary") && top?.tagName === "details") {
          stack.push({ type: "element", tagName: "summary", properties: {}, children: [] });
        } else if (top && tag.startsWith(`</${top.tagName}`)) {
          stack.pop();
          current().push(top);
        }
      }
    }

    // An unfinished section must not hide the rest of the document.
    for (const pending of stack) {
      for (const child of pending.children) {
        if (child.type === "element" && child.tagName === "summary") {
          for (const label of child.children) children.push(label);
        } else children.push(child);
      }
    }
    parent.children = children;
  };
}

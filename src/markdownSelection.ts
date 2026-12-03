import { fromDom } from "hast-util-from-dom";
import { toMdast } from "hast-util-to-mdast";
import { gfmToMarkdown } from "mdast-util-gfm";
import { toMarkdown } from "mdast-util-to-markdown";

const markdownOptions = { bullet: "-" as const, extensions: [gfmToMarkdown()] };
const taskCheckbox = ":scope > input[type=checkbox], :scope > p:first-child > input[type=checkbox]";

function restoreListMarker(original: Element, clone: Element, range: Range) {
  if (original instanceof HTMLOListElement && clone instanceof HTMLOListElement) {
    const firstItem = Array.from(original.children).findIndex((item) => range.startContainer === original
      ? range.comparePoint(item, 0) >= 0
      : item.contains(range.startContainer));
    if (firstItem > 0) clone.start = original.start + firstItem;
  } else if (original.matches("li.task-list-item") && !clone.querySelector(taskCheckbox)) {
    const checkbox = original.querySelector(taskCheckbox);
    if (checkbox) clone.prepend(checkbox.cloneNode(true));
  }
}

function cloneMarkdownRange(range: Range, article: HTMLElement): DocumentFragment {
  const fragment = range.cloneContents();
  const container = range.commonAncestorContainer;
  const commonAncestor = container instanceof Element ? container : container.parentElement;

  // The clipped branch starts at the fragment's first child at each level.
  const start = range.startContainer;
  const startAncestors: Element[] = [];
  for (let ancestor = start instanceof Element ? start : start.parentElement;
    ancestor && ancestor !== commonAncestor; ancestor = ancestor.parentElement) {
    startAncestors.unshift(ancestor);
  }
  let branch: ParentNode = fragment;
  for (const original of startAncestors) {
    const clone = branch.firstElementChild;
    if (!clone) break;
    restoreListMarker(original, clone, range);
    branch = clone;
  }

  // A range inside one formatted element omits that element and its ancestors.
  for (let ancestor = commonAncestor; ancestor && ancestor !== article; ancestor = ancestor.parentElement) {
    const wrapper = ancestor.cloneNode(false) as Element;
    wrapper.append(...fragment.childNodes);
    restoreListMarker(ancestor, wrapper, range);
    fragment.append(wrapper);
  }

  return fragment;
}

function restoreMarkdownDiagrams(fragment: DocumentFragment, article: HTMLElement, range: Range) {
  for (const diagram of fragment.querySelectorAll<HTMLElement>("[data-markdown-diagram]")) {
    const original = article.querySelector(`[data-markdown-diagram="${CSS.escape(diagram.dataset.markdownDiagram!)}"]`);
    if (original && range.isPointInRange(original, 0) && range.isPointInRange(original, original.childNodes.length)) {
      const pre = document.createElement("pre");
      const code = document.createElement("code");
      code.className = "language-mermaid";
      code.textContent = diagram.dataset.markdownSource ?? "";
      pre.append(code);
      diagram.replaceWith(pre);
    } else {
      // A partial selection inside a diagram contains rendered labels.
      for (const decoration of diagram.querySelectorAll("style, defs, title, desc")) decoration.remove();
      diagram.replaceWith(document.createTextNode(diagram.textContent ?? ""));
    }
  }
}

export function selectedMarkdown(article: HTMLElement | null): string | undefined {
  const selection = window.getSelection();
  if (!article || !selection?.rangeCount || selection.isCollapsed) return;

  const range = selection.getRangeAt(0).cloneRange();
  if (!range.intersectsNode(article)) return;

  // Select All can extend outside the article into the surrounding viewer.
  const bounds = document.createRange();
  bounds.selectNodeContents(article);
  if (range.compareBoundaryPoints(Range.START_TO_START, bounds) < 0) range.setStart(article, 0);
  if (range.compareBoundaryPoints(Range.END_TO_END, bounds) > 0) range.setEnd(article, article.childNodes.length);
  if (range.collapsed) return;

  const fragment = cloneMarkdownRange(range, article);
  for (const control of fragment.querySelectorAll("[data-markdown-copy-ignore]")) control.remove();
  restoreMarkdownDiagrams(fragment, article, range);
  const text = fragment.textContent;
  if (!text?.trim()) return;

  for (const label of fragment.querySelectorAll("[data-markdown-href]")) {
    const link = document.createElement("a");
    link.setAttribute("href", label.getAttribute("data-markdown-href")!);
    link.append(...label.childNodes);
    label.replaceWith(link);
  }

  const markdown = toMarkdown(toMdast(fromDom(fragment)), markdownOptions).trimEnd();
  return markdown || text;
}

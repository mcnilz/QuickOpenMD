import mermaid from "mermaid";
import { registerCompactElkLayout, renderCompactElk } from "./compactElkLayout";
import { layoutDiagramTypes } from "./mermaidRenderTypes";
import type { DiagramRequest, DiagramResult } from "./mermaidRenderTypes";
import "./mermaidRenderer.css";
import diagramStyles from "./mermaidRenderer.css?inline";

const MAX_SOURCE_BYTES = 64 * 1024;
const MAX_SVG_BYTES = 2 * 1024 * 1024;
const MAX_DIMENSION = 16_384;
const SVG_NS = "http://www.w3.org/2000/svg";
const encoder = new TextEncoder();

async function render({ source, layout, edgeRouting, curve }: DiagramRequest, svgLabels: boolean): Promise<DiagramResult> {
  if (encoder.encode(source).length > MAX_SOURCE_BYTES) return { error: "size" };

  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    maxTextSize: MAX_SOURCE_BYTES,
    suppressErrorRendering: true,
    // WebKitGTK omits foreignObject labels when an SVG is decoded as an image.
    ...(svgLabels ? { htmlLabels: false } : {}),
    secure: ["secure", "securityLevel", "startOnLoad", "maxTextSize", "maxEdges", "suppressErrorRendering",
      "themeCSS", "dompurifyConfig", ...(svgLabels ? ["htmlLabels"] : [])],
    theme: "neutral",
    fontFamily: '"Segoe UI", system-ui, sans-serif',
    flowchart: { useMaxWidth: false, wrappingWidth: 250, nodeSpacing: 42, rankSpacing: 58 },
    sequence: { useMaxWidth: false, wrap: true, width: 185, messageMargin: 48 },
  });
  registerCompactElkLayout(mermaid);
  await document.fonts.ready;

  const parsed = await mermaid.parse(source, { suppressErrors: true });
  if (!parsed) return { error: "invalid" };
  const compact = layout === "compact-elk";
  // Mermaid merges the view options after the document config.
  const overrides = compact
    ? { layout: "elk", htmlLabels: false, flowchart: { wrappingWidth: 200, padding: 8 } }
    : { layout, layered: edgeRouting && { edgeRouting }, flowchart: curve && { curve } };
  const renderSource = layout || edgeRouting || curve
    ? `${source}\n%%{init: ${JSON.stringify(overrides)}}%%\n`
    : source;
  const result = compact
    ? await renderCompactElk(mermaid, "diagram", renderSource)
    : await mermaid.render("diagram", renderSource);
  if (encoder.encode(result.svg).length > MAX_SVG_BYTES) return { error: "size" };

  // Mermaid emits SVG for HTML embedding, which supplies the namespace for xlink attributes.
  const template = document.createElement("template");
  template.innerHTML = result.svg;
  const svg = template.content.firstElementChild;
  if (!(svg instanceof SVGSVGElement)) return { error: "invalid" };
  const { width, height } = svg.viewBox.baseVal;
  if (![width, height].every((value) => Number.isFinite(value) && value > 0 && value <= MAX_DIMENSION)) {
    return { error: "size" };
  }

  for (const link of svg.querySelectorAll("a")) {
    // Mermaid can put the node's positioning and styling on its link wrapper.
    const group = svg.ownerDocument.createElementNS(SVG_NS, "g");
    for (const name of ["id", "class", "style", "transform", "data-look"]) {
      const value = link.getAttribute(name);
      if (value !== null) group.setAttribute(name, value);
    }
    group.append(...link.childNodes);
    link.replaceWith(group);
  }
  const style = svg.ownerDocument.createElementNS(SVG_NS, "style");
  style.textContent = `${diagramStyles}
    [data-compact-elk] .compact-elk-decision > rect {
      stroke-dasharray: 1 3 !important; stroke-linecap: round;
    }`;
  svg.append(style);
  svg.setAttribute("width", String(Math.ceil(width)));
  svg.setAttribute("height", String(Math.ceil(height)));
  const labels = svg.cloneNode(true) as Element;
  for (const decoration of labels.querySelectorAll("style, defs, title, desc")) decoration.remove();
  const labelElements = [...labels.querySelectorAll("text, foreignObject")]
    .filter((element) => !element.parentElement?.closest("text, foreignObject"));
  const labelList = labelElements.map(labelText).filter(Boolean).join("\n");
  const description = [svg.querySelector("desc")?.textContent?.trim(), labelList]
    .filter(Boolean).join("\n").slice(0, 2048) || "Mermaid diagram";

  const image = new XMLSerializer().serializeToString(svg);
  if (encoder.encode(image).length > MAX_SVG_BYTES) return { error: "size" };
  return { image: {
    svg: image,
    width: Math.ceil(width),
    height: Math.ceil(height),
    description,
    labels: labelList || description,
    diagramType: result.diagramType,
    documentLayout: layoutDiagramTypes.has(result.diagramType) ? parsed.config.layout : undefined,
  } };
}

function labelText(element: Element) {
  const words: string[] = [];
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent?.replace(/\s+/g, " ").trim();
    if (text) words.push(text);
  }
  return words.join(" ");
}

async function run() {
  let result: DiagramResult;
  try {
    const response = await fetch("/request");
    result = await render(await response.json() as DiagramRequest, response.headers.has("QuickOpenMD-Svg-Labels"));
  } catch {
    result = { error: "invalid" };
  }
  await fetch("/result", { method: "POST", body: JSON.stringify(result) });
}

void run();

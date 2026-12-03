import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import { registerCompactElkLayout, renderCompactElk } from "./compactElkLayout";

const ZOOM_STEP = 10;
const layoutOptions = [
  { value: "elk", label: "ELK" },
  { value: "dagre", label: "Dagre" },
  { value: "layered", label: "Layered (Beta)" },
] as const;
const layoutDiagramTypes = new Set([
  "flowchart-v2", "classDiagram", "stateDiagram", "er", "requirement", "mindmap", "usecase", "agentflow",
]);
const layeredRoutingOptions = [
  { value: "rounded", label: "Rounded" },
  { value: "curved", label: "Curved" },
  { value: "stepped", label: "Stepped" },
  { value: "straight", label: "Straight" },
] as const;
const dagreCurveOptions = [
  { value: "basis", label: "Smooth" },
  { value: "linear", label: "Straight segments" },
  { value: "step", label: "Stepped" },
  { value: "stepBefore", label: "Step before" },
  { value: "stepAfter", label: "Step after" },
] as const;
type Layout = typeof layoutOptions[number]["value"] | "compact-elk";
let mermaidModule: Promise<typeof import("mermaid").default> | undefined;

function loadMermaid() {
  mermaidModule ??= import("mermaid").then(({ default: mermaid }) => {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      suppressErrorRendering: true,
      secure: ["secure", "securityLevel", "startOnLoad", "maxTextSize", "maxEdges", "suppressErrorRendering",
        "themeCSS", "dompurifyConfig"],
      theme: "neutral",
      fontFamily: '"Segoe UI", system-ui, sans-serif',
      flowchart: { useMaxWidth: false, wrappingWidth: 250, nodeSpacing: 42, rankSpacing: 58 },
      sequence: { useMaxWidth: false, wrap: true, width: 185, messageMargin: 48 },
    });
    registerCompactElkLayout(mermaid);
    return mermaid;
  });
  return mermaidModule;
}

export function MermaidDiagram({ source, reader }: { source: string; reader: RefObject<HTMLElement | null> }) {
  const id = `diagram-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const [layout, setLayout] = useState<Layout | "">("");
  const [routing, setRouting] = useState("");
  const [rendered, setRendered] = useState<{
    source: string;
    svg: string;
    diagramType: string;
    documentLayout?: string;
  }>();
  const [failedSource, setFailedSource] = useState<string>();
  const [zoom, setZoom] = useState<number | null>(null);
  const [fittedZoomPercent, setFittedZoomPercent] = useState(100);
  const autoFit = zoom === null;
  const zoomPercent = zoom ?? 100;
  const currentDiagram = rendered?.source === source ? rendered : undefined;
  const svg = currentDiagram?.svg;
  const renderFailed = failedSource === source;
  const showLayout = currentDiagram && layoutDiagramTypes.has(currentDiagram.diagramType);
  const isFlowchart = currentDiagram?.diagramType === "flowchart-v2" || currentDiagram?.diagramType === "flowchart-elk";
  const effectiveLayout = layout || currentDiagram?.documentLayout;
  const layered = showLayout && effectiveLayout === "layered";
  const dagreFlowchart = currentDiagram?.diagramType === "flowchart-v2" && effectiveLayout === "dagre";
  const routingOptions = layered ? layeredRoutingOptions : dagreFlowchart ? dagreCurveOptions : undefined;
  const edgeRouting = layered ? layeredRoutingOptions.find(({ value }) => value === routing)?.value : undefined;
  const curve = dagreFlowchart ? dagreCurveOptions.find(({ value }) => value === routing)?.value : undefined;
  const documentSettings = useRef<{ source: string; layout?: string } | undefined>(undefined);
  const renderCount = useRef(0);
  const frame = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  const viewport = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let active = true;

    async function renderDiagram() {
      try {
        const mermaid = await loadMermaid();
        await document.fonts.ready;
        if (!active) return;
        // The extra directive applies only to this render. Mermaid merges it after the document config.
        const compact = layout === "compact-elk";
        const overrides = compact ? {
          layout: "elk",
          htmlLabels: false,
          flowchart: { wrappingWidth: 200, padding: 8 },
        } : {
          layout: layout || undefined,
          layered: edgeRouting && { edgeRouting },
          flowchart: curve && { curve },
        };
        const renderSource = layout || edgeRouting || curve
          ? `${source}\n%%{init: ${JSON.stringify(overrides)}}%%\n`
          : source;
        const renderId = `${id}-${++renderCount.current}`;
        const result = compact
          ? await renderCompactElk(mermaid, renderId, renderSource)
          : await mermaid.render(renderId, renderSource);
        if (!active) return;
        if (documentSettings.current?.source !== source && layoutDiagramTypes.has(result.diagramType)) {
          const parsed = await mermaid.parse(source, { suppressErrors: true });
          if (!active) return;
          documentSettings.current = { source, layout: parsed ? parsed.config.layout : undefined };
        }
        const settings = documentSettings.current;
        setRendered({
          source,
          svg: result.svg,
          diagramType: result.diagramType,
          documentLayout: settings?.source === source ? settings.layout : undefined,
        });
        setFailedSource(undefined);
      } catch {
        if (active) setFailedSource(source);
      }
    }

    void renderDiagram();
    return () => { active = false; };
  }, [curve, edgeRouting, id, layout, source]);

  useLayoutEffect(() => {
    const element = viewport.current?.querySelector("svg");
    if (!element) return;

    // The toolbar uses the original width, while the SVG can fill more of the window as it scales.
    const { width, height } = element.viewBox.baseVal;
    if (width > 0 && height > 0) {
      const naturalWidth = Math.ceil(width);
      const scale = zoomPercent / 100;
      frame.current?.style.setProperty("--diagram-natural-width", `${naturalWidth}px`);
      element.setAttribute("width", String(naturalWidth * scale));
      element.setAttribute("height", String(Math.ceil(height) * scale));
      element.style.removeProperty("max-width");
    }
  }, [svg, zoomPercent]);

  useLayoutEffect(() => {
    const diagram = panel.current;
    const controls = toolbar.current;
    const diagramFrame = frame.current;
    const readerElement = reader.current;
    if (!diagram || !controls || !diagramFrame || !readerElement) return;
    const naturalWidth = Math.ceil(viewport.current?.querySelector("svg")?.viewBox.baseVal.width ?? 0);

    const fitToReader = () => {
      const { left, width } = diagramFrame.getBoundingClientRect();
      const readerLeft = readerElement.getBoundingClientRect().left;
      const readerWidth = readerElement.clientWidth;
      const readerRight = readerLeft + readerWidth;
      for (const element of [diagram, controls]) {
        const elementWidth = element.getBoundingClientRect().width;
        const centered = left + (width - elementWidth) / 2;
        const visibleLeft = Math.max(readerLeft, Math.min(centered, readerRight - elementWidth));
        element.style.setProperty("--diagram-offset", `${visibleLeft - centered}px`);
      }

      if (naturalWidth > 0) {
        // Round down so the next slider step increases the fitted scale.
        const fit = Math.min(100, (100 * readerWidth) / naturalWidth);
        const fittedStep = Math.floor(fit / ZOOM_STEP) * ZOOM_STEP;
        setFittedZoomPercent(Math.max(ZOOM_STEP, fittedStep));
      }
    };

    fitToReader();
    const resize = new ResizeObserver(fitToReader);
    resize.observe(diagram);
    resize.observe(diagramFrame);
    resize.observe(readerElement);
    return () => resize.disconnect();
  }, [reader, svg]);

  if (!svg && renderFailed) {
    return (
      <div className="diagram-error">
        <p role="status" data-markdown-copy-ignore>Could not render the Mermaid diagram.</p>
        <pre><code className="language-mermaid">{source}</code></pre>
      </div>
    );
  }

  if (!svg) return <p role="status" data-diagram-loading="true" data-markdown-copy-ignore>Rendering Mermaid diagram…</p>;

  return (
    <div className="diagram-frame" ref={frame}>
      <div className="diagram-toolbar" ref={toolbar} data-markdown-copy-ignore>
        <div className="diagram-controls">
          {(showLayout || isFlowchart) && (
            <select
              aria-label="Layout for this Mermaid diagram"
              title="Diagram layout"
              value={layout}
              onChange={(event) => {
                setLayout(event.currentTarget.value as Layout | "");
                setRouting("");
              }}
            >
              <option value="">Document layout</option>
              {showLayout && layoutOptions.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
              {isFlowchart && <option value="compact-elk">Compact ELK</option>}
            </select>
          )}
          {routingOptions && (
            <select
              aria-label="Edge routing for this Mermaid diagram"
              title="Edge routing"
              value={routing}
              onChange={(event) => setRouting(event.currentTarget.value)}
            >
              <option value="">Document routing</option>
              {routingOptions.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
            </select>
          )}
          <button
            type="button"
            aria-pressed={autoFit}
            onClick={() => setZoom(null)}
          >Fit to Width</button>
          <input
            type="range"
            min={ZOOM_STEP}
            max={200}
            step={ZOOM_STEP}
            value={zoom ?? fittedZoomPercent}
            aria-label="Zoom for this Mermaid diagram"
            aria-valuetext={autoFit ? "Fit to width" : `${zoomPercent}%`}
            onChange={(event) => setZoom(event.currentTarget.valueAsNumber)}
          />
          <span aria-hidden="true">{autoFit ? "" : `${zoomPercent}%`}</span>
        </div>
      </div>
      <div className="diagram-panel" ref={panel}>
        {renderFailed && (
          <p className="diagram-settings-error" role="status" data-markdown-copy-ignore>
            Could not apply the diagram settings.
          </p>
        )}
        <div
          className="diagram-scroll"
          data-fit-width={autoFit ? "" : undefined}
          ref={viewport}
          role="region"
          aria-label="Mermaid diagram"
          data-markdown-diagram={id}
          data-markdown-source={source}
          tabIndex={0}
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      </div>
    </div>
  );
}

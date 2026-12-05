import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RefObject } from "react";
import { queueDiagram } from "./diagramQueue";
import type { DiagramCache } from "./diagramQueue";
import { layoutDiagramTypes } from "./mermaidRenderTypes";
import type { DiagramFailure, DiagramImage, DiagramRequest, DiagramResult, Layout } from "./mermaidRenderTypes";

const ZOOM_STEP = 10;
const layoutOptions = [
  { value: "elk", label: "ELK" },
  { value: "dagre", label: "Dagre" },
  { value: "layered", label: "Layered (Beta)" },
] as const;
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
const explanations: Record<DiagramFailure, string> = {
  invalid: "Could not render the Mermaid diagram.",
  size: "The Mermaid diagram exceeds the size limit.",
  timeout: "The Mermaid diagram took too long to render.",
  memory: "The Mermaid diagram exceeded the renderer’s memory limit.",
  unavailable: "The Mermaid renderer stopped or could not start.",
  interrupted: "Rendering the Mermaid diagram was interrupted.",
};

function DiagramRenderStatus({ updating = false }: { updating?: boolean }) {
  return (
    <div
      className={`diagram-render-status${updating ? " diagram-render-status--updating" : ""}`}
      role="status"
      data-diagram-loading={updating ? undefined : "true"}
      data-markdown-copy-ignore
    >
      {updating ? "Updating diagram…" : "Rendering Mermaid diagram…"}
    </div>
  );
}

export function MermaidDiagram({ source, reader, cache }: {
  source: string;
  reader: RefObject<HTMLElement | null>;
  cache: DiagramCache;
}) {
  const id = `diagram-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const [layout, setLayout] = useState<Layout | "">("");
  const [routing, setRouting] = useState("");
  const [rendered, setRendered] = useState<DiagramImage>();
  const [finished, setFinished] = useState<{ key: string; result: DiagramResult }>();
  const [showLabels, setShowLabels] = useState(false);
  const [zoom, setZoom] = useState<number | null>(null);
  const [fittedZoomPercent, setFittedZoomPercent] = useState(100);
  const autoFit = zoom === null;
  const zoomPercent = zoom ?? 100;
  const documentLayout = rendered?.documentLayout;
  const effectiveLayout = layout || documentLayout;
  const edgeRouting = effectiveLayout === "layered" ? layeredRoutingOptions.find(({ value }) => value === routing)?.value : undefined;
  const curve = effectiveLayout === "dagre" ? dagreCurveOptions.find(({ value }) => value === routing)?.value : undefined;
  const request = useMemo<DiagramRequest>(() => ({ source, layout: layout || undefined, edgeRouting, curve }),
    [source, layout, edgeRouting, curve]);
  const key = useMemo(() => JSON.stringify(request), [request]);
  const cached = cache.get(key);
  const result = finished?.key === key ? finished.result : cached;
  const image = result && "image" in result ? result.image : rendered;
  const error = result && "error" in result ? explanations[result.error] : undefined;
  const imageUrl = useMemo(() => image ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(image.svg)}` : undefined, [image]);
  const showLayout = image && layoutDiagramTypes.has(image.diagramType);
  const isFlowchart = image?.diagramType === "flowchart-v2" || image?.diagramType === "flowchart-elk";
  const layered = showLayout && effectiveLayout === "layered";
  const dagreFlowchart = image?.diagramType === "flowchart-v2" && effectiveLayout === "dagre";
  const routingOptions = layered ? layeredRoutingOptions : dagreFlowchart ? dagreCurveOptions : undefined;
  const frame = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  const sourceNotice = error && (
    <div className="diagram-error">
      <p role="status" data-markdown-copy-ignore>{error}</p>
      <pre><code className="language-mermaid">{source}</code></pre>
    </div>
  );

  useLayoutEffect(() => cache.retain(source, key), [cache, key, source]);

  useEffect(() => {
    const saved = cache.get(key);
    if (saved) {
      if ("image" in saved) setRendered(saved.image);
      return;
    }
    return queueDiagram(request, frame.current!, (next) => {
      cache.set(source, key, next);
      setFinished({ key, result: next });
      if ("image" in next) setRendered(next.image);
    });
  }, [cache, key, request, source]);

  useLayoutEffect(() => {
    const diagram = panel.current;
    const controls = toolbar.current;
    const diagramFrame = frame.current;
    const readerElement = reader.current;
    if (!diagram || !controls || !diagramFrame || !readerElement) return;
    const naturalWidth = image?.width ?? 0;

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
  }, [reader, image]);

  if (!image) {
    return <div ref={frame} data-markdown-diagram={error ? undefined : id} data-markdown-source={source}>
      {sourceNotice ?? <DiagramRenderStatus />}
    </div>;
  }

  return (
    <div className="diagram-frame" ref={frame} style={{ ["--diagram-natural-width" as string]: `${image.width}px` }}>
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
          <button type="button" aria-expanded={showLabels} aria-controls={`${id}-labels`}
            onClick={() => setShowLabels((shown) => !shown)}>Labels</button>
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
        {!result && <DiagramRenderStatus updating />}
        {sourceNotice ?? <div
          className="diagram-scroll"
          data-fit-width={autoFit ? "" : undefined}
          role="region"
          aria-label="Mermaid diagram"
          data-markdown-diagram={id}
          data-markdown-source={source}
          tabIndex={0}
        >
          <img alt={image.description} src={imageUrl} draggable={false}
            width={Math.round(image.width * zoomPercent / 100)} height={Math.round(image.height * zoomPercent / 100)}
            onError={() => {
              if (!result || !("image" in result)) return;
              const invalid = { error: "invalid" } as const;
              cache.set(source, key, invalid);
              setFinished({ key, result: invalid });
              setRendered(undefined);
            }} />
          <div id={`${id}-labels`} className="diagram-labels" hidden={!showLabels}>{showLabels && image.labels}</div>
        </div>}
      </div>
    </div>
  );
}

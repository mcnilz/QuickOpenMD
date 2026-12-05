export type Layout = "elk" | "dagre" | "layered" | "compact-elk";
export type DiagramRequest = {
  source: string;
  layout?: Layout;
  edgeRouting?: "rounded" | "curved" | "stepped" | "straight";
  curve?: "basis" | "linear" | "step" | "stepBefore" | "stepAfter";
};

export type DiagramImage = {
  svg: string;
  diagramType: string;
  documentLayout?: string;
  description: string;
  labels: string;
  width: number;
  height: number;
};

export type DiagramFailure = "invalid" | "size" | "timeout" | "memory" | "unavailable" | "interrupted";
export type DiagramResult = { image: DiagramImage } | { error: DiagramFailure };
export type DiagramReply = DiagramResult | { deferred: true };

export const layoutDiagramTypes = new Set([
  "flowchart-v2", "classDiagram", "stateDiagram", "er", "requirement", "mindmap", "usecase", "agentflow",
]);

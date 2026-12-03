/// <reference types="vite/client" />

import type { LayoutLoaderDefinition } from "mermaid";

type Mermaid = typeof import("mermaid").default;
type ElkRenderer = Awaited<ReturnType<LayoutLoaderDefinition["loader"]>>;

// Mermaid 12.4.1 ships its ELK renderer as a lazy chunk with a generated name.
const elkRenderers = import.meta.glob<ElkRenderer>("/node_modules/mermaid/dist/chunks/mermaid.core/elk-*.mjs");
const compactRenders = new Set<string>();
const decisionShapes = new Set(["diam", "diamond", "decision", "question"]);

function svgLabelText(label?: string, labelType?: string) {
  if (!label || labelType === "markdown" || !/<[a-z]/i.test(label)) return label;

  // Mermaid's SVG formatter treats HTML in ordinary labels as literal text.
  const template = document.createElement("template");
  template.innerHTML = label;
  for (const lineBreak of template.content.querySelectorAll("br")) lineBreak.replaceWith("\n");
  template.content.replaceChildren(template.content.textContent ?? "");
  return template.innerHTML;
}

export function registerCompactElkLayout(mermaid: Mermaid) {
  mermaid.registerLayoutLoaders([{
    name: "elk",
    algorithm: "elk.layered",
    loader: async () => {
      const [loadElk] = Object.values(elkRenderers);
      const elk = await loadElk();
      return {
        async render(data, svg, helpers, options) {
          if (data.diagramId && compactRenders.has(data.diagramId)) {
            // Explicit ELK settings would otherwise take precedence over the preset.
            data.config = {
              ...data.config,
              elk: {
                ...data.config.elk,
                preset: "legacy",
                layeringStrategy: undefined,
                nodePlacementStrategy: undefined,
                nodePlacementAlignment: undefined,
                cycleBreakingStrategy: undefined,
              },
            };
            svg.attr("data-compact-elk", "");
            for (const node of data.nodes) {
              node.label = svgLabelText(node.label, node.labelType);
              if (!node.isGroup && node.shape && decisionShapes.has(node.shape)) {
                // Change the shape before ELK measures the nodes and routes the edges.
                node.shape = "roundedRect";
                node.look = "classic";
                node.cssClasses = `${node.cssClasses ?? ""} compact-elk-decision`;
              }
            }
            for (const edge of data.edges) {
              edge.label = svgLabelText(edge.label, edge.labelType);
            }
          }
          await elk.render(data, svg, helpers, options);
        },
      };
    },
  }]);
}

export async function renderCompactElk(mermaid: Mermaid, id: string, renderSource: string) {
  compactRenders.add(id);
  try {
    return await mermaid.render(id, renderSource);
  } finally {
    compactRenders.delete(id);
  }
}

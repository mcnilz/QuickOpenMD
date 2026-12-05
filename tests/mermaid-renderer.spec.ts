import { expect, test } from "@playwright/test";
import { serveMermaidRenderer } from "./serve-mermaid-renderer";

test("the renderer returns a bounded image and a text alternative without active diagram links", async ({ page }) => {
  const outbound: string[] = [];
  const result = await serveMermaidRenderer(page, {
    source: 'flowchart LR\nA[Start] --> B[End]\nclick A href "https://example.invalid"',
  }, outbound);
  expect(result).toHaveProperty("image");
  if (!("image" in result)) return;
  const { image } = result;
  expect(image.svg).toContain("<svg");
  expect(image.svg).not.toContain("example.invalid");
  expect(image.description).toMatch(/Start.*End/s);
  expect(image.width).toBeGreaterThan(0);
  expect(image.height).toBeGreaterThan(0);
  expect(outbound).toEqual([]);
});

test("the WebKit renderer uses SVG text even when the document requests HTML labels", async ({ page }) => {
  const result = await serveMermaidRenderer(page, {
    source: "---\nconfig:\n  htmlLabels: true\n---\nflowchart LR\nA[Visible label] --> B[Next label]",
  }, [], true);
  expect(result).toHaveProperty("image");
  if (!("image" in result)) return;
  expect(result.image.svg).not.toContain("<foreignObject");
  expect(result.image.svg).toContain("<tspan");
  expect(result.image.description).toMatch(/Visible label/);
});

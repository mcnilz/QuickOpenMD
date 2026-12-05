import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import type { DiagramRequest, DiagramResult } from "../src/mermaidRenderTypes";

export async function serveMermaidRenderer(page: Page, request: DiagramRequest, externalRequests: string[], svgLabels = false) {
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== "https://renderer.test") {
      externalRequests.push(url.href);
      return route.abort();
    }
    if (url.pathname === "/request") return route.fulfill({
      json: request,
      headers: svgLabels ? { "QuickOpenMD-Svg-Labels": "true" } : undefined,
    });
    if (url.pathname === "/result") return route.fulfill({ status: 204 });
    return route.fulfill({ path: fileURLToPath(new URL(`../dist${url.pathname}`, import.meta.url)) });
  });

  const [result] = await Promise.all([
    page.waitForRequest("https://renderer.test/result", { timeout: 8000 }),
    page.goto("https://renderer.test/mermaid-renderer.html"),
  ]);
  return result.postDataJSON() as DiagramResult;
}

import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import type { Plugin } from "vite";

const projectRoot = fileURLToPath(new URL(".", import.meta.url));

function thirdPartyNotices(): Plugin {
  return {
    name: "third-party-notices",
    apply: "build",
    generateBundle(_options, bundle) {
      const actual = new Set<string>();
      for (const output of Object.values(bundle)) {
        if (output.type !== "chunk") continue;
        for (const [id, module] of Object.entries(output.modules)) {
          if (!module.renderedLength) continue;
          const path = relative(projectRoot, id.replace(/^\0/, "").split("?")[0]).replaceAll("\\", "/");
          const match = path.match(/^(node_modules\/(?:.*\/node_modules\/)?(?:@[^/]+\/)?[^/]+)/);
          if (match) actual.add(match[1]);
        }
      }

      const review = JSON.parse(readFileSync(new URL("./licenses/review.json", import.meta.url), "utf8"));
      const lock = JSON.parse(readFileSync(new URL("./package-lock.json", import.meta.url), "utf8"));
      const expected = new Set<string>(review.frontendPackages);
      const added = [...actual].filter((path) => !expected.has(path)).sort();
      const removed = [...expected].filter((path) => !actual.has(path)).sort();
      const unlocked = [...actual].filter((path) => {
        const installed = JSON.parse(readFileSync(new URL(`./${path}/package.json`, import.meta.url), "utf8"));
        return installed.version !== lock.packages[path]?.version;
      }).sort();
      if (added.length || removed.length || unlocked.length) {
        this.error(["The packages in the frontend bundle differ from the license review.",
          ...added.map((path) => `Added ${path}`),
          ...removed.map((path) => `Removed ${path}`),
          ...unlocked.map((path) => `Installed version differs from the lockfile for ${path}`)].join("\n"));
      }
      this.emitFile({
        type: "asset",
        fileName: "THIRD-PARTY-NOTICES.txt",
        source: readFileSync(new URL("./THIRD-PARTY-NOTICES.txt", import.meta.url)),
      });
    },
  };
}

export default defineConfig({
  plugins: [thirdPartyNotices()],
  clearScreen: false,
  server: {
    host: "127.0.0.1",
    port: 1420,
    strictPort: true,
    watch: { ignored: ["**/src-tauri/**", "**/.toolchain/**"] },
  },
  build: {
    // Keep Vite's output compatible with the minimum WebView2 version supported by Tauri.
    target: "chrome105",
    rollupOptions: {
      input: {
        viewer: fileURLToPath(new URL("index.html", import.meta.url)),
        mermaidRenderer: fileURLToPath(new URL("mermaid-renderer.html", import.meta.url)),
      },
    },
  },
});

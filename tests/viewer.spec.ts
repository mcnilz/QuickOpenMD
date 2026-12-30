import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";
import type { DocumentView, DropChoice } from "../src/App";
import type { DiagramRequest, DiagramReply } from "../src/mermaidRenderTypes";
import type { ProjectItem } from "../src/ProjectSidebar";
import { serveMermaidRenderer } from "./serve-mermaid-renderer";

interface ProjectFolderFiles { folders: ProjectItem[]; files: ProjectItem[] }

async function serveViewer(
  page: Page,
  selections: Array<DocumentView | null>,
  associationActions: string[] = [],
  navigation: {
    links?: Record<string, DocumentView | "newWindow">;
    directoryLinks?: Record<string, ProjectFolderFiles["folders"]>;
    back?: DocumentView[];
    drops?: { choice: DropChoice; view: DocumentView }[];
    projects?: Record<string, { root: string; name: string; batches: ProjectFolderFiles[][] }>;
    projectFiles?: Record<string, DocumentView>;
    pollGit?: boolean;
    changes?: { start: number; end: number; kind: string }[];
  } = {},
  canSetFileAssociations = true,
  renderOverride?: (request: DiagramRequest) => Promise<DiagramReply>,
) {
  const externalRequests: string[] = [];
  const jobs = new Map<number, Page>();
  await page.exposeFunction("testRenderMermaid", async (job: number, request: DiagramRequest) => {
    if (renderOverride) return renderOverride(request);
    const renderer = await page.context().newPage();
    jobs.set(job, renderer);
    try {
      return await serveMermaidRenderer(renderer, request, externalRequests);
    } finally {
      jobs.delete(job);
      if (!renderer.isClosed()) await renderer.close();
    }
  });
  await page.exposeFunction("testCancelMermaid", async (job: number) => {
    await jobs.get(job)?.close();
  });
  const index = readFileSync(new URL("../dist/index.html", import.meta.url), "utf8");
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== "https://viewer.test") {
      externalRequests.push(url.href);
      return route.abort();
    }
    if (url.pathname === "/") {
      return route.fulfill({
        contentType: "text/html",
        body: index.replace("<head>", '<head><script type="module" src="/__test/bootstrap.js"></script>'),
      });
    }
    if (url.pathname === "/__test/bootstrap.js") {
      return route.fulfill({
        contentType: "text/javascript",
        body: `
          import { mockIPC, mockWindows } from "/__test/tauri-mocks.js";
          mockWindows("main");
          const selections = ${JSON.stringify(selections)};
          const associationActions = ${JSON.stringify(associationActions)};
          const navigation = ${JSON.stringify(navigation)};
          const readingPositions = [];
          let publish;
          const projects = new Map();
          mockIPC((command, args) => {
            if (command === "installed_fonts") return {
              all: ["Verdana", "Georgia", "Courier New", "Example Installed Font"], monospace: ["Courier New"],
            };
            if (command === "subscribe_to_documents") {
              publish = (view) => args.channel.onmessage(view);
              publish({ document: null, error: null });
              return { canSetFileAssociations: ${canSetFileAssociations} };
            } else if (command === "choose_markdown") {
              const selection = selections.shift();
              if (selection) publish(selection);
            } else if (command === "follow_document_link") {
              const folders = navigation.directoryLinks?.[args.path];
              if (folders) return args.target.window === "currentWindow" ? folders : null;
              const target = navigation.links?.[args.path];
              if (args.target.window === "newWindow" && target === "newWindow") window.recordNewWindow(args.path);
              else if (args.target.window === "currentWindow" && target && target !== "newWindow") {
                if (!target.error) readingPositions.push(args.target.position);
                publish(target);
              }
              else throw new Error("Unexpected link activation");
            } else if (command === "git_changes") {
              return navigation.changes ?? null;
            } else if (command === "browse_project") {
              const project = navigation.projects?.[args.projectId];
              if (!project) return false;
              projects.set(args.channel.id, { project, id: args.projectId });
              window.projectChanged = () => args.channel.onmessage({ kind: "changed" });
              args.channel.onmessage({ kind: "started", root: project.root, name: project.name, pollGit: navigation.pollGit });
              return true;
            } else if (command === "project_folder") {
              const {project, id} = projects.get(args.channelId);
              return (async () => {
                await window.folderAction?.(args.folderId, args.open);
                if (!args.open) return null;
                await window.waitForProject?.(id, args.folderId);
                const directories = new Map();
                const files = [];
                for (const {folders, files: items} of project.batches.flat()) {
                  const level = args.folderId ? folders.findIndex(f => f.id === args.folderId) + 1 : 0;
                  if (args.folderId && !level) continue;
                  const child = folders[level];
                  if (child) directories.set(child.id, child);
                  else files.push(...items);
                }
                return { directories: [...directories.values()], files: await window.folderFiles?.(args.folderId) ?? files, watching: true };
              })();
            } else if (command === "refresh_project") {
              return window.readGit?.() ?? null;
            } else if (command === "stop_project_scan") {
              return window.recordStoppedScan?.(args.channelId);
            } else if (command === "open_project_file") {
              const target = navigation.projectFiles?.[args.fileId];
              if (!target) throw new Error("Unexpected project file activation");
              readingPositions.push(args.position);
              publish(target);
            } else if (command === "open_external_url") {
              return window.recordExternalUrl(args.url);
            } else if (command === "go_back") {
              const previous = navigation.back?.shift();
              if (previous?.document) {
                const position = readingPositions.pop();
                publish({ ...previous, document: { ...previous.document, position } });
              }
            } else if (command === "resolve_drop") {
              const next = navigation.drops?.shift();
              if (!next || next.choice !== args.choice) throw new Error("Unexpected drop choice");
              publish(next.view);
            } else if (command === "set_file_associations") {
              if (args.action !== associationActions.shift()) throw new Error("Unexpected registration action");
            } else if (command === "plugin:window|set_title") {
              document.title = args.value;
            } else if (command === "render_mermaid") {
              return window.testRenderMermaid(args.job, args.request);
            } else if (command === "cancel_mermaid") {
              return window.testCancelMermaid(args.job);
            } else {
              throw new Error("Unexpected Tauri command " + command);
            }
          });
          window.addEventListener("test-refresh", (event) => publish(event.detail));
        `,
      });
    }
    if (url.pathname === "/__test/tauri-mocks.js") {
      return route.fulfill({ path: fileURLToPath(import.meta.resolve("@tauri-apps/api/mocks")) });
    }
    return route.fulfill({ path: fileURLToPath(new URL(`../dist${url.pathname}`, import.meta.url)) });
  });
  return externalRequests;
}

async function imageSource(image: Locator) {
  const url = await image.getAttribute("src");
  return decodeURIComponent(url!.slice(url!.indexOf(",") + 1));
}

async function svgAttributes(image: Locator, selector: string, attribute: string) {
  return image.evaluate((img, { selector, attribute }) => {
    const url = (img as HTMLImageElement).src;
    const svg = new DOMParser().parseFromString(decodeURIComponent(url.slice(url.indexOf(",") + 1)), "image/svg+xml");
    return [...svg.querySelectorAll(selector)].map((node) => node.getAttribute(attribute));
  }, { selector, attribute });
}

async function inspectImage<T>(image: Locator, inspect: (svg: Locator) => Promise<T>) {
  const page = await image.page().context().newPage();
  try {
    // Load only trusted geometry fixtures here. The viewer itself displays a passive image.
    await page.evaluate((source) => {
      const svg = new DOMParser().parseFromString(source, "image/svg+xml");
      document.body.append(document.importNode(svg.documentElement, true));
    }, await imageSource(image));
    return await inspect(page.locator("svg"));
  } finally {
    await page.close();
  }
}

async function selectContextMenuAction(page: Page, name = "Open File") {
  await page.getByRole("main").click({ button: "right", position: { x: 80, y: 20 } });
  await page.getByRole("button", { name }).click();
}

test("toggles Git markers on rendered blocks with YAML line offsets", async ({ page }) => {
  const text = "---\ntitle: Guide\n---\n# Guide\n\nFirst\nsecond\n\n- One\n- Two\n\n| A |\n| - |\n| B |";
  await serveViewer(page, [{ document: { id: 1, name: "Guide.md", text }, error: null }], [], {
    changes: [
      { start: 2, end: 2, kind: "modified" },
      { start: 7, end: 7, kind: "modified" },
      { start: 10, end: 10, kind: "new" },
      { start: 14, end: 14, kind: "new" },
    ],
  });
  await page.goto("/");
  await selectContextMenuAction(page);
  const marks = page.locator("article [data-change]");
  await expect(marks).toHaveCount(4);
  await expect(page.locator("article p")).toHaveAttribute("data-change", "modified");
  await expect(page.locator("article li[data-change=new]")).toHaveText("Two");
  await expect(page.locator("article tr[data-change=new]")).toHaveText("B");
  await selectContextMenuAction(page, "Hide Git Changes");
  await expect(marks).toHaveCount(0);
  await selectContextMenuAction(page, "Show Git Changes");
  await expect(page.getByRole("button", { name: "Hide Git Changes" })).toBeHidden();
  await expect(marks).toHaveCount(4);
});

test("places Git highlights outside list markers without moving wrapped text", async ({ page }) => {
  const text = "- First item\n- A longer entry that wraps across several lines while keeping the text aligned with the other items in the list.\n- Last item";
  await page.setViewportSize({ width: 440, height: 360 });
  await serveViewer(page, [{ document: { id: 1, name: "Guide.md", text }, error: null }], [], {
    changes: [{ start: 2, end: 2, kind: "modified" }],
  });
  await page.goto("/");
  await selectContextMenuAction(page);
  const item = page.locator("article li").nth(1);
  await expect(item).toHaveAttribute("data-change", "modified");
  const bounds = await item.boundingBox();
  const stripe = await item.evaluate(node => {
    const style = getComputedStyle(node, "::after");
    return node.getBoundingClientRect().left + parseFloat(style.left) + parseFloat(style.borderLeftWidth);
  });
  expect(stripe).toBeGreaterThan(0);
  expect(stripe).toBeLessThan((await page.locator("article ul").boundingBox())!.x);
  await selectContextMenuAction(page, "Hide Git Changes");
  await expect(item).not.toHaveAttribute("data-change");
  expect(await item.boundingBox()).toEqual(bounds);
});

test("marks deletion gaps by default at the start, between and inside blocks, and at the end", async ({ page }) => {
  const text = "# Guide\n\nFirst\nsecond\nthird\n\nLast";
  await serveViewer(page, [{ document: { id: 1, name: "Guide.md", text }, error: null }], [], {
    changes: [0, 3, 5, 7].map(start => ({ start, end: start, kind: "deleted" })),
  });
  await page.goto("/");
  await selectContextMenuAction(page);
  const marks = page.locator("article [data-deletion]");
  await expect(marks).toHaveCount(4);
  await expect(marks).toHaveText(["Guide", "First second third", "Last", ""]);
  const styles = await marks.evaluateAll(nodes => nodes.map(node => {
    const marker = getComputedStyle(node, "::before");
    return [marker.backgroundImage, marker.backgroundPositionY, marker.height];
  }));
  for (const [image] of styles) expect(image).toContain("rgb(197, 45, 54)");
  expect(parseFloat(styles[1][1])).toBeCloseTo(33.33, 1);
  expect(styles[3][2]).toBe("3px");
  await selectContextMenuAction(page, "Hide Git Changes");
  await expect(marks).toHaveCount(0);
});

test("keeps Git marks aligned beside the scrollbar during scrolling and resizing", async ({ page }) => {
  const text = Array.from({ length: 100 }, (_, i) => `Paragraph ${i}`).join("\n\n");
  await serveViewer(page, [{ document: { id: 1, name: "Guide.md", text }, error: null }], [], {
    changes: [
      { start: 5, end: 5, kind: "new" },
      { start: 99, end: 99, kind: "modified" },
      { start: 197, end: 197, kind: "deleted" },
    ],
  });
  await page.setViewportSize({ width: 900, height: 600 });
  await page.goto("/");
  await selectContextMenuAction(page);
  const marks = page.locator(".git-overview span");
  await expect(marks).toHaveCount(3);
  await expect(marks.nth(0)).toHaveCSS("background-color", "rgb(40, 132, 73)");
  await expect(marks.nth(1)).toHaveCSS("background-color", "rgb(191, 119, 12)");
  await expect(marks.nth(2)).toHaveCSS("background-color", "rgb(197, 45, 54)");
  const positions = () => marks.evaluateAll(nodes => nodes.map(n => n.getBoundingClientRect().top));
  const initial = await positions();
  expect(initial[0]).toBeLessThan(40);
  expect(initial[1]).toBeGreaterThan(280);
  expect(initial[1]).toBeLessThan(320);
  expect(initial[2]).toBeGreaterThan(550);
  await page.getByRole("main").evaluate(reader => reader.scrollTop = reader.scrollHeight);
  expect(await positions()).toEqual(initial);
  await page.setViewportSize({ width: 900, height: 400 });
  await expect.poll(async () => (await positions())[1]).toBeCloseTo(initial[1] * 2 / 3, 0);
  await selectContextMenuAction(page, "Hide Git Changes");
  await expect(marks).toHaveCount(0);
});

test("reveals the sidebar icon in the top-left corner and toggles in place", async ({ page }) => {
  await serveViewer(page, [{ document: { id: 1, name: "Guide.md", text: "# Guide" }, error: null }]);
  await page.goto("/");
  const toggle = page.getByRole("button", { name: "Toggle Project Sidebar" });
  const icon = toggle.locator("svg");
  const sidebar = page.getByRole("complementary", { name: "Project files" });
  await expect(toggle).toHaveCount(0);
  await selectContextMenuAction(page);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(icon).toBeHidden();
  await page.mouse.move(5, 5);
  await expect(icon).toBeVisible();
  await page.mouse.click(20, 20);
  await expect(sidebar).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await page.mouse.move(300, 200);
  await expect(icon).toBeHidden();
  await page.mouse.move(20, 20);
  await expect(icon).toBeVisible();
  await page.mouse.click(20, 20);
  await expect(sidebar).toBeHidden();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
});

const sidebarFillerFolders: ProjectFolderFiles[] = Array.from({ length: 30 }, (_, index) => ({
  folders: [{ name: `folder-${index}`, id: `folder-${index}` }],
  files: [{ name: "Readme.md", id: `readme-${index}` }],
}));

test("keeps the tree open within a project and reloads it when the project changes", async ({ page }) => {
  const scans: string[] = [];
  await page.exposeFunction("waitForProject", (projectId: string, folder: string) => { if (!folder) scans.push(projectId); });
  const index = { document: { id: 1, name: "index.md", text: "# Project index", project: { id: "manual", currentFileId: "index" } }, error: null };
  const guide = { document: { id: 2, name: "Guide.MARKDOWN", text: "# User guide", project: { id: "manual", currentFileId: "guide" } }, error: null };
  const outside = { document: { id: 3, name: "outside.md", text: "# Outside Git", project: { id: "standalone", currentFileId: "outside-file" } }, error: null };
  const other = { document: { id: 4, name: "other.md", text: "# Another project", project: { id: "other", currentFileId: "other-file" } }, error: null };
  await serveViewer(page, [index, other, outside], [], {
    projects: {
      manual: { root: "/manual", name: "manual", batches: [[{
        folders: [{ name: "section", id: "section" }, { name: "docs", id: "docs" }],
        files: [{ name: "Guide.MARKDOWN", id: "guide" }],
      }]] },
      other: { root: "/other", name: "other", batches: [[{ folders: [], files: [{ name: "other.md", id: "other-file" }] }]] },
      standalone: { root: "/standalone", name: "standalone", batches: [[{ folders: [], files: [{ name: "outside.md", id: "outside-file" }] }]] },
    },
    projectFiles: { guide },
  });
  await page.goto("/");
  await selectContextMenuAction(page);
  await expect(page.getByRole("heading", { name: "Project index" })).toBeVisible();

  const sidebar = page.getByRole("complementary", { name: "Project files" });
  await expect(sidebar).toBeHidden();
  await selectContextMenuAction(page, "Show Project Sidebar");
  const closeSidebar = sidebar.getByRole("button", { name: "Hide Project Sidebar" });
  await expect(sidebar).toContainText("manual");

  const section = sidebar.getByText("section", { exact: true });
  const folder = sidebar.getByText("docs", { exact: true });
  await expect(folder).toBeHidden();
  await section.click();
  await expect(folder).toBeVisible();
  const file = sidebar.getByRole("button", { name: "Guide.MARKDOWN" });
  await expect(file).toBeHidden();
  await folder.click();
  await expect(file).toBeVisible();
  await folder.click();
  await expect(file).toBeHidden();
  await folder.click();
  await file.click();
  await expect(page.getByRole("heading", { name: "User guide" })).toBeVisible();
  await expect(file).toHaveAttribute("aria-current", "page");

  await selectContextMenuAction(page);
  await expect(page.getByRole("heading", { name: "Another project" })).toBeVisible();
  await expect(sidebar.getByRole("button", { name: "other.md" })).toHaveAttribute("aria-current", "page");
  await expect(folder).toHaveCount(0);

  await selectContextMenuAction(page);
  await expect(page.getByRole("heading", { name: "Outside Git" })).toBeVisible();
  await expect(sidebar.getByRole("button", { name: "outside.md" })).toHaveAttribute("aria-current", "page");
  await expect(sidebar.getByRole("button", { name: "other.md" })).toHaveCount(0);
  await closeSidebar.click();
  await expect(sidebar).toBeHidden();
  expect(scans).toEqual(["manual", "other", "standalone"]);
});

test("loads only expanded directories and releases the whole branch on collapse", async ({ page }) => {
  const calls: string[] = [];
  const stopped: number[] = [];
  await page.exposeFunction("folderAction", (id: string, open: boolean) => {
    calls.push((open ? "+" : "-") + id);
  });
  await page.exposeFunction("recordStoppedScan", (id: number) => { stopped.push(id); });
  const index = { document: { id: 1, name: "index.md", text: "# Index", project: { id: "repo", currentFileId: "index" } }, error: null };
  const guide = { document: { id: 2, name: "Guide.md", text: "# Package guide", project: { id: "repo", currentFileId: "guide" } }, error: null };
  await serveViewer(page, [index], [], {
    projects: { repo: { root: "/repo", name: "repo", batches: [
      [{ folders: [], files: [{ name: "index.md", id: "index" }] }],
      [{ folders: [{ name: "node_modules", id: "modules" }, { name: "package", id: "package" }], files: [{ name: "Guide.md", id: "guide" }] }],
      [{ folders: [{ name: "node_modules", id: "modules" }], files: [{ name: "Late.md", id: "late" }] }],
    ] } },
    projectFiles: { guide },
  });
  await page.goto("/");
  await selectContextMenuAction(page);
  await selectContextMenuAction(page, "Show Project Sidebar");

  const sidebar = page.getByRole("complementary", { name: "Project files" });
  const modules = sidebar.getByText("node_modules", { exact: true });
  await expect(sidebar.getByRole("button", { name: "index.md" })).toBeVisible();
  expect(calls).toEqual(["+"]);
  await expect(modules).toBeVisible();
  await modules.click();
  await expect(sidebar.getByText("Late.md")).toBeVisible();
  expect(calls).toEqual(["+", "+modules"]);
  await sidebar.getByText("package", { exact: true }).click();
  const file = sidebar.getByRole("button", { name: "Guide.md" });
  await file.click();
  await expect(page.getByRole("heading", { name: "Package guide" })).toBeVisible();
  await expect(file).toHaveAttribute("aria-current", "page");
  await modules.click();
  await expect.poll(() => calls.slice(3).sort()).toEqual(["-modules", "-package"]);
  await expect(file).toHaveCount(0);
  await modules.click();
  await expect(sidebar.getByText("Late.md")).toBeVisible();
  expect(calls.at(-1)).toBe("+modules");
  await sidebar.getByRole("button", { name: "Hide Project Sidebar" }).click();
  await expect.poll(() => stopped.length).toBe(1);
  await expect(sidebar).toBeHidden();
});

test("shows both Git marks on collapsed parent folders and clears them after a commit", async ({ page }) => {
  const folders = [{ id: "docs", name: "docs" }, { id: "guides", name: "guides" }];
  const files = [{ id: "draft", name: "draft.md" }, { id: "guide", name: "guide.md" }];
  let marks: Record<string, string> = { "": "both", docs: "both", guides: "both", draft: "new", guide: "modified" };
  await page.exposeFunction("readGit", () => ({ marks, folders: [] }));
  await serveViewer(page, [{
    document: { id: 1, name: "index.md", text: "# Project", project: { id: "repo", currentFileId: "index" } },
    error: null,
  }], [], { projects: { repo: { root: "/repo", name: "repo", batches: [[{ folders, files }]] } } });
  await page.goto("/");
  await selectContextMenuAction(page);
  await selectContextMenuAction(page, "Show Project Sidebar");
  const sidebar = page.getByRole("complementary", { name: "Project files" });
  const parent = sidebar.locator("summary").first();
  await expect(parent).toHaveText("docs");
  await expect(parent).toHaveCSS("color", "rgb(112, 66, 154)");
  await expect(sidebar.getByRole("heading")).toHaveAttribute("title", "/repo\nContains new and modified files in Git");
  await expect(sidebar.locator("details[open]")).toHaveCount(0);
  await parent.click();
  const child = sidebar.locator("summary", { hasText: "guides" });
  await expect(child).toHaveCSS("color", "rgb(112, 66, 154)");
  await child.click();
  await expect(sidebar.getByRole("button", { name: "draft.md", exact: true })).toHaveCSS("color", "rgb(25, 101, 55)");
  await expect(sidebar.getByRole("button", { name: "guide.md", exact: true })).toHaveCSS("color", "rgb(136, 80, 0)");
  marks = {};
  await page.evaluate("projectChanged()");
  await expect(sidebar.locator("[data-git]")).toHaveCount(0);
  await expect(sidebar.locator("details[open]")).toHaveCount(2);
});

test("refreshes collapsed folder colors without reading their contents on Linux", async ({ page }) => {
  const reads: string[] = [];
  let calls = 0;
  await page.exposeFunction("folderAction", (id: string) => { reads.push(id); });
  await page.exposeFunction("readGit", () => ({
    marks: ++calls === 1 ? {} : { docs: "modified" }, folders: [],
  }));
  await page.clock.install();
  await serveViewer(page, [{
    document: { id: 1, name: "index.md", text: "# Project", project: { id: "repo", currentFileId: "index" } },
    error: null,
  }], [], { pollGit: true, projects: { repo: { root: "/repo", name: "repo", batches: [[{
    folders: [{ id: "docs", name: "docs" }], files: [{ id: "nested", name: "nested.md" }],
  }]] } } });
  await page.goto("/");
  await selectContextMenuAction(page);
  await selectContextMenuAction(page, "Show Project Sidebar");
  const folder = page.getByText("docs", { exact: true });
  await expect(folder).toBeVisible();
  await page.clock.fastForward(4500);
  await expect(folder).toHaveAttribute("data-git", "modified");
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await page.clock.fastForward(30000);
  expect(calls).toBe(2);
  expect(reads).toEqual([""]);
});

test("refreshes Git marks only while the project sidebar is active", async ({ page }) => {
  const group = { folders: [], files: [{ id: "index", name: "index.md" }] };
  let calls = 0;
  await page.exposeFunction("readGit", () => {
    calls++;
    if (calls === 1) return { marks: { index: "modified" }, folders: [] };
    if (calls === 2) return { marks: { draft: "new" }, folders: [""] };
    return { marks: {}, folders: [""] };
  });
  await page.exposeFunction("folderFiles", () => {
    return calls === 2 ? [...group.files, { id: "draft", name: "draft.md" }] : group.files;
  });
  await page.clock.install();
  await serveViewer(page, [{
    document: { id: 1, name: "index.md", text: "# Project", project: { id: "repo", currentFileId: "index" } },
    error: null,
  }], [], { projects: { repo: { root: "/repo", name: "repo", batches: [[group]] } } });
  await page.goto("/");
  await selectContextMenuAction(page);
  await selectContextMenuAction(page, "Show Project Sidebar");
  const sidebar = page.getByRole("complementary", { name: "Project files" });
  const index = sidebar.getByRole("button", { name: "index.md", exact: true });
  await expect(index).toHaveText("index.md");
  await expect(index).toHaveAccessibleDescription("Modified in Git");
  await page.clock.fastForward(15000);
  expect(calls).toBe(1);
  await page.evaluate("projectChanged(); projectChanged()");
  await page.clock.fastForward(4900);
  await expect(sidebar.getByText("draft.md", { exact: true })).toHaveAccessibleDescription("New in Git");
  await expect(index).not.toHaveAttribute("data-git");
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await page.evaluate("projectChanged()");
  await page.clock.fastForward(15000);
  expect(calls).toBe(2);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(sidebar.getByText("draft.md")).toHaveCount(0);
  await sidebar.getByRole("button", { name: "Hide Project Sidebar" }).click();
  await page.clock.fastForward(15000);
  expect(calls).toBe(3);
});

test("reveals and highlights the open file when showing the Project Sidebar", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 420 });
  let releaseCurrentFile!: () => void;
  const pendingFile = new Promise<void>((resolve) => { releaseCurrentFile = resolve; });
  await page.exposeFunction("waitForProject", (_projectId: string, folder: string) => folder === "guides" ? pendingFile : undefined);
  const index = {
    document: { id: 1, name: "index.md", text: "# Project index", project: { id: "repo", currentFileId: "index", currentFolderIds: ["docs", "guides"] } },
    error: null,
  };
  await serveViewer(page, [index], [], {
    projects: { repo: { root: "/repo", name: "repo", batches: [
      sidebarFillerFolders,
      [{ folders: [{ name: "z-docs", id: "docs" }, { name: "guides", id: "guides" }],
        files: [{ name: "index.md", id: "index" }, { name: "other.md", id: "other" }] }],
    ] } },
  });
  await page.goto("/");
  await selectContextMenuAction(page);
  await selectContextMenuAction(page, "Show Project Sidebar");

  const sidebar = page.getByRole("complementary", { name: "Project files" });
  const file = sidebar.getByRole("button", { name: "index.md" });
  const closeSidebar = sidebar.getByRole("button", { name: "Hide Project Sidebar" });
  await expect(sidebar.getByRole("status")).toHaveText("Loading folder…");
  await expect(file).toBeHidden();
  await closeSidebar.focus();
  releaseCurrentFile();
  await expect(file).toBeInViewport({ ratio: 1 });
  await expect(file).toHaveAttribute("aria-current", "page");
  await expect(file).toHaveCSS("background-color", "rgb(225, 234, 220)");
  await expect(sidebar.getByRole("button", { name: "other.md" })).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(closeSidebar).toBeFocused();

  await closeSidebar.click();
  await selectContextMenuAction(page, "Show Project Sidebar");
  await expect(file).toBeInViewport({ ratio: 1 });
});

test("reveals linked directories in the lazy Project Sidebar", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 420 });
  const index = {
    document: {
      id: 1,
      name: "index.md",
      text: "# Project index\n\n[Empty folder](z-docs/empty/) and [Guides](z-docs/guides)",
      project: { id: "repo", currentFileId: "index", currentFolderIds: ["index-folder"] },
    },
    error: null,
  };
  const docs = { name: "z-docs", id: "docs" };
  const empty = { name: "empty", id: "empty" };
  const guides = { name: "guides", id: "guides" };
  const indexFolder = { name: "a-index", id: "index-folder" };
  await serveViewer(page, [index], [], {
    directoryLinks: { "z-docs/empty/": [docs, empty], "z-docs/guides": [docs, guides] },
    projects: { repo: { root: "/repo", name: "repo", batches: [
      sidebarFillerFolders,
      [
        { folders: [docs, empty], files: [] },
        { folders: [docs, guides], files: [{ name: "Guide.md", id: "guide" }] },
        { folders: [indexFolder], files: [{ name: "index.md", id: "index" }] },
      ],
    ] } },
  });
  await page.goto("/");
  await selectContextMenuAction(page);

  const sidebar = page.getByRole("complementary", { name: "Project files" });
  await expect(sidebar).toBeHidden();
  await page.getByRole("link", { name: "Empty folder" }).click();
  const emptyFolder = sidebar.getByText("empty", { exact: true });
  await expect(emptyFolder).toBeAttached();
  await expect(sidebar.getByText("folder-29", { exact: true })).toBeAttached();
  await expect(page.getByRole("heading", { name: "Project index" })).toBeVisible();
  const parent = sidebar.getByText("z-docs", { exact: true });
  await parent.click();
  await expect(emptyFolder).toBeHidden();
  const guideLink = page.getByRole("link", { name: "Guides" });
  await guideLink.press("Enter");
  const target = sidebar.getByText("guides", { exact: true });
  await expect(target).toBeVisible();
  const currentFile = sidebar.getByRole("button", { name: "index.md" });
  await expect(currentFile).toBeInViewport({ ratio: 0.98 });
  await expect(currentFile).toHaveAttribute("aria-current", "page");
  await expect(target).toBeVisible();
  await expect(target).not.toBeInViewport();
  await expect(guideLink).toBeFocused();

  await target.click();
  await expect(sidebar.getByRole("button", { name: "Guide.md" })).toBeVisible();
  await expect(currentFile).not.toBeInViewport();
  await guideLink.press("Enter");
  await expect(currentFile).toBeInViewport({ ratio: 0.98 });
  await expect(guideLink).toBeFocused();
  await expect(page.getByRole("heading", { name: "Project index" })).toBeVisible();
});

test("reads the packaged third-party licenses offline from Settings", async ({ page }) => {
  const externalRequests = await serveViewer(page, []);
  await page.goto("/");

  await selectContextMenuAction(page, "Settings");
  await page.getByRole("button", { name: "Third-Party Licenses" }).click();
  const dialog = page.getByRole("dialog", { name: "Third-Party Licenses" });
  const notices = dialog.getByRole("region", { name: "License notices and source code" });
  await expect(notices).toContainText("WebView2 Loader");
  expect(await notices.textContent()).toBe(
    readFileSync(new URL("../dist/THIRD-PARTY-NOTICES.txt", import.meta.url), "utf8"),
  );
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await page.keyboard.press("Escape");

  await page.getByRole("main").click({ position: { x: 20, y: 20 } });
  await page.keyboard.press("Shift+F10");
  await page.getByRole("button", { name: "Settings" }).press("Enter");
  await page.getByRole("button", { name: "Third-Party Licenses" }).press("Enter");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(dialog).toBeHidden();
  expect(externalRequests).toEqual([]);
});

async function copyMermaidPassage(page: Page) {
  await page.getByRole("main").evaluate((reader) => {
    const heading = reader.querySelector("h1")!.firstChild!;
    const paragraph = reader.querySelector("article > p")!.firstChild!;
    window.getSelection()!.setBaseAndExtent(heading, 0, paragraph, paragraph.textContent!.length);
  });
  await page.keyboard.press("Control+c");
}

test("copies selected headings, links, lists, and code as Markdown with Ctrl+C", async ({ context, page }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const text = "# Read this\n\n- A **bold** [link](https://example.com)\n\n```js\nlet value = 1;\n```\n\nOutside the selection";
  await serveViewer(page, [{ document: { id: 1, name: "Copy.md", text }, error: null }]);
  await page.goto("/");
  await selectContextMenuAction(page);

  await page.getByRole("heading", { name: "Read this" }).evaluate((heading) => {
    const selection = window.getSelection()!;
    const code = heading.parentElement!.querySelector("pre code")!;
    selection.setBaseAndExtent(heading.firstChild!, 0, code.firstChild!, code.textContent!.length - 1);
  });
  await page.keyboard.press("Control+c");

  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(
    "# Read this\n\n- A **bold** [link](https://example.com)\n\n```js\nlet value = 1;\n```",
  );
});

test("copies the same partial selection using Ctrl+Insert and the Copy menu item", async ({ context, page }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const text = "Before **[a selected detail](other.md)** after.";
  await serveViewer(page, [{ document: { id: 1, name: "Copy.md", text }, error: null }]);
  await page.goto("/");

  const readClipboard = () => page.evaluate(() => navigator.clipboard.readText());
  const clearClipboard = () => page.evaluate(() => navigator.clipboard.writeText("previous clipboard content"));
  const copy = page.getByRole("button", { name: "Copy", exact: true });

  await page.getByRole("heading", { name: "Open a Markdown file" }).evaluate((heading) => {
    window.getSelection()!.selectAllChildren(heading);
  });
  await clearClipboard();
  await page.keyboard.press("Control+c");
  expect(await readClipboard()).toBe("previous clipboard content");
  await selectContextMenuAction(page);

  await clearClipboard();
  await page.keyboard.press("Control+c");
  expect(await readClipboard()).toBe("previous clipboard content");
  await page.getByRole("main").click({ button: "right" });
  await expect(page.getByRole("button", { name: "Open File" })).toBeVisible();
  await expect(copy).toHaveCount(0);
  await page.keyboard.press("Escape");

  const link = page.getByRole("link", { name: "a selected detail" });
  await link.evaluate((element) => {
    const text = element.firstChild!;
    window.getSelection()!.setBaseAndExtent(text, 10, text, 2);
  });
  const expected = "**[selected](other.md)**";
  await page.keyboard.press("Control+Insert");
  await expect.poll(readClipboard).toBe(expected);

  await clearClipboard();
  await link.click({ button: "right" });
  await expect(copy).toBeVisible();
  await copy.click();
  await expect.poll(readClipboard).toBe(expected);
});

test("keeps the number and checked state when copying individual list items", async ({ context, page }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const text = "4. First item\n5. Second item\n\n- [x] Completed task";
  await serveViewer(page, [{ document: { id: 1, name: "Lists.md", text }, error: null }]);
  await page.goto("/");
  await selectContextMenuAction(page);

  for (const [label, expected] of [["Second item", "5. Second item"], ["Completed task", "- [x] Completed task"]]) {
    await page.getByText(label, { exact: true }).evaluate((item) => {
      const text = item.lastChild!;
      window.getSelection()!.setBaseAndExtent(text, 0, text, text.textContent!.length);
    });
    await page.keyboard.press("Control+c");
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(expected);
  }
});

test("copies a selected passage with a Mermaid diagram as Markdown", async ({ context, page }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const text = "# Start\n\n```mermaid\nflowchart LR\nA[Start] --> B[End]\n```\n\nEnd of passage";
  await serveViewer(page, [{ document: { id: 1, name: "Diagram.md", text }, error: null }]);
  await page.goto("/");
  await selectContextMenuAction(page);
  await expect(page.getByRole("region", { name: "Mermaid diagram" })).toBeVisible();

  await copyMermaidPassage(page);
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(text);
});

test("opens a Markdown document from the context menu and shows its title", async ({ page }) => {
  await serveViewer(page, [{
    document: { id: 1, name: "Hello 世界.md", text: "# Hello world\n\n- [x] Read" },
    error: null,
  }]);
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(page.getByRole("banner")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Open File" })).toHaveCount(0);
  await selectContextMenuAction(page);
  await expect(page.getByRole("heading", { name: "Hello world" })).toBeVisible();
  await expect(page).toHaveTitle("Hello 世界.md");
  await expect(page.getByRole("banner")).toHaveCount(0);
  await expect(page.getByRole("checkbox")).toBeChecked();
});

test("shows a skill header as readable metadata above the Markdown body", async ({ page }) => {
  const description = "Verify and improve human understanding of implemented software through an interactive, " +
    "evidence-based interview. Use after AI-assisted implementation or code review, before handoff, or " +
    "retrospectively for an existing story, task, PR, commit, branch, feature or module. Reuse existing " +
    "implementation or review context to avoid redundant analysis; investigate the repository only where " +
    "needed. Treat weak answers as possible signals of unclear code, excessive architectural complexity, " +
    "inadequate documentation, ambiguous questions or knowledge gaps. Collaboratively propose targeted " +
    "refactoring or concise visual documentation, and recheck understanding. Not a substitute for code " +
    "review or a personnel assessment.";
  const text = [
    "---", "name: comprehension-check", `description: ${description}`, "metadata:", '  version: "1.0.0"',
    "  revision: 0011", "disable-model-invocation: true", "---", "", "# Comprehension Check", "",
    "Read the implementation.",
  ].join("\r\n");
  await serveViewer(page, [{ document: { id: 1, name: "SKILL.md", text }, error: null }]);
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto("/");
  await selectContextMenuAction(page);

  const metadata = page.getByRole("region", { name: "Document metadata" });
  await expect(metadata).toHaveCount(1);
  await expect(metadata.getByText("comprehension-check", { exact: true })).toBeVisible();
  const descriptionValue = metadata.getByText(description, { exact: true });
  await expect(descriptionValue).toBeVisible();
  expect(await descriptionValue.evaluate((element) => element.getClientRects().length)).toBeGreaterThan(1);
  expect(await metadata.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
  await expect(metadata.getByText("metadata", { exact: true })).toBeVisible();
  await expect(metadata.getByText("version", { exact: true })).toBeVisible();
  await expect(metadata.getByText("1.0.0", { exact: true })).toBeVisible();
  await expect(metadata.getByText("0011", { exact: true })).toBeVisible();
  await expect(metadata.getByText("disable-model-invocation", { exact: true })).toBeVisible();
  await expect(metadata.getByText("true", { exact: true })).toBeVisible();

  const body = page.getByRole("heading", { name: "Comprehension Check" });
  await expect(body).toBeVisible();
  const metadataBounds = await metadata.boundingBox();
  const bodyBounds = await body.boundingBox();
  expect(metadataBounds!.y + metadataBounds!.height).toBeLessThanOrEqual(bodyBounds!.y);
  await expect(page.getByText("Read the implementation.")).toBeVisible();
  await expect(page.getByRole("separator")).toHaveCount(0);
});

test("shows the values referenced by YAML aliases in the metadata block", async ({ page }) => {
  const text = [
    "---", "summary: &summary A shared description", "description: *summary", "defaults: &details",
    "  version: 1.0.0", "  self: *details", "metadata: *details", "---", "", "# Skill",
  ].join("\n");
  await serveViewer(page, [{ document: { id: 1, name: "SKILL.md", text }, error: null }]);
  await page.goto("/");
  await selectContextMenuAction(page);

  const metadata = page.getByRole("region", { name: "Document metadata" });
  await expect(metadata.getByText("A shared description", { exact: true })).toHaveCount(2);
  await expect(metadata.getByText("version", { exact: true })).toHaveCount(2);
  await expect(metadata.getByText("1.0.0", { exact: true })).toHaveCount(2);
  await expect(metadata.getByText("Circular reference", { exact: true })).toHaveCount(2);
  await expect(page.getByRole("heading", { name: "Skill" })).toBeVisible();
});

test("falls back to Markdown for invalid or unclosed frontmatter and keeps separators in the body", async ({ page }) => {
  const documents = [
    { name: "Invalid.md", text: "---\ndescription: [unfinished\n---\n\n# Invalid header" },
    { name: "Unknown alias.md", text: "---\ndescription: *missing\n---\n\n# Unknown alias" },
    { name: "Unclosed.md", text: "---\ndescription: unfinished\n\n# Unclosed header" },
    { name: "Separators.md", text: "# Ordinary Markdown\n\n---\n\nname: still Markdown\n\n---\n" },
  ];
  await serveViewer(page, documents.map((document, id) => ({ document: { ...document, id: id + 1 }, error: null })));
  await page.goto("/");

  const metadata = page.getByRole("region", { name: "Document metadata" });
  const separators = page.getByRole("separator");
  await selectContextMenuAction(page);
  await expect(page.getByRole("heading", { name: "Invalid header" })).toBeVisible();
  await expect(page.getByText("description: [unfinished", { exact: true })).toBeVisible();
  await expect(metadata).toHaveCount(0);

  await selectContextMenuAction(page);
  await expect(page.getByRole("heading", { name: "Unknown alias" })).toBeVisible();
  await expect(page.getByText("description: *missing", { exact: true })).toBeVisible();
  await expect(metadata).toHaveCount(0);

  await selectContextMenuAction(page);
  await expect(page.getByRole("heading", { name: "Unclosed header" })).toBeVisible();
  await expect(separators).toHaveCount(1);
  await expect(metadata).toHaveCount(0);

  await selectContextMenuAction(page);
  await expect(page.getByRole("heading", { name: "Ordinary Markdown" })).toBeVisible();
  await expect(separators).toHaveCount(2);
  await expect(metadata).toHaveCount(0);
});

test("previews Markdown and web link destinations at the bottom of the viewer on hover", async ({ page }) => {
  const url = "https://example.com/guide?topic=markdown#links";
  const document = {
    id: 1,
    name: "Source.md",
    text: `# Source\n\n[Notes](notes.md) · [Guide](docs/Start%20here.markdown) · [**Web guide**](${url})`,
  };
  const externalRequests = await serveViewer(page, [{ document, error: null }]);
  await page.goto("/");
  await selectContextMenuAction(page);

  const preview = page.getByRole("status", { name: "Link destination" });
  await page.getByRole("link", { name: "Notes" }).hover();
  await expect(preview).toHaveText("notes.md");
  await page.getByRole("link", { name: "Guide" }).hover();
  await expect(preview).toHaveText("docs/Start here.markdown");
  await page.getByText("Web guide", { exact: true }).hover();
  await expect(preview).toHaveText(url);
  await page.evaluate((updated) => {
    window.dispatchEvent(new CustomEvent("test-refresh", { detail: { document: updated, error: null } }));
  }, { ...document, text: `${document.text}\n\nNew paragraph` });
  await expect(page.getByText("New paragraph", { exact: true })).toBeVisible();
  await expect(preview).toHaveText(url);
  const previewBottom = await preview.evaluate((element) => element.getBoundingClientRect().bottom);
  expect(previewBottom).toBe(page.viewportSize()?.height);
  await page.getByRole("heading", { name: "Source" }).hover();
  await expect(preview).toBeHidden();
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(externalRequests).toEqual([]);
});

test("keeps a long web destination preview within a small viewer window", async ({ page }) => {
  await page.setViewportSize({ width: 380, height: 420 });
  const url = `https://example.test/guide?query=${"x".repeat(2000)}#links`;
  const document = { id: 1, name: "Source.md", text: `[Guide](${url})` };
  await serveViewer(page, [{ document, error: null }]);
  await page.goto("/");
  await selectContextMenuAction(page);
  await page.getByText("Guide", { exact: true }).hover();

  const preview = page.getByRole("status", { name: "Link destination" });
  await expect(preview).toHaveText(url);
  expect((await preview.boundingBox())!.y).toBeGreaterThan(0);
  await preview.press("End");
  await expect.poll(() => preview.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
});

test("opens only valid HTTP and HTTPS destinations through the browser context action", async ({ page }) => {
  const https = "https://example.com/guide?topic=markdown#links";
  const http = "http://example.test:8080/guide";
  const document = {
    id: 1,
    name: "Source.md",
    text: [
      "# Source",
      `[**Secure guide**](${https})`,
      `[Plain guide](${http})`,
      "[Malformed](https:///example.com) · [Invalid host](http://[bad) · [Email](mailto:reader@example.com)",
      "[Protocol-relative](//example.com/guide) · [Local](notes.md) · [Script](javascript:void%200)",
    ].join("\n\n"),
  };
  const openedUrls: string[] = [];
  await page.exposeFunction("recordExternalUrl", (url: string) => { openedUrls.push(url); });
  const externalRequests = await serveViewer(page, [{ document, error: null }]);
  await page.goto("/");
  await selectContextMenuAction(page);

  const action = page.getByRole("button", { name: "Open in External Browser" });
  await page.getByText("Secure guide", { exact: true }).click({ button: "right" });
  await expect(action).toBeVisible();
  await page.evaluate((updated) => {
    window.dispatchEvent(new CustomEvent("test-refresh", { detail: { document: updated, error: null } }));
  }, { ...document, text: document.text.replace("# Source", "# Updated source") });
  await expect(page.getByRole("heading", { name: "Updated source" })).toBeVisible();
  expect(openedUrls).toEqual([]);
  await action.click();
  await expect.poll(() => openedUrls).toEqual([https]);

  await page.getByText("Plain guide", { exact: true }).click({ button: "right" });
  await action.click();
  await expect.poll(() => openedUrls).toEqual([https, http]);

  for (const label of ["Malformed", "Invalid host", "Email", "Protocol-relative", "Local", "Script"]) {
    await page.getByText(label, { exact: true }).click({ button: "right" });
    await expect(page.getByRole("button", { name: "Open File" })).toBeVisible();
    await expect(action).toBeHidden();
    await page.keyboard.press("Escape");
  }
  await expect(page.getByRole("heading", { name: "Updated source" })).toBeVisible();
  await expect(page).toHaveURL("https://viewer.test/");
  expect(externalRequests).toEqual([]);
});

test("opens relative Markdown links in the reader by click or keyboard", async ({ page }) => {
  const source = { id: 1, name: "Overview.md", text: "# Overview\n\n[Continue](Notes/Caf%C3%A9%20notes.markdown)" };
  const target = { id: 2, name: "Café notes.markdown", text: "# Destination\n\n[Missing](Missing.md)" };
  await serveViewer(page, [{ document: source, error: null }, { document: source, error: null }], [], {
    links: {
      "Notes/Café notes.markdown": { document: target, error: null },
      "Missing.md": { document: target, error: "Missing.md – The file was not found." },
    },
  });
  await page.goto("/");
  await selectContextMenuAction(page);
  await page.getByRole("link", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: "Destination" })).toBeVisible();
  await expect(page).toHaveTitle(target.name);
  await expect(page).toHaveURL("/");

  await page.getByRole("link", { name: "Missing" }).press("Enter");
  await expect(page.getByRole("alert")).toHaveText("Missing.md – The file was not found.");
  await expect(page.getByRole("heading", { name: "Destination" })).toBeVisible();

  await page.keyboard.press("Control+o");
  await page.getByRole("link", { name: "Continue" }).press("Enter");
  await expect(page.getByRole("heading", { name: "Destination" })).toBeVisible();
});

test("middle-click opens a Markdown link in a new window without leaving the reader", async ({ page }) => {
  const source = { id: 1, name: "Overview.md", text: "# Overview\n\n[Continue](Destination.md)" };
  const newWindows: string[] = [];
  await page.exposeFunction("recordNewWindow", (path: string) => newWindows.push(path));
  await serveViewer(page, [{ document: source, error: null }], [], { links: { "Destination.md": "newWindow" } });
  await page.goto("/");
  await selectContextMenuAction(page);
  await page.getByRole("link", { name: "Continue" }).click({ button: "middle" });

  await expect.poll(() => newWindows).toEqual(["Destination.md"]);
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
  await expect(page).toHaveURL("/");
});

test("goes back with the keyboard and mouse and restores the reading position", async ({ page }) => {
  const paragraphs = "\n\nParagraph".repeat(40);
  const source = { id: 1, name: "Overview.md", text: `# Overview${paragraphs}\n\n[Continue](Intermediate.md)${paragraphs}` };
  const intermediate = { id: 2, name: "Intermediate.md", text: "# Intermediate\n\n[Go to the end](End.md)" };
  const target = { id: 3, name: "End.md", text: "# End" };
  const originalPosition = 1400;
  await serveViewer(page, [{ document: source, error: null }], [], {
    links: {
      "Intermediate.md": { document: intermediate, error: null },
      "End.md": { document: target, error: null },
    },
    back: [{ document: { ...intermediate, id: 4 }, error: null }, { document: { ...source, id: 5 }, error: null }],
  });
  await page.goto("/");
  await selectContextMenuAction(page);
  const reader = page.getByRole("main");
  const position = () => reader.evaluate((element) => element.scrollTop);
  const link = page.getByRole("link", { name: "Continue" });
  await link.scrollIntoViewIfNeeded();
  await reader.evaluate((element, top) => { element.scrollTop = top; }, originalPosition);
  expect(await position()).toBe(originalPosition);
  await link.click();
  await page.getByRole("link", { name: "Go to the end" }).click();
  await expect(page.getByRole("heading", { name: "End" })).toBeVisible();

  await page.keyboard.press("Alt+ArrowLeft");
  await expect(page.getByRole("heading", { name: "Intermediate" })).toBeVisible();

  const input = await page.context().newCDPSession(page);
  await input.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 100, y: 100, button: "back", buttons: 8, clickCount: 1 });
  await input.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: 100, y: 100, button: "back", buttons: 0, clickCount: 1 });
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
  await expect.poll(position).toBe(originalPosition);
  await expect(page).toHaveURL("/");
});

test("goes back to the same section when a preceding Mermaid diagram changes height", async ({ page }) => {
  const steps = Array.from({ length: 14 }, (_, index) => `N${index}`).join(" --> ");
  const source = {
    id: 1,
    name: "Overview.md",
    text: `# Overview\n\n\`\`\`mermaid\nflowchart TD\n${steps}\n\`\`\`\n\n## Continue reading here\n\n[Continue](Destination.md)${"\n\nParagraph".repeat(30)}`,
  };
  const target = { id: 2, name: "Destination.md", text: "# Destination" };
  await serveViewer(page, [{ document: source, error: null }], [], {
    links: { "Destination.md": { document: target, error: null } },
    back: [{ document: { ...source, id: 3 }, error: null }],
  });
  await page.goto("/");
  await selectContextMenuAction(page);
  const slider = page.getByRole("slider");
  const section = page.getByRole("heading", { name: "Continue reading here" });
  await slider.press("End");
  await expect(slider).toHaveValue("200");
  await section.evaluate((element) => element.scrollIntoView());
  const sectionTop = () => section.evaluate((element) =>
    element.getBoundingClientRect().top - element.closest("main")!.getBoundingClientRect().top,
  );
  const originalTop = await sectionTop();
  await page.getByRole("link", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: "Destination", exact: true })).toBeVisible();

  await page.keyboard.press("Alt+ArrowLeft");
  await expect(page.getByRole("button", { name: "Fit to Width" })).toHaveAttribute("aria-pressed", "true");
  await expect.poll(sectionTop).toBeCloseTo(originalTop, 0);
});

test("registers and removes Markdown file associations from Settings", async ({ page }) => {
  await serveViewer(page, [], ["register", "remove"]);
  await page.goto("/");

  await selectContextMenuAction(page, "Settings");
  await page.getByRole("button", { name: "Register File Associations" }).click();
  await expect(page.getByRole("status")).toHaveText("QuickOpenMD is registered for .md and .markdown.");

  await page.getByRole("button", { name: "Remove File Associations" }).click();
  await expect(page.getByRole("status")).toHaveText("File associations for .md and .markdown were removed.");
});

test("can open files when file associations are unavailable", async ({ page }) => {
  const document = { id: 1, name: "Sample.md", text: "# Sample content" };
  await serveViewer(page, [{ document, error: null }], [], {}, false);
  await page.goto("/");

  await page.getByRole("main").click({ button: "right" });
  await page.getByRole("button", { name: "Settings" }).click();
  await expect(page.getByRole("button", { name: /File Associations/ })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.getByRole("main").click({ button: "right" });
  await page.getByRole("button", { name: "Open File" }).click();
  await expect(page.getByRole("heading", { name: "Sample content" })).toBeVisible();
});

test("keeps the document after cancellation and a read error, and opens an empty file", async ({ page }) => {
  const document = { id: 1, name: "First document.md", text: "# Original content" };
  await serveViewer(page, [
    { document, error: null },
    null,
    { document, error: "Missing.md – The file was not found." },
    { document: { id: 4, name: "Empty.markdown", text: "" }, error: null },
  ]);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Open a Markdown file" })).toBeVisible();
  await page.keyboard.press("Control+o");
  await expect(page.getByRole("heading", { name: "Original content" })).toBeVisible();

  await selectContextMenuAction(page);
  await expect(page).toHaveTitle(document.name);
  await expect(page.getByRole("alert")).toHaveCount(0);

  await selectContextMenuAction(page);
  await expect(page.getByRole("alert")).toHaveText("Missing.md – The file was not found.");
  await expect(page.getByRole("heading", { name: "Original content" })).toBeVisible();
  await expect(page).toHaveTitle(document.name);

  await selectContextMenuAction(page);
  await expect(page).toHaveTitle("Empty.markdown");
  await expect(page.getByRole("article")).toBeEmpty();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("offers English choices when a Markdown file is dropped into an occupied window", async ({ page }) => {
  const original = { document: { id: 1, name: "Original.md", text: "# Original document" }, error: null };
  const dropped = { document: { id: 2, name: "Dropped.md", text: "# Dropped document" }, error: null };
  await serveViewer(page, [original], [], { drops: [
    { choice: "cancel", view: original },
    { choice: "newWindow", view: original },
    { choice: "replace", view: dropped },
  ] });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Open a Markdown file" })).toBeVisible();
  await page.keyboard.press("Control+o");
  await expect(page.getByRole("heading", { name: "Original document" })).toBeVisible();

  const dialog = page.getByRole("dialog", { name: "Where should the file open?" });
  for (const [choice, heading] of [
    ["Cancel", "Original document"],
    ["Open in New Window", "Original document"],
    ["Replace", "Dropped document"],
  ]) {
    await page.evaluate((view) => {
      window.dispatchEvent(new CustomEvent("test-refresh", { detail: view }));
    }, { ...original, droppedFile: dropped.document.name });
    await expect(dialog).toHaveAccessibleDescription("Dropped.md");
    await dialog.getByRole("button", { name: choice, exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("heading", { name: heading })).toBeVisible();
  }
});

test("expands the README diagram table and collapses it with the keyboard", async ({ page }) => {
  const text = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  await serveViewer(page, [{ document: { id: 1, name: "README.md", text }, error: null }]);
  await page.goto("/");
  await selectContextMenuAction(page);

  const section = page.locator("details").filter({ hasText: "xychart-beta" });
  const summary = section.locator("summary");
  await expect(summary).toBeVisible();
  await expect(section.locator("table")).toBeHidden();
  await summary.click();
  await expect(section.getByRole("cell", { name: /xychart-beta/ })).toBeVisible();
  await summary.press("Enter");
  await expect(section.locator("table")).toBeHidden();
});

test("supports nested details and open without enabling other HTML", async ({ page }) => {
  const text = [
    "<details open>", "<summary>Outer</summary>", "", "**Visible**", "",
    "<details><summary>Inner</summary>", "", "Hidden", "", "</details>", "</details>", "",
    "<button>Unsafe</button>", "", "<details ontoggle='alert(1)'><summary>Unsafe</summary></details>", "",
    "```html", "<details><summary>Example</summary></details>", "```", "",
    "<details><summary>Unfinished</summary>", "", "Still readable",
  ].join("\n");
  const requests = await serveViewer(page, [{ document: { id: 1, name: "Details.md", text }, error: null }]);
  await page.goto("/");
  await selectContextMenuAction(page);
  await expect(page.locator("article details")).toHaveCount(2);
  await expect(page.locator("details[open] strong")).toHaveText("Visible");
  await expect(page.getByText("Hidden")).toBeHidden();
  await page.locator("details details summary").click();
  await expect(page.getByText("Hidden")).toBeVisible();
  await expect(page.locator("article button, article [ontoggle]")).toHaveCount(0);
  await expect(page.locator("pre code")).toContainText("<summary>Example</summary>");
  await expect(page.getByText("Still readable")).toBeVisible();
  expect(requests).toEqual([]);
});

test("renders local Mermaid diagrams and keeps wide diagrams and broken source reachable", async ({ page }) => {
  const name = "Markdown sample 世界.md";
  const document = { id: 1, name, text: readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8") };
  const corrected = { ...document, id: 2, text: document.text.replace("  A --> [", "  A --> B[Repaired block]") };
  const externalRequests = await serveViewer(page, [{ document, error: null }, { document: corrected, error: null }]);
  await page.setViewportSize({ width: 440, height: 720 });
  await page.goto("/");
  await selectContextMenuAction(page);

  await expect(page.getByRole("region", { name: "Table", exact: true }).getByRole("table")).toBeVisible();
  await expect(page.getByText('const greeting = "Hello, 世界";')).toBeVisible();
  await expect(page.getByRole("button", { name: "Raw HTML should not appear" })).toHaveCount(0);
  await expect(page.getByText("Text after the diagrams stays visible.")).toBeVisible();

  const diagrams = page.getByRole("region", { name: "Mermaid diagram" });
  await expect(diagrams.getByRole("img")).toHaveCount(2);
  await expect(diagrams.locator("svg, a")).toHaveCount(0);
  const flowchart = diagrams.filter({ has: page.getByRole("img", { name: /Check the selected local Markdown file/ }) });
  await expect(flowchart.getByRole("img")).toHaveAccessibleName(/Document handoff from Windows File Explorer/);
  await expect(flowchart.getByRole("img")).toHaveAccessibleName(/pass the full file path to the running QuickOpenMD app on Windows/);
  await page.getByRole("button", { name: "Labels", exact: true }).first().click();
  await expect(flowchart.getByText(/Check the selected local Markdown file/)).toBeVisible();
  await page.getByRole("button", { name: "Labels", exact: true }).first().click();
  await expect(diagrams.nth(1).getByRole("img")).toHaveAccessibleName(/Windows\s*File\s*Explorer\s*and\s*file\s*associations/);
  for (const image of await diagrams.getByRole("img").all()) {
    const clippedLabels = await inspectImage(image, (svg) => svg.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      return [...element.querySelectorAll("text, foreignObject")].flatMap((label) => {
        const rect = label.getBoundingClientRect();
        const clipped = rect.left < bounds.left - 1 || rect.top < bounds.top - 1 ||
          rect.right > bounds.right + 1 || rect.bottom > bounds.bottom + 1;
        return clipped ? [label.textContent] : [];
      });
    }));
    expect(clippedLabels).toEqual([]);
  }

  await page.getByRole("slider").first().press("ArrowRight");
  await flowchart.focus();
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => flowchart.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
  const rightEdge = await flowchart.evaluate((element) => {
    element.scrollLeft = element.scrollWidth;
    const viewport = element.getBoundingClientRect();
    const image = element.querySelector("img")!.getBoundingClientRect();
    return { scrolled: element.scrollLeft, reachable: image.right <= viewport.right + 1 };
  });
  expect(rightEdge.scrolled).toBeGreaterThan(0);
  expect(rightEdge.reachable).toBe(true);
  await expect(page.getByText("Could not render the Mermaid diagram.")).toBeVisible();
  await expect(page.getByText("flowchart LR A --> [")).toBeVisible();

  await selectContextMenuAction(page);
  await expect(diagrams.getByRole("img")).toHaveCount(3);
  await expect(page.getByRole("img", { name: /Repaired block/ })).toBeVisible();
  await expect(page.getByText("Could not render the Mermaid diagram.")).toHaveCount(0);
  expect(externalRequests).toEqual([]);
});

test("keeps completed diagrams and failed-source fallbacks through a surrounding text edit", async ({ page }) => {
  const text = "```mermaid\nflowchart LR\nA[Over budget]\n```\n\n```mermaid\nflowchart LR\nB[Still readable]\n```";
  const document = { id: 1, name: "Render budgets.md", text };
  const requests: string[] = [];
  await serveViewer(page, [{ document, error: null }], [], {}, true, async ({ source }) => {
    requests.push(source);
    if (source.includes("Over budget")) return { error: "timeout" };
    return { image: {
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 40"><text x="3" y="20">Still readable</text></svg>',
      width: 120, height: 40, diagramType: "flowchart-v2", description: "Still readable", labels: "Still readable",
    } };
  });
  await page.goto("/");
  await selectContextMenuAction(page);
  const image = page.getByRole("img", { name: "Still readable" });
  const fallback = page.getByText("The Mermaid diagram took too long to render.");
  await expect(image).toBeVisible();
  await expect(fallback).toBeVisible();
  await expect(page.getByText("flowchart LR A[Over budget]")).toBeVisible();
  const completed = await image.getAttribute("src");

  await page.evaluate((document) => window.dispatchEvent(new CustomEvent("test-refresh", {
    detail: { document: { ...document, text: `# Surrounding text changed\n\n\`\`\`text\nInserted fenced code\n\`\`\`\n\n${document.text}` }, error: null },
  })), document);
  await expect(page.getByRole("heading", { name: "Surrounding text changed" })).toBeVisible();
  await expect(image).toHaveAttribute("src", completed!);
  await expect(fallback).toBeVisible();
  expect(requests).toHaveLength(2);
});

test("shows a loading indicator for the initial Mermaid render and for layout changes", async ({ page }) => {
  let finishInitial!: () => void;
  const initial = new Promise<void>((resolve) => { finishInitial = resolve; });
  let finishUpdate!: () => void;
  const update = new Promise<void>((resolve) => { finishUpdate = resolve; });
  const text = "```mermaid\nflowchart LR\nA[Example]\n```\n\nText after the diagram.";
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await serveViewer(page, [{ document: { id: 1, name: "Example.md", text }, error: null }], [], {}, true,
    async ({ layout }) => {
      await (layout ? update : initial);
      const label = layout ? "Updated diagram" : "Original diagram";
      return { image: {
        svg: '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><rect width="120" height="40" /></svg>',
        width: 120, height: 40, diagramType: "flowchart-v2", description: label, labels: label,
      } };
    });
  await page.goto("/");
  await selectContextMenuAction(page);
  const status = page.getByRole("status");
  await expect(status).toHaveText("Rendering Mermaid diagram…");
  await expect(page.getByText("Text after the diagram.")).toBeVisible();
  const animation = () => status.evaluate((element) => getComputedStyle(element, "::before").animationName);
  expect(await animation()).not.toBe("none");

  finishInitial();
  const original = page.getByRole("img", { name: "Original diagram" });
  await expect(original).toBeVisible();
  await expect(status).toHaveCount(0);

  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.getByRole("combobox", { name: "Layout for this Mermaid diagram" }).selectOption("elk");
  await expect(status).toHaveText("Updating diagram…");
  await expect(original).toBeVisible();
  expect(await animation()).toBe("none");
  finishUpdate();
  await expect(page.getByRole("img", { name: "Updated diagram" })).toBeVisible();
  await expect(status).toHaveCount(0);
});

test("prioritizes the diagram in view and drops an obsolete queued render", async ({ page }) => {
  const block = (name: string) => `\n\n\`\`\`mermaid\nflowchart LR\nA[${name}]\n\`\`\`\n\n`;
  const spacer = "\n\nA paragraph between sections.".repeat(35);
  const text = "# Reader" + block("First diagram") + spacer + block("Obsolete diagram") + spacer +
    "\n\n## Visible section" + block("Visible diagram");
  const document = { id: 1, name: "Render order.md", text };
  const requests: string[] = [];
  let releaseFirst!: () => void;
  const firstRender = new Promise<void>((release) => { releaseFirst = release; });
  await serveViewer(page, [{ document, error: null }], [], {}, true, async ({ source }) => {
    const label = source.match(/\[(.+)\]/)![1];
    requests.push(label);
    if (label === "First diagram" && requests.length === 1) {
      await firstRender;
      return { deferred: true };
    }
    return { image: {
      svg: '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><rect width="120" height="40" /></svg>',
      width: 120, height: 40, diagramType: "flowchart-v2", description: label, labels: label,
    } };
  });
  await page.goto("/");
  await selectContextMenuAction(page);
  await expect.poll(() => requests).toEqual(["First diagram"]);
  await page.evaluate((document) => window.dispatchEvent(new CustomEvent("test-refresh", {
    detail: { document: { ...document, text: document.text.replace("Obsolete diagram", "Replacement diagram") }, error: null },
  })), document);
  await page.getByRole("heading", { name: "Visible section" }).scrollIntoViewIfNeeded();
  releaseFirst();
  await expect(page.getByRole("img", { name: "Visible diagram" })).toBeVisible();
  await expect(page.getByRole("img", { name: "Replacement diagram" })).toBeAttached();
  await expect(page.getByRole("img", { name: "First diagram" })).toBeAttached();
  expect(requests.slice(0, 2)).toEqual(["First diagram", "Visible diagram"]);
  expect(requests).not.toContain("Obsolete diagram");
});

const scaledDisplayTest = test.extend({
  launchOptions: async ({ launchOptions }, use) => {
    await use({
      ...launchOptions,
      args: [...(launchOptions.args ?? []), "--force-device-scale-factor=1.75"],
    });
  },
  viewport: null,
});
scaledDisplayTest("keeps Mermaid node and edge labels inside their bounds at 175% display scale", async ({ page }) => {
  const triageSourceLines = [
    "Quellen für die Triage",
    "Komponentennotizen mit Abfragefiltern und offenen Ausnahmen",
    "Git-Repository mit Quellcode, Konfiguration und Versionsquellen",
    "Container-Registries, npm und NuGet für Versionen und Image-Digests",
  ];
  const text = [
    "```mermaid", "flowchart TD",
    'A(["Mensch nennt Komponente und/oder Umgebung<br/>Stage bei Bedarf eingrenzen"])',
    'B["Agent startet mit policy-violation<br/>Bei genannten CVE-IDs mit --cve filtern<br/>Nach Violation State sichten · FAIL zuerst"]',
    `TriageSources[/"${triageSourceLines.join("<br/>")}"/]`,
    "A -->|Nächste regelmäßige Sichtung oder Wiedervorlage| B",
    "TriageSources -.-> B",
    "```",
  ].join("\n");
  await serveViewer(page, [{ document: { id: 1, name: "Multiline.md", text }, error: null }]);
  await page.goto("/");
  await selectContextMenuAction(page);

  expect(await page.evaluate(() => window.devicePixelRatio)).toBeCloseTo(1.75);
  await inspectImage(page.getByRole("region", { name: "Mermaid diagram" }).getByRole("img"), async (svg) => {
    const labels = svg.locator("foreignObject:has(.nodeLabel, .edgeLabel)");
    await expect(labels).toHaveCount(4);
    const clipped = await labels.evaluateAll((elements) => elements.filter((label) => {
      const bounds = label.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(label.querySelector(".nodeLabel, .edgeLabel")!);
      return Array.from(range.getClientRects()).some((line) =>
        line.left < bounds.left - 1 || line.right > bounds.right + 1 ||
        line.top < bounds.top - 1 || line.bottom > bounds.bottom + 1);
    }).map((label) => label.textContent));
    expect(clipped).toEqual([]);
  });
});

test("switches a single Mermaid diagram's layout and returns to the document layout", async ({ page }) => {
  const graph = "flowchart TD\nA --> B\nA --> C\nA --> D\nB --> E\nC --> E\nD --> F\nF --> A";
  const source = `---\nconfig:\n  layout: layered\n---\n%%{init: {"layout":"elk"}}%%\n${graph}`;
  const text = `\`\`\`mermaid\n${source}\n\`\`\`\n\n\`\`\`mermaid\n${graph}\n\`\`\`\n\n\`\`\`mermaid\nsequenceDiagram\nA->>B: Hello\n\`\`\``;
  await serveViewer(page, [{ document: { id: 1, name: "Layouts.md", text }, error: null }]);
  await page.goto("/");
  await selectContextMenuAction(page);

  const [first, second] = [0, 1].map((index) => page.getByRole("region", { name: "Mermaid diagram" }).nth(index));
  const layouts = page.getByRole("combobox", { name: "Layout for this Mermaid diagram" });
  const zoom = page.getByRole("slider", { name: "Zoom for this Mermaid diagram" }).first();
  const nodePositions = (diagram: Locator) => svgAttributes(diagram.getByRole("img"), "g.node", "transform");
  await expect(page.getByRole("region", { name: "Mermaid diagram" })).toHaveCount(3);
  await expect(layouts).toHaveCount(2);
  const initialPositions = await nodePositions(first);
  const secondSvg = await second.getByRole("img").getAttribute("src");
  await zoom.press("ArrowRight");
  const zoomLevel = await zoom.inputValue();

  await layouts.first().focus();
  await layouts.first().selectOption("dagre");
  await expect.poll(() => nodePositions(first)).not.toEqual(initialPositions);
  await expect(layouts.first()).toBeFocused();
  await expect(zoom).toHaveValue(zoomLevel);
  await expect(second.getByRole("img")).toHaveAttribute("src", secondSvg!);

  const dagrePositions = await nodePositions(first);
  await layouts.first().selectOption("layered");
  await expect.poll(() => nodePositions(first)).not.toEqual(dagrePositions);
  await layouts.first().selectOption("");
  await expect.poll(() => nodePositions(first)).toEqual(initialPositions);
  await expect(first).toHaveAttribute("data-markdown-source", `${source}\n`);
});

test("switches Mermaid edge routing without changing the copied source", async ({ context, page }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const source = [
    "---", "config:", "  layout: layered", "  layered:", "    edgeRouting: rounded", "---", "flowchart TD",
    "A --> B", "A --> C", "A --> D", "B --> E", "C --> E", "D --> E",
  ].join("\n");
  const text = `# Routing\n\n\`\`\`mermaid\n${source}\n\`\`\`\n\nEnd of passage`;
  const externalRequests = await serveViewer(page, [{ document: { id: 1, name: "Routing.md", text }, error: null }]);
  await page.goto("/");
  await selectContextMenuAction(page);

  const diagram = page.getByRole("region", { name: "Mermaid diagram" });
  const image = diagram.getByRole("img");
  const layout = page.getByRole("combobox", { name: "Layout for this Mermaid diagram" });
  const routing = page.getByRole("combobox", { name: "Edge routing for this Mermaid diagram" });
  const zoom = page.getByRole("slider", { name: "Zoom for this Mermaid diagram" });
  const edgePaths = () => svgAttributes(image, "path.flowchart-link", "d");
  await expect(image).toBeVisible();
  await expect(routing.locator("option")).toHaveText(["Document routing", "Rounded", "Curved", "Stepped", "Straight"]);
  const roundedPaths = await edgePaths();
  expect(roundedPaths).toHaveLength(6);
  await zoom.press("ArrowRight");
  const zoomLevel = await zoom.inputValue();

  await routing.selectOption("straight");
  await expect.poll(edgePaths).not.toEqual(roundedPaths);
  await expect(zoom).toHaveValue(zoomLevel);

  await copyMermaidPassage(page);
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(text);

  await routing.selectOption("");
  await expect.poll(edgePaths).toEqual(roundedPaths);
  const layeredSvg = await image.getAttribute("src");
  await layout.selectOption("dagre");
  await expect(image).not.toHaveAttribute("src", layeredSvg!);
  const dagrePaths = await edgePaths();
  await routing.selectOption("linear");
  await expect.poll(edgePaths).not.toEqual(dagrePaths);

  await layout.selectOption("elk");
  await expect(routing).toHaveCount(0);
  await layout.selectOption("");
  await expect(routing).toHaveValue("");
  await expect.poll(edgePaths).toEqual(roundedPaths);
  expect(externalRequests).toEqual([]);
});

test("switches a long flowchart to Compact ELK and restores its document layout", async ({ context, page }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const source = [
    "flowchart TD",
    'A["Collect the latest feedback from the people using the service"] --> B{"Can the <b>current proposal</b><br/>address the feedback without additional work on &lt;scope&gt;?"}',
    'B -->|<i>Yes</i>| C["Communicate the decision and record what the team learned"]',
    'B -->|No| Review@{ shape: diamond, label: "Does the plan need another review before it is ready?" }',
    "Review --> A",
    "Review --> C",
    "classDef decision fill:#f9e3aa,stroke:#835913,color:#412c12",
    "class B decision",
    "style Review fill:#def5e7,stroke:#287458,color:#163e30",
  ].join("\n");
  const authoredElk = [
    "---", "config:", "  elk:", "    nodePlacementStrategy: SIMPLE", "    layeringStrategy: LONGEST_PATH",
    "---", source.replace("flowchart TD", "flowchart-elk TD"),
  ].join("\n");
  const text = `# Compact layout\n\n\`\`\`mermaid\n${source}\n\`\`\`\n\n\`\`\`mermaid\n${authoredElk}\n\`\`\`\n\n\`\`\`mermaid\nclassDiagram\nclass Example\n\`\`\`\n\nEnd of passage`;
  await serveViewer(page, [{ document: { id: 1, name: "Compact.md", text }, error: null }]);
  await page.goto("/");
  await selectContextMenuAction(page);

  const diagrams = page.getByRole("region", { name: "Mermaid diagram" });
  const first = diagrams.first().getByRole("img");
  const second = diagrams.nth(1).getByRole("img");
  const layout = page.getByRole("combobox", { name: "Layout for this Mermaid diagram" });
  const zoom = page.getByRole("slider", { name: "Zoom for this Mermaid diagram" }).first();
  await expect(diagrams).toHaveCount(3);
  await expect(layout).toHaveCount(3);
  await expect(layout.nth(1).getByRole("option", { name: "Compact ELK" })).toBeAttached();
  await expect(layout.last().getByRole("option", { name: "Compact ELK" })).toHaveCount(0);
  const viewBox = async (image: Locator) => (await svgAttributes(image, "svg", "viewBox"))[0]!;
  const originalViewBox = await viewBox(first);
  const secondRender = (await second.getAttribute("src"))!;
  const secondViewBox = await viewBox(second);
  await zoom.press("ArrowRight");
  const zoomLevel = await zoom.inputValue();

  await layout.first().selectOption({ label: "Compact ELK" });
  await expect.poll(() => viewBox(first)).not.toBe(originalViewBox);
  const area = (viewBox: string) => {
    const [, , width, height] = viewBox.split(/\s+/).map(Number);
    return width * height;
  };
  const compactViewBox = await viewBox(first);
  expect(area(compactViewBox)).toBeLessThan(area(originalViewBox));
  await expect(zoom).toHaveValue(zoomLevel);
  await expect(second).toHaveAttribute("src", secondRender);
  await inspectImage(first, async (svg) => {
    await expect(svg.locator("foreignObject")).toHaveCount(0);
    await expect(svg.locator("path.flowchart-link")).toHaveCount(5);
    expect(await svg.locator(".edgeLabel text").allTextContents()).toContain("Yes");
    for (const { firstWords, label, fill, stroke, color } of [
    {
      firstWords: "Can the current proposal",
      label: "Can the current proposal address the feedback without additional work on <scope>?",
      fill: "rgb(249, 227, 170)",
      stroke: "rgb(131, 89, 19)",
      color: "rgb(65, 44, 18)",
    },
    {
      firstWords: "Does the plan need",
      label: "Does the plan need another review before it is ready?",
      fill: "rgb(222, 245, 231)",
      stroke: "rgb(40, 116, 88)",
      color: "rgb(22, 62, 48)",
    },
    ]) {
      const node = svg.locator("g.node").filter({ hasText: firstWords });
      const box = node.locator("rect[rx]");
      const lines = await node.locator("text > tspan").allTextContents();
      expect(lines.map((line) => line.trim()).join(" ")).toBe(label);
      await expect(box).toHaveCSS("fill", fill);
      await expect(box).toHaveCSS("stroke", stroke);
      await expect(node.locator("text")).toHaveCSS("fill", color);
      await expect(box).toHaveCSS("stroke-dasharray", "1px, 3px");
    }
  });

  await copyMermaidPassage(page);
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(text);

  await layout.first().selectOption({ label: "Document layout" });
  await expect.poll(() => viewBox(first)).toBe(originalViewBox);
  expect(await imageSource(first)).toContain("<foreignObject");
  await expect(zoom).toHaveValue(zoomLevel);

  await layout.nth(1).selectOption({ label: "Compact ELK" });
  await expect(second).not.toHaveAttribute("src", secondRender);
  expect(await imageSource(second)).not.toContain("<foreignObject");
  expect(await viewBox(second)).toBe(compactViewBox);
  await layout.nth(1).selectOption({ label: "Document layout" });
  await expect.poll(() => viewBox(second)).toBe(secondViewBox);
});

test("fits Mermaid diagrams when the window resizes and keeps a manually chosen zoom", async ({ page }) => {
  const text = "```mermaid\nflowchart LR\n" +
    Array.from({ length: 10 }, (_, index) => `N${index}[Step ${index + 1}]`).join(" --> ") + "\n```";
  await serveViewer(page, [{ document: { id: 1, name: "Window width.md", text }, error: null }]);
  await page.setViewportSize({ width: 1800, height: 720 });
  await page.goto("/");
  await selectContextMenuAction(page);

  const diagram = page.getByRole("region", { name: "Mermaid diagram" });
  const svg = diagram.getByRole("img");
  await expect(svg).toBeVisible();
  const diagramWidth = () => svg.evaluate((element) => element.getBoundingClientRect().width);
  const viewportWidth = () => diagram.evaluate((element) => element.clientWidth);
  const wideWidth = await diagramWidth();

  await page.setViewportSize({ width: 440, height: 720 });
  const narrowWidth = await viewportWidth();
  expect(narrowWidth).toBeLessThan(wideWidth);
  await expect.poll(diagramWidth).toBeCloseTo(narrowWidth, 0);

  await page.setViewportSize({ width: 1800, height: 720 });
  await expect.poll(diagramWidth).toBeCloseTo(wideWidth, 0);
  await page.setViewportSize({ width: 440, height: 720 });

  const slider = page.getByRole("slider", { name: "Zoom for this Mermaid diagram" });
  const fit = page.getByRole("button", { name: "Fit to Width" });
  await expect(slider).toHaveAttribute("aria-valuetext", "Fit to width");
  await expect.poll(async () => Number(await slider.inputValue())).toBeLessThan(50);
  await slider.press("ArrowLeft");
  await expect.poll(diagramWidth).toBeLessThan(narrowWidth);
  await fit.click();
  await expect.poll(diagramWidth).toBeCloseTo(narrowWidth, 0);

  await slider.press("ArrowRight");
  await expect.poll(diagramWidth).toBeGreaterThan(narrowWidth);
  const manualWidth = await diagramWidth();
  const manualZoom = await slider.inputValue();

  await page.setViewportSize({ width: 720, height: 720 });
  await expect.poll(diagramWidth).toBeCloseTo(manualWidth, 0);
  await expect(slider).toHaveValue(manualZoom);

  await fit.click();
  await expect(fit).toHaveAttribute("aria-pressed", "true");
  await expect.poll(diagramWidth).toBeCloseTo(await viewportWidth(), 0);
});

for (const nested of [false, true]) {
  test(`uses the available window width for a wide diagram${nested ? " in a quote" : ""} while keeping the reading width`, async ({ page }) => {
    const name = "Markdown sample 世界.md";
    const fixture = readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
    const text = nested
      ? fixture.replace(/\`\`\`mermaid\n[\s\S]*?\`\`\`/g, (block) => block.split("\n").map((line) => `> ${line}`).join("\n"))
      : fixture;
    await serveViewer(page, [{ document: { id: 1, name, text }, error: null }]);
    await page.setViewportSize({ width: 1400, height: 720 });
    await page.goto("/");
    await selectContextMenuAction(page);

    const diagram = page.getByRole("region", { name: "Mermaid diagram" }).filter({
      has: page.getByRole("img", { name: /Check the selected local Markdown file/ }),
    });
    const svg = diagram.getByRole("img");
    await expect(svg).toBeVisible();
    const layout = () => diagram.evaluate((element) => {
      const reader = element.closest("main")!;
      const heading = reader.querySelector("h1")!;
      return {
        diagramWidth: element.clientWidth,
        diagramScrollWidth: element.scrollWidth,
        textWidth: heading.clientWidth,
        pageWidth: reader.clientWidth,
        pageScrollWidth: reader.scrollWidth,
      };
    });

    const svgWidth = await svg.evaluate((element) => element.getBoundingClientRect().width);
    await page.setViewportSize({ width: Math.ceil(svgWidth) + 35, height: 720 });
    const horizontalPageOverflow = async () => {
      const { pageScrollWidth, pageWidth } = await layout();
      return pageScrollWidth - pageWidth;
    };
    await expect.poll(horizontalPageOverflow).toBe(0);
    const wide = await layout();
    expect(wide.diagramWidth).toBeGreaterThan(wide.textWidth);
    expect(wide.diagramScrollWidth).toBe(wide.diagramWidth);

    await page.setViewportSize({ width: 440, height: 720 });
    await expect.poll(horizontalPageOverflow).toBe(0);
    const narrow = await layout();
    expect(narrow.textWidth).toBeLessThan(wide.textWidth);
    expect(narrow.diagramWidth).toBeLessThan(wide.diagramWidth);
    expect(narrow.diagramScrollWidth).toBe(narrow.diagramWidth);
  });
}

test("uses the available window width while keeping the Mermaid zoom slider under the mouse", async ({ page }) => {
  const name = "Zoom.md";
  const text = "```mermaid\nflowchart LR\n" +
    Array.from({ length: 10 }, (_, index) => `N${index}[Step ${index + 1}]`).join(" --> ") + "\n```";
  await serveViewer(page, [{ document: { id: 1, name, text }, error: null }]);
  await page.setViewportSize({ width: 1400, height: 720 });
  await page.goto("/");
  await selectContextMenuAction(page);

  const reader = page.getByRole("main");
  const diagram = page.getByRole("region", { name: "Mermaid diagram" });
  const svgWidth = await diagram.getByRole("img").evaluate((element) => element.getBoundingClientRect().width);
  await page.setViewportSize({ width: Math.ceil(svgWidth * 1.4), height: 720 });
  const visibleWidth = () => diagram.evaluate((element) => element.clientWidth);
  const initialWidth = await visibleWidth();
  const readerWidth = await reader.evaluate((element) => element.clientWidth);
  expect(initialWidth).toBeLessThan(readerWidth);

  const slider = page.getByRole("slider");
  // Wait for ResizeObserver to update the fitted zoom after widening the viewport.
  await expect(slider).toHaveValue("100");
  await slider.focus();
  const start = (await slider.boundingBox())!;
  await page.keyboard.press("ArrowRight");
  await expect(slider).toHaveValue("110");
  await expect.poll(visibleWidth).toBeGreaterThan(initialWidth);
  await expect.poll(async () => (await slider.boundingBox())!.x).toBeCloseTo(start.x, 0);
  await page.keyboard.press("Home");
  await expect(slider).toHaveValue("10");
  await expect.poll(async () => (await slider.boundingBox())!.x).toBeCloseTo(start.x, 0);

  await reader.click({ position: { x: 15, y: 180 } });
  await expect(slider).toHaveCSS("opacity", "0");
  const track = (await slider.boundingBox())!;
  const y = track.y + track.height / 2;
  await page.mouse.move(track.x + 8, y);
  await expect(slider).toHaveCSS("opacity", "1");
  await page.mouse.down();
  await page.mouse.move(track.x + track.width - 8, y, { steps: 15 });
  await page.mouse.up();
  await expect(slider).toHaveValue("200");
  await expect.poll(visibleWidth).toBe(readerWidth);
  const end = (await slider.boundingBox())!;
  expect(end.x).toBeCloseTo(track.x, 0);
  expect(end.y).toBeCloseTo(track.y, 0);
  const outerEdges = await diagram.evaluate((element) => {
    const svg = element.querySelector("img")!;
    const bounds = element.getBoundingClientRect();
    element.scrollLeft = 0;
    const left = svg.getBoundingClientRect().left >= bounds.left - 1;
    element.scrollLeft = element.scrollWidth;
    const right = svg.getBoundingClientRect().right <= bounds.right + 1;
    return { left, right };
  });
  expect(outerEdges).toEqual({ left: true, right: true });

  await page.mouse.move(15, 180);
  await expect(slider).toHaveCSS("opacity", "0");
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await expect(slider).toBeFocused();
  await expect(slider).toHaveCSS("opacity", "1");
});

test("refreshes text and diagrams in place and resets the position on a new open", async ({ page }) => {
  const name = "Current.md";
  const steps = Array.from({ length: 20 }, (_, index) => `N${index + 1}`).join(" --> ");
  const diagram = (label: string) => `\n\n\`\`\`mermaid\nflowchart TD\nN0[${label}] --> ${steps}\n\`\`\`\n`;
  const original = { id: 1, name, text: "# Original text" + diagram("Before") };
  const updated = { id: 1, name, text: "# Saved text" + diagram("After") };
  await serveViewer(page, [
    { document: original, error: null },
    { document: { ...updated, id: 2 }, error: null },
  ]);
  await page.goto("/");
  await selectContextMenuAction(page);
  await expect(page.getByRole("img", { name: /Before/ })).toBeVisible();

  const reader = page.getByRole("main");
  await reader.evaluate((element) => { element.scrollTop = 850; });
  const position = () => reader.evaluate((element) => element.scrollTop);
  expect(await position()).toBe(850);

  await page.evaluate((document) => {
    window.dispatchEvent(new CustomEvent("test-refresh", {
      detail: {
        document,
        error: null,
        refreshWarning: "The file exceeds the 10 MiB size limit. The displayed version is out of date.",
      },
    }));
  }, original);
  await expect(page.getByRole("alert")).toHaveText(/10 MiB size limit.*out of date/);
  await expect(page.getByRole("heading", { name: "Original text" })).toBeVisible();
  expect(await position()).toBe(850);

  await page.evaluate((document) => {
    window.dispatchEvent(new CustomEvent("test-refresh", { detail: { document, error: null } }));
  }, updated);
  await expect(page.getByRole("heading", { name: "Saved text" })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.getByRole("img", { name: /After/ })).toBeVisible();
  expect(await position()).toBe(850);

  await page.keyboard.press("Control+o");
  await expect.poll(position).toBe(0);
});

test("persists dark mode and independent font settings and resets them", async ({ page }) => {
  const document = { id: 1, name: "Sample.md", text: "Text with `code`" };
  await serveViewer(page, [{ document, error: null }]);
  await page.goto("/");
  await selectContextMenuAction(page, "Settings");
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.getByLabel("Dark").check();
  for (const [label, family, size] of [
    ["Interface", "Verdana", "18"],
    ["Body text", "Georgia", "22"],
    ["Code", "Courier New", "20"],
  ]) {
    const picker = dialog.getByLabel(label, { exact: true });
    if (label === "Code") {
      await expect(picker.locator("option")).toHaveText(["Default", "Courier New"]);
    } else {
      await expect(picker.locator("option")).toContainText(["Courier New", "Example Installed Font"]);
    }
    await picker.selectOption(family);
    await dialog.getByLabel(label + " size").selectOption(size);
  }
  await expect(dialog).toHaveCSS("font-size", "18px");
  await expect(dialog).toHaveCSS("font-family", /Verdana/);
  await page.keyboard.press("Escape");
  await page.reload();
  await selectContextMenuAction(page);
  await expect(page.getByRole("main")).toHaveCSS("color-scheme", "dark");
  await expect(page.locator("article p")).toHaveCSS("font-family", /Georgia/);
  await expect(page.locator("article p")).toHaveCSS("font-size", "22px");
  await expect(page.locator("article code")).toHaveCSS("font-family", /Courier New/);
  await expect(page.locator("article code")).toHaveCSS("font-size", "20px");
  await page.keyboard.press("Control+,");
  await dialog.getByRole("button", { name: "Reset appearance" }).click();
  await expect(dialog.getByLabel("Dark")).not.toBeChecked();
  await expect(dialog.getByLabel("Interface", { exact: true })).toHaveValue("");
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(page.locator("article p")).not.toHaveCSS("font-size", "22px");
});

test("System follows live theme changes and preserves the previous dark mode choice", async ({ page }) => {
  await serveViewer(page, []);
  await page.goto("/");
  await page.evaluate(() => {
    const font = { family: "", size: 0 };
    localStorage.setItem("quickopenmd.appearance", JSON.stringify({ dark: true, ui: font, prose: font, mono: font }));
  });
  await page.reload();
  await selectContextMenuAction(page, "Settings");
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("Dark")).toBeChecked();
  await dialog.getByLabel("System").check();
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(dialog).toHaveCSS("color-scheme", "dark");
  await page.emulateMedia({ colorScheme: "light" });
  await expect(dialog).not.toHaveCSS("color-scheme", "dark");
  await page.reload();
  await selectContextMenuAction(page, "Settings");
  await expect(dialog.getByLabel("System")).toBeChecked();
  await dialog.getByLabel("Light").check();
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(dialog).not.toHaveCSS("color-scheme", "dark");
});

test("falls back to the default code font for a saved proportional family", async ({ page }) => {
  await serveViewer(page, []);
  await page.goto("/");
  await page.evaluate(() => {
    const font = { family: "", size: 0 };
    localStorage.setItem("quickopenmd.appearance", JSON.stringify({
      theme: "Light", ui: font, prose: font, mono: { family: "Verdana", size: 19 },
    }));
  });
  await page.reload();
  await selectContextMenuAction(page, "Settings");
  const dialog = page.getByRole("dialog");
  const code = dialog.getByLabel("Code", { exact: true });
  await expect(code.locator("option")).toHaveText(["Default", "Courier New"]);
  await expect(code).toHaveValue("");
  await expect(dialog.locator("code")).not.toHaveCSS("font-family", /Verdana/);
  await expect(dialog.locator("code")).toHaveCSS("font-size", "19px");
});

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "@playwright/test";

const [executable] = process.argv.slice(2);
if (!executable) {
  throw new Error("Usage: node scripts/check-packaged-licenses.mjs <QuickOpenMD.exe>");
}

const probe = createServer().listen(0, "127.0.0.1");
await once(probe, "listening");
const { port } = probe.address();
await new Promise((close) => probe.close(close));

const temp = realpathSync(tmpdir());
const profile = mkdtempSync(join(temp, "quick-open-md-release-"));
const app = spawn(resolve(executable), {
  windowsHide: true,
  stdio: "ignore",
  env: {
    ...process.env,
    WEBVIEW2_USER_DATA_FOLDER: profile,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${port}`,
  },
});
let launchError;
app.on("error", (error) => { launchError = error; });

let browser;
try {
  const endpoint = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20000;
  while (true) {
    if (launchError) throw launchError;
    if (app.exitCode !== null) throw new Error(`QuickOpenMD exited with code ${app.exitCode}.`);
    const ready = await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(500) })
      .then((response) => response.ok, () => false);
    if (ready) break;
    if (Date.now() >= deadline) throw new Error("QuickOpenMD's WebView2 instance did not start.");
    await delay(250);
  }

  browser = await chromium.connectOverCDP(endpoint, { timeout: 10000 });
  const context = browser.contexts()[0];
  const page = context.pages()[0] ?? await context.waitForEvent("page", { timeout: 10000 });
  page.setDefaultTimeout(10000);
  await page.getByRole("main").click({ button: "right", position: { x: 20, y: 20 } });
  await page.getByRole("button", { name: "Third-Party Licenses" }).click();
  const dialog = page.getByRole("dialog", { name: "Third-Party Licenses" });
  await dialog.waitFor({ state: "visible" });
  const notices = dialog.getByRole("region", { name: "License notices and source code" });
  await dialog.getByText("Loading license notices…", { exact: true }).waitFor({ state: "hidden" });

  const expected = readFileSync(new URL("../THIRD-PARTY-NOTICES.txt", import.meta.url), "utf8");
  const hash = (value) => createHash("sha256").update(value.replace(/\r\n/g, "\n")).digest("hex");
  if (hash(await notices.textContent()) !== hash(expected)) {
    throw new Error("Third-Party Licenses differs from the reviewed notices.");
  }
  console.log("The packaged executable displays the reviewed notices in Third-Party Licenses.");
} finally {
  try {
    await browser?.close();
  } finally {
    if (app.pid && app.exitCode === null && app.signalCode === null) {
      const exited = once(app, "exit");
      app.kill();
      await Promise.race([exited, delay(2500)]);
    }
    if (dirname(realpathSync(profile)) === temp) {
      rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  }
}

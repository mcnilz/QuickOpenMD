import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const retryDelays = [5_000, 10_000, 20_000];
const maximumRetryDelay = 120_000;

export async function downloadReleaseSource({ name, url, sha256 }, wait = delay) {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
    if (response.ok) {
      const contents = Buffer.from(await response.arrayBuffer());
      if (createHash("sha256").update(contents).digest("hex") !== sha256) {
        throw new Error(`Source archive checksum does not match the license review for ${name}.`);
      }
      return contents;
    }

    await response.body?.cancel();
    const failure = `Could not download ${name} (HTTP ${response.status}).`;
    const backoff = retryDelays[attempt];
    if (response.status !== 429 || backoff === undefined) throw new Error(failure);

    const retryAfter = response.headers.get("Retry-After")?.trim();
    const requestedDelay = /^\d+$/.test(retryAfter ?? "")
      ? Number(retryAfter) * 1_000
      : Date.parse(retryAfter) - Date.now();
    const waitMs = Math.max(backoff, requestedDelay || 0);
    if (waitMs > maximumRetryDelay) {
      throw new Error(`${failure} Retry-After exceeds ${maximumRetryDelay / 1_000} seconds.`);
    }
    console.error(`HTTP 429 for ${name}. Retrying in ${Math.ceil(waitMs / 1_000)} seconds (${attempt + 1}/${retryDelays.length}).`);
    await wait(waitMs);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const [name, output, ...extra] = process.argv.slice(2);
    if (!name || !output || extra.length) throw new Error("Pass the reviewed source archive name and output path.");
    const review = JSON.parse(await readFile(new URL("../licenses/review.json", import.meta.url), "utf8"));
    const source = review.sourceArchives.find((archive) => archive.name === name);
    if (!source) throw new Error(`No reviewed source archive named ${name}.`);
    await writeFile(output, await downloadReleaseSource(source), { flag: "wx" });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

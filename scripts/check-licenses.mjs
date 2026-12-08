import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const reviewPath = "licenses/review.json";
const noticePath = "THIRD-PARTY-NOTICES.txt";
const inputPaths = [
  "package.json",
  "package-lock.json",
  "src-tauri/Cargo.toml",
  "src-tauri/Cargo.lock",
  "src-tauri/tauri.conf.json",
  "vite.config.ts",
  "scripts/download-release-source.mjs",
  "scripts/linux-cargo-inventory.mjs",
  "scripts/package-linux.mjs",
  "scripts/package-windows.ps1",
  "scripts/check-linux-release.py",
  "scripts/publish-release.mjs",
  ".github/workflows/release.yml",
  noticePath,
];

try {
  const contents = Object.fromEntries(inputPaths.map((path) =>
    [path, readFileSync(path, "utf8").replace(/\r\n/g, "\n")]));
  const inputs = Object.fromEntries(inputPaths.map((path) =>
    [path, createHash("sha256").update(contents[path]).digest("hex")]));
  const review = JSON.parse(readFileSync(reviewPath, "utf8"));
  const { frontendPackages, rust, linux, sourceArchives } = review;
  const requiredSources = new Map(
    [...contents[noticePath].matchAll(/^  third-party-source\/([\w.-]+)\n  (https:\/\/\S+)$/gm)]
      .map(([, name, url]) => [name, url]),
  );
  if (!Array.isArray(sourceArchives) || sourceArchives.length !== requiredSources.size) {
    throw new Error(`The source archives in ${reviewPath} must match the release paths in ${noticePath}.`);
  }
  for (const { name, url, sha256 } of sourceArchives) {
    if (!requiredSources.has(name) || requiredSources.get(name) !== url || !/^[a-f0-9]{64}$/.test(sha256)) {
      throw new Error(`Invalid or unexpected source archive in ${reviewPath} for ${name}.`);
    }
    requiredSources.delete(name);
  }
  const assessmentFor = createHash("sha256")
    .update(JSON.stringify({ inputs, frontendPackages, rust, linux, sourceArchives }))
    .digest("hex");
  if (process.argv[2] === "--inputs") {
    console.log(JSON.stringify({ inputs, assessmentFor }, null, 2));
  } else {
    const stale = inputPaths.filter((path) => review.inputs[path] !== inputs[path]);
    if (stale.length) {
      throw new Error(`Missing or stale license evidence in ${reviewPath}. Review ${stale.join(", ")} using AGENTS.md.`);
    }
    const assessment = review.assessment;
    if (assessment?.for !== assessmentFor || !assessment.finding?.trim()) {
      throw new Error(`Record a license assessment for the current inputs in ${reviewPath} using AGENTS.md.`);
    }
    if (assessment.notices !== "updated" && (assessment.notices !== "unchanged" || !assessment.unchangedReason?.trim())) {
      throw new Error(`Record updated notices or explain why the notices are unchanged in ${reviewPath}.`);
    }
  }
} catch (error) {
  console.error(`License check failed. ${error.message}`);
  process.exitCode = 1;
}

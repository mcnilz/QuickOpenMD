import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { parseArgs } from "node:util";

const cargoManifest = "src-tauri/Cargo.toml";
const cargoLock = "src-tauri/Cargo.lock";

try {
  const { values, positionals: [tag, ...extraArgs] } = parseArgs({
    options: { json: { type: "boolean" } },
    allowPositionals: true,
  });
  if (extraArgs.length > 0) {
    throw new Error("Usage: npm run version:check -- [--json] [v<version>]");
  }

  // Cargo parses the manifest version as SemVer. Compare the other versions to that exact string.
  const metadata = JSON.parse(execFileSync("cargo", [
    "metadata", "--locked", "--no-deps", "--format-version", "1", "--manifest-path", cargoManifest,
  ], { encoding: "utf8" }));
  const app = metadata.packages.find(({ manifest_path }) => relative(cargoManifest, manifest_path) === "");
  const { name, version } = app;
  const expectedTag = `v${version}`;
  if (tag !== undefined && tag !== expectedTag) {
    throw new Error(`Release tag must be ${expectedTag}, found ${JSON.stringify(tag)}.`);
  }

  // Metadata with --no-deps skips lockfile resolution. Read the local package's generated entry.
  const lockEntries = readFileSync(cargoLock, "utf8").split(/^\[\[package\]\]\r?$/m).slice(1);
  const lockedApp = lockEntries.find((entry) =>
    entry.match(/^name = "([^"]+)"\r?$/m)?.[1] === name && !/^source = /m.test(entry));
  const npmLock = JSON.parse(readFileSync("package-lock.json", "utf8"));
  const versions = [
    ["package.json", JSON.parse(readFileSync("package.json", "utf8")).version],
    ["package-lock.json (top-level)", npmLock.version],
    ["package-lock.json (root package)", npmLock.packages?.[""]?.version],
    [cargoLock, lockedApp?.match(/^version = "([^"]+)"\r?$/m)?.[1]],
    ["src-tauri/tauri.conf.json", JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8")).version],
  ];
  for (const [file, actual] of versions) {
    if (actual !== version) {
      throw new Error(`${file} must match ${cargoManifest} (${version}), found ${JSON.stringify(actual) ?? "no version"}.`);
    }
  }

  console.log(values.json ? JSON.stringify({ version, targetDirectory: metadata.target_directory }) : version);
} catch (error) {
  console.error(`Version check failed. ${error.message}`);
  process.exitCode = 1;
}

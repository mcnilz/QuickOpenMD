import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const project = fileURLToPath(new URL("../", import.meta.url));
const reviewPath = "licenses/review.json";
const readReview = (directory) => JSON.parse(readFileSync(join(directory, reviewPath), "utf8"));
const inputPaths = Object.keys(readReview(project).inputs);

function fixture(t) {
  const scratch = join(project, ".scratch");
  mkdirSync(scratch, { recursive: true });
  const directory = mkdtempSync(join(scratch, "prepare-release-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const file of [...inputPaths, reviewPath]) {
    cpSync(join(project, file), join(directory, file));
  }
  return {
    run: (script, ...args) => spawnSync(process.execPath, [join(project, "scripts", script), ...args], {
      cwd: directory, encoding: "utf8",
    }),
    read: (path) => readFileSync(join(directory, path), "utf8"),
    write: (path, contents) => writeFileSync(join(directory, path), contents),
    review: () => readReview(directory),
    snapshot: () => Object.fromEntries(readdirSync(directory, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const path = join(entry.parentPath, entry.name);
        return [path, readFileSync(path)];
      })),
  };
}

test("prepares the exact prerelease and build metadata and refreshes the license review", (t) => {
  const release = fixture(t);
  const version = "1.2.3-rc.1+Build.007";
  const originalReview = release.review();
  const oldVersion = JSON.parse(release.read("package.json")).version;
  const versionPaths = ["package.json", "package-lock.json", "src-tauri/Cargo.toml", "src-tauri/Cargo.lock", "src-tauri/tauri.conf.json"];
  // The Cargo lockfile also has third-party packages with the current app version.
  const originals = Object.fromEntries(inputPaths.map((path) => [path, release.read(path)]));

  const result = release.run("prepare-release.mjs", `v${version}`);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /1\.2\.3-rc\.1\+Build\.007.*version check passed.*license check passed/i);
  const versionCheck = release.run("check-versions.mjs", `v${version}`);
  assert.equal(versionCheck.status, 0, versionCheck.stderr);
  const licenseCheck = release.run("check-licenses.mjs");
  assert.equal(licenseCheck.status, 0, licenseCheck.stderr);
  for (const path of inputPaths) {
    const prepared = release.read(path);
    if (versionPaths.includes(path)) {
      assert.equal(prepared.split(version).length - 1, path === "package-lock.json" ? 2 : 1, path);
      assert.equal(prepared.replaceAll(version, oldVersion), originals[path], path);
    } else {
      assert.equal(prepared, originals[path], path);
    }
  }
  const { assessment, inputs: updatedInputs, ...review } = release.review();
  const { assessment: previous, inputs: previousInputs, ...evidence } = originalReview;
  assert.deepEqual(review, evidence);
  assert.deepEqual(inputPaths.filter((path) => updatedInputs[path] !== previousInputs[path]).sort(), versionPaths.sort());
  assert.notEqual(assessment.for, previous.for);
  assert.equal(assessment.notices, "unchanged");
  assert.match(assessment.unchangedReason, /QuickOpenMD.*version/i);
});

test("rejects malformed or missing tags without editing the checkout", (t) => {
  const release = fixture(t);
  const original = release.snapshot();
  for (const args of [[], ["1.2.3"], ["v01.2.3"], ["v1.2.3-rc.01"], ["v1.2.3+build_2"], ["v1.2.3\n"], ["v1.2.3", "extra"]]) {
    const result = release.run("prepare-release.mjs", ...args);
    assert.equal(result.status, 1, JSON.stringify(args));
    assert.match(result.stderr, /Pass one SemVer tag/);
  }
  assert.deepEqual(release.snapshot(), original);
});

test("requires a separate review when the existing license evidence is stale", (t) => {
  const release = fixture(t);
  const lock = JSON.parse(release.read("package-lock.json"));
  lock.packages["node_modules/mermaid"].version = "99.0.0";
  release.write("package-lock.json", JSON.stringify(lock, null, 2) + "\n");
  const original = release.snapshot();

  const result = release.run("prepare-release.mjs", "v1.2.3");

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Separate license review required.*package-lock\.json/);
  assert.deepEqual(release.snapshot(), original);
});

test("leaves the checkout intact when the prepared release fails the version check", (t) => {
  const release = fixture(t);
  // Cargo uses u64 version components. This SemVer tag exceeds that range.
  const original = release.snapshot();

  const result = release.run("prepare-release.mjs", "v18446744073709551616.2.3");

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Version check failed/);
  assert.deepEqual(release.snapshot(), original);
});

test("rejects a stale Linux Cargo inventory before installing any version changes", (t) => {
  const release = fixture(t);
  const review = release.review();
  review.linux.cargoInventorySha256 = "0".repeat(64);
  release.write(reviewPath, JSON.stringify(review));
  const evidence = release.run("check-licenses.mjs", "--inputs");
  assert.equal(evidence.status, 0, evidence.stderr);
  review.assessment.for = JSON.parse(evidence.stdout).assessmentFor;
  release.write(reviewPath, JSON.stringify(review));
  const original = release.snapshot();

  const result = release.run("prepare-release.mjs", "v1.2.3");

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Linux Cargo dependency inventory differs from the license review/);
  assert.deepEqual(release.snapshot(), original);
});

test("checks an already prepared tag without rewriting its license assessment", (t) => {
  const release = fixture(t);
  const original = release.snapshot();
  const { version } = JSON.parse(release.read("package.json"));

  const result = release.run("prepare-release.mjs", `v${version}`);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Version check passed\. License check passed\./);
  assert.deepEqual(release.snapshot(), original);
});

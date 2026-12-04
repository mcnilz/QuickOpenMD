import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("the license check requires current evidence for dependency changes", () => {
  const project = fileURLToPath(new URL("../", import.meta.url));
  const script = fileURLToPath(new URL("./check-licenses.mjs", import.meta.url));
  const fixture = mkdtempSync(join(tmpdir(), "quick-open-md-license-check-"));
  const reviewName = "licenses/review.json";
  const reviewPath = join(fixture, reviewName);
  const lockPath = join(fixture, "package-lock.json");
  const noticePath = join(fixture, "THIRD-PARTY-NOTICES.txt");
  const review = JSON.parse(readFileSync(join(project, reviewName), "utf8"));
  const check = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: fixture, encoding: "utf8" });
  const assessedInputs = () => JSON.parse(check("--inputs").stdout).assessmentFor;

  try {
    for (const file of [...Object.keys(review.inputs), reviewName]) {
      cpSync(join(project, file), join(fixture, file));
    }
    const windowsNotices = readFileSync(noticePath, "utf8").replace(/\r?\n/g, "\r\n");
    writeFileSync(noticePath, windowsNotices);

    const baseline = check();
    assert.equal(baseline.status, 0, baseline.stderr);

    const sourceArchives = review.sourceArchives;
    delete review.sourceArchives;
    writeFileSync(reviewPath, JSON.stringify(review));
    const missingArchives = check();
    assert.equal(missingArchives.status, 1, missingArchives.stderr);
    assert.match(missingArchives.stderr, /must match the release paths/);
    review.sourceArchives = sourceArchives;
    writeFileSync(reviewPath, JSON.stringify(review));

    const lock = JSON.parse(readFileSync(lockPath, "utf8"));
    lock.packages["node_modules/mermaid"].version += "-license-review-fixture";
    const updatedLock = JSON.stringify(lock, null, 2) + "\n";
    writeFileSync(lockPath, updatedLock);
    const stale = check();
    assert.equal(stale.status, 1, stale.stderr);
    assert.match(stale.stderr, /package-lock\.json/);

    review.inputs["package-lock.json"] = createHash("sha256").update(updatedLock).digest("hex");
    writeFileSync(reviewPath, JSON.stringify(review));
    const refreshedHashesOnly = check();
    assert.equal(refreshedHashesOnly.status, 1, refreshedHashesOnly.stderr);
    assert.match(refreshedHashesOnly.stderr, /assessment/);

    review.assessment = {
      for: assessedInputs(),
      notices: "unchanged",
      finding: "Reviewed the exact lockfile version for this test fixture.",
    };
    writeFileSync(reviewPath, JSON.stringify(review));
    const missingReason = check();
    assert.equal(missingReason.status, 1, missingReason.stderr);
    assert.match(missingReason.stderr, /why the notices are unchanged/);

    review.assessment.unchangedReason = "The fixture changes package metadata without changing material shipped to users.";
    writeFileSync(reviewPath, JSON.stringify(review));
    const reviewedUnchanged = check();
    assert.equal(reviewedUnchanged.status, 0, reviewedUnchanged.stderr);

    const updatedNotices = readFileSync(noticePath, "utf8") + "\nReviewed test fixture.\n";
    writeFileSync(noticePath, updatedNotices);
    const normalizedNotices = updatedNotices.replace(/\r\n/g, "\n");
    review.inputs["THIRD-PARTY-NOTICES.txt"] = createHash("sha256").update(normalizedNotices).digest("hex");
    review.assessment = {
      for: assessedInputs(),
      notices: "updated",
      finding: "Reviewed the distribution impact of the updated notices in this test fixture.",
    };
    writeFileSync(reviewPath, JSON.stringify(review));
    const refreshed = check();
    assert.equal(refreshed.status, 0, refreshed.stderr);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

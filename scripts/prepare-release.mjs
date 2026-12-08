import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findLocalCargoPackage } from "./cargo-lock.mjs";
import { verifyLinuxCargoInventory } from "./linux-cargo-inventory.mjs";

const reviewPath = "licenses/review.json";
const staging = resolve(".release-prepare");
const versionField = /^(  "version"[ \t]*:[ \t]*")([^"\r\n]+)(?=")/m;
const npmRootVersionField = /(^    "": \{\r?\n(?:      [^\r\n]*\r?\n)*?      "version": ")([^"\r\n]+)(?=")/m;
const cargoVersionField = /^(version[ \t]*=[ \t]*")([^"\r\n]+)(?=")/m;

function parseTag([tag, ...extra]) {
  const match = tag?.match(/^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*))?(?:\+[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?)/);
  if (!match || match[0] !== tag || extra.length ||
      match[2]?.split(".").some((part) => /^0\d+$/.test(part))) {
    throw new Error("Pass one SemVer tag as v<version>, for example v1.2.3-rc.1+build.7.");
  }
  return match[1];
}

function check(script, cwd, ...args) {
  const path = fileURLToPath(new URL(`./${script}.mjs`, import.meta.url));
  const result = spawnSync(process.execPath, [path, ...args], { cwd, encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr.trim() || `${script} did not complete.`);
  return result.stdout;
}

function licenseBaseline(cwd, ...args) {
  try {
    return check("check-licenses", cwd, ...args);
  } catch (error) {
    throw new Error(`Separate license review required. ${error.message}`);
  }
}

function versionEdits(originals, version) {
  const source = (path) => originals.get(path).toString("utf8");
  const { name, version: previous } = JSON.parse(source("package.json"));
  function replaceVersion(text, field, path) {
    const match = text.match(field);
    if (!match || match[2] !== previous) {
      throw new Error(`Expected the QuickOpenMD version ${previous} in ${path}.`);
    }
    return text.replace(field, (_, prefix) => prefix + version);
  }

  const npmLock = "package-lock.json";
  const cargoManifest = "src-tauri/Cargo.toml";
  const cargoLock = "src-tauri/Cargo.lock";
  const tauriConfig = "src-tauri/tauri.conf.json";

  // Keep the manifests' formatting and every third-party lockfile entry intact.
  const tables = source(cargoManifest).split(/(?=^\[)/m);
  const packageTable = tables.findIndex((table) => /^\[package\]\r?$/m.test(table));
  if (packageTable < 0) throw new Error(`Could not find the package table in ${cargoManifest}.`);
  tables[packageTable] = replaceVersion(tables[packageTable], cargoVersionField, cargoManifest);

  const lock = source(cargoLock);
  const local = findLocalCargoPackage(lock, name);
  if (!local) throw new Error(`Could not find the QuickOpenMD package in ${cargoLock}.`);
  const updatedLock = lock.replace(local, () => replaceVersion(local, cargoVersionField, cargoLock));

  return new Map([
    ["package.json", replaceVersion(source("package.json"), versionField, "package.json")],
    [npmLock, replaceVersion(replaceVersion(source(npmLock), versionField, npmLock), npmRootVersionField, npmLock)],
    [cargoManifest, tables.join("")],
    [cargoLock, updatedLock],
    [tauriConfig, replaceVersion(source(tauriConfig), versionField, tauriConfig)],
  ].filter(([path, text]) => text !== source(path)));
}

function install(candidate, changedPaths) {
  const backups = join(staging, "originals");
  for (const path of changedPaths) {
    const backup = join(backups, path);
    mkdirSync(dirname(backup), { recursive: true });
    copyFileSync(path, backup);
  }

  const installed = [];
  try {
    for (const path of changedPaths) {
      renameSync(join(candidate, path), path);
      installed.push(path);
    }
  } catch (error) {
    const failures = [];
    for (const path of installed.reverse()) {
      const backup = join(backups, path);
      try {
        renameSync(backup, path);
      } catch {
        // A Windows file handle can block replacement while allowing writes.
        try {
          copyFileSync(backup, path);
        } catch (restoreError) {
          failures.push(restoreError.message);
        }
      }
    }
    if (failures.length) {
      throw new AggregateError(failures, `${error.message} Could not restore all files. Backups are in ${backups}. ${failures.join(" ")}`);
    }
    throw error;
  }
}

function prepare(tag, version) {
  const { inputs } = JSON.parse(licenseBaseline(process.cwd(), "--inputs"));
  const candidate = join(staging, "candidate");
  const originals = new Map();
  for (const path of [...Object.keys(inputs), reviewPath]) {
    const destination = join(candidate, path);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(path, destination);
    originals.set(path, readFileSync(destination));
  }
  licenseBaseline(candidate);

  const review = JSON.parse(originals.get(reviewPath));
  const changes = versionEdits(originals, version);
  if (changes.size) {
    for (const [path, contents] of changes) writeFileSync(join(candidate, path), contents);
    const evidence = JSON.parse(check("check-licenses", candidate, "--inputs"));
    review.inputs = evidence.inputs;
    review.assessment = {
      for: evidence.assessmentFor,
      notices: "unchanged",
      finding: `${review.assessment.finding.trim()} Release ${version} updates only QuickOpenMD's version entries in the npm, Cargo, and Tauri manifests and lockfiles.`,
      unchangedReason: "The QuickOpenMD version change leaves the reviewed third-party dependencies and accompanying source archives unchanged.",
    };
    writeFileSync(join(candidate, reviewPath), JSON.stringify(review, null, 2) + "\n");
  }

  check("check-versions", candidate, tag);
  check("check-licenses", candidate);
  verifyLinuxCargoInventory(candidate, review.linux);
  for (const [path, contents] of originals) {
    if (!readFileSync(path).equals(contents)) throw new Error(`${path} changed during release preparation. Retry the command.`);
  }
  if (changes.size) install(candidate, [...changes.keys(), reviewPath]);
}

try {
  const args = process.argv.slice(2);
  const version = parseTag(args);
  try {
    mkdirSync(staging);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw new Error(`Another preparation is running or left files in ${staging}.`);
  }
  let keepBackups = false;
  try {
    prepare(args[0], version);
  } catch (error) {
    keepBackups = error instanceof AggregateError;
    throw error;
  } finally {
    // The staging directory is the fixed child of cwd created by this invocation.
    if (!keepBackups) {
      try {
        rmSync(staging, { recursive: true, force: true, maxRetries: 3 });
      } catch (error) {
        console.warn(`Could not remove ${staging}. Remove it before preparing another release. ${error.message}`);
      }
    }
  }
  console.log(`Prepared ${version}. Version check passed. License check passed. Linux Cargo inventory check passed.`);
} catch (error) {
  console.error(`Release preparation failed. ${error.message}`);
  process.exitCode = 1;
}

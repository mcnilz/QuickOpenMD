import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const executableName = "QuickOpenMD";
const noticesName = "THIRD-PARTY-NOTICES.txt";
const commandOptions = { cwd: root, encoding: "utf8" };

try {
  if (process.platform !== "linux" || process.arch !== "x64") {
    throw new Error("This release command requires a Linux x64 build host.");
  }
  if (process.argv.length !== 3 || !process.argv[2].startsWith("v")) {
    throw new Error("Usage: npm run release:linux -- v<version>");
  }

  const { version, targetDirectory } = JSON.parse(execFileSync(process.execPath, [
    "scripts/check-versions.mjs", "--json", process.argv[2],
  ], commandOptions));
  execFileSync(process.execPath, ["scripts/check-licenses.mjs"], { ...commandOptions, stdio: "inherit" });
  const { rust, linux, sourceArchives } = JSON.parse(await readFile(join(root, "licenses/review.json"), "utf8"));
  const installedRust = execFileSync("rustc", ["--version", "--verbose"], commandOptions).split("\n");
  if (!installedRust.includes(`commit-hash: ${rust.commit}`) || !installedRust.includes(`host: ${linux.target}`)) {
    throw new Error(`The Linux release requires the reviewed Rust ${rust.version} toolchain for ${linux.target}.`);
  }
  const tree = execFileSync("cargo", [
    "tree", "--manifest-path", "src-tauri/Cargo.toml", "--locked", "--target", linux.target,
    "--features", "tauri/custom-protocol", "--edges", "normal", "--prefix", "none", "--format", "{p} | {l}",
  ], commandOptions);
  const packages = tree.trim().split("\n").slice(1).map((line) => {
    const [, name, version, terms] = line.match(/^(\S+) v(\S+).*? \| (.*?)(?: \(\*\))?$/);
    return `${name} ${version} | ${terms}`;
  });
  const inventory = [...new Set(packages)].sort().join("\n");
  if (createHash("sha256").update(inventory).digest("hex") !== linux.cargoInventorySha256) {
    throw new Error("The Linux Cargo dependency inventory differs from the license review.");
  }

  execFileSync("npm", ["run", "tauri", "--", "build", "--target", linux.target, "--", "--locked"], {
    ...commandOptions, stdio: ["inherit", "inherit", "inherit"],
  });
  const executable = join(targetDirectory, linux.target, "release", executableName);
  const dynamic = execFileSync("readelf", ["--wide", "--dynamic", executable], commandOptions);
  const sharedLibraries = [...dynamic.matchAll(/\(NEEDED\)[^\n]*\[([^\]]+)\]/g)].map(([, library]) => library).sort();
  if (sharedLibraries.join("\n") !== linux.sharedLibraries.toSorted().join("\n")) {
    throw new Error(`The binary's shared libraries differ from the license review: ${sharedLibraries.join(", ")}.`);
  }
  const versions = execFileSync("readelf", ["--wide", "--version-info", executable], commandOptions);
  const glibcVersions = [...versions.matchAll(/\bGLIBC_(\d+(?:\.\d+)+)\b/g)].map(([, version]) => version);
  const glibc = glibcVersions.sort((a, b) => a.localeCompare(b, "en", { numeric: true })).at(-1);
  if (glibc !== linux.glibc) {
    throw new Error(`The binary requires glibc ${glibc ?? "of unknown version"}; the license review records ${linux.glibc}.`);
  }

  const notices = await readFile(join(root, "dist", noticesName));
  if (!notices.equals(await readFile(join(root, noticesName)))) {
    throw new Error("The frontend notice asset differs from the reviewed notices.");
  }

  const output = join(targetDirectory, "distribution");
  const archiveName = `${executableName}-${version}-linux-x64.tar.gz`;
  await mkdir(output, { recursive: true });
  const staging = await mkdtemp(join(output, ".linux-release-"));
  try {
    await copyFile(executable, join(staging, executableName));
    await chmod(join(staging, executableName), 0o755);
    await copyFile(join(root, "LICENSE"), join(staging, "LICENSE"));
    await writeFile(join(staging, noticesName), notices);
    const members = [executableName, "LICENSE", noticesName];
    if (sourceArchives.length) {
      await mkdir(join(staging, "third-party-source"));
      for (const { name, url, sha256 } of sourceArchives) {
        const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
        if (!response.ok) throw new Error(`Could not download ${name} (HTTP ${response.status}).`);
        const contents = Buffer.from(await response.arrayBuffer());
        if (createHash("sha256").update(contents).digest("hex") !== sha256) {
          throw new Error(`Source archive checksum does not match the license review for ${name}.`);
        }
        const member = join("third-party-source", name);
        await writeFile(join(staging, member), contents);
        members.push(member);
      }
    }
    const archive = join(staging, archiveName);
    execFileSync("tar", ["-czf", archive, "-C", staging, "--", ...members], { stdio: "inherit" });
    await rename(archive, join(output, archiveName));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  console.log(join(output, archiveName));
} catch (error) {
  console.error(`Linux release failed. ${error.message}`);
  process.exitCode = 1;
}

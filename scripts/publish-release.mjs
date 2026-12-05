import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, createReadStream, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

async function digest(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return `sha256:${hash.digest("hex")}`;
}

function findAsset(release, name) {
  const matches = release.assets.filter((asset) => asset.label === name || asset.name === name);
  if (matches.length > 1) throw new Error(`The release has multiple assets for ${name}.`);
  return matches[0];
}

export async function publish({ repository, tag, version, directory, runGh }) {
  if (tag !== `v${version}`) throw new Error(`Release tag must be v${version}.`);
  if (!repository || !directory) throw new Error("A GitHub repository and an archive directory are required.");
  const archives = await Promise.all([
    join(directory, "windows", `QuickOpenMD-${version}-windows-x64.zip`),
    join(directory, "linux", `QuickOpenMD-${version}-linux-x64.tar.gz`),
  ].map(async (path) => ({ path: resolve(path), name: basename(path), digest: await digest(path) })));
  const releases = `repos/${repository}/releases`;
  const prerelease = version.split("+")[0].includes("-");
  const api = (...args) => JSON.parse(runGh(["api", ...args], { encoding: "utf8" }));
  function findRelease() {
    const matches = api(`${releases}?per_page=100`, "--paginate", "--slurp").flat()
      .filter((release) => release.tag_name === tag);
    if (matches.length > 1) throw new Error(`There are multiple GitHub releases for ${tag}.`);
    return matches[0];
  }

  const uploaded = new Set();
  function verifiedAssets(current) {
    return archives.map((archive) => {
      const asset = findAsset(current, archive.name);
      if (asset?.state !== "uploaded" || !/^sha256:[a-f0-9]{64}$/.test(asset.digest)) {
        throw new Error(`GitHub Release ${tag} is missing the verified asset ${archive.name}.`);
      }
      if ((current.draft || uploaded.has(archive.name)) && asset.digest !== archive.digest) {
        throw new Error(`The uploaded ${archive.name} does not match the build.`);
      }
      return asset;
    });
  }

  let release = findRelease();
  let assetsBeforePublication;
  if (!release) {
    // The CLI uses the draft returned by creation to upload both assets before publishing.
    // A draft created by the Actions token may be absent from the release list.
    const cwd = resolve(directory);
    const files = archives.map((archive) => `${relative(cwd, archive.path)}#${archive.name}`);
    runGh(["release", "create", tag, ...files, "--repo", repository, "--verify-tag", "--generate-notes",
      ...(prerelease ? ["--prerelease"] : [])], { cwd });
    for (const archive of archives) uploaded.add(archive.name);
    release = api(`${releases}/tags/${encodeURIComponent(tag)}`);
    assetsBeforePublication = verifiedAssets(release);
  } else {
    const releasePath = `${releases}/${release.id}`;
    for (const archive of archives) {
      const asset = findAsset(release, archive.name);
      if (asset?.state === "uploaded" && (!release.draft || asset.digest === archive.digest)) continue;
      if (asset) {
        if (asset.state !== "starter" && !release.draft) {
          throw new Error(`The published asset ${archive.name} has an unexpected state.`);
        }
        // Remove an incomplete upload or replace a draft archive from an earlier build.
        runGh(["api", "--method", "DELETE", `${releases}/assets/${asset.id}`]);
      }
      runGh(["release", "upload", tag, `${archive.name}#${archive.name}`, "--repo", repository], {
        cwd: dirname(archive.path),
      });
      uploaded.add(archive.name);
    }

    release = api(releasePath);
    assetsBeforePublication = verifiedAssets(release);
    if (release.draft) {
      release = api("--method", "PATCH", releasePath, "-F", "draft=false", "-F", `prerelease=${prerelease}`);
    }
  }
  if (release.draft || release.tag_name !== tag) throw new Error(`GitHub Release ${tag} was not published.`);

  const staging = mkdtempSync(join(tmpdir(), "quickopenmd-release-"));
  try {
    for (const [index, asset] of verifiedAssets(release).entries()) {
      const name = archives[index].name;
      if (asset.id !== assetsBeforePublication[index].id || asset.digest !== assetsBeforePublication[index].digest) {
        throw new Error(`The asset ${name} changed during publication.`);
      }
      const path = join(staging, name);
      const output = openSync(path, "wx");
      try {
        runGh(["api", `${releases}/assets/${asset.id}`, "-H", "Accept: application/octet-stream"], {
          stdio: ["ignore", output, "inherit"],
        });
      } finally {
        closeSync(output);
      }
      if (await digest(path) !== asset.digest) throw new Error(`Checksum mismatch for the downloaded ${name}.`);
      console.log(`Verified ${name} at ${asset.browser_download_url}`);
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  try {
    await publish({
      repository: process.env.GITHUB_REPOSITORY,
      tag: process.env.GITHUB_REF_NAME,
      version,
      directory: process.argv[2],
      runGh: (args, options) => execFileSync("gh", args, { stdio: ["ignore", "pipe", "inherit"], ...options }),
    });
  } catch (error) {
    console.error(`Release publication failed. ${error.message}`);
    process.exitCode = 1;
  }
}

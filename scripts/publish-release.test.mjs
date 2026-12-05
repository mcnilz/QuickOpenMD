import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { publish } from "./publish-release.mjs";

const summary = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

function fixture(t, version, { hideDrafts = false, existingDraft = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "quickopenmd-publish-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const windows = join(directory, "windows", `QuickOpenMD-${version}-windows-x64.zip`);
  const linux = join(directory, "linux", `QuickOpenMD-${version}-linux-x64.tar.gz`);
  for (const [platform, path] of [["windows", windows], ["linux", linux]]) {
    mkdirSync(join(directory, platform));
    writeFileSync(path, platform);
  }

  const repository = "example/QuickOpenMD";
  const tag = `v${version}`;
  const endpoint = `repos/${repository}/releases`;
  const changes = [];
  const downloads = [];
  const contents = new Map();
  let release = existingDraft ? { id: 1, tag_name: tag, draft: true, prerelease: true, assets: [] } : undefined;
  let corruptUpload = false;
  let corruptDownload = false;
  let assetId = 100;

  function upload(file, cwd) {
    const [path, name] = file.split("#");
    const bytes = corruptUpload ? Buffer.from("altered upload") : readFileSync(join(cwd, path));
    const id = ++assetId;
    assert.ok(!release.assets.some((asset) => asset.label === name));
    contents.set(id, bytes);
    release.assets.push({
      id, name: name.replaceAll("+", "."), label: name, state: "uploaded",
      digest: summary(bytes), browser_download_url: `https://example.test/assets/${id}`,
    });
    changes.push("upload");
  }

  function runGh(args, options) {
    if (args[0] === "release") {
      assert.equal(args[2], tag);
      assert.ok(args.includes(repository));
      if (args[1] === "create") {
        assert.ok(args.includes("--verify-tag") && args.includes("--generate-notes"));
        assert.ok(!args.includes("--draft"));
        assert.equal(release, undefined);
        release = { id: 1, tag_name: tag, draft: true, prerelease: args.includes("--prerelease"), assets: [] };
        changes.push("create");
        const files = args.slice(3, args.indexOf("--repo"));
        assert.equal(files.length, 2);
        for (const file of files) upload(file, options.cwd);
        release.draft = false;
        changes.push("publish");
        return;
      }
      assert.equal(args[1], "upload");
      upload(args[3], options.cwd);
      return;
    }
    assert.equal(args[0], "api");
    if (args[1] === `${endpoint}?per_page=100`) {
      assert.deepEqual(args.slice(2), ["--paginate", "--slurp"]);
      return JSON.stringify([release && !(hideDrafts && release.draft) ? [release] : []]);
    }
    if (args[1] === `${endpoint}/1`) return JSON.stringify(release);
    if (args[1] === `${endpoint}/tags/${encodeURIComponent(tag)}`) {
      assert.equal(release.draft, false);
      return JSON.stringify(release);
    }
    if (args[1].startsWith(`${endpoint}/assets/`)) {
      assert.deepEqual(args.slice(2), ["-H", "Accept: application/octet-stream"]);
      assert.equal(release.draft, false);
      const id = Number(args[1].split("/").at(-1));
      writeFileSync(options.stdio[1], corruptDownload ? "altered download" : contents.get(id));
      downloads.push(id);
      return;
    }
    assert.equal(args[1], "--method");
    if (args[2] === "PATCH") {
      assert.equal(args[3], `${endpoint}/1`);
      assert.deepEqual(args.slice(4, 7), ["-F", "draft=false", "-F"]);
      assert.ok(release.draft);
      assert.equal(release.assets.length, 2);
      release.draft = false;
      release.prerelease = args[7] === "prerelease=true";
      changes.push("publish");
      return JSON.stringify(release);
    }
    assert.equal(args[2], "DELETE");
    const id = Number(args[3].split("/").at(-1));
    assert.ok(release.draft);
    release.assets = release.assets.filter((asset) => asset.id !== id);
    changes.push("delete");
  }

  return {
    run: () => publish({ repository, tag, version, directory, runGh }),
    release: () => release,
    changes,
    downloads,
    windows,
    corruptUpload: (value) => { corruptUpload = value; },
    corruptDownload: () => { corruptDownload = true; },
  };
}

test("publishes a newly created draft omitted by the release list", async (t) => {
  const release = fixture(t, "0.1.1", { hideDrafts: true });
  await release.run();
  assert.equal(release.release().draft, false);
  assert.equal(release.release().assets.length, 2);
  assert.deepEqual(release.downloads, [101, 102]);
});

test("publishes both archives on one release and rechecks them without reuploading on a rerun", async (t) => {
  const release = fixture(t, "1.2.3+build-metadata");
  await release.run();
  assert.equal(release.release().prerelease, false);
  assert.deepEqual(release.changes, ["create", "upload", "upload", "publish"]);

  // A retry can rebuild an archive with different bytes, such as a new linker timestamp.
  writeFileSync(release.windows, "rebuilt Windows archive");
  await release.run();
  assert.deepEqual(release.changes, ["create", "upload", "upload", "publish"]);
  assert.deepEqual(release.downloads, [101, 102, 101, 102]);
});

test("keeps an invalid upload in draft and recovers on a prerelease rerun", async (t) => {
  const release = fixture(t, "1.2.3-rc.1", { existingDraft: true });
  release.corruptUpload(true);
  await assert.rejects(release.run, /does not match the build/);
  assert.equal(release.release().draft, true);
  assert.equal(release.release().prerelease, true);
  assert.deepEqual(release.changes, ["upload", "upload"]);
  assert.deepEqual(release.downloads, []);

  release.corruptUpload(false);
  await release.run();
  assert.deepEqual(release.changes.slice(2), ["delete", "upload", "delete", "upload", "publish"]);
  assert.equal(release.release().prerelease, true);
  assert.equal(release.release().draft, false);
});

test("rejects a newly published asset whose digest differs from the build", async (t) => {
  const release = fixture(t, "1.2.3-rc.1", { hideDrafts: true });
  release.corruptUpload(true);
  await assert.rejects(release.run, /does not match the build/);
  assert.equal(release.release().prerelease, true);
  assert.deepEqual(release.downloads, []);
});

test("adds the Linux archive to a published release that already has the Windows ZIP", async (t) => {
  const release = fixture(t, "1.2.3");
  await release.run();
  release.release().assets.pop();
  const existingWindows = release.release().assets[0];

  await release.run();
  assert.deepEqual(release.changes, ["create", "upload", "upload", "publish", "upload"]);
  assert.equal(release.release().assets[0], existingWindows);
  assert.deepEqual(release.downloads.slice(-2), [101, 103]);
});

test("rejects downloaded content that differs from the GitHub asset digest", async (t) => {
  const release = fixture(t, "1.2.3");
  release.corruptDownload();
  await assert.rejects(release.run, /Checksum mismatch for the downloaded/);
});

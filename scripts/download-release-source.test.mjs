import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { downloadReleaseSource } from "./download-release-source.mjs";

const contents = Buffer.from("Reviewed source archive");
const source = {
  name: "reviewed-sources.jar",
  url: "https://example.test/reviewed-sources.jar",
  sha256: createHash("sha256").update(contents).digest("hex"),
};

test("waits between HTTP 429 responses and honors both Retry-After formats", async (t) => {
  const now = Date.UTC(2026, 11, 7);
  t.mock.method(Date, "now", () => now);
  const responses = [
    new Response("Rate limited", { status: 429 }),
    new Response(null, { status: 429, headers: { "Retry-After": "12" } }),
    new Response(null, { status: 429, headers: { "Retry-After": new Date(now + 25_000).toUTCString() } }),
    new Response(contents),
  ];
  const events = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(url, source.url);
    events.push("fetch");
    return responses.shift();
  });
  const wait = async (ms) => { events.push(ms); };

  assert.deepEqual(await downloadReleaseSource(source, wait), contents);
  assert.deepEqual(events, ["fetch", 5_000, "fetch", 12_000, "fetch", 25_000, "fetch"]);
});

test("stops after three retries when the source keeps returning HTTP 429", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 429 }));
  const waits = [];
  const wait = async (ms) => { waits.push(ms); };

  await assert.rejects(downloadReleaseSource(source, wait), /HTTP 429/);
  assert.equal(fetch.mock.callCount(), 4);
  assert.deepEqual(waits, [5_000, 10_000, 20_000]);
});

test("stops when Retry-After exceeds the release wait limit", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    new Response(null, { status: 429, headers: { "Retry-After": "180" } }));

  await assert.rejects(downloadReleaseSource(source, assert.fail), /Retry-After exceeds 120 seconds/);
  assert.equal(fetch.mock.callCount(), 1);
});

test("fails on a missing archive or mismatched checksum without retrying", async (t) => {
  const responses = [new Response(null, { status: 404 }), new Response("Different archive")];
  const fetch = t.mock.method(globalThis, "fetch", async () => responses.shift());

  await assert.rejects(downloadReleaseSource(source, assert.fail), /HTTP 404/);
  assert.equal(fetch.mock.callCount(), 1);
  await assert.rejects(downloadReleaseSource(source, assert.fail), /checksum does not match/);
  assert.equal(fetch.mock.callCount(), 2);
});

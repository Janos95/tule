// Run with node --test control/test/saved-view.mjs. Exercise the socket
// messages from the Project object and the browser's authenticated reads.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { snapshotReader } from "../../web/src/snapshot.js";

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL("../src/project.ts", import.meta.url))],
  bundle: true, write: false, format: "esm",
  plugins: [{ name: "local-do", setup(b) {
    b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: "workers", namespace: "mock" }));
    b.onLoad({ filter: /.*/, namespace: "mock" }, () => ({ contents: "export class DurableObject {}" }));
  } }],
});
const { Project } = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const digest = (text) => createHash("sha256").update(text).digest("hex");
const path = "outputs/drawer/output.json";
const hash = digest("motion").slice(0, 32);
const snapshot = "saved-0001";

function fixture() {
  const project = Object.create(Project.prototype);
  project.state = { machines: { left: { snapshot }, right: { snapshot: "saved-0002" } } };
  project.ctx = { getTags: () => ["view"], getWebSockets: () => [] };
  project.sendCached = async () => false;
  const messages = [];
  const ws = { send: (s) => messages.push(JSON.parse(s)), deserializeAttachment: () => ({ m: "left" }) };
  return {
    project,
    async send(msg) {
      await project.webSocketMessage(ws, JSON.stringify({ rid: 17, ...msg }));
      return messages.shift();
    },
  };
}

test("a stopped copy names its own autosave only for indexed reads and mesh misses", async () => {
  const { project, send } = fixture();
  const read = { t: "req", op: "read", args: { path, hash } };
  const mesh = { t: "mesh", path: "outputs/model/panel.step", hash, v: 2 };
  assert.equal((await send(read)).snapshot, snapshot);
  assert.equal((await send(mesh)).snapshot, snapshot);
  assert.equal((await send({ ...read, op: "write" })).snapshot, undefined);
  assert.equal((await send({ ...read, args: { path } })).snapshot, undefined);
  assert.equal((await send({ ...mesh, hash: "invalid" })).snapshot, undefined);
  project.sendCached = async () => true;
  assert.equal(await send(mesh), undefined);
  assert.equal(await send({ ...read, args: { path: "outputs/instances/grid.npy", hash } }), undefined);
});

test("a running machine still handles reads", async () => {
  const { project, send } = fixture();
  let called;
  project.agent = () => ({ send: (s) => { called = JSON.parse(s); } });
  project.relay = () => 3;
  project.touch = () => {};
  assert.equal(await send({ t: "req", op: "read", args: { path, hash } }), undefined);
  assert.deepEqual(called, { t: "req", rid: 3, op: "read", args: { path, hash } });
});

test("motion frames and drawings read their own bytes and share one manifest", async () => {
  const pdf = "outputs/drawings/side/side.pdf";
  const data = new Map(["mot", "ion", "%PDF"].map((text) => [digest(text), text]));
  const files = { [path]: { s: 6, h: [digest("mot"), digest("ion")] }, [pdf]: { s: 4, h: [digest("%PDF")] } };
  let manifests = 0;
  const load = snapshotReader(async (url) => {
    assert(url.startsWith("/api/projects/cabinet/"));
    if (url.endsWith("/snapshots/" + snapshot)) {
      manifests++;
      return Response.json({ files });
    }
    const text = data.get(url.split("/").at(-1));
    assert(text);
    return new Response(text);
  }, "cabinet");
  const [a, b] = await Promise.all([load(snapshot, { path, hash }), load(snapshot, { path: pdf, hash: digest("%PDF").slice(0, 32) })]);
  assert.equal(Buffer.from(a).toString(), "motion");
  assert.equal(Buffer.from(b).toString(), "%PDF");
  assert.equal(Buffer.from(await load(snapshot, { path, hash, max: 3 })).toString(), "mot");
  assert.equal(manifests, 1);
  await assert.rejects(load(snapshot, { path, hash: digest("changed").slice(0, 32) }), /changed/);
  await assert.rejects(load(snapshot, { path: "outputs/absent", hash }), /unavailable/);
});

test("invalid paths and unauthenticated sessions do not get saved bytes", async () => {
  let calls = 0;
  const read = snapshotReader(async () => { calls++; throw new Error("sign in"); }, "cabinet");
  for (const name of ["src/file.py", "outputs/../src/file.py", "outputs//file.step"])
    await assert.rejects(read(snapshot, { path: name, hash }), /invalid/);
  await assert.rejects(read("../other", { path, hash }), /invalid/);
  assert.equal(calls, 0);
  await assert.rejects(read(snapshot, { path, hash }), /sign in/);
  await assert.rejects(read(snapshot, { path, hash }), /sign in/);
  assert.equal(calls, 2);
});

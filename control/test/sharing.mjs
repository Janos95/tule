// Exercise the actual MCP methods, REST routes and durable object queries
// against an in-memory database and bucket. No user content is shared.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const { outputFiles } = await build({
  stdin: {
    contents: readFileSync(new URL("../src/index.ts", import.meta.url), "utf8") + "\nexport { mcp, userApi, shareRoute };",
    resolveDir: fileURLToPath(new URL("../src/", import.meta.url)), loader: "ts",
  },
  bundle: true, write: false, format: "esm", loader: { ".css": "text" },
  plugins: [{ name: "local-do", setup(b) {
    b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: "workers", namespace: "mock" }));
    b.onLoad({ filter: /.*/, namespace: "mock" }, () => ({ contents: "export class DurableObject {} export class WorkerEntrypoint {}" }));
  } }],
});
const { default: worker, Accounts, Project, mcp, userApi, shareRoute } = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const origin = "https://tule.test";
const image = "work/cover/preview.png";
const png = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10, 0, 1).buffer;

function fixture(t, owner = "owner") {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const sql = { exec(q, ...args) {
    if (/^\s*(CREATE|ALTER)/.test(q)) return db.exec(q);
    const stmt = db.prepare(q);
    if (/^\s*SELECT/.test(q)) return { toArray: () => stmt.all(...args) };
    return { rowsWritten: stmt.run(...args).changes };
  } };
  const a = new Accounts({ storage: { sql } }, {});
  a.env = {};
  for (const id of [owner, "stranger"]) sql.exec("INSERT INTO users (id,created,email,guest) VALUES (?,?,?,?)", id, 1, id + "@example.org", +(id === "guest"));
  const ref = a.createProject(owner, "part");
  const p = Object.create(Project.prototype);
  const slot = { id: "cloud", snapshot: "snap-001" };
  p.state = { machines: { cloud: slot } };
  p.ctx = { getWebSockets: () => [], storage: { get: async () => ({at: 1234}) } };
  const data = { name: "part", files: [{ path: "outputs/part/plate.stl", hash: "a".repeat(32) }, {path: "absent"}],
    build: { state: "ok", log: "private log", script: "src/part.py" } };
  p.outputs = new Map([["cloud", [data]]]);
  const path = "projects/" + ref.id + "/";
  const store = new Map([
    [path + "snapshots/snap-001.json", JSON.stringify({ files: {
      "outputs/part/plate.stl": {s: 8, h:["model"]}, [image]: {s: png.byteLength, h:["start", "end"]},
      "src/part.py": {s: 8, h:["private"]},
    } })],
    [path + "blobs/start", png.slice(0, 5)], [path + "blobs/end", png.slice(5)],
    [path + "blobs/model", "geometry"],
  ]);
  const bucket = {
    async get(k) {
      const v = store.get(k);
      return v == null ? null : { body: v, size: v.byteLength ?? v.length, json: async () => JSON.parse(v), arrayBuffer: async () => v };
    },
    async put(k, v) { store.set(k, v); },
    async delete(keys) { for (const k of [keys].flat()) store.delete(k); },
  };
  const env = { PUBLIC_URL: origin, WORKSPACES: bucket, ACCOUNTS: {getByName: () => a}, PROJECT: {getByName: () => p} };
  const rpc = async (method, params = {}, id = owner) => {
    const request = new Request(origin + "/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", method, params, id: 1 }) });
    return (await (await mcp(request, env, id)).json()).result;
  };
  const invoke = async (name, args, user) => {
    const r = await rpc("tools/call", {name, arguments: {project: "part", ...args}}, user);
    const out = JSON.parse(r.content[0].text);
    assert.equal(!!r.isError, !!out.error);
    return out;
  };
  const share = (action, args = {}, id) => invoke("share", {action, ...args}, id);
  const status = () => invoke("info", {what: "share"});
  const rest = async (method, body, suffix = "") => {
    const url = new URL(origin + "/api/projects/part/share" + suffix);
    const req = new Request(url, { method, body: body instanceof ArrayBuffer ? body : JSON.stringify(body) });
    return userApi(req, env, url, a.user(owner), origin);
  };
  const visit = async (link, file) => {
    const token = link.split("/").pop();
    const url = new URL(origin + "/api/share/" + token);
    if (file) url.searchParams.set("path", file);
    return shareRoute(new Request(url), env, token, file ? "/file" : "", url);
  };
  return { env, a, p, rpc, share, status, rest, visit, store, bucket, path, slot };
}

test("sharing is discoverable, works on a stopped copy and survives retries across clients", async (t) => {
  const { rpc, status, share, rest, visit, p } = fixture(t);
  const { tools } = await rpc("tools/list");
  const tool = tools.find((x) => x.name === "share");
  assert.deepEqual(tool.inputSchema.properties.action.enum, ["create", "update", "preview", "revoke"]);
  assert.equal(tool.annotations.openWorldHint, true);
  assert.equal(tool.annotations.readOnlyHint, false);
  assert.ok(tools.find((x) => x.name === "info").inputSchema.properties.what.enum.includes("share"));
  assert.deepEqual(await status(), {shared: false});
  assert.ok((await share("update")).error);
  assert.ok((await share("create", {machine:"missing"})).error);
  assert.equal((await status()).shared, false);
  const initial = await share("create", {machine:"cpu-1"});
  assert.equal(initial.machine, "cloud");
  assert.equal(initial.at, 1234);
  assert.ok(initial.url.startsWith(origin + "/s/tules_"));
  assert.equal((await status()).url, initial.url);
  assert.equal((await (await rest("GET")).json()).url, initial.url);
  assert.equal((await share("create")).reused, true);
  assert.equal((await (await rest("POST", {action:"create"})).json()).url, initial.url);
  p.outputs.get("cloud")[0].name = "new revision";
  const out = await (await visit(initial.url)).json();
  assert.equal(out.outputs[0].name, "part");
  assert.equal(out.outputs[0].files.length, 1);
  assert.equal(out.outputs[0].build, undefined);
  assert.equal((await visit(initial.url, "src/part.py")).status, 403);
  assert.equal(await (await visit(initial.url, "outputs/part/plate.stl")).text(), "geometry");
  const next = await share("update");
  assert.notEqual(next.url, initial.url);
  assert.equal((await visit(initial.url)).status, 404);
  assert.equal((await (await visit(next.url)).json()).outputs[0].name, "new revision");
  assert.equal((await share("revoke")).shared, false);
  assert.equal((await visit(next.url)).status, 404);
  assert.equal((await share("revoke")).shared, false);
});

test("preview uses only the published snapshot, or a validated PNG uploaded by the owner", async (t) => {
  const { rest, share, store, path, visit } = fixture(t);
  const link = await (await rest("POST", {})).json();
  for (const name of ["src/part.py", "work/../src/part.py", "work/missing.png"]) assert.ok((await share("preview", {path:name})).error);
  const key = path + "shares/" + link.url.split("/").pop() + ".png";
  assert.ok((await share("preview", {path:image})).preview.endsWith("/preview.png"));
  assert.deepEqual(store.get(key), png);
  assert.equal((await rest("PUT", new ArrayBuffer(10), "/preview")).status, 400);
  assert.equal((await rest("PUT", png, "/preview")).status, 200);
  const fresh = await (await rest("POST", {})).json();
  assert.equal(store.has(key), false);
  assert.equal((await visit(link.url)).status, 404);
  assert.equal((await visit(fresh.url)).status, 200);
  assert.equal((await rest("DELETE")).status, 200);
  assert.equal((await visit(fresh.url)).status, 404);
});

test("failed publication leaves the previous link in place and concurrent revocation wins", async (t) => {
  const { share, status, visit, slot, bucket, store } = fixture(t);
  const { url } = await share("create");
  slot.snapshot = "missing";
  assert.ok((await share("update")).error);
  slot.snapshot = "snap-001";
  bucket.put = async () => { throw new Error("upload interrupted"); };
  assert.match((await share("update")).error, /upload interrupted/);
  assert.equal((await status()).url, url);
  assert.equal((await visit(url)).status, 200);
  bucket.put = async (k, v) => { store.set(k, v); await share("revoke"); };
  assert.match((await share("update")).error, /sharing changed/);
  assert.equal((await status()).shared, false);
  assert.equal([...store.keys()].some(k => k.includes("/shares/")), false);
});

test("a live machine autosaves once and a warmup failure has no effect on access", async (t) => {
  const { p, share, slot, visit } = fixture(t);
  let saves = 0;
  slot.readyAt = 1;
  p.agent = () => ({});
  p.ask = async (id, req) => { assert.equal(id, "cloud"); assert.equal(req.t, "snapshot"); saves++; return {snapshot:"snap-001"}; };
  p.warmMeshes = async () => { throw new Error("stopped"); };
  const { url } = await share("create");
  assert.equal((await share("create")).url, url);
  assert.equal((await visit(url)).status, 200);
  assert.equal(saves, 1);
});

test("no sharing for guests, support accounts, a different owner or invalid arguments", async (t) => {
  for (const id of ["guest", "u_support"]) {
    const {share, rest} = fixture(t, id);
    assert.match((await share("create")).error, /cannot share/);
    assert.equal((await rest("POST", {})).status, 403);
  }
  const {share, status} = fixture(t);
  assert.ok((await share("create", {}, "stranger")).error);
  assert.ok((await share("create", {output:"public-part-only"})).error);
  for (const [action, args] of [["publish", {}], ["create", {machine:null}], ["create", {path:image}], ["create", {project:"../x"}], [null, {}]]) {
    assert.ok((await share(action, args)).error);
  }
  assert.equal((await status()).shared, false);
});

test("the installed connector's earlier domain and the canonical one validate the same API key", async (t) => {
  const { env, a } = fixture(t);
  const { key } = await a.createApiKey("owner", "in memory only");
  const list = (base, value) => worker.fetch(new Request(base + "/mcp", {
    method: "POST", headers: {Authorization: "Bearer " + value, "Content-Type": "application/json"},
    body: JSON.stringify({jsonrpc:"2.0", id:44, method:"tools/list", params:{}}),
  }), env, {waitUntil() {}});
  for (const base of [origin, "https://tule.janosmeny.com"]) {
    const valid = await list(base, key);
    assert.equal(valid.status, 200);
    assert.ok((await valid.json()).result.tools.some(t => t.name === "share"));
    assert.equal((await list(base, "tule_invalid")).status, 401);
  }
});

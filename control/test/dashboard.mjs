// Run with node --test control/test/dashboard.mjs. Use the actual accounts schema,
// queries and page with SQLite in memory, without a Cloudflare account or user data.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const { outputFiles } = await build({
  stdin: {
    contents: 'export { Accounts } from "./accounts"; export { adminPage } from "./pages";',
    resolveDir: fileURLToPath(new URL("../src/", import.meta.url)),
  },
  bundle: true, write: false, format: "esm", loader: { ".css": "text" },
  plugins: [{ name: "local-do", setup(b) {
    b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: "workers", namespace: "mock" }));
    b.onLoad({ filter: /.*/, namespace: "mock" }, () => ({ contents: "export class DurableObject {}" }));
  } }],
});
const { Accounts, adminPage } = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const admin = { id: "admin", email: "test@example.org" };
const now = Date.parse("2026-12-12T16:00:00Z");
const start = Date.parse("2026-12-06T00:00:00Z");

function fixture(t) {
  t.mock.method(Date, "now", () => now);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const sql = { exec(q, ...args) {
    if (/^\s*(CREATE|ALTER)/.test(q)) return db.exec(q);
    const stmt = db.prepare(q);
    if (/^\s*SELECT/.test(q)) return { toArray: () => stmt.all(...args) };
    return { rowsWritten: stmt.run(...args).changes };
  } };
  const a = new Accounts({ storage: { sql } }, {});
  const add = (id, created, guest = 0) =>
    sql.exec("INSERT INTO users (id,created,email,guest) VALUES (?,?,?,?)", id, created, id + "@example.org", guest);
  const metrics = () => a.metrics(["u_dev", "u_support", admin.id]);
  return { a, add, metrics, sql };
}

test("unrelated traffic counts never become conversion percentages", async (t) => {
  const { a, metrics, sql } = fixture(t);
  a.count("welcome_views", 61);
  a.count("share_clicks", 8);
  sql.exec("INSERT INTO metrics_day VALUES ('2026-12-05','welcome_views',99),('2026-12-06','copy_cli',2)");
  const m = metrics();
  assert.equal(m.today.copyCli, 0);
  assert.equal(m.funnel.copyCli, 2);
  assert.equal(m.funnel.welcomeViews, 61);
  const html = await adminPage(admin, m).text();
  assert.match(html, /Setup page views<\/td><td class="r">61<\/td><td class="r">61/);
  assert.doesNotMatch(html, /Of previous|763%|NaN|Infinity|0% of accounts/);
  assert.match(html, /No accounts/);
});

test("only connections among new accounts contribute to the seven-day rate", async (t) => {
  const { a, add, metrics, sql } = fixture(t);
  for (const id of ["admin", "old", "older", "new", "new2"]) {
    add(id, id.startsWith("old") ? start - 1 : start);
    if (id !== "new2") a.agentConnected(id);
    sql.exec("INSERT INTO projects VALUES (?,?,?,?)", id, id, id, id.startsWith("old") ? start - 1 : start);
    sql.exec("INSERT INTO shares VALUES (?,?,?)", id, id, now);
  }
  sql.exec("INSERT INTO active_day VALUES ('2026-12-11','new')");
  const m = metrics();
  assert.deepEqual(m.people, { total: 4, week: 2, agents: 3, agentsWeek: 3, newConnected: 1 });
  assert.deepEqual(m.projects, { total: 4, week: 2 });
  assert.equal(m.machines.shares, 4);
  assert.equal(m.active.month, 3);
  assert.equal(m.days.reduce((n, d) => n + d.active, 0), 4);
  const html = await adminPage(admin, m).text();
  assert.match(html, /1 of 2 \(50%\)/);
  assert.match(html, /75% of accounts/);
  assert.match(html, /3 distinct in 30 days/);
});

test("connecting as a guest and then signing in preserves one connection", async (t) => {
  const { a, add, metrics } = fixture(t);
  add("visitor", now, 1);
  add("person", now);
  a.agentConnected("visitor");
  await a.mergeGuest("visitor", "person");
  assert.equal(metrics().people.newConnected, 1);
  a.agentConnected("visitor");
  assert.equal(metrics().active.day, 1);
  assert.equal(metrics().today.agents, 1);
  assert.equal(metrics().guests.converted, 1);
});

test("compute totals add up before rounding", async (t) => {
  const { sql, metrics } = fixture(t);
  sql.exec("INSERT INTO metrics_day VALUES ('2026-12-10','cpu_s',144),('2026-12-11','cpu_s',144)");
  const html = await adminPage(admin, metrics()).text();
  assert.match(html, /0.1 h in 30 days/);
});

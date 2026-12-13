// The one Accounts Durable Object ("global"): users, browser sessions, API
// keys (the CLI's and the MCP connector's credential), device codes for
// `tule login`, SSH keys, projects (name -> project id per user), the RunPod
// connection (key encrypted with ENCRYPTION_KEY) and usage per month.
//
// Guests: a first visit without an account makes a guest user (no Google
// identity, `guest` = 1) so people can try Tule before signing in. Guests have
// tight limits (GUEST_* vars: projects, machine minutes per day, machines
// running at once site-wide) and are deleted, with their projects, a day
// (GUEST_DAYS) after their last visit; signing in with Google moves a guest's
// projects to the account.
//
// Secrets (session tokens, API keys, device codes) are stored as SHA-256
// hashes only. Project ids ("p_" + random) name the Project Durable Objects;
// users address projects by name.
import { DurableObject } from "cloudflare:workers";
import { sha256hex } from "./util";

// agent: the account has connected via the CLI or MCP (the pages stop offering setup)
export type User = { id: string; email: string; name: string; guest?: boolean; agent?: boolean };
export type ProjectRef = { id: string; name: string; created: number };
type Result = Record<string, unknown>;

const SESSION_DAYS = 30;
export const SUPPORT_ID = "u_support";
const SUPPORT_KEY_DAYS = 90;
export const SUPPORT_COPY_DAYS = 14;
const SUPPORT_SESSION_DAYS = 0.5;
const DEVICE_MINUTES = 10;
const HOST_KEY_MINUTES = 60;
const LOGIN_MINUTES = 10;

export const rand = (bytes = 24) =>
  btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(bytes)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const month = (t = Date.now()) => new Date(t).toISOString().slice(0, 7);
const day = (t = Date.now()) => new Date(t).toISOString().slice(0, 10);

/** A short code a person types: 8 letters without look-alikes, shown as ABCD-EFGH. */
function userCode(): string {
  const A = "BCDFGHJKLMNPQRSTVWXZ";
  const b = crypto.getRandomValues(new Uint8Array(8));
  const s = [...b].map((x) => A[x % A.length]).join("");
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

async function aesKey(secret: string): Promise<CryptoKey> {
  const raw = Uint8Array.from(atob(secret), (c) => c.charCodeAt(0));
  if (raw.length !== 32) throw new Error("ENCRYPTION_KEY must be 32 bytes, base64");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export class Accounts extends DurableObject<Env> {
  sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, google_sub TEXT UNIQUE, email TEXT, name TEXT, created INTEGER);
      CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, user_id TEXT, created INTEGER, expires INTEGER);
      CREATE TABLE IF NOT EXISTS logins (state TEXT PRIMARY KEY, verifier TEXT, next TEXT, expires INTEGER);
      CREATE TABLE IF NOT EXISTS api_keys (hash TEXT PRIMARY KEY, id TEXT UNIQUE, user_id TEXT, name TEXT, prefix TEXT, created INTEGER, last_used INTEGER);
      CREATE TABLE IF NOT EXISTS devices (hash TEXT PRIMARY KEY, user_code TEXT UNIQUE, client TEXT, expires INTEGER, user_id TEXT);
      CREATE TABLE IF NOT EXISTS ssh_keys (id TEXT PRIMARY KEY, user_id TEXT, key TEXT, name TEXT, created INTEGER, UNIQUE(user_id, key));
      CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, user_id TEXT, name TEXT, created INTEGER, UNIQUE(user_id, name));
      CREATE TABLE IF NOT EXISTS runpod (user_id TEXT PRIMARY KEY, iv TEXT, ct TEXT, updated INTEGER);
      CREATE TABLE IF NOT EXISTS usage (user_id TEXT, month TEXT, kind TEXT, seconds REAL, cost REAL, PRIMARY KEY (user_id, month, kind));
      CREATE TABLE IF NOT EXISTS usage_day (user_id TEXT, day TEXT, seconds REAL, PRIMARY KEY (user_id, day));
      CREATE TABLE IF NOT EXISTS guest_ips (ip TEXT, day TEXT, n INTEGER, PRIMARY KEY (ip, day));
      CREATE TABLE IF NOT EXISTS running (project_id TEXT PRIMARY KEY, user_id TEXT, guest INTEGER, since INTEGER);
      CREATE TABLE IF NOT EXISTS hosts (id TEXT PRIMARY KEY, user_id TEXT, name TEXT, token_hash TEXT UNIQUE, created INTEGER, specs TEXT, UNIQUE(user_id, name));
      CREATE TABLE IF NOT EXISTS host_keys (hash TEXT PRIMARY KEY, user_id TEXT, expires INTEGER);
      CREATE TABLE IF NOT EXISTS shares (token TEXT PRIMARY KEY, project_id TEXT UNIQUE, created INTEGER);
      CREATE TABLE IF NOT EXISTS admin_log (at INTEGER, actor TEXT, action TEXT, owner TEXT, project TEXT, detail TEXT);
      CREATE TABLE IF NOT EXISTS pairings (hash TEXT PRIMARY KEY, code TEXT UNIQUE, next TEXT, expires INTEGER, user_id TEXT);
      CREATE TABLE IF NOT EXISTS merged (guest_id TEXT PRIMARY KEY, user_id TEXT, at INTEGER);
      CREATE TABLE IF NOT EXISTS metrics_day (day TEXT, key TEXT, n REAL, PRIMARY KEY (day, key));
      CREATE TABLE IF NOT EXISTS active_day (day TEXT, user_id TEXT, PRIMARY KEY (day, user_id));
      CREATE TABLE IF NOT EXISTS admin_copies (project_id TEXT PRIMARY KEY, user_id TEXT, name TEXT, source_id TEXT, snapshot TEXT, created INTEGER, expires INTEGER);
    `);
    // columns added after the first deploy
    for (const [table, col] of [["users", "guest INTEGER DEFAULT 0"], ["users", "last_seen INTEGER"], ["users", "agent_seen INTEGER"], ["devices", "kind TEXT"], ["devices", "host_name TEXT"], ["api_keys", "expires INTEGER"]]) {
      try {
        this.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${col}`);
      } catch {
        // already there
      }
    }
  }

  one<T>(q: string, ...args: unknown[]): T | undefined {
    return this.sql.exec(q, ...args).toArray()[0] as T | undefined;
  }

  all<T>(q: string, ...args: unknown[]): T[] {
    return this.sql.exec(q, ...args).toArray() as T[];
  }

  /** Adds to a daily count for the admin dashboard: guests, signups, agents, projects, guest_projects, cpu_s, gpu_s,
   * share_views (a view-only link opened), share_clicks (its "Make your own"); the way to a connected agent: welcome_views
   * (a projects page with the welcome steps), add_claude / add_chatgpt / copy_mcp / copy_prompt / copy_cli (their buttons), connect_views (the
   * connect page), connect_guests (Try without an account there), connect_allows (Allow). */
  count(key: string, n = 1) {
    this.sql.exec("INSERT INTO metrics_day VALUES (?, ?, ?) ON CONFLICT (day, key) DO UPDATE SET n = n + excluded.n", day(), key, n);
  }

  private seenToday = new Set<string>();

  /** A signed-in account used Tule today (a page, the CLI, the connector): once a day per account. */
  private active(u: User | null): User | null {
    const k = u && !u.guest ? `${day()} ${u.id}` : "";
    if (k && !this.seenToday.has(k)) {
      this.seenToday.add(k);
      this.sql.exec("INSERT OR IGNORE INTO active_day VALUES (?, ?)", day(), u!.id);
    }
    return u;
  }

  // ------------------------------------------------------------ users and sessions

  /** A Google account signs in: the user, created on first sign-in. */
  async googleUser(sub: string, email: string, name: string): Promise<User> {
    const u = this.one<User>("SELECT id, email, name FROM users WHERE google_sub = ?", sub);
    if (u) {
      this.sql.exec("UPDATE users SET email = ?, name = ? WHERE id = ?", email, name, u.id);
      return { ...u, email, name };
    }
    const id = `u_${rand(12)}`;
    this.sql.exec("INSERT INTO users (id, google_sub, email, name, created) VALUES (?, ?, ?, ?, ?)", id, sub, email, name, Date.now());
    this.count("signups");
    return { id, email, name };
  }

  user(id: string): User | null {
    const u = this.one<{ id: string; email: string | null; name: string | null; guest: number; agent_seen: number | null }>(
      "SELECT id, email, name, guest, agent_seen FROM users WHERE id = ?", id);
    if (u) return { id: u.id, email: u.email ?? "guest", name: u.name ?? "Guest", ...(u.guest ? { guest: true } : {}), ...(u.agent_seen ? { agent: true } : {}) };
    // a guest who signed in since: the account it became (a connector approved as that guest keeps working)
    const m = this.one<{ user_id: string }>("SELECT user_id FROM merged WHERE guest_id = ?", id);
    return m && m.user_id !== id ? this.user(m.user_id) : null;
  }

  /** OAuth may still name a guest who has since signed in. */
  agentUser(userId: string) {
    return this.active(this.user(userId));
  }

  /** First CLI sign-in or MCP initialization. */
  agentConnected(userId: string) {
    const user = this.agentUser(userId);
    if (user && !user.agent && this.sql.exec("UPDATE users SET agent_seen = ? WHERE id = ? AND agent_seen IS NULL", Date.now(), user.id).rowsWritten)
      this.count("agents");
  }

  // ------------------------------------------------------------ guests

  limits() {
    const n = (v: string | undefined, d: number) => (Number.isFinite(Number(v)) && v !== "" && v != null ? Number(v) : d);
    return {
      projects: n(this.env.GUEST_PROJECTS, 1),
      minutesPerDay: n(this.env.GUEST_MINUTES_DAY, 30),
      machines: n(this.env.GUEST_MACHINES, 2),
      days: n(this.env.GUEST_DAYS, 1),
      perIpPerDay: 5,
    };
  }

  /** A new guest for a first visit, or why not (too many from this address today). */
  async createGuest(ip: string): Promise<{ user: User; session: string } | { error: string }> {
    const d = day();
    const seen = this.one<{ n: number }>("SELECT n FROM guest_ips WHERE ip = ? AND day = ?", ip, d)?.n ?? 0;
    if (seen >= this.limits().perIpPerDay) return { error: "too many guest sessions from your network today; sign in instead" };
    this.sql.exec("INSERT INTO guest_ips VALUES (?, ?, 1) ON CONFLICT (ip, day) DO UPDATE SET n = n + 1", ip, d);
    this.sql.exec("DELETE FROM guest_ips WHERE day < ?", d);
    const id = `u_g${rand(12)}`;
    this.sql.exec("INSERT INTO users (id, google_sub, email, name, created, guest, last_seen) VALUES (?, NULL, NULL, NULL, ?, 1, ?)", id, Date.now(), Date.now());
    this.count("guests");
    // not a new alarm per guest: with one arriving every hour the sweep would never run
    if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + 3_600_000);
    return { user: { id, email: "guest", name: "Guest", guest: true }, session: await this.createSession(id) };
  }

  /** A guest was here: their projects live on (at most once an hour). */
  seen(userId: string) {
    this.sql.exec("UPDATE users SET last_seen = ? WHERE id = ? AND guest = 1 AND (last_seen IS NULL OR last_seen < ?)", Date.now(), userId, Date.now() - 3_600_000);
  }

  /** A machine may start: guests within their minutes and the site-wide guest machine count. Records it as running. */
  machineStart(projectId: string, userId: string): { error?: string; hint?: string } {
    const u = this.user(userId);
    if (u?.guest) {
      const L = this.limits();
      const used = this.one<{ seconds: number }>("SELECT seconds FROM usage_day WHERE user_id = ? AND day = ?", userId, day())?.seconds ?? 0;
      if (used >= L.minutesPerDay * 60)
        return { error: `today's guest machine time is used up (${L.minutesPerDay} minutes)`, hint: "sign in to keep working, or come back tomorrow" };
      const others = this.one<{ n: number }>("SELECT COUNT(*) AS n FROM running WHERE guest = 1 AND project_id != ?", projectId)?.n ?? 0;
      if (others >= L.machines) return { error: "all guest machines are busy right now", hint: "sign in, or try again in a few minutes" };
    }
    this.sql.exec("INSERT OR REPLACE INTO running VALUES (?, ?, ?, ?)", projectId, userId, u?.guest ? 1 : 0, Date.now());
    return {};
  }

  machineStopped(projectId: string) {
    this.sql.exec("DELETE FROM running WHERE project_id = ?", projectId);
  }

  /** A guest machine still within today's minutes? (the Project object asks while it runs) */
  guestTimeLeft(userId: string): number {
    const u = this.user(userId);
    if (!u?.guest) return Infinity;
    const used = this.one<{ seconds: number }>("SELECT seconds FROM usage_day WHERE user_id = ? AND day = ?", userId, day())?.seconds ?? 0;
    return this.limits().minutesPerDay * 60 - used;
  }

  /** Signing in from a guest session: the guest's projects and keys move to the account. */
  async mergeGuest(guestId: string, userId: string): Promise<number> {
    const g = this.user(guestId);
    if (!g?.guest || guestId === userId) return 0;
    const moved = this.projects(guestId);
    for (const p of moved) {
      let name = p.name;
      for (let i = 2; this.project(userId, name); i++) name = `${p.name}-${i}`;
      this.sql.exec("UPDATE projects SET user_id = ?, name = ? WHERE id = ?", userId, name, p.id);
      await (this.env.PROJECT.getByName(p.id) as unknown as { adopt(owner: string, name: string): Promise<void> }).adopt(userId, name);
    }
    // the same month (or day) on both: added together, not dropped
    this.sql.exec(
      "INSERT INTO usage (user_id, month, kind, seconds, cost) SELECT ?, month, kind, seconds, cost FROM usage WHERE user_id = ? " +
        "ON CONFLICT (user_id, month, kind) DO UPDATE SET seconds = seconds + excluded.seconds, cost = cost + excluded.cost",
      userId, guestId,
    );
    this.sql.exec(
      "INSERT INTO usage_day (user_id, day, seconds) SELECT ?, day, seconds FROM usage_day WHERE user_id = ? " +
        "ON CONFLICT (user_id, day) DO UPDATE SET seconds = seconds + excluded.seconds",
      userId, guestId,
    );
    this.sql.exec("DELETE FROM usage WHERE user_id = ?", guestId);
    this.sql.exec("DELETE FROM usage_day WHERE user_id = ?", guestId);
    for (const t of ["api_keys", "ssh_keys", "running"]) {
      try {
        this.sql.exec(`UPDATE OR IGNORE ${t} SET user_id = ? WHERE user_id = ?`, userId, guestId);
      } catch {
        // a primary-key clash (the same SSH key twice): the account's row stays
      }
    }
    this.sql.exec("UPDATE running SET guest = 0 WHERE user_id = ?", userId); // its machines are an account's now
    // The connection moves with the guest's keys. It was already counted at first use.
    if (this.user(guestId)?.agent)
      this.sql.exec("UPDATE users SET agent_seen = ? WHERE id = ? AND agent_seen IS NULL", Date.now(), userId);
    this.deleteUser(guestId);
    this.sql.exec("INSERT OR REPLACE INTO merged VALUES (?, ?, ?)", guestId, userId, Date.now());
    return moved.length;
  }

  deleteUser(id: string) {
    this.sql.exec("DELETE FROM shares WHERE project_id IN (SELECT id FROM projects WHERE user_id = ?)", id);
    this.sql.exec("DELETE FROM merged WHERE user_id = ? OR guest_id = ?", id, id);
    for (const t of ["admin_copies", "host_keys", "pairings"]) this.sql.exec(`DELETE FROM ${t} WHERE user_id = ?`, id);
    for (const t of ["sessions", "api_keys", "devices", "ssh_keys", "projects", "runpod", "usage", "usage_day", "running", "hosts"]) this.sql.exec(`DELETE FROM ${t} WHERE user_id = ?`, id);
    this.sql.exec("DELETE FROM users WHERE id = ?", id);
  }

  /** Every account, for the admin listing. */
  allUsers() {
    return this.all<{ id: string; email: string | null; guest: number; created: number; projects: number; hosts: number }>(
      `SELECT u.id, u.email, u.guest, u.created,
         (SELECT COUNT(*) FROM projects p WHERE p.user_id = u.id) AS projects,
         (SELECT COUNT(*) FROM hosts h WHERE h.user_id = u.id) AS hosts
       FROM users u ORDER BY u.created`,
    ).map((u) => ({ ...u, email: u.email ?? "guest", guest: !!u.guest, created: new Date(u.created).toISOString() }));
  }

  /** Delete an account for good: its projects (machines stopped, snapshots deleted), then everything else it owns. */
  async removeAccount(id: string): Promise<{ projects: string[]; failed: string[] }> {
    const done: string[] = [];
    const failed: string[] = [];
    for (const p of this.projects(id)) {
      try {
        await (this.env.PROJECT.getByName(p.id) as unknown as { destroyProject(): Promise<unknown> }).destroyProject();
        done.push(p.name);
      } catch (e) {
        console.log(JSON.stringify({ event: "remove-account", project: p.id, error: String(e) }));
        failed.push(p.name);
      }
    }
    if (!failed.length) this.deleteUser(id);
    return { projects: done, failed };
  }

  async alarm() {
    await this.sweep();
  }

  /** Every hour: guests not seen for GUEST_DAYS lose their projects (machines stopped, snapshots deleted), then themselves. */
  async sweep(): Promise<number> {
    const cutoff = Date.now() - this.limits().days * 86_400_000;
    const old = this.all<{ id: string }>("SELECT id FROM users WHERE guest = 1 AND COALESCE(last_seen, created) < ? LIMIT 50", cutoff);
    for (const { id } of old) {
      let failed = false;
      for (const p of this.projects(id)) {
        try {
          await (this.env.PROJECT.getByName(p.id) as unknown as { destroyProject(): Promise<unknown> }).destroyProject();
        } catch (e) {
          console.log(JSON.stringify({ event: "guest-sweep", project: p.id, error: String(e) }));
          failed = true;
        }
      }
      if (!failed) this.deleteUser(id); // else the next sweep tries again: the rows are what finds its machines and files
    }
    // expired sign-ins, and daily guest minutes older than a week (only today's count limits anyone)
    this.sql.exec("DELETE FROM sessions WHERE expires < ?", Date.now());
    this.sql.exec("DELETE FROM usage_day WHERE day < ?", day(Date.now() - 7 * 86_400_000));
    // support copies past their days (the copy, its machines and files; the original is not touched)
    for (const c of this.all<{ project_id: string; user_id: string; name: string }>("SELECT project_id, user_id, name FROM admin_copies WHERE expires IS NOT NULL AND expires < ? LIMIT 20", Date.now())) {
      try {
        if (this.projectById(c.project_id)) await (this.env.PROJECT.getByName(c.project_id) as unknown as { destroyProject(): Promise<unknown> }).destroyProject();
        // by id: the copy may have been renamed since (and its old name taken by another project)
        this.sql.exec("DELETE FROM shares WHERE project_id = ?", c.project_id);
        this.sql.exec("DELETE FROM projects WHERE id = ?", c.project_id);
        this.sql.exec("DELETE FROM admin_copies WHERE project_id = ?", c.project_id);
        console.log(JSON.stringify({ event: "support-copy-expired", project: c.project_id }));
      } catch (e) {
        console.log(JSON.stringify({ event: "support-copy-expired", project: c.project_id, error: String(e) }));
      }
    }
    // running rows a crashed machine never cleared (guests cannot run longer than their minutes)
    this.sql.exec("DELETE FROM running WHERE guest = 1 AND since < ?", Date.now() - 2 * 3_600_000);
    if (old.length) console.log(JSON.stringify({ event: "guest-sweep", deleted: old.length }));
    const any = this.one<{ n: number }>("SELECT COUNT(*) AS n FROM users WHERE guest = 1")?.n ?? 0;
    const copies = this.one<{ n: number }>("SELECT COUNT(*) AS n FROM admin_copies WHERE expires IS NOT NULL")?.n ?? 0;
    if (any || copies) await this.ctx.storage.setAlarm(Date.now() + 3_600_000);
    return old.length;
  }

  // ------------------------------------------------------------ admin: support access

  /** The support account: not a person (no Google sign-in). Its key, on a dev machine, lets an agent copy
      any project into this account to debug it; it cannot touch the original, other accounts or anyone's machines. */
  supportUser(): User {
    const u = this.user(SUPPORT_ID);
    if (u) return u;
    this.sql.exec("INSERT INTO users (id, google_sub, email, name, created) VALUES (?, NULL, 'support@tule.local', 'Support', ?)", SUPPORT_ID, Date.now());
    return { id: SUPPORT_ID, email: "support@tule.local", name: "Support" };
  }

  /** A new key for the support account, valid SUPPORT_KEY_DAYS; the old ones stop working. */
  async supportKey(): Promise<{ key: string; expires: number }> {
    this.supportUser();
    this.sql.exec("DELETE FROM api_keys WHERE user_id = ?", SUPPORT_ID);
    const expires = Date.now() + SUPPORT_KEY_DAYS * 86_400_000;
    const { key } = await this.createApiKey(SUPPORT_ID, "support", expires);
    return { key, expires };
  }

  userByEmail(email: string): User | null {
    return this.one<User>("SELECT id, email, name FROM users WHERE email = ? AND guest = 0", email) ?? null;
  }

  /** Every account's projects (guests' too), newest first. */
  allProjects() {
    return this.all<{ id: string; name: string; created: number; owner: string | null; guest: number }>(
      "SELECT p.id, p.name, p.created, u.email AS owner, u.guest FROM projects p JOIN users u ON u.id = p.user_id ORDER BY p.created DESC",
    ).map((p) => ({ id: p.id, name: p.name, owner: p.guest ? `guest:${p.id}` : p.owner, created: new Date(p.created).toISOString() }));
  }

  /** The project with this id, and whose it is. */
  projectById(id: string): (ProjectRef & { userId: string }) | null {
    return this.one<ProjectRef & { userId: string }>("SELECT id, name, created, user_id AS userId FROM projects WHERE id = ?", id) ?? null;
  }

  /** What admins and the support account did: kept, never shown to the project's owner. */
  logAdmin(actor: string, action: string, owner: string, project: string, detail = "") {
    this.sql.exec("INSERT INTO admin_log VALUES (?, ?, ?, ?, ?, ?)", Date.now(), actor, action, owner, project, detail.slice(0, 500));
    console.log(JSON.stringify({ event: "admin", actor, action, owner, project, detail }));
  }

  adminLog(limit = 100) {
    return this.all<{ at: number; actor: string; action: string; owner: string; project: string; detail: string }>(
      "SELECT * FROM admin_log ORDER BY at DESC LIMIT ?", Math.min(Math.max(limit, 1), 1000),
    ).map((r) => ({ ...r, at: new Date(r.at).toISOString() }));
  }

  /** A copy being made (or made): `expires` for the support account's, which the sweep deletes. */
  async trackCopy(c: { projectId: string; userId: string; name: string; sourceId: string; snapshot: string; expires: number | null }) {
    this.sql.exec("INSERT OR REPLACE INTO admin_copies VALUES (?, ?, ?, ?, ?, ?, ?)", c.projectId, c.userId, c.name, c.sourceId, c.snapshot, Date.now(), c.expires);
    if (c.expires && !(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + 3_600_000);
  }

  copyOf(projectId: string) {
    return this.one<{ project_id: string; user_id: string; name: string; source_id: string; snapshot: string; expires: number | null }>(
      "SELECT * FROM admin_copies WHERE project_id = ?", projectId,
    ) ?? null;
  }

  /** The dev token's user (until accounts are the only way in). */
  devUser(): User {
    const u = this.user("u_dev");
    if (u) return u;
    this.sql.exec("INSERT INTO users (id, google_sub, email, name, created) VALUES ('u_dev', NULL, 'dev@tule.local', 'Dev token', ?)", Date.now());
    return { id: "u_dev", email: "dev@tule.local", name: "Dev token" };
  }

  async startLogin(next: string): Promise<{ state: string; verifier: string }> {
    const state = rand(24);
    const verifier = rand(48);
    this.sql.exec("DELETE FROM logins WHERE expires < ?", Date.now());
    this.sql.exec("INSERT INTO logins VALUES (?, ?, ?, ?)", state, verifier, next, Date.now() + LOGIN_MINUTES * 60_000);
    return { state, verifier };
  }

  finishLogin(state: string): { verifier: string; next: string } | null {
    const r = this.one<{ verifier: string; next: string; expires: number }>("SELECT verifier, next, expires FROM logins WHERE state = ?", state);
    this.sql.exec("DELETE FROM logins WHERE state = ?", state);
    return r && r.expires > Date.now() ? { verifier: r.verifier, next: r.next } : null;
  }

  async createSession(userId: string, days = SESSION_DAYS): Promise<string> {
    const token = `ts_${rand(32)}`;
    this.sql.exec("INSERT INTO sessions VALUES (?, ?, ?, ?)", await sha256hex(token), userId, Date.now(), Date.now() + days * 86_400_000);
    return token;
  }

  // ------------------------------------------------------------ browser pairing (an agent's browser, by its CLI)

  /** A code for /auth/agent to show; `secret` stays in that browser's cookie, so only it can take the session. */
  async pairStart(secret: string, next: string): Promise<{ code: string; expires: number }> {
    this.sql.exec("DELETE FROM pairings WHERE expires < ?", Date.now());
    const code = userCode();
    const expires = Date.now() + DEVICE_MINUTES * 60_000;
    this.sql.exec("INSERT INTO pairings VALUES (?, ?, ?, ?, NULL)", await sha256hex(secret), code, next, expires);
    return { code, expires };
  }

  /** The CLI approves the code it read in its browser: that browser is signed in as `userId`. */
  pairApprove(code: string, userId: string): boolean {
    return this.sql.exec("UPDATE pairings SET user_id = ? WHERE code = ? AND user_id IS NULL AND expires > ?", userId, code, Date.now()).rowsWritten > 0;
  }

  /** The browser's poll: once approved, a session (short for the support account) and where to go; the pairing is used up. */
  async pairTake(secret: string): Promise<{ state: "waiting" | "gone" } | { state: "ok"; session: string; days: number; next: string }> {
    const hash = await sha256hex(secret);
    const r = this.one<{ next: string; expires: number; user_id: string | null }>("SELECT next, expires, user_id FROM pairings WHERE hash = ?", hash);
    if (!r || r.expires < Date.now()) return { state: "gone" };
    if (!r.user_id) return { state: "waiting" };
    this.sql.exec("DELETE FROM pairings WHERE hash = ?", hash);
    const days = r.user_id === SUPPORT_ID ? SUPPORT_SESSION_DAYS : SESSION_DAYS;
    return { state: "ok", session: await this.createSession(r.user_id, days), days, next: r.next };
  }

  async sessionUser(token: string): Promise<User | null> {
    const r = this.one<{ user_id: string; expires: number }>("SELECT user_id, expires FROM sessions WHERE hash = ?", await sha256hex(token));
    return r && r.expires > Date.now() ? this.active(this.user(r.user_id)) : null;
  }

  async endSession(token: string) {
    this.sql.exec("DELETE FROM sessions WHERE hash = ?", await sha256hex(token));
  }

  // ------------------------------------------------------------ API keys

  async createApiKey(userId: string, name: string, expires?: number): Promise<{ id: string; key: string }> {
    if (userId === SUPPORT_ID && !expires) throw new Error("the support account's only key is the expiring one (supportKey)");
    const key = `tule_${rand(32)}`;
    const id = `k_${rand(9)}`;
    this.sql.exec(
      "INSERT INTO api_keys (hash, id, user_id, name, prefix, created, last_used, expires) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)",
      await sha256hex(key), id, userId, name.slice(0, 80), key.slice(0, 9), Date.now(), expires ?? null,
    );
    return { id, key };
  }

  async apiKeyUser(key: string): Promise<User | null> {
    const hash = await sha256hex(key);
    const r = this.one<{ user_id: string; last_used: number | null; expires: number | null }>("SELECT user_id, last_used, expires FROM api_keys WHERE hash = ?", hash);
    if (!r || (r.expires && r.expires < Date.now())) return null;
    if (!r.last_used || Date.now() - r.last_used > 3_600_000) this.sql.exec("UPDATE api_keys SET last_used = ? WHERE hash = ?", Date.now(), hash);
    return this.active(this.user(r.user_id));
  }

  apiKeys(userId: string) {
    return this.all<{ id: string; name: string; prefix: string; created: number; last_used: number | null }>("SELECT id, name, prefix, created, last_used FROM api_keys WHERE user_id = ? ORDER BY created DESC", userId);
  }

  revokeApiKey(userId: string, id: string): boolean {
    return this.sql.exec("DELETE FROM api_keys WHERE user_id = ? AND id = ?", userId, id).rowsWritten > 0;
  }

  // ------------------------------------------------------------ device codes (tule login)

  /** A device code: for the CLI (an API key once approved), or for a computer to pair as a host (`hostName`). */
  async deviceStart(client: string, hostName?: string): Promise<{ deviceCode: string; userCode: string; expiresIn: number }> {
    const deviceCode = rand(32);
    const code = userCode();
    this.sql.exec("DELETE FROM devices WHERE expires < ?", Date.now());
    this.sql.exec(
      "INSERT INTO devices (hash, user_code, client, expires, user_id, kind, host_name) VALUES (?, ?, ?, ?, NULL, ?, ?)",
      await sha256hex(deviceCode), code, client.slice(0, 120), Date.now() + DEVICE_MINUTES * 60_000, hostName ? "host" : "cli", hostName ?? null,
    );
    return { deviceCode, userCode: code, expiresIn: DEVICE_MINUTES * 60 };
  }

  /** A sign-in the connector hands to the agent: a device code approved in advance (works once, for an hour),
      so the agent's `tule login --code` needs nothing from the user. */
  async cliLoginCode(userId: string): Promise<string> {
    const deviceCode = `tulel_${rand(24)}`;
    this.sql.exec("DELETE FROM devices WHERE expires < ?", Date.now());
    this.sql.exec(
      "INSERT INTO devices (hash, user_code, client, expires, user_id, kind, host_name) VALUES (?, ?, ?, ?, ?, 'cli', NULL)",
      await sha256hex(deviceCode), userCode(), "agent, via the connector", Date.now() + 60 * 60_000, userId,
    );
    return deviceCode;
  }

  deviceInfo(code: string): { client: string; host: string | null } | null {
    const r = this.one<{ client: string; expires: number; user_id: string | null; host_name: string | null }>("SELECT client, expires, user_id, host_name FROM devices WHERE user_code = ?", code.toUpperCase());
    return r && r.expires > Date.now() && !r.user_id ? { client: r.client, host: r.host_name } : null;
  }

  deviceApprove(code: string, userId: string): boolean {
    return this.sql.exec("UPDATE devices SET user_id = ? WHERE user_code = ? AND expires > ? AND user_id IS NULL", userId, code.toUpperCase(), Date.now()).rowsWritten > 0;
  }

  /** The CLI polls: "pending", "expired", or a new API key once approved (once). */
  async devicePoll(deviceCode: string): Promise<Result> {
    const hash = await sha256hex(deviceCode);
    const r = this.one<{ user_id: string | null; expires: number; client: string; host_name: string | null }>("SELECT user_id, expires, client, host_name FROM devices WHERE hash = ?", hash);
    if (!r || r.expires < Date.now()) return { status: "expired" };
    if (!r.user_id) return { status: "pending" };
    this.sql.exec("DELETE FROM devices WHERE hash = ?", hash);
    const u = this.user(r.user_id)!;
    if (r.host_name) {
      const h = await this.createHost(r.user_id, r.host_name);
      return { status: "approved", hostId: h.id, hostToken: h.token, name: h.name, email: u.email };
    }
    const { key } = await this.createApiKey(r.user_id, `CLI: ${r.client}`);
    this.agentConnected(u.id);
    return { status: "approved", apiKey: key, email: u.email };
  }

  // ------------------------------------------------------------ hosts (the user's own computers)

  /** A one-time key that adds one computer to the account: Settings puts it in the install command. */
  async createHostKey(userId: string): Promise<{ key: string; expires: number }> {
    const key = `tulep_${rand(24)}`;
    const expires = Date.now() + HOST_KEY_MINUTES * 60_000;
    this.sql.exec("DELETE FROM host_keys WHERE expires < ?", Date.now());
    this.sql.exec("INSERT INTO host_keys VALUES (?, ?, ?)", await sha256hex(key), userId, expires);
    return { key, expires };
  }

  /** The computer redeems a key (once): it becomes one of the account's computers. */
  async pairHost(key: string, name: string, token?: string): Promise<Result> {
    const hash = await sha256hex(key);
    const r = this.one<{ user_id: string; expires: number }>("SELECT user_id, expires FROM host_keys WHERE hash = ?", hash);
    this.sql.exec("DELETE FROM host_keys WHERE hash = ?", hash);
    const u = r && r.expires > Date.now() ? this.user(r.user_id) : null;
    if (!u) return { error: "this key is used up or expired", hint: "copy a fresh command from Settings → Your computers → Add a computer" };
    // the install command run again on a computer that is already this account's: keep it
    const known = token ? await this.hostByToken(token) : null;
    if (known && known.userId === u.id) return { hostId: known.id, hostToken: token, name: known.name, email: u.email, already: true };
    const h = await this.createHost(u.id, name);
    return { hostId: h.id, hostToken: h.token, name: h.name, email: u.email };
  }

  async createHost(userId: string, wanted: string): Promise<{ id: string; name: string; token: string }> {
    let base = wanted.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "computer";
    // not a name Tule's own machines have: "gpu-box" would be read as a GPU type, "cloud" as the cloud machine
    if (/^(cloud|joined|external|cpu-\d+|gpu-.*)$/.test(base)) base = `pc-${base}`.slice(0, 40);
    let name = base;
    for (let i = 2; this.one("SELECT 1 FROM hosts WHERE user_id = ? AND name = ?", userId, name); i++) name = `${base}-${i}`;
    const id = `h_${rand(12).toLowerCase().replace(/[^a-z0-9]/g, "0")}`;
    const token = `tuleh_${rand(32)}`;
    this.sql.exec("INSERT INTO hosts VALUES (?, ?, ?, ?, ?, NULL)", id, userId, name, await sha256hex(token), Date.now());
    return { id, name, token };
  }

  /** The computer a host token belongs to. */
  async hostByToken(token: string): Promise<{ id: string; userId: string; name: string } | null> {
    const r = this.one<{ id: string; user_id: string; name: string }>("SELECT id, user_id, name FROM hosts WHERE token_hash = ?", await sha256hex(token));
    return r ? { id: r.id, userId: r.user_id, name: r.name } : null;
  }

  hosts(userId: string): { id: string; name: string; created: number; specs: Record<string, unknown> | null }[] {
    return this.all<{ id: string; name: string; created: number; specs: string | null }>("SELECT id, name, created, specs FROM hosts WHERE user_id = ? ORDER BY created", userId).map((h) => ({ ...h, specs: h.specs ? JSON.parse(h.specs) : null }));
  }

  host(userId: string, name: string): { id: string; name: string } | null {
    return this.one<{ id: string; name: string }>("SELECT id, name FROM hosts WHERE user_id = ? AND name = ?", userId, name) ?? null;
  }

  setHostSpecs(id: string, specs: Record<string, unknown>) {
    this.sql.exec("UPDATE hosts SET specs = ? WHERE id = ?", JSON.stringify(specs).slice(0, 4000), id);
  }

  removeHost(userId: string, id: string): boolean {
    return this.sql.exec("DELETE FROM hosts WHERE user_id = ? AND id = ?", userId, id).rowsWritten > 0;
  }

  // ------------------------------------------------------------ SSH keys

  addSshKey(userId: string, key: string, name: string): Result {
    const k = key.trim().split(/\s+/).slice(0, 2).join(" ");
    if (!/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com) [A-Za-z0-9+/=]+$/.test(k))
      return { error: "not an SSH public key", hint: "pass the contents of ~/.ssh/id_ed25519.pub (ssh-keygen -t ed25519 makes one)" };
    const comment = key.trim().split(/\s+/).slice(2).join(" ");
    const old = this.one<{ id: string }>("SELECT id FROM ssh_keys WHERE user_id = ? AND key = ?", userId, k);
    if (old) return { id: old.id, added: false };
    const id = `s_${rand(9)}`;
    this.sql.exec("INSERT INTO ssh_keys VALUES (?, ?, ?, ?, ?)", id, userId, k, (name || comment || "key").slice(0, 80), Date.now());
    return { id, added: true };
  }

  sshKeys(userId: string): { id: string; key: string; name: string; created: number }[] {
    return this.all("SELECT id, key, name, created FROM ssh_keys WHERE user_id = ? ORDER BY created", userId);
  }

  removeSshKey(userId: string, id: string): boolean {
    return this.sql.exec("DELETE FROM ssh_keys WHERE user_id = ? AND id = ?", userId, id).rowsWritten > 0;
  }

  // ------------------------------------------------------------ projects

  projects(userId: string): ProjectRef[] {
    return this.all("SELECT id, name, created FROM projects WHERE user_id = ? ORDER BY created DESC", userId);
  }

  project(userId: string, name: string): ProjectRef | null {
    return this.one<ProjectRef>("SELECT id, name, created FROM projects WHERE user_id = ? AND name = ?", userId, name) ?? null;
  }

  createProject(userId: string, name: string): ProjectRef | { error: string; hint?: string } {
    if (this.project(userId, name)) return { error: `a project named ${JSON.stringify(name)} exists`, hint: "pick another name" };
    if (this.user(userId)?.guest && this.projects(userId).length >= this.limits().projects)
      return { error: `guests can have ${this.limits().projects} project${this.limits().projects === 1 ? "" : "s"}`, hint: "sign in to make more" };
    const p = { id: `p_${rand(12).toLowerCase().replace(/[^a-z0-9]/g, "0")}`, name, created: Date.now() };
    this.sql.exec("INSERT INTO projects VALUES (?, ?, ?, ?)", p.id, userId, name, p.created);
    this.count(this.user(userId)?.guest ? "guest_projects" : "projects");
    return p;
  }

  renameProject(userId: string, name: string, to: string): Result {
    if (this.project(userId, to)) return { error: `a project named ${JSON.stringify(to)} exists` };
    const n = this.sql.exec("UPDATE projects SET name = ? WHERE user_id = ? AND name = ?", to, userId, name).rowsWritten;
    return n ? { renamed: to } : { error: `no project ${JSON.stringify(name)}` };
  }

  deleteProject(userId: string, name: string): boolean {
    const p = this.project(userId, name);
    if (p) this.sql.exec("DELETE FROM shares WHERE project_id = ?", p.id);
    if (p) this.sql.exec("DELETE FROM admin_copies WHERE project_id = ?", p.id);
    return this.sql.exec("DELETE FROM projects WHERE user_id = ? AND name = ?", userId, name).rowsWritten > 0;
  }

  // ------------------------------------------------------------ view-only links

  /** Compare and swap after staging the snapshot in R2. A slow upload
   * cannot supersede a concurrent update, revocation or owner change. */
  changeShare(userId: string, project: ProjectRef, expected: string | null, next: { token: string; created: number } | null): boolean {
    if (this.project(userId, project.name)?.id !== project.id || (this.share(project.id)?.token ?? null) !== expected) return false;
    if (next) {
      this.sql.exec("INSERT INTO shares (token, project_id, created) VALUES (?, ?, ?) ON CONFLICT(project_id) DO UPDATE SET token = excluded.token, created = excluded.created",
        next.token, project.id, next.created);
    } else this.sql.exec("DELETE FROM shares WHERE project_id = ?", project.id);
    return true;
  }

  share(projectId: string): { token: string; created: number } | null {
    return this.one<{ token: string; created: number }>("SELECT token, created FROM shares WHERE project_id = ?", projectId) ?? null;
  }

  /** The project a view-only link opens, while the project exists. */
  shared(token: string): { id: string; name: string } | null {
    return this.one<{ id: string; name: string }>(
      "SELECT p.id, p.name FROM shares s JOIN projects p ON p.id = s.project_id WHERE s.token = ?", token) ?? null;
  }

  // ------------------------------------------------------------ RunPod

  async setRunpodKey(userId: string, key: string) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(userId) },
      await aesKey(this.env.ENCRYPTION_KEY),
      new TextEncoder().encode(key),
    );
    const b64 = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b)));
    this.sql.exec("INSERT OR REPLACE INTO runpod VALUES (?, ?, ?, ?)", userId, b64(iv), b64(ct), Date.now());
  }

  /** The decrypted key, for the control plane's own calls to RunPod only. */
  async runpodKey(userId: string): Promise<string | null> {
    const r = this.one<{ iv: string; ct: string }>("SELECT iv, ct FROM runpod WHERE user_id = ?", userId);
    if (!r) return null;
    const un = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: un(r.iv), additionalData: new TextEncoder().encode(userId) },
      await aesKey(this.env.ENCRYPTION_KEY),
      un(r.ct),
    );
    return new TextDecoder().decode(pt);
  }

  hasRunpod(userId: string): { connected: boolean; updated: number | null } {
    const r = this.one<{ updated: number }>("SELECT updated FROM runpod WHERE user_id = ?", userId);
    return { connected: !!r, updated: r?.updated ?? null };
  }

  removeRunpod(userId: string) {
    this.sql.exec("DELETE FROM runpod WHERE user_id = ?", userId);
  }

  // ------------------------------------------------------------ usage

  addUsage(userId: string, kind: "cpu" | "gpu", seconds: number, cost = 0) {
    if (!(seconds > 0)) return;
    this.sql.exec(
      "INSERT INTO usage VALUES (?, ?, ?, ?, ?) ON CONFLICT (user_id, month, kind) DO UPDATE SET seconds = seconds + excluded.seconds, cost = cost + excluded.cost",
      userId, month(), kind, seconds, cost,
    );
    this.sql.exec("INSERT INTO usage_day VALUES (?, ?, ?) ON CONFLICT (user_id, day) DO UPDATE SET seconds = seconds + excluded.seconds", userId, day(), seconds);
    this.count(`${kind}_s`, seconds);
  }

  /** The admin dashboard's numbers. ``internal``: account ids left out (the dev and support accounts, admins). */
  metrics(internal: string[]) {
    const now = Date.now();
    const ago = (d: number) => now - d * 86_400_000;
    // All seven-day totals use the same UTC dates, including the current partial day.
    const weekStart = Date.parse(day(ago(6)) + "T00:00:00Z");
    const skip = internal.length ? `AND id NOT IN (${internal.map(() => "?").join(",")})` : "";
    const people = (where: string, ...args: unknown[]) =>
      this.one<{ n: number }>(`SELECT COUNT(*) AS n FROM users WHERE guest = 0 ${skip} AND ${where}`, ...internal, ...args)?.n ?? 0;
    const n = (q: string, ...args: unknown[]) => this.one<{ n: number }>(q, ...args)?.n ?? 0;
    const notIn = (col: string) => (internal.length ? `AND ${col} NOT IN (${internal.map(() => "?").join(",")})` : "");
    const activeSince = (d: number) =>
      n(`SELECT COUNT(DISTINCT user_id) AS n FROM active_day WHERE day >= ? ${notIn("user_id")}`, day(ago(d - 1)), ...internal);
    const days: string[] = [];
    for (let d = 29; d >= 0; d--) days.push(day(ago(d)));
    const counts = this.all<{ day: string; key: string; n: number }>("SELECT day, key, n FROM metrics_day WHERE day >= ?", days[0]);
    const act = this.all<{ day: string; n: number }>(
      `SELECT day, COUNT(*) AS n FROM active_day WHERE day >= ? ${notIn("user_id")} GROUP BY day`, days[0], ...internal);
    const at = (d: string, k: string) => counts.find((c) => c.day === d && c.key === k)?.n ?? 0;
    const m = month();
    const use = this.all<{ kind: string; seconds: number; cost: number }>(
      `SELECT kind, SUM(seconds) AS seconds, SUM(cost) AS cost FROM usage WHERE month = ? ${notIn("user_id")} GROUP BY kind`, m, ...internal);
    const kind = (k: string) => use.find((u) => u.kind === k);
    const hours = (s: number | undefined) => (s ?? 0) / 3600;
    const eventsSince = (start: string) => Object.fromEntries(
      (["share_views", "share_clicks", "welcome_views", "add_claude", "add_chatgpt", "copy_mcp", "copy_prompt", "copy_cli", "connect_views", "connect_guests", "connect_allows", "guests", "guest_projects", "agents", "signups"] as const).map((k) => [
        k.replace(/_(\w)/g, (_, c: string) => c.toUpperCase()),
        counts.filter((c) => c.key === k && c.day >= start).reduce((t, c) => t + c.n, 0),
      ]),
    ) as Record<"shareViews" | "shareClicks" | "welcomeViews" | "addClaude" | "addChatgpt" | "copyMcp" | "copyPrompt" | "copyCli" | "connectViews" | "connectGuests" | "connectAllows" | "guests" | "guestProjects" | "agents" | "signups", number>;
    const weekEvents = eventsSince(day(weekStart));
    const lastActive = `(SELECT MAX(day) FROM active_day a WHERE a.user_id = u.id)`;
    return {
      since: this.one<{ d: string | null }>("SELECT MIN(day) AS d FROM metrics_day")?.d ?? null,
      people: {
        total: people("1"), week: people("created >= ?", weekStart),
        agents: people("agent_seen IS NOT NULL"), agentsWeek: people("agent_seen >= ?", weekStart),
        newConnected: people("created >= ? AND agent_seen IS NOT NULL", weekStart),
      },
      active: { day: activeSince(1), week: activeSince(7), month: activeSince(30) },
      guests: {
        now: n("SELECT COUNT(*) AS n FROM users WHERE guest = 1"),
        week: weekEvents.guests,
        converted: n(`SELECT COUNT(*) AS n FROM merged WHERE at >= ? ${notIn("user_id")}`, weekStart, ...internal),
      },
      projects: { total: n(`SELECT COUNT(*) AS n FROM projects WHERE user_id IN (SELECT id FROM users WHERE guest = 0 ${skip})`, ...internal), week: n(`SELECT COUNT(*) AS n FROM projects WHERE created >= ? AND user_id IN (SELECT id FROM users WHERE guest = 0 ${skip})`, weekStart, ...internal) },
      running: { accounts: n(`SELECT COUNT(*) AS n FROM running WHERE guest = 0 ${notIn("user_id")}`, ...internal), guests: n("SELECT COUNT(*) AS n FROM running WHERE guest = 1") },
      machines: { computers: n(`SELECT COUNT(*) AS n FROM hosts WHERE 1 ${notIn("user_id")}`, ...internal), runpod: n(`SELECT COUNT(*) AS n FROM runpod WHERE 1 ${notIn("user_id")}`, ...internal), shares: n(`SELECT COUNT(*) AS n FROM shares s JOIN projects p ON p.id = s.project_id WHERE 1 ${notIn("p.user_id")}`, ...internal) },
      month: { month: m, cpuHours: hours(kind("cpu")?.seconds), gpuHours: hours(kind("gpu")?.seconds), gpuCost: Math.round((kind("gpu")?.cost ?? 0) * 100) / 100 },
      // Keep the existing API field for CLI clients. These are independent event counts.
      funnel: weekEvents,
      today: eventsSince(day(now)),
      days: days.map((d) => ({ day: d, shareViews: at(d, "share_views"), shareClicks: at(d, "share_clicks"), signups: at(d, "signups"), guests: at(d, "guests"), agents: at(d, "agents"), active: act.find((a) => a.day === d)?.n ?? 0, cpuHours: hours(at(d, "cpu_s")) })),
      top: this.all<{ email: string; cpu: number; gpu: number; cost: number; projects: number; agent: number | null; last: string | null }>(
        `SELECT u.email, COALESCE(c.seconds, 0) AS cpu, COALESCE(g.seconds, 0) AS gpu, COALESCE(g.cost, 0) AS cost,
           (SELECT COUNT(*) FROM projects p WHERE p.user_id = u.id) AS projects, u.agent_seen AS agent, ${lastActive} AS last
         FROM users u LEFT JOIN usage c ON c.user_id = u.id AND c.month = ? AND c.kind = 'cpu'
           LEFT JOIN usage g ON g.user_id = u.id AND g.month = ? AND g.kind = 'gpu'
         WHERE u.guest = 0 ${skip.replace("id", "u.id")} AND COALESCE(c.seconds, 0) + COALESCE(g.seconds, 0) > 0
         ORDER BY COALESCE(c.seconds, 0) + COALESCE(g.seconds, 0) DESC LIMIT 10`, m, m, ...internal,
      ).map((r) => ({ email: r.email, cpuHours: hours(r.cpu), gpuHours: hours(r.gpu), gpuCost: Math.round(r.cost * 100) / 100, projects: r.projects, agent: !!r.agent, last: r.last })),
      recent: this.all<{ email: string; created: number; agent: number | null; projects: number; last: string | null }>(
        `SELECT u.email, u.created, u.agent_seen AS agent, (SELECT COUNT(*) FROM projects p WHERE p.user_id = u.id) AS projects, ${lastActive} AS last
         FROM users u WHERE u.guest = 0 ${skip.replace("id", "u.id")} ORDER BY u.created DESC LIMIT 10`, ...internal,
      ).map((r) => ({ email: r.email, created: day(r.created), agent: !!r.agent, projects: r.projects, last: r.last })),
    };
  }

  usage(userId: string, m = month()): { month: string; cpuHours: number; gpuHours: number; gpuCost: number } {
    const rows = this.all<{ kind: string; seconds: number; cost: number }>("SELECT kind, seconds, cost FROM usage WHERE user_id = ? AND month = ?", userId, m);
    const get = (k: string) => rows.find((r) => r.kind === k);
    return {
      month: m,
      cpuHours: Math.round(((get("cpu")?.seconds ?? 0) / 3600) * 100) / 100,
      gpuHours: Math.round(((get("gpu")?.seconds ?? 0) / 3600) * 100) / 100,
      gpuCost: Math.round((get("gpu")?.cost ?? 0) * 100) / 100,
    };
  }
}

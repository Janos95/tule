// Who is asking, and signing in (see DESIGN.md, "User journey").
//
//   a browser       the tule_session cookie, set after Google sign-in
//   the CLI, MCP    an API key (tule_...), made by `tule login` (device code)
//                   or in Settings; MCP clients also get OAuth tokens
//                   (/authorize: sign in with Google, then consent)
//   tests           DEV_TOKEN, which acts as the "dev" user (not an admin)
//   admin, support  an ADMIN_EMAILS account; the support account's key (tule admin support-key)
//
// ALLOWED_EMAILS (comma-separated, "*" for anyone) says who may sign up.
import { SUPPORT_ID, type Accounts, type User } from "./accounts";
import { stub } from "./rpc";
import { bearer } from "./util";
import { esc, html, layout, page } from "./pages";

export const SESSION_COOKIE = "tule_session";
const LOGIN_COOKIE = "tule_login";
const PAIR_COOKIE = "tule_pair";
const rand32 = () => [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");

export const accounts = (env: Env) => stub<Accounts>(env.ACCOUNTS, "global");

function cookie(req: Request, name: string): string | null {
  const m = (req.headers.get("Cookie") ?? "").match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return m ? decodeURIComponent(m[1]) : null;
}

export function setCookie(req: Request, name: string, value: string, maxAge: number): string {
  const secure = new URL(req.url).protocol === "https:" ? "; Secure" : "";
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

function same(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  return x.length === y.length && crypto.subtle.timingSafeEqual(x, y);
}


/** The signed-in user, from the session cookie, an API key or the dev token. */
export async function who(req: Request, env: Env): Promise<User | null> {
  const a = accounts(env);
  // ?t= only where a browser cannot send a header (the viewer's WebSocket): not in the URL of an ordinary request
  const token = bearer(req) || (req.headers.get("Upgrade")?.toLowerCase() === "websocket" ? new URL(req.url).searchParams.get("t") : "") || "";
  if (token) {
    if (env.DEV_TOKEN && same(token, env.DEV_TOKEN)) return a.devUser();
    if (token.startsWith("tule_")) return a.apiKeyUser(token);
    return null;
  }
  const s = cookie(req, SESSION_COOKIE);
  const user = s ? await a.sessionUser(s) : null;
  if (user?.guest) await a.seen(user.id);
  return user;
}

/** The URL to sign in and come back to `next`. */
export const loginUrl = (next: string) => `/auth/login?next=${encodeURIComponent(next)}`;

function allowed(env: Env, email: string): boolean {
  const list = (env.ALLOWED_EMAILS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  return list.includes("*") || list.includes(email.toLowerCase());
}

const b64url = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** /auth/login, /auth/google/callback, /auth/logout. */
export async function authRoutes(req: Request, env: Env, url: URL): Promise<Response | null> {
  const origin = env.PUBLIC_URL;
  if (url.pathname === "/auth/login") {
    if (!env.GOOGLE_CLIENT_ID) return page("Sign-in is not set up", "<p>GOOGLE_CLIENT_ID is missing on this deployment.</p>", 500);
    const next = safeNext(url.searchParams.get("next"));
    const { state, verifier } = await accounts(env).startLogin(next);
    const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    const g = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    g.search = new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      redirect_uri: `${origin}/auth/google/callback`,
      response_type: "code",
      scope: "openid email profile",
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
      prompt: "select_account",
    }).toString();
    return new Response(null, { status: 302, headers: { Location: g.toString(), "Set-Cookie": setCookie(req, LOGIN_COOKIE, state, 600) } });
  }
  if (url.pathname === "/auth/google/callback") {
    const state = url.searchParams.get("state") ?? "";
    const code = url.searchParams.get("code") ?? "";
    if (url.searchParams.get("error")) return page("Sign-in cancelled", `<p>Google said: ${esc(url.searchParams.get("error")!)}. <a href="/">Try again</a>.</p>`, 400);
    if (!state || cookie(req, LOGIN_COOKIE) !== state) return page("Sign-in failed", `<p>This sign-in link is not from this browser or has expired. <a href="/auth/login">Start again</a>.</p>`, 400);
    const login = await accounts(env).finishLogin(state);
    if (!login) return page("Sign-in failed", `<p>The sign-in expired. <a href="/auth/login">Start again</a>.</p>`, 400);
    const r = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET,
        redirect_uri: `${origin}/auth/google/callback`,
        grant_type: "authorization_code",
        code_verifier: login.verifier,
      }),
    });
    const tok = (await r.json()) as { id_token?: string; error?: string; error_description?: string };
    if (!tok.id_token) return page("Sign-in failed", `<p>Google refused the code: ${esc(tok.error_description ?? tok.error ?? String(r.status))}.</p>`, 400);
    // straight from Google over TLS, so its claims need no signature check here
    const claims = JSON.parse(atob(tok.id_token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))) as {
      sub: string; email: string; email_verified?: boolean; name?: string; aud: string;
    };
    if (claims.aud !== env.GOOGLE_CLIENT_ID || !claims.email_verified)
      return page("Sign-in failed", "<p>Google did not confirm this email address.</p>", 400);
    if (!allowed(env, claims.email))
      return page("Not invited yet", `<p>Tule is invite-only for now, and ${esc(claims.email)} is not on the list.</p>`, 403);
    const user = await accounts(env).googleUser(claims.sub, claims.email, claims.name ?? claims.email);
    // signing in from a guest session: the guest's projects come along
    const before = cookie(req, SESSION_COOKIE);
    const guest = before ? await accounts(env).sessionUser(before) : null;
    if (guest?.guest) await accounts(env).mergeGuest(guest.id, user.id);
    const session = await accounts(env).createSession(user.id);
    const h = new Headers({ Location: login.next });
    h.append("Set-Cookie", setCookie(req, SESSION_COOKIE, session, 30 * 86400));
    h.append("Set-Cookie", setCookie(req, LOGIN_COOKIE, "", 0));
    return new Response(null, { status: 302, headers: h });
  }
  // an agent's browser (the support account's): this page shows a code, the agent approves it with its key
  // (tule admin browser CODE), and the page, polling, gets the session. No secret is ever in a URL.
  if (url.pathname === "/auth/agent" && req.method === "GET") {
    const secret = rand32();
    const next = safeNext(url.searchParams.get("next"));
    const p = await accounts(env).pairStart(secret, next);
    const body = html`<p>Run this where the agent's <code>tule</code> is signed in:</p>
      <pre class="pair">tule admin browser ${p.code}</pre>
      <p class="muted" id="pair-state">Waiting for approval. The code works for 10 minutes, in this browser only.</p>
      <script>
        (function poll() {
          fetch("/auth/agent/poll", { method: "POST" }).then((r) => r.json()).then((r) => {
            if (r.state === "ok") location.replace(r.next);
            else if (r.state === "gone") document.getElementById("pair-state").textContent = "This code expired. Reload for a new one.";
            else setTimeout(poll, 2000);
          }, () => setTimeout(poll, 4000));
        })();
      </script>`;
    const res = page("Sign in an agent's browser", body);
    res.headers.append("Set-Cookie", setCookie(req, PAIR_COOKIE, secret, 600));
    return res;
  }
  if (url.pathname === "/auth/agent/poll" && req.method === "POST") {
    const secret = cookie(req, PAIR_COOKIE);
    const r = secret ? await accounts(env).pairTake(secret) : ({ state: "gone" } as const);
    const res = new Response(JSON.stringify(r.state === "ok" ? { state: "ok", next: r.next } : r), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    if (r.state === "ok") {
      res.headers.append("Set-Cookie", setCookie(req, SESSION_COOKIE, r.session, Math.round(r.days * 86400)));
      res.headers.append("Set-Cookie", setCookie(req, PAIR_COOKIE, "", 0));
    }
    return res;
  }
  // try without an account: a guest session, then back to where the visitor was (connecting an app, usually)
  if (url.pathname === "/auth/guest" && req.method === "POST") {
    if (!sameOrigin(req, url)) return page("Refused", "<p>That form did not come from Tule.</p>", 403);
    const next = safeNext(String((await req.formData()).get("next") ?? ""));
    const g = await accounts(env).createGuest(req.headers.get("CF-Connecting-IP") ?? "local");
    if (!("error" in g)) await track(env, null, "connect_guests");
    if ("error" in g) return page("Sign in instead", html`<p>${g.error}.</p><p><a class="button primary" href="${loginUrl(next)}">Sign in with Google</a></p>`, 429);
    return new Response(null, { status: 303, headers: { Location: next, "Set-Cookie": setCookie(req, SESSION_COOKIE, g.session, 30 * 86400) } });
  }
  if (url.pathname === "/auth/logout" && req.method === "POST") {
    const s = cookie(req, SESSION_COOKIE);
    if (s) await accounts(env).endSession(s);
    return new Response(null, { status: 303, headers: { Location: "/", "Set-Cookie": setCookie(req, SESSION_COOKIE, "", 0) } });
  }
  return null;
}

/** Only same-site paths: never redirect elsewhere after sign-in. */
export function safeNext(next: string | null): string {
  return next && next.startsWith("/") && !next.startsWith("//") && !next.startsWith("/\\") ? next : "/";
}

/** "admin": a person's account listed in ADMIN_EMAILS (signed in, or their own CLI key). "support": the support
    account (an agent's key on a dev machine; it may copy any project into its own account). Else null. */
export function role(user: User | null, env: Env): "admin" | "support" | null {
  if (!user || user.guest) return null;
  if (user.id === SUPPORT_ID) return "support";
  const admins = (env.ADMIN_EMAILS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  return admins.includes(user.email.toLowerCase()) ? "admin" : null;
}

/** Adds to a daily funnel count (accounts.count), except for the dev, support and admin accounts. */
export async function track(env: Env, user: User | null, key: string): Promise<void> {
  if (user && (user.id === "u_dev" || user.id === SUPPORT_ID || role(user, env))) return;
  await accounts(env).count(key);
}

/** Forms post only from our own pages. */
export function sameOrigin(req: Request, url: URL): boolean {
  const o = req.headers.get("Origin");
  return !o || o === url.origin;
}

// ------------------------------------------------------------ device codes (tule login)

export async function deviceApi(req: Request, env: Env, what: string): Promise<Response> {
  const origin = env.PUBLIC_URL;
  let b: Record<string, unknown> = {};
  try {
    b = (await req.json()) as Record<string, unknown>;
  } catch {
    // empty body
  }
  if (what === "code") {
    const host = typeof b.host === "string" && b.host.trim() ? b.host.trim().slice(0, 40) : undefined;
    const d = await accounts(env).deviceStart(String(b.client ?? req.headers.get("User-Agent") ?? "tule CLI"), host);
    return Response.json({
      device_code: d.deviceCode,
      user_code: d.userCode,
      verification_uri: `${origin}/device`,
      verification_uri_complete: `${origin}/device?code=${d.userCode}`,
      expires_in: d.expiresIn,
      interval: 2,
    });
  }
  if (what === "token") return Response.json(await accounts(env).devicePoll(String(b.device_code ?? "")));
  return Response.json({ error: "unknown device endpoint" }, { status: 404 });
}

/** /device: a signed-in user approves a `tule login`. */
export async function devicePage(req: Request, env: Env, url: URL, user: User): Promise<Response> {
  const a = accounts(env);
  if (req.method === "POST") {
    if (!sameOrigin(req, url)) return page("Refused", "<p>That form did not come from Tule.</p>", 403);
    const form = await req.formData();
    const code = String(form.get("code") ?? "").trim().toUpperCase();
    const pending = await a.deviceInfo(code);
    if (pending?.host && user.guest) return page("Sign in first", `<p>Guests cannot add computers. <a href="/auth/login">Sign in</a>, then run <code>tule host up</code> again.</p>`, 403, user);
    if (user.id === SUPPORT_ID) return page("Not for the support account", "<p>The support account has one key, made by an admin (tule admin support-key).</p>", 403, user);
    const ok = await a.deviceApprove(code, user.id);
    if (!ok) return page("Code not found", `<p>The code <code>${esc(code)}</code> is wrong or expired. Run the command again.</p>`, 400, user);
    if (!pending?.host) await track(env, user, "connect_allows");
    return pending?.host
      ? page("Computer added", `<p>Done: <b>${esc(pending.host)}</b> is now one of your computers. Its service connects in a moment; see <a href="/settings">Settings</a>.</p>`, 200, user)
      : page("CLI signed in", `<p>You approved the Tule CLI as ${esc(user.email)}. Return to your agent or terminal to continue. <a href="/">View projects</a></p>`, 200, user);
  }
  const code = (url.searchParams.get("code") ?? "").toUpperCase();
  const info = code ? await a.deviceInfo(code) : null;
  const host = info?.host;
  if (info && !host) await track(env, user, "connect_views");
  // a guest approving would sign the CLI in as the guest, not the account the user means
  const signIn = html`<a class="button primary" href="${loginUrl(url.pathname + url.search)}">Sign in, then approve</a>`;
  return page(
    host ? "Add a computer" : "Sign in the tule CLI",
    html`${user.guest
        ? html`<p class="warn">You are signed in as a guest. ${host ? "Guests cannot add computers." : "Approving signs the CLI in as this guest, whose projects are deleted after a day."}</p>`
        : html`<p>Signed in as <b>${user.email}</b>.</p>`}
      ${code && !info ? html`<p class="warn">The code ${code} is wrong or expired.</p>` : ""}
      <form method="post" class="stack">
        <label>Code shown by <code>${host ? "tule host up" : "tule login"}</code><input name="code" value="${code}" autocomplete="off" placeholder="ABCD-EFGH" required /></label>
        ${host ? "" : info ? html`<p class="muted">Requested by: ${info.client}</p>` : ""}
        ${user.guest
          ? html`<div>${signIn}${host ? "" : html` <button>Approve as guest</button>`}</div>`
          : html`<button class="primary">${host ? html`Add ${host}` : "Approve"}</button>`}
      </form>
      <p class="muted">${
        host
          ? html`Tule may then start its machine image on <b>${host}</b> for your projects, in Docker and with all of its cores and memory. Remove it any time in <a href="/settings">Settings</a>.`
          : html`Only approve a code that matches your agent or terminal. This gives the CLI access to your projects and machines. Revoke access in <a href="/settings">Settings</a>.`
      }</p>`,
  );
}

// ------------------------------------------------------------ MCP connector consent (/authorize)

export async function authorize(req: Request, env: Env, url: URL, user: User | null): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  if (user?.id === SUPPORT_ID) return page("Not for the support account", "<p>The support account cannot connect apps.</p>", 403, user);
  if (req.method === "GET") {
    let request;
    try {
      request = await oauth.parseAuthRequest(req);
    } catch (e) {
      const err = e as { redirectUri?: string; message: string };
      return page("Cannot connect this app", `<p>${esc(err.message)}</p>`, 400);
    }
    const d = await oauth.describeConsent(request);
    await track(env, user, "connect_views");
    // signed out: sign in, or try it right away as a guest (nothing to sign up for; signing in later keeps the projects)
    if (!user) {
      const back = url.pathname + url.search;
      return page(
        `Connect ${d.clientName}`,
        html`<p><b>${d.clientName}</b> wants to use Tule: an engineering computer for your agent, with CAD, simulation
          and a live viewer.</p>
          <div class="row">
            <a class="button primary" href="${loginUrl(back)}">Sign in with Google</a>
            <form method="post" action="/auth/guest" style="margin:0"><input type="hidden" name="next" value="${back}" /><button>Try without an account</button></form>
          </div>
          <p class="muted">Without an account your projects are kept for a day after you last use them; sign in any time to keep
          them. By continuing you agree to the <a href="/terms">terms</a> and <a href="/privacy">privacy policy</a>.</p>`,
      );
    }
    const consent = await oauth.beginConsent(request);
    consent.headers.set("Content-Type", "text/html; charset=utf-8");
    // a guest allowing would connect the app to the guest, deleted after a day: signing in keeps the guest's projects
    const body = html`${user.guest
        ? html`<p class="muted">You are trying Tule without an account: projects are kept for a day after you last use them. Sign in any time to keep them (they come along).</p>`
        : html`<p>Signed in as <b>${user.email}</b>.</p>`}
      <p><b>${d.clientName}</b> wants to manage your Tule projects: create and delete projects, start and stop
      machines, manage your SSH keys and read your usage.</p>
      <p class="muted">${d.clientDomain ? html`Published by <b>${d.clientDomain}</b>.` : "This app registered itself; its name is not verified."}
      Access goes to <b>${d.redirectHost}</b>.</p>
      ${d.redirectIsLoopback ? html`<p class="warn">This sends access to an app on your computer. Continue only if you just started connecting it.</p>` : ""}
      <form method="post" class="row">
        <input type="hidden" name="handle" value="${consent.handle}" />
        ${user.guest
          ? html`<button class="primary" name="decision" value="approve">Allow</button><a class="button" href="${loginUrl(url.pathname + url.search)}">Sign in first</a>`
          : html`<button class="primary" name="decision" value="approve">Allow</button>`}
        <button name="decision" value="deny">Deny</button>
      </form>`;
    return new Response(layout(`Connect ${d.clientName}`, body), { headers: consent.headers });
  }
  if (!user) return page("Signed out", "<p>Sign in again and retry from your app.</p>", 401);
  const form = await req.formData();
  const handle = String(form.get("handle") ?? "");
  if (form.get("decision") !== "approve") {
    const denied = await oauth.denyConsent(req, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }
  const approved = await oauth.approveConsent(req, handle, { scope: ["tule"] });
  await track(env, user, "connect_allows");
  const { redirectTo } = await oauth.completeAuthorization({
    request: approved.request,
    userId: user.id,
    metadata: { email: user.email },
    scope: ["tule"],
    props: { userId: user.id },
  });
  approved.headers.set("Location", redirectTo);
  return new Response(null, { status: 302, headers: approved.headers });
}


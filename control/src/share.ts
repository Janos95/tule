// One write path for the Share menu, the command line and the MCP connector.
// A share publishes a snapshot. A reader never needs access to a machine.
import { rand, SUPPORT_ID, type ProjectRef, type User } from "./accounts";
import { accounts } from "./auth";
import { projectStub, type Result } from "./ops";
import { snapshotKey } from "./project";

export type Manifest = { files?: Record<string, { h: string[]; s: number }> };
export const blobKey = (id: string, h: string) => `projects/${id}/blobs/${h}`;
export const shareKey = (id: string, token: string) => `projects/${id}/shares/${token}.json`;
export const previewKey = (id: string, token: string) => `projects/${id}/shares/${token}.png`;
export const MAX_PREVIEW = 2 << 20;

export const viewable = (p: unknown): p is string =>
  typeof p === "string" && /^(outputs|inputs|work)\//.test(p) && !p.split("/").some((s) => s === ".." || s === "." || s === "");

/** Only viewer files in this snapshot. A traceback could quote private sources. */
function frozen(outputs: unknown[], man: Manifest) {
  type File = { path?: string; hash?: string };
  type Output = { files?: File[]; meta?: { framesFile?: File }; build?: { state?: string } };
  const has = (f: File) => viewable(f?.path) && !!man.files?.[f.path];
  return (outputs as Output[])
    .map((o) => ({ ...o, files: (o.files ?? []).filter(has), building: undefined, build: o.build?.state === "failed" ? { state: "failed" } : undefined }))
    .filter((o) => o.files.length || (o.meta?.framesFile && has(o.meta.framesFile)));
}

type Link = { token: string; created: number };
type Reply = { status: number; data: Result };
type Options = { machine?: unknown; path?: unknown; png?: ArrayBuffer };
const fail = (status: number, error: string, hint?: string): Reply => ({ status, data: { error, ...(hint ? { hint } : {}) } });
const ok = (data: Result): Reply => ({ status: 200, data });
const changed = () => fail(409, "sharing changed during this request", "check the current link before trying again");

// An MCP client can use a PNG already in the published snapshot. Never
// read an arbitrary URL, a private source file or another machine's copy.
async function snapshotPreview(env: Env, id: string, token: string, path: string): Promise<ArrayBuffer | null> {
  const index = await env.WORKSPACES.get(shareKey(id, token));
  if (!index) return null;
  const { snapshot } = await index.json<{ snapshot: string }>();
  const man = await (await env.WORKSPACES.get(snapshotKey(id, snapshot)))?.json<Manifest>();
  const file = man?.files?.[path];
  if (!file || !Number.isSafeInteger(file.s) || file.s < 8 || file.s > MAX_PREVIEW) return null;
  const bytes = new Uint8Array(file.s);
  let offset = 0;
  for (const hash of file.h) {
    const chunk = await env.WORKSPACES.get(blobKey(id, hash));
    if (!chunk || chunk.size > file.s - offset) return null;
    bytes.set(new Uint8Array(await chunk.arrayBuffer()), offset);
    offset += chunk.size;
  }
  return offset === file.s ? bytes.buffer : null;
}

/** ref must be resolved for this user. "publish" keeps the original REST POST behaviour. */
export async function manageShare(env: Env, user: User, ref: ProjectRef, action: unknown, opts: Options = {}): Promise<Reply> {
  const acc = accounts(env);
  const id = ref.id;
  const link = (s: Link | null) => s ? { shared: true, url: `${env.PUBLIC_URL}/s/${s.token}`, created: s.created } : { shared: false };
  if (action === "status") return ok(link(await acc.share(id)));
  if (user.guest) return fail(403, "guests cannot share projects", "sign in to share");
  if (user.id === SUPPORT_ID) return fail(403, "the support account cannot share copies of users' work");
  if (opts.machine !== undefined && (typeof opts.machine !== "string" || !opts.machine.trim())) return fail(400, "expected a machine id");
  const old = await acc.share(id);
  if (action === "preview") {
    if (!old) return fail(404, "this project has no link to preview", "share it first");
    if (!opts.png && !viewable(opts.path)) return fail(400, "preview needs a PNG path under outputs/, work/ or inputs/");
    const png = opts.png ?? await snapshotPreview(env, id, old.token, opts.path as string);
    if (!png) return fail(404, "no preview of at most 2 MB at that path in the shared snapshot");
    const magic = new Uint8Array(png, 0, Math.min(8, png.byteLength));
    if (png.byteLength > MAX_PREVIEW || ![137, 80, 78, 71, 13, 10, 26, 10].every((b, i) => magic[i] === b))
      return fail(400, "expected a PNG of at most 2 MB");
    const key = previewKey(id, old.token);
    await env.WORKSPACES.put(key, png, { httpMetadata: { contentType: "image/png" } });
    if ((await acc.share(id))?.token !== old.token) {
      await env.WORKSPACES.delete(key);
      return changed();
    }
    return ok({ ...link(old), preview: `${env.PUBLIC_URL}/api/share/${old.token}/preview.png` });
  }
  // The account row controls access. Remove obsolete objects only after
  // revocation, so even a failed upload cannot break the previous link.
  const discard = async (s: Link) => {
    await env.WORKSPACES.delete([shareKey(id, s.token), previewKey(id, s.token)]).catch(() => console.warn("share cleanup failed"));
  };
  if (action === "revoke") {
    if (old) {
      if (!await acc.changeShare(user.id, ref, old.token, null)) return changed();
      await discard(old);
    }
    return ok(link(null));
  }
  if (action !== "create" && action !== "update" && action !== "publish") return fail(400, "unknown sharing action");
  if (action === "create" && old) return ok({ ...link(old), reused: true });
  if (action === "update" && !old) return fail(404, "no link to update", "create a link first");
  const project = projectStub(env, id);
  const f = await project.freezeShare(opts.machine);
  if ("error" in f) return fail(400, f.error, f.hint);
  const man = await (await env.WORKSPACES.get(snapshotKey(id, f.snapshot)))?.json<Manifest>();
  if (!man) return fail(500, "the autosave for the link is missing", "try again");
  const outputs = frozen(f.outputs, man);
  if (!outputs.length) return fail(400, "nothing to show in this snapshot", "build an output first");
  const next = { token: `tules_${rand(18)}`, created: Date.now() };
  await env.WORKSPACES.put(shareKey(id, next.token), JSON.stringify({ project: ref.name, snapshot: f.snapshot, at: f.at, outputs }));
  if (!await acc.changeShare(user.id, ref, old?.token ?? null, next)) {
    await discard(next);
    return changed();
  }
  if (old) await discard(old);
  // A machine going offline during warmup never invalidates a published
  // snapshot. The viewer can mesh uncached files itself.
  const models = outputs.flatMap((o) => o.files).filter((x): x is {path: string; hash: string} => !!x.path && !!x.hash);
  await project.warmMeshes(f.machine, models).catch(() => console.warn("share mesh warmup skipped"));
  return ok({ ...link(next), replaced: !!old, machine: f.machine, at: f.at });
}

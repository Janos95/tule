// Immutable geometry archives alongside a project. The index maps small packet
// numbers to SHA-256 hashes. The separate prefix is essential: a replay can
// never be used to publish a chunk of a source file, git object or snapshot.
import { sha256hex } from "./util";

const HASH = /^[0-9a-f]{64}$/;
const MAX_PACKET = 12 << 20;
const MAX_PACKETS = 100_000;
const prefix = (id: string) => "projects/" + id + "/replays/";
const block = (id: string, hash: string) => prefix(id) + "packets/" + hash;
const index = (id: string, hash: string) => prefix(id) + "archives/" + hash;
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const fail = (error: string, status = 400) => json({ error }, status);

// This cache contains only immutable packet lists. Project ownership and
// share revocation are checked outside it on every request.
const lists = new Map<string, string[]>();
let entries = 0;
async function hashes(bucket: R2Bucket, key: string) {
  const hit = lists.get(key);
  if (hit) return hit;
  const data = await bucket.get(key);
  if (!data) return;
  const list = await data.json<string[]>();
  if (lists.has(key)) return lists.get(key);
  while (lists.size >= 12 || entries + list.length > MAX_PACKETS) {
    const first = lists.keys().next().value!;
    entries -= lists.get(first)!.length;
    lists.delete(first);
  }
  entries += list.length;
  lists.set(key, list);
  return list;
}

export async function readPacket(bucket: R2Bucket, id: string, archive: string, number: string, shared?: unknown[]) {
  if (!HASH.test(archive) || !/^(0|[1-9][0-9]{0,4})$/.test(number)) return fail("unknown packet", 404);
  if (shared) {
    type Out = { meta?: { kind?: string; archive?: string }; files?: { file?: string; path?: string }[] };
    const allowed = (shared as Out[]).some(o => o.meta?.kind === "replay" && o.meta.archive === archive &&
      o.files?.some(f => f.file === "scene.tgr" && f.path?.startsWith("outputs/")));
    if (!allowed) return fail("not a replay of this link", 404);
  }
  const hash = (await hashes(bucket, index(id, archive)))?.[Number(number)];
  const data = hash && await bucket.get(block(id, hash));
  if (!data) return fail("unknown packet", 404);
  return new Response(data.body, { headers: {
    "Content-Type": "application/octet-stream", "Content-Length": String(data.size),
    "Cache-Control": "private, max-age=86400, immutable", ETag: '"' + hash + '"', "X-Content-Type-Options": "nosniff",
  } });
}

export async function replayRoute(req: Request, bucket: R2Bucket, id: string, rest: string[]) {
  const [a, b] = rest;
  if (req.method === "GET" && rest.length === 2) return readPacket(bucket, id, a, b);
  if (req.method === "PUT" && rest.length === 2 && a === "packets" && HASH.test(b)) {
    const length = Number(req.headers.get("Content-Length"));
    if (length <= 16 || length > MAX_PACKET || !Number.isInteger(length)) return fail("expected a packet up to 12 MiB", 413);
    const bytes = await req.arrayBuffer();
    const magic = new Uint8Array(bytes, 0, Math.min(3, bytes.byteLength));
    if (bytes.byteLength !== length || magic[0] !== 31 || magic[1] !== 139 || magic[2] !== 8 ||
        await sha256hex(bytes) !== b) return fail("expected a gzip packet matching its SHA-256");
    await bucket.put(block(id, b), bytes);
    return json({ stored: b });
  }
  if (req.method !== "POST" || !(rest.length === 0 || (rest.length === 1 && a === "missing"))) {
    return fail("unknown replay action", 404);
  }
  const missing = a === "missing";
  const max = missing ? 256 : MAX_PACKETS;
  const length = Number(req.headers.get("Content-Length"));
  if (!(length > 0 && length <= max * 70 + 64)) return fail("invalid replay list size", 413);
  const body = await req.json<{hashes?: unknown}>().catch(() => null);
  const list = body?.hashes;
  if (!Array.isArray(list) || !list.length || list.length > max || !list.every(h => typeof h === "string" && HASH.test(h))) {
    return fail("expected an ordered list of packet hashes");
  }
  if (missing) {
    const needed: string[] = [];
    for (let i = 0; i < list.length; i += 32) {
      const batch = list.slice(i, i + 32);
      const found = await Promise.all(batch.map(h => bucket.head(block(id, h))));
      found.forEach((head, j) => { if (!head) needed.push(batch[j]); });
    }
    return json({ missing: needed });
  }
  const value = JSON.stringify(list);
  const archive = await sha256hex(value);
  await bucket.put(index(id, archive), value);
  return json({ archive, count: list.length });
}

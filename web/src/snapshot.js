// A stopped project's viewer already has an output index and its content
// hashes. Read those files from the owner's existing authenticated API.
// Only use the autosave named by the machine that supplied the index.
export function snapshotReader(api, project) {
  const root = `/api/projects/${encodeURIComponent(project)}`;
  let manifest;
  return async (id, { path, hash, max }) => {
    if (!project || typeof id !== "string" || !/^[0-9a-z-]{8,40}$/.test(id) || !/^[0-9a-f]{32}$/.test(hash) ||
        typeof path !== "string" || !/^(outputs|work|inputs)\//.test(path) || path.split("/").some((s) => !s || s === "." || s === ".."))
      throw new Error("invalid autosave file request");
    // A whole assembly can ask at once. Share the in-flight manifest too.
    if (manifest?.id !== id) {
      const files = api(`${root}/snapshots/${id}`).then((r) => r.json()).then((m) => m.files);
      manifest = { id, files };
      files.catch(() => { if (manifest?.files === files) manifest = null; });
    }
    const f = (await manifest.files)?.[path];
    if (!f || !Array.isArray(f.h) || !Number.isSafeInteger(f.s) || f.s < 0 || f.s > (1 << 30))
      throw new Error("file unavailable in this autosave. Start the project to load it");
    // Avoid copying each single-chunk file in a large assembly.
    let bytes = f.h.length === 1 ? null : new Uint8Array(f.s);
    let offset = 0;
    for (const chunk of f.h) {
      if (!/^[0-9a-f]{64}$/.test(chunk)) throw new Error("invalid autosave chunk");
      const r = await api(`${root}/blobs/${chunk}`);
      const part = new Uint8Array(await r.arrayBuffer());
      if (offset + part.length > f.s) throw new Error("autosave file size mismatch");
      if (bytes) bytes.set(part, offset);
      else bytes = part;
      offset += part.length;
    }
    // The last autosave can predate the index if a machine crashed. Never
    // cache older content under the newer model's hash.
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes), 0, 16);
    if (offset !== f.s || Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("") !== hash)
      throw new Error("the file changed since the last autosave. Start the project to load it");
    return max != null && max < f.s ? bytes.buffer.slice(0, max) : bytes.buffer;
  };
}

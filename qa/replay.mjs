// Exercise a complete local recording with the built viewer and a real GPU.
// All requests are fulfilled inside Playwright. No account, server or upload.
import assert from "node:assert/strict";
import { checkStudioMotion } from "./studio-motion.mjs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";
import { indexOfReplay } from "../web/src/replay-codec.js";

const { positionals: [folder, ...numbers], values } = parseArgs({
  allowPositionals: true,
  options: { gl: { type: "boolean" }, gpu: { type: "boolean" }, out: { type: "string" }, rebuild: { type: "boolean" } },
});
if (!folder || values.gl && values.gpu || values.rebuild && !values.gpu)
  throw Error("node qa/replay.mjs [--gl | --gpu [--rebuild]] [--out DIR] RECORDING [FRAME ...]");
const root = resolve(folder), dist = fileURLToPath(new URL("../web/dist/", import.meta.url));
const html = await readFile(join(dist, "index.html"));
const scene = await readFile(join(root, "scene.tgr"));
const m = await indexOfReplay(Uint8Array.from(scene).buffer);
const samples = numbers.length ? numbers.map(Number) : [1, Math.ceil(m.frames/2), m.frames, 1];
for (const f of samples) assert(Number.isInteger(f) && f >= 1 && f <= m.frames, "Bad frame " + f);
if (values.out) await mkdir(values.out, { recursive: true });

const name = "recording", origin = "http://localhost", key = "tules_local_replay";
const api = "/api/share/" + key, archive = "0".repeat(64);
const file = { path: "outputs/recording/scene.tgr", file: "scene.tgr", size: scene.length, hash: "0".repeat(32) };
const meta = { kind: "replay", archive, frameCount: m.frames, fps: m.fps };
const project = { project: "local", at: 1, outputs: [{ name, root: "outputs", changed: 1, files: [file], meta }] };
const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 820 }, serviceWorkers: "block" });
  if (values.gl) await page.addInitScript(() => Object.defineProperty(navigator, "gpu", { value: null }));
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
  await page.route("**/*", async route => {
    const u = new URL(route.request().url()), p = u.pathname;
    if (u.origin !== origin) return route.abort();
    if (p === "/s/" + key) return route.fulfill({ body: html, contentType: "text/html" });
    if (p === api) return route.fulfill({ json: project });
    if (p === api + "/file" && u.searchParams.get("path") === file.path) return route.fulfill({ body: scene });
    if (p.startsWith(api + "/replays/" + archive + "/") && /\/\d+$/.test(p)) {
      const i = Number(p.split("/").pop());
      if (i < m.sizes.length) {
        const packet = join(root, "p" + String(i).padStart(6, "0") + ".tgd");
        return route.fulfill({ path: packet }).catch(e => { errors.push(e.message); return route.abort(); });
      }
    }
    if (/^\/assets-[\w-]+\/[\w.-]+\.(js|png|css|svg)$/.test(p)) return route.fulfill({ path: join(dist, p) });
    return route.fulfill({ status: 204 });
  });
  await page.goto(origin + "/s/" + key + "?o=" + name + "&frame=" + samples[0]);
  const ready = () => page.waitForFunction(() => {
    const r = window.tule?.replay?.();
    if (r?.error) throw Error(r.error);
    return r?.frame;
  }, null, { timeout: 90000 });
  await ready();
  if (values.gpu || values.gl) await checkStudioMotion(page,!!values.gpu);
  for (const frame of samples) {
    const start = performance.now();
    await page.evaluate(f => tule.replay({ frame: f }), frame);
    await page.waitForFunction(() => {
      const r = tule.replay();
      if (r.error) throw Error(r.error);
      return r.settled;
    }, null, { timeout: 120000 });
    const elapsed = Math.round(performance.now() - start);
    const { state, link, png, interactive } = await page.evaluate(async () => {
      const interactive = tule.replay();
      const png = await tule.captureStudio({refine:true});
      return { state: tule.replay(), link: tule.viewLink(), png, interactive };
    });
    assert.equal(state.frame, frame);
    assert.equal(new URL(link).searchParams.get("frame"), String(frame));
    if (values.gl) assert.equal(state.kind, "WebGL 2");
    if (values.gpu) {
      assert.equal(state.kind, "WebGPU");
      if (state.triangles > 0) {
        assert(interactive.settled && interactive.traced);
        assert(interactive.samples >= 4 && interactive.samples <= 32 && interactive.samples % 4 === 0);
        assert(state.settled && state.traced && state.samples === 32);
      }
    }
    assert(png.startsWith("data:image/png;base64,"));
    const image = Buffer.from(png.split(",")[1], "base64");
    assert.deepEqual([image.readUInt32BE(16), image.readUInt32BE(20)], [state.width, state.height]);
    if (values.out) await writeFile(join(values.out, frame + ".png"), image);
    console.log(state.kind, "frame", frame, state.triangles, "triangles", interactive.samples, "samples in", elapsed, "ms, saved at", state.samples);
    if (values.rebuild && state.traced) {
      // Switching Studio off drops even the stable subtree. A fresh build
      // may put a face at a different index but should give the same picture.
      await page.evaluate(async () => {
        tule.studio(false);
        await tule.captureStudio();
      });
      await page.waitForFunction(() => !tule.studio().studio && tule.studio().settled);
      await page.evaluate(() => tule.studio(true));
      await page.waitForFunction(() => tule.studio().settled, null, { timeout: 120000 });
      const rebuilt = await page.evaluate(async () => {
        const png = await tule.captureStudio({refine:true});
        return { state: tule.replay(), png };
      });
      assert.equal(rebuilt.state.frame, frame);
      assert.equal(rebuilt.state.triangles, state.triangles);
      assert(rebuilt.state.traced && rebuilt.state.samples === state.samples);
      assert(rebuilt.png === png, "Rebuilding the hierarchy changed the image on frame " + frame);
    }
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}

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
  options: { gl: { type: "boolean" }, gpu: { type: "boolean" }, out: { type: "string" }, rebuild: { type: "boolean" }, reuse: {type: "boolean"} },
});
if (!folder || values.gl && values.gpu || (values.rebuild||values.reuse) && !values.gpu)
  throw Error("node qa/replay.mjs [--gl | --gpu [--rebuild] [--reuse]] [--out DIR] RECORDING [FRAME ...]");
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
      const regular = await page.evaluate(async () => {
        tule.studio(false);
        return (await tule.captureStudio())?.startsWith("data:image/png;base64,");
      });
      assert(regular,"Capture immediately after leaving Studio must wait for the regular view");
      await page.waitForFunction(() => !tule.studio().studio && tule.studio().settled);
      // Studio uses a small event index. WebGL expands the actual live
      // faces on first use, and must see exactly the same surfaces.
      const visible = await page.evaluate(() => tule.replay());
      assert.equal(visible.kind, "WebGL 2");
      assert.equal(visible.frame, state.frame);
      assert.equal(visible.triangles, state.triangles);
      const first = await page.evaluate(async () => {
        tule.studio(true);
        const png = await tule.captureStudio();
        return png?.startsWith("data:image/png;base64,") && tule.replay().traced;
      });
      assert(first,"Switching back must wait for a traced frame");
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
  if(values.reuse){
    // Fit under the interactive pixel budget at every GPU speed. The
    // second sweep draws the same positions in reverse, forcing fresh
    // rays at each pixel. Also test skips across the lookahead horizon.
    await page.setViewportSize({width:480,height:300});
    const first=samples[0], last=Math.min(first+47,m.frames);
    assert(last>first&&m.window>1,"Use a replay with motion after the first test frame");
    const frames=Array.from({length:last-first+1},(_,i)=>first+i);
    const compared=await page.evaluate(async frames=>{
      async function capture(frame){
        const state=await tule.replay({frame});
        if(state.frame!==frame||state.samples!==1||!state.traced)throw Error("Expected traced motion on frame "+frame);
        const png=await tule.captureStudio();
        if(!png)throw Error("Missing PNG");
        return png;
      }
      const forward=new Map();
      for(const f of frames)forward.set(f,await capture(f));
      for(const f of [...frames].reverse()){
        if(forward.get(f)!==await capture(f))throw Error("Forward/reverse mismatch on frame "+f);
      }
      for(const i of [1,4,15,33,34,46]){
        if(i<frames.length && forward.get(frames[i])!==await capture(frames[i]))
          throw Error("Seek mismatch on frame "+frames[i]);
      }
      return frames.length;
    },frames);
    console.log("Matched",compared,"forward and reverse motion frames");
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}

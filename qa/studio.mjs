// A small, fully local shared assembly, exercised in the built viewer.
// node web/build.mjs && node qa/studio.mjs [--gl] [--out /tmp/studio]
import assert from "node:assert/strict";
import { checkStudioRays } from "./studio-rays.mjs";
import { checkStudioMotion } from "./studio-motion.mjs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";

const { values } = parseArgs({ options: { gl: { type: "boolean" }, out: { type: "string" } } });
if (values.out) await mkdir(values.out, { recursive: true });
const dist = fileURLToPath(new URL("../web/dist/", import.meta.url));
const html = await readFile(join(dist, "index.html"));
const origin = "http://localhost",
  key = "tules_local_studio",
  api = "/api/share/" + key;

// The uncompressed mesh protocol lets us exercise the camera, glass,
// metallic paint and wood grain without an account or a CAD installation.
function box(name, color, material, center, size) {
  const positions = [],
    normals = [],
    indices = [],
    ids = [];
  for (let i = 0; i < 3; i++)
    for (const sign of [1, -1]) {
      const start = positions.length / 3;
      for (const [a, b] of [
        [-1, -1],
        [1, -1],
        [1, 1],
        [-1, 1],
      ]) {
        const t = [],
          n = [0, 0, 0];
        n[i] = t[i] = sign;
        t[(i + 1) % 3] = a * sign;
        t[(i + 2) % 3] = b;
        positions.push(...center.map((x, j) => x + 0.5 * t[j] * size[j]));
        normals.push(...n);
      }
      indices.push(...[0, 1, 2, 0, 2, 3].map((v) => v + start));
      ids.push(i * 2 + Number(sign > 0), i * 2 + Number(sign > 0));
    }
  const chunks = [];
  let at = 0;
  const append = (a) => {
    chunks.push(Buffer.from(a.buffer));
    const p = at;
    at += a.byteLength;
    return [p, a.byteLength];
  };
  const parts = [
    {
      name,
      color,
      material,
      positions: append(Float32Array.from(positions)),
      normals: append(Float32Array.from(normals)),
      indices: append(Uint32Array.from(indices)),
      faceIds: append(Uint32Array.from(ids)),
      edges: [at, 0],
    },
  ];
  const header = Buffer.from(JSON.stringify({ parts })),
    prefix = Buffer.alloc(4);
  prefix.writeUInt32LE(header.length);
  return Buffer.concat([prefix, header, ...chunks]);
}

const meshes = [
  box("Stand", "#b58150", { grain: [1, 0, 0] }, [0, 0, 6], [180, 120, 12]),
  box("Paint", "#ca212d", { coat: 0.45, metal: 0.2, roughness: 0.35 }, [15, 0, 52], [80, 45, 80]),
  box("Mirror", "#bcc8cc", { metal: 1, roughness: 0.1 }, [-53, 0, 62], [10, 90, 100]),
  box("Pane", "#5796a037", { roughness: 0.07 }, [0, -36, 60], [110, 2, 96]),
];
const files = meshes.map((b, k) => ({
  file: k + ".step",
  path: "outputs/study/" + k + ".step",
  size: b.length,
  hash: k.toString(16).padStart(32, "0"),
}));
const meta = {
  kind: "assembly",
  studio: { azimuth: -66, elevation: 19, fov: 30 },
  parts: files.map(({ file }) => ({ file })),
};
const project = { project: "local", at: 1, outputs: [{ name: "study", root: "outputs", changed: 1, files, meta }] };
const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1190, height: 710 }, serviceWorkers: "block" });
  if (values.gl) await page.addInitScript(() => Object.defineProperty(navigator, "gpu", { value: null }));
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  await page.route("**/*", async (route) => {
    const u = new URL(route.request().url()),
      p = u.pathname;
    if (u.origin !== origin) return route.abort();
    if (p === "/s/" + key) return route.fulfill({ body: html, contentType: "text/html" });
    if (p === api) return route.fulfill({ json: project });
    if (p === api + "/mesh") {
      const i = files.findIndex((f) => f.hash === u.searchParams.get("hash"));
      assert(i >= 0);
      return route.fulfill({ body: meshes[i] });
    }
    if (/^\/assets-[\w-]+\/[\w.-]+\.(js|css|png|svg)$/.test(p)) return route.fulfill({ path: join(dist, p) });
    return route.fulfill({ status: 204 });
  });
  await page.goto(origin + "/s/" + key + "?o=study&studio=1");
  await page.waitForFunction(() => window.tule?.studio()?.active);
  const capture = async (name) => {
    await page.waitForFunction(() => tule.studio()?.settled);
    const result = await page.evaluate(async () => {
      const png = await tule.captureStudio();
      const img = new Image();
      img.src = png;
      await img.decode();
      const c = document.createElement("canvas");
      c.width = img.width;
      c.height = img.height;
      const ctx = c.getContext("2d");
      ctx.drawImage(img, 0, 0);
      const pixels = ctx.getImageData(0, 0, c.width, c.height).data;
      let red = 0;
      for (let j = 0; j < pixels.length; j += 4)
        if (pixels[j] > pixels[j + 1] * 1.4 && pixels[j] > pixels[j + 2] * 1.4) red++;
      return { state: tule.studio(), png, red: red / (c.width * c.height) };
    });
    assert(result.red > 0.001 && result.red < 0.65, "Missing painted part in " + name);
    assert.equal(result.state.traced, !values.gl);
    assert.equal(result.state.samples, values.gl ? 0 : 32);
    const bytes = Buffer.from(result.png.split(",")[1], "base64");
    if (values.out) await writeFile(join(values.out, name + ".png"), bytes);
    console.log(name, result.state.samples, "samples", bytes.length, "bytes");
    return bytes;
  };
  const first = await capture("initial");
  if (!values.gl) await checkStudioRays(page);
  await checkStudioMotion(page, !values.gl);
  // Change the camera twice, including during refinement, to catch stale draws.
  await page.evaluate(() => tule.setCamera({ ...tule.getCamera(), azimuth: -38 }));
  await page.waitForTimeout(125);
  await page.evaluate(() => tule.setCamera({ ...tule.getCamera(), azimuth: -87 }));
  const second = await capture("rotated");
  assert(!first.equals(second));
  await page.evaluate(() => tule.section("z:60"));
  await page.waitForFunction(() => !tule.studio().active);
  const tracedCanvas = page.locator('#viewer canvas[aria-hidden="true"]');
  if (!values.gl) await tracedCanvas.waitFor({ state: "hidden" });
  await page.evaluate(() => tule.section(null));
  await page.setViewportSize({ width: 834, height: 772 });
  await capture("resized");
  await page.evaluate(() => tule.studio(false));
  await page.waitForFunction(() => !tule.studio().enabled);
  assert.equal(await tracedCanvas.count(), 0);
  await page.evaluate(() => tule.studio(true));
  await capture("again");
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}

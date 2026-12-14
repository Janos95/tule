import assert from "node:assert/strict";
import { pathShaders } from "../web/src/path-wgsl.js";

// Thin wall regressions. Each group is three vertices, a nearby secondary
// ray origin, and a unit vector pointing *away* from the surface. Also
// trace the reverse ray to catch fixes that silently delete thin faces.
// prettier-ignore
const probes=[
  [[21.0953007,45.2390213,-168.969437],[21.2244034,45.175354,-81.75],[21.0953007,45.2390213,-167.699997],[21.1520977,45.206459,-132.383026],[0.26038307,-0.553285897,-0.791249216]],
  [[-19.1150379,46.1477814,-81.75],[-19.5140476,45.9722137,-141.242554],[-19.5140476,45.9722137,-141.377258],[-19.2373753,46.0898361,-100.321342],[0.255783349,-0.357750118,0.898103356]],
  [[-47.5279083,-15.0888243,-184.973999],[-47.6828308,-14.578104,-84.8767166],[-47.6828308,-14.578104,-84.4967575],[-47.5836639,-14.8926516,-146.970825],[0.61131978,0.465572119,-0.639946282]],
  [[-47.1010895,16.4958515,-81.75],[-47.1773491,16.244463,-183.277313],[-47.1773491,16.244463,-184.883453],[-47.1091156,16.4541035,-96.9146042],[0.385029078,-0.552204907,-0.739474356]],
  [[-21.0953007,-45.2390213,-178.009308],[-21.1410637,-45.2164536,-81.75],[-21.0953007,-45.2390213,-174.041046],[-21.1177425,-45.2239571,-125.138962],[0.514735878,0.563792229,-0.645899117]],
  [[-21.1410637,-45.2164536,-81.75],[-21.0953007,-45.2390213,-170.317673],[-21.0953007,-45.2390213,-172.107437],[-21.1134567,-45.2289581,-134.768845],[0.352082819,0.563238502,-0.74752897]]
];

function distance([a, b, c, o, d]) {
  const diff = (x, y) => x.map((v, i) => v - y[i]);
  const dot = (x, y) => x.reduce((s, v, i) => s + v * y[i], 0);
  const p = diff(b, a),
    q = diff(c, a);
  const n = [p[1] * q[2] - p[2] * q[1], p[2] * q[0] - p[0] * q[2], p[0] * q[1] - p[1] * q[0]];
  return dot(n, diff(a, o)) / dot(n, d);
}

export async function checkStudioRays(page) {
  const shader =
    pathShaders().trace +
    `
@group(0) @binding(13) var<storage,read_write> distances:array<f32>;
@compute @workgroup_size(1)
fn probe(@builtin(global_invocation_id) gid:vec3u) {
  let i=gid.x/2u;
  let origin=bitcast<vec3f>(points[i*5u+3u].xyz);
  let dir=bitcast<vec3f>(points[i*5u+4u].xyz);
  let far=1000.;
  let miss=Contact(far,0u,vec2f(0.),0u);
  distances[gid.x]=walk(origin,select(dir,-dir,gid.x%2u!=0u),.0001,far,0x01000000u+i,0u,miss).t;
}`;
  const result = await page.evaluate(
    async ({ shader, probes }) => {
      const device = await (await navigator.gpu.requestAdapter()).requestDevice();
      try {
        const module = device.createShaderModule({ code: shader });
        const pipeline = await device.createComputePipelineAsync({
          layout: "auto",
          compute: { module, entryPoint: "probe" },
        });
        function input(binding, array) {
          const buffer = device.createBuffer({
            size: array.byteLength,
            usage: (binding === 0 ? GPUBufferUsage.UNIFORM : GPUBufferUsage.STORAGE) | GPUBufferUsage.COPY_DST,
          });
          device.queue.writeBuffer(buffer, 0, array);
          return { binding, resource: { buffer } };
        }
        const size = probes.length * 8;
        const result = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
        const copy = device.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
        const group = device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [
            input(0, new Float32Array(128)),
            input(6, new Float32Array(probes.flat().flatMap((x) => [...x, 0]))),
            input(7, new Uint32Array(probes.flatMap((_, i) => [5 * i, 5 * i + 1, 5 * i + 2, 0]))),
            input(8, new Uint32Array(16)),
            input(12, new Uint32Array(2)),
            { binding: 13, resource: { buffer: result } },
          ],
        });
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        pass.dispatchWorkgroups(2 * probes.length);
        pass.end();
        encoder.copyBufferToBuffer(result, 0, copy, 0, size);
        device.queue.submit([encoder.finish()]);
        await copy.mapAsync(GPUMapMode.READ);
        const hits = Array.from(new Float32Array(copy.getMappedRange()));
        copy.unmap();
        return hits;
      } finally {
        device.destroy();
      }
    },
    { probes, shader },
  );
  probes.forEach((p, i) => {
    const expected = distance(p.map((row) => row.map(Math.fround)));
    assert(expected < 0);
    assert.equal(result[2 * i], 1000, "False self-intersection on ray " + i);
    assert(Math.abs(result[2 * i + 1] + expected) < 2e-5, "Wrong reverse distance on ray " + i);
  });
}

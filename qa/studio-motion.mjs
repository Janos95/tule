import assert from "node:assert/strict";

// Exercise a camera change during refinement. Test the state of the real
// viewer after every submitted view, including intermediate drag positions.
export async function checkStudioMotion(page, gpu) {
  const states = await page.evaluate(async () => {
    const home = tule.getCamera();
    const observations = [];
    const frame = () => new Promise(requestAnimationFrame);
    for (let i = 1; i <= 9; i++) {
      tule.setCamera({ ...home, azimuth: home.azimuth + i });
      let state;
      for (let j = 0; j < 120; j++) {
        await frame();
        state = tule.studio();
        // Under load CAD can defer a draw until a GPU slot is free.
        if (!state.samples && !state.settled && state.enabled) continue;
        if (state.kind && state.samples !== 1 && !state.error) continue;
        break;
      }
      observations.push(state);
    }
    tule.setCamera(home);
    return observations;
  });
  for (const state of states) {
    assert.equal(state.traced, gpu);
    if (gpu) {
      assert.equal(state.samples, 1);
      assert.equal(state.settled, false);
    }
  }
}

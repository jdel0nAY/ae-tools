// node --test tests/   Step 1: frame range, clicks, several objects, Commercial-safe, one export for all objects.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const mock = require('./mock_mattedesk');
const md = require('../js/mdclient');
const flow = require('../js/flow');

// Like PF0025-01: a 50 fps ProRes movie, 257 frames, the last ~24 a logo card trimmed off with the out point.
const MOV = { layerName: 'PF0025-01_Clip-1_REC709_2K.mov', sourceName: 'PF0025-01_Clip-1_REC709_2K.mov',
  path: 'D:\\tests\\PF0025-01_Clip-1_REC709_2K.mov', fps: 50, width: 2048, height: 858, frames: 257,
  layerStart: 0, inPoint: 0, outPoint: 4.66 };

async function withMock(opts, fn) {
  const m = await mock.start(opts);
  try { return await fn(m, md.createClient({ port: m.port })); } finally { m.server.close(); }
}
const reqs = (m, method, re) => m.st.requests.filter(r => r.method === method && re.test(r.path));

test('workRange: out point is exclusive, offset from MatteDesk\'s first frame', () => {
  const r = flow.workRange(MOV, 1);
  assert.deepStrictEqual([r.first, r.last, r.count, r.whole], [1, 233, 233, false]);
  assert.deepStrictEqual(r.range, [1, 233]);
  const whole = flow.workRange(Object.assign({}, MOV, { outPoint: 257 / 50 }), 0);
  assert.deepStrictEqual([whole.first, whole.last, whole.whole, whole.range], [0, 256, true, null]);
  // layer moved later in the comp and trimmed at both ends
  const moved = flow.workRange(Object.assign({}, MOV, { layerStart: 2, inPoint: 2.5, outPoint: 4 }), 1001);
  assert.deepStrictEqual([moved.first, moved.last], [1026, 1100]);
  // an out point past the source end is clamped
  assert.strictEqual(flow.workRange(Object.assign({}, MOV, { outPoint: 99 }), 1).last, 257);
  assert.throws(() => flow.workRange(Object.assign({}, MOV, { inPoint: 3, outPoint: 3 }), 1), /no frame/);
});

test('clampPoints keeps clicks inside the plate', () => {
  assert.deepStrictEqual(flow.clampPoints([[-4, 10.4], [2050, 900]], 2048, 858), [[0, 10], [2047, 857]]);
});

test('frameFile fills the #### pattern', () => {
  assert.strictEqual(flow.frameFile('W/export/mattes/soldier/soldier_####.png', 7), 'W/export/mattes/soldier/soldier_0007.png');
});

test('Step 1: clicks key the object, work area from the layer, core export (Commercial-safe)', () =>
  withMock({ frames: 257, firstFrame: 1, width: 2048, height: 858, frameMs: 2 }, async (m, client) => {
    const pings = [];
    const res = await flow.runShot(client, MOV,
      [{ name: 'soldier', prompt: 'soldier', positive: [[1000, 500]], negative: [[2100, -5]] }],
      { commercialSafe: true }, { pingHost: () => { pings.push(1); return Promise.resolve('1'); } }, { pollMs: 20 });
    assert.strictEqual(res.ok, true, res.error);
    assert.deepStrictEqual(m.st.workArea, [1, 233]);
    const pts = reqs(m, 'POST', /\/points\/1$/);
    assert.strictEqual(pts.length, 1);
    assert.deepStrictEqual(pts[0].body, { positive: [[1000, 500]], negative: [[2047, 0]], prompt: 'soldier' });
    assert.strictEqual(reqs(m, 'POST', /\/detect$/).length, 0, 'clicks replace detect');
    assert.strictEqual(reqs(m, 'POST', /\/finalize$/).length, 0, 'Commercial-safe never runs MatAnyone2');
    const exp = reqs(m, 'POST', /^\/api\/export$/);
    assert.strictEqual(exp.length, 1);
    assert.deepStrictEqual(exp[0].body, { objects: ['soldier'], source: 'core', scope: 'work_area', format: 'png', multichannel: false });
    assert.strictEqual(res.source, 'core');
    assert.strictEqual(res.commercialOk, true);
    assert.deepStrictEqual(res.models, ['SAM 3.1']);
    assert.strictEqual(res.mattes.length, 1);
    assert.match(res.mattes[0].firstFile, /soldier\/soldier_0001\.png$/);
    assert.strictEqual(res.steps.find(s => s.stage === 'core').job.total, 233);
    assert.ok(res.hostPing && res.hostPing.count > 0);
  }));

test('Step 1: the prompt alone still uses detect + first candidate', () =>
  withMock({ frames: 10, frameMs: 2 }, async (m, client) => {
    const info = Object.assign({}, MOV, { fps: 24, frames: 10, outPoint: 10 / 24 });
    const res = await flow.runShot(client, info, [{ name: 'soldier', prompt: 'soldier' }], {}, {}, { pollMs: 10 });
    assert.strictEqual(res.ok, true, res.error);
    assert.strictEqual(m.st.workArea, null, 'whole source = no work area');
    assert.deepStrictEqual(reqs(m, 'POST', /\/detect$/)[0].body, { frame: 1001, prompt: 'soldier' });
    assert.strictEqual(reqs(m, 'POST', /^\/api\/export$/)[0].body.scope, 'all');
  }));

test('Step 1: two objects compute one by one, then ONE export with both', () =>
  withMock({ frames: 8, frameMs: 2 }, async (m, client) => {
    const info = Object.assign({}, MOV, { fps: 24, frames: 8, outPoint: 8 / 24 });
    const res = await flow.runShot(client, info, [
      { name: 'soldier', prompt: 'soldier' }, { name: 'car', prompt: 'car', positive: [[10, 10]] }], {}, {}, { pollMs: 10 });
    assert.strictEqual(res.ok, true, res.error);
    const order = m.st.requests.filter(r => /compute_all$|\/api\/export$/.test(r.path)).map(r => r.path);
    assert.deepStrictEqual(order, ['/api/object/soldier/compute_all', '/api/object/car/compute_all', '/api/export']);
    assert.deepStrictEqual(res.mattes.map(x => x.name), ['soldier', 'car']);
  }));

test('Step 1: Commercial-safe off runs MatAnyone2 and exports its result', () =>
  withMock({ frames: 6, frameMs: 2 }, async (m, client) => {
    const info = Object.assign({}, MOV, { fps: 24, frames: 6, outPoint: 6 / 24 });
    const res = await flow.runShot(client, info, [{ name: 'soldier', prompt: 'soldier' }], { commercialSafe: false }, {}, { pollMs: 10 });
    assert.strictEqual(res.ok, true, res.error);
    assert.deepStrictEqual(reqs(m, 'POST', /\/finalize$/)[0].body, { stage: 'matanyone' });
    assert.strictEqual(reqs(m, 'POST', /^\/api\/export$/)[0].body.source, 'matanyone');
    assert.strictEqual(res.commercialOk, false);
    assert.deepStrictEqual(res.models, ['SAM 3.1', 'MatAnyone2']);
  }));

test('Step 1: without MatAnyone2 installed it keeps the SAM 3.1 core and says so', () =>
  withMock({ frames: 6, frameMs: 2, finalizeError: 'ComfyUI: brakuje węzła MatAnyone2Video' }, async (m, client) => {
    const info = Object.assign({}, MOV, { fps: 24, frames: 6, outPoint: 6 / 24 });
    const logs = [];
    const res = await flow.runShot(client, info, [{ name: 'soldier', prompt: 'soldier' }], { commercialSafe: false }, { log: s => logs.push(s) }, { pollMs: 10 });
    assert.strictEqual(res.ok, true, res.error);
    assert.strictEqual(res.source, 'core');
    assert.strictEqual(reqs(m, 'POST', /^\/api\/export$/)[0].body.source, 'core');
    assert.ok(logs.some(s => /MatAnyone2 did not run .*no MatAnyone2Video node.*Keeping the SAM 3\.1 core/.test(s)), logs.join('\n'));
  }));

test('Step 1: clicks that find nothing stop with an English message', () =>
  withMock({ frames: 6, pointsEmpty: true }, async (m, client) => {
    const info = Object.assign({}, MOV, { fps: 24, frames: 6, outPoint: 6 / 24 });
    await assert.rejects(flow.runShot(client, info, [{ name: 'soldier', prompt: '', positive: [[5, 5]] }], {}, {}, { pollMs: 10 }),
      e => /^SAM 3\.1 found nothing at these clicks/.test(e.message));
    assert.strictEqual(reqs(m, 'POST', /compute_all$/).length, 0);
  }));

test('Step 1: refuses an object with no prompt and no click, and duplicate names', () =>
  withMock({}, async (m, client) => {
    await assert.rejects(flow.runShot(client, MOV, [{ name: 'a', prompt: ' ' }], {}), /needs a prompt or an include click/);
    await assert.rejects(flow.runShot(client, MOV, [{ name: 'a', prompt: 'x' }, { name: 'a', prompt: 'y' }], {}), /Two objects are called "a"/);
    await assert.rejects(flow.runShot(client, MOV, [], {}), /Add an object first/);
    assert.strictEqual(m.st.opened, null);
  }));

test('Step 1: waits for ComfyUI before the clicks are keyed', () =>
  withMock({ frames: 4, frameMs: 2 }, async (m, client) => {
    let calls = 0;
    const real = client.setPoints;
    client.setPoints = (...a) => (++calls < 3 ? Promise.reject(new Error('ComfyUI nie odpowiada (127.0.0.1:8000)')) : real(...a));
    const info = Object.assign({}, MOV, { fps: 24, frames: 4, outPoint: 4 / 24 });
    const res = await flow.runShot(client, info, [{ name: 's', prompt: 's', positive: [[1, 1]] }], {}, {}, { pollMs: 10, comfyEveryMs: 10, comfyWaitMs: 2000 });
    assert.strictEqual(res.ok, true, res.error);
    assert.strictEqual(calls, 3);
  }));

test('client: plate still and overlay come back as data URIs', () =>
  withMock({}, async (m, client) => {
    assert.match(await client.frameImage(1001), /^data:image\/jpeg;base64,/);
    assert.match(await client.objectOverlay('soldier', 1001), /^data:image\/png;base64,/);
  }));

test('mattesArgs: what the host script gets to build <shot>_MATTES', () => {
  const info = Object.assign({}, MOV, { compId: 7, layerIndex: 2, pixelAspect: 1, duration: 5.14 });
  const res = { shot: 'PF0025-01_Clip-1_REC709_2K', firstFrame: 1, range: { first: 1, last: 233 }, label: flow.MODELS.core.label,
    commercialOk: true, mattedesk: '0.63', mattes: [{ name: 'soldier', firstFile: 'W/soldier_0001.png' }] };
  const a = flow.mattesArgs(info, res);
  assert.deepStrictEqual([a.compId, a.layerIndex, a.fps, a.width, a.height, a.duration, a.firstFrame], [7, 2, 50, 2048, 858, 5.14, 1]);
  assert.deepStrictEqual(a.mattes, [{ name: 'soldier', firstFile: 'W/soldier_0001.png', startFrame: 1 }]);
  assert.match(a.label, /SAM 3\.1 core .* commercial use OK .* frames 1-233/);
  // the call string the panel sends is plain ES3 (object literal)
  assert.doesNotThrow(() => new Function('md2ae_buildMattes', 'return md2ae_buildMattes(' + JSON.stringify(a) + ')')(x => x));
});

test('explain: a missing Plate* node points at MatteDesk\'s ComfyUI-PlateMatte pack', () => {
  const s = flow.explain('ComfyUI: brakuje węzła PlateLoadEXR');
  assert.match(s, /^ComfyUI has no PlateLoadEXR node: MatteDesk's own node pack ComfyUI-PlateMatte/);
  assert.match(flow.explain('brakuje węzła SAM3_Detect'), /SAM 3\.1 in its core/);
});

test('english: MatteDesk progress labels and steps', () => {
  assert.strictEqual(flow.english('Przelicz nieaktualne: soldier'), 'Compute: soldier');
  assert.strictEqual(flow.english('Kadrowanie całego ujęcia F1→F257'), 'Crop pass over the whole source (by design; the matte uses your range) F1→F257');
  assert.strictEqual(flow.english('Rdzeń w przód F1→F233'), 'Core, forward F1→F233');
  assert.strictEqual(flow.english('Stabilizacja rdzenia 5/5'), 'Stabilising the core 5/5');
  assert.strictEqual(flow.english('SAM 3.1: zapis klatek do Comfy'), 'SAM 3.1: sending frames to ComfyUI');
  assert.strictEqual(flow.english('Something new'), 'Something new');
});

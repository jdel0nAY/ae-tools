// node --test tests/   Step 2: Update mattes (refine loop) and AE masks as keys.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const mock = require('./mock_mattedesk');
const md = require('../js/mdclient');
const flow = require('../js/flow');

const INFO = { layerName: 'clip.mov', sourceName: 'clip.mov', path: 'D:\\t\\clip.mov', fps: 24, width: 1280, height: 720,
  frames: 8, layerStart: 0, inPoint: 0, outPoint: 8 / 24 };

async function withMock(opts, fn) {
  const m = await mock.start(opts);
  try { return await fn(m, md.createClient({ port: m.port })); } finally { m.server.close(); }
}
const reqs = (m, method, re) => m.st.requests.filter(r => r.method === method && re.test(r.path));

test('Update mattes never re-keys: no detect, no points, recompute + export', () =>
  withMock({ frames: 8, frameMs: 2 }, async (m, client) => {
    m.st.objects.push({ name: 'soldier', prompts: ['soldier'] });
    const res = await flow.runShot(client, INFO, [{ name: 'soldier', prompt: 'soldier', positive: [[5, 5]] }],
      { update: true, commercialSafe: true }, {}, { pollMs: 10 });
    assert.strictEqual(res.ok, true, res.error);
    assert.strictEqual(res.update, true);
    assert.strictEqual(reqs(m, 'POST', /\/detect$|\/points\/|\/choose$/).length, 0);
    assert.strictEqual(reqs(m, 'POST', /compute_all$/).length, 1);
    assert.strictEqual(reqs(m, 'POST', /^\/api\/export$/)[0].body.source, 'core');
  }));

test('Update mattes refuses objects MatteDesk does not have', () =>
  withMock({}, async (m, client) => {
    await assert.rejects(flow.runShot(client, INFO, [{ name: 'ghost', prompt: '' }], { update: true }, {}, { pollMs: 10 }),
      /Not in MatteDesk yet: ghost/);
  }));

test('Update, not Commercial-safe: exports what is active in MatteDesk and labels it from the edge mode', () =>
  withMock({ frames: 4, frameMs: 2, activeEdge: 'vitmatte' }, async (m, client) => {
    m.st.objects.push({ name: 'soldier', prompts: [] });
    const res = await flow.runShot(client, Object.assign({}, INFO, { frames: 4, outPoint: 4 / 24 }), [{ name: 'soldier' }],
      { update: true, commercialSafe: false }, {}, { pollMs: 10 });
    assert.strictEqual(res.ok, true, res.error);
    assert.strictEqual(reqs(m, 'POST', /^\/api\/export$/)[0].body.source, 'active');
    assert.strictEqual(reqs(m, 'POST', /\/finalize$/).length, 0);
    assert.strictEqual(res.commercialOk, false);
    assert.deepStrictEqual(res.models, ['SAM 3.1', 'vitmatte']);
  }));

test('Update, not Commercial-safe, nothing current active: makes MatAnyone2 edges, then exports them', () =>
  withMock({ frames: 4, frameMs: 2, activeStale: true }, async (m, client) => {
    m.st.objects.push({ name: 'soldier', prompts: [] });
    const res = await flow.runShot(client, Object.assign({}, INFO, { frames: 4, outPoint: 4 / 24 }), [{ name: 'soldier' }],
      { update: true, commercialSafe: false }, {}, { pollMs: 10 });
    assert.strictEqual(res.ok, true, res.error);
    assert.deepStrictEqual(reqs(m, 'POST', /^\/api\/export$/).map(r => r.body.source), ['active', 'matanyone']);
    assert.strictEqual(reqs(m, 'POST', /\/finalize$/).length, 1);
    assert.deepStrictEqual(res.models, ['SAM 3.1', 'MatAnyone2']);
  }));

test('modelsOfEdges', () => {
  assert.strictEqual(flow.modelsOfEdges(['core', null]).commercialOk, true);
  assert.deepStrictEqual(flow.modelsOfEdges(['core', 'matanyone']).models, ['SAM 3.1', 'MatAnyone2']);
  assert.strictEqual(flow.modelsOfEdges(['ltx']).commercialOk, false);
});

const SHOT = { first: 1, range: { first: 1, last: 233 } };

test('keyFromMasks: AE masks become a polygon key on the current frame', () =>
  withMock({}, async (m, client) => {
    const r = await flow.keyFromMasks(client, SHOT, { name: 'soldier', prompt: 'soldier' }, {
      frameIndex: 10,
      masks: [{ name: 'Mask 1', mode: 'add', points: [[0, 0], [100, 0], [100, 100]] },
        { name: 'Mask 2', mode: 'remove', points: [[10, 10], [20, 10], [20, 20]] },
        { name: 'open', mode: 'add', points: [[1, 1], [2, 2]] }]
    });
    assert.deepStrictEqual(r, { name: 'soldier', frame: 11 });
    const k = reqs(m, 'POST', /\/keys\/11$/);
    assert.strictEqual(k.length, 1);
    assert.deepStrictEqual(k[0].body, { source: 'empty', polygons: [
      { mode: 'add', p: [[0, 0], [100, 0], [100, 100]] }, { mode: 'remove', p: [[10, 10], [20, 10], [20, 20]] }] });
    assert.deepStrictEqual(m.st.objects, [{ name: 'soldier', prompts: ['soldier'] }]);
  }));

test('keyFromMasks refuses no add mask, and a time outside the range', () =>
  withMock({}, async (m, client) => {
    await assert.rejects(flow.keyFromMasks(client, SHOT, { name: 's' }, { frameIndex: 0, masks: [{ mode: 'remove', points: [[0, 0], [1, 0], [1, 1]] }] }),
      /No usable mask/);
    await assert.rejects(flow.keyFromMasks(client, SHOT, { name: 's' }, { frameIndex: 240, masks: [{ mode: 'add', points: [[0, 0], [1, 0], [1, 1]] }] }),
      /outside the layer's in and out points \(frame 241, range 1-233\)/);
    assert.strictEqual(reqs(m, 'POST', /\/keys\//).length, 0);
  }));

test('Compute skips re-keying an object keyed from AE masks (no prompt, no clicks)', () =>
  withMock({ frames: 4, frameMs: 2 }, async (m, client) => {
    m.st.objects.push({ name: 'soldier', prompts: [] });
    const res = await flow.runShot(client, Object.assign({}, INFO, { frames: 4, outPoint: 4 / 24 }),
      [{ name: 'soldier', prompt: '', positive: [], negative: [], keyed: true }], {}, {}, { pollMs: 10 });
    assert.strictEqual(res.ok, true, res.error);
    assert.strictEqual(reqs(m, 'POST', /\/detect$|\/points\//).length, 0);
  }));

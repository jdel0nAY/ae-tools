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
    const ex = res.steps.filter(x => x.stage === 'export');
    assert.deepStrictEqual(ex.map(x => x.ok), [true, true]);
    assert.strictEqual(ex[0].skipped, 'nothing current active in MatteDesk');
  }));

test('modelsOfEdges', () => {
  assert.strictEqual(flow.modelsOfEdges(['core', null]).commercialOk, true);
  assert.deepStrictEqual(flow.modelsOfEdges(['core', 'matanyone']).models, ['SAM 3.1', 'MatAnyone2']);
  assert.strictEqual(flow.modelsOfEdges(['ltx']).commercialOk, false);
});

const SHOT = { first: 1, range: { first: 1, last: 233 } };

const inside = (q, b) => q[0] > b[0] && q[0] < b[2] && q[1] > b[1] && q[1] < b[3];

test('maskPoints: a loose rectangle gives include clicks deep inside and exclude clicks just outside', () => {
  const r = flow.maskPoints([{ mode: 'add', points: [[400, 200], [800, 200], [800, 500], [400, 500]] }], 1280, 720);
  assert.ok(r.positive.length >= 1 && r.positive.length <= 3);
  r.positive.forEach(q => assert.ok(inside(q, [440, 230, 760, 470]), 'deep inside: ' + q));
  assert.strictEqual(r.negative.length, 4);
  r.negative.forEach(q => assert.ok(!inside(q, [400, 200, 800, 500]), 'outside: ' + q));
});

test('maskPoints: a Subtract mask gets an exclude click inside it; no include click lands in it', () => {
  const hole = [[550, 300], [650, 300], [650, 400], [550, 400]];
  const r = flow.maskPoints([{ mode: 'add', points: [[400, 200], [800, 200], [800, 500], [400, 500]] }, { mode: 'remove', points: hole }], 1280, 720);
  assert.ok(r.negative.some(q => inside(q, [550, 300, 650, 400])));
  r.positive.forEach(q => assert.ok(!inside(q, [550, 300, 650, 400])));
  assert.ok(r.positive.length >= 1);
});

test('maskPoints: exclude clicks off the frame are dropped; no Add mask = no clicks', () => {
  const r = flow.maskPoints([{ mode: 'add', points: [[0, 0], [1279, 0], [1279, 719], [0, 719]] }], 1280, 720);
  assert.strictEqual(r.negative.length, 0);
  assert.ok(r.positive.length >= 1);
  assert.deepStrictEqual(flow.maskPoints([{ mode: 'remove', points: [[0, 0], [9, 0], [9, 9]] }], 1280, 720), { positive: [], negative: [] });
});

test('keyFromMasks: AE masks become SAM 3.1 clicks on the current frame, never a literal mask key', () =>
  withMock({}, async (m, client) => {
    const k = await flow.keyFromMasks(client, SHOT, { name: 'car', prompt: 'car' }, {
      frameIndex: 0, masks: [{ mode: 'add', points: [[400, 200], [800, 200], [800, 500], [400, 500]] }] }, {}, { width: 1280, height: 720 });
    assert.strictEqual(k.frame, 1);
    assert.strictEqual(reqs(m, 'POST', /\/keys\//).length, 0);
    const p = reqs(m, 'POST', /\/points\/1$/);
    assert.strictEqual(p.length, 1);
    assert.deepStrictEqual(p[0].body.positive, k.positive);
    assert.strictEqual(p[0].body.prompt, 'car');
    assert.strictEqual(k.sentKey, flow.keySig('car', k.positive, k.negative, 1));
  }));

test('keyFromMasks replaces the old polygon key from AE masks, but never a brush key made in MatteDesk', () =>
  withMock({ keptKinds: { car: 'polygon', soldier: 'brush' } }, async (m, client) => {
    m.st.objects.push({ name: 'car', prompts: [] }, { name: 'soldier', prompts: [] });
    const md = { frameIndex: 0, masks: [{ mode: 'add', points: [[400, 200], [800, 200], [800, 500], [400, 500]] }] };
    const size = { width: 1280, height: 720 };
    await flow.keyFromMasks(client, SHOT, { name: 'car' }, md, {}, size);
    assert.strictEqual(reqs(m, 'DELETE', /\/car\/keys\/1$/).length, 1);
    assert.strictEqual(reqs(m, 'POST', /\/car\/points\/1$/).length, 2);
    await assert.rejects(flow.keyFromMasks(client, SHOT, { name: 'soldier' }, md, {}, size), /has a brush key made in MatteDesk/);
    assert.strictEqual(reqs(m, 'DELETE', /\/soldier\//).length, 0);
  }));

test('keyFromMasks refuses no add mask, and a time outside the range', () =>
  withMock({}, async (m, client) => {
    const size = { width: 1280, height: 720 };
    await assert.rejects(flow.keyFromMasks(client, SHOT, { name: 's' }, { frameIndex: 0, masks: [{ mode: 'remove', points: [[0, 0], [100, 0], [100, 100]] }] }, {}, size),
      /No usable mask/);
    await assert.rejects(flow.keyFromMasks(client, SHOT, { name: 's' }, { frameIndex: 240, masks: [{ mode: 'add', points: [[0, 0], [100, 0], [100, 100]] }] }, {}, size),
      /outside the layer's in and out points \(frame 241, range 1-233\)/);
    assert.strictEqual(reqs(m, 'POST', /\/points\//).length, 0);
  }));

test('Compute does not re-key an object whose clicks and prompt are unchanged', () =>
  withMock({ frames: 4, frameMs: 2 }, async (m, client) => {
    const info = Object.assign({}, INFO, { frames: 4, outPoint: 4 / 24 });
    const o = { name: 'soldier', prompt: 'soldier', positive: [[5, 5]], negative: [] };
    const first = await flow.runShot(client, info, [o], { commercialSafe: true }, {}, { pollMs: 10 });
    assert.strictEqual(first.ok, true, first.error);
    assert.strictEqual(first.sentKeys[0], flow.keySig('soldier', [[5, 5]], [], 1001));
    const again = Object.assign({}, o, { sentKey: first.sentKeys[0] });
    await flow.runShot(client, info, [again], { commercialSafe: true }, {}, { pollMs: 10 });
    assert.strictEqual(reqs(m, 'POST', /\/points\//).length, 1);
    const moved = Object.assign({}, again, { positive: [[6, 5]] });
    await flow.runShot(client, info, [moved], { commercialSafe: true }, {}, { pollMs: 10 });
    assert.strictEqual(reqs(m, 'POST', /\/points\//).length, 2);
  }));

test('An object whose core is current in MatteDesk is not computed again', () =>
  withMock({ frames: 4, frameMs: 2, coreDone: ['soldier'] }, async (m, client) => {
    m.st.objects.push({ name: 'soldier', prompts: [] }, { name: 'car', prompts: [] });
    const res = await flow.runShot(client, Object.assign({}, INFO, { frames: 4, outPoint: 4 / 24 }), [{ name: 'soldier' }, { name: 'car' }],
      { update: true, commercialSafe: true }, {}, { pollMs: 10 });
    assert.strictEqual(res.ok, true, res.error);
    assert.deepStrictEqual(reqs(m, 'POST', /compute_all$/).map(r => r.path), ['/api/object/car/compute_all']);
    assert.strictEqual(res.steps[0].skipped, 'up to date');
  }));

test('MatteDesk dying mid compute ends the run with a plain message instead of waiting forever', () =>
  withMock({ frames: 50, frameMs: 5, dieOnCompute: true }, async (m, client) => {
    m.st.objects.push({ name: 'car', prompts: [] });
    const res = await flow.runShot(client, Object.assign({}, INFO, { frames: 50, outPoint: 50 / 24 }), [{ name: 'car' }],
      { update: true, commercialSafe: true }, {}, { pollMs: 10 });
    assert.strictEqual(res.ok, false);
    assert.match(res.error, /MatteDesk stopped answering/);
  }));

test('explain: out of memory and a dead server', () => {
  assert.match(flow.explain('Unable to allocate 17.7 MiB for an array with shape (804, 1920, 3) and data type float32'), /^Windows ran out of memory/);
  assert.match(flow.explain('CUDA out of memory. Tried to allocate 2.00 GiB'), /^The graphics card ran out of memory/);
  assert.match(flow.explain('connect ECONNREFUSED 127.0.0.1:8765'), /^MatteDesk stopped answering/);
});

test('Compute skips re-keying an object keyed from AE masks (no prompt, no clicks)', () =>
  withMock({ frames: 4, frameMs: 2 }, async (m, client) => {
    m.st.objects.push({ name: 'soldier', prompts: [] });
    const res = await flow.runShot(client, Object.assign({}, INFO, { frames: 4, outPoint: 4 / 24 }),
      [{ name: 'soldier', prompt: '', positive: [], negative: [], keyed: true }], {}, {}, { pollMs: 10 });
    assert.strictEqual(res.ok, true, res.error);
    assert.strictEqual(reqs(m, 'POST', /\/detect$|\/points\//).length, 0);
  }));

test('pickMaskTarget: a mask named after an object keys that object', () => {
  const objs = [{ name: 'soldier' }, { name: 'car' }];
  assert.deepStrictEqual(flow.pickMaskTarget(objs, 0, [{ name: 'Car ' }, { name: 'Mask 2' }]), { index: 1, byName: true });
  assert.deepStrictEqual(flow.pickMaskTarget(objs, 0, [{ name: 'Mask 1' }]), { index: 0, byName: false });
  const two = flow.pickMaskTarget(objs, 1, [{ name: 'car' }, { name: 'soldier' }]);
  assert.strictEqual(two.index, -1);
  assert.ok(/several objects \(car, soldier\)/.test(two.error));
});

test('explain: a cancel reads just "Cancelled."', () => {
  assert.strictEqual(flow.explain('Przerwane przez użytkownika'), 'Cancelled.');
});

test('sceneRows: default prompts front first, one row per prompt, names already in the list skipped', () => {
  assert.deepStrictEqual(flow.SCENE_PROMPTS, ['hair', 'person', 'car', 'tree', 'building', 'road', 'ground', 'sky']);
  const rows = flow.sceneRows('hair, Person\nsky; car ;; ', [{ name: 'car' }]);
  assert.deepStrictEqual(rows.map(r => [r.name, r.prompt, r.scene]), [['hair', 'hair', true], ['Person', 'Person', true], ['sky', 'sky', true]]);
  assert.deepStrictEqual(flow.sceneRows('hair, hair', []).length, 1);
});

test('Whole scene: a prompt SAM finds nothing for is left out; the rest computes and exports front first', () =>
  withMock({ frames: 4, frameMs: 2, detectNoneFor: ['sky'] }, async (m, client) => {
    const logs = [];
    const res = await flow.runShot(client, Object.assign({}, INFO, { frames: 4, outPoint: 4 / 24 }),
      flow.sceneRows('hair, person, sky', []), { commercialSafe: true }, { log: s => logs.push(s) }, { pollMs: 10 });
    assert.strictEqual(res.ok, true, res.error);
    assert.deepStrictEqual(res.mattes.map(x => [x.name, x.depth]), [['hair', 0], ['person', 1]]);
    assert.deepStrictEqual(reqs(m, 'POST', /^\/api\/export$/)[0].body.objects, ['hair', 'person']);
    assert.strictEqual(reqs(m, 'POST', /compute_all$/).length, 2);
    assert.ok(logs.some(l => /No sky in this shot: "sky" left out/.test(l)), logs.join('\n'));
    assert.deepStrictEqual(res.sentKeys.map(Boolean), [true, true, false]);
  }));

test('Whole scene: your own object that finds nothing still stops the run; all scene prompts missing stops too', () =>
  withMock({ frames: 4, frameMs: 2, detectNoneFor: ['ghost', 'sky'] }, async (m, client) => {
    const info = Object.assign({}, INFO, { frames: 4, outPoint: 4 / 24 });
    await assert.rejects(flow.runShot(client, info, [{ name: 'ghost', prompt: 'ghost', positive: [], negative: [] }], {}, {}, { pollMs: 10 }),
      /found nothing for "ghost"/);
    await assert.rejects(flow.runShot(client, info, flow.sceneRows('sky', []), {}, {}, { pollMs: 10 }), /found none of the objects/);
  }));

test('Whole scene update: rows never made in MatteDesk are left out, not "compute them first"', () =>
  withMock({ frames: 4, frameMs: 2 }, async (m, client) => {
    m.st.objects.push({ name: 'person', prompts: ['person'] });
    const res = await flow.runShot(client, Object.assign({}, INFO, { frames: 4, outPoint: 4 / 24 }),
      flow.sceneRows('person, sky', []), { update: true, commercialSafe: true }, {}, { pollMs: 10 });
    assert.strictEqual(res.ok, true, res.error);
    assert.deepStrictEqual(res.mattes.map(x => x.name), ['person']);
  }));

test('Whole scene: Compute deletes the empty object it made for a prompt not found, so Update works after it', () =>
  withMock({ frames: 4, frameMs: 2, detectNoneFor: ['hair'] }, async (m, client) => {
    const info = Object.assign({}, INFO, { frames: 4, outPoint: 4 / 24 });
    const rows = flow.sceneRows('hair, person', []);
    let res = await flow.runShot(client, info, rows, { commercialSafe: true }, {}, { pollMs: 10 });
    assert.strictEqual(res.ok, true, res.error);
    assert.deepStrictEqual(m.st.objects.map(o => o.name), ['person']);
    assert.strictEqual(reqs(m, 'DELETE', /^\/api\/object\/hair$/).length, 1);
    res = await flow.runShot(client, info, rows, { update: true, commercialSafe: true }, {}, { pollMs: 10 });
    assert.strictEqual(res.ok, true, res.error);
    assert.deepStrictEqual(res.mattes.map(x => x.name), ['person']);
  }));

test('Whole scene: an object that was already in MatteDesk is never deleted', () =>
  withMock({ frames: 4, frameMs: 2, detectNoneFor: ['sky'] }, async (m, client) => {
    m.st.objects.push({ name: 'sky', prompts: ['sky'] });
    const res = await flow.runShot(client, Object.assign({}, INFO, { frames: 4, outPoint: 4 / 24 }),
      flow.sceneRows('person, sky', []), { commercialSafe: true }, {}, { pollMs: 10 });
    assert.strictEqual(res.ok, true, res.error);
    assert.strictEqual(reqs(m, 'DELETE', /^\/api\/object\//).length, 0);
  }));

test('Whole scene: another SAM 3.1 failure still stops the run (only "zero masks" means not found)', () =>
  withMock({ frames: 4, frameMs: 2, detectErrors: ['SAM 3.1 nie powiódł się: Błąd w węźle SAM3_Detect: boom'] }, async (m, client) => {
    await assert.rejects(flow.runShot(client, Object.assign({}, INFO, { frames: 4, outPoint: 4 / 24 }),
      flow.sceneRows('person', []), { commercialSafe: true }, {}, { pollMs: 10 }), /SAM3_Detect: boom/);
  }));

test('Progress reads that fail now and then are logged once per job', () =>
  withMock({ frames: 10, frameMs: 20, dropEveryOtherJobs: true }, async (m, client) => {
    const logs = [];
    const r = await flow.followJob(client, () => client.computeAll('ball'), 'compute_all', { log: s => logs.push(s) }, { pollMs: 5 }, []);
    assert.strictEqual(r.ok, true, r.error);
    assert.ok(m.st.jobReads > 6, 'reads: ' + m.st.jobReads);
    assert.strictEqual(logs.filter(l => /Progress read failed/.test(l)).length, 1, logs.join('\n'));
  }));

const BOX = [[400, 200], [800, 200], [800, 500], [400, 500]], HOLE = [[550, 300], [650, 300], [650, 400], [550, 400]];
const SIZE = { width: 1280, height: 720 };

test('keyFromMasks cuts every Subtract mask out of the key SAM made', () =>
  withMock({}, async (m, client) => {
    const k = await flow.keyFromMasks(client, SHOT, { name: 'car', prompt: 'car' },
      { frameIndex: 4, masks: [{ mode: 'add', points: BOX }, { mode: 'remove', points: HOLE }] }, {}, SIZE);
    const order = m.st.requests.filter(r => /\/(points|keys)\//.test(r.path)).map(r => r.path);
    assert.deepStrictEqual(order, ['/api/object/car/points/5', '/api/object/car/keys/5']);
    const cut = reqs(m, 'POST', /\/keys\/5$/)[0].body;
    assert.strictEqual(cut.source, 'core', 'the cut starts from the frame\'s own key');
    assert.deepStrictEqual(cut.polygons, [{ mode: 'remove', p: HOLE }]);
    assert.deepStrictEqual([cut.positive, cut.negative], [k.positive, k.negative]);
    assert.deepStrictEqual(k.cuts, { frame: 5, polygons: [HOLE] });
  }));

test('new clicks on the first frame make a new key: the cuts are laid on it again, on their own frame only', () =>
  withMock({}, async (m, client) => {
    const o = { name: 'car', prompt: 'car', positive: [[450, 250]], negative: [], cuts: { frame: 1, polygons: [HOLE] } };
    await flow.keyObject(client, o, 1, SIZE, {});
    assert.strictEqual(reqs(m, 'POST', /\/car\/keys\/1$/).length, 1);
    await flow.keyObject(client, o, 1, SIZE, {});   // unchanged: no new key, no second cut
    assert.strictEqual(reqs(m, 'POST', /\/car\/keys\//).length, 1);
    await flow.keyObject(client, o, 3, SIZE, {});   // the layer was trimmed: the cut belongs to another frame
    assert.strictEqual(reqs(m, 'POST', /\/car\/keys\//).length, 1);
    const p = { name: 'bus', prompt: 'bus', positive: [], negative: [], cuts: { frame: 1, polygons: [HOLE] } };
    await flow.keyObject(client, p, 1, SIZE, {});   // keyed from the prompt alone
    assert.strictEqual(reqs(m, 'POST', /\/bus\/keys\/1$/).length, 1);
  }));

test('Subtract masks that cover the whole object stop with a clear message', () =>
  withMock({ cutsAll: true }, async (m, client) => {
    await assert.rejects(flow.keyFromMasks(client, SHOT, { name: 'car' },
      { frameIndex: 0, masks: [{ mode: 'add', points: BOX }, { mode: 'remove', points: HOLE }] }, {}, SIZE), /Subtract masks leave nothing of "car"/);
  }));

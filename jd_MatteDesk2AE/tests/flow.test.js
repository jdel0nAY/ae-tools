// node --test tests/   (Node 18+). No GPU, no AE: runs the client and the Compute flow against tests/mock_mattedesk.js.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const mock = require('./mock_mattedesk');
const md = require('../js/mdclient');
const flow = require('../js/flow');

const INFO = { layerName: 'standin_[1001-1020].png', sourceName: 'standin_[1001-1020].png', path: 'D:\\shots\\sh010\\standin_1001.png', fps: 24, width: 1280, height: 720, frames: 20 };

async function withMock(opts, fn) {
  const m = await mock.start(opts);
  try { return await fn(m, md.createClient({ port: m.port })); } finally { m.server.close(); }
}

test('sequencePattern turns a frame path into a #### pattern', () => {
  const s = flow.sequencePattern('D:\\shots\\plate.1001.exr');
  assert.strictEqual(s.isSequence, true);
  assert.strictEqual(s.firstFrame, 1001);
  assert.strictEqual(path.basename(s.pattern), 'plate.####.exr');
  assert.strictEqual(flow.sequencePattern('D:\\shots\\clip.mov').isSequence, false);
  assert.strictEqual(flow.sequencePattern('D:\\shots\\noframe.png').isSequence, false);
});

test('names, work folder and colour space', () => {
  assert.strictEqual(flow.safeName('standin_[1001-1048].png'), 'standin');
  assert.strictEqual(flow.safeName('  '), 'shot');
  assert.strictEqual(flow.workDirFor(INFO), path.join('D:\\shots\\sh010', '_md2ae', 'standin'));
  assert.strictEqual(flow.colorspaceFor('a_1001.png'), 'sRGB');
  assert.strictEqual(flow.colorspaceFor('a_1001.exr'), null);
  assert.strictEqual(flow.colorspaceFor('a.mov'), null);
});

test('error detail comes from the FastAPI body', () => {
  assert.strictEqual(md.detailOf({ detail: 'Trwa: x' }), 'Trwa: x');
  assert.strictEqual(md.detailOf({ detail: [{ msg: 'field required' }] }), 'field required');
  assert.strictEqual(md.detailOf({ detail: { detail: 'inner' } }), 'inner');
});

test('Compute: opens the shot, keys the object, follows progress to the end', () => withMock({ frames: 20, frameMs: 30 }, async (m, client) => {
  const seen = { progress: 0, thumbs: 0, pings: 0 };
  const res = await flow.runCompute(client, INFO, { name: 'ball', prompt: 'red ball' }, {
    progress: () => { seen.progress++; },
    thumb: uri => { seen.thumbs++; assert.ok(uri.startsWith('data:image/jpeg;base64,')); },
    pingHost: () => { seen.pings++; return Promise.resolve('1'); }
  }, { pollMs: 50 });
  assert.strictEqual(res.ok, true, res.error);
  assert.strictEqual(res.job.state, 'done');
  assert.strictEqual(res.job.done, 20);
  assert.ok(seen.progress > 2 && seen.thumbs > 0 && seen.pings > 2);
  assert.ok(res.hostPing && res.hostPing.count === seen.pings);
  const o = m.st.opened;
  assert.strictEqual(path.basename(o.plates.beauty), 'standin_####.png');
  assert.strictEqual(o.colorspace, 'sRGB');
  assert.strictEqual(o.fps, 24);
  assert.deepStrictEqual(m.st.objects, [{ name: 'ball', prompts: ['red ball'] }]);
  const det = m.st.requests.find(r => r.path.endsWith('/detect'));
  assert.deepStrictEqual(det.body, { frame: 1001, prompt: 'red ball' });
}));

test('Compute reuses an existing object', () => withMock({ frames: 4, frameMs: 10 }, async (m, client) => {
  m.st.objects.push({ name: 'ball', prompts: ['red ball'] });
  const res = await flow.runCompute(client, INFO, { name: 'ball', prompt: 'red ball' }, {}, { pollMs: 20 });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(m.st.requests.filter(r => r.method === 'POST' && r.path === '/api/object').length, 0);
}));

test('Compute refuses when MatteDesk is busy', () => withMock({ busy: true }, async (m, client) => {
  await assert.rejects(flow.runCompute(client, INFO, { name: 'ball', prompt: 'red ball' }, {}), /busy/);
  assert.strictEqual(m.st.opened, null);
}));

test('Compute stops with a clear message when nothing is found', () => withMock({ detectNone: true }, async (m, client) => {
  await assert.rejects(flow.runCompute(client, INFO, { name: 'ball', prompt: 'unicorn' }, {}), /found nothing for "unicorn"/);
}));

test('Compute needs a prompt', () => withMock({}, async (m, client) => {
  await assert.rejects(flow.runCompute(client, INFO, { name: 'ball', prompt: ' ' }, {}), /prompt/);
}));

test('Cancel stops the job and reports it', () => withMock({ frames: 200, frameMs: 20 }, async (m, client) => {
  let n = 0;
  const res = await flow.runCompute(client, INFO, { name: 'ball', prompt: 'red ball' }, {
    progress: () => { n++; }, isCancelled: () => n >= 2
  }, { pollMs: 40 });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.job.state, 'cancelled');
  assert.strictEqual(res.error, 'Cancelled.');
}));

test('the event loop stays free while a long job runs', () => withMock({ frames: 40, frameMs: 25 }, async (m, client) => {
  const meter = flow.startStallMeter(50);
  const res = await flow.runCompute(client, INFO, { name: 'ball', prompt: 'red ball' }, {}, { pollMs: 50 });
  const s = meter.stop();
  assert.strictEqual(res.ok, true);
  assert.ok(s.ticks > 10, 'timer ticked ' + s.ticks + ' times');
  assert.ok(s.worstLateMs < 200, 'worst delay ' + s.worstLateMs + ' ms');
}));

test('waitUntilUp gives up with a readable message', async () => {
  const client = md.createClient({ port: 9 });
  await assert.rejects(md.waitUntilUp(client, 300, 50), /did not start/);
});

test('findPython prefers the installer\'s python folder', () => {
  assert.strictEqual(md.findPython(path.join(__dirname, 'no-such-folder')), null);
});

test('explain puts known MatteDesk messages in English and keeps the original', () => {
  const s = flow.explain('Comfy odrzucił graf SAM 3.1: W ComfyUI brakuje węzła SAM3_Detect – Doktor → Zainstaluj');
  assert.match(s, /^ComfyUI has no SAM3_Detect node/);
  assert.match(s, /\(MatteDesk: Comfy odrzucił/);
  assert.match(flow.explain('ComfyUI nie odpowiada (127.0.0.1:8000)'), /^ComfyUI is not answering/);
  assert.strictEqual(flow.explain('Something else'), 'Something else');
});

test('runCompute waits while ComfyUI is still starting, then computes', () => withMock(
  { frames: 3, detectErrors: ['ComfyUI nie odpowiada (127.0.0.1:8000)', 'ComfyUI nie odpowiada (127.0.0.1:8000)'] },
  async (m, client) => {
    const statuses = [];
    const res = await flow.runCompute(client, INFO, { name: 'ball', prompt: 'red ball' },
      { status: s => statuses.push(s) }, { pollMs: 20, comfyEveryMs: 10, comfyWaitMs: 5000 });
    assert.strictEqual(res.ok, true);
    assert.ok(statuses.includes('Waiting for ComfyUI to start…'));
    assert.strictEqual(m.st.requests.filter(r => /\/detect$/.test(r.path)).length, 3);
  }));

test('runCompute stops with an English message when ComfyUI lacks a node', () => withMock(
  { detectErrors: ['Comfy odrzucił graf SAM 3.1: W ComfyUI brakuje węzła SAM3_Detect – Doktor → Zainstaluj'] },
  async (m, client) => {
    await assert.rejects(flow.runCompute(client, INFO, { name: 'ball', prompt: 'red ball' }, {}, { pollMs: 20, comfyEveryMs: 10 }),
      e => /^ComfyUI has no SAM3_Detect node/.test(e.message) && e.status === 409);
    assert.strictEqual(m.st.requests.filter(r => /\/detect$/.test(r.path)).length, 1);   // not retried
  }));

test('runCompute gives up when ComfyUI never comes up', () => withMock(
  { detectErrors: Array(50).fill('ComfyUI nie odpowiada (127.0.0.1:8000)') },
  async (m, client) => {
    await assert.rejects(flow.runCompute(client, INFO, { name: 'ball', prompt: 'red ball' }, {}, { pollMs: 20, comfyEveryMs: 10, comfyWaitMs: 60 }),
      e => /^ComfyUI is not answering/.test(e.message));
  }));

test('explain covers a missing model file', () => {
  const s = flow.explain('Brak modelu SAM 3.1: checkpoints/sam3.1_multiplex_fp16.safetensors – Doktor → „Zainstaluj” przy „Model: SAM 3.1”');
  assert.match(s, /^MatteDesk cannot find the SAM 3\.1 model file \(checkpoints\/sam3\.1_multiplex_fp16\.safetensors\)/);
});

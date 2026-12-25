// node --test tests/*.test.js   MatteDesk 0.72 goes quiet for a while after it opens a new shot: wait for it, don't stop the run.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const mock = require('./mock_mattedesk');
const md = require('../js/mdclient');
const flow = require('../js/flow');

const MOV = { path: 'D:\\tests\\plate.mov', layerName: 'plate.mov', fps: 24, width: 1280, height: 720, frames: 20,
  layerStart: 0, inPoint: 0, outPoint: 10 / 24 };

test('opening a shot waits for a MatteDesk that is quiet longer than the server check allows', async () => {
  const m = await mock.start({ stall: [{ path: /^\/api\/version/, ms: 3000 }, { path: /work_area/, ms: 10500 }] });
  try {
    const shot = await flow.prepareShot(md.createClient({ port: m.port }), MOV, {});
    assert.strictEqual(shot.version, '0.63-mock');
    assert.deepStrictEqual(m.st.workArea, [shot.range.first, shot.range.last]);
  } finally { m.server.close(); }
});

test('every short call of a run waits; only the server check and the progress reads give up early', async () => {
  const stall = [/^\/api\/version/, /^\/api\/jobs$/, /work_area/, /^\/api\/objects/, /^\/api\/object$/, /choose/, /stages/]
    .map(path => ({ path, ms: 300 }));
  const m = await mock.start({ stall, frameMs: 5 });
  try {
    const client = md.createClient({ port: m.port, quickMs: 100, waitMs: 5000 });
    await assert.rejects(client.version(), e => e.code === 'ETIMEDOUT');
    const res = await flow.runShot(client, MOV, [{ name: 'soldier', prompt: 'soldier', positive: [], negative: [] }],
      { commercialSafe: true }, {}, { pollMs: 20 });
    assert.strictEqual(res.ok, true, res.error);
  } finally { m.server.close(); }
});

test('a MatteDesk that is not running is still reported at once', async () => {
  const m = await mock.start();
  await new Promise(r => m.server.close(r));
  const t0 = Date.now();
  await assert.rejects(flow.prepareShot(md.createClient({ port: m.port }), MOV, {}), /ECONNREFUSED/);
  assert.ok(Date.now() - t0 < 3000);
});

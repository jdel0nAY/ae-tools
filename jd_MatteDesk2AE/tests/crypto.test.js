// Step 3: Cryptomatte through jd_exrc. A fake CLI (fake_exrc.js) stands in for the real one.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const crypto = require('../js/crypto');

const FAKE = path.join(__dirname, 'fake_exrc.js');
const viaNode = env => (exe, args, opts) => spawn(process.execPath, [FAKE].concat(args), Object.assign({}, opts, { env: Object.assign({}, process.env, env) }));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'md2ae-crypto-'));
const MATTES = [
  { name: 'soldier', pattern: 'D:\\x\\soldier\\soldier_####.png', depth: 0 },
  { name: 'car', pattern: 'D:\\x\\car\\car_####.png', depth: 1 }
];

test('cryptoJob: front object first, priority mode, explicit range, "rest" for the rest of the frame', () => {
  const job = crypto.cryptoJob({ mattes: [MATTES[1], MATTES[0]], output: 'D:\\w\\cryptomatte\\s_CryptoMatte.####.exr', range: { first: 1, last: 233 } });
  assert.strictEqual(job.frames, '1-233');
  assert.strictEqual(job.output, 'D:/w/cryptomatte/s_CryptoMatte.####.exr');
  const c = job.cryptomattes[0];
  assert.deepStrictEqual([c.name, c.mode, c.ranks, c.background], ['CryptoMatte', 'priority', 6, 'rest']);
  assert.deepStrictEqual(c.objects, [
    { name: 'soldier', src: 'D:/x/soldier/soldier_####.png', channel: 'R' },
    { name: 'car', src: 'D:/x/car/car_####.png', channel: 'R' }]);
  assert.deepStrictEqual(job.layers, []);
});

test('cryptoJob: unknown depth keeps list order after known ones; duplicate or no mattes refused', () => {
  const job = crypto.cryptoJob({ mattes: [{ name: 'a', pattern: 'a_####.png' }, { name: 'b', pattern: 'b_####.png', depth: 3 }, { name: 'c', pattern: 'c_####.png' }],
    output: 'o.####.exr', range: { first: 5, last: 6 } });
  assert.deepStrictEqual(job.cryptomattes[0].objects.map(o => o.name), ['b', 'a', 'c']);
  assert.throws(() => crypto.cryptoJob({ mattes: [], output: 'o', range: { first: 1, last: 1 } }), /No mattes/);
  assert.throws(() => crypto.cryptoJob({ mattes: [MATTES[0], MATTES[0]], output: 'o', range: { first: 1, last: 1 } }), /Two mattes are called "soldier"/);
});

test('backgroundName never takes an object\'s name', () => {
  assert.strictEqual(crypto.backgroundName(['car']), 'rest');
  assert.strictEqual(crypto.backgroundName(['Rest', 'car']), 'rest_of_frame');
  assert.strictEqual(crypto.backgroundName(['rest', 'rest_of_frame', 'rest_of_frame_bg']), 'rest2');
});

test('exrcCandidates: Settings first, then the ae-tools checkout next to the panel, then AE ScriptUI Panels', () => {
  const c = crypto.exrcCandidates('E:\\tools', 'D:\\ae-tools\\jd_MatteDesk2AE', ['C:\\Program Files\\Adobe\\Adobe After Effects 2026']);
  assert.strictEqual(c[0], path.join('E:\\tools', 'jd_exrc.exe'));
  assert.ok(c.indexOf(path.join('D:\\ae-tools', 'jd_EXRCompiler', 'cli', 'build', 'cli', 'Release', 'jd_exrc.exe')) > 0);
  assert.ok(c.indexOf(path.join('C:\\Program Files\\Adobe\\Adobe After Effects 2026', 'Support Files', 'Scripts', 'ScriptUI Panels', 'jd_exrc.exe')) > 0);
  assert.strictEqual(crypto.exrcCandidates('E:\\bin\\jd_exrc.exe', null, [])[0], 'E:\\bin\\jd_exrc.exe');
  assert.strictEqual(crypto.findExrc(c, p => /Release/.test(p)), c.find(p => /Release/.test(p)));
  assert.strictEqual(crypto.findExrc(c, () => false), null);
});

test('clearOldFrames removes only our own frames', () => {
  const d = tmp();
  ['s_CryptoMatte.0001.exr', 's_CryptoMatte.0257.exr', 's_CryptoMatte.job.json', 'other.0001.exr'].forEach(f => fs.writeFileSync(path.join(d, f), 'x'));
  assert.strictEqual(crypto.clearOldFrames(d, 's_CryptoMatte'), 2);
  assert.deepStrictEqual(fs.readdirSync(d).sort(), ['other.0001.exr', 's_CryptoMatte.job.json']);
});

test('makeCryptomatte: job file, run with --frames/--json-log/--check, progress per frame, first frame on disk', async () => {
  const d = tmp(), argsFile = path.join(d, 'args.json');
  fs.mkdirSync(path.join(d, 'cryptomatte'));
  fs.writeFileSync(path.join(d, 'cryptomatte', 'sh_CryptoMatte.0300.exr'), 'old');   // a frame of an older, longer range
  const seen = [];
  const r = await crypto.makeCryptomatte({ exe: 'jd_exrc', workDir: d, shot: 'sh', range: { first: 10, last: 12 }, mattes: MATTES },
    { progress: (n, t) => seen.push(n + '/' + t) }, { spawn: viaNode({ FAKE_EXRC_ARGS: argsFile }) });
  assert.strictEqual(r.ok, true, r.error);
  assert.deepStrictEqual([r.frames, r.total, r.code], [3, 3, 0]);
  assert.deepStrictEqual(seen, ['1/3', '2/3', '3/3']);
  assert.strictEqual(r.firstFile, path.join(d, 'cryptomatte', 'sh_CryptoMatte.0010.exr'));
  assert.deepStrictEqual([r.objects, r.background], [['soldier', 'car'], 'rest']);
  assert.ok(!fs.existsSync(path.join(d, 'cryptomatte', 'sh_CryptoMatte.0300.exr')), 'old frame left behind');
  const args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
  assert.deepStrictEqual(args.slice(0, 6), ['run', r.jobFile, '--frames', '10-12', '--json-log', '--check']);
  assert.strictEqual(args[args.indexOf('--log-file') + 1], r.logFile);
  assert.strictEqual(JSON.parse(fs.readFileSync(r.jobFile, 'utf8')).frames, '10-12');
});

test('runExrc: exit codes 1, 2, 3 become plain messages', async () => {
  const d = tmp();
  const o = { exe: 'jd_exrc', workDir: d, shot: 'sh', range: { first: 1, last: 2 }, mattes: MATTES };
  let r = await crypto.makeCryptomatte(o, null, { spawn: viaNode({ FAKE_EXRC_EXIT: '1' }) });
  assert.deepStrictEqual([r.ok, r.code], [false, 1]);
  assert.match(r.error, /fails the spec check: check failed on frame 1/);
  r = await crypto.makeCryptomatte(o, null, { spawn: viaNode({ FAKE_EXRC_EXIT: '2' }) });
  assert.match(r.error, /refused the job/);
  r = await crypto.makeCryptomatte(o, null, { spawn: viaNode({ FAKE_EXRC_EXIT: '3' }) });
  assert.match(r.error, /file error\): cannot open D:\/x\/soldier/);
});

test('runExrc: Cancel kills the child; a missing exe is a message, not a crash', async () => {
  const d = tmp();
  let cancel = false;
  setTimeout(() => { cancel = true; }, 300);
  const r = await crypto.makeCryptomatte({ exe: 'jd_exrc', workDir: d, shot: 'sh', range: { first: 1, last: 2 }, mattes: MATTES },
    { isCancelled: () => cancel }, { spawn: viaNode({ FAKE_EXRC_HANG: '1' }), pollMs: 50 });
  assert.deepStrictEqual([r.ok, r.error], [false, 'Cancelled.']);
  const m = await crypto.runExrc(path.join(d, 'no_such_jd_exrc.exe'), path.join(d, 'j.json'), { first: 1, last: 1 });
  assert.strictEqual(m.ok, false);
  assert.match(m.error, /Could not start jd_exrc/);
});

// The real CLI on two tiny mattes, when this checkout has a build of jd_EXRCompiler next to it.
const REAL = crypto.findExrc(crypto.exrcCandidates('', path.join(__dirname, '..'), []));
test('real jd_exrc writes a spec-correct Cryptomatte from two tiny PNG mattes', { skip: !REAL && 'no jd_exrc build next to this checkout' }, async () => {
  const d = tmp();
  // 4x2 8-bit grey PNG mattes, written by hand (tests/tiny_png.js)
  const png = require('./tiny_png');
  for (const f of [1, 2]) {
    fs.mkdirSync(path.join(d, 'a'), { recursive: true }); fs.mkdirSync(path.join(d, 'b'), { recursive: true });
    fs.writeFileSync(path.join(d, 'a', 'a_' + String(f).padStart(4, '0') + '.png'), png.grey(4, 2, [255, 255, 0, 0, 255, 255, 0, 0]));
    fs.writeFileSync(path.join(d, 'b', 'b_' + String(f).padStart(4, '0') + '.png'), png.grey(4, 2, [0, 255, 255, 0, 0, 255, 255, 0]));
  }
  const r = await crypto.makeCryptomatte({ exe: REAL, workDir: d, shot: 'sh', range: { first: 1, last: 2 },
    mattes: [{ name: 'a', pattern: path.join(d, 'a', 'a_####.png'), depth: 0 }, { name: 'b', pattern: path.join(d, 'b', 'b_####.png'), depth: 1 }] });
  assert.strictEqual(r.ok, true, r.error + '\n' + r.lines.join('\n'));
  assert.strictEqual(r.frames, 2);
  assert.ok(fs.statSync(r.firstFile).size > 100);
});

test('makeCryptomatte: a failed re-run keeps the previous Cryptomatte frames', async () => {
  const d = tmp();
  const o = { exe: 'jd_exrc', workDir: d, shot: 'sh', range: { first: 1, last: 2 }, mattes: MATTES };
  const ok = await crypto.makeCryptomatte(o, null, { spawn: viaNode({}) });
  assert.strictEqual(ok.ok, true, ok.error);
  const bad = await crypto.makeCryptomatte(o, null, { spawn: viaNode({ FAKE_EXRC_EXIT: '3' }) });
  assert.strictEqual(bad.ok, false);
  assert.deepStrictEqual(fs.readdirSync(path.join(d, 'cryptomatte')).filter(f => /\.exr$/.test(f)).sort(),
    ['sh_CryptoMatte.0001.exr', 'sh_CryptoMatte.0002.exr']);
  assert.ok(!fs.existsSync(path.join(d, 'cryptomatte', '_new')), '_new folder left behind');
});

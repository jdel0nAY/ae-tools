// jd_MatteDesk2AE step 3: one Cryptomatte EXR sequence from the shot's mattes, through the jd_exrc CLI of
// jd_EXRCompiler (same repo). No After Effects calls here, so the tests run it under plain Node.
// MIT, see ../../LICENSE.
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const CRYPTO_NAME = 'CryptoMatte';
const EXE_NAMES = ['jd_exrc.exe', 'jd_exrc'];

// Where jd_exrc may be, first match wins:
// 1. the path set in the panel's Settings (a file, or a folder holding jd_exrc.exe);
// 2. the jd_EXRCompiler folder next to this panel in the ae-tools checkout (the panel folder may be a junction,
//    so its real path is used), cli/build/cli/Release first;
// 3. the AE ScriptUI Panels folders, where jd_EXRCompiler's own install puts it.
function exrcCandidates(setting, panelDir, aeDirs) {
  const out = [];
  const add = p => { if (p && out.indexOf(p) < 0) out.push(p); };
  const inDir = d => EXE_NAMES.forEach(n => add(path.join(d, n)));
  const s = String(setting || '').trim();
  if (s) { if (/\.exe$|jd_exrc$/i.test(s)) add(s); else inDir(s); }
  if (panelDir) {
    const tools = path.dirname(panelDir);
    inDir(path.join(tools, 'jd_EXRCompiler', 'cli', 'build', 'cli', 'Release'));
    inDir(path.join(tools, 'jd_EXRCompiler'));
  }
  (aeDirs || []).forEach(d => {
    const ui = path.join(d, 'Support Files', 'Scripts', 'ScriptUI Panels');
    inDir(ui);
    inDir(path.join(ui, 'jd_EXRCompiler'));
  });
  return out;
}

// Installed After Effects folders, newest first.
function aeInstallDirs(programFiles) {
  const root = path.join(programFiles || process.env.ProgramFiles || 'C:\\Program Files', 'Adobe');
  let names = [];
  try { names = fs.readdirSync(root).filter(n => /^Adobe After Effects/i.test(n)); } catch (e) { return []; }
  return names.sort().reverse().map(n => path.join(root, n));
}

function findExrc(candidates, exists) {
  const ok = exists || (p => { try { return fs.statSync(p).isFile(); } catch (e) { return false; } });
  return candidates.find(ok) || null;
}

// "rest" is the object for the rest of the frame (everything no matte covers), unless an object already has the name.
function backgroundName(names) {
  const taken = {};
  names.forEach(n => { taken[String(n).toLowerCase()] = true; });
  for (const n of ['rest', 'rest_of_frame', 'rest_of_frame_bg']) if (!taken[n]) return n;
  let i = 2;
  while (taken['rest' + i]) i++;
  return 'rest' + i;
}

// The jd_exrc job (jd_EXRCompiler SPEC §5): one Cryptomatte, objects front first (MatteDesk depth_order, 0 = nearest),
// priority mode, so where two mattes overlap the front one keeps the pixel even if MatteDesk exported the back one
// before the front one existed ('soldier' exported before 'car').
function cryptoJob(o) {
  const mattes = (o.mattes || []).filter(m => m && m.name && m.pattern);
  if (!mattes.length) throw new Error('No mattes to build a Cryptomatte from.');
  const names = mattes.map(m => m.name);
  const dup = names.find((n, i) => names.indexOf(n) !== i);
  if (dup) throw new Error('Two mattes are called "' + dup + '".');
  const ordered = mattes.map((m, i) => ({ m, i })).sort((a, b) => {
    const da = a.m.depth == null ? 1e9 : a.m.depth, db = b.m.depth == null ? 1e9 : b.m.depth;
    return da - db || a.i - b.i;
  }).map(x => x.m);
  return {
    version: 1,
    output: fwd(o.output),
    frames: o.range.first + '-' + o.range.last,
    compression: 'zip',
    multipart: false,
    layers: [],
    cryptomattes: [{
      name: CRYPTO_NAME, ranks: 6, mode: 'priority', background: o.background === false ? null : (o.background || backgroundName(names)),
      preview: false,
      objects: ordered.map(m => ({ name: m.name, src: fwd(m.pattern), channel: 'R' }))
    }]
  };
}

function fwd(p) { return String(p).replace(/\\/g, '/'); }

// Output folder and the first frame AE imports: <workDir>/cryptomatte/<shot>_CryptoMatte.####.exr.
function cryptoPaths(workDir, shot, first) {
  const dir = path.join(workDir, 'cryptomatte');
  const base = shot + '_' + CRYPTO_NAME;
  return {
    dir, base,
    pattern: path.join(dir, base + '.####.exr'),
    firstFile: path.join(dir, base + '.' + String(first).padStart(4, '0') + '.exr'),
    jobFile: path.join(dir, base + '.job.json'),
    logFile: path.join(dir, base + '.log.txt')
  };
}

// Our own old frames go before each run: AE's sequence import would pick up frames of an older, longer range.
function clearOldFrames(dir, base) {
  let n = 0;
  let names = [];
  try { names = fs.readdirSync(dir); } catch (e) { return 0; }
  const re = new RegExp('^' + base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\.\\d+\\.exr$', 'i');
  names.filter(f => re.test(f)).forEach(f => { fs.unlinkSync(path.join(dir, f)); n++; });
  return n;
}

const EXIT = {
  1: 'jd_exrc wrote a Cryptomatte that fails the spec check',
  2: 'jd_exrc refused the job (bad job file)',
  3: 'jd_exrc could not read a matte or write the output (file error)'
};

// Runs `jd_exrc run job.json --frames A-B --json-log --check` without blocking the panel. Progress from the JSON
// lines on stdout; Cancel kills only this child. Resolves {ok, code, error, frames, total, seconds, lines}.
function runExrc(exe, jobFile, range, hooks, opts) {
  const h = Object.assign({ log() {}, status() {}, progress() {}, isCancelled: () => false }, hooks || {});
  const o = Object.assign({ spawn, pollMs: 300, logFile: null }, opts || {});
  const total = range.last - range.first + 1;
  const args = ['run', jobFile, '--frames', range.first + '-' + range.last, '--json-log', '--check'];
  if (o.logFile) args.push('--log-file', o.logFile);
  const t0 = Date.now();
  return new Promise(resolve => {
    let child;
    try {
      child = o.spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ ok: false, code: null, error: 'Could not start jd_exrc: ' + e.message, frames: 0, total, seconds: 0, lines: [] });
      return;
    }
    let frames = 0, buf = '', errText = '', lastErr = null, cancelled = false, settled = false;
    const lines = [];
    const onLine = line => {
      line = line.trim();
      if (!line) return;
      lines.push(line);
      let ev = null;
      try { ev = JSON.parse(line); } catch (e) { return; }
      if (ev.event === 'frame') {
        frames++;
        h.progress(frames, total);
        h.status('Cryptomatte: frame ' + ev.frame + ' (' + frames + '/' + total + ')');
        if (ev.msg && ev.msg !== 'ok') h.log('Cryptomatte frame ' + ev.frame + ': ' + ev.msg);
      } else if (ev.event === 'error' || ev.event === 'fail') {
        lastErr = ev.msg || line;
      } else if (ev.event === 'warning' || ev.event === 'warn') {
        h.log('jd_exrc: ' + (ev.msg || line));
      }
    };
    child.stdout.on('data', d => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, i)); buf = buf.slice(i + 1); }
    });
    child.stderr.on('data', d => { errText = (errText + d.toString('utf8')).slice(-4000); });
    const timer = setInterval(() => {
      if (!cancelled && h.isCancelled()) { cancelled = true; try { child.kill(); } catch (e) { /* already gone */ } }
    }, o.pollMs);
    const done = (code, spawnErr) => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      if (buf) onLine(buf);
      const seconds = Math.round((Date.now() - t0) / 100) / 10;
      let error = null;
      if (cancelled) error = 'Cancelled.';
      else if (spawnErr) error = 'Could not start jd_exrc: ' + spawnErr.message;
      else if (code !== 0) {
        error = (EXIT[code] || ('jd_exrc stopped with exit code ' + code)) +
          (lastErr ? ': ' + lastErr : (errText.trim() ? ': ' + errText.trim().split(/\r?\n/).pop() : '')) + '.';
      }
      resolve({ ok: !error, code: spawnErr ? null : code, error, frames, total, seconds, lines: lines.slice(-50) });
    };
    child.on('error', e => done(null, e));
    child.on('close', code => done(code, null));
  });
}

// The whole step: job file, old frames out, run. Resolves the runExrc result plus {firstFile, pattern, background}.
// Frames are written to a _new subfolder and replace the old ones only when the run succeeds, so a failed or cancelled
// re-run keeps the previous Cryptomatte.
async function makeCryptomatte(o, hooks, opts) {
  const p = cryptoPaths(o.workDir, o.shot, o.range.first);
  const tmpDir = path.join(p.dir, '_new');
  fs.mkdirSync(tmpDir, { recursive: true });
  clearOldFrames(tmpDir, p.base);
  const job = cryptoJob({ mattes: o.mattes, output: path.join(tmpDir, path.basename(p.pattern)), range: o.range, background: o.background });
  fs.writeFileSync(p.jobFile, JSON.stringify(job, null, 2));
  const r = await runExrc(o.exe, p.jobFile, o.range, hooks, Object.assign({ logFile: p.logFile }, opts || {}));
  if (r.ok && !fs.existsSync(path.join(tmpDir, path.basename(p.firstFile)))) {
    Object.assign(r, { ok: false, error: 'jd_exrc finished but wrote no ' + path.basename(p.firstFile) + '. See ' + p.logFile + '.' });
  }
  if (r.ok) {
    try {
      const gone = clearOldFrames(p.dir, p.base);
      if (gone && hooks && hooks.log) hooks.log('Replaced ' + gone + ' old Cryptomatte frame(s).');
      fs.readdirSync(tmpDir).forEach(f => fs.renameSync(path.join(tmpDir, f), path.join(p.dir, f)));
    } catch (e) {
      Object.assign(r, { ok: false, error: 'Could not replace the old Cryptomatte frames in ' + p.dir + ' (' + e.code + '); the new ones are in ' + tmpDir + '.' });
      return Object.assign(r, { firstFile: p.firstFile, pattern: p.pattern, jobFile: p.jobFile, logFile: p.logFile,
        background: job.cryptomattes[0].background, objects: job.cryptomattes[0].objects.map(x => x.name) });
    }
  } else {
    clearOldFrames(tmpDir, p.base);
  }
  try { fs.rmdirSync(tmpDir); } catch (e) { /* not empty: left for a look */ }
  return Object.assign(r, {
    firstFile: p.firstFile, pattern: p.pattern, jobFile: p.jobFile, logFile: p.logFile,
    background: job.cryptomattes[0].background, objects: job.cryptomattes[0].objects.map(x => x.name)
  });
}

module.exports = {
  CRYPTO_NAME, exrcCandidates, aeInstallDirs, findExrc, backgroundName, cryptoJob, cryptoPaths, clearOldFrames,
  runExrc, makeCryptomatte, EXIT
};

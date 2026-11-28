// jd_MatteDesk2AE: the Compute flow, kept free of DOM and AE so it runs the same in the panel and in tests.
// MIT, see ../../LICENSE.
'use strict';

const path = require('path');

const IMAGE_EXT = ['.exr', '.png', '.tif', '.tiff', '.dpx', '.jpg', '.jpeg'];
const EIGHT_BIT_EXT = ['.png', '.jpg', '.jpeg', '.tif', '.tiff'];

// "D:\shot\plate_1001.exr" -> "D:\shot\plate_####.exr" (+ first frame). Movies and stills stay as they are.
function sequencePattern(filePath) {
  const ext = path.extname(filePath);
  const base = path.basename(filePath, ext);
  const m = base.match(/^(.*?)(\d+)$/);
  if (IMAGE_EXT.indexOf(ext.toLowerCase()) < 0 || !m) return { pattern: filePath, isSequence: false, firstFrame: null };
  return {
    pattern: path.join(path.dirname(filePath), m[1] + '#'.repeat(m[2].length) + ext),
    isSequence: true,
    firstFrame: parseInt(m[2], 10)
  };
}

function safeName(s, fallback) {
  const out = String(s || '').replace(/\.[A-Za-z0-9]{2,4}$/, '').replace(/\[[^\]]*\]/g, '')
    .replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60);
  return out || fallback || 'shot';
}

// One MatteDesk project per shot, in a _md2ae folder next to the footage.
function workDirFor(info) {
  return path.join(path.dirname(info.path), '_md2ae', safeName(info.sourceName || info.layerName, 'shot'));
}

// 8-bit image sequences are display-referred; MatteDesk's default for sequences is ACES2065-1, so say so.
// EXR keeps MatteDesk's default; movies are read from their own header.
function colorspaceFor(p) {
  return EIGHT_BIT_EXT.indexOf(path.extname(p).toLowerCase()) >= 0 ? 'sRGB' : null;
}

function maxJobId(resp) {
  return ((resp && resp.jobs) || []).reduce((m, j) => Math.max(m, j.id || 0), 0);
}

function runningJob(resp) {
  return ((resp && resp.jobs) || []).filter(j => j.state === 'running').pop() || null;
}

function pickJob(resp, afterId, kind) {
  const js = ((resp && resp.jobs) || []).filter(j => j.id > afterId && (!kind || j.kind === kind));
  return js.length ? js[js.length - 1] : null;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Measures how late a 250 ms timer fires: a big number means the panel's own JavaScript was blocked.
function startStallMeter(everyMs) {
  const step = everyMs || 250;
  let last = Date.now(), worst = 0, ticks = 0;
  const t = setInterval(() => {
    const now = Date.now();
    worst = Math.max(worst, now - last - step);
    last = now; ticks++;
  }, step);
  return { stop() { clearInterval(t); return { worstLateMs: Math.max(0, worst), ticks }; } };
}

// MatteDesk answers in Polish. Known messages get an English line first; the original stays in brackets.
const KNOWN_ERRORS = [
  [/ComfyUI nie odpowiada/i, () => 'ComfyUI is not answering. MatteDesk starts it on demand; it may still be booting.'],
  [/brakuje w[ęe]z[łl]a\s+([A-Za-z0-9_]+)/i, m => 'ComfyUI has no ' + m[1] + ' node. MatteDesk needs a ComfyUI with SAM 3.1 in its core ' +
    '(MatteDesk was tested on ComfyUI 0.44.2). Update ComfyUI, then check MatteDesk\'s Doctor.'],
  [/Brak modelu ([^:]+):\s*(\S+)/i, m => 'MatteDesk cannot find the ' + m[1].trim() + ' model file (' + m[2] + ') in the models folder it ' +
    'is set to. If ComfyUI has the file, point MatteDesk\'s models folder at ComfyUI\'s.'],
  [/przerwane przez u[żz]ytkownika/i, () => 'Cancelled.'],
  [/Obiekt istnieje/i, () => 'That object already exists in the shot.'],
  [/zaj[ęe]ty|trwa inne zadanie/i, () => 'MatteDesk is busy with another job.']
];
function explain(msg) {
  const s = String(msg || '');
  for (const [re, say] of KNOWN_ERRORS) {
    const m = s.match(re);
    if (m) return say(m) + ' (MatteDesk: ' + s + ')';
  }
  return s;
}
const isComfyDown = msg => /ComfyUI nie odpowiada/i.test(String(msg || ''));

// detect, retried while ComfyUI is still starting (MatteDesk launches it on the first job that needs it).
async function detectWhenReady(client, name, frame, prompt, h, waitMs, everyMs) {
  const until = Date.now() + waitMs;
  let told = false;
  while (true) {
    try { return await client.detect(name, frame, prompt); } catch (e) {
      if (!isComfyDown(e.message) || Date.now() + everyMs > until || h.isCancelled()) throw e;
      if (!told) { told = true; h.log('ComfyUI is still starting; waiting up to ' + Math.round(waitMs / 1000) + ' s.'); }
      h.status('Waiting for ComfyUI to start…');
      await sleep(everyMs);
    }
  }
}

// Open or create the shot, make sure the object exists with a key, start compute_all, follow it until it ends.
// hooks: log(text), status(text), progress(job), thumb(dataUri), pingHost() -> Promise, isCancelled() -> bool
// Errors come back in English where MatteDesk's message is known (explain).
async function runCompute(client, info, object, hooks, opts) {
  try { return await computeSteps(client, info, object, hooks, opts); } catch (e) {
    const out = new Error(explain(e.message));
    out.status = e.status;
    throw out;
  }
}

async function computeSteps(client, info, object, hooks, opts) {
  const h = Object.assign({ log() {}, status() {}, progress() {}, thumb() {}, pingHost: null, isCancelled: () => false }, hooks || {});
  const pollMs = (opts && opts.pollMs) || 1000;
  const comfyWaitMs = (opts && opts.comfyWaitMs != null) ? opts.comfyWaitMs : 180000;
  const comfyEveryMs = (opts && opts.comfyEveryMs) || 5000;
  const name = safeName(object.name, 'object');
  const prompt = String(object.prompt || '').trim();
  if (!prompt) throw new Error('Give the object a prompt, for example "person" or "red ball".');

  const v = await client.version();
  h.log('MatteDesk ' + v.version + ' answers.');

  const busy = runningJob(await client.jobs());
  if (busy) throw new Error('MatteDesk is busy: "' + busy.label + '". Wait for it, or cancel it in MatteDesk.');

  const seq = sequencePattern(info.path);
  const workDir = workDirFor(info);
  const req = { work_dir: workDir, shot_name: safeName(info.sourceName || info.layerName, 'shot'), plates: { beauty: seq.pattern } };
  if (info.fps) req.fps = info.fps;
  const cs = colorspaceFor(info.path);
  if (cs) req.colorspace = cs;
  h.status('Opening the shot in MatteDesk…');
  const opened = await client.openOrCreate(req);
  const project = opened.project || {};
  const first = project.first_frame != null ? project.first_frame : (seq.firstFrame != null ? seq.firstFrame : 1);
  h.log('Shot ' + (project.shot || req.shot_name) + ', frames ' + first + '-' + project.last_frame + ', work folder ' + workDir);

  const objs = (await client.objects()).objects || [];
  if (!objs.some(o => o.name === name)) {
    await client.createObject(name, [prompt]);
    h.log('Object "' + name + '" created.');
  } else {
    h.log('Object "' + name + '" already in the project.');
  }

  h.status('Finding "' + prompt + '" on frame ' + first + '…');
  const det = await detectWhenReady(client, name, first, prompt, h, comfyWaitMs, comfyEveryMs);
  const n = (det.candidates || []).length;
  if (!n) throw new Error('MatteDesk found nothing for "' + prompt + '" on frame ' + first + '. Try another prompt.');
  await client.choose(name, first, 0);
  h.log(n + ' candidate(s) for "' + prompt + '"; the first one is the key on frame ' + first + '.');

  const before = maxJobId(await client.jobs());
  let settled = null;
  const t0 = Date.now();
  client.computeAll(name).then(r => { settled = { ok: true, r }; }, e => { settled = { ok: false, e }; });
  h.status('Computing…');

  const pings = [];
  let job = null, lastSeq = null, cancelSent = false;
  while (true) {
    await sleep(pollMs);
    if (h.isCancelled() && !cancelSent) { cancelSent = true; await client.cancel().catch(() => {}); h.log('Cancel sent.'); }
    try {
      const j = pickJob(await client.jobs(), before, 'compute_all');
      if (j) { job = j; h.progress(j); }
      if (j && j.thumb && j.thumb.seq !== lastSeq) {
        lastSeq = j.thumb.seq;
        const uri = await client.thumb(j.id).catch(() => null);
        if (uri) h.thumb(uri);
      }
    } catch (e) { h.log('Progress read failed: ' + e.message); }
    if (h.pingHost) {
      const p0 = Date.now();
      try { await h.pingHost(); pings.push(Date.now() - p0); } catch (e) { pings.push(-1); }
    }
    if (settled && (!job || job.state !== 'running')) break;
  }
  const seconds = Math.round((Date.now() - t0) / 100) / 10;
  const ok = settled.ok && (!job || job.state === 'done');
  const good = pings.filter(x => x >= 0);
  return {
    ok,
    error: settled.ok ? (job && job.error ? explain(job.error) : null) : explain(settled.e.message),
    job,
    seconds,
    workDir,
    hostPing: good.length ? { count: good.length, worstMs: Math.max.apply(null, good), avgMs: Math.round(good.reduce((a, b) => a + b, 0) / good.length) } : null
  };
}

module.exports = { sequencePattern, safeName, workDirFor, colorspaceFor, pickJob, runningJob, maxJobId, startStallMeter, explain, runCompute };

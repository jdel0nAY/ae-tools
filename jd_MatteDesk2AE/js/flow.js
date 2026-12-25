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

function shotName(info) { return safeName(info.sourceName || info.layerName, 'shot'); }

// One MatteDesk project per shot, in a _md2ae folder next to the footage.
function workDirFor(info) {
  return path.join(path.dirname(info.path), '_md2ae', shotName(info));
}

// 8-bit image sequences are display-referred; MatteDesk's default for sequences is ACES2065-1, so say so.
// EXR keeps MatteDesk's default; movies are read from their own header.
function colorspaceFor(p) {
  return EIGHT_BIT_EXT.indexOf(path.extname(p).toLowerCase()) >= 0 ? 'sRGB' : null;
}

// The layer's in and out points as MatteDesk frame numbers. Source frame 0 is MatteDesk's first_frame; the out
// point is exclusive (AE's outPoint is the end of the last visible frame). Times are in seconds at the source fps.
// whole = the layer shows the whole source, so MatteDesk gets no work area (range null).
function workRange(info, firstFrame) {
  const fps = info.fps, n = info.frames;
  const start = info.layerStart || 0;
  let a = info.inPoint != null ? Math.round((info.inPoint - start) * fps) : 0;
  let b = info.outPoint != null ? Math.round((info.outPoint - start) * fps) : n;
  a = Math.max(0, Math.min(a, n));
  b = Math.max(0, Math.min(b, n));
  if (b - a < 1) throw new Error('The layer shows no frame of its source (check its in and out points).');
  const whole = a === 0 && b === n;
  return { first: firstFrame + a, last: firstFrame + b - 1, count: b - a, whole, range: whole ? null : [firstFrame + a, firstFrame + b - 1] };
}

// Panel clicks are in plate pixels already; keep them inside the frame (MatteDesk answers 400 for a point outside).
function clampPoints(points, w, h) {
  return (points || []).map(p => [Math.min(Math.max(0, Math.round(p[0])), w - 1), Math.min(Math.max(0, Math.round(p[1])), h - 1)]);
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

// How MatteDesk 0.63 reports a prompt SAM 3.1 finds nothing for: ComfyUI's SaveImage fails on zero masks (409).
const ZERO_MASKS = /SAM 3\.1 .*SaveImage: index 0 is out of bounds for dimension 0 with size 0/i;

// MatteDesk answers in Polish. Known messages get an English line first; the original stays in brackets.
const KNOWN_ERRORS = [
  [/ECONNREFUSED|ECONNRESET|socket hang up/i, () => 'MatteDesk stopped answering: it is not running any more (it may have crashed). ' +
    'Start MatteDesk again, then press Update mattes; the keys and finished steps are kept on disk.'],
  [/CUDA out of memory|OutOfMemoryError/i, () => 'The graphics card ran out of memory. Close other GPU apps (renders, ComfyUI jobs), then try again.'],
  [/MemoryError|Unable to allocate|out of memory|Brak pami[ęe]ci/i, () => 'Windows ran out of memory (RAM plus page file) while MatteDesk was ' +
    'computing. Free some: purge After Effects\' RAM cache (Edit > Purge > All Memory; never the disk cache) or close other apps, then ' +
    'press Update mattes. If MatteDesk stopped, start it again first.'],
  [/ComfyUI nie odpowiada/i, () => 'ComfyUI is not answering. MatteDesk starts it on demand; it may still be booting.'],
  [/brakuje w[ęe]z[łl]a\s+(Plate[A-Za-z0-9_]+)/i, m => 'ComfyUI has no ' + m[1] + ' node: MatteDesk\'s own node pack ' +
    'ComfyUI-PlateMatte is not in the ComfyUI it uses. MatteDesk needs it for EXR and 10-bit plates (ProRes, DPX); it ships ' +
    'in MatteDesk\'s handoff\\comfy\\custom_nodes folder. Install it, restart ComfyUI, then check MatteDesk\'s Doctor.'],
  [/brakuje w[ęe]z[łl]a\s+([A-Za-z0-9_]+)/i, m => 'ComfyUI has no ' + m[1] + ' node. MatteDesk needs a ComfyUI with SAM 3.1 in its core ' +
    '(MatteDesk was tested on ComfyUI 0.44.2), and MatteDesk\'s own node packs for MatAnyone2. Update ComfyUI, then check MatteDesk\'s Doctor.'],
  [/Brak modelu ([^:]+):\s*(\S+)/i, m => 'MatteDesk cannot find the ' + m[1].trim() + ' model file (' + m[2] + ') in the models folder it ' +
    'is set to. If ComfyUI has the file, point MatteDesk\'s models folder at ComfyUI\'s.'],
  [/Punkt poza kadrem/i, () => 'A click is outside the frame. Click on the picture.'],
  [/nie znalaz[łl] obiektu przy tych punktach/i, () => 'SAM 3.1 found nothing at these clicks. Add an include click clearly on the object.'],
  [/nie znalaz[łl] obiektu z promptu/i, () => 'SAM 3.1 found nothing for this prompt. Change the prompt or add an include click.'],
  [ZERO_MASKS, () => 'SAM 3.1 found nothing. Change the prompt or add an include click.'],
  [/Najpierw .Przelicz finalnie/i, () => 'MatteDesk has no current final pass for an object (an export never takes the core or an out-of-date result).'],
  [/Brak wyniku ze [źz]r[óo]d[łl]a/i, () => 'MatteDesk has no finished matte to export for an object.'],
  [/Brak klucza w tej klatce/i, () => 'MatteDesk has no key for this object on this frame.'],
  [/przerwane przez u[żz]ytkownika/i, () => 'Cancelled.'],
  [/Obiekt istnieje/i, () => 'That object already exists in the shot.'],
  [/zaj[ęe]ty|trwa inne zadanie/i, () => 'MatteDesk is busy with another job.']
];
function explain(msg) {
  const s = String(msg || '');
  for (const [re, say] of KNOWN_ERRORS) {
    const m = s.match(re);
    if (m) { const en = say(m); return en === 'Cancelled.' ? en : en + ' (MatteDesk: ' + s + ')'; }   // a cancel needs no Polish original
  }
  return s;
}
// MatteDesk's job labels and steps (progress line) in English. Phrases, longest first; anything unknown stays as it is.
const PHRASES = [
  [/Przelicz nieaktualne/g, 'Compute'], [/Przelicz finalnie/g, 'Final pass'], [/Przelicz zależne/g, 'Recompute dependents'],
  [/Kadrowanie całego ujęcia/g, 'Crop pass over the whole source (by design; the matte uses your range)'], [/Kadrowanie/g, 'Cropping'],
  [/Rdzeń SAM 3\.1/g, 'SAM 3.1 core'], [/Rdzeń w przód/g, 'Core, forward'], [/Rdzeń wstecz/g, 'Core, backward'],
  [/Stabilizacja rdzenia \(z dysku\)/g, 'Stabilising the core (from disk)'], [/Stabilizacja rdzenia/g, 'Stabilising the core'],
  [/Zapisuję rdzeń/g, 'Saving the core'], [/Rdzeń/g, 'Core'], [/rdzeń/g, 'core'],
  [/Maska 1\+2 \(wygładzony rdzeń\) na dysk/g, 'Mask 1+2 (smoothed core) to disk'], [/Zapis maski 1\+2/g, 'Saving mask 1+2'],
  [/Maska 1\+2/g, 'Mask 1+2'], [/zapis klatek do Comfy/g, 'sending frames to ComfyUI'], [/w ComfyUI…/g, 'in ComfyUI…'],
  [/\(etap 3\)/g, '(stage 3)'], [/\(krawędź\)/g, '(edge)'], [/Eksport mattów/g, 'Exporting mattes'], [/Eksport/g, 'Export'],
  [/Punkty SAM 3\.1/g, 'SAM 3.1 clicks'], [/Wykryj/g, 'Detect'], [/Plate: dekodowanie \/ proxy/g, 'Plate: decoding / proxies'],
  [/Śledzenie punktów pasa/g, 'Tracking edge points'], [/czekam, aż ComfyUI wstanie/g, 'waiting for ComfyUI to start'],
  [/restart ComfyUI/g, 'restarting ComfyUI'],
  // after the ones above ("Rdzeń w przód" first)
  [/Propagacja rdzenia/g, 'Core tracking'], [/przedział/g, 'interval'], [/\(kl\. /g, '(frames '], [/w przód/g, 'forward'],
  [/wstecz/g, 'backward'], [/Mediana czasowa/g, 'Temporal median'],
  [/maska klucza F(\d+) wychodzi poza kadr odcinka/g, 'the key mask on frame $1 goes outside its crop']
];
function english(s) {
  let out = String(s || '');
  for (const [re, en] of PHRASES) out = out.replace(re, en);
  return out;
}

const isComfyDown = msg => /ComfyUI nie odpowiada/i.test(String(msg || ''));

// A call that needs ComfyUI, retried while ComfyUI is still starting (MatteDesk launches it on the first job that needs it).
async function whenComfyReady(call, h, waitMs, everyMs) {
  const until = Date.now() + waitMs;
  let told = false;
  while (true) {
    try { return await call(); } catch (e) {
      if (!isComfyDown(e.message) || Date.now() + everyMs > until || h.isCancelled()) throw e;
      if (!told) { told = true; h.log('ComfyUI is still starting; waiting up to ' + Math.round(waitMs / 1000) + ' s.'); }
      h.status('Waiting for ComfyUI to start…');
      await sleep(everyMs);
    }
  }
}

function hooksOf(hooks) {
  return Object.assign({ log() {}, status() {}, progress() {}, thumb() {}, pingHost: null, isCancelled: () => false }, hooks || {});
}

function optsOf(opts) {
  const o = opts || {};
  return {
    pollMs: o.pollMs || 1000,
    comfyWaitMs: o.comfyWaitMs != null ? o.comfyWaitMs : 180000,
    comfyEveryMs: o.comfyEveryMs || 5000
  };
}

// Open (or create) the shot in MatteDesk and set its work area from the layer's in and out points.
async function prepareShot(client, info, hooks) {
  const h = hooksOf(hooks);
  const v = await client.version(true);
  h.log('MatteDesk ' + v.version + ' answers.');
  const busy = runningJob(await client.jobs(true));
  if (busy) throw new Error('MatteDesk is busy: "' + busy.label + '". Wait for it, or cancel it in MatteDesk.');

  const seq = sequencePattern(info.path);
  const workDir = workDirFor(info);
  const req = { work_dir: workDir, shot_name: shotName(info), plates: { beauty: seq.pattern } };
  if (info.fps) req.fps = info.fps;
  const cs = colorspaceFor(info.path);
  if (cs) req.colorspace = cs;
  h.status('Opening the shot in MatteDesk…');
  const opened = await client.openOrCreate(req);
  const project = opened.project || {};
  const first = project.first_frame != null ? project.first_frame : (seq.firstFrame != null ? seq.firstFrame : 1);
  const range = workRange(info, first);
  if (client.setWorkArea) await client.setWorkArea(range.range);
  h.log('Shot ' + (project.shot || req.shot_name) + ', frames ' + range.first + '-' + range.last +
    (range.whole ? '' : ' (from the layer\'s in and out points)') + ', work folder ' + workDir);
  return { workDir, first, range, shot: project.shot || req.shot_name, version: v.version };
}

// Make sure the object exists and has a key on `frame`: from the clicks when there are some, else from the prompt
// (detect, first candidate), the path step 0 proved on the GPU.
async function keyObject(client, object, frame, size, hooks, opts) {
  const h = hooksOf(hooks), o = optsOf(opts);
  const name = safeName(object.name, 'object');
  const prompt = String(object.prompt || '').trim();
  const pos = clampPoints(object.positive, size.width, size.height);
  const neg = clampPoints(object.negative, size.width, size.height);
  if (!prompt && !pos.length) throw new Error('"' + name + '" needs a prompt or an include click.');

  const objs = (await client.objects()).objects || [];
  const sig = keySig(prompt, pos, neg, frame);
  if (!objs.some(x => x.name === name)) {
    await client.createObject(name, prompt ? [prompt] : []);
    h.log('Object "' + name + '" created.');
  } else if (object.sentKey === sig) {
    // same clicks and prompt as the key MatteDesk has: saving it again would only mark the matte stale
    h.log('"' + name + '" keeps its key on frame ' + frame + ' (clicks and prompt unchanged).');
    return name;
  }
  if (pos.length || neg.length) {
    h.status('Keying "' + name + '" from ' + pos.length + ' include / ' + neg.length + ' exclude click(s) on frame ' + frame + '…');
    const r = await whenComfyReady(() => client.setPoints(name, frame, { positive: pos, negative: neg, prompt: prompt || null }), h, o.comfyWaitMs, o.comfyEveryMs);
    if (r.empty) throw new Error(explain(r.detail || ('SAM 3.1 found nothing for "' + name + '".')));
    if (r.kept) h.log('Frame ' + frame + ' of "' + name + '" keeps its ' + r.kept + ' key from MatteDesk; the clicks were stored next to it.');
    else {
      h.log('"' + name + '" keyed from the clicks on frame ' + frame + '.');
      await cutKey(client, name, frame, object.cuts, pos, neg, h);
    }
  } else {
    h.status('Finding "' + prompt + '" on frame ' + frame + '…');
    const det = await whenComfyReady(() => client.detect(name, frame, prompt), h, o.comfyWaitMs, o.comfyEveryMs)
      .catch(e => { if (ZERO_MASKS.test(e.message)) return { candidates: [] }; throw e; });
    const n = (det.candidates || []).length;
    if (!n) throw new Error('MatteDesk found nothing for "' + prompt + '" on frame ' + frame + '. Try another prompt, or click on the object.');
    await client.choose(name, frame, 0);
    h.log(n + ' candidate(s) for "' + prompt + '"; the first one is the key on frame ' + frame + '.');
    await cutKey(client, name, frame, object.cuts, pos, neg, h);
  }
  object.sentKey = sig;
  return name;
}

// Cut the Subtract masks out of the frame's key. An exclude click only hints: SAM 3.1 may keep most of the area. MatteDesk
// takes a key as it is on its own frame and tracks the other frames from it. cuts: { frame, polygons: [[[x, y], ...], ...] }.
async function cutKey(client, name, frame, cuts, pos, neg, h) {
  if (!cuts || cuts.frame !== frame || !(cuts.polygons || []).length) return;
  try {
    await client.saveKey(name, frame, { source: 'core', polygons: cuts.polygons.map(p => ({ mode: 'remove', p })), positive: pos, negative: neg });
  } catch (e) {
    if (/Pusta maska klucza/i.test(e.message)) throw new Error('The Subtract masks leave nothing of "' + name + '" on frame ' + frame + '. Make them smaller, or move them.');
    throw e;
  }
  h.log(cuts.polygons.length + ' Subtract mask(s) cut out of the key of "' + name + '" on frame ' + frame + '.');
}

// SAM 3.1 found nothing at the clicks or for the prompt (our message or MatteDesk's own).
function nothingFound(msg) {
  return ZERO_MASKS.test(String(msg || '')) || /found nothing|nie znalaz[łl] obiektu|SAM 3\.1 found none/i.test(String(msg || ''));
}

// Whole scene (design question 7): the default prompts, front first, because MatteDesk orders objects in the order
// they are made (depth_order 0 = nearest): hair in front of person, sky at the back.
const SCENE_PROMPTS = ['hair', 'person', 'car', 'tree', 'building', 'road', 'ground', 'sky'];

// Prompt list text ("hair, person" or one per line) -> new object rows, skipping names the list already has.
function sceneRows(text, objects) {
  const have = {};
  (objects || []).forEach(o => { have[safeName(o.name, 'object').toLowerCase()] = true; });
  const rows = [];
  String(text || '').split(/[,;\r\n]+/).map(t => t.trim()).filter(Boolean).forEach(p => {
    const name = safeName(p, 'object');
    if (have[name.toLowerCase()]) return;
    have[name.toLowerCase()] = true;
    rows.push({ name, prompt: p, positive: [], negative: [], scene: true });
  });
  return rows;
}

// What a key was made from; equal signatures = the same key, no need to send it again.
function keySig(prompt, pos, neg, frame) {
  return JSON.stringify([String(prompt || '').trim(), pos || [], neg || [], frame]);
}

// Is the object's SAM 3.1 core current for the work area? Then compute_all would only redo the stabilisation of
// every frame (minutes) for the same result. Unknown (old MatteDesk, error) = not current.
async function coreIsCurrent(client, name) {
  if (!client.stages) return false;
  try {
    const st = ((await client.stages(name)).stages || []).find(s => s.id === 'core');
    return !!st && st.state === 'done';
  } catch (e) { return false; }
}

// Fire a long job (the request stays open until it ends), follow it through /api/jobs, ping AE meanwhile.
async function followJob(client, start, kind, hooks, opts, pings) {
  const h = hooksOf(hooks), o = optsOf(opts);
  const before = maxJobId(await client.jobs(true));
  let settled = null;
  const t0 = Date.now();
  start().then(r => { settled = { ok: true, r }; }, e => { settled = { ok: false, e }; });
  let job = null, lastSeq = null, cancelSent = false, pollFails = 0, slowLogged = false;
  while (true) {
    await sleep(o.pollMs);
    if (h.isCancelled() && !cancelSent) { cancelSent = true; await client.cancel().catch(() => {}); h.log('Cancel sent.'); }
    try {
      const j = pickJob(await client.jobs(), before, kind);
      pollFails = 0;
      if (j) { job = j; h.progress(j); }
      if (j && j.thumb && j.thumb.seq !== lastSeq) {
        lastSeq = j.thumb.seq;
        const uri = await client.thumb(j.id).catch(() => null);
        if (uri) h.thumb(uri);
      }
    } catch (e) {
      pollFails++;
      // once per job: a busy MatteDesk misses many reads, and the job goes on
      if (!slowLogged) { slowLogged = true; h.log('Progress read failed: ' + e.message + ' (MatteDesk may just be busy; more of these are not logged).'); }
    }
    if (h.pingHost) {
      const p0 = Date.now();
      try { await h.pingHost(); pings.push(Date.now() - p0); } catch (e) { pings.push(-1); }
    }
    // a server that died leaves its last job "running" forever: stop once the request failed and polls fail too
    if (settled && (!job || job.state !== 'running' || pollFails >= 2)) break;
  }
  const ok = settled.ok && (!job || job.state === 'done');
  return {
    ok,
    result: settled.ok ? settled.r : null,
    error: job && job.error ? explain(job.error) : (settled.ok ? null : explain(settled.e.message)),
    job,
    seconds: Math.round((Date.now() - t0) / 100) / 10
  };
}

function pingSummary(pings) {
  const good = pings.filter(x => x >= 0);
  return good.length ? { count: good.length, worstMs: Math.max.apply(null, good), avgMs: Math.round(good.reduce((a, b) => a + b, 0) / good.length) } : null;
}

// Which models made a matte, for the label on the layers and the report.
const MODELS = {
  core: { label: 'SAM 3.1 core (hard edge)', models: ['SAM 3.1'], commercialOk: true },
  matanyone: { label: 'SAM 3.1 + MatAnyone2 (soft edge)', models: ['SAM 3.1', 'MatAnyone2'], commercialOk: false }
};

// Models behind exported mattes from their edge modes (an update exports whatever is active in MatteDesk).
// Anything but the SAM 3.1 core counts as non-commercial unless known otherwise.
function modelsOfEdges(modes) {
  const ms = Array.from(new Set((modes || []).map(m => m || 'core')));
  if (!ms.length || ms.every(m => m === 'core')) return MODELS.core;
  if (ms.every(m => m === 'core' || m === 'matanyone')) return MODELS.matanyone;
  const other = ms.filter(m => m !== 'core');
  return { label: 'SAM 3.1 + ' + other.join(' + ') + ' (MatteDesk)', models: ['SAM 3.1'].concat(other), commercialOk: false };
}

// "…/ball_####.png" + 1012 -> "…/ball_1012.png"
function frameFile(pattern, frame) {
  return String(pattern).replace(/#+/, m => String(frame).padStart(m.length, '0'));
}

// The whole step 1 run: key every object, compute them one by one, then ONE export for all of them, so the
// front-to-back subtraction is the same as in MatteDesk. Commercial-safe keeps the SAM 3.1 core (never MatAnyone2).
// Returns what the host script needs to build the <shot>_MATTES precomp.
async function runShot(client, info, objects, settings, hooks, opts) {
  try { return await shotSteps(client, info, objects, settings || {}, hooks, opts); } catch (e) {
    const out = new Error(explain(e.message));
    out.status = e.status;
    throw out;
  }
}

async function shotSteps(client, info, objects, settings, hooks, opts) {
  const h = hooksOf(hooks);
  const list = (objects || []).filter(o => o && (String(o.name || '').trim()));
  if (!list.length) throw new Error('Add an object first: a name and a prompt, or clicks on the plate.');
  let names = list.map(o => safeName(o.name, 'object'));
  const dup = names.find((n, i) => names.indexOf(n) !== i);
  if (dup) throw new Error('Two objects are called "' + dup + '". Give each one its own name.');
  // update: the objects were keyed and maybe refined in MatteDesk; recompute what is stale and export again,
  // never touching their keys.
  const update = !!settings.update;
  if (!update) {
    for (const o of list) {
      if (!String(o.prompt || '').trim() && !(o.positive || []).length && !o.keyed) throw new Error('"' + o.name + '" needs a prompt or an include click.');
    }
  }
  const safe = settings.commercialSafe !== false;

  const shot = await prepareShot(client, info, h);
  const keyFrame = shot.range.first;   // the clicks are made on the first frame of the range
  if (update) {
    const have = ((await client.objects()).objects || []).map(x => x.name);
    // whole-scene rows SAM found nothing for were never made: leave them out instead of stopping
    const gone = list.filter((o, i) => o.scene && have.indexOf(names[i]) < 0).map(o => safeName(o.name, 'object'));
    if (gone.length) { h.log('Not in this shot: ' + gone.join(', ') + ' (whole scene; left out).'); names = names.filter(n => gone.indexOf(n) < 0); }
    const missing = names.filter(n => have.indexOf(n) < 0);
    if (missing.length) throw new Error('Not in MatteDesk yet: ' + missing.join(', ') + '. Compute them first.');
  } else {
    const before = ((await client.objects()).objects || []).map(x => x.name);
    for (const o of list) {
      if (h.isCancelled()) throw new Error('Cancelled.');
      if (o.keyed && !(o.positive || []).length && !String(o.prompt || '').trim()) continue;   // keyed from AE masks already
      try {
        await keyObject(client, o, keyFrame, { width: info.width, height: info.height }, h, opts);
      } catch (e) {
        // whole scene: "sky" in an interior finds nothing; that row is left out. The user's own objects still stop the run.
        if (!o.scene || !nothingFound(e.message)) throw e;
        const n = safeName(o.name, 'object');
        h.log('No ' + (String(o.prompt || '').trim() || n) + ' in this shot: "' + n + '" left out (whole scene).');
        names = names.filter(x => x !== n);
        o.sentKey = null;
        // made by this run and never keyed: delete it, or MatteDesk keeps an empty object (Update would compute it, and
        // as a front object without a result it holds up the objects behind it)
        if (before.indexOf(n) < 0 && client.deleteObject) {
          await client.deleteObject(n).catch(err => h.log('Could not delete the empty "' + n + '" in MatteDesk: ' + err.message));
        }
      }
    }
  }
  if (!names.length) throw new Error('SAM 3.1 found none of the objects in this shot.');

  const pings = [], steps = [], mattes = [];
  // Commercial-safe: always the SAM 3.1 core. Otherwise a new run makes MatAnyone2 edges; an update exports what is
  // active in MatteDesk (the user's choice there), and makes MatAnyone2 edges only when nothing current is active.
  let source = safe ? 'core' : (update ? 'active' : 'matanyone');
  for (const name of names) {
    if (h.isCancelled()) throw new Error('Cancelled.');
    if (await coreIsCurrent(client, name)) {
      h.log('"' + name + '" is up to date in MatteDesk; nothing to compute.');
      steps.push({ object: name, stage: 'core', ok: true, skipped: 'up to date', seconds: 0 });
      continue;
    }
    h.status('Computing "' + name + '"…');
    const r = await followJob(client, () => client.computeAll(name), 'compute_all', h, opts, pings);
    const cr = r.result || {};
    steps.push({ object: name, stage: 'core', ok: r.ok, error: r.error, seconds: r.seconds, job: r.job && { id: r.job.id, done: r.job.done, total: r.job.total, state: r.job.state },
      recomputed: cr.recomputed, cached: cr.cached, cropsRecomputed: cr.crops_recomputed, cropsReason: cr.crops_reason ? english(cr.crops_reason) : cr.crops_reason });
    if (!r.ok) return finish(false, r.error);
    if (r.result && r.result.mask12_error) h.log('"' + name + '": ' + explain(r.result.mask12_error));
  }
  if (!safe && !update) {
    if (!(await softEdges())) source = 'core';
  }

  const exportBody = src => ({ objects: names, source: src, scope: shot.range.whole ? 'all' : 'work_area', format: 'png', multichannel: false });
  h.status('Exporting the mattes…');
  let exp = await followJob(client, () => client.exportMattes(exportBody(source)), null, h, opts, pings);
  steps.push({ stage: 'export', source, ok: exp.ok, error: exp.error, seconds: exp.seconds });
  if (!exp.ok && source === 'active' && !h.isCancelled()) {
    // expected on an update when nothing current is active: not a failure of the run, the next step makes the edges
    Object.assign(steps[steps.length - 1], { ok: true, skipped: 'nothing current active in MatteDesk', error: null, detail: exp.error });
    h.log('Nothing current is active in MatteDesk (' + exp.error + '). Making MatAnyone2 edges again.');
    source = (await softEdges()) ? 'matanyone' : 'core';
    exp = await followJob(client, () => client.exportMattes(exportBody(source)), null, h, opts, pings);
    steps.push({ stage: 'export', source, ok: exp.ok, error: exp.error, seconds: exp.seconds });
  }
  if (!exp.ok) return finish(false, exp.error);
  const entries = (((exp.result || {}).outputs || {}).objects) || [];
  for (const name of names) {
    const e = entries.find(x => x.name === name);
    if (!e || !e.matte) return finish(false, 'MatteDesk wrote no matte for "' + name + '".');
    mattes.push({ name, pattern: e.matte, firstFile: frameFile(e.matte, shot.range.first), version: e.version || null, edgeMode: e.edge_mode || null,
      depth: typeof e.depth_order === 'number' ? e.depth_order : null });
  }
  return finish(true, null);

  // MatAnyone2 on every object; false (and a log line) when it can't run, e.g. not installed.
  async function softEdges() {
    for (const name of names) {
      if (h.isCancelled()) throw new Error('Cancelled.');
      h.status('Soft edges for "' + name + '" (MatAnyone2)…');
      const r = await followJob(client, () => client.finalize(name, { stage: 'matanyone' }), null, h, opts, pings);
      steps.push({ object: name, stage: 'matanyone', ok: r.ok, error: r.error, seconds: r.seconds });
      if (!r.ok) {
        if (h.isCancelled()) throw new Error(r.error || 'Cancelled.');
        h.log('MatAnyone2 did not run (' + r.error + '). Keeping the SAM 3.1 core mattes.');
        return false;
      }
    }
    return true;
  }

  function finish(ok, error) {
    const m = source === 'active' ? modelsOfEdges(mattes.map(x => x.edgeMode)) : MODELS[source];
    return {
      ok, error, steps,
      seconds: Math.round(steps.reduce((a, s) => a + (s.seconds || 0), 0) * 10) / 10,
      workDir: shot.workDir, shot: shot.shot, mattedesk: shot.version,
      range: shot.range, firstFrame: shot.first, keyFrame,
      commercialSafe: safe, update, source, label: m.label, models: m.models, commercialOk: m.commercialOk,
      mattes: ok ? mattes : [],
      sentKeys: list.map(o => o.sentKey || null),
      hostPing: pingSummary(pings)
    };
  }
}

// Step 0's single-object Compute (no export), kept for its tests and as the smallest end-to-end check.
async function runCompute(client, info, object, hooks, opts) {
  try {
    const h = hooksOf(hooks);
    const name = safeName(object.name, 'object');
    if (!String(object.prompt || '').trim()) throw new Error('Give the object a prompt, for example "person" or "red ball".');
    const shot = await prepareShot(client, info, h);
    await keyObject(client, { name: object.name, prompt: object.prompt }, shot.range.first, { width: info.width, height: info.height }, h, opts);
    const pings = [];
    h.status('Computing…');
    const r = await followJob(client, () => client.computeAll(name), 'compute_all', h, opts, pings);
    return { ok: r.ok, error: r.error, job: r.job, seconds: r.seconds, workDir: shot.workDir, hostPing: pingSummary(pings) };
  } catch (e) {
    const out = new Error(explain(e.message));
    out.status = e.status;
    throw out;
  }
}

// AE masks on the plate layer turned into SAM 3.1 clicks on one frame (from md2ae_maskKeys in host.jsx), so SAM draws
// the real outline: a loose rectangle around a car gives the car, not a rectangle.
// masks: [{ name, mode: 'add' | 'remove', points: [[x, y], ...] }] in plate pixels.
// Include clicks: up to 3 points deep inside the Add masks (and outside every Subtract mask), spread apart.
// Exclude clicks: the deepest point of each Subtract mask, and one just outside each side of the Add masks' box.
// keyFromMasks also cuts the Subtract masks out of the key SAM made (cutKey).
function insidePoly(x, y, p) {
  let c = false;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    if ((p[i][1] > y) !== (p[j][1] > y) && x < (p[j][0] - p[i][0]) * (y - p[i][1]) / (p[j][1] - p[i][1]) + p[i][0]) c = !c;
  }
  return c;
}
function edgeDist(x, y, p) {
  let d = Infinity;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    const ax = p[j][0], ay = p[j][1], dx = p[i][0] - ax, dy = p[i][1] - ay;
    const L = dx * dx + dy * dy;
    const t = L ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / L)) : 0;
    d = Math.min(d, Math.hypot(x - ax - t * dx, y - ay - t * dy));
  }
  return d;
}
function bboxOf(polys) {
  const xs = [], ys = [];
  polys.forEach(p => p.forEach(q => { xs.push(q[0]); ys.push(q[1]); }));
  return [Math.min.apply(null, xs), Math.min.apply(null, ys), Math.max.apply(null, xs), Math.max.apply(null, ys)];
}
function gridIn(b, n) {
  const out = [];
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) out.push([b[0] + (b[2] - b[0]) * (i + 0.5) / n, b[1] + (b[3] - b[1]) * (j + 0.5) / n]);
  return out;
}
function maskPoints(masks, width, height) {
  const ok = (masks || []).filter(m => (m.points || []).length >= 3);
  const adds = ok.filter(m => m.mode !== 'remove').map(m => m.points);
  const removes = ok.filter(m => m.mode === 'remove').map(m => m.points);
  if (!adds.length) return { positive: [], negative: [] };
  const all = adds.concat(removes);
  const inObj = (x, y) => adds.some(p => insidePoly(x, y, p)) && !removes.some(p => insidePoly(x, y, p));
  const depth = (x, y) => Math.min.apply(null, all.map(p => edgeDist(x, y, p)));
  const box = bboxOf(adds);
  const cand = gridIn(box, 24).filter(q => inObj(q[0], q[1])).map(q => ({ q, d: depth(q[0], q[1]) }));
  const positive = [];
  if (cand.length) {
    const maxD = Math.max.apply(null, cand.map(c => c.d));
    // only well inside: a loose rectangle's lower half is often ground
    const deep = cand.filter(c => c.d >= 0.75 * maxD);
    let pick = deep.reduce((a, c) => (c.d > a.d ? c : a));
    positive.push(pick.q);
    while (positive.length < 3) {
      let best = null, bestD = 0;
      deep.forEach(c => {
        const m = Math.min.apply(null, positive.map(p => Math.hypot(p[0] - c.q[0], p[1] - c.q[1])));
        if (m > bestD) { bestD = m; best = c; }
      });
      if (!best || bestD < 0.4 * maxD) break;
      positive.push(best.q);
    }
  }
  const negative = [];
  removes.forEach(p => {
    const c = gridIn(bboxOf([p]), 16).filter(q => insidePoly(q[0], q[1], p));
    if (c.length) negative.push(c.reduce((a, q) => (edgeDist(q[0], q[1], p) > edgeDist(a[0], a[1], p) ? q : a)));
  });
  const m = Math.max(8, 0.06 * Math.max(box[2] - box[0], box[3] - box[1]));
  const cx = (box[0] + box[2]) / 2, cy = (box[1] + box[3]) / 2;
  [[box[0] - m, cy], [box[2] + m, cy], [cx, box[1] - m], [cx, box[3] + m]].forEach(q => {
    if (q[0] >= 0 && q[0] < width && q[1] >= 0 && q[1] < height && !adds.some(p => insidePoly(q[0], q[1], p))) negative.push(q);
  });
  return { positive: clampPoints(positive, width, height), negative: clampPoints(negative, width, height) };
}

// frameIndex: source frame (0 = the movie's first frame) of the comp's current time. On the first frame of the range
// the clicks also become the object's clicks in the panel (returned), so they show on the plate and can be edited.
async function keyFromMasks(client, shot, object, maskData, hooks, size, opts) {
  const h = hooksOf(hooks);
  const name = safeName(object.name, 'object');
  const pts = maskPoints(maskData.masks, size.width, size.height);
  if (!pts.positive.length) throw new Error('No usable mask on the plate layer: draw a closed mask around the object (Add, or None mode).');
  const frame = shot.first + maskData.frameIndex;
  if (frame < shot.range.first || frame > shot.range.last) {
    throw new Error('The current time is outside the layer\'s in and out points (frame ' + frame + ', range ' + shot.range.first + '-' + shot.range.last + '). Move the time indicator onto the plate.');
  }
  const prompt = String(object.prompt || '').trim();
  const objs = (await client.objects()).objects || [];
  if (!objs.some(x => x.name === name)) {
    await client.createObject(name, prompt ? [prompt] : []);
    h.log('Object "' + name + '" created.');
  }
  h.status('Keying "' + name + '" from the AE masks on frame ' + frame + '…');
  const o = optsOf(opts);
  const send = () => whenComfyReady(() => client.setPoints(name, frame, { positive: pts.positive, negative: pts.negative, prompt: prompt || null }),
    h, o.comfyWaitMs, o.comfyEveryMs);
  let r = await send();
  if (r.kept === 'polygon') {
    // the polygon key the first step 2 build made from AE masks: replace it (MatteDesk keeps it in its key undo history)
    await client.deleteKey(name, frame);
    h.log('Replaced the old mask-shaped key of "' + name + '" on frame ' + frame + '.');
    r = await send();
  }
  if (r.kept) throw new Error('Frame ' + frame + ' of "' + name + '" has a ' + r.kept + ' key made in MatteDesk; the masks do not ' +
    'overwrite it. Delete that key in MatteDesk, or move the time indicator to another frame.');
  if (r.empty) throw new Error(explain(r.detail || ('SAM 3.1 found nothing inside the masks for "' + name + '".')));
  h.log('"' + name + '" keyed on frame ' + frame + ' from ' + pts.positive.length + ' include / ' + pts.negative.length +
    ' exclude click(s) taken from the AE masks.');
  const cuts = { frame, polygons: maskData.masks.filter(m => m.mode === 'remove' && (m.points || []).length >= 3).map(m => m.points) };
  await cutKey(client, name, frame, cuts, pts.positive, pts.negative, h);
  return { name, frame, positive: pts.positive, negative: pts.negative, cuts, sentKey: keySig(prompt, pts.positive, pts.negative, frame) };
}

// What md2ae_buildMattes (host.jsx) gets, as an object literal: ExtendScript has no JSON.parse, so the panel calls
// 'md2ae_buildMattes(' + JSON.stringify(args) + ')' and JSON is valid ExtendScript.
function mattesArgs(info, res) {
  return {
    compId: info.compId, layerIndex: info.layerIndex, layerName: info.layerName,
    shot: res.shot, fps: info.fps, width: info.width, height: info.height, pixelAspect: info.pixelAspect || 1,
    duration: info.duration || info.frames / info.fps, firstFrame: res.firstFrame,
    label: 'jd_MatteDesk2AE · ' + res.label + (res.commercialOk ? ' · commercial use OK' : ' · NON-COMMERCIAL models') +
      ' · MatteDesk ' + res.mattedesk + ' · frames ' + res.range.first + '-' + res.range.last,
    mattes: res.mattes.map(m => ({ name: m.name, firstFile: m.firstFile, startFrame: res.range.first }))
  };
}

// Which panel object do the AE masks key? A mask named after an object keys that object ('car' masks
// re-keyed the selected 'soldier'). Masks with AE's default names ("Mask 1") key the selected object.
function pickMaskTarget(objects, active, masks) {
  const byName = {};
  (objects || []).forEach((o, i) => { const n = String(o.name || '').trim().toLowerCase(); if (n && !(n in byName)) byName[n] = i; });
  const hit = [];
  (masks || []).forEach(m => {
    const i = byName[String(m.name || '').trim().toLowerCase()];
    if (i !== undefined && hit.indexOf(i) < 0) hit.push(i);
  });
  if (hit.length > 1) {
    return { index: -1, error: 'The masks name several objects (' + hit.map(i => objects[i].name).join(', ') +
      '). Key one object at a time: keep only its masks on the plate layer, or rename the others.' };
  }
  if (hit.length === 1) return { index: hit[0], byName: true };
  return { index: active, byName: false };
}

module.exports = {
  pickMaskTarget, nothingFound, sceneRows, SCENE_PROMPTS,
  prepareShot, keyObject, followJob, keyFromMasks, maskPoints, keySig, modelsOfEdges, english,
  mattesArgs,
  sequencePattern, safeName, shotName, workDirFor, colorspaceFor, workRange, clampPoints, frameFile,
  pickJob, runningJob, maxJobId, startStallMeter, explain, runCompute, runShot, MODELS
};

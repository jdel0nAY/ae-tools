// A small stand-in for the MatteDesk server: the routes jd_MatteDesk2AE uses, with the same shapes
// (read from MatteDesk 0.63's app.py and engine/jobs.py). Long jobs keep their request open, like MatteDesk.
'use strict';
const http = require('http');

// 1x1 JPEG
const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=', 'base64');

function start(opts) {
  // detectErrors: details answered (409) by the first detect calls, e.g. 'ComfyUI nie odpowiada (127.0.0.1:8000)'.
  // detectNoneFor: prompts SAM finds nothing for, answered like MatteDesk 0.63: ComfyUI's SaveImage fails on zero masks (409).
  // dropEveryOtherJobs: every second GET /api/jobs gets no answer (a server busy computing).
  // pointsEmpty: the points route answers 200 + empty:true (MatteDesk's "nothing found at these clicks").
  // finalizeError: detail of a 409 from finalize (e.g. a missing MatAnyone2 node). firstFrame: MatteDesk's first frame.
  // coreDone: objects whose stage strip says the core is current. dieOnCompute: the server dies mid compute_all (MemoryError).
  // stall: [{ path: RegExp, ms }], the first request to each path is answered that much later (MatteDesk 0.72 goes quiet
  // for a while after it opens a new shot).
  const o = Object.assign({ cutsAll: false, stall: [], frames: 20, frameMs: 40, busy: false, detectNone: false, detectErrors: [], pointsEmpty: false,
    finalizeError: null, activeStale: false, activeEdge: null, firstFrame: 1001, width: 1280, height: 720, coreDone: [], dieOnCompute: false, keptKinds: {}, detectNoneFor: [], dropEveryOtherJobs: false }, opts || {});
  const detectErrors = o.detectErrors.slice();
  const st = { jobs: [], nextId: 1, objects: [], requests: [], cancel: false, opened: null, workArea: null, keys: {} };
  if (o.busy) st.jobs.push({ id: st.nextId++, kind: 'run', label: 'Someone else', state: 'running', step: '', done: 0, total: 0, started: Date.now() / 1000 });

  function send(res, code, body) {
    const data = Buffer.from(JSON.stringify(body));
    res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': data.length });
    res.end(data);
  }
  function snapshot() {
    const now = Date.now() / 1000;
    return st.jobs.map(j => Object.assign({}, j, { elapsed_s: Math.round(((j.ended || now) - j.started) * 10) / 10 }));
  }

  const stalls = o.stall.slice();
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', async () => {
      const i = stalls.findIndex(x => x.path.test(req.url));
      if (i >= 0) { const ms = stalls.splice(i, 1)[0].ms; await new Promise(r => setTimeout(r, ms)); }
      const url = new URL(req.url, 'http://x');
      const body = raw ? JSON.parse(raw) : null;
      if (st.dead) return req.socket.destroy();
      st.requests.push({ method: req.method, path: url.pathname, body });
      const p = url.pathname;
      let m;
      if (req.method === 'GET' && p === '/api/version') return send(res, 200, { version: '0.63-mock', stale: false });
      if (req.method === 'GET' && p === '/api/jobs' && o.dropEveryOtherJobs && (st.jobReads = (st.jobReads || 0) + 1) % 2 === 0) return req.socket.destroy();
      if (req.method === 'GET' && p === '/api/jobs') return send(res, 200, { jobs: snapshot(), gpu: {} });
      if (req.method === 'POST' && p === '/api/jobs/cancel') { st.cancel = true; return send(res, 200, { success: true, cancelled: true }); }
      if (req.method === 'GET' && p === '/api/jobs/thumb') {
        const j = st.jobs.find(x => String(x.id) === url.searchParams.get('job'));
        if (!j || !j.thumb) { res.writeHead(204); return res.end(); }
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': JPEG.length });
        return res.end(JPEG);
      }
      if (req.method === 'POST' && p === '/api/project/open_or_create') {
        st.opened = body;
        return send(res, 200, { success: true, project: { shot: body.shot_name, first_frame: o.firstFrame, last_frame: o.firstFrame + o.frames - 1 }, work_dir: body.work_dir });
      }
      if (req.method === 'PUT' && p === '/api/project/work_area') {
        st.workArea = body.range;
        const sh = [o.firstFrame, o.firstFrame + o.frames - 1];
        return send(res, 200, { range: body.range, shot: sh, effective: body.range || sh, is_whole: !body.range });
      }
      if (req.method === 'GET' && /^\/api\/frame\/\d+$/.test(p)) {
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': JPEG.length });
        return res.end(JPEG);
      }
      if (req.method === 'GET' && /^\/api\/object\/[^/]+\/frame\/\d+$/.test(p)) {
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': JPEG.length });
        return res.end(JPEG);
      }
      if ((m = p.match(/^\/api\/object\/([^/]+)\/points\/(\d+)$/))) {
        const pts = [].concat(body.positive || [], body.negative || []);
        const bad = pts.find(q => !(q[0] >= 0 && q[0] < o.width && q[1] >= 0 && q[1] < o.height));
        if (bad) return send(res, 400, { detail: 'Punkt poza kadrem [' + bad + '] (kadr ' + o.width + '×' + o.height + ' px) – kliknij na obrazie' });
        if (o.pointsEmpty) return send(res, 200, { success: true, frame: +m[2], empty: true, detail: 'SAM 3.1 nie znalazł obiektu przy tych punktach – dodaj punkt + wyraźnie na obiekcie' });
        const kk = o.keptKinds[decodeURIComponent(m[1])];
        if (kk) return send(res, 200, { success: true, frame: +m[2], kept: kk, detail: 'klatka ma klucz' });
        st.keys[decodeURIComponent(m[1])] = { frame: +m[2], kind: 'points' };
        return send(res, 200, { success: true, frame: +m[2], key: { frame: +m[2], author: 'user', kind: 'points' } });
      }
      if ((m = p.match(/^\/api\/object\/([^/]+)$/)) && req.method === 'DELETE') {
        const n = decodeURIComponent(m[1]), i = st.objects.findIndex(x => x.name === n);
        if (i < 0) return send(res, 404, { detail: 'no object ' + n });
        st.objects.splice(i, 1);
        return send(res, 200, { success: true });
      }
      if ((m = p.match(/^\/api\/object\/([^/]+)\/keys\/(\d+)$/)) && req.method === 'DELETE') {
        if (url.searchParams.get('confirm') !== 'true') return send(res, 400, { detail: 'wymaga potwierdzenia' });
        delete o.keptKinds[decodeURIComponent(m[1])];
        return send(res, 200, { success: true });
      }
      if ((m = p.match(/^\/api\/object\/([^/]+)\/keys\/(\d+)$/)) && req.method === 'POST') {
        // a base mask (core | preview) stands on its own; an empty one needs an Add polygon. cutsAll: the cuts leave nothing.
        const kept = body.source === 'core' && st.keys[decodeURIComponent(m[1])];
        if (o.cutsAll || (!kept && !(body.polygons || []).some(q => q.mode === 'add'))) return send(res, 400, { detail: 'Pusta maska klucza' });
        st.keys[decodeURIComponent(m[1])] = { frame: +m[2], kind: 'polygon' };
        return send(res, 200, { success: true, key: { frame: +m[2], author: 'user', kind: 'polygon' } });
      }
      if ((m = p.match(/^\/api\/object\/([^/]+)\/finalize$/))) {
        if (o.finalizeError) return send(res, 409, { detail: o.finalizeError });
        return send(res, 200, { success: true, run: 'v001', object: decodeURIComponent(m[1]) });
      }
      if (req.method === 'POST' && p === '/api/export') {
        if (body.source === 'active' && o.activeStale) return send(res, 409, { detail: 'Brak wyniku ze źródła „Aktywna wersja”: x: brak aktualnego wyniku finalnego' });
        const root = (st.opened ? st.opened.work_dir : 'W').split('\\').join('/') + '/export/mattes/';
        const objs = (body.objects || []).map(n => ({ name: n, depth_order: st.objects.findIndex(x => x.name === n), matte: root + n + '/' + n + '_####.png',
          version: body.source === 'core' ? 'core' : 'v001', edge_mode: body.source === 'core' ? 'core' : (body.source === 'active' ? (o.activeEdge || 'matanyone') : 'matanyone') }));
        return send(res, 200, { success: true, outputs: { objects: objs }, source: body.source, scope: body.scope });
      }
      if ((m = p.match(/^\/api\/object\/([^/]+)\/stages$/))) {
        const done = o.coreDone.indexOf(decodeURIComponent(m[1])) >= 0;
        return send(res, 200, { object: decodeURIComponent(m[1]), stages: [{ id: 'core', state: done ? 'done' : 'stale' }, { id: 'final', state: 'todo' }] });
      }
      if (req.method === 'GET' && p === '/api/objects') return send(res, 200, { objects: st.objects, groups: [] });
      if (req.method === 'POST' && p === '/api/object') {
        if (st.objects.some(x => x.name === body.name)) return send(res, 400, { detail: 'Obiekt istnieje' });
        st.objects.push({ name: body.name, prompts: body.prompts });
        return send(res, 200, { success: true, object: { name: body.name } });
      }
      if ((m = p.match(/^\/api\/object\/([^/]+)\/detect$/))) {
        if (detectErrors.length) return send(res, 409, { detail: detectErrors.shift() });
        if (o.detectNoneFor.indexOf(body.prompt) >= 0) return send(res, 409, { detail: 'SAM 3.1 nie powiódł się: Błąd w węźle SaveImage: index 0 is out of bounds for dimension 0 with size 0' });
        return send(res, 200, { success: true, frame: body.frame, candidates: o.detectNone ? [] : [{ bbox: [1, 2, 3, 4], score: 0.9 }] });
      }
      if ((m = p.match(/^\/api\/object\/([^/]+)\/choose$/))) {
        st.keys[decodeURIComponent(m[1])] = { frame: body.frame, kind: 'mask' };
        return send(res, 200, { success: true });
      }
      if ((m = p.match(/^\/api\/object\/([^/]+)\/compute_all$/))) {
        const name = decodeURIComponent(m[1]);
        const j = { id: st.nextId++, kind: 'compute_all', label: 'Przelicz nieaktualne: ' + name, state: 'running', step: 'rdzeń', done: 0, total: st.workArea ? st.workArea[1] - st.workArea[0] + 1 : o.frames, unit: 'frames', obj: name, started: Date.now() / 1000 };
        st.jobs.push(j);
        const t = setInterval(() => {
          if (st.cancel) {
            clearInterval(t); j.state = 'cancelled'; j.ended = Date.now() / 1000;
            return send(res, 409, { detail: j.label + ': przerwane przez użytkownika' });
          }
          j.done++; j.thumb = { frame: 1000 + j.done, seq: j.done };
          if (o.dieOnCompute && j.done >= 2) { clearInterval(t); st.dead = true; return req.socket.destroy(); }
          if (j.done >= j.total) {
            clearInterval(t); j.state = 'done'; j.ended = Date.now() / 1000;
            send(res, 200, { success: true, mask12_error: null, frames: [1, j.total] });
          }
        }, o.frameMs);
        return undefined;
      }
      return send(res, 404, { detail: 'Not Found' });
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, st })));
}

module.exports = { start };

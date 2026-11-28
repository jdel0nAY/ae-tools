// A small stand-in for the MatteDesk server: the routes jd_MatteDesk2AE uses, with the same shapes
// (read from MatteDesk 0.63's app.py and engine/jobs.py). Long jobs keep their request open, like MatteDesk.
'use strict';
const http = require('http');

// 1x1 JPEG
const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=', 'base64');

function start(opts) {
  // detectErrors: details answered (409) by the first detect calls, e.g. 'ComfyUI nie odpowiada (127.0.0.1:8000)'.
  const o = Object.assign({ frames: 20, frameMs: 40, busy: false, detectNone: false, detectErrors: [] }, opts || {});
  const detectErrors = o.detectErrors.slice();
  const st = { jobs: [], nextId: 1, objects: [], requests: [], cancel: false, opened: null };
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

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const body = raw ? JSON.parse(raw) : null;
      st.requests.push({ method: req.method, path: url.pathname, body });
      const p = url.pathname;
      let m;
      if (req.method === 'GET' && p === '/api/version') return send(res, 200, { version: '0.63-mock', stale: false });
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
        return send(res, 200, { success: true, project: { shot: body.shot_name, first_frame: 1001, last_frame: 1000 + o.frames }, work_dir: body.work_dir });
      }
      if (req.method === 'GET' && p === '/api/objects') return send(res, 200, { objects: st.objects, groups: [] });
      if (req.method === 'POST' && p === '/api/object') {
        if (st.objects.some(x => x.name === body.name)) return send(res, 400, { detail: 'Obiekt istnieje' });
        st.objects.push({ name: body.name, prompts: body.prompts });
        return send(res, 200, { success: true, object: { name: body.name } });
      }
      if ((m = p.match(/^\/api\/object\/([^/]+)\/detect$/))) {
        if (detectErrors.length) return send(res, 409, { detail: detectErrors.shift() });
        return send(res, 200, { success: true, frame: body.frame, candidates: o.detectNone ? [] : [{ bbox: [1, 2, 3, 4], score: 0.9 }] });
      }
      if ((m = p.match(/^\/api\/object\/([^/]+)\/choose$/))) return send(res, 200, { success: true });
      if ((m = p.match(/^\/api\/object\/([^/]+)\/compute_all$/))) {
        const name = decodeURIComponent(m[1]);
        const j = { id: st.nextId++, kind: 'compute_all', label: 'Przelicz nieaktualne: ' + name, state: 'running', step: 'rdzeń', done: 0, total: o.frames, unit: 'frames', obj: name, started: Date.now() / 1000 };
        st.jobs.push(j);
        const t = setInterval(() => {
          if (st.cancel) {
            clearInterval(t); j.state = 'cancelled'; j.ended = Date.now() / 1000;
            return send(res, 409, { detail: j.label + ': przerwane przez użytkownika' });
          }
          j.done++; j.thumb = { frame: 1000 + j.done, seq: j.done };
          if (j.done >= j.total) {
            clearInterval(t); j.state = 'done'; j.ended = Date.now() / 1000;
            send(res, 200, { success: true });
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

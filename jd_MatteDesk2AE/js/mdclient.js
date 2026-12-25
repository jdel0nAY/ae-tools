// jd_MatteDesk2AE: talks to the local MatteDesk server (http://127.0.0.1:8765) with Node's http module.
// Node, not fetch: MatteDesk only allows browser calls from its own page (CORS), and a CEP panel with
// --enable-nodejs can use Node directly. Every call is asynchronous, so the panel and AE never wait on it.
// MIT, see ../../LICENSE.
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

function detailOf(body) {
  if (!body) return '';
  if (typeof body === 'string') return body.slice(0, 300);
  const d = body.detail;
  if (typeof d === 'string') return d;
  if (Array.isArray(d)) return d.map(x => (x && (x.msg || x.message)) || JSON.stringify(x)).join('; ');
  if (d && typeof d === 'object') return d.detail || d.message || JSON.stringify(d);
  return '';
}

function createClient(opts) {
  const host = (opts && opts.host) || '127.0.0.1';
  const port = (opts && opts.port) || 8765;
  // MatteDesk 0.72 can answer nothing for a while after it opens a new shot. A server that is not running refuses the
  // connection at once, so the calls of a run can wait; only the panel's server check and the progress reads give up early.
  const waitMs = (opts && opts.waitMs) || 120000;
  const quick = ms => (opts && opts.quickMs) || ms;

  function request(method, p, body, timeoutMs) {
    return new Promise((resolve, reject) => {
      const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
      const headers = data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {};
      const req = http.request({ host, port, method, path: p, headers }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const type = String(res.headers['content-type'] || '');
          let payload = buf;
          if (type.indexOf('application/json') >= 0) {
            try { payload = JSON.parse(buf.toString('utf8')); } catch (e) { payload = buf.toString('utf8'); }
          }
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve({ status: res.statusCode, body: payload, type });
          } else {
            const err = new Error(detailOf(payload) || ('HTTP ' + res.statusCode));
            err.status = res.statusCode;
            err.body = payload;
            reject(err);
          }
        });
      });
      req.on('error', reject);
      if (timeoutMs) {
        req.setTimeout(timeoutMs, () => {
          const e = new Error('MatteDesk did not answer in ' + Math.round(timeoutMs / 1000) + ' s');
          e.code = 'ETIMEDOUT';
          req.destroy(e);
        });
      }
      if (data) req.write(data);
      req.end();
    });
  }

  const enc = encodeURIComponent;
  const json = r => r.body;
  const dataUri = r => (r.status === 204 || !r.body || !r.body.length) ? null
    : 'data:' + (String(r.type).split(';')[0] || 'image/jpeg') + ';base64,' + Buffer.from(r.body).toString('base64');

  return {
    request,
    // wait = true inside a run: hold on while MatteDesk is busy.
    version: wait => request('GET', '/api/version', undefined, wait ? waitMs : quick(2500)).then(json),
    jobs: wait => request('GET', '/api/jobs', undefined, wait ? waitMs : quick(5000)).then(json),
    currentProject: () => request('GET', '/api/project/current', undefined, waitMs).then(json),
    openOrCreate: req => request('POST', '/api/project/open_or_create', req, 600000).then(json),
    objects: () => request('GET', '/api/objects', undefined, waitMs).then(json),
    createObject: (name, prompts) => request('POST', '/api/object', { name, prompts: prompts || [] }, waitMs).then(json),
    detect: (name, frame, prompt) =>
      request('POST', '/api/object/' + enc(name) + '/detect', { frame, prompt: prompt || null }, 600000).then(json),
    choose: (name, frame, candidate) =>
      request('POST', '/api/object/' + enc(name) + '/choose', { frame, candidate: candidate || 0 }, waitMs).then(json),
    // Long job: the request stays open until MatteDesk finishes. No timeout; progress comes from jobs().
    computeAll: name => request('POST', '/api/object/' + enc(name) + '/compute_all', {}).then(json),
    cancel: () => request('POST', '/api/jobs/cancel', {}, waitMs).then(json),
    // Stage strip of an object: {stages: [{id: 'core'|'final'|…, state: 'done'|'stale'|'todo'|'locked'}], …}.
    stages: name => request('GET', '/api/object/' + enc(name) + '/stages', undefined, waitMs).then(json),
    // [first, last] MatteDesk frames, or null for the whole shot (the work area is kept in project.json).
    setWorkArea: range => request('PUT', '/api/project/work_area', { range: range || null }, waitMs).then(json),
    // Include / exclude clicks (plate pixels) on one frame = that frame's key. 200 with empty:true = nothing found.
    setPoints: (name, frame, pts) =>
      request('POST', '/api/object/' + enc(name) + '/points/' + enc(frame), pts, 600000).then(json),
    // A key from a mask: polygons [{mode: 'add'|'remove', p: [[x, y], ...]}] on an empty base (source 'empty').
    // Deletes a whole object (its folder in the shot); exported files stay.
    deleteObject: name => request('DELETE', '/api/object/' + enc(name), undefined, waitMs).then(json),
    // Deletes a key; a user's key needs confirm=true (MatteDesk keeps an undo history of keys).
    deleteKey: (name, frame) =>
      request('DELETE', '/api/object/' + enc(name) + '/keys/' + enc(frame) + '?confirm=true', undefined, waitMs).then(json),
    saveKey: (name, frame, body) =>
      request('POST', '/api/object/' + enc(name) + '/keys/' + enc(frame), body, waitMs).then(json),
    // Long jobs, no timeout, like computeAll.
    finalize: (name, body) => request('POST', '/api/object/' + enc(name) + '/finalize', body || {}).then(json),
    exportMattes: body => request('POST', '/api/export', body || {}).then(json),
    // Plate still (proxy JPEG) and an object's contour over it, as data URIs for the panel.
    frameImage: frame => request('GET', '/api/frame/' + enc(frame), undefined, waitMs).then(dataUri),
    objectKeyMask: (name, frame) =>
      request('GET', '/api/object/' + enc(name) + '/frame/' + enc(frame) + '?view=key', undefined, waitMs).then(dataUri),
    objectOverlay: (name, frame) =>
      request('GET', '/api/object/' + enc(name) + '/frame/' + enc(frame) + '?view=overlay', undefined, waitMs).then(dataUri),
    // JPEG of the running job's last finished frame as a data URI, or null (204 = nothing yet).
    thumb: jobId => request('GET', '/api/jobs/thumb' + (jobId != null ? '?job=' + enc(jobId) : ''), undefined, 10000).then(dataUri)
  };
}

// Python of a MatteDesk folder: the installer's own python\python.exe, else a source checkout's .venv.
function findPython(mdDir) {
  const c = [path.join(mdDir, 'python', 'python.exe'), path.join(mdDir, '.venv', 'Scripts', 'python.exe')];
  for (const p of c) { if (fs.existsSync(p)) return p; }
  return null;
}

// Start the server the way MatteDesk's own launcher does (tools/launch_app.py): python -m uvicorn app:app,
// no console window, output appended to logs/server.log. Detached, so it outlives the panel and AE.
function startServer(mdDir, opts) {
  const port = (opts && opts.port) || 8765;
  const py = findPython(mdDir);
  if (!py) throw new Error('No MatteDesk Python found in ' + mdDir + ' (expected python\\python.exe or .venv).');
  if (!fs.existsSync(path.join(mdDir, 'app.py'))) throw new Error('No app.py in ' + mdDir + ': is this the MatteDesk folder?');
  const logDir = path.join(mdDir, 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const fd = fs.openSync(path.join(logDir, 'server.log'), 'a');
  const child = spawn(py, ['-m', 'uvicorn', 'app:app', '--host', '127.0.0.1', '--port', String(port)],
    { cwd: mdDir, detached: true, windowsHide: true, stdio: ['ignore', fd, fd] });
  child.unref();
  fs.closeSync(fd);
  return child.pid;
}

// Poll /api/version until the server answers or the time runs out.
function waitUntilUp(client, timeoutMs, everyMs) {
  const until = Date.now() + (timeoutMs || 120000);
  return new Promise((resolve, reject) => {
    const tick = () => {
      client.version().then(resolve, () => {
        if (Date.now() > until) reject(new Error('MatteDesk did not start in ' + Math.round((timeoutMs || 120000) / 1000) + ' s. See logs\\server.log in the MatteDesk folder.'));
        else setTimeout(tick, everyMs || 1000);
      });
    };
    tick();
  });
}

module.exports = { createClient, findPython, startServer, waitUntilUp, detailOf };

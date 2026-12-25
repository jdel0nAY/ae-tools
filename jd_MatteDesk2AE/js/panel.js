// jd_MatteDesk2AE panel: wires the DOM to the host script (ExtendScript) and to MatteDesk (Node).
// MIT, see ../../LICENSE.
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var logEl = $('log');
  function log(msg) {
    var t = new Date().toTimeString().slice(0, 8);
    logEl.textContent = (t + '  ' + msg + '\n' + logEl.textContent).slice(0, 20000);
  }

  var req = window.require || (window.cep_node && window.cep_node.require);
  if (!req) {
    $('srv').textContent = 'Node.js is off in this panel; check the manifest (--enable-nodejs).';
    return;
  }
  // Folder of this panel, from the page address (file:///C:/.../index.html).
  var extDir = decodeURIComponent(location.pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/[^\/]*$/, '');
  var pathMod = req('path'), fs = req('fs');
  var md = req(pathMod.join(extDir, 'js', 'mdclient.js'));
  var flow = req(pathMod.join(extDir, 'js', 'flow.js'));
  var crypto = req(pathMod.join(extDir, 'js', 'crypto.js'));
  var client = md.createClient();

  // Settings, kept per machine.
  var LS = 'jd.mattedesk2ae.settings';
  var settings = { mdDir: '', commercialSafe: true, crypto: false, exrc: '', scenePrompts: '' };
  try { Object.assign(settings, JSON.parse(localStorage.getItem(LS) || '{}')); } catch (e) {}
  function saveSettings() { try { localStorage.setItem(LS, JSON.stringify(settings)); } catch (e) {} }
  if (!settings.mdDir) {   // first run: look in the usual install places
    var guesses = ['C:\\MatteDesk', 'D:\\MatteDesk', pathMod.join(process.env.LOCALAPPDATA || '', 'Programs', 'MatteDesk')];
    settings.mdDir = guesses.filter(function (d) { return fs.existsSync(pathMod.join(d, 'app.py')); })[0] || '';
  }
  $('mdDir').value = settings.mdDir;
  $('mdDir').addEventListener('change', function () { settings.mdDir = $('mdDir').value.trim(); saveSettings(); });
  $('exrc').value = settings.exrc;
  $('exrc').addEventListener('change', function () { settings.exrc = $('exrc').value.trim(); saveSettings(); });
  $('scenePrompts').value = settings.scenePrompts || flow.SCENE_PROMPTS.join(', ');
  $('scenePrompts').addEventListener('change', function () { settings.scenePrompts = $('scenePrompts').value; saveSettings(); });
  $('crypto').checked = !!settings.crypto;
  $('crypto').addEventListener('change', function () { settings.crypto = $('crypto').checked; saveSettings(); });

  // jd_exrc (jd_EXRCompiler's CLI): Settings path, else next to this panel in the ae-tools checkout (the panel folder
  // may be a junction to it), else AE's ScriptUI Panels. Nothing is installed for it.
  function exrcPath() {
    var real = extDir;
    try { real = fs.realpathSync(extDir); } catch (e) {}
    return crypto.findExrc(crypto.exrcCandidates(settings.exrc, real, crypto.aeInstallDirs()));
  }

  function host(call) {
    return new Promise(function (resolve, reject) {
      if (!window.__adobe_cep__) { reject(new Error('Not running inside After Effects.')); return; }
      window.__adobe_cep__.evalScript(call, function (r) {
        if (r === 'EvalScript error.') reject(new Error('The host script failed: ' + call.slice(0, 80))); else resolve(r);
      });
    });
  }

  // ---------------------------------------------------------------- server status
  var serverUp = false, busy = false, starting = false, layerInfo = null, shot = null, mdVersion = '';
  function setServer(state, text) {
    $('dot').className = 'dot ' + state;
    $('srv').textContent = text;
    $('startBtn').hidden = state !== 'off' || starting;
    refreshButtons();
  }
  function refreshButtons() {
    $('computeBtn').disabled = !(serverUp && layerInfo && !busy && objects.length);
    $('updateBtn').disabled = $('computeBtn').disabled;
    $('openBtn').disabled = !(serverUp && shot && !busy);
    $('maskBtn').disabled = !(serverUp && shot && !busy && objects[active]);
    $('cancelBtn').disabled = !busy;
    $('loadBtn').disabled = busy;
    $('addObj').disabled = busy;
    var checks = document.querySelectorAll('.obj .chk');
    for (var i = 0; i < checks.length; i++) checks[i].disabled = busy || !serverUp || !shot;
  }
  function checkServer() {
    if (busy || starting) return;
    client.version().then(function (v) {
      var was = serverUp;
      serverUp = true; mdVersion = v.version;
      setServer('on', 'MatteDesk ' + v.version + (v.stale ? ' (restart pending)' : '') + ' · connected');
      if (!was && layerInfo && !shot) openShot();
    }, function (e) {
      // no answer in time = running but busy (e.g. preparing a new shot); not running = connection refused
      if (e.code === 'ETIMEDOUT' && serverUp) { setServer('wait', 'MatteDesk is busy…'); return; }
      serverUp = false;
      setServer('off', 'MatteDesk is not running.');
    });
  }

  $('startBtn').addEventListener('click', function () {
    if (!settings.mdDir) { log('Set the MatteDesk folder under Settings first.'); return; }
    starting = true;
    setServer('wait', 'Starting MatteDesk…');
    try {
      var pid = md.startServer(settings.mdDir);
      log('Started MatteDesk (process ' + pid + ') from ' + settings.mdDir + '.');
    } catch (e) {
      starting = false; setServer('off', 'MatteDesk is not running.'); log('Could not start MatteDesk: ' + e.message); return;
    }
    md.waitUntilUp(client, 180000).then(function (v) {
      starting = false; serverUp = true; mdVersion = v.version;
      setServer('on', 'MatteDesk ' + v.version + ' · connected');
      log('MatteDesk ' + v.version + ' is up.');
      if (layerInfo && !shot) openShot();
    }, function (e) {
      starting = false; serverUp = false; setServer('off', 'MatteDesk is not running.'); log(e.message);
    });
  });

  // ---------------------------------------------------------------- objects (kept per plate file)
  var objects = [], active = 0;
  function objKey() { return 'jd.mattedesk2ae.objects:' + (layerInfo ? layerInfo.path : ''); }
  function saveObjects() { if (layerInfo) try { localStorage.setItem(objKey(), JSON.stringify(objects)); } catch (e) {} }
  function loadObjects() {
    objects = [];
    try { objects = JSON.parse(localStorage.getItem(objKey()) || '[]'); } catch (e) {}
    if (!objects.length) objects = [{ name: 'object1', prompt: '', positive: [], negative: [] }];
    active = 0;
  }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }

  // Subtract masks cut out of the first frame's key; kept with the object, so a new key gets them again
  function hasCuts(o) { return !!(o.cuts && o.cuts.polygons.length); }

  function renderObjects() {
    var box = $('objs');
    box.innerHTML = '';
    objects.forEach(function (o, i) {
      var row = el('div', 'obj' + (i === active ? ' on' : ''));
      row.addEventListener('click', function () { if (active !== i) { active = i; renderObjects(); drawDots(); } });
      var name = el('input'); name.type = 'text'; name.value = o.name; name.placeholder = 'name'; name.spellcheck = false;
      name.setAttribute('aria-label', 'Object name');
      name.addEventListener('input', function () { o.name = name.value; o.keyed = false; saveObjects(); });
      var prompt = el('input'); prompt.type = 'text'; prompt.value = o.prompt; prompt.placeholder = 'prompt, e.g. person';
      prompt.spellcheck = false; prompt.setAttribute('aria-label', 'Prompt for ' + (o.name || 'object'));
      prompt.addEventListener('input', function () { o.prompt = prompt.value; saveObjects(); });
      var pts = el('span', 'pts mono', (o.positive.length ? o.positive.length + '+' : '') + (o.negative.length ? ' ' + o.negative.length + '−' : '') +
        (o.keyed ? ' mask' : '') + (hasCuts(o) ? ' cut' : ''));
      var chk = el('button', 'small chk', 'Check'); chk.type = 'button';
      chk.title = 'Ask MatteDesk for this object on the first frame and show its outline';
      chk.addEventListener('click', function (ev) { ev.stopPropagation(); checkObject(o); });
      var del = el('button', 'small', '×'); del.type = 'button'; del.title = 'Remove from the list (MatteDesk keeps it)';
      del.setAttribute('aria-label', 'Remove ' + (o.name || 'object'));
      del.addEventListener('click', function (ev) {
        ev.stopPropagation();
        objects.splice(i, 1);
        active = Math.max(0, Math.min(active, objects.length - 1));
        saveObjects(); renderObjects(); drawDots(); refreshButtons();
      });
      row.appendChild(name); row.appendChild(prompt); row.appendChild(pts); row.appendChild(chk); row.appendChild(del);
      box.appendChild(row);
    });
    refreshButtons();
  }

  $('addObj').addEventListener('click', function () {
    var n = 1;
    while (objects.some(function (o) { return o.name === 'object' + n; })) n++;
    objects.push({ name: 'object' + n, prompt: '', positive: [], negative: [] });
    active = objects.length - 1;
    saveObjects(); renderObjects(); drawDots();
  });

  // Whole scene: one ordinary row per prompt (marked scene, so a prompt SAM finds nothing for is left out, not fatal).
  $('sceneBtn').addEventListener('click', function () {
    if (busy) return;
    settings.scenePrompts = $('scenePrompts').value; saveSettings();
    // the untouched default row "object1" (no prompt, no clicks) gives way to the scene rows
    objects = objects.filter(function (o) { return o.prompt || o.positive.length || o.keyed || !/^object\d+$/.test(o.name); });
    var rows = flow.sceneRows($('scenePrompts').value, objects);
    if (!rows.length) { log('Whole scene: every prompt is already in the list.'); renderObjects(); return; }
    objects = objects.concat(rows);
    active = objects.length - rows.length;
    saveObjects(); renderObjects(); drawDots(); refreshButtons();
    var secs = layerInfo ? Math.round((layerInfo.frames || 0) * 2.3) : 0;   // measured: about 2.3 s per frame per object on a 2K plate
    log('Whole scene: added ' + rows.map(function (r) { return r.name; }).join(', ') + '. ' + rows.length + ' objects to compute' +
      (secs ? ', roughly ' + Math.round(rows.length * secs / 60) + ' min on this layer (about ' + Math.round(secs / 60) + ' min each).' : '.'));
  });

  // ---------------------------------------------------------------- plate still and clicks
  var plateUri = null;
  function showPlate(uri) {
    $('plate').src = uri;
    $('plateBox').hidden = false;
  }
  function drawDots() {
    var svg = $('dots');
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    var o = objects[active];
    if (!o || !layerInfo) return;
    svg.setAttribute('viewBox', '0 0 ' + layerInfo.width + ' ' + layerInfo.height);
    var r = Math.max(6, layerInfo.width / 120);
    [['positive', 'inc'], ['negative', 'exc']].forEach(function (kind) {
      o[kind[0]].forEach(function (p, j) {
        var c = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
        c.setAttribute('cx', p[0]); c.setAttribute('cy', p[1]); c.setAttribute('r', r);
        c.setAttribute('class', kind[1]);
        c.addEventListener('click', function (ev) {
          ev.stopPropagation();
          o[kind[0]].splice(j, 1);
          if (!o.positive.length && !o.negative.length) o.cuts = null;   // all clicks removed = start over
          saveObjects(); renderObjects(); drawDots();
        });
        svg.appendChild(c);
      });
    });
  }
  $('dots').addEventListener('click', function (ev) {
    var o = objects[active];
    if (!o || !layerInfo || busy) return;
    var box = $('dots').getBoundingClientRect();
    var x = (ev.clientX - box.left) / box.width * layerInfo.width;
    var y = (ev.clientY - box.top) / box.height * layerInfo.height;
    (ev.altKey ? o.negative : o.positive).push([Math.round(x), Math.round(y)]);
    if (plateUri && $('plate').src !== plateUri) showPlate(plateUri);   // leave the outline view on a new click
    saveObjects(); renderObjects(); drawDots();
  });

  // Open the shot in MatteDesk (proxies are made the first time, which can take a while) and show the key frame.
  function openShot() {
    if (!layerInfo || !serverUp || busy) return;
    busy = true; refreshButtons();
    $('step').textContent = 'Opening the shot in MatteDesk…';
    flow.prepareShot(client, layerInfo, { log: log, status: function (s) { $('step').textContent = s; } }).then(function (s) {
      shot = s;
      return client.frameImage(s.range.first).then(function (uri) {
        plateUri = uri;
        if (uri) showPlate(uri);
        $('step').textContent = 'Frame ' + s.range.first + ' of ' + s.range.first + '-' + s.range.last + '. Add objects, then Compute.';
        drawDots();
      });
    }).catch(function (e) {
      $('step').textContent = 'Could not open the shot: ' + flow.explain(e.message);
      log(flow.explain(e.message));
    }).then(function () { busy = false; refreshButtons(); });
  }

  // The plate still with the key mask (grey PNG from MatteDesk) laid over it in green, as a data URI.
  function loadImg(src) {
    return new Promise(function (resolve, reject) {
      var im = new Image();
      im.onload = function () { resolve(im); };
      im.onerror = function () { reject(new Error('Could not read the picture MatteDesk sent.')); };
      im.src = src;
    });
  }
  function tintPlate(plate, mask) {
    if (!plate || !mask) return Promise.resolve(null);
    return Promise.all([loadImg(plate), loadImg(mask)]).then(function (ims) {
      var w = ims[0].naturalWidth, h = ims[0].naturalHeight;
      var c = document.createElement('canvas'); c.width = w; c.height = h;
      var g = c.getContext('2d');
      var mc = document.createElement('canvas'); mc.width = w; mc.height = h;
      var mg = mc.getContext('2d');
      mg.drawImage(ims[1], 0, 0, w, h);
      var md = mg.getImageData(0, 0, w, h), px = md.data;
      for (var i = 0; i < px.length; i += 4) { var a = px[i]; px[i] = 80; px[i + 1] = 255; px[i + 2] = 60; px[i + 3] = a * 0.55; }
      mg.putImageData(md, 0, 0);
      g.drawImage(ims[0], 0, 0, w, h);
      g.drawImage(mc, 0, 0);
      return c.toDataURL('image/jpeg', 0.9);
    });
  }

  // Key one object on the first frame (clicks or prompt) and show MatteDesk's outline of it.
  function checkObject(o) {
    if (!shot || busy) return;
    busy = true; refreshButtons();
    var h = { log: log, status: function (s) { $('step').textContent = s; } };
    flow.keyObject(client, o, shot.range.first, { width: layerInfo.width, height: layerInfo.height }, h).then(function (name) {
      saveObjects();
      return client.objectKeyMask(name, shot.range.first).then(function (mask) {
        return tintPlate(plateUri, mask);
      }).then(function (uri) {
        if (uri) showPlate(uri);
        $('step').textContent = 'Outline of "' + name + '" on frame ' + shot.range.first + '. Click the plate to change the points.';
      });
    }).catch(function (e) {
      $('step').textContent = flow.explain(e.message);
      log(flow.explain(e.message));
    }).then(function () { busy = false; refreshButtons(); });
  }

  // ---------------------------------------------------------------- layer
  $('loadBtn').addEventListener('click', function () {
    host('md2ae_layerInfo()').then(function (r) {
      var info = JSON.parse(r);
      var iss = $('issues');
      iss.innerHTML = '';
      shot = null; plateUri = null; $('plateBox').hidden = true;
      if (!info.ok) {
        layerInfo = null;
        $('layer').textContent = info.error;
        iss.hidden = true;
        refreshButtons();
        return;
      }
      layerInfo = info;
      var a = Math.round((info.inPoint - info.layerStart) * info.fps), b = Math.round((info.outPoint - info.layerStart) * info.fps);
      $('layer').textContent = info.layerName + ' · ' + info.width + '×' + info.height + ' · ' +
        (Math.round(info.fps * 1000) / 1000) + ' fps · ' + info.frames + ' frames' +
        (a > 0 || b < info.frames ? ' (uses ' + Math.max(0, Math.min(b, info.frames) - Math.max(0, a)) + ', from the in and out points)' : '') + '\n' + info.path;
      (info.issues || []).forEach(function (s) { iss.appendChild(el('li', null, s)); });
      iss.hidden = !(info.issues || []).length;
      if (!iss.hidden) log('Not the original plate? ' + info.issues.length + ' warning(s). Step 4 adds Precompose + prerender.');
      loadObjects(); renderObjects();
      openShot();
    }, function (e) { log(e.message); });
  });

  // ---------------------------------------------------------------- Commercial-safe
  function showSafe() {
    $('safe').checked = settings.commercialSafe;
    $('safeNote').textContent = settings.commercialSafe
      ? 'SAM 3.1 only (hard edges). Fine for paid work; check the licences before a paid job.'
      : 'Adds MatAnyone2 soft edges: non-commercial licence, not for paid work. Falls back to SAM 3.1 if it is not installed.';
  }
  $('safe').addEventListener('change', function () { settings.commercialSafe = $('safe').checked; saveSettings(); showSafe(); });
  showSafe();

  // ---------------------------------------------------------------- Compute
  var cancelled = false;
  function showProgress(job) {
    var pct = job.total ? Math.round(100 * job.done / job.total) : 0;
    $('fill').style.width = pct + '%';
    document.querySelector('.bar').setAttribute('aria-valuenow', String(pct));
    $('step').textContent = flow.english((job.label || '') + (job.step ? ' · ' + job.step : ''));
    $('counts').textContent = (job.total ? job.done + ' / ' + job.total + ' ' + (job.unit || 'frames') + ' · ' : '') +
      Math.round(job.elapsed_s || 0) + ' s' + (job.gpu_wait ? ' · waiting for GPU: ' + job.gpu_wait : '');
  }

  $('cancelBtn').addEventListener('click', function () {
    cancelled = true; $('cancelBtn').disabled = true;
    if (!$('askBox').hidden && $('askNo').onclick) $('askNo').onclick();   // close the memory question; the run then stops
  });

  $('computeBtn').addEventListener('click', function () { run(false); });
  $('updateBtn').addEventListener('click', function () { run(true); });

  // Compute (keys every object, then computes) or Update (keeps MatteDesk's keys and refinements, recomputes what is
  // stale, exports again); both end by building or refreshing <shot>_MATTES.
  function run(update) {
    if (!layerInfo) return;
    busy = true; cancelled = false; refreshButtons();
    $('fill').style.width = '0%'; $('thumb').hidden = true; $('counts').textContent = '';
    var meter = flow.startStallMeter(250);
    var started = new Date();
    var list = objects.map(function (o) { return { name: o.name, prompt: o.prompt, positive: o.positive.slice(), negative: o.negative.slice(), keyed: !!o.keyed, sentKey: o.sentKey || null, cuts: o.cuts || null, scene: !!o.scene }; });
    var hooks = {
      log: log,
      status: function (s) { $('step').textContent = s; },
      progress: showProgress,
      thumb: function (uri) { $('thumb').src = uri; $('thumb').hidden = false; },
      pingHost: function () { return host('md2ae_ping()'); },
      isCancelled: function () { return cancelled; }
    };
    var result = null, built = null;
    memoryGuard().then(function () {
      return flow.runShot(client, layerInfo, list, { commercialSafe: settings.commercialSafe, update: update }, hooks);
    }).then(function (res) {
      result = res;
      (res.sentKeys || []).forEach(function (k, i) { if (k && objects[i]) objects[i].sentKey = k; });
      saveObjects();
      if (!res.ok) throw new Error(res.error || 'stopped');
      $('step').textContent = 'Bringing the mattes into After Effects…';
      return host('md2ae_buildMattes(' + JSON.stringify(flow.mattesArgs(layerInfo, res)) + ')').then(function (r) {
        built = JSON.parse(r);
        if (!built.ok) throw new Error(built.error);
        $('fill').style.width = '100%';
        $('step').textContent = (update ? 'Updated' : 'Done') + ' in ' + res.seconds + ' s: ' + built.comp + ' with ' + built.objects.join(', ') +
          (built.newComp ? ' (layer switched off above the plate).' : ' (sources swapped in place).');
        log('Mattes in ' + built.comp + ' (' + res.label + ').');
        if (settings.crypto && !cancelled) return addCryptomatte(res, built);
      });
    }).catch(function (e) {
      $('step').textContent = 'Stopped: ' + e.message;
      log(e.message);
      result = result || { ok: false, error: e.message, workDir: flow.workDirFor(layerInfo), hostPing: null, steps: [] };
      result.ok = false; result.error = e.message;
    }).then(function () {
      var stall = meter.stop();
      if (result) {
        log('Panel worst delay ' + stall.worstLateMs + ' ms; AE round trip ' +
          (result.hostPing ? 'avg ' + result.hostPing.avgMs + ' ms, worst ' + result.hostPing.worstMs + ' ms' : 'not measured') + '.');
        writeReport(result, built, stall, list, started);
      }
      busy = false; refreshButtons(); checkServer();
    });
  }

  // Open the shot in MatteDesk's own page (its server already has this shot open).
  $('openBtn').addEventListener('click', function () {
    var url = 'http://127.0.0.1:8765/';
    try {
      if (window.cep && window.cep.util && window.cep.util.openURLInDefaultBrowser) window.cep.util.openURLInDefaultBrowser(url);
      else req('child_process').spawn('cmd', ['/c', 'start', '', url], { windowsHide: true, detached: true }).unref();
      log('Opened MatteDesk (' + url + '). Refine there, then press Update mattes.');
    } catch (e) { log('Could not open MatteDesk: ' + e.message); }
  });

  // The plate layer's masks at the current time as the selected object's key.
  $('maskBtn').addEventListener('click', function () {
    var o = objects[active];
    if (!o || !shot || busy) return;
    busy = true; refreshButtons();
    var args = { compId: layerInfo.compId, layerIndex: layerInfo.layerIndex, layerName: layerInfo.layerName, fps: layerInfo.fps };
    var h = { log: log, status: function (s) { $('step').textContent = s; } };
    host('md2ae_maskKeys(' + JSON.stringify(args) + ')').then(function (r) {
      var mk = JSON.parse(r);
      if (!mk.ok) throw new Error(mk.error);
      if (mk.skipped.length) log('Masks left out: ' + mk.skipped.join(', ') + '.');
      var pick = flow.pickMaskTarget(objects, active, mk.masks);
      if (pick.error) throw new Error(pick.error);
      if (pick.index !== active) {
        active = pick.index; renderObjects(); drawDots();
        log('The masks are named "' + objects[active].name + '": keying that object, not the one that was selected.');
      } else if (!pick.byName) {
        log('Masks keyed into the selected object "' + (objects[active].name || 'object') + '". Name a mask after an object to key that one.');
      }
      o = objects[active];
      return flow.keyFromMasks(client, shot, o, mk, h, { width: layerInfo.width, height: layerInfo.height });
    }).then(function (k) {
      o.keyed = true;
      if (k.frame === shot.range.first) { o.positive = k.positive; o.negative = k.negative; o.sentKey = k.sentKey; o.cuts = k.cuts; drawDots(); }
      saveObjects(); renderObjects();
      return client.frameImage(k.frame).then(function (still) {
        return client.objectKeyMask(k.name, k.frame).then(function (mask) { return tintPlate(still, mask); });
      }).then(function (uri) {
        if (uri) showPlate(uri);
        $('step').textContent = '"' + k.name + '" keyed from the AE masks on frame ' + k.frame + '. Compute to track it.';
      });
    }).catch(function (e) {
      $('step').textContent = flow.explain(e.message);
      log(flow.explain(e.message));
    }).then(function () { busy = false; refreshButtons(); });
  });

  // Windows' free commit (RAM + page file). MatteDesk died with a MemoryError at 2.7 GB free while
  // AE held 62 GB of RAM cache. Below 16 GB free, offer to purge AE's image caches (undo history is kept).
  function freeCommitGB() {
    return new Promise(function (resolve) {
      try {
        req('child_process').execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command',
          '(Get-CimInstance Win32_OperatingSystem).FreeVirtualMemory'], { windowsHide: true, timeout: 15000 }, function (err, out) {
          var kb = parseFloat(String(out || '').trim());
          resolve(err || !(kb > 0) ? null : kb / 1048576);
        });
      } catch (e) { resolve(null); }
    });
  }
  function memoryGuard() {
    return freeCommitGB().then(function (gb) {
      if (gb == null || gb >= 16) return;
      var msg = 'Windows has only ' + gb.toFixed(1) + ' GB of memory left (RAM + page file). MatteDesk can run out and stop. ' +
        'Purge the After Effects image caches first? (Undo history is kept.)';
      log(msg);
      // in the panel, not window.confirm: CEP shows confirm() as a tiny strip off the panel, so the run looked hung
      return askInPanel(msg).then(function (yes) {
        if (!yes) { log('Computing without purging.'); return; }
        return host('md2ae_purgeImageCaches()').then(function () {
        return freeCommitGB().then(function (after) { log('AE image caches purged' + (after != null ? '; ' + after.toFixed(1) + ' GB free now.' : '.')); });
        });
      });
    });
  }
  function askInPanel(msg) {
    return new Promise(function (resolve) {
      $('askText').textContent = msg;
      $('askBox').hidden = false;
      $('step').textContent = 'Waiting for your answer below the buttons.';
      function done(v) {
        $('askBox').hidden = true;
        $('askYes').onclick = $('askNo').onclick = null;
        resolve(v);
      }
      $('askYes').onclick = function () { done(true); };
      $('askNo').onclick = function () { done(false); };
    });
  }

  // Step 3: one Cryptomatte EXR from the mattes just brought in, into <shot>_MATTES. A failure here keeps the mattes.
  function addCryptomatte(res, built) {
    var exe = exrcPath();
    if (!exe) {
      var msg = 'Cryptomatte skipped: jd_exrc.exe (jd_EXRCompiler) not found. Set its path under Settings.';
      log(msg); built.crypto = { ok: false, error: msg }; $('step').textContent += ' ' + msg;
      return null;
    }
    var doneText = $('step').textContent;
    var hooks = {
      log: log,
      status: function (s) { $('step').textContent = s; },
      progress: function (n, total) { showProgress({ done: n, total: total, label: 'Cryptomatte', unit: 'frames', elapsed_s: 0 }); },
      isCancelled: function () { return cancelled; }
    };
    log('Cryptomatte with ' + exe + '.');
    var order = res.mattes.slice().sort(function (x, y) { return (x.depth == null ? 1e9 : x.depth) - (y.depth == null ? 1e9 : y.depth); })
      .map(function (m) { return m.name; });
    if (order.join() !== res.mattes.map(function (m) { return m.name; }).join()) {
      log('Front to back in MatteDesk: ' + order.join(', ') + ' (not the list order; MatteDesk keeps the order objects were made in).');
    }
    return crypto.makeCryptomatte({ exe: exe, workDir: res.workDir, shot: res.shot, range: res.range, mattes: res.mattes }, hooks).then(function (c) {
      built.crypto = { ok: c.ok, error: c.error, code: c.code, seconds: c.seconds, frames: c.frames, total: c.total,
        firstFile: c.firstFile, objects: c.objects, background: c.background, exe: exe };
      if (!c.ok) {
        log('Cryptomatte: ' + c.error + ' Log: ' + c.logFile);
        $('step').textContent = doneText + ' Cryptomatte not made: ' + c.error;
        return null;
      }
      var args = { shot: res.shot, name: crypto.CRYPTO_NAME, firstFile: c.firstFile, fps: layerInfo.fps,
        startFrame: res.range.first, firstFrame: res.firstFrame, label: flow.mattesArgs(layerInfo, res).label };
      return host('md2ae_addCrypto(' + JSON.stringify(args) + ')').then(function (r) {
        var a = JSON.parse(r);
        built.crypto.ae = a;
        if (!a.ok) throw new Error(a.error);
        log('Cryptomatte in ' + a.comp + ' (' + c.frames + ' frames, ' + c.seconds + ' s; objects ' + c.objects.join(', ') +
          ', "' + c.background + '" = rest of frame)' + (a.effect === 'missing' ? '; add the Cryptomatte effect by hand.' : '.'));
        $('step').textContent = doneText + ' Cryptomatte added (layer ' + a.layer + ', switched off).';
      }).catch(function (e) {
        // the mattes are in: a Cryptomatte that did not reach AE is not a failed run
        built.crypto.ok = false; built.crypto.error = e.message;
        log('Cryptomatte made (' + c.firstFile + ') but not added in After Effects: ' + e.message);
        $('step').textContent = doneText + ' Cryptomatte not added in After Effects: ' + e.message;
      });
    });
  }

  // Run report: what ran, which models, how responsive AE stayed.
  function writeReport(res, built, stall, list, started) {
    var report = {
      tool: 'jd_MatteDesk2AE', step: 3, update: !!res.update, started: started.toISOString(), finished: new Date().toISOString(),
      mattedesk: mdVersion, ok: res.ok, error: res.error, seconds: res.seconds,
      commercialSafe: res.commercialSafe, source: res.source, models: res.models, label: res.label,
      range: res.range, objects: list, steps: res.steps, mattes: res.mattes, ae: built,
      layer: { name: layerInfo.layerName, path: layerInfo.path, fps: layerInfo.fps, frames: layerInfo.frames,
        inPoint: layerInfo.inPoint, outPoint: layerInfo.outPoint, issues: layerInfo.issues },
      panelWorstDelayMs: stall.worstLateMs, aeRoundTrip: res.hostPing
    };
    try {
      var p = pathMod.join(res.workDir, 'md2ae_report.json');
      fs.mkdirSync(res.workDir, { recursive: true });
      fs.writeFileSync(p, JSON.stringify(report, null, 2));
      log('Report saved: ' + p);
    } catch (e) { log('Could not save the report: ' + e.message); }
  }

  checkServer();
  setInterval(checkServer, 3000);
})();

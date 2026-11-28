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
  var client = md.createClient();

  // Settings, kept per machine.
  var LS = 'jd.mattedesk2ae.settings';
  var settings = { mdDir: '' };
  try { Object.assign(settings, JSON.parse(localStorage.getItem(LS) || '{}')); } catch (e) {}
  if (!settings.mdDir) {   // first run: look in the usual install places
    var guesses = ['C:\\MatteDesk', 'D:\\MatteDesk', pathMod.join(process.env.LOCALAPPDATA || '', 'Programs', 'MatteDesk')];
    settings.mdDir = guesses.filter(function (d) { return fs.existsSync(pathMod.join(d, 'app.py')); })[0] || '';
  }
  $('mdDir').value = settings.mdDir;
  $('mdDir').addEventListener('change', function () {
    settings.mdDir = $('mdDir').value.trim();
    try { localStorage.setItem(LS, JSON.stringify(settings)); } catch (e) {}
  });

  function host(call) {
    return new Promise(function (resolve, reject) {
      if (!window.__adobe_cep__) { reject(new Error('Not running inside After Effects.')); return; }
      window.__adobe_cep__.evalScript(call, function (r) {
        if (r === 'EvalScript error.') reject(new Error('The host script failed: ' + call)); else resolve(r);
      });
    });
  }

  // Server status
  var serverUp = false, computing = false, starting = false, layerInfo = null, mdVersion = '';
  function setServer(state, text) {
    $('dot').className = 'dot ' + state;
    $('srv').textContent = text;
    $('startBtn').hidden = state !== 'off' || starting;
    refreshButtons();
  }
  function refreshButtons() {
    $('computeBtn').disabled = !(serverUp && layerInfo && !computing);
    $('cancelBtn').disabled = !computing;
    $('loadBtn').disabled = computing;
  }
  function checkServer() {
    if (computing || starting) return;
    client.version().then(function (v) {
      serverUp = true; mdVersion = v.version;
      setServer('on', 'MatteDesk ' + v.version + (v.stale ? ' (restart pending)' : '') + ' · connected');
    }, function () {
      serverUp = false;
      setServer('off', 'MatteDesk is not running.');
    });
  }
  checkServer();
  setInterval(checkServer, 3000);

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
    }, function (e) {
      starting = false; serverUp = false; setServer('off', 'MatteDesk is not running.'); log(e.message);
    });
  });

  // Layer
  $('loadBtn').addEventListener('click', function () {
    host('md2ae_layerInfo()').then(function (r) {
      var info = JSON.parse(r);
      var iss = $('issues');
      iss.innerHTML = '';
      if (!info.ok) {
        layerInfo = null;
        $('layer').textContent = info.error;
        iss.hidden = true;
        refreshButtons();
        return;
      }
      layerInfo = info;
      $('layer').textContent = info.layerName + ' · ' + info.width + '×' + info.height + ' · ' +
        (Math.round(info.fps * 1000) / 1000) + ' fps · ' + info.frames + ' frames\n' + info.path;
      (info.issues || []).forEach(function (s) {
        var li = document.createElement('li'); li.textContent = s; iss.appendChild(li);
      });
      iss.hidden = !(info.issues || []).length;
      if (iss.hidden === false) log('Not the original plate? ' + info.issues.length + ' warning(s). Step 4 adds Precompose + prerender.');
      refreshButtons();
    }, function (e) { log(e.message); });
  });

  // Compute
  var cancelled = false;
  function showProgress(job) {
    var pct = job.total ? Math.round(100 * job.done / job.total) : 0;
    $('fill').style.width = pct + '%';
    document.querySelector('.bar').setAttribute('aria-valuenow', String(pct));
    $('step').textContent = (job.label || '') + (job.step ? ' · ' + job.step : '');
    $('counts').textContent = (job.total ? job.done + ' / ' + job.total + ' ' + (job.unit || 'frames') + ' · ' : '') +
      Math.round(job.elapsed_s || 0) + ' s' + (job.gpu_wait ? ' · waiting for GPU: ' + job.gpu_wait : '');
  }

  $('cancelBtn').addEventListener('click', function () { cancelled = true; $('cancelBtn').disabled = true; });

  $('computeBtn').addEventListener('click', function () {
    if (!layerInfo) return;
    computing = true; cancelled = false; refreshButtons();
    $('fill').style.width = '0%'; $('thumb').hidden = true; $('counts').textContent = '';
    var meter = flow.startStallMeter(250);
    var object = { name: $('objName').value, prompt: $('prompt').value };
    var started = new Date();
    flow.runCompute(client, layerInfo, object, {
      log: log,
      status: function (s) { $('step').textContent = s; },
      progress: showProgress,
      thumb: function (uri) { $('thumb').src = uri; $('thumb').hidden = false; },
      pingHost: function () { return host('md2ae_ping()'); },
      isCancelled: function () { return cancelled; }
    }).then(function (res) {
      var stall = meter.stop();
      $('step').textContent = res.ok ? 'Done in ' + res.seconds + ' s.' : 'Stopped: ' + (res.error || (res.job && res.job.state) || 'unknown');
      if (res.ok) $('fill').style.width = '100%';
      log((res.ok ? 'Done' : 'Stopped') + ' after ' + res.seconds + ' s. Panel worst delay ' + stall.worstLateMs +
        ' ms; AE round trip ' + (res.hostPing ? 'avg ' + res.hostPing.avgMs + ' ms, worst ' + res.hostPing.worstMs + ' ms' : 'not measured') + '.');
      writeReport(res, stall, object, started);
    }, function (e) {
      var stall = meter.stop();
      $('step').textContent = 'Stopped: ' + e.message;
      log(e.message);
      // A run that stops before computing still leaves a report, so the tester sees where it stopped.
      writeReport({ ok: false, error: e.message, seconds: Math.round((new Date() - started) / 100) / 10,
        workDir: flow.workDirFor(layerInfo), job: null, hostPing: null }, stall, object, started);
    }).then(function () { computing = false; refreshButtons(); checkServer(); });
  });

  // Step 0 report for MASTER TESTER: what ran and how responsive things stayed.
  function writeReport(res, stall, object, started) {
    var report = {
      tool: 'jd_MatteDesk2AE', step: 0, started: started.toISOString(), finished: new Date().toISOString(),
      mattedesk: mdVersion, ok: res.ok, error: res.error, seconds: res.seconds,
      object: object, layer: { name: layerInfo.layerName, path: layerInfo.path, fps: layerInfo.fps, frames: layerInfo.frames, issues: layerInfo.issues },
      job: res.job ? { id: res.job.id, kind: res.job.kind, label: res.job.label, state: res.job.state, done: res.job.done, total: res.job.total } : null,
      panelWorstDelayMs: stall.worstLateMs, aeRoundTrip: res.hostPing
    };
    try {
      var p = pathMod.join(res.workDir, 'md2ae_step0_report.json');
      fs.writeFileSync(p, JSON.stringify(report, null, 2));
      log('Report saved: ' + p);
    } catch (e) { log('Could not save the report: ' + e.message); }
  }
})();

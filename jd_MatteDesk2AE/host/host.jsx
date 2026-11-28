// jd_MatteDesk2AE host script (ExtendScript, ES3). Loaded by the CEP panel through the manifest's ScriptPath.
// Every function returns a JSON string the panel parses. MIT, see ../../LICENSE.

function md2ae_q(s) {
    s = String(s);
    var out = '"';
    for (var i = 0; i < s.length; i++) {
        var c = s.charAt(i), code = s.charCodeAt(i);
        if (c === '"') out += '\\"';
        else if (c === '\\') out += '\\\\';
        else if (c === '\n') out += '\\n';
        else if (c === '\r') out += '\\r';
        else if (c === '\t') out += '\\t';
        else if (code < 32) out += '\\u' + ('000' + code.toString(16)).slice(-4);
        else out += c;
    }
    return out + '"';
}

function md2ae_json(v) {
    if (v === null || v === undefined) return 'null';
    var t = typeof v;
    if (t === 'number') return isFinite(v) ? String(v) : 'null';
    if (t === 'boolean') return v ? 'true' : 'false';
    if (t === 'string') return md2ae_q(v);
    if (v instanceof Array) {
        var a = [];
        for (var i = 0; i < v.length; i++) a.push(md2ae_json(v[i]));
        return '[' + a.join(',') + ']';
    }
    var parts = [];
    for (var k in v) { if (v.hasOwnProperty(k)) parts.push(md2ae_q(k) + ':' + md2ae_json(v[k])); }
    return '{' + parts.join(',') + '}';
}

function md2ae_err(msg) { return md2ae_json({ ok: false, error: msg }); }

// Tiny round trip the panel times while a job runs: a slow answer means AE's main thread is busy.
function md2ae_ping() { return '1'; }

function md2ae_near(a, b) { return Math.abs(a - b) < 0.01; }

// Info about the one selected layer: what MatteDesk needs (file, fps, size, frames) plus the
// "not the original plate" warnings (step 4 turns them into Precompose + prerender).
function md2ae_layerInfo() {
    try {
        var comp = app.project.activeItem;
        if (!comp || !(comp instanceof CompItem)) return md2ae_err('Open a comp and select the plate layer.');
        var sel = comp.selectedLayers;
        if (sel.length !== 1) return md2ae_err('Select exactly one layer (the plate).');
        var L = sel[0];
        if (!(L instanceof AVLayer)) return md2ae_err('The selected layer is not a footage layer.');
        var src = L.source, issues = [];
        if (!(src instanceof FootageItem) || !(src.mainSource instanceof FileSource) || !src.mainSource.file) {
            return md2ae_json({ ok: false, error: 'The layer\'s source is not a footage file (a comp, solid or text).', notOriginal: true });
        }
        var ms = src.mainSource;
        var fps = src.frameRate || ms.conformFrameRate || ms.nativeFrameRate || comp.frameRate;
        if (ms.isStill) issues.push('The source is a still image, not a sequence or movie.');
        if (L.effect && L.effect.numProperties > 0) issues.push('The layer has effects.');
        if (L.mask && L.mask.numProperties > 0) issues.push('The layer has masks.');
        if (L.timeRemapEnabled) issues.push('Time remap is on.');
        if (!md2ae_near(L.stretch, 100)) issues.push('Time stretch is ' + L.stretch + '%.');
        if (L.frameBlendingType !== FrameBlendingType.NO_FRAME_BLEND) issues.push('Frame blending is on.');
        if (comp.width !== src.width || comp.height !== src.height) issues.push('The comp size differs from the footage size.');
        if (!md2ae_near(comp.pixelAspect, src.pixelAspect)) issues.push('The comp pixel aspect differs from the footage.');
        var tr = L.transform;
        var sc = tr.scale.value, rot = tr.rotation.value, pos = tr.position.value, anc = tr.anchorPoint.value;
        if (!md2ae_near(sc[0], 100) || !md2ae_near(sc[1], 100)) issues.push('The layer is scaled.');
        if (!md2ae_near(rot, 0)) issues.push('The layer is rotated.');
        if (!md2ae_near(pos[0], comp.width / 2) || !md2ae_near(pos[1], comp.height / 2) ||
            !md2ae_near(anc[0], src.width / 2) || !md2ae_near(anc[1], src.height / 2)) issues.push('The layer is moved.');
        return md2ae_json({
            ok: true,
            layerName: L.name,
            sourceName: src.name,
            path: ms.file.fsName,
            isStill: ms.isStill,
            fps: fps,
            width: src.width,
            height: src.height,
            frames: Math.round(src.duration * fps),
            layerStart: L.startTime,
            inPoint: L.inPoint,
            outPoint: L.outPoint,
            compName: comp.name,
            compFps: comp.frameRate,
            issues: issues
        });
    } catch (e) {
        return md2ae_err('Host script error: ' + e.toString() + (e.line ? ' (line ' + e.line + ')' : ''));
    }
}

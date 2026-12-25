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

// Frees AE's RAM cache of rendered frames before a long MatteDesk run (undo history stays).
function md2ae_purgeImageCaches() {
    try { app.purge(PurgeTarget.IMAGE_CACHES); return '1'; } catch (e) { return '0'; }
}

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
            compId: comp.id,
            layerIndex: L.index,
            pixelAspect: src.pixelAspect,
            duration: src.duration,
            compFps: comp.frameRate,
            issues: issues
        });
    } catch (e) {
        return md2ae_err('Host script error: ' + e.toString() + (e.line ? ' (line ' + e.line + ')' : ''));
    }
}

function md2ae_findFolder(name, parent) {
    for (var i = 1; i <= app.project.numItems; i++) {
        var it = app.project.item(i);
        if (it instanceof FolderItem && it.name === name && it.parentFolder === parent) return it;
    }
    var f = app.project.items.addFolder(name);
    f.parentFolder = parent;
    return f;
}

function md2ae_findComp(name, folder) {
    for (var i = 1; i <= folder.numItems; i++) {
        var it = folder.item(i);
        if (it instanceof CompItem && it.name === name) return it;
    }
    return null;
}

// Step 1: the mattes MatteDesk exported, as a <shot>_MATTES precomp just above the plate.
// a = { compId, layerIndex, layerName, shot, fps, width, height, pixelAspect, duration, firstFrame, label,
//       mattes: [{ name, firstFile, startFrame }] }   (startFrame = MatteDesk frame of the first matte file)
// Inside the precomp one layer per object, named after it, timed so precomp time 0 = source frame 0 of the plate.
// The precomp layer in the plate's comp is switched off: the comp looks the same until you use a matte.
// A second run reuses the precomp and swaps the sources, so track mattes set on it keep working.
function md2ae_buildMattes(a) {
    app.beginUndoGroup('jd_MatteDesk2AE: bring back mattes');
    try {
        var comp = app.project.itemByID(a.compId);
        if (!comp || !(comp instanceof CompItem)) return md2ae_err('The comp of the plate is gone (closed or deleted).');
        var plate = (a.layerIndex >= 1 && a.layerIndex <= comp.numLayers) ? comp.layer(a.layerIndex) : null;
        if (!plate || plate.name !== a.layerName) {
            plate = null;
            for (var p = 1; p <= comp.numLayers; p++) { if (comp.layer(p).name === a.layerName) { plate = comp.layer(p); break; } }
        }
        if (!plate) return md2ae_err('The plate layer "' + a.layerName + '" is no longer in "' + comp.name + '".');

        var root = md2ae_findFolder('jd_MatteDesk2AE', app.project.rootFolder);
        var folder = md2ae_findFolder(a.shot, root);
        var mcName = a.shot + '_MATTES';
        var mc = md2ae_findComp(mcName, folder);
        var made = false;
        if (!mc) {
            mc = app.project.items.addComp(mcName, a.width, a.height, a.pixelAspect || 1, a.duration, a.fps);
            mc.parentFolder = folder;
            made = true;
        }
        mc.comment = a.label;
        var done = [];
        for (var i = 0; i < a.mattes.length; i++) {
            var m = a.mattes[i];
            var f = new File(m.firstFile);
            if (!f.exists) return md2ae_err('Matte file not found: ' + f.fsName);
            var io = new ImportOptions(f);
            io.sequence = true;
            var item = app.project.importFile(io);
            item.mainSource.conformFrameRate = a.fps;
            item.name = a.shot + '_' + m.name + '_matte';
            item.parentFolder = folder;
            item.comment = a.label;
            var L = null;
            for (var k = 1; k <= mc.numLayers; k++) { if (mc.layer(k).name === m.name) { L = mc.layer(k); break; } }
            if (L) {
                var old = L.source;
                L.replaceSource(item, false);
                if (old && old !== item && old.usedIn.length === 0) old.remove();
            } else {
                L = mc.layers.add(item);
                L.name = m.name;
            }
            L.startTime = (m.startFrame - a.firstFrame) / a.fps;
            L.comment = a.label;
            done.push(m.name);
        }
        var holder = null;
        for (var q = 1; q <= comp.numLayers; q++) { if (comp.layer(q).source === mc) { holder = comp.layer(q); break; } }
        if (!holder) {
            holder = comp.layers.add(mc);
            holder.moveBefore(plate);
            holder.startTime = plate.startTime;
            holder.enabled = false;
        }
        holder.inPoint = plate.inPoint;     // same frames as the plate (the mattes stop where the plate does)
        holder.outPoint = plate.outPoint;
        holder.comment = a.label;
        return md2ae_json({ ok: true, comp: mcName, newComp: made, objects: done, holderIndex: holder.index });
    } catch (e) {
        return md2ae_err('Host script error: ' + e.toString() + (e.line ? ' (line ' + e.line + ')' : ''));
    } finally {
        app.endUndoGroup();
    }
}

// Step 3: the Cryptomatte EXR sequence into the shot's folder and the <shot>_MATTES comp, as a switched-off layer
// with AE's own Cryptomatte effect (adding the effect is not fatal: the EXR is the result).
function md2ae_addCrypto(a) {
    app.beginUndoGroup('jd_MatteDesk2AE: Cryptomatte');
    try {
        var f = new File(a.firstFile);
        if (!f.exists) return md2ae_err('Cryptomatte file not found: ' + f.fsName);
        var root = md2ae_findFolder('jd_MatteDesk2AE', app.project.rootFolder);
        var folder = md2ae_findFolder(a.shot, root);
        var mc = md2ae_findComp(a.shot + '_MATTES', folder);
        if (!mc) return md2ae_err('The ' + a.shot + '_MATTES comp is gone. Compute the mattes again.');
        var io = new ImportOptions(f);
        io.sequence = true;
        var item = app.project.importFile(io);
        item.mainSource.conformFrameRate = a.fps;
        item.name = a.shot + '_' + a.name;
        item.parentFolder = folder;
        item.comment = a.label;
        var L = null, k;
        for (k = 1; k <= mc.numLayers; k++) { if (mc.layer(k).name === a.name) { L = mc.layer(k); break; } }
        if (L) {
            var old = L.source;
            L.replaceSource(item, false);
            if (old && old !== item && old.usedIn.length === 0) old.remove();
        } else {
            L = mc.layers.add(item);
            L.name = a.name;
            L.moveToBeginning();
            L.enabled = false;
        }
        L.startTime = (a.startFrame - a.firstFrame) / a.fps;
        L.comment = a.label;
        var fx = L.property('ADBE Effect Parade'), names = ['Cryptomatte', 'ADBE Cryptomatte'], found = false, effect = 'present';
        for (k = 1; k <= fx.numProperties; k++) {
            if (fx.property(k).matchName === names[0] || fx.property(k).matchName === names[1]) { found = true; }
        }
        for (k = 0; k < names.length && !found; k++) {
            try { if (fx.canAddProperty(names[k])) { fx.addProperty(names[k]); found = true; effect = 'added'; } } catch (e1) { /* next name */ }
        }
        if (!found) effect = 'missing';
        return md2ae_json({ ok: true, comp: mc.name, layer: L.name, effect: effect });
    } catch (e) {
        return md2ae_err('Host script error: ' + e.toString() + (e.line ? ' (line ' + e.line + ')' : ''));
    } finally {
        app.endUndoGroup();
    }
}

function md2ae_findPlate(a) {
    var comp = app.project.itemByID(a.compId);
    if (!comp || !(comp instanceof CompItem)) return { error: 'The comp of the plate is gone (closed or deleted).' };
    var plate = (a.layerIndex >= 1 && a.layerIndex <= comp.numLayers) ? comp.layer(a.layerIndex) : null;
    if (!plate || plate.name !== a.layerName) {
        plate = null;
        for (var p = 1; p <= comp.numLayers; p++) { if (comp.layer(p).name === a.layerName) { plate = comp.layer(p); break; } }
    }
    if (!plate) return { error: 'The plate layer "' + a.layerName + '" is no longer in "' + comp.name + '".' };
    return { comp: comp, plate: plate };
}

// Step 2: the masks on the plate layer at the comp's current time, as polygons in plate pixels (mask paths are in
// layer space = plate pixels while the layer is not moved, scaled or rotated). Bezier segments are sampled.
// a = { compId, layerIndex, layerName, fps }. Inverted masks are skipped (MatteDesk keys are filled shapes).
function md2ae_maskKeys(a) {
    try {
        var f = md2ae_findPlate(a);
        if (f.error) return md2ae_err(f.error);
        var comp = f.comp, L = f.plate, t = comp.time;
        var masks = [], skipped = [];
        var group = L.property('ADBE Mask Parade');
        var n = group ? group.numProperties : 0;
        if (!n) return md2ae_err('The plate layer has no masks. Draw a closed mask around the object (Mask Mode None keeps the comp unchanged).');
        for (var i = 1; i <= n; i++) {
            var mk = group.property(i);
            if (mk.inverted) { skipped.push(mk.name + ' (inverted)'); continue; }
            var shape = mk.property('ADBE Mask Shape').valueAtTime(t, false);
            if (!shape.closed) { skipped.push(mk.name + ' (open path)'); continue; }
            var v = shape.vertices, ti = shape.inTangents, to = shape.outTangents, pts = [];
            for (var k = 0; k < v.length; k++) {
                var k2 = (k + 1) % v.length;
                var p0 = v[k], p1 = [v[k][0] + to[k][0], v[k][1] + to[k][1]];
                var p2 = [v[k2][0] + ti[k2][0], v[k2][1] + ti[k2][1]], p3 = v[k2];
                var straight = to[k][0] === 0 && to[k][1] === 0 && ti[k2][0] === 0 && ti[k2][1] === 0;
                var steps = straight ? 1 : 12;
                for (var s = 0; s < steps; s++) {
                    var u = s / steps, w = 1 - u;
                    pts.push([Math.round((w * w * w * p0[0] + 3 * w * w * u * p1[0] + 3 * w * u * u * p2[0] + u * u * u * p3[0]) * 10) / 10,
                              Math.round((w * w * w * p0[1] + 3 * w * w * u * p1[1] + 3 * w * u * u * p2[1] + u * u * u * p3[1]) * 10) / 10]);
                }
            }
            masks.push({ name: mk.name, mode: mk.maskMode === MaskMode.SUBTRACT ? 'remove' : 'add', points: pts });
        }
        return md2ae_json({ ok: true, frameIndex: Math.round((t - L.startTime) * a.fps), time: t, masks: masks, skipped: skipped });
    } catch (e) {
        return md2ae_err('Host script error: ' + e.toString() + (e.line ? ' (line ' + e.line + ')' : ''));
    }
}

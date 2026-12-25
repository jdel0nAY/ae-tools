# jd_MatteDesk2AE

A dockable After Effects panel that sends a shot to [MatteDesk](https://github.com/fishfinger44/MatteDesk)
for AI matting and brings the mattes back, while After Effects stays usable.

**Status: in development, not released.** Step 1 (one shot): load the plate layer, list the objects to matte
(a name, a text prompt, include and exclude clicks on the plate's first frame), press **Compute & bring mattes**.
MatteDesk computes each object in the background with progress and a thumbnail, and the mattes come back as a
`<shot>_MATTES` precomp just above the plate: one layer per object, the precomp layer switched off so the comp
looks the same until you use a matte (for example as a track matte). A second run reuses the precomp. Only the
frames between the layer's in and out points are computed. Step 2 (refine loop): **Open in MatteDesk** shows the shot in MatteDesk to fix keys and edges there; **Update
mattes** recomputes only what changed and swaps the new mattes into the same `<shot>_MATTES` precomp, so track
mattes keep working; objects that are already current in MatteDesk are not computed again, and an object whose
clicks and prompt did not change keeps its key. **Key from AE masks** turns the closed masks drawn on the plate layer,
at the current time, into SAM 3.1 clicks for the selected object (include clicks deep inside Add or None masks,
exclude clicks inside Subtract masks and just outside the masks), so SAM draws the real outline; a rough shape
around the object is enough. Subtract masks are also cut out of that frame's key exactly as drawn. MatteDesk tracks
the other frames from it, so if the area comes back later, key from the masks again at that time. On the first frame the clicks show on the plate and can be edited. Before a run the
panel checks Windows' free memory and offers to purge After Effects' image caches when it is low.
Step 3: tick **Also make a Cryptomatte** and the run ends by building one Cryptomatte EXR sequence from the
mattes with [jd_EXRCompiler](../jd_EXRCompiler)'s `jd_exrc` (objects front first in priority mode, plus a `rest`
object for the rest of the frame), checked against the Cryptomatte spec frame by frame. It lands in
`_md2ae/<shot>/cryptomatte/` and in `<shot>_MATTES` as a switched-off `CryptoMatte` layer with After Effects'
own Cryptomatte effect, ready to pick objects. The panel finds `jd_exrc.exe` next to it in an ae-tools checkout or
in After Effects' ScriptUI Panels folder, or you set its path under Settings.
**Whole scene** (under Objects, closed by default) adds one object per prompt from an editable list, front first
(default: hair, person, car, tree, building, road, ground, sky; MatteDesk orders objects in the order they are
made, so hair sits in front of person). A prompt SAM 3.1 finds nothing for is left out of the run instead of
stopping it; your own objects still stop the run. Each prompt gives one object, the first match SAM finds (two
people need two clicked objects). Every object is computed on its own, so a whole scene takes many minutes.
The "not the original plate" prerender comes in a later step.

## How it works

- An HTML (CEP) panel with Node.js enabled. It talks to MatteDesk's local server (`127.0.0.1:8765`) through
  Node's `http` module, asynchronously, so neither the panel nor After Effects waits on a running job.
- `host/host.jsx` (ExtendScript) reads the selected layer: file, fps, size, frame count, and warnings when the
  layer isn't the original plate (effects, masks, time remap, stretch, frame blending, transforms, size mismatch).
- `js/flow.js` is the Compute flow (open or create the shot, set the frame range, key each object from its
  clicks or its prompt, compute them one by one, then one export for all). MatteDesk up to 0.71 cuts front objects
  out of the mattes behind them; from 0.72 every matte is whole, so mattes can overlap. It has no DOM or AE code, so it is tested in plain Node against `tests/mock_mattedesk.js`.
- `js/crypto.js` writes a `jd_exrc` job file and runs it as a child process, reading its JSON progress lines;
  Cancel stops only that process. Tested with a fake CLI (`tests/fake_exrc.js`) and, when a build is present, the real one.
- MatteDesk projects go in a `_md2ae` folder next to the footage.

## Requirements

- After Effects 2024 or newer (CEP 11+), Windows.
- MatteDesk installed (Windows, NVIDIA GPU with 12 GB VRAM or more). The panel finds it in `C:\MatteDesk`,
  `D:\MatteDesk` or `%LOCALAPPDATA%\Programs\MatteDesk`, or you set the folder under Settings.
- Unsigned dev panel: CEP's `PlayerDebugMode` must be on for your CEP version
  (`HKCU\Software\Adobe\CSXS.<n>`, `n` = 12 for After Effects 2025-2026), and this folder linked or copied into
  `%APPDATA%\Adobe\CEP\extensions\`. Then open **Window > Extensions (Legacy) > jd_MatteDesk2AE**.

## Model licences and the Commercial-safe switch

**Commercial-safe** (on by default) keeps the mattes on SAM 3.1's core (hard edges). Off, the panel also runs
MatAnyone2 for soft edges and falls back to the SAM 3.1 core if MatAnyone2 isn't installed in MatteDesk's ComfyUI.
Every precomp, matte layer and footage item gets a comment naming the models used.

MatteDesk's own licence list says several of its edge models are for non-commercial use only (MatAnyone2,
CoTracker3, VideoMaMa, ViTMatte's Adobe-trained weights), while SAM 3.1 allows commercial use. Check
MatteDesk's `THIRD_PARTY_LICENSES.md` before using mattes in paid work.

## Tests

```powershell
cd jd_MatteDesk2AE
node --test
powershell -NoProfile -ExecutionPolicy Bypass -File tools\make_standin.ps1   # neutral test clip, needs ffmpeg
```

## License

MIT, like the rest of this repository. jd_MatteDesk2AE talks to MatteDesk (GPL-3.0) only through its local HTTP
API and contains none of its code.

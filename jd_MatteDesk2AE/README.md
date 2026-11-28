# jd_MatteDesk2AE

A dockable After Effects panel that sends a shot to [MatteDesk](https://github.com/fishfinger44/MatteDesk)
for AI matting and brings the mattes back, while After Effects stays usable.

**Status: in development, not released.** This folder holds the step 0 spike: the panel starts MatteDesk if it
isn't running, opens the selected layer's footage as a MatteDesk shot, finds one object from a text prompt, runs
MatteDesk's core pass and shows its progress with a thumbnail of the last finished frame. Mattes coming back into
the comp, the refine loop, Cryptomatte and the "not the original plate" prerender come in later steps.

## How it works

- An HTML (CEP) panel with Node.js enabled. It talks to MatteDesk's local server (`127.0.0.1:8765`) through
  Node's `http` module, asynchronously, so neither the panel nor After Effects waits on a running job.
- `host/host.jsx` (ExtendScript) reads the selected layer: file, fps, size, frame count, and warnings when the
  layer isn't the original plate (effects, masks, time remap, stretch, frame blending, transforms, size mismatch).
- `js/flow.js` is the Compute flow (open or create the shot, create the object, detect, key, compute, follow
  progress). It has no DOM or AE code, so it is tested in plain Node against `tests/mock_mattedesk.js`.
- MatteDesk projects go in a `_md2ae` folder next to the footage.

## Requirements

- After Effects 2024 or newer (CEP 11+), Windows.
- MatteDesk installed (Windows, NVIDIA GPU with 12 GB VRAM or more). The panel finds it in `C:\MatteDesk`,
  `D:\MatteDesk` or `%LOCALAPPDATA%\Programs\MatteDesk`, or you set the folder under Settings.
- Unsigned dev panel: CEP's `PlayerDebugMode` must be on for your CEP version
  (`HKCU\Software\Adobe\CSXS.<n>`, `n` = 12 for After Effects 2025-2026), and this folder linked or copied into
  `%APPDATA%\Adobe\CEP\extensions\`. Then open **Window > Extensions (Legacy) > jd_MatteDesk2AE**.

## Model licences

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

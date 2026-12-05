# UXP port (Premiere Pro 25.2+)

This folder is the **forward-looking** half of the project. The shipping target is
Premiere Pro 2024 (24.x), which has **no UXP panel runtime**, so the working panel
is CEP + ExtendScript in `extension/`. UXP panels appear in the 25.2 public beta
and 25.6 GA.

## What is here

| File | Status |
|---|---|
| `manifest.json` | UXP manifest v5, `premierepro` host, `minVersion: 25.2.0`, one panel entrypoint. |
| `host-uxp.js` | Adapter **skeleton**: same `invoke()` surface as `jsx/hostscript.jsx`, implemented with `require('premierepro')`. Read commands are sketched from the documented API; mutation commands are marked `TODO` because they must be written against the exact API of the build you ship. |
| `index.html` | Copy of the CEP panel's markup with the four `<script>` tags replaced by the UXP adapter. |

Nothing in this folder has been executed against a real UXP host. Treat it as a
migration scaffold, not a verified plugin.

## Why there is no ExtendScript bridge

UXP plugins run in a separate, sandboxed process with no ExtendScript engine.
`app.project`, `TrackItem`, `QA`/`qe` and every other ExtendScript global are
unavailable. A UXP version is a rewrite of the host layer, not a wrapper:

| This panel (CEP + ExtendScript) | UXP equivalent |
|---|---|
| `app.project.sequences` | `const project = await app.getActiveProject(); await project.getSequences()` |
| `sequence.getSettings()` | `await sequence.getSettings()` (`SequenceSettings` is a structured object) |
| `sequence.videoTracks[i].clips` | `await track.getTrackItems(Constants.TrackItemType.CLIP, false)` |
| `clip.start` / `clip.end` / `clip.inPoint` | `await item.getStart()` / `getEnd()` / `getInPoint()` → `TickTime` (`.ticks`) |
| `clip.projectItem` | `await item.getProjectItem()` |
| `app.project.rootItem.createBin(name)` | `await project.getRootItem()` → `createBinAction(name)` through `project.executeTransaction` |
| `app.project.createNewSequenceFromClips(...)` | `project.createSequence(name)` + set the sequence settings explicitly (no clip-derived creation) |
| `Sequence.setSettings()` | build a settings object and apply it inside a transaction |
| `track.overwriteClip(item, ticks)` | `track.insertProjectItem(projectItem, time)` inside `project.executeTransaction(...)`, after setting the project item's in/out |
| `item.setInPoint(ticks, 4)` | `projectItem.createSetInOutPointsAction(inPoint, outPoint)` (or the current equivalent) |
| `TrackItem.remove(false,false)` | `track.createRemoveItemsAction(...)` |
| `sequence.markers` | `await sequence.getMarkers()` |
| `Sequence.openSequence` / timeline focus | `await project.openSequence(sequence)` |

Insertion is **transaction based** in UXP: nothing is applied until
`project.executeTransaction(callback)` commits, so a failed insert rolls back
instead of leaving a half-built pack. That is strictly better than the
ExtendScript path — port it, don't emulate it.

## Port checklist

1. Install the UXP Developer Tool 2.2+, enable **Developer Mode** in Premiere,
   then *Add Plugin* → `extension/uxp/manifest.json`.
2. Run `host-uxp.js`'s `ping` and `getSequences` first; confirm the
   `TickTime.ticks` values match what the CEP panel reports for the same sequence
   (they should be identical: 254016000000 ticks/second).
3. Port `scanSequence` next — it is read-only and is the only input to the rest
   of the UI. Keep returning the same cut objects so `js/panel.js` needs no
   changes.
4. Port `buildCharacter` on top of one transaction per character. Keep the same
   result fields (`inserted`, `skipped`, `failures[]`, `settings.mismatches`) so
   the log lines and progress bar keep working.
5. Replace `js/bridge.js` with `host-uxp.js` in `index.html`; the panel
   controller only depends on `host.call(command, args)`.
6. Verify before shipping: settings match on a 4K-media/1080p-sequence project,
   handles clamped at both ends, `timecode` placement, audio-linked mode, a
   second character overwriting an existing sequence, and a foreign-origin /
   non-project state.

## Permissions

The manifest declares no permissions. File import/export moves from
`window.cep.fs` to the UXP `fs` module (`localFileSystem: "request"` if you want
the full filesystem) — the JSON/CSV schemas in
[../docs/ASSIGNMENTS-FORMAT.md](../docs/ASSIGNMENTS-FORMAT.md) stay identical.

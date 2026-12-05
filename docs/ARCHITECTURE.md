# Architecture

## 1. Layering

```
┌──────────────────────────────────────────────────────────────────────┐
│ Panel UI (CEP 11 · Chromium)                                        │
│   index.html · css/panel.css · js/panel.js                          │
│   pure helpers: js/timecode.js · js/state.js                        │
└───────────────▲──────────────────────────────────────────────────────┘
                │ Promise API:  host.call(command, args) -> data
┌───────────────┴──────────────────────────────────────────────────────┐
│ Bridge (js/bridge.js)                                                │
│   $.evalFile(hostscript.jsx) once, then                                 │
│   $._scenepack.invoke("<command>", "<json>")  ->  {"ok":…,"data":…}  │
└───────────────▲──────────────────────────────────────────────────────┘
                │ ExtendScript (ES3, same engine Premiere uses for the DOM)
┌───────────────┴──────────────────────────────────────────────────────┐
│ Host (jsx/hostscript.jsx)                                            │
│   scan  → read clip/scene-marker ranges from the Main (Cut) sequence  │
│   plan  → handles, clamping, insertion positions, duration           │
│   build → bins, sequence (matched settings), overwrite inserts        │
└───────────────▲──────────────────────────────────────────────────────┘
                │ app.project · Sequence · Track · TrackItem · ProjectItem
┌───────────────┴──────────────────────────────────────────────────────┐
│ Premiere Pro 2024                                                    │
└──────────────────────────────────────────────────────────────────────┘
```

Why two files instead of one: ExtendScript has no access to the panel DOM, and
the panel has no access to `app.project`. Everything crossing the boundary is a
single JSON string in each direction, which keeps the protocol debuggable from
the CEP DevTools console (`SPBHost.evalScript('$._scenepack.invoke("ping","{}")')`).

## 2. Commands and data contracts

### `ping`
```json
{"version":"1.0.0","app":"24.6.0","project":"STEPS.prproj","projectOpen":true}
```

### `getSequences`
```json
{
  "sequences":[{"sequenceId":"…","name":"STEPS_SDR","videoTracks":1,"audioTracks":2,
                "durationTicks":37000000000,"isActive":true}],
  "activeSequenceId":"…","projectName":"STEPS.prproj"
}
```

### `scanSequence` → args `{sequenceId, videoTrackIndex, mode:"auto"|"clips"|"markers", prefix}`
```json
{
  "sequence":{"sequenceId":"…","name":"STEPS_SDR","fps":23.976,"width":1920,"height":1080,
              "par":1,"audioChannels":2,"audioSampleRate":48000,"durationTicks":…,
              "videoTracks":1,"audioTracks":2,"fpsSource":"sequence"},
  "mode":"clips",
  "videoTrackIndex":0,
  "cuts":[{"index":1,"start":0,"end":5040000000,"inPoint":0,"outPoint":5040000000,
           "duration":5040000000,"clipName":"STEPS","mediaId":"node-1",
           "mediaName":"STEPS.mov","mediaPath":"/Volumes/X/STEPS.mov",
           "mediaDuration":840000000000,"truncated":false,"hasAudio":true,"track":"V1",
           "markerCharacters":["Lilith","Cinderella"]}],
  "markers":{"prefix":"Char: ","found":2,"applied":1,"orphaned":1},
  "warnings":[]
}
```
All time values are **ticks** (254016000000 per second). `fpsSource` is
`"fallback"` when the frame rate could not be read (25 is assumed for display).

`markerCharacters` (read-back) is present only when the Main (Cut) carries at
least one marker under `prefix`; it lists the characters whose marker starts at
that cut (within half a frame), parsed from `prefix + "A, B"`. The `markers`
block reports how many prefixed markers were `found`, how many cuts got
characters (`applied`), and how many markers matched no cut start (`orphaned` —
normally a sign the sequence was re-cut after the labels were written; those
markers are reported in `warnings` and left untouched).

The panel merges these into its assignments through
`SPBState.restoreFromMarkers`, which only fills cuts that currently have **no**
characters — a re-scan never overwrites in-session edits. That is also why the
`(unassigned)` placeholder parses to an empty list: it means "this cut was
deliberately cleared".

### `validateJob` → args `{sourceSequenceId, characters:[{character, cuts:[…]}], options, videoTrackIndex}`
Per-character dry run: `valid`, `failed`, `failures[]`, `warnings[]`,
`durationTicks`, clamp counters, and the sequence name that would be created.
Also `exists` and `existingClips` — whether a sequence of that name is already in
the target bin and how many clips it holds, which is what the panel's
"this will empty …" confirmation is built from. Nothing in the project is
modified (bin lookup uses `spbFindBin`, never `spbEnsureBin`).

### `buildCharacter` → args `{sourceSequenceId, character, cuts:[…], options, videoTrackIndex}`
```json
{"character":"Lilith","sequenceName":"Lilith","sequenceId":"…",
 "binPath":"Character Scenepacks / Lilith","created":true,"reused":false,
 "settings":{"width":{"want":1920,"got":1920},"fps":{"want":23.976,"got":23.976},
             "mismatches":[]},
 "placement":"contiguous","audioMode":"none","handleFrames":6,
 "requestedCuts":18,"inserted":18,"skipped":0,"failures":[],"warnings":[],
 "headClamps":1,"tailClamps":0,"unknownTail":0,"durationTicks":63000000000}
```

### `writeMarkers` → args `{sequenceId, prefix, mode:"sync"|"add", clearUnassigned, colorIndex, cuts:[{index,start,end,clipName,characters:[…]}]}`
Writes the assignment of every cut as a **sequence marker** on the Main (Cut),
named `prefix + characters.join(', ')` at the cut start, so the labelling lives
in the project and is visible on the timeline.

```json
{"sequenceId":"…","sequenceName":"STEPS_SDR","prefix":"Char: ","mode":"sync",
 "written":12,"updated":2,"unchanged":28,"cleared":1,"requested":43,
 "totalMarkers":15,"failures":[],"warnings":[]}
```

A marker belongs to the panel when its name starts with the prefix. `sync`
renames the marker already at that position (matched within half a frame),
`add` always creates a new one. A cut whose `characters` list is empty clears
the marker it had, so the timeline always reflects the current assignment.
Markers from Scene Edit Detection (`Scene 3`) or the editor are never touched.
Declaration: `Sequence.markers.createMarker(seconds)` — sequence markers take
**seconds**, not ticks. Deletion tries `Marker.remove()` then
`MarkerCollection.deleteMarker()`; if neither exists on the build, the stale
marker is renamed `prefix + "(unassigned)"` and a warning is returned (a later
assignment reuses it, so duplicates still cannot pile up).

### `clearMarkers` → args `{sequenceId, prefix}`
Deletes only the markers whose name starts with the prefix, back to front so the
collection is not renumbered mid-loop. Returns `found`, `removed`, `refused`,
`totalMarkers`. `refused > 0` means the host exposes no marker delete API.

### `selfTest` → args `{sequenceId, videoTrackIndex}`
Creates a throwaway bin and sequence from the first clip of the given (or
active) sequence, then exercises every DOM call this panel depends on:
`createBin`, `createNewSequenceFromClips`, `TrackItem.remove` (via
`spbClearSequence`), `Sequence.setSettings` + verification, `overwriteClip`,
marker create/name/find/delete, and `ProjectItem.delete`. Finally it deletes both
items and re-opens the source sequence.

```json
{"checks":[{"name":"Main (Cut) settings can be applied (Sequence.setSettings)",
             "ok":true,"detail":"resolution, PAR, fps and audio channels match"}],
 "support":{"setSettings":true,"clearSequence":true,"markerDelete":true},
 "passed":10,"failed":0,"allPassed":true,"cleaned":true,"warnings":[]}
```

It never touches existing project items, and it is the only way to find out which
of the unverified calls work on a given Premiere build — see
[SMOKE-TEST.md](SMOKE-TEST.md) for what each failure means.

### `options`
```json
{
  "rootBinName":"Character Scenepacks",
  "perCharBin":true,
  "namePattern":"{character}",
  "existingPolicy":"reuse" | "version",
  "placement":"contiguous" | "timecode",
  "audioMode":"none" | "linked",
  "handles":{"enabled":true,"frames":6,"sceneSafe":true}
}
```
`handles.sceneSafe` (default `true`) stops handles at the neighbouring cut; see
[3.6](#36-scene-safe-handles-spbtrackbounds).

### Errors
Every command returns `{"ok":false,"error":"human readable"}`. The panel surfaces
the message verbatim in the activity log and the status line; nothing throws
past the bridge.

## 3. Algorithms

### 3.1 Cut detection

```
clips = track.clips                          (TrackItemCollection, chronological)
for each clip:
    skip when projectItem is null (gap / adjustment layer)
    start/end   = clip.start / clip.end       (sequence time)
    in/out      = clip.inPoint / clip.outPoint (source media time)
    media       = clip.projectItem            (master clip for re-insertion)
sort by start, renumber index 1..n
```

**Auto mode** runs the clip scan and, when it yields fewer than 2 cuts, also runs
the marker scan and keeps whichever produced more segments (with a warning
explaining the switch).

**Marker mode** unions sequence markers and clip markers of the chosen track.
Clip markers live in *source* time, so each is converted:

```
sequenceTicks = clip.start + (marker.startTicks − clip.inPoint)
```

Consecutive marker starts bound a segment (`lastMarker → sequence.end` for the
final one). Each segment is mapped onto the timeline clip underneath it to
recover `inPoint/outPoint`; if a segment runs past that clip's `outPoint` it is
shortened and flagged `truncated: true` (reported in the panel as a `*` on the
clip name).

### 3.2 Handle planning (`spbPlan`)

```
frame        = round(TICKS_PER_SECOND / fps)
handleTicks  = handles.enabled ? round(handles.frames / fps * TICKS_PER_SECOND) : 0
for each cut:
    in  = inPoint  − handleTicks ; if in < 0 → 0            (head clamp)
    out = outPoint + handleTicks
    mediaEnd = max(readMediaDuration, outPoint)              ← never shorter than the cut
    if out > mediaEnd → out = mediaEnd                       (tail clamp)
    if media length unreadable → tail handles skipped        (unknownTail)
    snap in down / out up to the frame grid, re-clamp, drop the cut if < 1 frame
    insertAt = placement == "contiguous" ? cursor : cut.start
    cursor   = insertAt + (out − in)
```

`insertAt` in contiguous mode **is** the running cursor, so zero gaps and
chronological Main (Cut) order are structural, not a post-pass.

### 3.3 Media length

`spbMediaDuration` tries, in order:

1. XMP `Column.Intrinsic.MediaDuration` (exact when present).
2. `projectItem.getOutPoint()` — equal to the media end for unmarked footage.
3. `0` → "unknown"; tail handles are refused rather than guessed.

Results are cached per `nodeId` for the session.

### 3.4 Sequence creation with matched settings

```
if bin/name already exists:
    policy "reuse"   → clear every track, reuse it (reported as reused:true)
    policy "version" → find the next free "Name (n)"
create:
    createNewSequenceFromClips(name, [firstSourceItem], bin)   ← media-derived settings
        ↳ falls back to createNewSequence(name, guid()) + moveBin(bin)
    clear every track (createNewSequenceFromClips pre-fills V1/A1)
    Sequence.setSettings(mainCut.getSettings())                ← exact match, may be ignored
verify: compareSettings(want, got) → mismatches surfaced as warnings
```

`Sequence.setSettings` is not honoured by every build/media pair, so the result
is always verified and the panel reports e.g.
`width is 3840, Main (Cut) is 1920` instead of silently producing a mismatched pack.

Sequence settings are read through the shapes Premiere actually returns:
`videoFrameRate` and `audioSampleRate` are `Time` objects describing **one
frame / one sample**, so the rate is `TICKS_PER_SECOND / ticks` (their `seconds`
field is the reciprocal), and `videoPixelAspectRatio` is a string such as
`"1:1"`. Reading `.seconds` directly would report 1/fps and the host would
silently fall back to 25 fps.

### 3.5 Insertion

```
for each step:
    back up the master clip's source marks (once per media item)
    item.setInPoint(step.inPoint, 4); item.setOutPoint(step.outPoint, 4)   // 4 = all media
    videoTracks[0].overwriteClip(item, step.insertAt)
    audioTracks[0].overwriteClip(item, step.insertAt)    // only when audioMode == "linked"
restore every backed-up mark (clear when there was none)
```

`overwriteClip` rather than `insertClip`: positions are computed explicitly, so
there is nothing to ripple and re-using a non-empty sequence stays deterministic.

Consequences worth stating in the UI/docs: master-clip source marks are
temporarily changed and restored; a failure mid-character leaves the clips
already inserted (the panel lists it as a failure and the sequence can be
rebuilt with `reuse`).

### 3.6 Scene-safe handles (`spbTrackBounds`)
Handles default to the whole media, so a ±N-frame handle can pull in the
neighbouring shot — the one thing a scenepack must not contain.
`spbTrackBounds()` walks the source track once and records, per clip, the media
`outPoint` of the previous clip (`headLimit`) and the media `inPoint` of the next
clip (`tailLimit`), but only when the two are adjacent on the timeline (≤1 frame
apart) and come from the same media. `spbPlan` then clamps `inPoint - handles`
and `outPoint + handles` to those limits, and reports the count as
`sceneClamps = sceneHead + sceneTail`.

`handles.sceneSafe = false` restores the old media-only clamping. Bounds are
matched to cuts by start time, so marker-detected cuts that do not begin exactly
on a clip start keep the old behaviour.

### 3.7 Session persistence and undo
Settings live in `localStorage` under `scenepack.builder.settings.v1`;
assignments live under `scenepack.builder.session.v1` as
`{version, sessions: {[sequenceId]: {fingerprint, savedAt, assignments}}}`,
capped at six sequences (oldest pruned by `savedAt`).

The fingerprint is frame rate + cut count + a hash of every cut start, so a
re-cut sequence is never restored onto the wrong edit. On scan the merge order
is: the panel's previous in-memory remap (lowest) → markers → saved session
(highest). Undo/redo is a 40-step stack of assignment snapshots held in the
panel; roster edits (`Add`/`remove character`) are not part of it.

## 4. Why one host call per character

ExtendScript evaluation is synchronous and blocks the panel's main thread; the
CEP progress bar would freeze for the whole job. The panel therefore:

1. calls `validateJob` once (cheap, read-only),
2. then calls `buildCharacter` once per character, in order,
3. repaints between calls (`nextFrame()`), and
4. can abort at any character boundary without leaving a half-inserted clip
   inside the *current* step.

Cost: one sequence open per character (Premiere shows the timeline switching,
which is also useful feedback).

## 5. Error model

| Condition | Behaviour |
|---|---|
| No project / no sequence / dead sequence id | `ok:false`, message tells the user to pick and refresh |
| Track index out of range | `ok:false` naming the missing track |
| No cuts found | `ok:false` suggesting Scene Edit Detection or a different mode |
| Source media missing (offline/renamed) | cut skipped, `failures[]` entry, other cuts still built |
| Sequence cannot be emptied | versioned copy + warning |
| `setSettings` refused | settings kept, mismatch reported |
| Handles out of media range | clamped, counters reported (`headClamps`, `tailClamps`) |
| Audio requested but no audio track | video-only insert + warning |
| Locked source track | clips still read; if `overwriteClip` is refused the cut is reported as a failure (Premiere does not expose a reliable track-lock flag through ExtendScript) |
| Unassigned cuts | never inserted; the panel shows `assigned / total` and validates only what is assigned |

## 6. Performance

- Scan is O(clips) plus O(audio clips) per cut for the `hasAudio` badge —
  fine to a few thousand cuts.
- Rendering is capped at 250 rows with "Show more" pages; the model keeps all
  cuts so bulk operations cover the full list.
- Build is O(cuts) host calls inside one `buildCharacter` per character, so the
  number of CEP round-trips stays at `1 + characters`.

## 7. Extension points

- `spbNormalizeOptions` is the single place to add new assembly switches
  (e.g. `markers: "sceneName"` to derive characters from marker names).
- `spbFormatName` implements the naming tokens; add tokens there and to
  `js/state.js#formatSequenceName` so the preview matches the host.
- To write assignments back onto the timeline (markers per character), add a
  command that uses `sequence.markers.createMarker(ticks)`.
- A "Preview plan as CSV" command is pure JSX: reuse `spbPlan` and serialise.

## The UXP question

| | Premiere 24.x | Premiere 25.2+ |
|---|---|---|
| CEP panel | ✅ supported (CEP 11) | ✅ still supported |
| UXP panel | ❌ not available | ✅ public beta → GA in 25.6 |
| ExtendScript DOM | ✅ `app.project` | ✅ (CEP only) |
| UXP DOM | — | `require('premierepro')` |

A UXP panel **cannot call ExtendScript**, so this feature has to be rewritten
against `premierepro` (`app.getActiveProject()`, `project.createSequence`,
transactions with `track.insertProjectItem`) rather than bridged. Because the
target here is 24.x, the shipped implementation is CEP; `extension/uxp/` holds
the manifest and an adapter skeleton that keeps the same command surface so
`js/panel.js` can be reused unchanged once the mutable commands are ported.

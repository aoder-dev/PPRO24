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

### Supported hosts and verification status

The manifest (`extension/CSXS/manifest.xml`) advertises the host range the
project is prepared to stand behind, not every version that might load it. The
two were out of step before 2.0.0 — the manifest said `[22.0,99.9]` while every
document promised 24.x — so the range was narrowed to match what is actually
known:

| Host | Status | What that means in practice |
|---|---|---|
| **Premiere Pro 2024 (24.x)** | **Target — the supported host** | The panel is built for its CEP 11 runtime and ExtendScript DOM. The 163 host assertions, the jsdom panel suite and the plan fixtures all run against a **stubbed** DOM, so 24.x is *self-tested*, not field-verified: no run inside Premiere Pro has been recorded yet. |
| **Premiere Pro 2025 (25.x)** | **Expected to load — unverified** | 25.x still ships CEP 11, so the manifest (`[24.0,25.99]`) lets the same build load, but no call has been exercised there and the UXP port is a skeleton. Treat any 25.x result as a bug report, not a supported configuration. |
| **Premiere Pro 2022–2023** | **Not supported** | They fall outside the manifest range on purpose. They are not known to be broken, but nothing in this repo was ever run on them, and an advertised range nobody tested is a promise the project cannot keep. Running on those hosts is unsupported and unreported. |
| **UXP runtime (Premiere 25.2+ beta)** | **Not supported** | `extension/uxp/` holds a manifest and an adapter skeleton for a future port only. It is excluded from the release ZIP and must not be presented as a working panel. |

**How a host becomes "verified".** Run [SMOKE-TEST.md](SMOKE-TEST.md) on that
machine, capture the per-call Self-test result plus the manual pass, and record
the Premiere build, OS and outcome in the report. Only then does the row above
change from *self-tested* to *verified*, and only those results justify widening
`[24.0,25.99]` in the manifest. Until that happens, "works in Premiere Pro"
means "works against a faithful stub of it".

## 2. Commands and data contracts

### `ping`
```json
{"version":"1.4.0","app":"24.6.0","project":"STEPS.prproj","projectOpen":true}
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

The response also carries the incremental-rebuild verdict, computed from the
manifest on the existing sequence (see [3.8](#38-build-manifests-and-incremental-rebuild)):

```json
{"sequence":{…},"characters":[{"character":"Lilith","requested":18,"valid":18,"failed":0,
                              "sequenceName":"Lilith","exists":true,"existingClips":18,
                              "signature":"1f3k9","manifest":{…},"unchanged":true}],
 "totalDurationTicks":…,"options":{…},
 "sourceFingerprint":"8bf2c","optionsKey":"1x0q7"}
```

`unchanged` is true only when the stored `signature`, `optionsKey` and
`sourceFingerprint` all match **and** the stored build was `verified` and
`complete`; a sequence that failed read-back or landed short is always rebuilt.

### `buildCharacter` → args `{sourceSequenceId, character, cuts:[…], options, videoTrackIndex}`
```json
{"character":"Lilith","sequenceName":"Lilith","sequenceId":"…",
 "binPath":"Character Scenepacks / Lilith","created":true,"reused":false,
 "backup":{"name":"Lilith 2026-12-05 02:14","path":"Character Scenepacks / _Previous builds / Lilith 2026-12-05 02:14"},
 "settings":{"width":{"want":1920,"got":1920},"fps":{"want":23.976,"got":23.976},
             "mismatches":[]},
 "placement":"contiguous","audioMode":"none","handleFrames":6,
 "requestedCuts":18,"inserted":18,"skipped":0,"failures":[],"warnings":[],
 "verified":true,
 "verification":{"ok":true,"clipCount":18,"expectedClips":18,
                 "durationTicks":…,"expectedDurationTicks":…,"issues":[]},
 "manifest":{"schema":"character-scenepacks/manifest","signature":"1f3k9",
             "optionsKey":"1x0q7","sourceFingerprint":"8bf2c",
             "verified":true,"complete":true},
 "headClamps":1,"tailClamps":0,"unknownTail":0,"durationTicks":63000000000}
```

`backup` is `null` unless **Keep a copy of the previous build** is on and an
existing sequence was cloned first. `verification` is the read-back comparison
described in [3.9](#39-post-build-verification), and `manifest` is what was
written onto the new sequence ([3.8](#38-build-manifests-and-incremental-rebuild)).
`complete` is false when any cut failed to plan or insert, so a partial build is
never mistaken for a finished one.

### `renameCharacterBin` → args `{from, to, sequenceFrom?, sequenceTo?, options}`
```json
{"renamed":true,"verified":true,"conflict":false,"sequenceRenamed":true,
 "from":"Lilith","to":"Lilith Prime","path":"Character Scenepacks / Lilith Prime",
 "sequenceCount":1,"reason":""}
```

Moves an existing per-character bin after its character reference was renamed.
It is **lookup only**: `spbFindBin` never creates a bin, so a rename on a project
with no build yet reports `There is no bin named …` instead of making one. The
raw `to` name is rejected by `spbRejectBadNames` before anything is touched (a
sanitised `A/B` → `A-B` would rename a bin to something nobody typed), a bin
whose target name is taken comes back as `conflict: true` and is left alone, and
the new name is **read back** — a host that ignores the write reports
`renamed: false`, never a fake success. `sequenceFrom`/`sequenceTo` are the old
and new pattern expansions: when the bin still holds a sequence with exactly the
old name it is renamed too, so the next build does not create a second sequence
beside it. A hand-named sequence never matches and is left as it is.

### `writeMarkers` → args `{sequenceId, prefix, mode:"sync"|"add", clearUnassigned, markUnlabelled, onConflict:"preserve"|"replace", colorIndex, previous:[{start,name}], cuts:[{index,start,end,clipName,characters:[…]}]}`
Writes the assignment of every cut as a **sequence marker** on the Main (Cut),
named `prefix + characters.join(', ')` at the cut start, so the labelling lives
in the project and is visible on the timeline.

```json
{"sequenceId":"…","sequenceName":"STEPS_SDR","prefix":"Char: ","mode":"sync",
 "written":2,"updated":2,"unchanged":28,"cleared":1,"unlabelled":10,"kept":1,
 "requested":43,"totalMarkers":15,"failures":[],"warnings":[],
 "snapshot":[{"start":0,"name":"Char: Lilith","comments":"Cut #1 | 00:00:00:00 -> …"}],
 "previous":[{"start":0,"name":"Char: Lilith"}],
 "conflicts":[{"index":7,"currentName":"Char: Priscilla","wanted":"Char: Lilith"}]}
```

A marker belongs to the panel when its name starts with the prefix. `sync`
renames the marker already at that position (matched within half a frame),
`add` always creates a new one. Markers from Scene Edit Detection (`Scene 3`) or
the editor are never touched.

Empty cuts: with `markUnlabelled` on (the panel's default) a cut that never had
a character gets `prefix + "(unlabelled)"`, and a cut that *had* one gets
`prefix + "(cleared)"`. Both placeholders parse back as "no characters" but stay
distinguishable on the timeline. With `markUnlabelled: false` the legacy
behaviour applies: the marker is deleted (or renamed `(unassigned)` when delete
is unavailable).

Manual edits: `previous` is the name list the panel wrote last time, read from
the `SPB markers` record stored on the sequence (an `args.previous` array is
treated as an override). If a marker's current name is neither the wanted name
nor the last written one, a human changed it; with the default
`onConflict: "preserve"` it is kept, counted in `kept` and listed in `conflicts`
(first 20). `onConflict: "replace"` lets the panel win.

Undo: `snapshot` is every prefixed marker as it was *before* this write
(position, name, comments), and `previous` is the same list as it is afterwards.
The host stores both in the `SPB markers` record, returns them, and
`restoreMarkers` consumes the snapshot. `memorySaved: false` means the host could
not write that record (and the write says so in `warnings`).

### `readMarkerMemory` → args `{sequenceId, prefix}`
```json
{"sequenceId":"…","prefix":"Char: ",
 "memory":{"prefix":"Char: ","savedAt":"2026-12-05T02:14:11.009Z",
           "previous":[{"start":0,"name":"Char: Lilith"}],
           "snapshot":[{"start":0,"name":"Char: Lilith","comments":"…"}]}}
```
Read-only: what the panel needs to enable **Undo marker write** and to detect
hand edits after a reload. `memory` is `null` when the sequence carries no write
for that prefix (or no sequence is selected). Stored in an `SPB markers` marker
at tick 0 whose comments are JSON, keyed by prefix — see
[3.10](#310-marker-states-conflicts-and-undo).
Declaration: `Sequence.markers.createMarker(seconds)` — sequence markers take
**seconds**, not ticks. Deletion tries `Marker.remove()` then
`MarkerCollection.deleteMarker()`; if neither exists on the build, the stale
marker is renamed `prefix + "(unassigned)"` and a warning is returned (a later
assignment reuses it, so duplicates still cannot pile up).

### `clearMarkers` → args `{sequenceId, prefix}`
Deletes only the markers whose name starts with the prefix, back to front so the
collection is not renumbered mid-loop. Returns `found`, `removed`, `refused`,
`totalMarkers`. `refused > 0` means the host exposes no marker delete API. The
`SPB manifest`, `SPB markers` and `SPB settings` records are matched by exact
name (never by prefix), so clearing assignments never destroys the build record,
the undo memory or the sequence settings — even when the user's prefix is `SPB `.

### `clearMarkerMemory` → args `{sequenceId, prefix}`
Forgets the undo history for one prefix without touching any marker on the
timeline. Returns `{cleared}` (`false` when there was nothing stored). Backs the
panel's **Forget undo** button, so a sequence does not have to carry a history
its owner does not want any more.

### `readSettings` → args `{sequenceId}`
```json
{"sequenceId":"…","sequenceName":"STEPS_SDR","savedAt":"2026-12-05T…",
 "settings":{"namePattern":"{character}","perCharBin":true,"characters":["Lilith"]}}
```
`settings` is `null` when the sequence carries no record. The panel merges it
over its defaults with `SPBState.mergeSettings`, which only accepts known keys
whose type matches, so a corrupt or newer record can never invent a setting.

### `writeSettings` → args `{sequenceId, settings}`
```json
{"sequenceId":"…","saved":true,"reason":"","savedAt":"2026-12-05T…"}
```
Stored in an `SPB settings` marker at tick 0 (JSON in its comments). The panel
writes it debounced, never while a scan/build holds the bridge, and a record over
16000 characters is refused with `saved:false, reason:"too-large"` instead of
writing a marker comment Premiere may truncate.

### `previewPlan` → args `{sourceSequenceId, characters:[{character,cuts}], options, videoTrackIndex}`
```json
{"sequence":{"name":"STEPS_SDR","fps":23.976},
 "characters":[{"character":"Lilith","sequenceName":"Lilith",
                 "binPath":"Character Scenepacks / Lilith","clipCount":2,
                 "skippedCount":1,
                 "durationTicks":…,"failed":1,"failures":[],
                 "exists":true,"existingClips":5,"unchanged":false,
                 "binNameCollisions":["lilith"],
                 "cuts":[{"index":1,"clipName":"STEPS","startTc":"00:00:00:00",
                          "endTc":"00:00:00:17","insertTc":"00:00:00:00",
                          "inFrame":3,"outFrame":20,"durationTicks":…}],
                 "skipped":[{"index":2,"clipName":"GONE","startTc":"00:00:01:00",
                             "reason":"Source media \"GONE.mov\" is not in the project."}]}],
 "totalCuts":2,"totalSkipped":1,"totalDurationTicks":…,
 "willClear":1,"clearClips":5}
```
Runs the same `spbPlan` the build uses but creates nothing: no bin, no sequence,
no media marks. This is what **Plan CSV** exports, so the times and names in the
file are the ones the build would really use rather than a second implementation.
It is also the full preflight: `spbTargetInfo` (the same helper the build uses)
reports whether the target sequence already exists, how many clips it holds,
whether an incremental build would consider it unchanged, and bin names that
differ only in case; the cuts that cannot be inserted are listed in `skipped`
instead of only being counted, and `willClear`/`clearClips` sum up the sequences a
`reuse` build would empty. Characters with an unusable name make the whole dry run
fail, exactly as the build would.

### `projectRecords` → args `{}`
```json
{"sequences":[{"sequenceId":"…","name":"STEPS_SDR","hasManifest":false,
               "hasMarkerMemory":true,"hasSettings":true,"recordsBytes":812,
               "error":""}],
 "sequenceCount":4,"withRecords":2,"totalBytes":1620}
```
Inventory of the three bookkeeping markers (`SPB manifest`, `SPB markers`,
`SPB settings`) per sequence. A sequence whose marker collection cannot be read
is reported with `error` instead of aborting the list. The panel prints it and
uses it to decide whether there is anything to clean up.

### `clearRecords` → args `{sequenceId, scope}`
`scope` is `markers` (undo history), `settings`, `panel` (both), `manifest`,
`build` (the one-step undo record) or `all`. Returns
`{sequenceId, scope, removed:[names], remaining:{…}}`. Only the panel's own
named markers are deleted — never a `Char:` marker, never another tool's markers
— and the panel asks first. `markers` and `panel` deliberately leave the build
journal alone: clearing marker history must not delete the record that undoes
the last build. `beginBuild` deletes the previous `SPB build` record before
writing the new one, so a failed write cannot leave an older build's journal
behind to be offered as this build's undo. A build that cannot be undone
(versioned copies, or a snapshot over the cap) clears the old record too, so
"Undo last build" never names a build older than the one just made.

### `writeMarkers` → result includes `durationMs`
The host measures the whole write with `new Date().getTime()`, so the panel can
report a slow write (`The write took 4.1s`) instead of looking stuck. The value is
informational only; it plays no part in conflict detection.

### `restoreMarkers` → args `{sequenceId, prefix, markers:[{start,name,comments}]}`
One-step undo of a marker write: removes every prefixed marker and recreates the
snapshot verbatim (`createMarker(seconds)`, then name/comments), so a hand edit
made since the write is undone too. Returns `restored`, `removed`, `failures[]`,
`warnings[]`. Markers under other prefixes are untouched.

### `readManifest` → args `{sequenceId}`
```json
{"sequenceId":"…","sequenceName":"Lilith",
 "manifest":{"schema":"character-scenepacks/manifest","version":1,
             "builtAt":"2026-12-05T02:14:11.009Z","character":"Lilith",
             "sourceSequenceId":"…","sourceName":"STEPS_SDR",
             "sourceFingerprint":"8bf2c","optionsKey":"1x0q7","signature":"1f3k9",
             "cutCount":18,"durationTicks":63000000000,
             "verified":true,"complete":true}}
```
`manifest` is `null` for a sequence that was never built or whose marker was
deleted. See [3.8](#38-build-manifests-and-incremental-rebuild).

### `exportXml` → args `{sequenceId, path, projectWide?}`
Calls `Sequence.exportAsFinalCutProXML(path)`; with `projectWide: true` it calls
`app.project.exportFinalCutProXML(path, 1)` instead. Neither returns a value, so
the host probes the path afterwards (`new File(path)` when the engine exposes
`File`) and reports `file: {exists, bytes}` — `null` when the host cannot tell.
```json
{"mode":"sequence","sequenceId":"…","sequenceName":"STEPS_SDR",
 "path":"/tmp/STEPS.xml","exported":true,"file":{"exists":true,"bytes":184320}}
```
The panel turns `exists: false` into a failure and `bytes: 0` into a warning
instead of claiming a successful export.

### `seekSequence` → args `{sequenceId, ticks}`
Moves the Timeline playhead with `Sequence.setPlayerPosition(ticks)`. Premiere
only has a CTI for the sequence that is open, so an inactive sequence returns
`moved:false` with a `reason` rather than moving something else. The panel
debounces this at 80 ms and skips it during a build.

### `getSelection` → args `{sequenceId}`
Resolves `Sequence.getSelection()` (an array of `TrackItem`s) against the
sequence's video tracks so the panel gets positions, not handles:
```json
{"sequenceId":"…","active":true,"count":2,"fps":23.976,
 "selected":[{"track":"V1","trackIndex":0,"start":0,"end":5040000000,
              "inPoint":0,"outPoint":5040000000,"mediaId":"node-1","clipName":"STEPS"}],
 "reason":""}
```
An inactive sequence returns `active:false`, `count:0` and the reason. The panel
matches each selection to a scanned cut by start **and** end within one frame.

### `auditSource` → args `{sequenceId, videoTrackIndex, minFrames}`
Reads the track *without* the out-point substitution the build uses, so speed
remaps, stills and nested sequences stay visible, and reports `gap`, `overlap`,
`duplicate`, `short` (below `minFrames`), `offline`, `nested` and `mismatch`
(timeline duration vs media range) issues with a `counts` summary and `clean`.
It is advisory: `validateJob` and `buildCharacter` still run afterwards and the
panel only logs the findings.

### `selfTest` → args `{sequenceId, videoTrackIndex}`
Creates a throwaway bin and sequence from the first clip of the given (or
active) sequence, then exercises every DOM call this panel depends on:
`createBin`, `createNewSequenceFromClips`, `TrackItem.remove` (via
`spbClearSequence`), `Sequence.setSettings` + verification, `overwriteClip`,
marker create/name/find/delete, `Project.deleteSequence()` and
`ProjectItem.deleteBin()`. Finally it removes both items and re-opens the source
sequence. It deliberately does not call `ProjectItem.delete()`, which Premiere
does not expose.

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

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:fedfee6624c99dfb4ce5c2de14e7741c9134dd21c54955913cca7714cfd28c1f -->

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:c82b913f0dde1c854fc1d5c054c04be09fbde67c941c924b281f72647b24fa37 -->

### 3.4 Sequence creation with matched settings

```
if bin/name already exists:
    policy "reuse"   → optionally clone a separate copy into _Previous builds
                       clear a staging clone; on failure keep the original and use a versioned name
                       on success archive the original in _Build undo and promote the clone
    policy "version" → find the next free "Name (n)"
create:
    createNewSequenceFromClips(name, [firstSourceItem], bin)
        ↳ falls back to createNewSequence(name, guid()) + moveBin(bin)
    clear every track (createNewSequenceFromClips pre-fills V1/A1)
    Sequence.setSettings(mainCut.getSettings())
verify: compareSettings(want, got) → mismatches surfaced as warnings
```

A successful rebuild retains the name and bin with a new sequence ID. Existing
references still point to the original. Undo restores the original by ID
without clearing either timeline. Linked audio builds verify A1 as well as V1
before they qualify for incremental skipping.



<!-- /coderabbit-ai-generated:v1 -->

`Sequence.setSettings` is not honoured by every build/media pair, so the result
is always verified and the panel reports e.g.
`width is 3840, Main (Cut) is 1920` instead of silently producing a mismatched pack.

**Previous build copy.** "Reuse & rebuild" is the only destructive path in the
panel, so `keepPreviousBuild` clones the sequence before clearing it:
`spbBackupSequence` calls `Sequence.clone()`, renames the clone
`<name> YYYY-MM-DD HH:mm` and moves its `projectItem` into
`<root>/_Previous builds`. If the clone or the move fails, that is a warning on
an otherwise successful build — the clear still happens, exactly as before, and
the user is told the copy was not made. The bin keeps the newest five copies
(`SPB_PREVIOUS_KEEP`); older ones are deleted after each new clone, so a clone
per reuse-and-rebuild does not grow the `.prproj` for ever. A copy that
cannot be deleted is reported and left for the user.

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
(highest). The remap only carries a label across a re-scan when the cut still
starts on the same frame; falling back to the old row number would label a
different shot after a re-cut. Undo/redo is a 40-step stack of snapshots held in
the panel; a snapshot carries the assignments, the roster and the reference
photos, so a character rename undoes as one step. Adding a character is not a
step of its own (the next edit's snapshot contains it), and marker writes keep
their own one-step snapshot (see 3.10).

### 3.8 Build manifests and incremental rebuild

Premiere has no API for a text project item, so each build records itself on the
sequence it produced: a marker named `SPB manifest` at tick 0 whose **comments**
are JSON. The name is deliberately outside the assignment prefix, so
`writeMarkers`/`clearMarkers` never touch it.

```
signature         = hash( for each cut: start : inPoint : outPoint : mediaId )
optionsKey        = hash( placement | audioMode | handles.enabled | handles.frames |
                          handles.sceneSafe | namePattern | perCharBin | rootBinName )
sourceFingerprint = hash( fps | trackIndex | cutCount | start:in:out of every cut )
```

`spbApiBuildCharacter` writes `signature`, `optionsKey`, `sourceFingerprint`,
`verified`, `complete`, `builtAt`, `character`, the sequence ids and the cut
count. `spbApiValidateJob` reads that marker off the sequence the build would
target and sets `unchanged` only when all three hashes match **and** the stored
build was `verified` and `complete`.

Consequences worth keeping in mind:

- A failed read-back or a cut that could not be inserted sets `verified`/
  `complete` false, so the next run rebuilds instead of skipping a broken
  sequence.
- Deleting the built sequence deletes its manifest, so the character is rebuilt
  (not skipped) on the next run.
- Re-cutting the Main (Cut) changes `sourceFingerprint`; changing only one
  character's labels changes only that character's `signature`.
- The signature follows the payload order, so an unusual re-ordered payload
  forces a rebuild — the safe direction to be wrong in.

The panel drives this through **Rebuild only changed characters**: it filters
`unchanged` entries out of the build payload, logs each skip, and reports
`Nothing to rebuild` when every character is up to date. Without the option the
manifest is still written (it is the build record); it just is not consulted.

### 3.9 Post-build verification

`overwriteClip`'s return value can be optimistic — a clip can land at the wrong
range, or not at all, and the call still reports success. After the inserts and
before the manifest is written, `spbVerifyBuild` re-reads V1 and compares it with
the plan:

```
clips = V1 clips, sorted by start
steps = plan steps, sorted by insertAt        ← read-back order, not cut order
tolerance = 1 frame
 issues: count (clips ≠ steps)
         position (|clip.start − step.insertAt| > 1 frame)
         range    (in/out differ by > 1 frame)
         duration (total differs by > 1 frame)
```

Sorting the plan by `insertAt` matters for "original Main (Cut) timecode"
placement, where cut order and timeline order are not the same thing. Any issue
is added to the result's `warnings`, `verified` becomes false and
`verification.issues` is logged by the panel with the offending cut number.

### 3.10 Marker states, conflicts and undo

Markers are the project-side copy of the labelling, so their states are explicit:

| Marker name | Meaning | Written when |
|---|---|---|
| `Char: Lilith, Cinderella` | labelled | cuts have characters |
| `Char: (unlabelled)` | never labelled | live cut with no characters |
| `Char: (cleared)` | labelled, then emptied | marker existed with characters |
| `Char: (unassigned)` | legacy fallback | delete API unavailable |

All placeholders parse back as an empty character list, so a scan never invents
assignments, but a human can still tell "untouched" from "deliberately empty".

Each write records a `snapshot` (every prefixed marker before the write:
position, name, comments) and the names it just wrote (`previous`) in an
`SPB markers` marker at tick 0 whose **comments** are JSON, keyed by assignment
prefix. Like the build manifest it is outside the prefix namespace, so
`writeMarkers`/`clearMarkers` never touch it, it travels with the project, and it
survives a panel reload, a reinstall and a project opened on another machine.
**Undo marker write** sends the snapshot to `restoreMarkers`, which deletes every
prefixed marker and recreates the snapshot exactly; the host then consumes the
memory (deleting the `SPB markers` marker when nothing is left to remember), so
the button offers one step, not an unbounded history.

Size: both lists are capped at 500 entries, because a 5,000-cut sequence would
otherwise put a huge JSON string in one marker comment. `previous` keeps the
newest 500 (hand-edit detection then covers those markers). A snapshot that
would be truncated is **dropped entirely** (`snapshot: []`, `snapshotComplete:
false`) rather than stored partially: `restoreMarkers` deletes every marker
before putting the snapshot back, so a partial snapshot would destroy the
markers it left out. Undo is simply unavailable for that write, and the panel
says why instead of losing markers.

The same record holds the names the panel wrote last time (`previous`), so on the
next write a marker whose current name is neither the wanted name nor the last
written one was edited by hand; the default `onConflict: "preserve"` keeps it and
reports it, and the host also supports `replace`. This still holds on the first
write after a reload, because the panel reads `previous` back off the sequence
(`readMarkerMemory`) instead of keeping it in the browser.

### 3.11 Settings and roster on the sequence

`SPB settings` (tick 0, JSON comments) holds the naming pattern, the build
options, the scan source and the roster. The browser copy stays as a fast local
cache, but the sequence wins when it has a record, so the same project on another
machine keeps its roster. Writes are debounced by 500 ms and skipped while a
host call is in flight, because the bridge allows one command at a time; a
failed write is reported once, not on every keystroke. The panel only reads the
record when the selected sequence actually changes, so a refresh never clobbers
edits made in the panel.

### 3.12 Character references (photo + name)

A character reference is a photo plus the name its bin should carry. The name is
the roster entry, so it travels with the project through `SPB settings` exactly
like a hand-typed character. The **photo does not**: `SPB settings` is capped at
16,000 characters (measured by the self-test), so photos live in their own
`localStorage` key, `scenepack.builder.references.v1`:

```
{ [lowercased name]: {name, photo: "data:image/png;base64,…", addedAt} }
```

- A photo is read through `window.cep.fs` (`showOpenDialog` → `readFile(path,
  'Base64')`), downscaled to 128 px on a canvas when the host has one, and kept
  as a JPEG data URL. A host without a canvas (or a headless test) keeps the
  original data URL and the cap decides.
- Caps are checked **before** anything is written: 400 KB per photo, 2 MB in
  total, 60 references. `localStorage` refuses the whole key rather than one
  value, so the panel reports the refusal instead of losing the map, and it
  keeps the previous map in memory when the write fails.
- Only `data:image/(png|jpeg|webp|gif);base64,…` is accepted, on load and on
  save, so a hand-edited or corrupt record can never put an `http:`,
  `javascript:` or `file:` URL into an `<img src>`.
- A photo is keyed by the character name. Renaming moves it (`renameReference`),
  removing the character or **Reset settings** drops it, and the undo snapshot
  carries it, so no orphan photo can be left behind by any of those paths.

### 3.13 Final Cut Pro XML export

For handing the edit to Resolve/FCP the panel calls `Sequence.exportAsFinalCutProXML(path)`
(project-wide: `app.project.exportFinalCutProXML(path, 1)`). The call returns
nothing on any documented build, so the host probes the path with `new File(path)`
and returns `{exists, bytes}` (or `null` when `File` is unavailable). The panel
treats `exists: false` as a failure and `bytes: 0` as a warning — an export that
silently wrote nothing must not look like a success. Premiere writes the whole
sequence, so the XML contains every track of the Main (Cut), not just V1.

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
| Character name that Premiere cannot use | rejected when typed/assigned, warned about when imported, and the build stops with the list before any host call |
| Settings record too large for a marker comment | `writeSettings` returns `saved:false, reason:"too-large"` and leaves the previous record in place |
| Marker comment limit smaller than the record cap | Self-test's record-size probe reports the real limit and fails below `SPB_SETTINGS_MAX_CHARS` (16000), so a host that truncates comments is caught instead of silently storing a partial record |
| Marker snapshot too large to store | undo is not offered for that write (`snapshotComplete:false`); the markers themselves are untouched |
| Panel and hostscript versions differ | a banner at boot (and after ↻ reload) names both versions and points at `tools/install-cep.sh` |
| Post-build verification mismatch | the build is kept but `verified:false` is reported and stored, so the next incremental run rebuilds it |
| Source audit finds gaps/overlaps/offline media | advisory warnings only; validation and the build still run |
| XML export refused or writes nothing | `ok:false` from the call, or `file.exists:false` from the probe; the panel never reports success in that case |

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
- Marker colour per character: `writeMarkers` already accepts `colorIndex`; add
a palette in `state.js` and pass the index through `markerPayload()`.
- Another hand-off format (OTIO, AAF): add a command next to `exportXml` and
  reuse `spbFileInfo` for the "did it actually write" check.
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

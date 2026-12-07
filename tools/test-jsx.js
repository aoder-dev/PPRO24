#!/usr/bin/env node
/*
 * test-jsx.js — runs extension/jsx/hostscript.jsx against a stubbed Premiere DOM.
 *
 * This is not an emulator: it models only the ExtendScript surface the host
 * script touches (Project, Bin, Sequence, Track, TrackItem, ProjectItem, Marker)
 * so the algorithms can be checked without Premiere Pro:
 *
 *   · JSON shim round-trip (ExtendScript has no JSON)
 *   · tick/time helpers and naming tokens
 *   · clip scan and scene-marker scan (incl. auto mode fallback)
 *   · handle clamping at head (frame 0) and tail (media end)
 *   · contiguous insert positions (zero gaps) vs original-timecode positions
 *   · video-only vs linked-audio insertion, source mark capture/restore
 *   · bin creation, sequence reuse / versioning, settings mismatch reporting
 *   · the {"ok":…} / {"ok":false,"error":…} protocol
 *
 * Also loads the panel's pure modules (timecode.js, state.js) and checks the
 * conversions/formatting the UI relies on.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
// Read the version instead of hard-coding it: a bump must not break the tests.
const VERSION = require(path.join(ROOT, 'package.json')).version;
const TPS = 254016000000;
const FPS = 24;
const FRAME = TPS / FPS;            // 10584000000 ticks
const f = (frames) => frames * FRAME;

let checks = 0;
function ok(name, fn) {
  fn();
  checks++;
  console.log('  ok   ' + name);
}

/* ── stubbed Premiere DOM ─────────────────────────────────────────────── */

function collection(arr) {
  return new Proxy(arr, {
    get(target, prop) {
      if (typeof prop === 'string') {
        if (prop === 'numItems' || prop === 'numTracks' || prop === 'numSequences' || prop === 'numMarkers') {
          return target.length;
        }
        if (/^\d+$/.test(prop)) return target[Number(prop)];
      }
      return target[prop];
    }
  });
}

function makeMedia(name, mediaPath, nodeId, frames) {
  const item = {
    nodeId,
    name,
    durationTicks: f(frames),
    _in: null,
    _out: null,
    offline: false,
    children: undefined,
    isOffline() { return item.offline === true; },
    isSequence() { return false; },
    getMediaPath() { return mediaPath; },
    getProjectMetadata() { return ''; },                    // force the getOutPoint path
    getInPoint() { return item._in === null ? null : { ticks: item._in }; },
    getOutPoint() { return { ticks: item._out === null ? item.durationTicks : item._out }; },
    setInPoint(ticks) { item._in = ticks; return true; },
    setOutPoint(ticks) { item._out = ticks; return true; },
    clearInPoint() { item._in = null; },
    clearOutPoint() { item._out = null; }
  };
  return item;
}

function makeBin(name, nodeId, parentList) {
  const children = [];
  const bin = {
    nodeId,
    name,
    _children: children,
    _project: null,
    children: collection(children),
    createBin(childName) {
      const child = makeBin(childName, 'bin-' + childName + '-' + children.length, children);
      child._project = bin._project;
      children.push(child);
      return child;
    },
    getMediaPath() { return ''; },
    // Documented API: deletes the bin and all its contents. There is no
    // ProjectItem.delete(); modelling one hid a real self-test failure.
    deleteBin() {
      children.slice().forEach((child) => {
        if (child._sequence && bin._project) {
          const at = bin._project._sequences.indexOf(child._sequence);
          if (at >= 0) bin._project._sequences.splice(at, 1);
        }
      });
      children.length = 0;
      if (parentList) {
        const at = parentList.indexOf(bin);
        if (at >= 0) parentList.splice(at, 1);
      }
      return true;
    }
  };
  return bin;
}

function makeSettings(width, height, fps, channels) {
  // Match what Premiere actually returns: videoFrameRate and audioSampleRate
  // are Time objects describing ONE frame / ONE sample, so `seconds` is the
  // reciprocal of the rate (not the rate itself).
  return {
    videoFrameWidth: width,
    videoFrameHeight: height,
    videoPixelAspectRatio: '1:1',
    audioChannelCount: channels,
    audioSampleRate: { ticks: TPS / 48000, seconds: 1 / 48000 },
    videoFrameRate: { ticks: TPS / fps, seconds: 1 / fps }
  };
}

/** A MarkerCollection stub: numeric access + numItems + createMarker/deleteMarker. */
function makeMarkerStore() {
  const list = [];
  const markers = collection(list);
  markers._list = list;
  markers.createMarker = function (seconds) {
    const marker = {
      start: { ticks: Math.round(Number(seconds) * TPS) },
      name: '',
      comments: '',
      _color: -1,
      _colorArgs: null,
      // Documented signature: setColorByIndex(colorIndex, markerIndex).
      setColorByIndex(index, markerIndex) {
        marker._color = index;
        marker._colorArgs = [index, markerIndex];
        return undefined;
      },
      getColorByIndex() { return marker._color; }
    };
    list.push(marker);
    return marker;
  };
  markers.deleteMarker = function (marker) {
    const at = list.indexOf(marker);
    if (at < 0) return false;
    list.splice(at, 1);
    return true;
  };
  return markers;
}

function makeTrack(kind, sequence) {
  const clips = [];
  const track = {
    kind,
    _clips: clips,
    _silent: false,      // accepts the insert but adds nothing (a silent no-op)
    _shrinkBy: 0,        // inserts a shorter clip than asked for
    clips: collection(clips),
    overwriteClip(item, ticks) {
      if (track._silent) return true;
      const inTicks = item._in === null ? 0 : item._in;
      const outTicks = item._out === null ? item.durationTicks : item._out;
      const clip = {
        start: { ticks },
        end: { ticks: ticks + (outTicks - inTicks) + track._shrinkBy },
        inPoint: { ticks: inTicks },
        outPoint: { ticks: outTicks },
        projectItem: item,
        name: item.name,
        markers: collection([]),
        // what the insert actually carried at call time
        _insertedIn: inTicks,
        _insertedOut: outTicks
      };
      clip.remove = function () {
        const idx = clips.indexOf(clip);
        if (idx >= 0) clips.splice(idx, 1);
        if (sequence) sequence._recalc();
        return true;
      };
      clips.push(clip);
      if (sequence) sequence._recalc();
      return true;
    },
    insertClip(item, ticks) { return track.overwriteClip(item, ticks); }
  };
  return track;
}

let cloneCounter = 0;

function makeSequence(name, id, settings) {
  const sequence = {
    name,
    sequenceID: id,
    _settings: settings,
    _refuseSetSettings: false,
    markers: makeMarkerStore(),
    end: { ticks: 0 },
    _playerPosition: 0,
    _selected: [],
    _ownerSequences: null,
    // Documented API: a duplicate sequence (same settings and clips).
    clone() {
      cloneCounter += 1;
      const copy = makeSequence(sequence.name + ' copy', 'clone-' + cloneCounter, sequence._settings);
      ['videoTracks', 'audioTracks'].forEach((kind) => {
        const src = sequence[kind][0]._clips;
        const dst = copy[kind][0]._clips;
        if (sequence[kind][0]._refuseOverwrite) copy[kind][0].overwriteClip = () => false;
        copy[kind][0]._silent = sequence[kind][0]._silent;
        copy[kind][0]._shrinkBy = sequence[kind][0]._shrinkBy;
        src.forEach((clip, index) => {
          const next = {
            start: { ticks: clip.start.ticks },
            end: { ticks: clip.end.ticks },
            inPoint: { ticks: clip.inPoint.ticks },
            outPoint: { ticks: clip.outPoint.ticks },
            projectItem: clip.projectItem,
            name: clip.name,
            effect: clip.effect,
            _insertedIn: clip._insertedIn,
            _insertedOut: clip._insertedOut,
            markers: collection([])
          };
          next.remove = function () {
            if (sequence._failCloneRemovalAt === index) return false;
            dst.splice(dst.indexOf(next), 1);
            copy._recalc();
            return true;
          };
          dst.push(next);
        });
      });
      copy.end.ticks = sequence.end.ticks;
      copy._ownerSequences = sequence._ownerSequences;
      if (copy._ownerSequences) copy._ownerSequences.push(copy);
      copy.projectItem._bin = sequence.projectItem._bin;
      return true;
    },
    // Documented API: the clips selected in this sequence's Timeline.
    getSelection() { return sequence._selected; },
    _xmlExport: null,
    // Documented API: writes a Final Cut Pro 7 XML of this sequence.
    exportAsFinalCutProXML(path) { sequence._xmlExport = path; return true; },
    // Documented API: the Timeline playhead position, in ticks.
    setPlayerPosition(ticks) { sequence._playerPosition = ticks; return true; },
    getPlayerPosition() { return { ticks: sequence._playerPosition }; },
    getSettings() { return sequence._settings; },
    setSettings(next) {
      if (sequence._refuseSetSettings) throw new Error('setSettings is not supported for this sequence');
      // Some host/media combinations accept the call and keep media settings.
      if (sequence._ignoreSetSettings) return;
      sequence._settings = next;
    },
    _recalc() {
      let max = 0;
      const tracks = sequence.videoTracks._clips.concat(sequence.audioTracks._clips);
      tracks.forEach((track) => track._clips.forEach((clip) => {
        if (clip.end.ticks > max) max = clip.end.ticks;
      }));
      sequence.end.ticks = max;
    }
  };
  const vTrack = makeTrack('video', sequence);
  const aTrack = makeTrack('audio', sequence);
  sequence.videoTracks = collection([vTrack]);
  sequence.audioTracks = collection([aTrack]);
  sequence.videoTracks._clips = [vTrack];
  sequence.audioTracks._clips = [aTrack];
  sequence.projectItem = {
    nodeId: 'seq-' + id,
    name,
    children: undefined,
    _sequence: sequence,
    _bin: null,
    moveBin(target) {
      const item = sequence.projectItem;
      if (item._bin && item._bin._children) {
        const at = item._bin._children.indexOf(item);
        if (at >= 0) item._bin._children.splice(at, 1);
      }
      item._bin = target || null;
      if (target && target._children) target._children.push(item);
      return true;
    }
  };
  // Renaming the project item renames the sequence in Premiere; keep the stub
  // faithful so clones and versioned copies behave the same way.
  Object.defineProperty(sequence.projectItem, 'name', {
    enumerable: true,
    get() { return sequence.name; },
    set(value) { sequence.name = String(value); }
  });
  return sequence;
}

function makeProject() {
  const root = makeBin('Root', 'root');
  const sequences = [];
  let counter = 0;

  const project = {
    name: 'Test.prproj',
    rootItem: root,
    sequences: collection(sequences),
    activeSequence: null,
    _sequences: sequences,
    _nextSequenceSettings: null,
    _ignoreSetSettings: false,
    createNewSequenceFromClips(name, items, bin) {
      counter += 1;
      const settings = project._nextSequenceSettings || makeSettings(1920, 1080, FPS, 2);
      const sequence = makeSequence(name, 'gen-' + counter, settings);
      sequence._ignoreSetSettings = !!project._ignoreSetSettings;
      // Premiere pre-fills V1 (and A1) with the reference clip; the item's own
      // source marks are left as they were.
      const item = items[0];
      const savedIn = item._in;
      const savedOut = item._out;
      item._in = 0;
      item._out = item.durationTicks;
      sequence.videoTracks[0].overwriteClip(item, 0);
      item._in = savedIn;
      item._out = savedOut;
      sequence.projectItem._sequence = sequence;
      sequence.projectItem._bin = bin || null;
      sequence._ownerSequences = sequences;
      if (bin && bin._children) bin._children.push(sequence.projectItem);
      sequences.push(sequence);
      return sequence;
    },
    createNewSequence(name, id) {
      counter += 1;
      const sequence = makeSequence(name, id || ('gen-' + counter), makeSettings(1280, 720, FPS, 2));
      sequence._ownerSequences = sequences;
      sequences.push(sequence);
      return sequence;
    },
    openSequence(id) {
      project.activeSequence = sequences.find((s) => s.sequenceID === id) || null;
      return true;
    },
    // Documented API: deletes a sequence (and its project item) from the project.
    _xmlExport: null,
    exportFinalCutProXML(path, suppressUI) {
      project._xmlExport = { path: path, suppressUI: suppressUI };
      return true;
    },
    deleteSequence(sequence) {
      const at = sequences.indexOf(sequence);
      if (at < 0) return false;
      sequences.splice(at, 1);
      const item = sequence.projectItem;
      if (item && item._bin && item._bin._children) {
        const bt = item._bin._children.indexOf(item);
        if (bt >= 0) item._bin._children.splice(bt, 1);
      }
      if (project.activeSequence === sequence) project.activeSequence = null;
      return true;
    }
  };
  root._project = project;
  return project;
}

function buildSourceSequence(project, options) {
  const opts = options || {};
  const media = makeMedia('STEPS.mov', '/media/STEPS.mov', 'node-media-1', 100);
  project.rootItem.children.push(media);

  const sequence = makeSequence('STEPS_SDR', 'src', makeSettings(1920, 1080, FPS, 2));
  sequence._ownerSequences = project._sequences;
  project.sequences.push(sequence);

  const layout = opts.markerClip ? [] : (opts.clips || [
    { start: 0, frames: 17, in: 3, out: 20, audio: false },
    { start: f(20), frames: 15, in: 30, out: 45, audio: true },
    { start: f(40), frames: 48, in: 50, out: 98, audio: false }
  ]);

  layout.forEach((spec) => {
    const clipTrack = sequence.videoTracks[0]._clips;
    clipTrack.push({
      start: { ticks: spec.start },
      end: { ticks: spec.start + f(spec.frames) },
      inPoint: { ticks: f(spec.in) },
      outPoint: { ticks: f(spec.out) },
      projectItem: media,
      name: 'STEPS',
      markers: collection([])
    });
    if (spec.audio) {
      sequence.audioTracks[0]._clips.push({
        start: { ticks: spec.start },
        end: { ticks: spec.start + f(spec.frames) },
        inPoint: { ticks: f(spec.in) },
        outPoint: { ticks: f(spec.out) },
        projectItem: media,
        name: 'STEPS',
        markers: collection([])
      });
    }
  });

  // marker layout: one long clip and scene markers in sequence time
  (opts.markers || []).forEach((framesAt) => {
    const marker = sequence.markers.createMarker(f(framesAt) / TPS);
    marker.name = 'Scene ' + framesAt;
  });
  if (opts.markerClip) {
    sequence.videoTracks[0]._clips.push({
      start: { ticks: 0 },
      end: { ticks: f(opts.markerClip.frames) },
      inPoint: { ticks: 0 },
      outPoint: { ticks: f(opts.markerClip.frames) },
      projectItem: media,
      name: 'STEPS',
      markers: collection([])
    });
  }
  if (opts.end) sequence.end.ticks = f(opts.end);
  else sequence._recalc();
  return sequence;
}

function loadHost(project, extra) {
  const source = fs.readFileSync(path.join(ROOT, 'extension/jsx/hostscript.jsx'), 'utf8');
  const sandbox = Object.assign({
    $: {},
    app: { version: '24.6.0', project },
    console
  }, extra || {});
  const context = vm.createContext(sandbox);
  // ExtendScript is ES3 and has no Date#toISOString. Remove it here so the
  // suite fails if the host script starts depending on it again.
  vm.runInContext('delete Date.prototype.toISOString;', context);
  vm.runInContext(source, context, { filename: 'hostscript.jsx' });
  return context;
}

function invoke(ctx, command, args) {
  return JSON.parse(ctx.$._scenepack.invoke(command, JSON.stringify(args || {})));
}

/** The assignment markers, without the panel's own `SPB markers` record. */
function ownMarkerNames(sequence) {
  return Array.from(sequence.markers._list, (m) => m.name).filter((n) => n !== 'SPB markers');
}

function ownMarkerCount(sequence) {
  return ownMarkerNames(sequence).length;
}

function mediaFromBin(bin, name) {
  let found = null;
  const walk = (item) => {
    if (!item || found) return;
    if (item.name === name && !item.children) { found = item; return; }
    const kids = item.children;
    if (!kids) return;
    for (let i = 0; i < kids.numItems; i++) walk(kids[i]);
  };
  walk(bin);
  return found;
}

/* ── 1. JSON shim ─────────────────────────────────────────────────────── */
console.log('\nJSON shim');
{
  const ctx = loadHost(makeProject());
  const J = ctx.SPB_JSON;
  ok('round-trips a nested payload byte-for-byte', () => {
    const sample = {
      a: 1, b: [true, false, null], neg: -12.5,
      text: 'quote " backslash \\ newline \n tab \t tab-end',
      nested: { arms: [{ character: 'Lilith', cuts: [1, 2] }] },
      unicode: 'ünïcødé — ok'
    };
    const text = J.stringify(sample);
    assert.strictEqual(J.stringify(J.parse(text)), text);
  });
  ok('rejects malformed JSON', () => {
    assert.throws(() => J.parse('{bad}'));
    assert.throws(() => J.parse('[1,2'));
  });
  ok('escapes control characters', () => {
    assert.strictEqual(J.stringify('a\u0001b'), '"a\\u0001b"');
  });
}

/* ── 2. ticks / naming ───────────────────────────────────────────────── */
console.log('\nHost helpers');
{
  const ctx = loadHost(makeProject());
  ok('converts Time objects and seconds to ticks', () => {
    assert.strictEqual(ctx.spbTicks({ ticks: 123 }), 123);
    assert.strictEqual(ctx.spbTicks({ seconds: 2 }), 2 * TPS);
    assert.strictEqual(ctx.spbTicks(null), 0);
    assert.strictEqual(ctx.spbFrameTicks(24), FRAME);
  });
  ok('sanitises bin/sequence names', () => {
    assert.strictEqual(ctx.spbSanitizeName('  Lilith/V2  '), 'Lilith-V2');
    assert.strictEqual(ctx.spbSanitizeName('a:b*c?"d"<e>|f'), 'a-b-c--d--e--f');
    assert.strictEqual(ctx.spbSanitizeName('   '), '');
  });
  ok('expands naming tokens', () => {
    assert.strictEqual(ctx.spbFormatName('{character}', 'Lilith', 'STEPS', 1), 'Lilith');
    assert.strictEqual(ctx.spbFormatName('{character}_{index}', 'Priscilla', 'STEPS', 3), 'Priscilla_3');
    assert.match(ctx.spbFormatName('{character}_{date}', 'Lilith', 'STEPS', 1), /^Lilith_\d{4}-\d{2}-\d{2}$/);
  });
  ok('answers ping', () => {
    const res = invoke(ctx, 'ping');
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.data.version, VERSION);
    assert.strictEqual(res.data.projectOpen, true);
  });
}

/* ── 3. clip scan ────────────────────────────────────────────────────── */
console.log('\nClip scan');
{
  const project = makeProject();
  buildSourceSequence(project);
  const ctx = loadHost(project);
  const res = invoke(ctx, 'scanSequence', { sequenceId: 'src', videoTrackIndex: 0, mode: 'clips' });

  ok('returns one cut per timeline clip', () => {
    assert.strictEqual(res.ok, true, res.error);
    assert.strictEqual(res.data.cuts.length, 3);
    assert.deepStrictEqual(res.data.cuts.map((c) => c.index), [1, 2, 3]);
    assert.strictEqual(res.data.mode, 'clips');
  });
  ok('reports sequence settings', () => {
    assert.strictEqual(res.data.sequence.fps, 24);
    assert.strictEqual(res.data.sequence.width, 1920);
    assert.strictEqual(res.data.sequence.par, 1);
    assert.strictEqual(res.data.sequence.audioChannels, 2);
    assert.strictEqual(res.data.sequence.audioSampleRate, 48000);
    assert.strictEqual(res.data.sequence.name, 'STEPS_SDR');
  });
  ok('carries media in/out and source identity', () => {
    const cut = res.data.cuts[0];
    assert.strictEqual(cut.inPoint, f(3));
    assert.strictEqual(cut.outPoint, f(20));
    assert.strictEqual(cut.duration, f(17));
    assert.strictEqual(cut.mediaId, 'node-media-1');
    assert.strictEqual(cut.mediaPath, '/media/STEPS.mov');
    assert.strictEqual(cut.mediaDuration, f(100));
  });
  ok('detects linked audio per cut', () => {
    assert.deepStrictEqual(res.data.cuts.map((c) => c.hasAudio), [false, true, false]);
  });
  ok('fails clearly when the sequence id is unknown', () => {
    const bad = invoke(ctx, 'scanSequence', { sequenceId: 'nope', videoTrackIndex: 0, mode: 'auto' });
    assert.strictEqual(bad.ok, false);
    assert.match(bad.error, /No Main \(Cut\) sequence/);
  });
  ok('fails clearly for a missing video track', () => {
    const bad = invoke(ctx, 'scanSequence', { sequenceId: 'src', videoTrackIndex: 4, mode: 'clips' });
    assert.strictEqual(bad.ok, false);
    assert.match(bad.error, /no video track V5/);
  });
}

/* ── 4. marker scan ─────────────────────────────────────────────────── */
console.log('\nScene marker scan');
{
  const project = makeProject();
  buildSourceSequence(project, { markerClip: { frames: 100 }, markers: [0, 20, 50], end: 90 });
  const ctx = loadHost(project);

  const auto = invoke(ctx, 'scanSequence', { sequenceId: 'src', videoTrackIndex: 0, mode: 'auto' });
  ok('auto mode prefers markers over a single clip', () => {
    assert.strictEqual(auto.ok, true, auto.error);
    assert.strictEqual(auto.data.mode, 'markers');
    assert.strictEqual(auto.data.cuts.length, 3);
  });
  ok('derives media ranges from marker positions', () => {
    const cuts = auto.data.cuts;
    assert.deepStrictEqual(cuts.map((c) => c.start), [0, f(20), f(50)]);
    assert.deepStrictEqual(cuts.map((c) => c.end), [f(20), f(50), f(90)]);
    assert.deepStrictEqual(cuts.map((c) => c.inPoint), [0, f(20), f(50)]);
    assert.deepStrictEqual(cuts.map((c) => c.outPoint), [f(20), f(50), f(90)]);
  });
  const forced = invoke(ctx, 'scanSequence', { sequenceId: 'src', videoTrackIndex: 0, mode: 'clips' });
  ok('explicit clips mode ignores markers', () => {
    assert.strictEqual(forced.data.mode, 'clips');
    assert.strictEqual(forced.data.cuts.length, 1);
  });
}

/* ── 5. planning / validation ───────────────────────────────────────── */
console.log('\nPlan validation');
{
  const project = makeProject();
  buildSourceSequence(project);
  const ctx = loadHost(project);
  const scan = invoke(ctx, 'scanSequence', { sequenceId: 'src', videoTrackIndex: 0, mode: 'clips' });
  const cuts = scan.data.cuts;

  const base = invoke(ctx, 'validateJob', {
    sourceSequenceId: 'src',
    characters: [{ character: 'Lilith', cuts }],
    options: { placement: 'contiguous', audioMode: 'none', handles: { enabled: false, frames: 0 } }
  });

  ok('sums the contiguous timeline length', () => {
    assert.strictEqual(base.ok, true, base.error);
    assert.strictEqual(base.data.characters[0].valid, 3);
    assert.strictEqual(base.data.characters[0].durationTicks, f(17 + 15 + 48));
    assert.strictEqual(base.data.characters[0].sequenceName, 'Lilith');
  });

  const clamped = invoke(ctx, 'validateJob', {
    sourceSequenceId: 'src',
    characters: [{ character: 'Lilith', cuts }],
    options: { placement: 'contiguous', audioMode: 'none', handles: { enabled: true, frames: 5 } }
  });
  ok('reports head and tail handle clamps', () => {
    const row = clamped.data.characters[0];
    assert.strictEqual(row.headClamps, 1);          // cut 1 starts at frame 3, 5-frame handle → 0
    assert.strictEqual(row.tailClamps, 1);          // cut 3 ends at frame 98 of 100
    assert.strictEqual(row.durationTicks, f(25 + 25 + 55));
  });

  const multi = invoke(ctx, 'validateJob', {
    sourceSequenceId: 'src',
    characters: [
      { character: 'Lilith', cuts: [cuts[0], cuts[1]] },
      { character: 'Cinderella', cuts: [cuts[2]] }
    ],
    options: { handles: { enabled: false, frames: 0 } }
  });
  ok('plans several characters independently', () => {
    assert.deepStrictEqual(multi.data.characters.map((c) => c.valid), [2, 1]);
    assert.strictEqual(multi.data.totalDurationTicks, f(17 + 15 + 48));
  });

  const missing = invoke(ctx, 'validateJob', {
    sourceSequenceId: 'src',
    characters: [{ character: 'Ghost', cuts: [{ index: 1, inPoint: 0, outPoint: f(5), mediaId: 'gone' }] }],
    options: {}
  });
  ok('skips cuts whose media is gone', () => {
    assert.strictEqual(missing.data.characters[0].valid, 0);
    assert.strictEqual(missing.data.characters[0].failed, 1);
    assert.match(missing.data.characters[0].failures[0].reason, /not in the project/);
  });
}

/* ── 6. contiguous build ────────────────────────────────────────────── */
console.log('\nContiguous build');
{
  const project = makeProject();
  buildSourceSequence(project);
  const ctx = loadHost(project);
  const scan = invoke(ctx, 'scanSequence', { sequenceId: 'src', videoTrackIndex: 0, mode: 'clips' });
  const cuts = scan.data.cuts;
  const media = mediaFromBin(project.rootItem, 'STEPS.mov');

  const res = invoke(ctx, 'buildCharacter', {
    sourceSequenceId: 'src',
    character: 'Lilith',
    cuts,
    options: {
      rootBinName: 'Character Scenepacks', perCharBin: true, namePattern: '{character}',
      existingPolicy: 'reuse', placement: 'contiguous', audioMode: 'none',
      handles: { enabled: false, frames: 0 }
    }
  });

  ok('creates the character bin and sequence', () => {
    assert.strictEqual(res.ok, true, res.error);
    assert.strictEqual(res.data.binPath, 'Character Scenepacks / Lilith');
    assert.strictEqual(res.data.sequenceName, 'Lilith');
    assert.strictEqual(res.data.created, true);
    assert.strictEqual(res.data.inserted, 3);
    assert.strictEqual(res.data.skipped, 0);
  });
  ok('inserts back-to-back with zero gaps', () => {
    const sequence = project.sequences.find((s) => s.sequenceID === res.data.sequenceId);
    const clips = sequence.videoTracks[0]._clips;
    assert.deepStrictEqual(clips.map((c) => c.start.ticks), [0, f(17), f(17 + 15)]);
    assert.deepStrictEqual(clips.map((c) => c.end.ticks), [f(17), f(17 + 15), f(17 + 15 + 48)]);
  });
  ok('uses the requested media ranges', () => {
    const sequence = project.sequences.find((s) => s.sequenceID === res.data.sequenceId);
    const clips = sequence.videoTracks[0]._clips;
    assert.deepStrictEqual(clips.map((c) => c._insertedIn), [f(3), f(30), f(50)]);
    assert.deepStrictEqual(clips.map((c) => c._insertedOut), [f(20), f(45), f(98)]);
  });
  ok('leaves audio untouched in video-only mode', () => {
    const sequence = project.sequences.find((s) => s.sequenceID === res.data.sequenceId);
    assert.strictEqual(sequence.audioTracks[0]._clips.length, 0);
  });
  ok('restores the master clip source marks to their pre-build equivalent', () => {
    // getOutPoint() reports the media end for unmarked footage, so "no out mark"
    // and "out mark at the media end" are the same insertion range.
    assert.ok(media._in === null || media._in === 0, 'in mark left at ' + media._in);
    assert.ok(media._out === null || media._out === media.durationTicks,
      'out mark left at ' + media._out);
  });
  ok('opens the new sequence in the timeline', () => {
    assert.strictEqual(project.activeSequence.sequenceID, res.data.sequenceId);
  });
  ok('keeps an in point at tick 0 instead of clearing it', () => {
    // An untrimmed clip's in point is 0, which is a mark, not "no mark".
    media._in = 0;
    media._out = null;
    const again = invoke(ctx, 'buildCharacter', {
      sourceSequenceId: 'src', character: 'TickZero', cuts,
      options: {
        rootBinName: 'Character Scenepacks', perCharBin: true, namePattern: '{character}',
        existingPolicy: 'reuse', placement: 'contiguous', audioMode: 'none',
        handles: { enabled: false, frames: 0 }
      }
    });
    assert.strictEqual(again.ok, true, again.error);
    assert.strictEqual(media._in, 0, 'the in point at tick 0 was cleared');
  });
  ok('treats a negative source mark as unset, not as tick 0', () => {
    // ExtendScript reports an unset in/out point as -1 in some hosts; only
    // non-negative ticks are marks.
    media._in = -1;
    media._out = -1;
    const again = invoke(ctx, 'buildCharacter', {
      sourceSequenceId: 'src', character: 'NegativeMarks', cuts,
      options: {
        rootBinName: 'Character Scenepacks', perCharBin: true, namePattern: '{character}',
        existingPolicy: 'reuse', placement: 'contiguous', audioMode: 'none',
        handles: { enabled: false, frames: 0 }
      }
    });
    assert.strictEqual(again.ok, true, again.error);
    assert.strictEqual(media._in, null, 'the unset in point was written as a mark');
    assert.strictEqual(media._out, null, 'the unset out point was written as a mark');
  });
  ok('formats timestamps without ES5 Date#toISOString', () => {
    assert.match(vm.runInContext('spbIsoNow()', ctx),
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });
}

/* ── 7. handles, timecode placement, linked audio ───────────────────── */
console.log('\nHandles, timecode placement, audio');
{
  const project = makeProject();
  buildSourceSequence(project);
  const ctx = loadHost(project);
  const cuts = invoke(ctx, 'scanSequence', { sequenceId: 'src', videoTrackIndex: 0, mode: 'clips' }).data.cuts;

  const handled = invoke(ctx, 'buildCharacter', {
    sourceSequenceId: 'src', character: 'Handles', cuts,
    options: {
      rootBinName: 'Character Scenepacks', perCharBin: false, namePattern: '{character}',
      placement: 'contiguous', audioMode: 'none', handles: { enabled: true, frames: 5 }
    }
  });
  ok('applies clamped handles around each cut', () => {
    assert.strictEqual(handled.ok, true, handled.error);
    const sequence = project.sequences.find((s) => s.sequenceID === handled.data.sequenceId);
    const clips = sequence.videoTracks[0]._clips;
    assert.deepStrictEqual(clips.map((c) => c._insertedIn), [0, f(25), f(45)]);
    assert.deepStrictEqual(clips.map((c) => c._insertedOut), [f(25), f(50), f(100)]);
    assert.deepStrictEqual(clips.map((c) => c.start.ticks), [0, f(25), f(50)]);
    assert.strictEqual(handled.data.headClamps, 1);
    assert.strictEqual(handled.data.tailClamps, 1);
    assert.strictEqual(handled.data.binPath, 'Character Scenepacks');
  });

  const timed = invoke(ctx, 'buildCharacter', {
    sourceSequenceId: 'src', character: 'Timecode', cuts,
    options: {
      rootBinName: 'Character Scenepacks', perCharBin: true, namePattern: '{character}_TC',
      placement: 'timecode', audioMode: 'linked', handles: { enabled: false, frames: 0 }
    }
  });
  ok('keeps the original Main (Cut) positions in timecode mode', () => {
    assert.strictEqual(timed.ok, true, timed.error);
    const sequence = project.sequences.find((s) => s.sequenceID === timed.data.sequenceId);
    assert.deepStrictEqual(sequence.videoTracks[0]._clips.map((c) => c.start.ticks), [0, f(20), f(40)]);
    assert.strictEqual(sequence.name, 'Timecode_TC');
  });
  ok('adds linked audio in linked mode', () => {
    const sequence = project.sequences.find((s) => s.sequenceID === timed.data.sequenceId);
    assert.deepStrictEqual(sequence.audioTracks[0]._clips.map((c) => c.start.ticks), [0, f(20), f(40)]);
    assert.strictEqual(sequence.audioTracks[0]._clips.length, 3);
  });
}

/* ── 8. reuse / versioning / settings ───────────────────────────────── */
console.log('\nReuse, versioning, settings');
{
  const project = makeProject();
  buildSourceSequence(project);
  const ctx = loadHost(project);
  const cuts = invoke(ctx, 'scanSequence', { sequenceId: 'src', videoTrackIndex: 0, mode: 'clips' }).data.cuts;
  const options = {
    rootBinName: 'Character Scenepacks', perCharBin: true, namePattern: '{character}',
    existingPolicy: 'reuse', placement: 'contiguous', audioMode: 'none',
    handles: { enabled: false, frames: 0 }
  };

  const first = invoke(ctx, 'buildCharacter', { sourceSequenceId: 'src', character: 'Lilith', cuts, options });
  const second = invoke(ctx, 'buildCharacter', { sourceSequenceId: 'src', character: 'Lilith', cuts, options });
  ok('reuses and rebuilds an existing sequence without duplicating clips', () => {
    assert.strictEqual(second.ok, true, second.error);
    assert.strictEqual(second.data.reused, true);
    assert.notStrictEqual(second.data.sequenceId, first.data.sequenceId);
    assert.strictEqual(project.sequences.find((s) => s.sequenceID === first.data.sequenceId).videoTracks[0].clips.numItems, 3);
    const sequence = project.sequences.find((s) => s.sequenceID === second.data.sequenceId);
    assert.strictEqual(sequence.videoTracks[0]._clips.length, 3);
    assert.match(second.data.warnings.join(' '), /cleared 3 existing clip/);
  });
  ok('creates a versioned copy when asked', () => {
    const third = invoke(ctx, 'buildCharacter', {
      sourceSequenceId: 'src', character: 'Lilith', cuts,
      options: Object.assign({}, options, { existingPolicy: 'version' })
    });
    assert.strictEqual(third.data.sequenceName, 'Lilith (2)');
    assert.strictEqual(third.data.created, true);
  });
  ok('reports a frame-size mismatch instead of failing', () => {
    // Media is 4K and the host ignores setSettings: the build must still finish,
    // but say so.
    project._nextSequenceSettings = makeSettings(3840, 2160, FPS, 2);
    project._ignoreSetSettings = true;
    const mismatch = invoke(ctx, 'buildCharacter', {
      sourceSequenceId: 'src', character: 'Priscilla', cuts, options
    });
    assert.strictEqual(mismatch.ok, true, mismatch.error);
    assert.match(mismatch.data.warnings.join(' '), /width is 3840, Main \(Cut\) is 1920/);
  });
  ok('reports a frame-rate mismatch instead of falling back silently', () => {
    project._nextSequenceSettings = makeSettings(1920, 1080, 30, 2);
    project._ignoreSetSettings = true;
    const mismatch = invoke(ctx, 'buildCharacter', {
      sourceSequenceId: 'src', character: 'FpsMismatch', cuts, options
    });
    assert.strictEqual(mismatch.ok, true, mismatch.error);
    assert.match(mismatch.data.warnings.join(' '), /fps is 30, Main \(Cut\) is 24/);
  });
  ok('does not call an unread setting (0) a mismatch', () => {
    // A sequence made moments ago can report audioSampleRate 0 until its audio
    // is loaded; warning about that on every build is noise, not a finding.
    project._nextSequenceSettings = makeSettings(1920, 1080, FPS, 2);
    project._nextSequenceSettings.audioSampleRate = { ticks: 0, seconds: 0 };
    project._ignoreSetSettings = true;
    const zero = invoke(ctx, 'buildCharacter', {
      sourceSequenceId: 'src', character: 'ZeroRate', cuts, options
    });
    assert.strictEqual(zero.ok, true, zero.error);
    assert.doesNotMatch(zero.data.warnings.join(' '), /audioSampleRate is 0/);
  });
}

/* ── 9. error protocol ──────────────────────────────────────────────── */
console.log('\nProtocol');
{
  const ctx = loadHost(makeProject());
  ok('reports unknown commands', () => {
    const res = invoke(ctx, 'nope');
    assert.strictEqual(res.ok, false);
    assert.match(res.error, /Unknown command/);
  });
  ok('reports unreadable arguments', () => {
    const res = JSON.parse(ctx.$._scenepack.invoke('ping', '{broken'));
    assert.strictEqual(res.ok, false);
    assert.match(res.error, /Could not read the arguments/);
  });
  ok('builds nothing when no cut is supplied', () => {
    const res = JSON.parse(ctx.$._scenepack.invoke('buildCharacter', JSON.stringify({
      sourceSequenceId: 'missing', character: 'X', cuts: []
    })));
    assert.strictEqual(res.ok, false);
    assert.match(res.error, /no longer available/);
  });
}

/* ── 10. panel pure modules ─────────────────────────────────────────── */
console.log('\nPanel modules (timecode.js, state.js)');
{
  const store = {};
  const win = {
    localStorage: {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); }
    }
  };
  const sandbox = { window: win, JSON, Math, Date, String, Number, Object, Array, isFinite, parseInt, parseFloat };
  const context = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'extension/js/timecode.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'extension/js/state.js'), 'utf8'), context);
  const TC = win.TC;
  const S = win.SPBState;

  ok('converts ticks and frames to non-drop timecode', () => {
    assert.strictEqual(TC.framesToTimecode(0, 24), '00:00:00:00');
    assert.strictEqual(TC.framesToTimecode(24 * 3661 + 5, 24), '01:01:01:05');
    assert.strictEqual(TC.ticksToTimecode(f(3), 24), '00:00:00:03');
    assert.strictEqual(TC.framesToTicks(3, 24), f(3));
  });
  ok('handles drop-frame at 29.97', () => {
    assert.strictEqual(TC.framesToTimecode(1800, 29.97), '00:01:00;02');
    assert.strictEqual(TC.framesToTimecode(17982, 29.97), '00:10:00;00');
  });
  ok('parses timecode back to ticks', () => {
    assert.strictEqual(TC.timecodeToTicks('00:00:00:03', 24), f(3));
    assert.strictEqual(TC.timecodeToTicks('nonsense', 24), -1);
  });
  ok('round-trips drop-frame timecode', () => {
    assert.strictEqual(TC.timecodeToTicks('00:01:00;02', 29.97), TC.framesToTicks(1800, 29.97));
    assert.strictEqual(TC.timecodeToTicks('00:10:00;00', 29.97), TC.framesToTicks(17982, 29.97));
    assert.strictEqual(TC.framesToTimecode(TC.ticksToFrames(TC.timecodeToTicks('00:02:03;04', 29.97), 29.97), 29.97), '00:02:03;04');
  });
  ok('formats human durations without a 60-second remainder', () => {
    assert.strictEqual(TC.humanDuration(TC.TICKS_PER_SECOND * 119.7), '2:00');
    assert.strictEqual(TC.humanDuration(TC.TICKS_PER_SECOND * 61.2), '1:01');
    assert.strictEqual(TC.humanDuration(TC.TICKS_PER_SECOND * 3.2), '3.2s');
  });
  ok('expands the same naming tokens as the host', () => {
    assert.strictEqual(S.formatSequenceName('{character}', { character: 'Lilith' }), 'Lilith');
    assert.strictEqual(S.formatSequenceName('{character}_v{index}', { character: 'Lilith', index: 2 }), 'Lilith_v2');
    assert.strictEqual(S.sanitizeName('Lilith/V2'), 'Lilith-V2');
  });
  ok('de-duplicates the roster and sorts it', () => {
    const names = S.effectiveCharacters(['Lilith', 'lilith', 'Priscilla'], { 1: ['Cinderella'] });
    // Array.from() normalises the vm realm's array prototype before comparing.
    assert.deepStrictEqual(Array.from(names), ['Cinderella', 'Lilith', 'Priscilla']);
  });
  ok('plans names that overlap object properties', () => {
    const names = ['constructor', 'toString', '__proto__'];
    const plan = S.buildPlan([{ index: 1 }], { 1: names });
    assert.deepStrictEqual(Array.from(plan, (row) => row.character).sort(), names.slice().sort());
    assert.strictEqual(S.effectiveCharacters(names, {}).length, names.length);
  });
  ok('builds one ordered plan per character', () => {
    const cuts = [{ index: 1, start: 0 }, { index: 2, start: f(20) }];
    const plan = S.buildPlan(cuts, { 1: ['B', 'A'], 2: ['B'] });
    assert.deepStrictEqual(Array.from(plan, (p) => p.character), ['A', 'B']);
    assert.deepStrictEqual(Array.from(plan[1].cuts, (c) => c.index), [1, 2]);
  });
  ok('persists settings through localStorage', () => {
    const saved = S.defaults();
    saved.rootBinName = 'Custom Packs';
    saved.handlesEnabled = true;
    S.save(saved);
    const loaded = S.load();
    assert.strictEqual(loaded.rootBinName, 'Custom Packs');
    assert.strictEqual(loaded.handlesEnabled, true);
  });
  ok('repairs a corrupt characters value instead of trusting it', () => {
    store[S.STORAGE_KEY] = JSON.stringify({ characters: 'not-an-array' });
    assert.deepStrictEqual(Array.from(S.load().characters), []);
    store[S.STORAGE_KEY] = JSON.stringify({ characters: ['Lilith', 7, null] });
    assert.deepStrictEqual(Array.from(S.load().characters), ['Lilith']);
  });
  ok('restores marker characters only where the panel has none', () => {
    const cuts = [
      { index: 1, markerCharacters: ['Lilith'] },
      { index: 2, markerCharacters: ['Lilith', 'Cinderella'] },
      { index: 3, markerCharacters: [] }
    ];
    const res = S.restoreFromMarkers({ 2: ['Priscilla'] }, cuts);
    assert.strictEqual(res.restored, 1);
    assert.deepStrictEqual(Array.from(res.assignments[1]), ['Lilith']);
    assert.deepStrictEqual(Array.from(res.assignments[2]), ['Priscilla']);
    assert.strictEqual(res.assignments[3], undefined);
  });
  ok('leaves assignments untouched when no cut carries markers', () => {
    const res = S.restoreFromMarkers({ 1: ['Lilith'] }, [{ index: 1 }, { index: 2 }]);
    assert.strictEqual(res.restored, 0);
    assert.deepStrictEqual(Array.from(res.assignments[1]), ['Lilith']);
    assert.deepStrictEqual(Object.keys(res.assignments), ['1']);
  });
  ok('fingerprints the cut list so a stale session is not reused', () => {
    const a = S.fingerprintCuts([{ start: 0 }, { start: 100 }], 24);
    assert.strictEqual(a, S.fingerprintCuts([{ start: 0 }, { start: 100 }], 24));
    assert.notStrictEqual(a, S.fingerprintCuts([{ start: 0 }, { start: 101 }], 24));
    assert.notStrictEqual(a, S.fingerprintCuts([{ start: 0 }, { start: 100 }], 25));
    assert.notStrictEqual(a, S.fingerprintCuts([{ start: 0 }], 24));
  });
  ok('orders prereleases numerically, not as text', () => {
    // rc.10 is newer than rc.9; a string compare says the opposite.
    assert.strictEqual(S.compareVersions('2.0.1-rc.10', '2.0.1-rc.9'), 1);
    assert.strictEqual(S.compareVersions('2.0.1-rc.9', '2.0.1-rc.10'), -1);
    assert.strictEqual(S.compareVersions('2.0.1-rc.2', '2.0.1-rc.10'), -1);
    assert.strictEqual(S.compareVersions('2.0.1-rc.1', '2.0.1'), -1);
    assert.strictEqual(S.compareVersions('2.0.1', '2.0.1-rc.1'), 1);
    assert.strictEqual(S.compareVersions('2.0.1-alpha', '2.0.1-beta'), -1);
    assert.strictEqual(S.compareVersions('2.0.1-rc', '2.0.1-rc.1'), -1);
    assert.strictEqual(S.compareVersions('2.0.1-rc.1', '2.0.1-rc.1'), 0);
    assert.strictEqual(S.compareVersions('v3.0.0', '3.0.0'), 0);
    assert.strictEqual(S.compareVersions('3.0.0', '2.9.9'), 1);
    assert.strictEqual(S.compareVersions('nope', '3.0.0'), 0);
  });

  ok('round-trips an assignment session and rejects a mismatch', () => {
    S.saveSession('seq-1', 'fp', { 1: ['Lilith'], 2: ['Lilith', 'Cinderella'], 3: [] });
    const hit = S.loadSession('seq-1', 'fp');
    assert.deepStrictEqual(Array.from(hit.assignments[2]), ['Lilith', 'Cinderella']);
    assert.deepStrictEqual(Array.from(hit.assignments[3]), []);
    assert.strictEqual(S.loadSession('seq-1', 'other'), null);
    assert.strictEqual(S.loadSession('seq-2', 'fp'), null);
    S.saveSession('seq-1', 'fp', {});
    assert.deepStrictEqual(Object.keys(S.loadSession('seq-1', 'fp').assignments), []);
  });
  ok('rejects character names Premiere cannot use as a bin name', () => {
    const bad = [
      ['', 'empty'], ['   ', 'empty'], ['Lilith/V2', 'cannot use'], ['a:b', 'cannot use'],
      ['Lilith.', 'dot or a space'], ['CON', 'device name'], ['nul', 'device name'],
      ['x'.repeat(S.NAME_MAX + 1), 'longer than']
    ];
    bad.forEach(([name, expected]) => {
      const res = S.validateCharacterName(name);
      assert.strictEqual(res.ok, false, name + ' should have been rejected');
      assert.match(res.issue, new RegExp(expected), name + ': ' + res.issue);
    });
  });
  ok('accepts normal names, dots inside a name and non-ASCII', () => {
    ['Lilith', 'Mr. Robot', 'Zoë', 'Priscilla 2', 'a'.repeat(S.NAME_MAX)].forEach((name) => {
      const res = S.validateCharacterName(name);
      assert.strictEqual(res.ok, true, name + ': ' + res.issue);
    });
    assert.strictEqual(S.validateCharacterName('  Lilith  ').name, 'Lilith');
    assert.strictEqual(S.validateCharacterName('Char / One').name, 'Char - One');
  });
  ok('lists every unusable name in a roster', () => {
    const issues = S.characterNameIssues(['Lilith', 'CON', '', 'ok']);
    assert.strictEqual(issues.length, 2);
    assert.strictEqual(issues[0].name, 'CON');
  });
  ok('merges settings stored on a sequence without inventing values', () => {
    const base = S.defaults();
    const merged = S.mergeSettings(base, {
      namePattern: '{character}_{date}',
      handlesEnabled: 'yes',           // wrong type, ignored
      incrementalRebuild: true,
      unknownSetting: 42,              // unknown key, ignored
      characters: ['Lilith', 7, '', 'Cinderella']
    });
    assert.strictEqual(merged.namePattern, '{character}_{date}');
    assert.strictEqual(merged.handlesEnabled, false);
    assert.strictEqual(merged.incrementalRebuild, true);
    assert.strictEqual(merged.unknownSetting, undefined);
    assert.deepStrictEqual(Array.from(merged.characters), ['Lilith', 'Cinderella']);
    assert.deepStrictEqual(Array.from(S.mergeSettings(base, null).characters), []);
  });
  ok('keeps a session per sequence instead of overwriting', () => {
    S.saveSession('seq-A', 'fpA', { 1: ['Lilith'] });
    S.saveSession('seq-B', 'fpB', { 1: ['Cinderella'] });
    assert.deepStrictEqual(Array.from(S.loadSession('seq-A', 'fpA').assignments[1]), ['Lilith']);
    assert.deepStrictEqual(Array.from(S.loadSession('seq-B', 'fpB').assignments[1]), ['Cinderella']);
    S.clearSession('seq-A');
    assert.strictEqual(S.loadSession('seq-A', 'fpA'), null);
    assert.deepStrictEqual(Array.from(S.loadSession('seq-B', 'fpB').assignments[1]), ['Cinderella']);
  });
}

/* ── 11. CEP shim ────────────────────────────────────────────────────── */
console.log('\nCEP shim');
{
  let seenScript = null;
  let callbackType = null;
  let captured = null;
  const fakeWindow = {
    __adobe_cep__: {
      evalScript(script, callback) {
        seenScript = script;
        callbackType = typeof callback;
        captured = callback;
      },
      getSystemPath(kind) {
        return kind === 'win'
          ? 'file:///C:/Users/A%20B/extension'
          : 'file:///Users/A%20B/extension';
      }
    }
  };
  const sandbox = { window: fakeWindow, setTimeout, String, Object, JSON, parseInt, isFinite, decodeURI };
  const context = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'extension/lib/csinterface-lite.js'), 'utf8'), context);
  const cs = new fakeWindow.CSInterface();

  ok('passes a real callback function to CEP evalScript', () => {
    let result = null;
    cs.evalScript('app.version', (value) => { result = value; });
    assert.strictEqual(seenScript, 'app.version');
    assert.strictEqual(callbackType, 'function');
    assert.strictEqual(typeof captured, 'function');
    captured('24.6.0');
    assert.strictEqual(result, '24.6.0');
  });

  ok('turns CEP file URLs into OS paths for ExtendScript', () => {
    assert.strictEqual(cs.getSystemPath('win'), 'C:/Users/A B/extension');
    assert.strictEqual(cs.getSystemPath('mac'), '/Users/A B/extension');
  });
}

/* ── 12. marker write-back ──────────────────────────────────────────── */
console.log('\nMarker write-back');
{
  const project = makeProject();
  const source = buildSourceSequence(project);
  const ctx = loadHost(project);
  const cuts = invoke(ctx, 'scanSequence', { sequenceId: 'src', videoTrackIndex: 0, mode: 'clips' }).data.cuts;
  const payload = cuts.map((c) => ({
    index: c.index,
    start: c.start,
    end: c.end,
    clipName: c.clipName,
    characters: c.index === 1 ? ['Lilith'] : c.index === 2 ? ['Lilith', 'Cinderella'] : []
  }));

  const first = invoke(ctx, 'writeMarkers', { sequenceId: 'src', cuts: payload, markUnlabelled: false });
  ok('writes one marker per assigned cut, named after its characters', () => {
    assert.strictEqual(first.ok, true, first.error);
    assert.strictEqual(first.data.written, 2);
    assert.strictEqual(first.data.totalMarkers, 2);
    assert.deepStrictEqual(ownMarkerNames(source), ['Char: Lilith', 'Char: Lilith, Cinderella']);
  });
  ok('places markers at the cut starts and describes the range', () => {
    const marker = source.markers._list[1];
    assert.strictEqual(marker.start.ticks, f(20));
    assert.match(marker.comments, /Cut #2 \| 00:00:00:20 -> 00:00:01:11 \| STEPS/);
    assert.match(marker.comments, /Characters: Lilith, Cinderella/);
  });
  ok('re-running the sync changes nothing', () => {
    const again = invoke(ctx, 'writeMarkers', { sequenceId: 'src', cuts: payload, markUnlabelled: false });
    assert.strictEqual(again.data.written, 0);
    assert.strictEqual(again.data.updated, 0);
    assert.strictEqual(again.data.unchanged, 2);
    assert.strictEqual(ownMarkerCount(source), 2);
  });
  ok('renames in place when a cut is reassigned', () => {
    const next = payload.map((c) => (c.index === 1
      ? Object.assign({}, c, { characters: ['Cinderella'] })
      : c));
    const res = invoke(ctx, 'writeMarkers', { sequenceId: 'src', cuts: next, markUnlabelled: false });
    assert.strictEqual(res.data.written, 0);
    assert.strictEqual(res.data.updated, 1);
    assert.strictEqual(ownMarkerCount(source), 2);
    assert.ok(ownMarkerNames(source).indexOf('Char: Cinderella') >= 0);
  });
  ok('clears the marker of a cut that lost its characters', () => {
    const next = payload.map((c) => Object.assign({}, c, { characters: [] }));
    const res = invoke(ctx, 'writeMarkers', { sequenceId: 'src', cuts: next, markUnlabelled: false });
    assert.strictEqual(res.data.cleared, 2);
    assert.strictEqual(ownMarkerCount(source), 0);
  });
  ok('never touches markers written by other tools', () => {
    source.markers.createMarker(f(40) / TPS).name = 'Scene 3';
    const res = invoke(ctx, 'clearMarkers', { sequenceId: 'src' });
    assert.strictEqual(res.data.found, 0);
    assert.strictEqual(res.data.removed, 0);
    assert.deepStrictEqual(ownMarkerNames(source), ['Scene 3']);
  });
  ok('honours a custom prefix for write and clear', () => {
    const res = invoke(ctx, 'writeMarkers', { sequenceId: 'src', prefix: 'SPB ', cuts: payload, markUnlabelled: false });
    assert.strictEqual(res.data.written, 2);
    assert.strictEqual(res.data.prefix, 'SPB ');
    const cleared = invoke(ctx, 'clearMarkers', { sequenceId: 'src', prefix: 'SPB ' });
    assert.strictEqual(cleared.data.removed, 2);
    assert.deepStrictEqual(ownMarkerNames(source), ['Scene 3']);
  });
  ok('add mode writes a second marker instead of syncing', () => {
    const res = invoke(ctx, 'writeMarkers', {
      sequenceId: 'src', mode: 'add', markUnlabelled: false, cuts: payload.slice(0, 1)
    });
    assert.strictEqual(res.data.written, 1);
    const twice = invoke(ctx, 'writeMarkers', {
      sequenceId: 'src', mode: 'add', markUnlabelled: false, cuts: payload.slice(0, 1)
    });
    assert.strictEqual(twice.data.written, 1);
    assert.strictEqual(ownMarkerCount(source), 3);
  });
  ok('fails clearly without a sequence', () => {
    const bad = invoke(ctx, 'writeMarkers', { sequenceId: 'nope', cuts: payload });
    assert.strictEqual(bad.ok, false);
    assert.match(bad.error, /No Main \(Cut\) sequence/);
  });
}

/* ── 13. marker read-back on scan ───────────────────────────────────── */
console.log('\nMarker read-back');
{
  const project = makeProject();
  const source = buildSourceSequence(project);
  // One orphan of ours, and a marker from another tool.
  source.markers.createMarker(f(95) / TPS).name = 'Char: Nobody';
  source.markers.createMarker(f(60) / TPS).name = 'Scene 2';
  const ctx = loadHost(project);
  const cuts = invoke(ctx, 'scanSequence', { sequenceId: 'src', videoTrackIndex: 0, mode: 'clips' }).data.cuts;

  invoke(ctx, 'writeMarkers', {
    sequenceId: 'src',
    cuts: [
      { index: 1, start: cuts[0].start, end: cuts[0].end, clipName: cuts[0].clipName, characters: ['Lilith'] },
      { index: 2, start: cuts[1].start, end: cuts[1].end, clipName: cuts[1].clipName, characters: ['Lilith', 'Cinderella'] }
    ]
  });

  const res = invoke(ctx, 'scanSequence', { sequenceId: 'src', videoTrackIndex: 0, mode: 'clips' });
  ok('attaches the marker characters to each cut', () => {
    assert.strictEqual(res.ok, true, res.error);
    assert.deepStrictEqual(Array.from(res.data.cuts[0].markerCharacters), ['Lilith']);
    assert.deepStrictEqual(Array.from(res.data.cuts[1].markerCharacters), ['Lilith', 'Cinderella']);
    assert.deepStrictEqual(Array.from(res.data.cuts[2].markerCharacters), []);
  });
  ok('reports what it read and what did not line up with a cut', () => {
    assert.strictEqual(res.data.markers.prefix, 'Char: ');
    assert.strictEqual(res.data.markers.found, 3);
    assert.strictEqual(res.data.markers.applied, 2);
    assert.strictEqual(res.data.markers.orphaned, 1);
    assert.match(res.data.warnings.join(' '), /1 marker\(s\) with the prefix/);
  });
  ok('ignores markers under a different prefix', () => {
    const other = invoke(ctx, 'scanSequence', {
      sequenceId: 'src', videoTrackIndex: 0, mode: 'clips', prefix: 'SPB '
    });
    assert.strictEqual(other.data.markers.found, 0);
    assert.strictEqual(other.data.cuts[0].markerCharacters, undefined);
  });
  ok('parses marker names, including the (unassigned) placeholder', () => {
    assert.deepStrictEqual(Array.from(ctx.spbMarkerCharacters('Char: Lilith, Cinderella', 'Char: ')), ['Lilith', 'Cinderella']);
    assert.deepStrictEqual(Array.from(ctx.spbMarkerCharacters('Char: (unassigned)', 'Char: ')), []);
    assert.deepStrictEqual(Array.from(ctx.spbMarkerCharacters('Char: Lilith, , Lilith', 'Char: ')), ['Lilith']);
    assert.deepStrictEqual(Array.from(ctx.spbMarkerCharacters('Scene 3', 'Char: ')), []);
  });
  ok('survives a marker scan with no markers at all', () => {
    const plain = makeProject();
    buildSourceSequence(plain);
    const clean = loadHost(plain);
    const out = invoke(clean, 'scanSequence', { sequenceId: 'src', videoTrackIndex: 0, mode: 'clips' });
    assert.strictEqual(out.ok, true, out.error);
    assert.strictEqual(out.data.markers.found, 0);
    assert.strictEqual(out.data.markers.applied, 0);
    assert.strictEqual(out.data.cuts[0].markerCharacters, undefined);
  });
}

/* ── 14. self-test and safety rails ──────────────────────────────────── */
console.log('\nSelf-test and safety rails');
{
  const project = makeProject();
  buildSourceSequence(project);
  const ctx = loadHost(project);

  const res = invoke(ctx, 'selfTest', { sequenceId: 'src', videoTrackIndex: 0 });
  ok('self-test passes every check against a working host', () => {
    assert.strictEqual(res.ok, true, res.error);
    const failures = res.data.checks.filter((c) => !c.ok).map((c) => c.name + ': ' + c.detail);
    assert.strictEqual(res.data.failed, 0, failures.join(' | '));
    assert.strictEqual(res.data.allPassed, true);
    assert.ok(res.data.passed >= 6, 'only ' + res.data.passed + ' checks ran');
    // The record-size probe must report what the host actually kept.
    assert.strictEqual(res.data.markerCommentChars, 16000);
    assert.ok(res.data.checks.some((c) => c.name.indexOf('record size probe') >= 0));
  });
  ok('self-test deletes the bin and sequence it created', () => {
    assert.strictEqual(res.data.cleaned, true);
    assert.deepStrictEqual(Array.from(project.rootItem._children, (b) => b.name), ['STEPS.mov']);
    assert.ok(!project.sequences.some((s) => s.name === 'SPB Self Test'));
    assert.strictEqual(project.activeSequence.sequenceID, 'src');
  });
  ok('self-test reports a missing sequence instead of throwing', () => {
    const bad = invoke(ctx, 'selfTest', { sequenceId: 'nope' });
    assert.strictEqual(bad.ok, true);
    assert.strictEqual(bad.data.allPassed, false);
    assert.match(bad.data.checks.find((c) => !c.ok).detail, /No sequence/);
  });
}

/* ── 15. scene-safe handles and rebuild preview ─────────────────────── */
console.log('\nScene-safe handles');
{
  // Two cuts that are contiguous on the timeline AND in the media, so a
  // 10-frame handle would otherwise reach into the neighbouring shot.
  const project = makeProject();
  buildSourceSequence(project, {
    clips: [
      { start: 0, frames: 17, in: 0, out: 17, audio: false },
      { start: f(17), frames: 18, in: 17, out: 35, audio: false }
    ]
  });
  const ctx = loadHost(project);
  const cuts = invoke(ctx, 'scanSequence', { sequenceId: 'src', videoTrackIndex: 0, mode: 'clips' }).data.cuts;
  const base = {
    rootBinName: 'Character Scenepacks', perCharBin: false, namePattern: '{character}',
    existingPolicy: 'reuse', placement: 'contiguous', audioMode: 'none'
  };

  const safe = invoke(ctx, 'buildCharacter', {
    sourceSequenceId: 'src', character: 'Safe', cuts,
    options: Object.assign({}, base, { handles: { enabled: true, frames: 10, sceneSafe: true } })
  });
  ok('stops handles at the neighbouring cut', () => {
    assert.strictEqual(safe.ok, true, safe.error);
    const sequence = project.sequences.find((s) => s.sequenceID === safe.data.sequenceId);
    const clips = sequence.videoTracks[0]._clips;
    assert.deepStrictEqual(clips.map((c) => c._insertedIn), [0, f(17)]);
    assert.deepStrictEqual(clips.map((c) => c._insertedOut), [f(17), f(45)]);
    assert.strictEqual(safe.data.sceneClamps, 2);
    assert.match(safe.data.warnings.join(' '), /stopped at the shot boundary/);
  });

  const unsafe = invoke(ctx, 'buildCharacter', {
    sourceSequenceId: 'src', character: 'Unsafe', cuts,
    options: Object.assign({}, base, { handles: { enabled: true, frames: 10, sceneSafe: false } })
  });
  ok('sceneSafe:false keeps the old media-only clamp', () => {
    assert.strictEqual(unsafe.ok, true, unsafe.error);
    const sequence = project.sequences.find((s) => s.sequenceID === unsafe.data.sequenceId);
    const clips = sequence.videoTracks[0]._clips;
    assert.deepStrictEqual(clips.map((c) => c._insertedIn), [0, f(7)]);
    assert.deepStrictEqual(clips.map((c) => c._insertedOut), [f(27), f(45)]);
    assert.strictEqual(unsafe.data.sceneClamps, 0);
  });

  ok('validation reports what a rebuild would empty', () => {
    const before = invoke(ctx, 'validateJob', {
      sourceSequenceId: 'src', characters: [{ character: 'Later', cuts }], options: base, videoTrackIndex: 0
    });
    assert.strictEqual(before.data.characters[0].exists, false);
    assert.strictEqual(before.data.characters[0].existingClips, 0);

    invoke(ctx, 'buildCharacter', {
      sourceSequenceId: 'src', character: 'Later', cuts,
      options: Object.assign({}, base, { handles: { enabled: false, frames: 0 } })
    });
    const after = invoke(ctx, 'validateJob', {
      sourceSequenceId: 'src', characters: [{ character: 'Later', cuts }], options: base, videoTrackIndex: 0
    });
    assert.strictEqual(after.data.characters[0].exists, true);
    assert.strictEqual(after.data.characters[0].existingClips, 2);
    assert.strictEqual(after.data.characters[0].exists && before.data.characters[0].exists, false);
  });
}

/* ── 16. documented delete + colour APIs ────────────────────────────── */
console.log('\nDocumented project/marker APIs');
{
  const project = makeProject();
  const source = buildSourceSequence(project);
  const ctx = loadHost(project);
  const cuts = invoke(ctx, 'scanSequence', { sequenceId: 'src', videoTrackIndex: 0, mode: 'clips' }).data.cuts;

  ok('the stub models deleteSequence/deleteBin instead of ProjectItem.delete()', () => {
    assert.strictEqual(typeof project.deleteSequence, 'function');
    assert.strictEqual(typeof project.rootItem.deleteBin, 'function');
    assert.strictEqual(project.rootItem.delete, undefined);
    assert.strictEqual(project.rootItem.children[0].delete, undefined);
  });
  ok('self-test cleanup removes the bin through deleteBin()', () => {
    const before = project.rootItem._children.length;
    const res = invoke(ctx, 'selfTest', { sequenceId: 'src', videoTrackIndex: 0 });
    assert.strictEqual(res.data.allPassed, true, JSON.stringify(res.data.checks.filter((c) => !c.ok)));
    assert.strictEqual(res.data.cleaned, true);
    assert.strictEqual(project.rootItem._children.length, before);
    assert.deepStrictEqual(Array.from(project.rootItem._children, (c) => c.name), ['STEPS.mov']);
  });
  ok('passes colorIndex and the marker index to setColorByIndex', () => {
    const payload = [{ index: 1, start: cuts[0].start, end: cuts[0].end, clipName: cuts[0].clipName, characters: ['Lilith'] }];
    const res = invoke(ctx, 'writeMarkers', { sequenceId: 'src', colorIndex: 3, mode: 'add', cuts: payload });
    assert.strictEqual(res.ok, true, res.error);
    const marker = source.markers._list.find((m) => m.name === 'Char: Lilith');
    const at = source.markers._list.indexOf(marker);
    assert.deepStrictEqual(Array.from(marker._colorArgs), [3, at]);
  });
}

/* ── 17. playhead sync ──────────────────────────────────────────────── */
console.log('\nPlayhead sync');
{
  const project = makeProject();
  const source = buildSourceSequence(project);
  const ctx = loadHost(project);
  project.activeSequence = source;

  const moved = invoke(ctx, 'seekSequence', { sequenceId: 'src', ticks: f(20) });
  ok('moves the playhead of the active sequence', () => {
    assert.strictEqual(moved.ok, true, moved.error);
    assert.strictEqual(moved.data.moved, true);
    assert.strictEqual(moved.data.active, true);
    assert.strictEqual(moved.data.targetTicks, f(20));
    assert.strictEqual(source._playerPosition, f(20));
  });

  project.activeSequence = null;
  const inactive = invoke(ctx, 'seekSequence', { sequenceId: 'src', ticks: f(40) });
  ok('does not pretend to move when another sequence is active', () => {
    assert.strictEqual(inactive.data.moved, false);
    assert.strictEqual(inactive.data.active, false);
    assert.match(inactive.data.reason, /not the one open in the Timeline/);
    assert.strictEqual(source._playerPosition, f(20));
  });

  ok('fails clearly for a sequence that no longer exists', () => {
    const bad = invoke(ctx, 'seekSequence', { sequenceId: 'gone', ticks: 0 });
    assert.strictEqual(bad.ok, false);
    assert.match(bad.error, /No Main \(Cut\) sequence/);
  });
}

/* ── 18. Timeline selection ──────────────────────────────────────────── */
console.log('\nTimeline selection');
{
  const project = makeProject();
  const source = buildSourceSequence(project);
  const ctx = loadHost(project);
  project.activeSequence = source;
  const clips = source.videoTracks[0]._clips;
  source._selected = [clips[1]];

  const one = invoke(ctx, 'getSelection', { sequenceId: 'src' });
  ok('returns the selected clips with track and range', () => {
    assert.strictEqual(one.ok, true, one.error);
    assert.strictEqual(one.data.active, true);
    assert.strictEqual(one.data.count, 1);
    assert.strictEqual(one.data.selected[0].track, 'V1');
    assert.strictEqual(one.data.selected[0].start, f(20));
    assert.strictEqual(one.data.selected[0].end, f(35));
    assert.strictEqual(one.data.selected[0].inPoint, f(30));
  });

  source._selected = [];
  const none = invoke(ctx, 'getSelection', { sequenceId: 'src' });
  ok('explains an empty Timeline selection', () => {
    assert.strictEqual(none.data.count, 0);
    assert.match(none.data.reason, /No clips are selected/);
  });

  project.activeSequence = null;
  const inactive = invoke(ctx, 'getSelection', { sequenceId: 'src' });
  ok('refuses to read another sequence\'s selection', () => {
    assert.strictEqual(inactive.data.active, false);
    assert.strictEqual(inactive.data.count, 0);
    assert.match(inactive.data.reason, /not the one open in the Timeline/);
  });

  ok('fails clearly without the sequence', () => {
    const bad = invoke(ctx, 'getSelection', { sequenceId: 'gone' });
    assert.strictEqual(bad.ok, false);
    assert.match(bad.error, /No Main \(Cut\) sequence/);
  });
}

/* ── 19. previous-build backup ───────────────────────────────────────── */
console.log('\nPrevious build backup');
{
  const project = makeProject();
  buildSourceSequence(project);
  const ctx = loadHost(project);
  const cuts = invoke(ctx, 'scanSequence', { sequenceId: 'src', videoTrackIndex: 0, mode: 'clips' }).data.cuts;
  const base = {
    rootBinName: 'Character Scenepacks', perCharBin: true, namePattern: '{character}',
    existingPolicy: 'reuse', placement: 'contiguous', audioMode: 'none',
    handles: { enabled: false, frames: 0 }
  };

  invoke(ctx, 'buildCharacter', { sourceSequenceId: 'src', character: 'Lilith', cuts, options: base });
  const rebuilt = invoke(ctx, 'buildCharacter', {
    sourceSequenceId: 'src', character: 'Lilith', cuts,
    options: Object.assign({}, base, { keepPreviousBuild: true })
  });

  ok('clones the previous build before clearing it', () => {
    assert.strictEqual(rebuilt.ok, true, rebuilt.error);
    assert.ok(rebuilt.data.backup, 'no backup was reported');
    assert.match(rebuilt.data.backup.path, /^Character Scenepacks \/ _Previous builds \/ Lilith \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    assert.match(rebuilt.data.warnings.join(' '), /Previous build copied/);
  });

  ok('the copy keeps the clips the rebuild removed', () => {
    const root = project.rootItem._children.find((b) => b.name === 'Character Scenepacks');
    const dir = root._children.find((b) => b.name === '_Previous builds');
    assert.ok(dir, '_Previous builds bin missing');
    assert.strictEqual(dir._children.length, 1);
    const copyName = dir._children[0].name;
    assert.strictEqual(copyName, rebuilt.data.backup.name);
    const copy = project.sequences.find((s) => s.name === copyName);
    assert.ok(copy, 'the cloned sequence is not in the project');
    assert.strictEqual(copy.videoTracks[0]._clips.length, 3);
  });
  ok('keeps _Previous builds bounded instead of growing for ever', () => {
    for (let i = 0; i < 6; i++) {
      invoke(ctx, 'buildCharacter', {
        sourceSequenceId: 'src', character: 'Lilith', cuts,
        options: Object.assign({}, base, { keepPreviousBuild: true })
      });
    }
    const root = project.rootItem._children.find((b) => b.name === 'Character Scenepacks');
    const dir = root._children.find((b) => b.name === '_Previous builds');
    assert.strictEqual(dir._children.length, 5, 'the bin holds ' + dir._children.length + ' copies');
  });

  ok('the rebuilt sequence is still complete', () => {
    const rebuiltSeq = project.sequences.find((s) => s.sequenceID === rebuilt.data.sequenceId);
    assert.strictEqual(rebuiltSeq.videoTracks[0]._clips.length, 3);
  });

  ok('no copy is made unless it is requested', () => {
    const plain = invoke(ctx, 'buildCharacter', {
      sourceSequenceId: 'src', character: 'Lilith', cuts, options: base
    });
    assert.strictEqual(plain.data.backup, null);
  });
}

/* ── 20. source audit ───────────────────────────────────────────────── */
console.log('\nSource audit');
{
  const project = makeProject();
  const seq = makeSequence('AUDIT', 'audit', makeSettings(1920, 1080, FPS, 2));
  seq._ownerSequences = project._sequences;
  project.sequences.push(seq);
  const media = makeMedia('M.mov', '/media/M.mov', 'node-a', 100);
  project.rootItem.children.push(media);
  const offline = makeMedia('OFF.mov', '/media/OFF.mov', 'node-off', 100);
  offline.offline = true;
  project.rootItem.children.push(offline);
  const add = (startFrames, lenFrames, inF, outF, item) => {
    seq.videoTracks[0]._clips.push({
      start: { ticks: f(startFrames) },
      end: { ticks: f(startFrames + lenFrames) },
      inPoint: { ticks: f(inF) },
      outPoint: { ticks: f(outF) },
      projectItem: item,
      name: item.name,
      markers: collection([])
    });
  };
  add(0, 17, 3, 20, media);       // 1
  add(20, 15, 30, 45, media);     // 2 — gap before, range 30–45
  add(40, 15, 30, 45, media);     // 3 — gap before, duplicate range of 2
  add(50, 20, 30, 45, media);     // 4 — overlaps 3, duplicate range, duration mismatch
  add(60, 2, 0, 2, media);        // 5 — overlaps 4, shorter than 6 frames
  add(70, 10, 0, 50, media);      // 6 — gap before, duration mismatch (speed/still)
  add(90, 10, 0, 10, offline);    // 7 — gap before, offline

  const ctx = loadHost(project);
  const res = invoke(ctx, 'auditSource', { sequenceId: 'audit', videoTrackIndex: 0 });

  ok('reports every class of source problem', () => {
    assert.strictEqual(res.ok, true, res.error);
    assert.strictEqual(res.data.cutCount, 7);
    assert.strictEqual(res.data.clean, false);
    assert.deepStrictEqual(
      JSON.parse(JSON.stringify(res.data.counts)),
      { gap: 4, overlap: 2, duplicate: 2, short: 1, offline: 1, mismatch: 2, nested: 0 }
    );
    const types = res.data.issues.map((i) => i.type);
    ['gap', 'overlap', 'duplicate', 'short', 'offline', 'mismatch'].forEach((type) => {
      assert.ok(types.indexOf(type) >= 0, type + ' was not reported');
    });
  });

  ok('names the cut and explains each issue', () => {
    const gap = res.data.issues.find((i) => i.type === 'gap');
    assert.strictEqual(gap.index, 2);
    assert.match(gap.detail, /Gap of 3 frame/);
    const duplicate = res.data.issues.find((i) => i.type === 'duplicate');
    assert.match(duplicate.detail, /Same media range as cut #2/);
    const offlineIssue = res.data.issues.find((i) => i.type === 'offline');
    assert.strictEqual(offlineIssue.index, 7);
  });

  ok('leaves a clean, contiguous track alone', () => {
    const cleanProject = makeProject();
    // The default fixture has 3-frame gaps by design, so use a contiguous one.
    buildSourceSequence(cleanProject, {
      clips: [
        { start: 0, frames: 17, in: 3, out: 20, audio: false },
        { start: f(17), frames: 15, in: 30, out: 45, audio: false }
      ]
    });
    const clean = loadHost(cleanProject);
    const out = invoke(clean, 'auditSource', { sequenceId: 'src', videoTrackIndex: 0 });
    assert.strictEqual(out.ok, true, out.error);
    assert.strictEqual(out.data.clean, true);
    assert.strictEqual(out.data.cutCount, 2);
    assert.deepStrictEqual(out.data.issues, []);
  });

  ok('honours a custom short-cut threshold', () => {
    const tight = invoke(ctx, 'auditSource', { sequenceId: 'audit', videoTrackIndex: 0, minFrames: 20 });
    assert.ok(tight.data.counts.short >= 3, 'minFrames was ignored: ' + tight.data.counts.short);
  });

  ok('flags a bin that differs only in case in version mode', () => {
    const clashing = makeProject();
    buildSourceSequence(clashing);
    const root = clashing.rootItem.createBin('Character Scenepacks');
    root.createBin('lilith');
    const host2 = loadHost(clashing);
    const cuts = invoke(host2, 'scanSequence', { sequenceId: 'src', videoTrackIndex: 0, mode: 'clips' }).data.cuts;
    const job = invoke(host2, 'validateJob', {
      sourceSequenceId: 'src',
      characters: [{ character: 'Lilith', cuts }],
      options: { rootBinName: 'Character Scenepacks', perCharBin: true, existingPolicy: 'version' }
    });
    assert.deepStrictEqual(Array.from(job.data.characters[0].binNameCollisions), ['lilith']);
  });
}

/* ── 21. post-build verification ────────────────────────────────────── */
console.log('\nPost-build verification');
{
  const project = makeProject();
  buildSourceSequence(project);
  const ctx = loadHost(project);
  const cuts = invoke(ctx, 'scanSequence', { sequenceId: 'src', videoTrackIndex: 0, mode: 'clips' }).data.cuts;
  const options = {
    rootBinName: 'Character Scenepacks', perCharBin: true, namePattern: '{character}',
    existingPolicy: 'reuse', placement: 'contiguous', audioMode: 'none',
    handles: { enabled: false, frames: 0 }
  };

  const good = invoke(ctx, 'buildCharacter', { sourceSequenceId: 'src', character: 'Lilith', cuts, options });
  ok('confirms a correct build against the plan', () => {
    assert.strictEqual(good.ok, true, good.error);
    assert.strictEqual(good.data.verified, true);
    assert.strictEqual(good.data.verification.clipCount, 3);
    assert.strictEqual(good.data.verification.expectedClips, 3);
    assert.strictEqual(good.data.verification.durationTicks, f(17 + 15 + 48));
    assert.deepStrictEqual(good.data.verification.issues, []);
  });

  const target = project.sequences.find((s) => s.sequenceID === good.data.sequenceId);
  target.videoTracks[0]._silent = true;
  const silent = invoke(ctx, 'buildCharacter', { sourceSequenceId: 'src', character: 'Lilith', cuts, options });
  ok('catches a silent no-op even when the insert reports success', () => {
    assert.strictEqual(silent.data.inserted, 3);
    assert.strictEqual(silent.data.verified, false);
    assert.strictEqual(silent.data.verification.clipCount, 0);
    assert.strictEqual(silent.data.verification.issues[0].type, 'count');
    assert.match(silent.data.warnings.join(' '), /Post-build verification found/);
  });

  target.videoTracks[0]._silent = false;
  target.videoTracks[0]._shrinkBy = f(2);
  const short = invoke(ctx, 'buildCharacter', { sourceSequenceId: 'src', character: 'Lilith', cuts, options });
  ok('catches a clip that lands with the wrong duration', () => {
    assert.strictEqual(short.data.verified, false);
    const types = short.data.verification.issues.map((i) => i.type);
    assert.ok(types.indexOf('duration') >= 0, 'no duration issue: ' + JSON.stringify(short.data.verification.issues));
  });
  target.videoTracks[0]._shrinkBy = 0;
}

/* ── 22. marker states, conflicts and undo ───────────────────────────── */
console.log('\nMarker states and undo');
{
  const project = makeProject();
  const source = buildSourceSequence(project);
  const ctx = loadHost(project);
  const cuts = invoke(ctx, 'scanSequence', { sequenceId: 'src', videoTrackIndex: 0, mode: 'clips' }).data.cuts;
  const row = (cut, characters) => ({
    index: cut.index, start: cut.start, end: cut.end, clipName: cut.clipName, characters: characters
  });

  const w1 = invoke(ctx, 'writeMarkers', {
    sequenceId: 'src',
    cuts: [row(cuts[0], ['Lilith']), row(cuts[1], []), row(cuts[2], [])]
  });
  ok('marks never-labelled cuts as unlabelled instead of deleting them', () => {
    assert.strictEqual(w1.ok, true, w1.error);
    assert.strictEqual(w1.data.written, 3);
    assert.strictEqual(w1.data.unlabelled, 2);
    assert.deepStrictEqual(
      Array.from(source.markers._list, (m) => m.name).filter((n) => n !== 'SPB markers'),
      ['Char: Lilith', 'Char: (unlabelled)', 'Char: (unlabelled)']
    );
  });

  const scan1 = invoke(ctx, 'scanSequence', { sequenceId: 'src', videoTrackIndex: 0, mode: 'clips' });
  ok('read-back distinguishes assigned, unlabelled and untouched cuts', () => {
    assert.strictEqual(scan1.data.cuts[0].markerState, 'assigned');
    assert.strictEqual(scan1.data.cuts[1].markerState, 'unlabelled');
    assert.strictEqual(scan1.data.cuts[2].markerState, 'unlabelled');
    assert.strictEqual(scan1.data.markers.unlabelled, 2);
    assert.strictEqual(scan1.data.markers.cleared, 0);
  });

  const w2 = invoke(ctx, 'writeMarkers', {
    sequenceId: 'src',
    previous: w1.data.previous,
    cuts: [row(cuts[0], ['Lilith']), row(cuts[1], ['Cinderella']), row(cuts[2], [])]
  });
  ok('reuses the unlabelled marker when the cut is labelled', () => {
    assert.strictEqual(w2.data.updated, 1);
    assert.strictEqual(ownMarkerCount(source), 3);
    const at = Array.from(source.markers._list).find((m) => m.start.ticks === f(20));
    assert.strictEqual(at.name, 'Char: Cinderella');
  });

  const w3 = invoke(ctx, 'writeMarkers', {
    sequenceId: 'src',
    previous: w2.data.previous,
    cuts: [row(cuts[0], []), row(cuts[1], ['Cinderella']), row(cuts[2], [])]
  });
  ok('marks a cut whose characters were removed as cleared', () => {
    assert.strictEqual(w3.data.cleared, 1);
    const at = Array.from(source.markers._list).find((m) => m.start.ticks === 0);
    assert.strictEqual(at.name, 'Char: (cleared)');
  });

  const scan2 = invoke(ctx, 'scanSequence', { sequenceId: 'src', videoTrackIndex: 0, mode: 'clips' });
  ok('read-back reports the cleared state', () => {
    assert.strictEqual(scan2.data.cuts[0].markerState, 'cleared');
    assert.strictEqual(scan2.data.markers.cleared, 1);
  });

  // Simulate another editor renaming the marker after the last panel write.
  const manualAt = Array.from(source.markers._list).find((m) => m.start.ticks === f(20));
  manualAt.name = 'Char: Manual';
  const w4 = invoke(ctx, 'writeMarkers', {
    sequenceId: 'src',
    previous: w3.data.previous,
    cuts: [row(cuts[0], []), row(cuts[1], ['Cinderella']), row(cuts[2], [])]
  });
  ok('keeps a hand-edited marker and reports the conflict', () => {
    assert.strictEqual(w4.data.kept, 1);
    assert.strictEqual(w4.data.conflicts[0].currentName, 'Char: Manual');
    assert.strictEqual(w4.data.conflicts[0].wanted, 'Char: Cinderella');
    assert.strictEqual(manualAt.name, 'Char: Manual');
    assert.match(w4.data.warnings.join(' '), /edited by hand/);
  });

  const w5 = invoke(ctx, 'writeMarkers', {
    sequenceId: 'src', onConflict: 'replace',
    previous: w3.data.previous,
    cuts: [row(cuts[0], []), row(cuts[1], ['Cinderella']), row(cuts[2], [])]
  });
  ok('replace mode lets the panel win over a manual edit', () => {
    assert.strictEqual(w5.data.updated, 1);
    assert.strictEqual(manualAt.name, 'Char: Cinderella');
  });

  ok('returns a snapshot of the markers from before the write', () => {
    assert.strictEqual(w5.data.snapshot.length, 3);
    const names = Array.from(w5.data.snapshot, (m) => m.name);
    assert.ok(names.indexOf('Char: Manual') >= 0, 'snapshot did not capture the manual name: ' + names.join(', '));
  });

  const cleared = invoke(ctx, 'clearMarkers', { sequenceId: 'src' });
  assert.strictEqual(cleared.data.removed, 3);
  const back = invoke(ctx, 'restoreMarkers', {
    sequenceId: 'src', markers: w5.data.snapshot
  });
  ok('restores the snapshot for a one-step undo', () => {
    assert.strictEqual(back.ok, true, back.error);
    assert.strictEqual(back.data.restored, 3);
    assert.deepStrictEqual(ownMarkerNames(source), Array.from(w5.data.snapshot, (m) => m.name));
  });

  ok('leaves foreign markers alone when restoring', () => {
    source.markers.createMarker(f(95) / TPS).name = 'Scene 9';
    const again = invoke(ctx, 'restoreMarkers', { sequenceId: 'src', markers: [] });
    assert.strictEqual(again.data.removed, 3);
    assert.deepStrictEqual(Array.from(source.markers._list, (m) => m.name), ['Scene 9']);
  });
}

/* ── 22b. marker memory on the sequence ─────────────────────────────── */
console.log('\nMarker memory on the sequence');
{
  const project = makeProject();
  const source = buildSourceSequence(project);
  const ctx = loadHost(project);
  const cuts = invoke(ctx, 'scanSequence', { sequenceId: 'src', videoTrackIndex: 0, mode: 'clips' }).data.cuts;
  const row = (cut, characters) => ({
    index: cut.index, start: cut.start, end: cut.end, clipName: cut.clipName, characters: characters
  });
  const markerNames = () => Array.from(source.markers._list, (m) => m.name);

  const w1 = invoke(ctx, 'writeMarkers', {
    sequenceId: 'src',
    cuts: [row(cuts[0], ['Lilith']), row(cuts[1], []), row(cuts[2], ['Cinderella'])]
  });
  ok('records the last written names and undo snapshot on the sequence', () => {
    assert.strictEqual(w1.ok, true, w1.error);
    assert.strictEqual(w1.data.memorySaved, true);
    assert.ok(markerNames().indexOf('SPB markers') >= 0,
      'no SPB markers record: ' + markerNames().join(', '));
    const mem = invoke(ctx, 'readMarkerMemory', { sequenceId: 'src', prefix: 'Char: ' });
    assert.strictEqual(mem.ok, true, mem.error);
    assert.strictEqual(mem.data.memory.previous.length, 3);
    assert.deepStrictEqual(Array.from(mem.data.memory.snapshot), []);
  });

  // Rename a marker behind the panel's back, then throw the host context away:
  // that is what a panel reload (or another machine) looks like.
  const manual = Array.from(source.markers._list).find((m) => m.start.ticks === f(20));
  manual.name = 'Char: Manual';
  const reloaded = loadHost(project);
  const w2 = invoke(reloaded, 'writeMarkers', {
    sequenceId: 'src',
    cuts: [row(cuts[0], ['Lilith']), row(cuts[1], ['Lilith']), row(cuts[2], ['Cinderella'])]
  });
  ok('keeps a hand edit detected from the sequence after a host reload', () => {
    assert.strictEqual(w2.ok, true, w2.error);
    assert.strictEqual(w2.data.kept, 1);
    assert.strictEqual(w2.data.conflicts[0].currentName, 'Char: Manual');
    assert.strictEqual(manual.name, 'Char: Manual');
  });

  const reloaded2 = loadHost(project);
  const before = invoke(reloaded2, 'readMarkerMemory', { sequenceId: 'src', prefix: 'Char: ' }).data.memory;
  ok('returns the undo snapshot stored on the sequence to a fresh host', () => {
    assert.strictEqual(before.snapshot.length, 3);
    const names = Array.from(before.snapshot, (m) => m.name);
    assert.ok(names.indexOf('Char: Manual') >= 0, 'the snapshot lost the manual name: ' + names.join(', '));
    assert.strictEqual(names.indexOf('SPB markers'), -1);
  });

  const undo = invoke(reloaded2, 'restoreMarkers', { sequenceId: 'src', prefix: 'Char: ', markers: before.snapshot });
  ok('undoes a write from the stored snapshot and consumes the memory', () => {
    assert.strictEqual(undo.ok, true, undo.error);
    assert.strictEqual(undo.data.restored, 3);
    assert.deepStrictEqual(
      Array.from(source.markers._list, (m) => m.name).filter((n) => n !== 'SPB markers'),
      Array.from(before.snapshot, (m) => m.name)
    );
    assert.strictEqual(invoke(reloaded2, 'readMarkerMemory', { sequenceId: 'src', prefix: 'Char: ' }).data.memory, null);
    assert.strictEqual(markerNames().indexOf('SPB markers'), -1);
  });
}

/* ── 23. build manifest ─────────────────────────────────────────────── */
console.log('\nBuild manifest');
{
  const project = makeProject();
  buildSourceSequence(project);
  const ctx = loadHost(project);
  const cuts = invoke(ctx, 'scanSequence', { sequenceId: 'src', videoTrackIndex: 0, mode: 'clips' }).data.cuts;
  const options = {
    rootBinName: 'Character Scenepacks', perCharBin: true, namePattern: '{character}',
    existingPolicy: 'reuse', placement: 'contiguous', audioMode: 'none',
    handles: { enabled: false, frames: 0 }
  };

  const built = invoke(ctx, 'buildCharacter', { sourceSequenceId: 'src', character: 'Lilith', cuts, options });
  ok('records source, options and a deterministic cut signature', () => {
    assert.strictEqual(built.ok, true, built.error);
    const m = built.data.manifest;
    assert.ok(m, 'no manifest in the build result');
    assert.strictEqual(m.schema, 'character-scenepacks/manifest');
    assert.strictEqual(m.character, 'Lilith');
    assert.strictEqual(m.cutCount, 3);
    assert.strictEqual(m.sourceSequenceId, 'src');
    assert.strictEqual(m.signature, ctx.spbSignatureOf(cuts));
    assert.ok(m.sourceFingerprint.length > 0);
    assert.ok(m.optionsKey.length > 0);
    assert.match(m.builtAt, /^\d{4}-\d{2}-\d{2}T/);
  });

  const back = invoke(ctx, 'readManifest', { sequenceId: built.data.sequenceId });
  ok('reads the manifest back off the built sequence', () => {
    assert.strictEqual(back.ok, true, back.error);
    assert.strictEqual(back.data.manifest.signature, built.data.manifest.signature);
    assert.strictEqual(back.data.manifest.cutCount, 3);
  });

  const sameAgain = invoke(ctx, 'buildCharacter', { sourceSequenceId: 'src', character: 'Lilith', cuts, options });
  ok('produces the same signature for an unchanged rebuild', () => {
    assert.strictEqual(sameAgain.data.manifest.signature, built.data.manifest.signature);
  });

  const subset = invoke(ctx, 'buildCharacter', {
    sourceSequenceId: 'src', character: 'Lilith', cuts: cuts.slice(0, 2), options
  });
  ok('changes the signature when the cut list changes', () => {
    assert.notStrictEqual(subset.data.manifest.signature, built.data.manifest.signature);
    assert.strictEqual(subset.data.manifest.cutCount, 2);
  });

  const other = invoke(ctx, 'buildCharacter', {
    sourceSequenceId: 'src', character: 'Cinderella', cuts,
    options: Object.assign({}, options, { handles: { enabled: true, frames: 4 } })
  });
  ok('changes the options key when the build settings change', () => {
    assert.notStrictEqual(other.data.manifest.optionsKey, built.data.manifest.optionsKey);
    assert.strictEqual(other.data.manifest.sourceFingerprint, built.data.manifest.sourceFingerprint);
  });

  // The sequence id was reused by the subset rebuild, so compare against the
  // manifest as it stands now, not the first build's.
  const latest = invoke(ctx, 'readManifest', { sequenceId: built.data.sequenceId }).data.manifest;
  const cleared = invoke(ctx, 'clearMarkers', { sequenceId: built.data.sequenceId });
  ok('survives a marker clear, which only touches the assignment prefix', () => {
    assert.strictEqual(cleared.data.removed, 0);
    assert.strictEqual(invoke(ctx, 'readManifest', { sequenceId: built.data.sequenceId }).data.manifest.signature,
      latest.signature);
  });

  ok('returns no manifest for a sequence that was never built', () => {
    assert.strictEqual(invoke(ctx, 'readManifest', { sequenceId: 'src' }).data.manifest, null);
  });
}

/* ── 24. incremental rebuild ────────────────────────────────────────── */
console.log('\nIncremental rebuild');
{
  const project = makeProject();
  buildSourceSequence(project);
  const ctx = loadHost(project);
  const cuts = invoke(ctx, 'scanSequence', { sequenceId: 'src', videoTrackIndex: 0, mode: 'clips' }).data.cuts;
  const options = {
    rootBinName: 'Character Scenepacks', perCharBin: true, namePattern: '{character}',
    existingPolicy: 'reuse', placement: 'contiguous', audioMode: 'none',
    handles: { enabled: false, frames: 0 }
  };
  const validate = (list, opts) => invoke(ctx, 'validateJob', {
    sourceSequenceId: 'src',
    characters: list.map((c) => ({ character: c.character, cuts: c.cuts })),
    options: opts || options,
    videoTrackIndex: 0
  });

  invoke(ctx, 'buildCharacter', { sourceSequenceId: 'src', character: 'Lilith', cuts, options });
  const same = validate([{ character: 'Lilith', cuts }]);
  ok('marks a character unchanged when cuts, settings and source match', () => {
    assert.strictEqual(same.ok, true, same.error);
    assert.strictEqual(same.data.characters[0].unchanged, true);
    assert.ok(same.data.characters[0].manifest, 'the manifest was not read');
    assert.strictEqual(same.data.characters[0].signature, ctx.spbSignatureOf(cuts));
  });

  const fewer = validate([{ character: 'Lilith', cuts: cuts.slice(0, 2) }]);
  ok('marks it changed when the cut list changes', () => {
    assert.strictEqual(fewer.data.characters[0].unchanged, false);
  });

  const setOpts = Object.assign({}, options, { handles: { enabled: true, frames: 3 } });
  const settings = validate([{ character: 'Lilith', cuts }], setOpts);
  ok('marks it changed when the build settings change', () => {
    assert.strictEqual(settings.data.characters[0].unchanged, false);
    assert.notStrictEqual(settings.data.optionsKey, same.data.optionsKey);
  });

  const originalStart = project.sequences.find((s) => s.sequenceID === 'src').videoTracks[0]._clips[0].start.ticks;
  project.sequences.find((s) => s.sequenceID === 'src').videoTracks[0]._clips[0].start.ticks = f(1);
  const recut = validate([{ character: 'Lilith', cuts }]);
  ok('marks it changed when the source sequence was re-cut', () => {
    assert.notStrictEqual(recut.data.sourceFingerprint, same.data.sourceFingerprint);
    assert.strictEqual(recut.data.characters[0].unchanged, false);
  });
  project.sequences.find((s) => s.sequenceID === 'src').videoTracks[0]._clips[0].start.ticks = originalStart;

  ok('a never-built character is not marked unchanged', () => {
    const fresh = validate([{ character: 'Priscilla', cuts }]);
    assert.strictEqual(fresh.data.characters[0].unchanged, false);
    assert.strictEqual(fresh.data.characters[0].manifest, null);
  });

  // A build that could not insert every cut is not "up to date": the skipped
  // shot has to be retried on the next run instead of being skipped forever.
  const partial = cuts.slice(0, 2).concat([{
    index: 99, start: f(50), end: f(60), inPoint: f(60), outPoint: f(70),
    clipName: 'GONE', mediaId: 'missing-media', mediaName: 'GONE.mov'
  }]);
  const built = invoke(ctx, 'buildCharacter', {
    sourceSequenceId: 'src', character: 'Priscilla', cuts: partial, options
  });
  ok('records a partially built sequence as incomplete', () => {
    assert.strictEqual(built.ok, true, built.error);
    assert.strictEqual(built.data.inserted, 2);
    assert.strictEqual(built.data.skipped, 1);
    assert.strictEqual(built.data.manifest.complete, false);
    assert.strictEqual(built.data.manifest.verified, true);
  });
  ok('does not treat an incomplete build as unchanged', () => {
    const again = validate([{ character: 'Priscilla', cuts: partial }]);
    assert.strictEqual(again.data.characters[0].unchanged, false);
  });
}

/* ── 24b. verification order and up-to-date on failure ──────────────── */
console.log('\nVerification order and rebuild safety');
{
  const project = makeProject();
  buildSourceSequence(project);
  const ctx = loadHost(project);
  const cuts = invoke(ctx, 'scanSequence', { sequenceId: 'src', videoTrackIndex: 0, mode: 'clips' }).data.cuts;
  const options = {
    rootBinName: 'Character Scenepacks', perCharBin: true, namePattern: '{character}',
    existingPolicy: 'reuse', placement: 'timecode', audioMode: 'none',
    handles: { enabled: false, frames: 0 }
  };

  // Out of order on purpose: timecode placement keeps the payload order, while
  // the read-back is sorted by start.
  const shuffled = [cuts[2], cuts[0], cuts[1]];
  const built = invoke(ctx, 'buildCharacter', {
    sourceSequenceId: 'src', character: 'Lilith', cuts: shuffled, options
  });
  ok('verifies timecode builds whose cuts arrive out of order', () => {
    assert.strictEqual(built.ok, true, built.error);
    assert.strictEqual(built.data.inserted, 3);
    assert.deepStrictEqual(built.data.verification.issues, []);
    assert.strictEqual(built.data.verified, true);
  });

  // Break the built sequence, then rebuild the same cuts so the read-back fails.
  const target = project.sequences.find((s) => s.sequenceID === built.data.sequenceId);
  target.videoTracks[0]._silent = true;
  const broken = invoke(ctx, 'buildCharacter', {
    sourceSequenceId: 'src', character: 'Lilith', cuts: shuffled, options
  });
  target.videoTracks[0]._silent = false;
  ok('stores the failed verification on the manifest', () => {
    assert.strictEqual(broken.data.verified, false);
    assert.strictEqual(broken.data.manifest.verified, false);
    assert.strictEqual(broken.data.manifest.complete, false);
  });
  /*
   * "verified: false" alone is a dead end once the activity log has scrolled:
   * the manifest is the only surviving record, so it has to carry the reason.
   */
  ok('the manifest says why the build came out incomplete', () => {
    const m = broken.data.manifest;
    assert.ok(Array.isArray(m.problems), 'no problems list on the manifest');
    assert.ok(m.problems.length > 0, 'the problems list is empty');
    assert.ok(m.problems.every((p) => typeof p === 'string' && p.length > 0));
    assert.strictEqual(typeof m.requestedCuts, 'number');
    assert.strictEqual(typeof m.insertedCount, 'number');
  });
  ok('a clean build records an empty problems list', () => {
    const cleanProject = makeProject();
    buildSourceSequence(cleanProject);
    const cleanCtx = loadHost(cleanProject);
    const cleanCuts = invoke(cleanCtx, 'scanSequence', {
      sequenceId: 'src', videoTrackIndex: 0, mode: 'clips'
    }).data.cuts;
    const good = invoke(cleanCtx, 'buildCharacter', {
      sourceSequenceId: 'src', character: 'Clean',
      cuts: cleanCuts.slice(0, 3), options
    });
    assert.strictEqual(good.ok, true, good.error);
    assert.strictEqual(good.data.manifest.complete, true);
    assert.deepStrictEqual(Array.from(good.data.manifest.problems), []);
  });
  ok('the problems list survives a host reload', () => {
    // The manifest is read back off the sequence, not from the response.
    const manifest = invoke(ctx, 'readManifest', { sequenceId: broken.data.sequenceId }).data.manifest;
    assert.ok(manifest, 'no manifest was read back');
    assert.strictEqual(manifest.complete, false);
    assert.ok(Array.isArray(manifest.problems) && manifest.problems.length > 0,
      'the reason did not persist with the sequence');
  });
  ok('never reports a failed build as unchanged', () => {
    const again = invoke(ctx, 'validateJob', {
      sourceSequenceId: 'src',
      characters: [{ character: 'Lilith', cuts: shuffled }],
      options,
      videoTrackIndex: 0
    });
    assert.strictEqual(again.ok, true, again.error);
    assert.strictEqual(again.data.characters[0].unchanged, false);
  });
}

/* ── 25. Final Cut Pro XML export ───────────────────────────────────── */
console.log('\nXML export');
{
  const project = makeProject();
  const source = buildSourceSequence(project);
  const ctx = loadHost(project);

  const res = invoke(ctx, 'exportXml', { sequenceId: 'src', path: '/tmp/STEPS.xml' });
  ok('asks Premiere to write the sequence XML', () => {
    assert.strictEqual(res.ok, true, res.error);
    assert.strictEqual(res.data.exported, true);
    assert.strictEqual(res.data.path, '/tmp/STEPS.xml');
    assert.strictEqual(res.data.sequenceName, 'STEPS_SDR');
    assert.strictEqual(source._xmlExport, '/tmp/STEPS.xml');
    // No File object in this sandbox: the host says it cannot tell.
    assert.strictEqual(res.data.file, null);
  });

  ok('reports whether the file was actually written', () => {
    const fileProject = makeProject();
    buildSourceSequence(fileProject);
    function FakeFile(p) {
      var path = String(p);
      this.exists = path.indexOf('STEPS') >= 0;
      this.length = this.exists ? 2048 : 0;
    }
    const host2 = loadHost(fileProject, { File: FakeFile });
    const wrote = invoke(host2, 'exportXml', { sequenceId: 'src', path: '/tmp/STEPS.xml' });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(wrote.data.file)), { exists: true, bytes: 2048 });
    const missing = invoke(host2, 'exportXml', { sequenceId: 'src', path: '/tmp/refused.xml' });
    assert.strictEqual(missing.data.file.exists, false);
    assert.strictEqual(missing.data.file.bytes, 0);
  });

  const wide = invoke(ctx, 'exportXml', { path: '/tmp/project.xml', projectWide: true });
  ok('can export the whole project instead', () => {
    assert.strictEqual(wide.data.mode, 'project');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(project._xmlExport)),
      { path: '/tmp/project.xml', suppressUI: 1 });
  });

  ok('refuses an empty path', () => {
    const bad = invoke(ctx, 'exportXml', { sequenceId: 'src', path: '   ' });
    assert.strictEqual(bad.ok, false);
    assert.match(bad.error, /No output path/);
  });

  ok('explains a host without the export API', () => {
    const bare = makeProject();
    bare.sequences.push(makeSequence('BARE', 'bare', makeSettings(1920, 1080, FPS, 2)));
    const host2 = loadHost(bare);
    const seq = bare.sequences.find((s) => s.sequenceID === 'bare');
    seq.exportAsFinalCutProXML = undefined;
    const bad = invoke(host2, 'exportXml', { sequenceId: 'bare', path: '/tmp/x.xml' });
    assert.strictEqual(bad.ok, false);
    assert.match(bad.error, /does not expose Sequence.exportAsFinalCutProXML/);
  });
}

/* ── 26. settings stored on the sequence ─────────────────────────────── */
console.log('\nSettings stored on the sequence');
{
  const project = makeProject();
  const source = buildSourceSequence(project);
  const ctx = loadHost(project);
  const markers = () => Array.from(source.markers._list, (m) => m.name);

  const empty = invoke(ctx, 'readSettings', { sequenceId: 'src' });
  ok('reports no stored settings for a fresh sequence', () => {
    assert.strictEqual(empty.ok, true, empty.error);
    assert.strictEqual(empty.data.settings, null);
  });

  const written = invoke(ctx, 'writeSettings', {
    sequenceId: 'src',
    settings: {
      namePattern: '{character}_{date}', existingPolicy: 'version',
      incrementalRebuild: true, characters: ['Lilith', 'Cinderella']
    }
  });
  ok('stores the settings and roster on the sequence', () => {
    assert.strictEqual(written.ok, true, written.error);
    assert.strictEqual(written.data.saved, true);
    assert.match(written.data.savedAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.ok(markers().indexOf('SPB settings') >= 0, 'no SPB settings record: ' + markers().join(', '));
  });

  const reloaded = loadHost(project);
  const back = invoke(reloaded, 'readSettings', { sequenceId: 'src' });
  ok('reads them back after a host reload', () => {
    assert.strictEqual(back.data.settings.namePattern, '{character}_{date}');
    assert.deepStrictEqual(Array.from(back.data.settings.characters), ['Lilith', 'Cinderella']);
    assert.strictEqual(back.data.settings.incrementalRebuild, true);
    assert.strictEqual(back.data.sequenceName, 'STEPS_SDR');
  });

  const cleared = invoke(reloaded, 'clearMarkers', { sequenceId: 'src' });
  ok('a marker clear never touches the settings record', () => {
    assert.strictEqual(cleared.data.removed, 0);
    assert.strictEqual(invoke(reloaded, 'readSettings', { sequenceId: 'src' }).data.settings.namePattern, '{character}_{date}');
  });

  const again = invoke(reloaded, 'writeSettings', { sequenceId: 'src', settings: { namePattern: '{character}' } });
  ok('updates the record in place instead of adding markers', () => {
    assert.strictEqual(again.data.saved, true);
    assert.strictEqual(markers().filter((n) => n === 'SPB settings').length, 1);
    assert.strictEqual(invoke(reloaded, 'readSettings', { sequenceId: 'src' }).data.settings.namePattern, '{character}');
  });

  const huge = invoke(reloaded, 'writeSettings', {
    sequenceId: 'src',
    settings: { characters: Array.from({ length: 4000 }, (_, i) => 'a-rather-long-character-name-' + i) }
  });
  ok('refuses a record that would bloat the marker comment', () => {
    assert.strictEqual(huge.data.saved, false);
    assert.strictEqual(huge.data.reason, 'too-large');
    // The old record is left alone, not half-written.
    assert.strictEqual(invoke(reloaded, 'readSettings', { sequenceId: 'src' }).data.settings.namePattern, '{character}');
  });

  ok('refuses to write settings that are not an object', () => {
    const bad = invoke(reloaded, 'writeSettings', { sequenceId: 'src' });
    assert.strictEqual(bad.ok, false);
    assert.match(bad.error, /settings object/);
  });

  ok('a custom prefix cannot swallow the settings record either', () => {
    const custom = makeProject();
    buildSourceSequence(custom);
    const host2 = loadHost(custom);
    assert.strictEqual(invoke(host2, 'writeSettings', { sequenceId: 'src', settings: { markerPrefix: 'SPB ' } }).data.saved, true);
    const wipe = invoke(host2, 'clearMarkers', { sequenceId: 'src', prefix: 'SPB ' });
    assert.strictEqual(wipe.data.removed, 0);
    assert.strictEqual(invoke(host2, 'readSettings', { sequenceId: 'src' }).data.settings.markerPrefix, 'SPB ');
  });
}

/* ── 27. marker history limits ────────────────────────────────────────── */
console.log('\nMarker history limits');
{
  const project = makeProject();
  const layout = [];
  for (let i = 0; i < 600; i++) { layout.push({ start: f(i * 2), frames: 2, in: 0, out: 2 }); }
  const source = buildSourceSequence(project, { clips: layout });
  const ctx = loadHost(project);
  const cuts = invoke(ctx, 'scanSequence', { sequenceId: 'src', videoTrackIndex: 0, mode: 'clips' }).data.cuts;
  assert.strictEqual(cuts.length, 600);

  const payload = cuts.map((c) => ({
    index: c.index, start: c.start, end: c.end, clipName: c.clipName,
    characters: c.index % 2 ? ['Lilith'] : []
  }));
  const write = invoke(ctx, 'writeMarkers', { sequenceId: 'src', cuts: payload });

  ok('caps the stored history on a very long sequence', () => {
    assert.strictEqual(write.ok, true, write.error);
    assert.strictEqual(write.data.memorySaved, true);
    // The result describes the whole timeline; only the stored record is capped.
    assert.strictEqual(write.data.previous.length, 600);
    assert.strictEqual(write.data.memoryTruncated.previous, 100);
    assert.match(write.data.warnings.join(' '), /history was capped/);
    const memory = invoke(ctx, 'readMarkerMemory', { sequenceId: 'src', prefix: 'Char: ' }).data.memory;
    assert.strictEqual(memory.previous.length, 500);
    assert.strictEqual(memory.truncated.previous, 100);
  });

  ok('drops a snapshot that would not fit instead of storing a lossy one', () => {
    // A second write snapshots all 600 existing markers: too many to keep, and
    // a partial snapshot would let Undo destroy the markers it left out.
    const again = invoke(ctx, 'writeMarkers', { sequenceId: 'src', cuts: payload });
    assert.strictEqual(again.data.memoryTruncated.snapshot, 100);
    const memory = invoke(ctx, 'readMarkerMemory', { sequenceId: 'src', prefix: 'Char: ' }).data.memory;
    assert.deepStrictEqual(Array.from(memory.snapshot), []);
    assert.strictEqual(memory.snapshotComplete, false);
    assert.match(again.data.warnings.join(' '), /Undo is disabled/);
  });

  ok('forgets the stored history on request without touching the markers', () => {
    const before = Array.from(source.markers._list, (m) => m.name).filter((n) => n.indexOf('Char: ') === 0).length;
    const cleared = invoke(ctx, 'clearMarkerMemory', { sequenceId: 'src', prefix: 'Char: ' });
    assert.strictEqual(cleared.ok, true, cleared.error);
    assert.strictEqual(cleared.data.cleared, true);
    assert.strictEqual(invoke(ctx, 'readMarkerMemory', { sequenceId: 'src', prefix: 'Char: ' }).data.memory, null);
    assert.strictEqual(Array.from(source.markers._list, (m) => m.name).indexOf('SPB markers'), -1);
    assert.strictEqual(Array.from(source.markers._list, (m) => m.name).filter((n) => n.indexOf('Char: ') === 0).length, before);
  });

  ok('reports that there was nothing to forget', () => {
    const nothing = invoke(ctx, 'clearMarkerMemory', { sequenceId: 'src', prefix: 'Char: ' });
    assert.strictEqual(nothing.data.cleared, false);
  });
}

/* ── 28. plan preview ─────────────────────────────────────────────────── */
console.log('\nPlan preview');
{
  const project = makeProject();
  buildSourceSequence(project);
  const ctx = loadHost(project);
  const cuts = invoke(ctx, 'scanSequence', { sequenceId: 'src', videoTrackIndex: 0, mode: 'clips' }).data.cuts;
  const options = {
    rootBinName: 'Character Scenepacks', perCharBin: true, namePattern: '{character}',
    existingPolicy: 'reuse', placement: 'contiguous', audioMode: 'none',
    handles: { enabled: false, frames: 0 }
  };

  const res = invoke(ctx, 'previewPlan', {
    sourceSequenceId: 'src',
    characters: [
      { character: 'Lilith', cuts: cuts.slice(0, 2) },
      { character: 'Cinderella', cuts: [cuts[2]] }
    ],
    options: options
  });
  ok('returns one row per cut with the sequence name and insert time', () => {
    assert.strictEqual(res.ok, true, res.error);
    assert.strictEqual(res.data.totalCuts, 3);
    assert.strictEqual(res.data.characters.length, 2);
    const lilith = res.data.characters[0];
    assert.strictEqual(lilith.sequenceName, 'Lilith');
    assert.strictEqual(lilith.binPath, 'Character Scenepacks / Lilith');
    assert.strictEqual(lilith.clipCount, 2);
    assert.strictEqual(lilith.durationTicks, f(17 + 15));
    assert.strictEqual(lilith.cuts[0].insertTc, '00:00:00:00');
    assert.strictEqual(lilith.cuts[1].insertTc, '00:00:00:17');
    assert.strictEqual(lilith.cuts[0].startTc, '00:00:00:00');
    assert.strictEqual(lilith.cuts[0].inFrame, 3);
  });

  ok('matches the checked-in plan fixture', () => {
    // A structural snapshot of the plan: it catches a refactor that changes
    // insert positions or naming without changing the assertion-style tests.
    // Regenerate deliberately with: UPDATE_FIXTURES=1 node tools/test-jsx.js
    const fixture = path.join(ROOT, 'tools/fixtures/plan-preview.json');
    const actual = JSON.parse(JSON.stringify(res.data.characters.map((entry) => ({
      character: entry.character,
      sequenceName: entry.sequenceName,
      binPath: entry.binPath,
      clipCount: entry.clipCount,
      durationTicks: entry.durationTicks,
      cuts: entry.cuts.map((cut) => ({
        index: cut.index, clipName: cut.clipName, startTc: cut.startTc, endTc: cut.endTc,
        insertTc: cut.insertTc, inFrame: cut.inFrame, outFrame: cut.outFrame
      }))
    }))));
    if (process.env.UPDATE_FIXTURES === '1') {
      fs.mkdirSync(path.dirname(fixture), { recursive: true });
      fs.writeFileSync(fixture, JSON.stringify(actual, null, 2) + '\n');
      return;
    }
    assert.ok(fs.existsSync(fixture),
      'tools/fixtures/plan-preview.json is missing; run UPDATE_FIXTURES=1 node tools/test-jsx.js');
    assert.deepStrictEqual(actual, JSON.parse(fs.readFileSync(fixture, 'utf8')));
  });

  ok('creates nothing in the project', () => {
    assert.strictEqual(project.sequences.length, 1);
    assert.strictEqual(project.rootItem._children.map((b) => b.name).indexOf('Character Scenepacks'), -1);
  });

  ok('plans around a cut whose media is gone and reports it', () => {
    const bad = invoke(ctx, 'previewPlan', {
      sourceSequenceId: 'src',
      characters: [{
        character: 'X',
        cuts: [Object.assign({}, cuts[0], {
          mediaId: 'missing-node', mediaPath: '/media/GONE.mov', mediaName: 'GONE.mov'
        })]
      }],
      options: options
    });
    assert.strictEqual(bad.data.characters[0].clipCount, 0);
    assert.strictEqual(bad.data.characters[0].failed, 1);
    assert.strictEqual(bad.data.totalCuts, 0);
    assert.match(bad.data.characters[0].failures[0].reason, /not in the project/);
  });
}

/* ── 29. host-side name validation ─────────────────────────────────── */
console.log('\nHost-side name validation');
{
  const project = makeProject();
  buildSourceSequence(project);
  const ctx = loadHost(project);
  const cuts = invoke(ctx, 'scanSequence', { sequenceId: 'src', videoTrackIndex: 0, mode: 'clips' }).data.cuts;
  const options = {
    rootBinName: 'Character Scenepacks', perCharBin: true, namePattern: '{character}',
    existingPolicy: 'reuse', placement: 'contiguous', audioMode: 'none',
    handles: { enabled: false, frames: 0 }
  };

  ok('validateJob refuses an unusable name with the reason', () => {
    const res = invoke(ctx, 'validateJob', {
      sourceSequenceId: 'src', characters: [{ character: 'CON', cuts: cuts }], options: options
    });
    assert.strictEqual(res.ok, false);
    assert.match(res.error, /device name Windows reserves/);
  });

  ok('buildCharacter refuses an illegal name before touching the project', () => {
    const before = project.sequences.length;
    const bins = project.rootItem._children.length;
    const res = invoke(ctx, 'buildCharacter', {
      sourceSequenceId: 'src', character: 'Lilith/V2', cuts: cuts, options: options
    });
    assert.strictEqual(res.ok, false);
    assert.match(res.error, /cannot use in a bin name/);
    assert.strictEqual(project.sequences.length, before);
    assert.strictEqual(project.rootItem._children.length, bins);
  });

  ok('accepts a dot inside a name and refuses a name that is too long', () => {
    const good = invoke(ctx, 'validateJob', {
      sourceSequenceId: 'src', characters: [{ character: 'Mr. Robot', cuts: cuts }], options: options
    });
    assert.strictEqual(good.ok, true, good.error);
    const long = invoke(ctx, 'validateJob', {
      sourceSequenceId: 'src', characters: [{ character: 'x'.repeat(65), cuts: cuts }], options: options
    });
    assert.strictEqual(long.ok, false);
    assert.match(long.error, /longer than 64/);
  });
}

/* ── 30. plan preflight ─────────────────────────────────────────────── */
console.log('\nPlan preflight');
{
  const project = makeProject();
  buildSourceSequence(project);
  const ctx = loadHost(project);
  const cuts = invoke(ctx, 'scanSequence', { sequenceId: 'src', videoTrackIndex: 0, mode: 'clips' }).data.cuts;
  const options = {
    rootBinName: 'Character Scenepacks', perCharBin: true, namePattern: '{character}',
    existingPolicy: 'reuse', placement: 'contiguous', audioMode: 'none',
    handles: { enabled: false, frames: 0 }
  };

  const built = invoke(ctx, 'buildCharacter', {
    sourceSequenceId: 'src', character: 'Lilith', cuts: cuts, options: options
  });
  assert.strictEqual(built.ok, true, built.error);

  const res = invoke(ctx, 'previewPlan', {
    sourceSequenceId: 'src', characters: [{ character: 'Lilith', cuts: cuts }], options: options
  });
  ok('reports the existing sequence a build would empty', () => {
    const row = res.data.characters[0];
    assert.strictEqual(row.exists, true);
    assert.strictEqual(row.existingClips, 3);
    assert.strictEqual(row.unchanged, true);
    assert.strictEqual(res.data.willClear, 1);
    assert.strictEqual(res.data.clearClips, 3);
    assert.strictEqual(project.sequences.length, 2, 'the preview created a sequence');
  });

  ok('lists skipped cuts with their reason instead of hiding them', () => {
    const bad = invoke(ctx, 'previewPlan', {
      sourceSequenceId: 'src',
      characters: [{
        character: 'Cinderella',
        cuts: [Object.assign({}, cuts[0], { mediaId: 'gone', mediaPath: '/m/GONE.mov', mediaName: 'GONE.mov' }), cuts[1]]
      }],
      options: options
    });
    const row = bad.data.characters[0];
    assert.strictEqual(row.clipCount, 1);
    assert.strictEqual(row.skippedCount, 1);
    assert.strictEqual(row.skipped[0].index, 1);
    assert.match(row.skipped[0].reason, /not in the project/);
    assert.strictEqual(bad.data.totalSkipped, 1);
  });

  ok('reports a case-only bin collision to the dry run as well', () => {
    // Add a sibling bin that differs only in case from the target bin.
    const target = project.rootItem._children.find((b) => b.name === 'Character Scenepacks');
    assert.ok(target, 'the build did not create the root bin');
    target.createBin('lilith');
    const again = invoke(ctx, 'previewPlan', {
      sourceSequenceId: 'src', characters: [{ character: 'Lilith', cuts: cuts }], options: options
    });
    assert.deepStrictEqual(Array.from(again.data.characters[0].binNameCollisions), ['lilith']);
  });
}

/* ── 31. project records ────────────────────────────────────────────── */
console.log('\nProject records');
{
  const project = makeProject();
  buildSourceSequence(project);
  const ctx = loadHost(project);
  const cuts = invoke(ctx, 'scanSequence', { sequenceId: 'src', videoTrackIndex: 0, mode: 'clips' }).data.cuts;
  const options = {
    rootBinName: 'Character Scenepacks', perCharBin: true, namePattern: '{character}',
    existingPolicy: 'reuse', placement: 'contiguous', audioMode: 'none',
    handles: { enabled: false, frames: 0 }
  };

  invoke(ctx, 'writeSettings', { sequenceId: 'src', settings: { namePattern: '{character}' } });
  const wrote = invoke(ctx, 'writeMarkers', {
    sequenceId: 'src',
    cuts: cuts.map((c) => ({ index: c.index, start: c.start, end: c.end, clipName: c.clipName, characters: ['Lilith'] }))
  });
  const built = invoke(ctx, 'buildCharacter', {
    sourceSequenceId: 'src', character: 'Lilith', cuts: cuts, options: options
  });

  const rec = invoke(ctx, 'projectRecords');
  ok('lists the records each sequence carries', () => {
    assert.strictEqual(rec.ok, true, rec.error);
    assert.strictEqual(rec.data.sequenceCount, 2);
    assert.strictEqual(rec.data.withRecords, 2);
    const src = rec.data.sequences.find((r) => r.sequenceId === 'src');
    assert.strictEqual(src.hasSettings, true);
    assert.strictEqual(src.hasMarkerMemory, true);
    assert.strictEqual(src.hasManifest, false);
    assert.ok(src.recordsBytes > 0);
    const target = rec.data.sequences.find((r) => r.sequenceId === built.data.sequenceId);
    assert.strictEqual(target.hasManifest, true);
    assert.strictEqual(target.hasSettings, false);
    assert.ok(rec.data.totalBytes > 0);
  });

  ok('reports the marker write duration', () => {
    assert.strictEqual(typeof wrote.data.durationMs, 'number');
    assert.ok(wrote.data.durationMs >= 0);
  });

  ok('the panel scope drops settings and history but keeps the manifest', () => {
    const cleared = invoke(ctx, 'clearRecords', { sequenceId: 'src', scope: 'panel' });
    assert.strictEqual(cleared.ok, true, cleared.error);
    assert.deepStrictEqual(Array.from(cleared.data.removed).sort(), ['SPB markers', 'SPB settings']);
    assert.strictEqual(cleared.data.remaining.hasSettings, false);
    assert.strictEqual(cleared.data.remaining.hasMarkerMemory, false);
    assert.strictEqual(cleared.data.remaining.hasManifest, false);
    assert.strictEqual(invoke(ctx, 'readMarkerMemory', { sequenceId: 'src', prefix: 'Char: ' }).data.memory, null);
    // The assignment markers themselves are untouched.
    assert.strictEqual(ownMarkerCount(project.sequences.find((s) => s.sequenceID === 'src')), 3);
  });

  ok('scope all also drops the build manifest', () => {
    const all = invoke(ctx, 'clearRecords', { sequenceId: built.data.sequenceId, scope: 'all' });
    assert.ok(Array.from(all.data.removed).indexOf('SPB manifest') >= 0);
    assert.strictEqual(invoke(ctx, 'readManifest', { sequenceId: built.data.sequenceId }).data.manifest, null);
  });

  ok('a sequence with no records is reported, not skipped', () => {
    const empty = invoke(ctx, 'projectRecords');
    assert.strictEqual(empty.data.sequences.length, 2);
    assert.ok(empty.data.sequences.every((r) => !r.hasManifest && !r.hasMarkerMemory && !r.hasSettings));
  });
}

/* ── 26. Scale: chunked marker writes ───────────────────────────────── */
console.log('\nChunked marker writes');
{
  const project = makeProject();
  const source = buildSourceSequence(project, {
    clips: [
      { start: 0, frames: 17, in: 0, out: 17, audio: false },
      { start: f(20), frames: 15, in: 20, out: 35, audio: false },
      { start: f(40), frames: 12, in: 40, out: 52, audio: false },
      { start: f(60), frames: 11, in: 60, out: 71, audio: false },
      { start: f(80), frames: 9, in: 80, out: 89, audio: false }
    ]
  });
  const ctx = loadHost(project);
  const cuts = invoke(ctx, 'scanSequence', { sequenceId: 'src', videoTrackIndex: 0, mode: 'clips' }).data.cuts;
  assert.strictEqual(cuts.length, 5);
  const payload = (name) => cuts.map((cut) => ({
    index: cut.index, start: cut.start, end: cut.end, clipName: cut.clipName, characters: [name]
  }));
  const labelOf = () => ownMarkerNames(source).filter((n) => n.indexOf('SPB ') !== 0);

  const full = invoke(ctx, 'writeMarkers', { sequenceId: 'src', prefix: 'Char: ', cuts: payload('Lilith') });
  ok('a full write records every marker', () => {
    assert.strictEqual(full.ok, true, full.error);
    assert.strictEqual(labelOf().length, 5);
  });

  const first = invoke(ctx, 'writeMarkers', {
    sequenceId: 'src', prefix: 'Char: ', cuts: payload('Cinderella').slice(0, 2),
    chunk: { start: 0, count: 2, total: 5 }
  });
  ok('the first chunk reports where the next one starts', () => {
    assert.strictEqual(first.ok, true, first.error);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(first.data.chunk)),
      { start: 0, count: 2, total: 5, next: 2, done: false });
  });
  ok('the first chunk snapshots the pre-write state', () => {
    assert.strictEqual(first.data.snapshot.length, 5);
  });

  const rest = invoke(ctx, 'writeMarkers', {
    sequenceId: 'src', prefix: 'Char: ', cuts: payload('Cinderella').slice(2),
    chunk: { start: 2, count: 3, total: 5 }
  });
  ok('later chunks finish the write', () => {
    assert.strictEqual(rest.ok, true, rest.error);
    assert.strictEqual(rest.data.chunk.done, true);
    assert.strictEqual(labelOf().length, 5);
  });
  ok('later chunks must not replace the snapshot with their own result', () => {
    assert.strictEqual(rest.data.snapshot.length, 5);
    const memory = ctx.spbReadMarkerMemory(source, 'Char: ');
    assert.strictEqual(memory.snapshot.length, 5);
    assert.strictEqual(memory.snapshotComplete, true);
  });
  ok('the previous names are the ones just written', () => {
    const memory = ctx.spbReadMarkerMemory(source, 'Char: ');
    assert.strictEqual(memory.previous.length, 5);
    assert.ok(Array.from(memory.previous, (p) => p.name).every((n) => n.indexOf('Cinderella') >= 0));
  });
}

/* ── 26b. Scale: 1,000 cuts written in chunks ───────────────────────── */
console.log('\nScale: 1,000 cuts');
{
  const project = makeProject();
  buildSourceSequence(project, {
    clips: Array.from({ length: 1000 }, (_, i) => ({
      start: f(i * 20), frames: 18, in: i, out: i + 18, audio: false
    }))
  });
  const ctx = loadHost(project);
  const source = project.sequences.find((s) => s.sequenceID === 'src');
  const cuts = invoke(ctx, 'scanSequence', { sequenceId: 'src', videoTrackIndex: 0, mode: 'clips' }).data.cuts;
  assert.strictEqual(cuts.length, 1000);
  const payload = cuts.map((cut) => ({
    index: cut.index, start: cut.start, end: cut.end, clipName: cut.clipName, characters: ['Lilith']
  }));

  const started = Date.now();
  let total = 0, chunks = 0, done = false;
  while (!done && chunks < 20) {
    const res = invoke(ctx, 'writeMarkers', {
      sequenceId: 'src', prefix: 'Char: ', cuts: payload.slice(total, total + 200),
      chunk: { start: total, count: 200, total: payload.length }
    });
    assert.strictEqual(res.ok, true, res.error);
    total = res.data.chunk.next;
    done = res.data.chunk.done;
    chunks++;
  }
  const elapsed = Date.now() - started;

  ok('writes 1,000 markers in bounded chunks', () => {
    assert.strictEqual(total, 1000);
    assert.strictEqual(chunks, 5);
    assert.strictEqual(ownMarkerNames(source).filter((n) => n.indexOf('SPB ') !== 0).length, 1000);
  });
  ok('keeps one complete undo snapshot for the whole write', () => {
    const memory = ctx.spbReadMarkerMemory(source, 'Char: ');
    assert.strictEqual(memory.snapshotComplete, true);
    assert.strictEqual(memory.previous.length, 500, 'the previous-name list is capped, as documented');
  });
  ok('stays inside a sane time budget for 1,000 cuts', () => {
    console.log('      1,000 cuts written in ' + elapsed + ' ms across ' + chunks + ' chunks');
    assert.ok(elapsed < 20000, 'writing 1,000 markers took ' + elapsed + ' ms');
  });
}

/* ── 27. Diagnostics file ───────────────────────────────────────────── */
console.log('\nDiagnostics file');
{
  const project = makeProject();
  buildSourceSequence(project);
  // A real project path is the .prproj FILE, not its folder.
  project.path = '/tmp/proj/STEPS.prproj';

  const writes = [];
  function FakeFolder(p) {
    this.fsName = String(p);
    // A .prproj path is a file: exists true here would hide the bug this test
    // exists for. Folders under /missing are gone, for the fallback case.
    this.exists = !/\.prproj$/i.test(this.fsName) && this.fsName.indexOf('/missing/') !== 0;
  }
  FakeFolder.desktop = { fsName: '/home/user/Desktop', exists: true };
  FakeFolder.temp = { fsName: '/tmp', exists: true };
  function FakeFile(p) {
    this.fsName = String(p);
    this.encoding = '';
    this.length = 0;
    this._open = false;
    this.parent = new FakeFolder(String(p).replace(/[\\/][^\\/]*$/, ''));
  }
  FakeFile.prototype.open = function (mode) { this._open = mode === 'w'; return this._open; };
  FakeFile.prototype.write = function (text) {
    writes.push({ path: this.fsName, text: String(text) });
    this.length = String(text).length;
    return true;
  };
  FakeFile.prototype.close = function () { this._open = false; return true; };

  const ctx = loadHost(project, { Folder: FakeFolder, File: FakeFile });
  const res = invoke(ctx, 'writeDiagnostics', { text: 'hello world', fileName: 'SPB-diagnostics.txt' });
  ok('writes the report next to the project', () => {
    assert.strictEqual(res.ok, true, res.error);
    assert.strictEqual(res.data.where, 'project');
    assert.strictEqual(res.data.path, '/tmp/proj/SPB-diagnostics.txt');
    assert.strictEqual(res.data.bytes, 11);
    assert.strictEqual(writes[0].text, 'hello world');
    assert.strictEqual(writes[0].path, '/tmp/proj/SPB-diagnostics.txt');
  });
  ok('sanitises the file name and refuses empty text', () => {
    const named = invoke(ctx, 'writeDiagnostics', { text: 'x', fileName: 'a/b*c.txt' });
    assert.strictEqual(named.data.fileName, 'a-b-c.txt');
    const empty = invoke(ctx, 'writeDiagnostics', { text: '' });
    assert.strictEqual(empty.ok, false);
    assert.match(empty.error, /no diagnostics text/i);
  });
  ok('falls back to the desktop when the project is unsaved', () => {
    const unsaved = makeProject();
    buildSourceSequence(unsaved);
    unsaved.path = '';
    const host2 = loadHost(unsaved, { Folder: FakeFolder, File: FakeFile });
    const fallback = invoke(host2, 'writeDiagnostics', { text: 'x' });
    assert.strictEqual(fallback.data.where, 'desktop');
    assert.strictEqual(fallback.data.path, '/home/user/Desktop/SPB-diagnostics.txt');
  });
  ok('falls back to the desktop when the project folder is gone', () => {
    const moved = makeProject();
    buildSourceSequence(moved);
    moved.path = '/missing/folder/STEPS.prproj';
    const host3 = loadHost(moved, { Folder: FakeFolder, File: FakeFile });
    const fallback = invoke(host3, 'writeDiagnostics', { text: 'x' });
    assert.strictEqual(fallback.ok, true, fallback.error);
    assert.strictEqual(fallback.data.where, 'desktop');
  });
}

/* ── 28. Undo last build ────────────────────────────────────────────── */
console.log('\nUndo last build');
{
  const project = makeProject();
  buildSourceSequence(project, {
    clips: [
      { start: 0, frames: 17, in: 0, out: 17, audio: false },
      { start: f(20), frames: 15, in: 20, out: 35, audio: false },
      { start: f(40), frames: 12, in: 40, out: 52, audio: false }
    ]
  });
  const ctx = loadHost(project);
  const cuts = invoke(ctx, 'scanSequence', { sequenceId: 'src', videoTrackIndex: 0, mode: 'clips' }).data.cuts;
  const options = {
    rootBinName: 'Character Scenepacks', perCharBin: false, namePattern: '{character}',
    existingPolicy: 'reuse', placement: 'contiguous', audioMode: 'none'
  };
  const build = (character, list) => invoke(ctx, 'buildCharacter', {
    sourceSequenceId: 'src', character: character, cuts: list, options: options
  });
  const seqNamed = (name) => project.sequences.find((s) => s.name === name);

  const first = build('Lilith', cuts);
  assert.strictEqual(first.ok, true, first.error);
  assert.strictEqual(seqNamed('Lilith').videoTracks[0].clips.numItems, 3);

  seqNamed('Lilith').videoTracks[0]._clips[0].effect = 'color correction';
  build('Cancelled', cuts);
  const untouched = seqNamed('Cancelled');
  const untouchedClip = untouched.videoTracks[0]._clips[0];
  const journal = invoke(ctx, 'beginBuild', {
    sourceSequenceId: 'src', characters: ['Lilith', 'Cancelled'], options: options
  });
  ok('records what the build is about to overwrite', () => {
    assert.strictEqual(journal.ok, true, journal.error);
    assert.strictEqual(journal.data.available, true, journal.data.reason);
    assert.strictEqual(journal.data.entries, 2);
    assert.strictEqual(journal.data.clipCount, 6);
  });
  ok('the journal is a record marker, not an assignment marker', () => {
    const labels = ownMarkerNames(seqNamed('Lilith')).filter((n) => n.indexOf('SPB ') !== 0);
    assert.strictEqual(labels.length, 0);
    assert.ok(ownMarkerNames(project.sequences.find((s) => s.sequenceID === 'src')).indexOf('SPB build') >= 0);
  });

  // Rebuild with a single cut: the sequence now holds 1 clip, the journal 3.
  const reshaped = build('Lilith', cuts.slice(0, 1));
  assert.strictEqual(reshaped.ok, true, reshaped.error);
  assert.strictEqual(seqNamed('Lilith').videoTracks[0].clips.numItems, 1);

  const undo = invoke(ctx, 'undoBuild', { sourceSequenceId: 'src' });
  ok('restores the clips the build replaced', () => {
    assert.strictEqual(undo.ok, true, undo.error + ' ' + JSON.stringify(undo.data.problems));
    assert.strictEqual(seqNamed('Lilith').videoTracks[0].clips.numItems, 3);
    assert.deepStrictEqual(
      Array.from(seqNamed('Lilith').videoTracks[0]._clips, (c) => c._insertedIn),
      [0, f(20), f(40)]
    );
  });
  ok('undo preserves clip effects and never touches characters skipped by cancellation', () => {
    assert.strictEqual(seqNamed('Lilith').videoTracks[0]._clips[0].effect, 'color correction');
    assert.strictEqual(seqNamed('Lilith').sequenceID, first.data.sequenceId);
    assert.strictEqual(seqNamed('Cancelled'), untouched);
    assert.strictEqual(untouched.videoTracks[0]._clips[0], untouchedClip);
    assert.strictEqual(undo.data.results.length, 1);
  });
  ok('undo consumes the record so it cannot be replayed', () => {
    const after = invoke(ctx, 'readBuildJournal', { sequenceId: 'src' });
    assert.strictEqual(after.data.available, false);
    const again = invoke(ctx, 'undoBuild', { sourceSequenceId: 'src' });
    assert.strictEqual(again.ok, false);
  });

  ok('deletes a sequence the build created', () => {
    const before = invoke(ctx, 'beginBuild', {
      sourceSequenceId: 'src', characters: ['Cinderella'], options: options
    });
    assert.strictEqual(before.data.available, true, before.data.reason);
    assert.strictEqual(before.data.clipCount, 0);
    const made = build('Cinderella', cuts);
    assert.strictEqual(made.ok, true, made.error);
    assert.ok(seqNamed('Cinderella'));
    const removed = invoke(ctx, 'undoBuild', { sourceSequenceId: 'src' });
    assert.strictEqual(removed.ok, true, JSON.stringify(removed.data.problems));
    assert.strictEqual(seqNamed('Cinderella'), undefined);
  });

  ok('marker cleanup keeps the build journal; only the build scope drops it', () => {
    const recorded = invoke(ctx, 'beginBuild', {
      sourceSequenceId: 'src', characters: ['Lilith'], options: options
    });
    assert.strictEqual(recorded.data.available, true, recorded.data.reason);
    assert.strictEqual(build('Lilith', cuts).ok, true);
    assert.ok(ownMarkerNames(project.sequences.find((s) => s.sequenceID === 'src')).indexOf('SPB build') >= 0);
    const markersOnly = invoke(ctx, 'clearRecords', { sequenceId: 'src', scope: 'markers' });
    assert.strictEqual(markersOnly.ok, true, markersOnly.error);
    assert.strictEqual(invoke(ctx, 'readBuildJournal', { sequenceId: 'src' }).data.available, true,
      'clearing marker history deleted the build undo record');
    const panelScope = invoke(ctx, 'clearRecords', { sequenceId: 'src', scope: 'panel' });
    assert.strictEqual(invoke(ctx, 'readBuildJournal', { sequenceId: 'src' }).data.available, true,
      'the panel scope deleted the build undo record');
    const cleared = invoke(ctx, 'clearRecords', { sequenceId: 'src', scope: 'build' });
    assert.strictEqual(cleared.ok, true, cleared.error);
    assert.ok(Array.from(cleared.data.removed).indexOf('SPB build') >= 0);
    assert.strictEqual(invoke(ctx, 'readBuildJournal', { sequenceId: 'src' }).data.available, false);
  });

  ok('does not report a marker the host refused to delete', () => {
    const recorded = invoke(ctx, 'beginBuild', {
      sourceSequenceId: 'src', characters: ['Lilith'], options: options
    });
    assert.strictEqual(recorded.data.available, true, recorded.data.reason);
    assert.strictEqual(build('Lilith', cuts).ok, true);
    const seq = project.sequences.find((s) => s.sequenceID === 'src');
    const store = seq.markers;
    const original = store.deleteMarker;
    store.deleteMarker = function () { return true; };   // claims success, removes nothing
    const cleared = invoke(ctx, 'clearRecords', { sequenceId: 'src', scope: 'build' });
    assert.strictEqual(cleared.ok, true, cleared.error);
    assert.deepStrictEqual(Array.from(cleared.data.removed), [],
      'a delete the host ignored was reported as removed');
    store.deleteMarker = original;
    assert.strictEqual(invoke(ctx, 'readBuildJournal', { sequenceId: 'src' }).data.available, true,
      'the record survived but was no longer readable');
  });

  ok('a new beginBuild replaces the previous journal', () => {
    const first = invoke(ctx, 'beginBuild', {
      sourceSequenceId: 'src', characters: ['Lilith'], options: options
    });
    assert.strictEqual(first.data.available, true, first.data.reason);
    assert.strictEqual(first.data.clipCount, 3);
    // Rebuild with one cut, then record again: undo must describe the content
    // that exists now, not the build before it.
    const reshaped = build('Lilith', cuts.slice(0, 1));
    assert.strictEqual(reshaped.ok, true, reshaped.error);
    const second = invoke(ctx, 'beginBuild', {
      sourceSequenceId: 'src', characters: ['Lilith'], options: options
    });
    assert.strictEqual(second.data.clipCount, 1);
  });

  ok('refuses to promise an undo for versioned builds and clears the older record', () => {
    assert.strictEqual(build('Lilith', cuts).ok, true);
    assert.strictEqual(invoke(ctx, 'readBuildJournal', { sequenceId: 'src' }).data.available, true);
    const versioned = invoke(ctx, 'beginBuild', {
      sourceSequenceId: 'src', characters: ['Lilith'],
      options: Object.assign({}, options, { existingPolicy: 'version' })
    });
    assert.strictEqual(versioned.data.available, false);
    assert.match(versioned.data.reason, /Versioned copies/);
    assert.strictEqual(invoke(ctx, 'readBuildJournal', { sequenceId: 'src' }).data.available, false,
      'the versioned build left an older undo record on the sequence');
  });
}

{
  const project = makeProject();
  buildSourceSequence(project);
  const ctx = loadHost(project);
  const cuts = invoke(ctx, 'scanSequence', { sequenceId: 'src', mode: 'clips' }).data.cuts;
  const opts = { existingPolicy: 'reuse', audioMode: 'none' };
  const build = (character, options) => invoke(ctx, 'buildCharacter', {
    sourceSequenceId: 'src', character, cuts, options
  });

  ok('keeps a complete copy at the original name after a partial clear', () => {
    const first = build('Partial', opts);
    assert.strictEqual(first.ok, true, first.error);
    const original = project.sequences.find((seq) => seq.sequenceID === first.data.sequenceId);
    original.videoTracks[0]._clips[1].effect = 'retimed';
    original._failCloneRemovalAt = 1;
    const fallback = build('Partial', opts);
    assert.strictEqual(fallback.ok, true, fallback.error);
    assert.strictEqual(fallback.data.sequenceName, 'Partial (2)');
    const restored = project.sequences.find((seq) => seq.name === 'Partial');
    assert.strictEqual(restored, original);
    assert.strictEqual(restored.videoTracks[0]._clips.length, 3);
    assert.strictEqual(restored.videoTracks[0]._clips[1].effect, 'retimed');
  });

  for (const mode of ['refused', 'silent no-op']) {
    ok('linked audio ' + mode + ' cannot produce a complete manifest', () => {
      const first = build(mode, opts);
      const target = project.sequences.find((seq) => seq.sequenceID === first.data.sequenceId);
      target.audioTracks[0]._refuseOverwrite = mode === 'refused';
      target.audioTracks[0]._silent = mode !== 'refused';
      const linked = { existingPolicy: 'reuse', audioMode: 'linked' };
      const next = build(mode, linked);
      assert.strictEqual(next.ok, true, next.error);
      assert.strictEqual(next.data.verified, false);
      assert.strictEqual(next.data.manifest.complete, false);
      const validation = invoke(ctx, 'validateJob', {
        sourceSequenceId: 'src', characters: [{ character: mode, cuts }], options: linked
      });
      assert.strictEqual(validation.data.characters[0].unchanged, false);
    });
  }
}

/* ── 29. Bins for a batch build ─────────────────────────────────────── */
console.log('\nBins for a batch build');
{
  const project = makeProject();
  buildSourceSequence(project);
  const ctx = loadHost(project);
  const cuts = invoke(ctx, 'scanSequence', { sequenceId: 'src', videoTrackIndex: 0, mode: 'clips' }).data.cuts;
  const options = {
    rootBinName: 'Character Scenepacks', perCharBin: false, namePattern: '{character}',
    existingPolicy: 'reuse', placement: 'contiguous', audioMode: 'none'
  };
  invoke(ctx, 'buildCharacter', { sourceSequenceId: 'src', character: 'Lilith', cuts: cuts, options: options });

  const all = invoke(ctx, 'binSequences', {});
  ok('lists the bins and how many sequences each holds', () => {
    assert.strictEqual(all.ok, true, all.error);
    const root = all.data.bins.find((b) => b.path === 'Character Scenepacks');
    assert.ok(root, 'the build bin is missing: ' + JSON.stringify(all.data.bins));
    assert.strictEqual(root.sequenceCount, 1);
  });
  ok('lists the sequences a batch would build', () => {
    const inBin = invoke(ctx, 'binSequences', { binPath: 'Character Scenepacks' });
    assert.strictEqual(inBin.ok, true, inBin.error);
    assert.strictEqual(inBin.data.sequences.length, 1);
    assert.strictEqual(inBin.data.sequences[0].name, 'Lilith');
    assert.strictEqual(inBin.data.sequences[0].clipCount, 3);
  });
  ok('reports a bin that no longer exists instead of returning nothing', () => {
    const missing = invoke(ctx, 'binSequences', { binPath: 'Character Scenepacks / Nope' });
    assert.strictEqual(missing.ok, false);
    assert.match(missing.error, /no longer in the project/);
  });
  ok('says how many bins a deep project hides', () => {
    const deep = makeProject();
    buildSourceSequence(deep);
    let node = deep.rootItem;
    for (let i = 0; i < 9; i++) { node = node.createBin('L' + i); }
    node.createBin('Hidden');
    const host = loadHost(deep);
    const res = invoke(host, 'binSequences', {});
    assert.strictEqual(res.ok, true, res.error);
    assert.strictEqual(res.data.depthLimit, 6);
    assert.ok(res.data.truncated >= 1, 'the hidden bins were not reported');
  });
}

/* ── 30. Character reference bins ───────────────────────────────────── */
console.log('\nCharacter reference bins');
{
  const project = makeProject();
  buildSourceSequence(project);
  const ctx = loadHost(project);
  const cuts = invoke(ctx, 'scanSequence', { sequenceId: 'src', videoTrackIndex: 0, mode: 'clips' }).data.cuts;
  const options = {
    rootBinName: 'Character Scenepacks', perCharBin: true, namePattern: '{character}',
    existingPolicy: 'reuse', placement: 'contiguous', audioMode: 'none'
  };
  const built = invoke(ctx, 'buildCharacter', {
    sourceSequenceId: 'src', character: 'Lilith', cuts: cuts, options: options
  });
  assert.strictEqual(built.ok, true, built.error);
  const root = project.rootItem._children.find((b) => b.name === 'Character Scenepacks');
  assert.ok(root && root._children.some((b) => b.name === 'Lilith'), 'the build did not make the bin');

  const renamed = invoke(ctx, 'renameCharacterBin', {
    from: 'Lilith', to: 'Lilith Prime', options: options
  });
  ok('renames the character bin to the reference name', () => {
    assert.strictEqual(renamed.ok, true, renamed.error);
    assert.strictEqual(renamed.data.renamed, true, renamed.data.reason);
    assert.strictEqual(renamed.data.verified, true);
    assert.strictEqual(renamed.data.path, 'Character Scenepacks / Lilith Prime');
    assert.strictEqual(renamed.data.sequenceCount, 1);
    assert.deepStrictEqual(Array.from(root._children, (b) => b.name), ['Lilith Prime']);
  });
  ok('the sequences inside the renamed bin are untouched', () => {
    assert.strictEqual(root._children[0]._children.length, 1);
    assert.ok(project.sequences.some((s) => s.name === 'Lilith'));
  });
  ok('renaming to the same name changes nothing', () => {
    const same = invoke(ctx, 'renameCharacterBin', {
      from: 'Lilith Prime', to: 'Lilith Prime', options: options
    });
    assert.strictEqual(same.ok, true, same.error);
    assert.strictEqual(same.data.renamed, false);
    assert.match(same.data.reason, /already/);
  });
  ok('refuses to overwrite a bin whose name is taken', () => {
    root.createBin('Cinderella');
    const clash = invoke(ctx, 'renameCharacterBin', {
      from: 'Lilith Prime', to: 'Cinderella', options: options
    });
    assert.strictEqual(clash.ok, true, clash.error);
    assert.strictEqual(clash.data.conflict, true);
    assert.strictEqual(clash.data.renamed, false);
    assert.deepStrictEqual(Array.from(root._children, (b) => b.name), ['Lilith Prime', 'Cinderella']);
  });
  ok('reports a missing bin and creates nothing', () => {
    const before = root._children.length;
    const missing = invoke(ctx, 'renameCharacterBin', {
      from: 'Priscilla', to: 'Priscilla Prime', options: options
    });
    assert.strictEqual(missing.ok, true, missing.error);
    assert.strictEqual(missing.data.renamed, false);
    assert.match(missing.data.reason, /no bin named/i);
    assert.strictEqual(root._children.length, before);
  });
  ok('does nothing when per-character bins are off', () => {
    const off = invoke(ctx, 'renameCharacterBin', {
      from: 'Lilith Prime', to: 'Lilith', options: Object.assign({}, options, { perCharBin: false })
    });
    assert.strictEqual(off.data.renamed, false);
    assert.match(off.data.reason, /per-character bins are off/i);
  });
  ok('refuses an unusable name before touching the project', () => {
    const bad = invoke(ctx, 'renameCharacterBin', {
      from: 'Lilith Prime', to: 'Lilith/V2', options: options
    });
    assert.strictEqual(bad.ok, false);
    assert.match(bad.error, /cannot use in a bin name/);
    assert.ok(root._children.some((b) => b.name === 'Lilith Prime'));
  });
  ok('reports a missing root bin instead of creating one', () => {
    const empty = makeProject();
    buildSourceSequence(empty);
    const host2 = loadHost(empty);
    const res = invoke(host2, 'renameCharacterBin', {
      from: 'Lilith', to: 'Other', options: options
    });
    assert.strictEqual(res.ok, true, res.error);
    assert.strictEqual(res.data.renamed, false);
    assert.match(res.data.reason, /no "Character Scenepacks" bin/i);
    assert.strictEqual(empty.rootItem._children.map((b) => b.name).indexOf('Character Scenepacks'), -1);
  });
  ok('renames the sequence a build made when it carries the old character name', () => {
    const fresh = makeProject();
    buildSourceSequence(fresh);
    const host3 = loadHost(fresh);
    const list = invoke(host3, 'scanSequence', { sequenceId: 'src', videoTrackIndex: 0, mode: 'clips' }).data.cuts;
    const builtFresh = invoke(host3, 'buildCharacter', {
      sourceSequenceId: 'src', character: 'Lilith', cuts: list, options: options
    });
    assert.strictEqual(builtFresh.ok, true, builtFresh.error);
    const out = invoke(host3, 'renameCharacterBin', {
      from: 'Lilith', to: 'Lilith Prime',
      sequenceFrom: 'Lilith', sequenceTo: 'Lilith Prime', options: options
    });
    assert.strictEqual(out.data.renamed, true, out.data.reason);
    assert.strictEqual(out.data.sequenceRenamed, true, out.data.reason);
    const bin = fresh.rootItem._children.find((b) => b.name === 'Character Scenepacks')._children[0];
    assert.deepStrictEqual(Array.from(bin._children, (c) => c.name), ['Lilith Prime']);
    assert.ok(fresh.sequences.some((s) => s.name === 'Lilith Prime'));
    assert.ok(!fresh.sequences.some((s) => s.name === 'Lilith'));
  });
  ok('leaves a sequence alone when its name does not match', () => {
    const custom = makeProject();
    buildSourceSequence(custom);
    const host4 = loadHost(custom);
    const list = invoke(host4, 'scanSequence', { sequenceId: 'src', videoTrackIndex: 0, mode: 'clips' }).data.cuts;
    invoke(host4, 'buildCharacter', {
      sourceSequenceId: 'src', character: 'Lilith', cuts: list, options: options
    });
    const out = invoke(host4, 'renameCharacterBin', {
      from: 'Lilith', to: 'Lilith Prime',
      sequenceFrom: 'Lilith Scenepack 2026', sequenceTo: 'Lilith Prime Scenepack 2026', options: options
    });
    assert.strictEqual(out.data.renamed, true, out.data.reason);
    assert.strictEqual(out.data.sequenceRenamed, false);
    assert.ok(custom.sequences.some((s) => s.name === 'Lilith'));
  });

  ok('the next build finds the renamed bin instead of creating a second one', () => {
    const again = invoke(ctx, 'buildCharacter', {
      sourceSequenceId: 'src', character: 'Lilith Prime', cuts: cuts, options: options
    });
    assert.strictEqual(again.ok, true, again.error);
    assert.strictEqual(root._children.filter((b) => b.name === 'Lilith Prime').length, 1);
    assert.strictEqual(root._children.filter((b) => b.name === 'Lilith').length, 0);
  });
}

/* ── 31. Character reference store (state.js) ──────────────────────── */
console.log('\nCharacter reference store');
{
  const store = {};
  const win = {
    localStorage: {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: (k) => { delete store[k]; }
    }
  };
  const sandbox = { window: win, JSON, Math, Date, String, Number, Object, Array, isFinite, parseInt, parseFloat };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'extension/js/timecode.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'extension/js/state.js'), 'utf8'), ctx);
  const S = win.SPBState;
  const PHOTO = 'data:image/png;base64,AAAA';

  ok('takes a character name from a reference photo path', () => {
    assert.strictEqual(S.nameFromPhotoPath('C:\\refs\\Lilith_ref.png'), 'Lilith');
    assert.strictEqual(S.nameFromPhotoPath('/home/u/refs/Mr_Robot reference.jpg'), 'Mr Robot');
    assert.strictEqual(S.nameFromPhotoPath('/home/u/refs/Photo.png'), 'Photo', 'a character called Photo keeps its name');
    assert.strictEqual(S.nameFromPhotoPath(''), '');
  });

  ok('stores a reference without mutating the map it was given', () => {
    const empty = {};
    const one = S.setReference(empty, 'Lilith', PHOTO, '2026-12-06T00:00:00Z');
    assert.deepStrictEqual(Object.keys(empty), []);
    assert.strictEqual(S.referenceFor(one, 'lilith').photo, PHOTO);
    const removed = S.removeReference(one, 'LILITH');
    assert.deepStrictEqual(Object.keys(removed), []);
    assert.strictEqual(S.referenceFor(one, 'lilith').photo, PHOTO, 'remove must not edit the caller\u2019s map');
  });

  ok('refuses photos that are not small data URLs', () => {
    assert.strictEqual(S.checkReferenceRoom({}, 'Lilith', 'https://example.com/a.png').ok, false);
    assert.strictEqual(S.checkReferenceRoom({}, 'Lilith', 'file:///C:/a.png').ok, false);
    assert.strictEqual(S.checkReferenceRoom({}, 'Lilith', 'data:image/png;base64,' + 'A'.repeat(500 * 1024)).ok, false);
    assert.strictEqual(S.checkReferenceRoom({}, 'Lilith', PHOTO).ok, true);
  });

  ok('renames a reference and keeps the photo', () => {
    const map = S.setReference({}, 'Lilith', PHOTO, 'x');
    const moved = S.renameReference(map, 'lilith', 'Lilith Prime');
    assert.strictEqual(S.referenceFor(moved, 'Lilith Prime').photo, PHOTO);
    assert.strictEqual(S.referenceFor(moved, 'Lilith'), null);
    assert.strictEqual(S.referenceFor(map, 'Lilith').photo, PHOTO, 'the old map must be untouched');
  });

  ok('renames a character in the roster and every assignment', () => {
    const out = S.renameCharacterNames(
      ['Lilith', 'Cinderella'],
      { 1: ['Lilith', 'Cinderella'], 2: ['lilith'] },
      'Lilith', 'Lilith Prime'
    );
    // Array.from(): arrays made inside the vm have their own prototype, which
    // deepStrictEqual refuses even when the contents match.
    assert.deepStrictEqual(Array.from(out.characters), ['Lilith Prime', 'Cinderella']);
    assert.strictEqual(JSON.stringify(out.assignments),
      JSON.stringify({ 1: ['Lilith Prime', 'Cinderella'], 2: ['Lilith Prime'] }));
  });

  ok('drops a corrupt reference photo on load instead of rendering it', () => {
    store[S.REFS_KEY] = JSON.stringify({
      lilith: { name: 'Lilith', photo: 'javascript:alert(1)', addedAt: '' },
      cindy: { name: 'Cinderella', photo: PHOTO, addedAt: 'x' },
      junk: { name: '', photo: PHOTO }
    });
    const loaded = S.loadReferences();
    // The bad photo is dropped, the name stays: "name only" is a real state.
    assert.deepStrictEqual(Object.keys(loaded).sort(), ['cinderella', 'lilith']);
    assert.strictEqual(loaded.lilith.photo, '');
    assert.strictEqual(loaded.cinderella.photo, PHOTO);
  });
}

console.log('\n' + checks + ' checks passed.');

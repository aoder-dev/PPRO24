/*
 * ============================================================================
 *  hostscript.jsx — Character Scenepack Builder (Premiere Pro 2024, ExtendScript)
 * ============================================================================
 *
 *  Loaded by the CEP panel (manifest <ScriptPath>, or $.evalFile from bridge.js).
 *  Exposes exactly one entry point:
 *
 *      $._scenepack.invoke(commandName, jsonArgsString) -> jsonResultString
 *
 *  Commands
 *      ping              -> host/version probe
 *      getSequences      -> every sequence in the project + the active one
 *      scanSequence      -> cut list from V(n) clips, or from scene markers
 *      validateJob       -> dry-run of the build plan (no project changes)
 *      buildCharacter    -> one character: bin + sequence + contiguous inserts
 *      writeMarkers      -> sync assignments to sequence markers on the Main (Cut)
 *      readMarkerMemory  -> previous names + undo snapshot stored on the sequence
 *      clearMarkerMemory -> forget the stored undo history for one prefix
 *      previewPlan       -> the exact insert plan (times, names) without building
 *      readSettings      -> panel settings + roster stored on the sequence
 *      writeSettings     -> store the panel settings + roster on the sequence
 *      projectRecords    -> inventory of the records stored on every sequence
 *      clearRecords      -> drop the settings/history records of one sequence
 *      clearMarkers      -> remove only the markers written under a prefix
 *      selfTest          -> create a throwaway bin/sequence, verify the DOM, delete it
 *
 *  Everything is deliberately stateless apart from two caches (media items and
 *  media durations); the panel may abort the job at any character boundary.
 *
 *  ExtendScript is ES3: no JSON, no Array#map/filter/indexOf, no const/let,
 *  no String#trim. Helpers below cover those gaps explicitly.
 * ============================================================================
 */

var SPB_VERSION = '4.0.0';
var SPB_TPS = 254016000000;   // Premiere's ticks per second
var SPB_MEDIA = {};           // nodeId -> ProjectItem (live references)
var SPB_DURATIONS = {};       // nodeId -> media duration in ticks

/* ---------------------------------------------------------------------------
 * JSON (ExtendScript ships no JSON object)
 * ------------------------------------------------------------------------- */
var SPB_JSON = (function () {
    var ESC = { '"': '\\"', '\\': '\\\\', '\b': '\\b', '\f': '\\f', '\n': '\\n', '\r': '\\r', '\t': '\\t' };

    function quote(s) {
        var out = '"', i, c, code, hex;
        for (i = 0; i < s.length; i++) {
            c = s.charAt(i);
            if (ESC[c]) {
                out += ESC[c];
            } else {
                code = s.charCodeAt(i);
                if (code < 32) {
                    hex = code.toString(16);
                    while (hex.length < 4) { hex = '0' + hex; }
                    out += '\\u' + hex;
                } else {
                    out += c;
                }
            }
        }
        return out + '"';
    }

    function stringify(value) {
        var t = typeof value, i, parts, keys, k;
        if (value === null || value === undefined) { return 'null'; }
        if (t === 'number') { return isFinite(value) ? String(value) : 'null'; }
        if (t === 'boolean') { return value ? 'true' : 'false'; }
        if (t === 'string') { return quote(value); }
        if (value instanceof Array) {
            parts = [];
            for (i = 0; i < value.length; i++) { parts.push(stringify(value[i])); }
            return '[' + parts.join(',') + ']';
        }
        if (t === 'object') {
            keys = [];
            for (k in value) { if (value.hasOwnProperty(k)) { keys.push(k); } }
            parts = [];
            for (i = 0; i < keys.length; i++) {
                parts.push(quote(keys[i]) + ':' + stringify(value[keys[i]]));
            }
            return '{' + parts.join(',') + '}';
        }
        return 'null';
    }

    function parse(text) {
        var at = 0;

        function fail(msg) { throw new Error('JSON: ' + msg + ' at ' + at); }
        function ws() { while (at < text.length && ' \t\n\r'.indexOf(text.charAt(at)) >= 0) { at++; } }

        function value() {
            ws();
            var c = text.charAt(at);
            if (c === '{') { return object(); }
            if (c === '[') { return array(); }
            if (c === '"') { return str(); }
            if (c === '-' || (c >= '0' && c <= '9')) { return number(); }
            if (text.substr(at, 4) === 'true') { at += 4; return true; }
            if (text.substr(at, 5) === 'false') { at += 5; return false; }
            if (text.substr(at, 4) === 'null') { at += 4; return null; }
            fail('unexpected ' + c);
        }

        function object() {
            var out = {}, key, val;
            at++; ws();
            if (text.charAt(at) === '}') { at++; return out; }
            while (at < text.length) {
                ws();
                if (text.charAt(at) !== '"') { fail('expected a key'); }
                key = str();
                ws();
                if (text.charAt(at) !== ':') { fail('expected :'); }
                at++;
                val = value();
                out[key] = val;
                ws();
                if (text.charAt(at) === ',') { at++; continue; }
                if (text.charAt(at) === '}') { at++; return out; }
                fail('expected , or }');
            }
            fail('unterminated object');
        }

        function array() {
            var out = [], val;
            at++; ws();
            if (text.charAt(at) === ']') { at++; return out; }
            while (at < text.length) {
                val = value();
                out.push(val);
                ws();
                if (text.charAt(at) === ',') { at++; continue; }
                if (text.charAt(at) === ']') { at++; return out; }
                fail('expected , or ]');
            }
            fail('unterminated array');
        }

        function str() {
            var out = '', c, code;
            at++;
            while (at < text.length) {
                c = text.charAt(at++);
                if (c === '"') { return out; }
                if (c === '\\') {
                    c = text.charAt(at++);
                    if (c === 'u') {
                        code = parseInt(text.substr(at, 4), 16);
                        at += 4;
                        out += String.fromCharCode(code);
                    } else if (c === 'n') { out += '\n'; }
                    else if (c === 't') { out += '\t'; }
                    else if (c === 'r') { out += '\r'; }
                    else if (c === 'b') { out += '\b'; }
                    else if (c === 'f') { out += '\f'; }
                    else { out += c; }
                } else {
                    out += c;
                }
            }
            fail('unterminated string');
        }

        function number() {
            var start = at, c, n;
            while (at < text.length) {
                c = text.charAt(at);
                if ((c >= '0' && c <= '9') || c === '-' || c === '+' || c === '.' || c === 'e' || c === 'E') { at++; }
                else { break; }
            }
            n = Number(text.substring(start, at));
            if (!isFinite(n)) { fail('bad number'); }
            return n;
        }

        return value();
    }

    return { stringify: stringify, parse: parse, quote: quote };
})();

/* ---------------------------------------------------------------------------
 * Small utilities
 * ------------------------------------------------------------------------- */
function spbMsg(e) {
    try { return (e && e.message) ? String(e.message) : String(e); } catch (x) { return 'unknown error'; }
}

function spbNum(v) {
    var n = Number(v);
    return isFinite(n) ? n : 0;
}

function spbTrim(s) {
    var out = String(s == null ? '' : s);
    while (out.length && ' \t\r\n'.indexOf(out.charAt(0)) >= 0) { out = out.substring(1); }
    while (out.length && ' \t\r\n'.indexOf(out.charAt(out.length - 1)) >= 0) { out = out.substring(0, out.length - 1); }
    return out;
}

function spbSanitizeName(name) {
    var out = spbTrim(String(name == null ? '' : name));
    out = out.replace(/[\\\/:*?"<>\|]/g, '-');
    out = out.replace(/\s+/g, ' ');
    return spbTrim(out);
}

/** Time object | number -> ticks. */
function spbTicks(timeish) {
    if (timeish === null || timeish === undefined) { return 0; }
    if (typeof timeish === 'number') { return Math.round(timeish); }
    var v = 0;
    try { v = timeish.ticks; } catch (e) { v = 0; }
    if (!v) {
        try { v = timeish.seconds * SPB_TPS; } catch (e2) { v = 0; }
    }
    return Math.round(spbNum(v));
}

function spbFrameTicks(fps) {
    if (!fps || fps <= 0) { return Math.round(SPB_TPS / 25); }
    return Math.round(SPB_TPS / fps);
}

function spbSnapFloor(ticks, frame) {
    if (!frame) { return ticks; }
    return Math.floor(ticks / frame) * frame;
}

function spbSnapCeil(ticks, frame) {
    if (!frame) { return ticks; }
    return Math.ceil(ticks / frame) * frame;
}

function spbPad2(n) { return (n < 10 ? '0' : '') + n; }

/**
 * Frames per second from a SequenceSettings.videoFrameRate value.
 * Premiere returns a Time object that represents ONE FRAME, so `ticks` is the
 * frame duration (e.g. 8475667200 at 29.97) and `seconds` is 1/fps — not the
 * frame rate itself. Plain numbers / seconds-style values are accepted too.
 */
function spbFpsFromSetting(value) {
    if (value === null || value === undefined) { return 0; }
    if (typeof value === 'number') { return isFinite(value) && value > 0 ? value : 0; }
    var ticks = 0, seconds = 0;
    try { ticks = spbNum(value.ticks); } catch (e) { ticks = 0; }
    if (ticks > 0) { return SPB_TPS / ticks; }
    try { seconds = spbNum(value.seconds); } catch (e2) { seconds = 0; }
    if (seconds > 0) { return seconds > 1 ? seconds : 1 / seconds; }
    return spbNum(value);
}

/**
 * Rate (Hz) from a Time object such as SequenceSettings.audioSampleRate, where
 * ticks is one sample (5,760,000 at 44.1 kHz) and seconds is 1/rate.
 */
function spbRateFromTime(value) {
    if (value === null || value === undefined) { return 0; }
    if (typeof value === 'number') { return isFinite(value) ? value : 0; }
    var ticks = 0, seconds = 0;
    try { ticks = spbNum(value.ticks); } catch (e) { ticks = 0; }
    if (ticks > 0) { return SPB_TPS / ticks; }
    try { seconds = spbNum(value.seconds); } catch (e2) { seconds = 0; }
    return seconds > 0 ? 1 / seconds : 0;
}

/** Pixel aspect ratio: Premiere reports "1:1" / "4:3", older hosts a number. */
function spbParseRatio(value) {
    if (value === null || value === undefined) { return 0; }
    if (typeof value === 'number') { return spbNum(value); }
    var text = spbTrim(value);
    if (!text) { return 0; }
    var m = text.match(/^([0-9]*\.?[0-9]+)\s*[:/]\s*([0-9]*\.?[0-9]+)$/);
    if (m) {
        var denominator = spbNum(m[2]);
        return denominator ? spbNum(m[1]) / denominator : 0;
    }
    return spbNum(text);
}

function spbGuid() {
    var stamp = new Date().getTime().toString(16);
    var rand = Math.floor(Math.random() * 4294967295).toString(16);
    return 'spb-' + stamp + '-' + rand;
}

function spbEnsureProject() {
    if (!app.project) {
        throw new Error('Open a Premiere Pro project first.');
    }
}

/* ---------------------------------------------------------------------------
 * Sequence helpers
 * ------------------------------------------------------------------------- */
function spbAllSequences() {
    spbEnsureProject();
    var list = [], seqs, i;
    try { seqs = app.project.sequences; } catch (e) { return list; }
    for (i = 0; i < seqs.numSequences; i++) { list.push(seqs[i]); }
    return list;
}

function spbResolveSequence(sequenceId) {
    var id = sequenceId ? String(sequenceId) : '';
    var seqs = spbAllSequences(), i;
    if (id) {
        for (i = 0; i < seqs.length; i++) {
            if (String(seqs[i].sequenceID) === id) { return seqs[i]; }
        }
        return null;
    }
    try {
        if (app.project.activeSequence) { return app.project.activeSequence; }
    } catch (e) { /* no active sequence */ }
    return null;
}

function spbActiveSequenceId() {
    try {
        if (app.project.activeSequence) { return String(app.project.activeSequence.sequenceID); }
    } catch (e) { /* none */ }
    return '';
}

function spbDescribeSequence(sequence) {
    var info = {
        sequenceId: '', name: '', fps: 0, width: 0, height: 0, par: 0,
        audioChannels: 0, audioSampleRate: 0, durationTicks: 0,
        videoTracks: 0, audioTracks: 0, fpsSource: 'sequence'
    };
    try { info.sequenceId = String(sequence.sequenceID); } catch (e0) { /* keep blank */ }
    try { info.name = String(sequence.name); } catch (e1) { info.name = ''; }
    try { info.durationTicks = spbTicks(sequence.end); } catch (e2) { /* unknown */ }
    try { info.videoTracks = sequence.videoTracks.numTracks; } catch (e3) { /* unknown */ }
    try { info.audioTracks = sequence.audioTracks.numTracks; } catch (e4) { /* unknown */ }

    var s = null;
    try { s = sequence.getSettings(); } catch (e5) { s = null; }
    if (s) {
        info.width = spbNum(s.videoFrameWidth);
        info.height = spbNum(s.videoFrameHeight);
        info.par = spbParseRatio(s.videoPixelAspectRatio);
        info.audioChannels = spbNum(s.audioChannelCount);
        info.audioSampleRate = spbRateFromTime(s.audioSampleRate);
        info.fps = spbFpsFromSetting(s.videoFrameRate);
        if (!info.fps) {
            var tb = spbTicks(s.videoTimebase);
            if (tb > 0) { info.fps = SPB_TPS / tb; }
        }
    }
    if (!info.fps || info.fps < 1 || info.fps > 240) {
        info.fps = 25;
        info.fpsSource = 'fallback';
    }
    info.fps = Math.round(info.fps * 1000) / 1000;
    return info;
}

/** Compares a freshly made sequence against the Main (Cut) sequence. */
function spbCompareSettings(sourceSequence, targetSequence) {
    var want = null, got = null, out = { mismatches: [] }, i, w, g;
    try { want = sourceSequence.getSettings(); } catch (e) { want = null; }
    try { got = targetSequence.getSettings(); } catch (e2) { got = null; }
    if (!want || !got) {
        out.mismatches.push('sequence settings are not readable on this host');
        return out;
    }
    var numeric = [
        ['width', 'videoFrameWidth', spbNum],
        ['height', 'videoFrameHeight', spbNum],
        ['par', 'videoPixelAspectRatio', spbParseRatio],
        ['audioChannels', 'audioChannelCount', spbNum],
        ['audioSampleRate', 'audioSampleRate', spbRateFromTime]
    ];
    for (i = 0; i < numeric.length; i++) {
        w = numeric[i][2](want[numeric[i][1]]);
        g = numeric[i][2](got[numeric[i][1]]);
        out[numeric[i][0]] = { want: w, got: g };
        // A sequence made moments ago can report 0 for a setting it cannot read
        // yet (audioSampleRate is the usual one). That is not a mismatch; the
        // fps comparison below is guarded the same way.
        if (!w || !g) { continue; }
        if (Math.abs(w - g) > 0.001) {
            out.mismatches.push(numeric[i][0] + ' is ' + g + ', Main (Cut) is ' + w);
        }
    }
    var wantFps = spbFpsFromSetting(want.videoFrameRate);
    var gotFps = spbFpsFromSetting(got.videoFrameRate);
    out.fps = { want: wantFps, got: gotFps };
    if (wantFps && gotFps && Math.abs(wantFps - gotFps) > 0.02) {
        out.mismatches.push('fps is ' + gotFps + ', Main (Cut) is ' + wantFps);
    }
    return out;
}

/* ---------------------------------------------------------------------------
 * Media (source clip) resolution
 * ------------------------------------------------------------------------- */
function spbItemNodeId(item) {
    try { return String(item.nodeId); } catch (e) { return ''; }
}

function spbMediaPath(item) {
    try { return String(item.getMediaPath()); } catch (e) { return ''; }
}

function spbItemName(item) {
    try { return String(item.name); } catch (e) { return ''; }
}

/** Registers every timeline source item so later calls can find them by id. */
function spbWarmMediaRegistry(sequence) {
    if (!sequence) { return; }
    var t, i, clips, item;
    try {
        for (t = 0; t < sequence.videoTracks.numTracks; t++) {
            clips = sequence.videoTracks[t].clips;
            for (i = 0; i < clips.numItems; i++) {
                try {
                    item = clips[i].projectItem;
                    if (item) { SPB_MEDIA[spbItemNodeId(item)] = item; }
                } catch (e) { /* skip unreadable items */ }
            }
        }
    } catch (e2) { /* track collection unavailable */ }
    try {
        for (t = 0; t < sequence.audioTracks.numTracks; t++) {
            clips = sequence.audioTracks[t].clips;
            for (i = 0; i < clips.numItems; i++) {
                try {
                    item = clips[i].projectItem;
                    if (item) { SPB_MEDIA[spbItemNodeId(item)] = item; }
                } catch (e3) { /* skip */ }
            }
        }
    } catch (e4) { /* no audio tracks */ }
}

function spbSearchTree(item, predicate, depth) {
    if (!item || depth > 24) { return null; }
    var hit = false;
    try { hit = predicate(item); } catch (e) { hit = false; }
    if (hit) { return item; }
    var children = null;
    try { children = item.children; } catch (e2) { return null; }
    if (!children) { return null; }
    var i, found;
    for (i = 0; i < children.numItems; i++) {
        found = spbSearchTree(children[i], predicate, (depth || 0) + 1);
        if (found) { return found; }
    }
    return null;
}

/** Finds the master ProjectItem behind a scanned cut. */
function spbFindMedia(cut) {
    spbEnsureProject();
    var id = cut.mediaId ? String(cut.mediaId) : '';
    if (id && SPB_MEDIA[id]) {
        try {
            if (spbItemNodeId(SPB_MEDIA[id]) === id) { return SPB_MEDIA[id]; }
        } catch (e) { /* stale reference, fall through */ }
        delete SPB_MEDIA[id];
    }

    var path = cut.mediaPath ? String(cut.mediaPath).toLowerCase() : '';
    var hit = null;
    if (path) {
        hit = spbSearchTree(app.project.rootItem, function (item) {
            var p = spbMediaPath(item);
            return p ? p.toLowerCase() === path : false;
        }, 0);
    }
    if (!hit && cut.mediaName) {
        var name = String(cut.mediaName);
        hit = spbSearchTree(app.project.rootItem, function (item) {
            return spbItemName(item) === name && spbMediaPath(item) !== '';
        }, 0);
    }
    if (hit) {
        var hitId = spbItemNodeId(hit);
        if (hitId) { SPB_MEDIA[hitId] = hit; }
    }
    return hit;
}

/**
 * Full media length in ticks.
 *   1. XMP Column.Intrinsic.MediaDuration when the host exposes it.
 *   2. The item's out point (equals media end for unmarked footage).
 * Returns 0 when unknown — callers then refuse to extend the tail.
 */
function spbMediaDuration(item, nodeId) {
    var key = nodeId ? String(nodeId) : '';
    if (key && SPB_DURATIONS[key] !== undefined) { return SPB_DURATIONS[key]; }

    var dur = 0;
    try {
        var xmp = item.getProjectMetadata();
        if (xmp) {
            var m = String(xmp).match(/Column\.Intrinsic\.MediaDuration>(\d+)</);
            if (m) { dur = spbNum(m[1]); }
        }
    } catch (e) { /* no XMP */ }
    if (!dur) {
        // No mediaType: documented to return the out point for all media.
        try { dur = spbTicks(item.getOutPoint()); } catch (e2) { dur = 0; }
    }
    if (dur < 0) { dur = 0; }
    // Cache only known lengths; an offline item may become readable later.
    if (key && dur > 0) { SPB_DURATIONS[key] = dur; }
    return dur;
}

/* ---------------------------------------------------------------------------
 * Scan: cut clips on a video track
 * ------------------------------------------------------------------------- */
function spbClipName(clip, item) {
    var name = '';
    try { name = spbTrim(clip.name); } catch (e) { name = ''; }
    if (!name) { name = spbItemName(item); }
    if (!name) { name = '(unnamed)'; }
    return name;
}

/** True when an audio clip starts/ends within a frame of the given range. */
function spbHasLinkedAudio(sequence, start, end, fps) {
    var tol = Math.max(1, spbFrameTicks(fps));
    var t, i, clips, cs, ce;
    try {
        for (t = 0; t < sequence.audioTracks.numTracks; t++) {
            clips = sequence.audioTracks[t].clips;
            for (i = 0; i < clips.numItems; i++) {
                cs = spbTicks(clips[i].start);
                ce = spbTicks(clips[i].end);
                if (Math.abs(cs - start) <= tol && Math.abs(ce - end) <= tol) { return true; }
            }
        }
    } catch (e) { /* no audio tracks */ }
    return false;
}

function spbReadClipCuts(sequence, track, info, trackIndex) {
    var out = [], i, clip, start, end, inPoint, outPoint, item, mediaId;
    var clips = null;
    try { clips = track.clips; } catch (e) { return out; }
    if (!clips) { return out; }

    for (i = 0; i < clips.numItems; i++) {
        clip = clips[i];
        start = 0; end = 0; inPoint = 0; outPoint = 0; item = null;
        try { start = spbTicks(clip.start); } catch (e1) { continue; }
        try { end = spbTicks(clip.end); } catch (e2) { continue; }
        if (!(end > start)) { continue; }
        try { item = clip.projectItem; } catch (e3) { item = null; }
        if (!item) { continue; }        // gap / adjustment layer without media
        try { inPoint = spbTicks(clip.inPoint); } catch (e4) { inPoint = 0; }
        try { outPoint = spbTicks(clip.outPoint); } catch (e5) { outPoint = 0; }
        if (outPoint <= inPoint) { outPoint = inPoint + (end - start); }

        mediaId = spbItemNodeId(item);
        if (mediaId) { SPB_MEDIA[mediaId] = item; }

        out.push({
            index: 0,
            start: start,
            end: end,
            inPoint: inPoint,
            outPoint: outPoint,
            duration: end - start,
            clipName: spbClipName(clip, item),
            mediaId: mediaId,
            mediaName: spbItemName(item),
            mediaPath: spbMediaPath(item),
            mediaDuration: spbMediaDuration(item, mediaId),
            truncated: false,
            hasAudio: false,
            track: 'V' + (trackIndex + 1)
        });
    }

    out.sort(function (a, b) { return a.start - b.start; });
    for (i = 0; i < out.length; i++) {
        out[i].index = i + 1;
        out[i].hasAudio = spbHasLinkedAudio(sequence, out[i].start, out[i].end, info.fps);
    }
    return out;
}

/* ---------------------------------------------------------------------------
 * Scan: scene markers (sequence markers + clip markers on the source track)
 * ------------------------------------------------------------------------- */
function spbCollectMarkerTimes(sequence, track, fps) {
    var times = [], i, j, sm, clips, clip, cm, cStart, cIn, pos;

    try {
        sm = sequence.markers;
        for (i = 0; i < sm.numMarkers; i++) { times.push(spbTicks(sm[i].start)); }
    } catch (e) { /* no sequence markers */ }

    if (track) {
        try {
            clips = track.clips;
            for (i = 0; i < clips.numItems; i++) {
                clip = clips[i];
                cm = null;
                try { cm = clip.markers; } catch (e2) { cm = null; }
                if (!cm) { continue; }
                cStart = spbTicks(clip.start);
                cIn = spbTicks(clip.inPoint);
                for (j = 0; j < cm.numMarkers; j++) {
                    // Clip markers live in source time; convert to sequence time.
                    pos = cStart + (spbTicks(cm[j].start) - cIn);
                    if (pos >= 0) { times.push(pos); }
                }
            }
        } catch (e3) { /* no clip markers */ }
    }

    times.sort(function (a, b) { return a - b; });
    var tol = Math.max(1, Math.round(spbFrameTicks(fps) / 2));
    var out = [];
    for (i = 0; i < times.length; i++) {
        if (times[i] < 0) { continue; }
        if (out.length && times[i] - out[out.length - 1] < tol) { continue; }
        out.push(times[i]);
    }
    return out;
}

function spbFindClipAt(track, ticks, frame) {
    var clips = null, i, start, end;
    try { clips = track.clips; } catch (e) { return null; }
    if (!clips) { return null; }
    for (i = 0; i < clips.numItems; i++) {
        start = spbTicks(clips[i].start);
        end = spbTicks(clips[i].end);
        if (ticks >= start && ticks < end) { return clips[i]; }
        if (ticks < start && ticks >= start - frame) { return clips[i]; }
    }
    return null;
}

function spbReadMarkerCuts(sequence, track, info, trackIndex) {
    var times = spbCollectMarkerTimes(sequence, track, info.fps);
    if (times.length < 2) { return []; }
    var frame = spbFrameTicks(info.fps);
    var seqEnd = spbTicks(sequence.end);
    var out = [], i, start, end, clip, clipStart, clipOut, inT, outT, truncated;

    for (i = 0; i < times.length; i++) {
        start = times[i];
        end = (i + 1 < times.length) ? times[i + 1] : seqEnd;
        if (end - start < frame) { continue; }
        clip = spbFindClipAt(track, start, frame);
        if (!clip) { continue; }
        clipStart = spbTicks(clip.start);
        clipOut = spbTicks(clip.outPoint);
        inT = spbTicks(clip.inPoint) + (start - clipStart);
        outT = inT + (end - start);
        truncated = false;
        if (outT > clipOut) { outT = clipOut; truncated = true; }
        if (outT - inT < frame) { continue; }

        var item = null;
        try { item = clip.projectItem; } catch (e) { item = null; }
        if (!item) { continue; }
        var mediaId = spbItemNodeId(item);
        if (mediaId) { SPB_MEDIA[mediaId] = item; }

        out.push({
            index: out.length + 1,
            start: start,
            end: end,
            inPoint: inT,
            outPoint: outT,
            duration: end - start,
            clipName: spbClipName(clip, item),
            mediaId: mediaId,
            mediaName: spbItemName(item),
            mediaPath: spbMediaPath(item),
            mediaDuration: spbMediaDuration(item, mediaId),
            truncated: truncated,
            hasAudio: spbHasLinkedAudio(sequence, start, end, info.fps),
            track: 'V' + (trackIndex + 1)
        });
    }
    return out;
}

/* ---------------------------------------------------------------------------
 * Options, naming, bins
 * ------------------------------------------------------------------------- */
function spbNormalizeOptions(raw) {
    var o = raw || {};
    var handles = o.handles || {};
    return {
        rootBinName: spbSanitizeName(o.rootBinName) || 'Character Scenepacks',
        perCharBin: o.perCharBin !== false,
        namePattern: spbTrim(o.namePattern) || '{character}',
        existingPolicy: o.existingPolicy === 'version' ? 'version' : 'reuse',
        keepPreviousBuild: o.keepPreviousBuild === true,
        placement: o.placement === 'timecode' ? 'timecode' : 'contiguous',
        audioMode: o.audioMode === 'linked' ? 'linked' : 'none',
        handles: {
            enabled: handles.enabled === true,
            frames: Math.max(0, Math.min(120, Math.round(spbNum(handles.frames)))),
            // Handles stop at the neighbouring cut instead of pulling frames
            // from the shot next door. On unless explicitly turned off.
            sceneSafe: handles.sceneSafe !== false
        }
    };
}

function spbFormatName(pattern, character, sourceName, index) {
    var now = new Date();
    var out = String(pattern || '{character}');
    out = out.replace(/\{character\}/g, character || 'Character');
    out = out.replace(/\{source\}/g, sourceName || 'MainCut');
    out = out.replace(/\{date\}/g, now.getFullYear() + '-' + spbPad2(now.getMonth() + 1) + '-' + spbPad2(now.getDate()));
    out = out.replace(/\{time\}/g, spbPad2(now.getHours()) + spbPad2(now.getMinutes()));
    out = out.replace(/\{index\}/g, index == null ? '' : String(index));
    out = spbSanitizeName(out);
    return out || spbSanitizeName(character) || 'Character';
}

function spbIsBin(item) {
    try {
        var children = item.children;
        return !!(children && typeof children.numItems === 'number');
    } catch (e) { return false; }
}

function spbEnsureBin(parent, name) {
    var label = spbSanitizeName(name) || 'Character Scenepacks';
    var children = null, i;
    try { children = parent.children; } catch (e) { children = null; }
    if (children) {
        for (i = 0; i < children.numItems; i++) {
            if (spbIsBin(children[i]) && spbItemName(children[i]) === label) { return children[i]; }
        }
    }
    try {
        return parent.createBin(label);
    } catch (e2) {
        throw new Error('Could not create the bin "' + label + '": ' + spbMsg(e2));
    }
}

function spbEnsureBinTree(rootName, charName) {
    var rootLabel = spbSanitizeName(rootName) || 'Character Scenepacks';
    var root = spbEnsureBin(app.project.rootItem, rootLabel);
    var path = rootLabel;
    if (!charName) { return { bin: root, path: path }; }
    var childLabel = spbSanitizeName(charName) || 'Character';
    var child = spbEnsureBin(root, childLabel);
    return { bin: child, path: path + ' / ' + childLabel };
}

function spbSequenceForItem(item) {
    if (!item) { return null; }
    var nodeId = spbItemNodeId(item);
    var seqs, i, pi;
    try { seqs = app.project.sequences; } catch (e) { return null; }
    for (i = 0; i < seqs.numSequences; i++) {
        pi = null;
        try { pi = seqs[i].projectItem; } catch (e2) { pi = null; }
        if (!pi) { continue; }
        if (nodeId && spbItemNodeId(pi) === nodeId) { return seqs[i]; }
        if (!nodeId && spbItemName(pi) === spbItemName(item)) { return seqs[i]; }
    }
    return null;
}

function spbFindChildSequence(bin, name) {
    if (!bin) { return null; }
    var children = null, i, seq;
    try { children = bin.children; } catch (e) { return null; }
    if (!children) { return null; }
    for (i = 0; i < children.numItems; i++) {
        if (spbItemName(children[i]) !== name) { continue; }
        seq = spbSequenceForItem(children[i]);
        if (seq) { return seq; }
    }
    return null;
}

/** Lookup-only bin search: never creates anything (validateJob must be read-only). */
function spbFindBin(parent, name) {
    var label = spbSanitizeName(name);
    var children = null, i;
    if (!parent || !label) { return null; }
    try { children = parent.children; } catch (e) { return null; }
    if (!children) { return null; }
    for (i = 0; i < children.numItems; i++) {
        if (spbIsBin(children[i]) && spbItemName(children[i]) === label) { return children[i]; }
    }
    return null;
}

function spbCountClips(sequence) {
    var n = 0, t, clips;
    if (!sequence) { return 0; }
    try {
        for (t = 0; t < sequence.videoTracks.numTracks; t++) {
            clips = sequence.videoTracks[t].clips;
            n += clips ? clips.numItems : 0;
        }
        for (t = 0; t < sequence.audioTracks.numTracks; t++) {
            clips = sequence.audioTracks[t].clips;
            n += clips ? clips.numItems : 0;
        }
    } catch (e) { return n; }
    return n;
}

function spbNextAvailableName(bin, base) {
    var n, candidate;
    for (n = 2; n < 500; n++) {
        candidate = base + ' (' + n + ')';
        if (!spbFindChildSequence(bin, candidate)) { return candidate; }
    }
    return base + ' (' + new Date().getTime() + ')';
}

/** Empties every track. Returns the number removed, or -1 if the host refused. */
function spbClearTrack(track) {
    var removed = 0, guard = 0, clips, clip, ok, count;
    while (guard++ < 4000) {
        clips = null;
        try { clips = track.clips; } catch (e) { return -1; }
        if (!clips || clips.numItems === 0) { return removed; }
        count = clips.numItems;
        clip = clips[0];
        ok = false;
        try { ok = clip.remove(false, false); } catch (e2) { ok = false; }
        if (ok === false || track.clips.numItems >= count) { return -1; }
        removed += count - track.clips.numItems;
    }
    return -1;
}

function spbClearSequence(sequence) {
    var total = 0, t, result;
    try {
        for (t = 0; t < sequence.videoTracks.numTracks; t++) {
            result = spbClearTrack(sequence.videoTracks[t]);
            if (result < 0) { return -1; }
            total += result;
        }
        for (t = 0; t < sequence.audioTracks.numTracks; t++) {
            result = spbClearTrack(sequence.audioTracks[t]);
            if (result < 0) { return -1; }
            total += result;
        }
    } catch (e) { return -1; }
    return total;
}

/**
 * UTC ISO-8601 timestamp. ExtendScript is ES3 and has no
 * Date#toISOString, so the format is assembled from the UTC getters.
 */
function spbIsoNow() {
    var now = new Date();
    var ms = now.getUTCMilliseconds();
    return now.getUTCFullYear() + '-' + spbPad2(now.getUTCMonth() + 1) + '-' + spbPad2(now.getUTCDate()) +
        'T' + spbPad2(now.getUTCHours()) + ':' + spbPad2(now.getUTCMinutes()) + ':' + spbPad2(now.getUTCSeconds()) +
        '.' + (ms < 10 ? '00' : (ms < 100 ? '0' : '')) + ms + 'Z';
}

/** Local timestamp for a preserved build: YYYY-MM-DD HH:mm. */
function spbStampLabel() {
    var now = new Date();
    return now.getFullYear() + '-' + spbPad2(now.getMonth() + 1) + '-' + spbPad2(now.getDate()) +
        ' ' + spbPad2(now.getHours()) + ':' + spbPad2(now.getMinutes());
}

var SPB_PREVIOUS_KEEP = 5;

/** Sort key: the YYYY-MM-DD HH:mm label suffix (the name when it is absent). */
function spbBackupStamp(item) {
    var name = spbItemName(item);
    var m = name.match(/(\d{4}-\d{2}-\d{2} \d{2}:\d{2})$/);
    return m ? m[1] : name;
}

/**
 * Keeps the newest SPB_PREVIOUS_KEEP copies in _Previous builds. A clone per
 * reuse-and-rebuild otherwise grows the .prproj for ever.
 */
function spbPrunePreviousBuilds(dir, warnings) {
    var children = null, rows = [], i, item, seq, ok, removed = 0;
    try { children = dir.children; } catch (e) { return 0; }
    if (!children) { return 0; }
    for (i = 0; i < children.numItems; i++) {
        item = children[i];
        if (!item || spbIsBin(item)) { continue; }
        rows.push(item);
    }
    if (rows.length <= SPB_PREVIOUS_KEEP) { return 0; }
    // Labels end in YYYY-MM-DD HH:mm; sort by that stamp, not the whole name,
    // so a renamed sequence does not make its newest copy look the oldest.
    rows.sort(function (a, b) {
        var x = spbBackupStamp(a), y = spbBackupStamp(b);
        return x < y ? -1 : (x > y ? 1 : 0);
    });
    for (i = 0; i < rows.length - SPB_PREVIOUS_KEEP; i++) {
        ok = false;
        try {
            seq = spbSequenceForItem(rows[i]);
            if (seq && typeof app.project.deleteSequence === 'function') {
                ok = app.project.deleteSequence(seq) !== false;
            }
        } catch (e2) { ok = false; }
        if (ok) { removed++; }
        else { warnings.push('The old copy "' + spbItemName(rows[i]) + '" could not be removed from _Previous builds; delete it by hand.'); }
    }
    return removed;
}

/** Premiere may return a success flag instead of the new Sequence. */
function spbCloneSequence(sequence) {
    var before = spbAllSequences(), ids = {}, i, clone, after, found = null;
    for (i = 0; i < before.length; i++) { ids['id:' + before[i].sequenceID] = true; }
    clone = sequence.clone();
    if (!clone) { throw new Error('Premiere refused to clone the sequence.'); }
    after = spbAllSequences();
    for (i = 0; i < after.length; i++) {
        if (ids['id:' + after[i].sequenceID]) { continue; }
        if (found) { throw new Error('Could not identify the new sequence clone.'); }
        found = after[i];
    }
    if (!found) { throw new Error('Premiere did not create a sequence clone.'); }
    return found;
}

function spbRenameSequence(sequence, name) {
    sequence.projectItem.name = name;
    if (spbItemName(sequence.projectItem) !== name) {
        throw new Error('Premiere did not rename the sequence to "' + name + '".');
    }
}

function spbMoveSequence(sequence, bin) {
    sequence.projectItem.moveBin(bin);
    var moved = spbFindChildSequence(bin, spbItemName(sequence.projectItem));
    if (!moved || String(moved.sequenceID) !== String(sequence.sequenceID)) {
        throw new Error('Premiere did not move the sequence to "' + spbItemName(bin) + '".');
    }
}

function spbStageSequence(sequence, rootName, name) {
    var dir = spbEnsureBin(spbEnsureBin(app.project.rootItem, rootName), '_Build undo');
    var clone = spbCloneSequence(sequence);
    spbRenameSequence(clone, spbNextAvailableName(dir, name + ' staging ' + clone.sequenceID));
    spbMoveSequence(clone, dir);
    return clone;
}

/** Leave the replaced sequence intact for anything referencing its ID. */
function spbPromoteRecovery(sequence, clone, bin, name, status, warnings, rootName) {
    var oldName = spbItemName(sequence.projectItem);
    var occupant = spbFindChildSequence(bin, name);
    if (occupant && String(occupant.sequenceID) !== String(sequence.sequenceID)) {
        throw new Error('The destination name is now in use by another sequence.');
    }
    var archive = spbEnsureBin(spbEnsureBin(app.project.rootItem, rootName), '_Build undo');
    spbMoveSequence(clone, bin);
    var archivedName = spbNextAvailableName(archive, oldName + ' (' + status + ' ' + sequence.sequenceID + ')');
    spbRenameSequence(sequence, archivedName);
    try {
        spbRenameSequence(clone, name);
    } catch (err) {
        spbRenameSequence(sequence, oldName);
        throw err;
    }
    try {
        spbMoveSequence(sequence, archive);
    } catch (err2) {
        warnings.push('The previous sequence was retained as "' + archivedName + '": ' + spbMsg(err2));
    }
}

function spbDeleteSequenceChecked(sequence) {
    var id = String(sequence.sequenceID);
    if (app.project.deleteSequence(sequence) === false || spbResolveSequence(id)) {
        throw new Error('Premiere did not delete the sequence.');
    }
}

/**
 * Clones a sequence that is about to be emptied into <root>/_Previous builds,
 * so "Reuse & rebuild" stops being the tool's only irreversible action.
 */
function spbBackupSequence(sequence, rootBinName, seqName, warnings) {
    var dir = null, clone = null;
    var rootLabel = spbSanitizeName(rootBinName) || 'Character Scenepacks';
    try {
        dir = spbEnsureBin(spbEnsureBin(app.project.rootItem, rootLabel), '_Previous builds');
    } catch (e) {
        warnings.push('The previous build was not copied: the _Previous builds bin could not be created (' + spbMsg(e) + ').');
        return null;
    }
    try { clone = spbCloneSequence(sequence); } catch (e2) {
        warnings.push('The previous build was not copied: clone() failed (' + spbMsg(e2) + ').');
        return null;
    }
    if (!clone) {
        warnings.push('The previous build was not copied: clone() returned nothing.');
        return null;
    }
    var label = seqName + ' ' + spbStampLabel();
    try {
        if (clone.projectItem) { clone.projectItem.name = label; }
    } catch (e3) { /* the host may keep its own clone name */ }
    try {
        if (clone.projectItem && clone.projectItem.moveBin) { clone.projectItem.moveBin(dir); }
    } catch (e4) {
        warnings.push('The copy was made but could not be moved into _Previous builds (' + spbMsg(e4) + ').');
    }
    var pruned = spbPrunePreviousBuilds(dir, warnings);
    return { name: label, path: rootLabel + ' / _Previous builds / ' + label, pruned: pruned };
}

/**
 * Finds or creates the destination sequence.
 * New sequences are created from the first source clip so the media engine picks
 * the matching frame size / rate / audio layout, then forced onto the Main (Cut)
 * settings with Sequence.setSettings() and verified.
 */
function spbObtainSequence(bin, seqName, sourceSequence, referenceItem, opts, warnings, undo) {
    var name = seqName;
    var existing = spbFindChildSequence(bin, name);
    var reused = false, cleared, backup = null, sequence = null;

    if (existing) {
        if (opts.existingPolicy === 'version') {
            name = spbNextAvailableName(bin, name);
            existing = null;
        } else {
            if (String(existing.sequenceID) === String(sourceSequence.sequenceID)) {
                throw new Error('The build target is the Main (Cut) sequence. Choose a different name or bin.');
            }
            if (opts.keepPreviousBuild) {
                backup = spbBackupSequence(existing, opts.rootBinName, name, warnings);
                if (backup) {
                    warnings.push('Previous build copied to "' + backup.path + '" before clearing.' +
                        (backup.pruned ? ' ' + backup.pruned + ' older copy(ies) removed; the bin keeps the newest ' +
                            SPB_PREVIOUS_KEEP + '.' : ''));
                }
            }
            var staged = spbStageSequence(existing, opts.rootBinName, name);
            cleared = spbClearSequence(staged);
            if (cleared < 0) {
                try { spbDeleteSequenceChecked(staged); }
                catch (err) { warnings.push('Could not remove the incomplete staging copy: ' + spbMsg(err)); }
                warnings.push('Could not clear the staging copy of "' + name +
                    '"; kept the existing sequence and created a versioned copy instead.');
                name = spbNextAvailableName(bin, name);
            } else {
                if (undo) { spbRecordBuildTarget(undo, staged, existing); }
                spbPromoteRecovery(existing, staged, bin, name, 'previous build', warnings, opts.rootBinName);
                warnings.push('Rebuilt "' + name + '" from a staging copy and cleared ' + cleared +
                    ' existing clip(s). Existing references still point to the previous sequence.');
                sequence = staged;
                reused = true;
            }
        }
    }

    if (!reused) {
        if (referenceItem) {
            try {
                sequence = app.project.createNewSequenceFromClips(name, [referenceItem], bin);
            } catch (e) {
                warnings.push('createNewSequenceFromClips failed (' + spbMsg(e) + '); using default sequence settings.');
            }
        }
        if (!sequence || sequence === 0) {
            try {
                sequence = app.project.createNewSequence(name, spbGuid());
            } catch (e2) {
                throw new Error('Premiere could not create the sequence "' + name + '": ' + spbMsg(e2));
            }
            try {
                if (sequence && sequence.projectItem && bin) { sequence.projectItem.moveBin(bin); }
            } catch (e3) { /* already in place */ }
        }
        if (!sequence || sequence === 0) {
            throw new Error('Premiere returned no sequence for "' + name + '".');
        }
        if (undo) { spbRecordBuildTarget(undo, sequence, null); }
        // createNewSequenceFromClips pre-fills V1/A1 with the reference clip.
        if (spbClearSequence(sequence) < 0) {
            warnings.push('New sequence "' + name + '" could not be emptied; stray clips may remain on V1/A1.');
        }
        try {
            sequence.setSettings(sourceSequence.getSettings());
        } catch (e4) {
            warnings.push('Sequence settings could not be forced to match Main (Cut) (' + spbMsg(e4) + '); media-derived settings kept.');
        }
    }

    var settings = spbCompareSettings(sourceSequence, sequence);
    if (settings.mismatches.length) {
        warnings.push('Sequence settings differ from Main (Cut): ' + settings.mismatches.join('; ') + '.');
    }
    return { sequence: sequence, name: name, created: !reused, settings: settings, backup: backup };
}

/* ---------------------------------------------------------------------------
 * Planning: handles, clamping, insert positions
 * ------------------------------------------------------------------------- */

/**
 * Where a clip sits relative to its neighbours on the Main (Cut), so handles
 * can be stopped at the shot boundary. headLimit/tailLimit are 0 when there is
 * no adjacent cut from the same media (nothing to respect).
 */
function spbTrackBounds(sequence, trackIndex, info) {
    var rows = [], out = [], track = null, clips = null, frame, i, clip, item;
    var start, end, inP, outP, prev, next;
    try { track = sequence.videoTracks[trackIndex]; } catch (e) { return out; }
    if (!track) { return out; }
    try { clips = track.clips; } catch (e2) { return out; }
    if (!clips) { return out; }
    frame = spbFrameTicks(info.fps);

    for (i = 0; i < clips.numItems; i++) {
        clip = clips[i];
        try { start = spbTicks(clip.start); end = spbTicks(clip.end); } catch (e3) { continue; }
        if (!(end > start)) { continue; }
        item = null;
        try { item = clip.projectItem; } catch (e4) { item = null; }
        if (!item) { continue; }
        try { inP = spbTicks(clip.inPoint); } catch (e5) { inP = 0; }
        try { outP = spbTicks(clip.outPoint); } catch (e6) { outP = 0; }
        if (outP <= inP) { outP = inP + (end - start); }
        rows.push({
            start: start,
            end: end,
            inPoint: inP,
            outPoint: outP,
            mediaId: spbItemNodeId(item)
        });
    }
    rows.sort(function (a, b) { return a.start - b.start; });

    for (i = 0; i < rows.length; i++) {
        prev = i > 0 ? rows[i - 1] : null;
        next = (i + 1 < rows.length) ? rows[i + 1] : null;
        out.push({
            start: rows[i].start,
            headLimit: (prev && prev.mediaId === rows[i].mediaId &&
                Math.abs(prev.end - rows[i].start) <= frame) ? prev.outPoint : 0,
            tailLimit: (next && next.mediaId === rows[i].mediaId &&
                Math.abs(next.start - rows[i].end) <= frame) ? next.inPoint : 0
        });
    }
    return out;
}

function spbBoundsFor(bounds, startTicks, frame) {
    var tol = Math.max(1, Math.round(frame / 2)), i;
    for (i = 0; i < bounds.length; i++) {
        if (Math.abs(bounds[i].start - startTicks) <= tol) { return bounds[i]; }
    }
    return null;
}

function spbPlan(args, info) {
    var opts = spbNormalizeOptions(args.options);
    var cuts = args.cuts || [];
    var frame = spbFrameTicks(info.fps);
    var handleTicks = opts.handles.enabled
        ? Math.round((spbNum(opts.handles.frames) / info.fps) * SPB_TPS)
        : 0;
    var bounds = args.bounds || [];
    var sceneSafe = opts.handles.enabled && opts.handles.sceneSafe && bounds.length > 0;

    var steps = [];
    var failures = [];
    var warnings = [];
    var cursor = 0;
    var headClamps = 0;
    var tailClamps = 0;
    var sceneHead = 0;
    var sceneTail = 0;
    var unknownTail = 0;
    var i, cut, item, rawIn, rawOut, inT, outT, dur, mediaDur, mediaEnd, insertAt, near;

    for (i = 0; i < cuts.length; i++) {
        cut = cuts[i];
        item = spbFindMedia(cut);
        if (!item) {
            failures.push({
                index: cut.index,
                reason: 'Source media is not in the project (offline, renamed or relinked since scanning).'
            });
            continue;
        }
        rawIn = spbTicks(cut.inPoint);
        rawOut = spbTicks(cut.outPoint);
        if (!(rawOut > rawIn)) {
            failures.push({ index: cut.index, reason: 'Cut has an empty media range (out <= in).' });
            continue;
        }

        near = sceneSafe ? spbBoundsFor(bounds, spbTicks(cut.start), frame) : null;

        inT = rawIn - handleTicks;
        if (near && near.headLimit > 0 && inT < near.headLimit) {
            inT = near.headLimit;
            sceneHead++;
        }
        if (inT < 0) {
            inT = 0;
            if (handleTicks > 0) { headClamps++; }
        }

        outT = rawOut + handleTicks;
        mediaDur = spbMediaDuration(item, cut.mediaId);
        // Never trust a media length shorter than the cut itself.
        mediaEnd = mediaDur > 0 ? Math.max(mediaDur, rawOut) : 0;
        if (handleTicks > 0) {
            if (mediaEnd > 0) {
                if (outT > mediaEnd) { outT = mediaEnd; tailClamps++; }
            } else {
                // Unknown media length: extend the head only, never guess the tail.
                outT = rawOut;
                unknownTail++;
            }
        }

        // Scene-safe tail: never borrow frames from the next shot.
        if (near && near.tailLimit > 0 && outT > near.tailLimit) {
            outT = (near.tailLimit > rawOut) ? near.tailLimit : rawOut;
            sceneTail++;
        }

        inT = spbSnapFloor(inT, frame);
        outT = spbSnapCeil(outT, frame);
        if (mediaEnd > 0 && outT > mediaEnd) { outT = spbSnapFloor(mediaEnd, frame); }
        if (near && near.tailLimit > 0 && outT > near.tailLimit) {
            outT = spbSnapFloor(near.tailLimit, frame);
            if (outT < rawOut) { outT = rawOut; }
        }

        dur = outT - inT;
        if (dur <= 0) {
            failures.push({ index: cut.index, reason: 'Cut is shorter than one frame after handle clamping.' });
            continue;
        }

        insertAt = opts.placement === 'timecode'
            ? spbSnapFloor(spbTicks(cut.start), frame)
            : cursor;

        steps.push({
            index: cut.index,
            item: item,
            mediaId: cut.mediaId || '',
            inPoint: inT,
            outPoint: outT,
            duration: dur,
            insertAt: insertAt,
            start: spbTicks(cut.start),
            clipName: cut.clipName || spbItemName(item)
        });
        cursor = insertAt + dur;
    }

    if (headClamps) { warnings.push(headClamps + ' cut(s) had handles clamped at the start of their media.'); }
    if (tailClamps) { warnings.push(tailClamps + ' cut(s) had handles clamped at the end of their media.'); }
    if (sceneHead || sceneTail) {
        warnings.push('Handles were stopped at the shot boundary on ' + (sceneHead + sceneTail) +
            ' side(s): no frames from the neighbouring cut were included.');
    }
    if (unknownTail) { warnings.push(unknownTail + ' cut(s) had no readable media length; tail handles were skipped.'); }

    return {
        steps: steps,
        failures: failures,
        warnings: warnings,
        headClamps: headClamps,
        tailClamps: tailClamps,
        sceneHead: sceneHead,
        sceneTail: sceneTail,
        unknownTail: unknownTail,
        options: opts,
        totalTicks: cursor
    };
}

/* ---------------------------------------------------------------------------
 * Source marks: capture / restore (inserts honour the item's in/out)
 * ------------------------------------------------------------------------- */
function spbCaptureMarks(item) {
    var rec = { inTicks: 0, outTicks: 0, hasIn: false, hasOut: false };
    try {
        var inPoint = item.getInPoint();
        if (inPoint !== null && inPoint !== undefined) {
            rec.inTicks = spbTicks(inPoint);
            // Tick 0 is the in point of an untrimmed clip, not "no mark": the
            // difference decides whether the build clears it afterwards. A
            // negative value is the host's "unset" sentinel, not a mark.
            rec.hasIn = rec.inTicks >= 0;
        }
    } catch (e) { /* no in point */ }
    try {
        var outPoint = item.getOutPoint();
        if (outPoint !== null && outPoint !== undefined) {
            rec.outTicks = spbTicks(outPoint);
            rec.hasOut = rec.outTicks >= 0;
        }
    } catch (e2) { /* no out point */ }
    return rec;
}

function spbRestoreMarks(item, rec) {
    try {
        if (rec.hasIn) { item.setInPoint(rec.inTicks, 4); }
        else { item.clearInPoint(); }
    } catch (e2) { /* best effort */ }
    try {
        if (rec.hasOut) { item.setOutPoint(rec.outTicks, 4); }
        else { item.clearOutPoint(); }
    } catch (e4) { /* best effort */ }
}

/* ---------------------------------------------------------------------------
 * Marker write-back: assignments -> sequence markers on the Main (Cut)
 * ---------------------------------------------------------------------------
 * A marker is "ours" when its name starts with the prefix, so a re-run renames
 * the marker that is already there instead of piling up duplicates. Markers
 * from other tools (Scene Edit Detection writes "Scene N") are never touched.
 */
var SPB_MARKER_PREFIX = 'Char: ';

function spbMarkerPrefix(raw) {
    // Leading whitespace is trimmed, the trailing space is meaningful: it is
    // what separates the prefix from the character list in the marker name.
    var p = String(raw === null || raw === undefined ? '' : raw);
    while (p.length && ' \t\r\n'.indexOf(p.charAt(0)) >= 0) { p = p.substring(1); }
    return p ? p : SPB_MARKER_PREFIX;
}

/** HH:MM:SS:FF (non-drop, nominal rate) for marker comments. */
function spbTc(ticks, fps) {
    var frame = spbFrameTicks(fps);
    var nominal = Math.round(spbNum(fps)) || 25;
    var total = frame > 0 ? Math.round(spbNum(ticks) / frame) : 0;
    if (total < 0) { total = 0; }
    var secs = Math.floor(total / nominal);
    return spbPad2(Math.floor(secs / 3600)) + ':' + spbPad2(Math.floor(secs / 60) % 60) + ':' +
        spbPad2(secs % 60) + ':' + spbPad2(total % nominal);
}

/** MarkerCollection count: numMarkers (Premiere) or numItems/length (stubs). */
function spbMarkerCount(markers) {
    var n = 0;
    if (!markers) { return 0; }
    try { n = markers.numMarkers; } catch (e) { n = 0; }
    if (n === undefined || n === null) {
        try { n = markers.numItems; } catch (e2) { n = 0; }
    }
    if (!n) {
        try { n = markers.length; } catch (e3) { n = 0; }
    }
    return spbNum(n);
}

function spbMarkerAt(markers, i) {
    try { return markers[i]; } catch (e) { return null; }
}

function spbMarkerStart(marker) {
    try { return spbTicks(marker.start); } catch (e) { return 0; }
}

function spbMarkerName(marker) {
    try { return String(marker.name === null || marker.name === undefined ? '' : marker.name); } catch (e) { return ''; }
}

function spbMarkerComments(marker) {
    try { return String(marker.comments === null || marker.comments === undefined ? '' : marker.comments); } catch (e) { return ''; }
}

/** The part of a marker name after the prefix (trimmed). */
function spbMarkerRest(name, prefix) {
    var s = String(name == null ? '' : name);
    if (!spbStartsWith(s, prefix)) { return ''; }
    return spbTrim(s.substring(prefix.length));
}

/** The name the panel last wrote at this position, when it was recorded. */
function spbPreviousName(previous, ticks, tol) {
    var i, row;
    for (i = 0; i < previous.length; i++) {
        row = previous[i];
        if (!row) { continue; }
        if (Math.abs(spbTicks(row.start) - ticks) <= tol) { return String(row.name == null ? '' : row.name); }
    }
    return null;
}

function spbStartsWith(text, prefix) {
    var s = String(text);
    return prefix.length > 0 && s.substring(0, prefix.length) === prefix;
}

/**
 * The panel's own record markers. They are matched by exact name, never by
 * prefix, so a custom assignment prefix such as "SPB " cannot swallow the
 * build manifest or the marker-memory record.
 */
function spbIsRecordMarker(name) {
    var s = String(name == null ? '' : name);
    return s === SPB_MANIFEST_MARKER || s === SPB_MARKER_MEMORY ||
        s === SPB_SETTINGS_MARKER || s === SPB_BUILD_JOURNAL;
}

/** Our assignment marker nearest to the given tick, within tol (half a frame). */
function spbFindOwnMarker(markers, ticks, tol, prefix) {
    var n = spbMarkerCount(markers), i, marker;
    for (i = 0; i < n; i++) {
        marker = spbMarkerAt(markers, i);
        if (!marker) { continue; }
        if (!spbStartsWith(spbMarkerName(marker), prefix)) { continue; }
        if (spbIsRecordMarker(spbMarkerName(marker))) { continue; }
        if (Math.abs(spbMarkerStart(marker) - ticks) <= tol) { return marker; }
    }
    return null;
}

/** Position of a marker inside its collection, for setColorByIndex(color, marker). */
function spbMarkerIndexOf(markers, marker) {
    var n = spbMarkerCount(markers), i;
    for (i = 0; i < n; i++) {
        if (spbMarkerAt(markers, i) === marker) { return i; }
    }
    return 0;
}

/** Best effort: Marker.remove(), then MarkerCollection.deleteMarker(). */
function spbDeleteMarker(markers, marker) {
    try {
        if (typeof marker.remove === 'function') { marker.remove(); return true; }
    } catch (e) { /* fall through */ }
    try {
        if (markers && typeof markers.deleteMarker === 'function') { markers.deleteMarker(marker); return true; }
    } catch (e2) { /* fall through */ }
    return false;
}

function spbCreateMarker(markers, ticks, name, comments, colorIndex) {
    var marker = null;
    try {
        // Sequence markers take seconds, not ticks.
        marker = markers.createMarker(spbNum(ticks) / SPB_TPS);
    } catch (e) {
        throw new Error('This Premiere build refused createMarker(): ' + spbMsg(e));
    }
    if (!marker) { throw new Error('Premiere returned no marker object.'); }
    try { marker.name = name; } catch (e2) { /* name is best effort */ }
    try { marker.comments = comments; } catch (e3) { /* comments are best effort */ }
    if (colorIndex >= 0) {
        // Documented signature is setColorByIndex(colorIndex, markerIndex):
        // the second argument identifies the marker inside its collection.
        try { marker.setColorByIndex(colorIndex, spbMarkerIndexOf(markers, marker)); } catch (e4) { /* colour is cosmetic */ }
    }
    return marker;
}

function spbListHas(list, value) {
    for (var i = 0; i < list.length; i++) { if (list[i] === value) { return true; } }
    return false;
}

/**
 * "Char: Lilith, Cinderella" -> ['Lilith', 'Cinderella'].
 * The "(unassigned)" placeholder written when a build cannot delete markers
 * means "no characters".
 */
function spbMarkerCharacters(name, prefix) {
    var out = [], parts, i, part;
    if (!spbStartsWith(String(name), prefix)) { return out; }
    var rest = spbTrim(String(name).substring(prefix.length));
    // Every parenthesised placeholder — (unassigned), (unlabelled), (cleared) —
    // means "no characters", but the marker itself is still meaningful.
    if (!rest || rest.charAt(0) === '(') { return out; }
    parts = rest.split(',');
    for (i = 0; i < parts.length; i++) {
        part = spbTrim(parts[i]);
        if (part && !spbListHas(out, part)) { out.push(part); }
    }
    return out;
}

/**
 * Reads the panel's own markers off the Main (Cut) and hands every cut the
 * character list that sits at its start, so the panel can restore the
 * labelling when a project is reopened (no JSON export needed).
 */
function spbAttachMarkerCharacters(sequence, cuts, prefix, fps) {
    var out = { prefix: prefix, found: 0, applied: 0, orphaned: 0, unlabelled: 0, cleared: 0 };
    var markers = null;
    try { markers = sequence.markers; } catch (e) { markers = null; }
    if (!markers) { return out; }

    var tol = Math.max(1, Math.round(spbFrameTicks(fps) / 2));
    var n = spbMarkerCount(markers), i, j, k, marker, own = [], chars, hit;

    for (i = 0; i < n; i++) {
        marker = spbMarkerAt(markers, i);
        if (!marker) { continue; }
        if (!spbStartsWith(spbMarkerName(marker), prefix)) { continue; }
        if (spbIsRecordMarker(spbMarkerName(marker))) { continue; }
        own.push({ ticks: spbMarkerStart(marker), name: spbMarkerName(marker) });
    }
    out.found = own.length;
    if (!own.length) { return out; }

    for (i = 0; i < cuts.length; i++) {
        cuts[i].markerCharacters = [];
        cuts[i].markerState = 'none';
    }

    for (j = 0; j < own.length; j++) {
        hit = -1;
        for (i = 0; i < cuts.length; i++) {
            if (Math.abs(spbTicks(cuts[i].start) - own[j].ticks) <= tol) { hit = i; break; }
        }
        if (hit < 0) { out.orphaned++; continue; }
        chars = spbMarkerCharacters(own[j].name, prefix);
        for (k = 0; k < chars.length; k++) {
            if (!spbListHas(cuts[hit].markerCharacters, chars[k])) {
                cuts[hit].markerCharacters.push(chars[k]);
            }
        }
        var rest = spbMarkerRest(own[j].name, prefix);
        var state = chars.length ? 'assigned'
            : (rest.indexOf('(unlabelled)') === 0 ? 'unlabelled'
                : ((rest.indexOf('(cleared)') === 0 || rest.indexOf('(unassigned)') === 0) ? 'cleared' : 'none'));
        if (state === 'assigned' || cuts[hit].markerState === 'none') {
            cuts[hit].markerState = state;
        }
    }

    for (i = 0; i < cuts.length; i++) {
        if (cuts[i].markerCharacters.length) { out.applied++; }
        if (cuts[i].markerState === 'unlabelled') { out.unlabelled++; }
        if (cuts[i].markerState === 'cleared') { out.cleared++; }
    }
    return out;
}

/**
 * Writes the assignment of every cut supplied as a sequence marker on the
 * Main (Cut). Cuts with no characters clear the marker they previously had
 * (clearUnassigned), so the timeline always shows the current labelling.
 */
function spbApiWriteMarkers(args) {
    var startedMs = new Date().getTime();
    spbEnsureProject();
    var sequence = spbResolveSequence(args.sequenceId);
    if (!sequence) {
        throw new Error('No Main (Cut) sequence: nothing is active and the saved sequence is gone. Pick one and refresh.');
    }
    var info = spbDescribeSequence(sequence);
    var markers = null;
    try { markers = sequence.markers; } catch (e0) { markers = null; }
    if (!markers) {
        throw new Error('The sequence "' + info.name + '" does not expose a marker collection.');
    }

    var prefix = spbMarkerPrefix(args.prefix);
    var mode = args.mode === 'add' ? 'add' : 'sync';
    var clearUnassigned = args.clearUnassigned !== false;
    var markUnlabelled = args.markUnlabelled !== false;
    var onConflict = args.onConflict === 'replace' ? 'replace' : 'preserve';
    var colorIndex = (args.colorIndex === undefined || args.colorIndex === null)
        ? -1 : Math.round(spbNum(args.colorIndex));
    var cuts = args.cuts || [];
    // Chunked writes: a 2,000-cut timeline needs thousands of host marker
    // calls, and every one of them blocks the panel. The panel therefore sends
    // the cuts in slices; each slice writes its markers and returns, so the UI
    // can repaint, report progress and offer Cancel in between.
    var chunk = args.chunk || null;
    var chunkStart = chunk ? Math.max(0, Math.round(spbNum(chunk.start))) : 0;
    var chunkCount = (chunk && spbNum(chunk.count) > 0) ? Math.round(spbNum(chunk.count)) : 0;
    // The panel sends only this chunk's cuts, so the overall length has to come
    // with the chunk (args.chunk.total). Without it every chunk looks like the
    // last one and the panel stops after the first slice.
    var chunkTotal = (chunk && spbNum(chunk.total) > 0) ? Math.round(spbNum(chunk.total)) : 0;
    // args.cuts is already the slice for this call, so it must not be sliced
    // again here (chunk.start is an offset into the whole timeline, not into
    // this payload).
    var slice = cuts;
    if (chunk && !chunkTotal) { chunkTotal = chunkStart + cuts.length; }
    // The last names this panel wrote live on the sequence itself, so a panel
    // reload (or the project opened on another machine) can still tell a hand
    // edit from the panel's own write. args.previous is only an override.
    var stored = spbReadMarkerMemory(sequence, prefix);
    var previous = (args.previous && args.previous.length)
        ? args.previous
        : ((stored && stored.previous) ? stored.previous : []);
    var frame = spbFrameTicks(info.fps);
    var tol = Math.max(1, Math.round(frame / 2));

    var written = 0, updated = 0, unchanged = 0, cleared = 0, unlabelled = 0;
    var kept = 0, renameFallback = 0, conflicts = [], snapshot = [];
    var warnings = [], failures = [];
    var i, j, cut, raw, chars, name, comment, existing, startTicks, seen, duplicate;
    var n = spbMarkerCount(markers), m, own, was, currentName, manual;

    // What the markers looked like before this write, for one-step undo.
    // Only the first chunk sees the pre-write state; later chunks must not
    // overwrite the snapshot with the markers this write already added.
    for (m = 0; m < n; m++) {
        if (chunk && chunkStart > 0) { continue; }
        own = spbMarkerAt(markers, m);
        if (!own || !spbStartsWith(spbMarkerName(own), prefix)) { continue; }
        if (spbIsRecordMarker(spbMarkerName(own))) { continue; }
        snapshot.push({
            start: spbMarkerStart(own),
            name: spbMarkerName(own),
            comments: spbMarkerComments(own)
        });
    }

    for (i = 0; i < slice.length; i++) {
        cut = slice[i];
        startTicks = spbTicks(cut.start);
        raw = cut.characters || [];
        chars = [];
        for (j = 0; j < raw.length; j++) {
            name = spbTrim(raw[j]);
            if (!name) { continue; }
            seen = false;
            for (duplicate = 0; duplicate < chars.length; duplicate++) {
                if (chars[duplicate] === name) { seen = true; }
            }
            if (!seen) { chars.push(name); }
        }

        existing = spbFindOwnMarker(markers, startTicks, tol, prefix);

        if (!chars.length) {
            if (!markUnlabelled) {
                // Legacy behaviour: empty cuts lose their marker entirely.
                if (existing && clearUnassigned) {
                    if (spbDeleteMarker(markers, existing)) {
                        cleared++;
                    } else {
                        try { existing.name = prefix + '(unassigned)'; } catch (e1) { /* give up */ }
                        cleared++;
                        renameFallback++;
                    }
                }
                continue;
            }
            if (existing) {
                var rest = spbMarkerRest(spbMarkerName(existing), prefix);
                try {
                    if (rest.indexOf('(unlabelled)') === 0) {
                        unchanged++;
                        unlabelled++;
                    } else if (rest.indexOf('(cleared)') === 0) {
                        unchanged++;
                        cleared++;
                    } else {
                        // It had characters (or an old-style placeholder): the
                        // cut was labelled and then emptied, which is a
                        // deliberate state worth keeping visible.
                        existing.name = prefix + '(cleared)';
                        existing.comments = 'Cut #' + cut.index + ' | ' + spbTc(startTicks, info.fps) +
                            ' | characters were cleared in the panel';
                        cleared++;
                    }
                } catch (e2) {
                    failures.push({ index: cut.index, reason: 'Marker could not be updated: ' + spbMsg(e2) });
                }
                continue;
            }
            // Nothing was ever labelled here: leave an explicit placeholder so
            // "untouched" and "cleared" stay distinguishable on the timeline.
            try {
                spbCreateMarker(markers, startTicks, prefix + '(unlabelled)',
                    'Cut #' + cut.index + ' | ' + spbTc(startTicks, info.fps) + ' | not labelled yet', colorIndex);
                written++;
                unlabelled++;
            } catch (e3) {
                failures.push({ index: cut.index, reason: spbMsg(e3) });
            }
            continue;
        }

        name = prefix + chars.join(', ');
        comment = 'Cut #' + cut.index + ' | ' + spbTc(startTicks, info.fps) + ' -> ' +
            spbTc(spbTicks(cut.end), info.fps) +
            (cut.clipName ? ' | ' + cut.clipName : '') +
            '\nCharacters: ' + chars.join(', ');

        if (existing && mode === 'sync') {
            currentName = spbMarkerName(existing);
            was = spbPreviousName(previous, startTicks, tol);
            // A different name than the one this panel last wrote means someone
            // edited the marker by hand. Preserve it instead of clobbering it.
            manual = (was !== null && currentName !== name && currentName !== was);
            if (manual && onConflict === 'preserve') {
                kept++;
                if (conflicts.length < 20) {
                    conflicts.push({ index: cut.index, currentName: currentName, wanted: name });
                }
                continue;
            }
            try {
                if (currentName === name) { unchanged++; }
                else { existing.name = name; updated++; }
                existing.comments = comment;
            } catch (e2) {
                failures.push({ index: cut.index, reason: 'Marker could not be updated: ' + spbMsg(e2) });
            }
            continue;
        }

        try {
            spbCreateMarker(markers, startTicks, name, comment, colorIndex);
            written++;
        } catch (e3) {
            failures.push({ index: cut.index, reason: spbMsg(e3) });
        }
    }

    if (renameFallback) {
        warnings.push(renameFallback + ' stale marker(s) could not be deleted on this build; they were renamed to "' +
            prefix + '(unassigned)".');
    }
    if (kept) {
        warnings.push(kept + ' marker(s) had been edited by hand since the last write and were kept. ' +
            'Run the write again with "Replace manual edits" if the panel should win.');
    }
    if (mode === 'add' && written) {
        warnings.push('Add mode appends markers without matching existing ones; run Clear to remove them.');
    }

    // What was just written, so the next write can tell a manual edit apart
    // from the panel's own last name.
    var lastWritten = [], after = spbMarkerCount(markers), a, mk;
    for (a = 0; a < after; a++) {
        mk = spbMarkerAt(markers, a);
        if (!mk || !spbStartsWith(spbMarkerName(mk), prefix)) { continue; }
        if (spbIsRecordMarker(spbMarkerName(mk))) { continue; }
        lastWritten.push({ start: spbMarkerStart(mk), name: spbMarkerName(mk) });
    }

    // Assignment markers only: the `SPB markers` record must not inflate the
    // "N marker(s) on the sequence" the panel reports.
    var totalMarkers = spbMarkerCount(markers);
    // A later chunk keeps the snapshot the first chunk captured: recomputing it
    // here would record this write's own markers as the state to go back to.
    var priorMemory = (chunk && chunkStart > 0) ? spbReadMarkerMemory(sequence, prefix) : null;
    var snapshotForStore = (priorMemory && priorMemory.snapshot && priorMemory.snapshot.length)
        ? priorMemory.snapshot : snapshot;
    var memory = spbWriteMarkerMemory(sequence, prefix, {
        prefix: prefix,
        previous: lastWritten,
        snapshot: snapshotForStore,
        savedAt: spbIsoNow()
    });
    var memorySaved = memory.saved;
    var memoryTruncated = { previous: memory.truncated.previous, snapshot: memory.truncated.snapshot };
    if (!memorySaved) {
        warnings.push('The marker write could not be recorded on the sequence; ' +
            'hand-edit detection and Undo marker write will not survive a panel reload.');
    }
    if (memorySaved && (memoryTruncated.previous || memoryTruncated.snapshot)) {
        warnings.push('The marker history was capped at ' + SPB_MARKER_MEMORY_LIMIT + ' entries (' +
            (memoryTruncated.previous + memoryTruncated.snapshot) + ' older entries dropped), because this ' +
            'sequence is long enough for the record to get large.' +
            (memoryTruncated.snapshot ? ' Undo is disabled for this write: the snapshot was too large to store safely.'
                : ' Hand-edit detection covers the newest markers only.'));
    }

    return {
        sequenceId: String(sequence.sequenceID),
        sequenceName: info.name,
        prefix: prefix,
        mode: mode,
        written: written,
        updated: updated,
        unchanged: unchanged,
        cleared: cleared,
        unlabelled: unlabelled,
        kept: kept,
        conflicts: conflicts,
        requested: cuts.length,
        totalMarkers: totalMarkers,
        snapshot: snapshotForStore,
        previous: lastWritten,
        chunk: {
            start: chunkStart,
            count: slice.length,
            total: chunk ? chunkTotal : cuts.length,
            next: chunkStart + slice.length,
            done: !chunk || (chunkStart + slice.length >= chunkTotal)
        },
        memorySaved: memorySaved,
        durationMs: new Date().getTime() - startedMs,
        memoryTruncated: memoryTruncated,
        failures: failures,
        warnings: warnings
    };
}

/**
 * Puts back the marker snapshot a previous write returned. Used by the panel's
 * one-step "Undo marker write": the snapshot is captured before the write, so
 * restoring it is exact rather than a re-sync from the current assignments.
 */
function spbApiRestoreMarkers(args) {
    spbEnsureProject();
    var sequence = spbResolveSequence(args.sequenceId);
    if (!sequence) {
        throw new Error('No Main (Cut) sequence: nothing is active and the saved sequence is gone. Pick one and refresh.');
    }
    var info = spbDescribeSequence(sequence);
    var markers = null;
    try { markers = sequence.markers; } catch (e0) { markers = null; }
    if (!markers) {
        throw new Error('The sequence "' + info.name + '" does not expose a marker collection.');
    }
    var prefix = spbMarkerPrefix(args.prefix);
    var list = args.markers || [];

    var targets = [], n = spbMarkerCount(markers), i, marker;
    for (i = 0; i < n; i++) {
        marker = spbMarkerAt(markers, i);
        if (marker && spbStartsWith(spbMarkerName(marker), prefix) && !spbIsRecordMarker(spbMarkerName(marker))) {
            targets.push(marker);
        }
    }
    var removed = 0, refused = 0;
    for (i = targets.length - 1; i >= 0; i--) {
        if (spbDeleteMarker(markers, targets[i])) { removed++; }
        else { refused++; }
    }

    var restored = 0, failures = [];
    for (i = 0; i < list.length; i++) {
        try {
            spbCreateMarker(markers, spbTicks(list[i].start),
                String(list[i].name == null ? prefix + '(unlabelled)' : list[i].name),
                String(list[i].comments == null ? '' : list[i].comments), -1);
            restored++;
        } catch (e1) {
            failures.push({ index: i + 1, reason: spbMsg(e1) });
        }
    }

    // Undo is one step: the memory that pointed at this write is consumed.
    spbClearMarkerMemory(sequence, prefix);

    var warnings = [];
    if (refused) {
        warnings.push(refused + ' marker(s) could not be removed before restoring; the snapshot was applied on top.');
    }
    return {
        sequenceId: String(sequence.sequenceID),
        sequenceName: info.name,
        prefix: prefix,
        removed: removed,
        restored: restored,
        refused: refused,
        failures: failures,
        totalMarkers: spbMarkerCount(markers),
        warnings: warnings
    };
}

function spbApiClearMarkers(args) {
    spbEnsureProject();
    var sequence = spbResolveSequence(args.sequenceId);
    if (!sequence) {
        throw new Error('No Main (Cut) sequence: nothing is active and the saved sequence is gone. Pick one and refresh.');
    }
    var info = spbDescribeSequence(sequence);
    var markers = null;
    try { markers = sequence.markers; } catch (e0) { markers = null; }
    if (!markers) {
        throw new Error('The sequence "' + info.name + '" does not expose a marker collection.');
    }

    var prefix = spbMarkerPrefix(args.prefix);
    var targets = [], n = spbMarkerCount(markers), i, marker;
    for (i = 0; i < n; i++) {
        marker = spbMarkerAt(markers, i);
        if (marker && spbStartsWith(spbMarkerName(marker), prefix) && !spbIsRecordMarker(spbMarkerName(marker))) {
            targets.push(marker);
        }
    }

    var removed = 0, refused = 0;
    // Back to front, so deleting does not renumber the markers still to visit.
    for (i = targets.length - 1; i >= 0; i--) {
        if (spbDeleteMarker(markers, targets[i])) { removed++; }
        else { refused++; }
    }

    var warnings = [];
    if (refused) {
        warnings.push(refused + ' marker(s) could not be deleted: this Premiere build exposes no marker delete API. ' +
            'Writes still sync in place, so no duplicates build up.');
    }

    return {
        sequenceId: String(sequence.sequenceID),
        sequenceName: info.name,
        prefix: prefix,
        found: targets.length,
        removed: removed,
        refused: refused,
        totalMarkers: spbMarkerCount(markers),
        warnings: warnings
    };
}

/* ---------------------------------------------------------------------------
 * Build manifest: what produced this sequence, stored on the sequence itself
 * -------------------------------------------------------------------------
 * A dedicated marker (never under the assignment prefix) carries JSON in its
 * comments, so a later scan can tell whether the cuts or the build settings
 * changed. Premiere has no API for creating a text project item.
 */
var SPB_MANIFEST_MARKER = 'SPB manifest';

/** Small deterministic string hash (djb2, base 36). */
function spbHash(text) {
    var s = String(text == null ? '' : text), h = 5381, i;
    for (i = 0; i < s.length; i++) { h = ((h * 33) ^ s.charCodeAt(i)) >>> 0; }
    return h.toString(36);
}

/** Identifies the cut content of one character: position, range and media. */
function spbSignatureOf(cuts) {
    var parts = [], i, cut;
    for (i = 0; i < (cuts || []).length; i++) {
        cut = cuts[i];
        parts.push(spbTicks(cut.start) + ':' + spbTicks(cut.inPoint) + ':' +
            spbTicks(cut.outPoint) + ':' + String(cut.mediaId || ''));
    }
    return spbHash(parts.join('|'));
}

/** Identifies the scanned source so a re-cut sequence invalidates a build. */
function spbSourceFingerprint(sequence, trackIndex, info) {
    var track = null, cuts = [], i, parts = [];
    try { track = sequence.videoTracks[trackIndex]; } catch (e) { track = null; }
    if (track) { cuts = spbReadClipCuts(sequence, track, info, trackIndex); }
    for (i = 0; i < cuts.length; i++) {
        parts.push(spbTicks(cuts[i].start) + ':' + spbTicks(cuts[i].inPoint) + ':' + spbTicks(cuts[i].outPoint));
    }
    return spbHash(String(info.fps) + '|' + trackIndex + '|' + cuts.length + '|' + parts.join(','));
}

/** Identifies the build settings that change the output. */
function spbOptionsKey(opts) {
    return spbHash([
        opts.placement, opts.audioMode,
        opts.handles.enabled ? '1' : '0', opts.handles.frames,
        opts.handles.sceneSafe ? '1' : '0',
        opts.namePattern, opts.perCharBin ? '1' : '0', opts.rootBinName
    ].join('|'));
}

function spbFindNamedMarker(sequence, name) {
    var markers = null, n, i, marker;
    try { markers = sequence.markers; } catch (e) { return null; }
    if (!markers) { return null; }
    n = spbMarkerCount(markers);
    for (i = 0; i < n; i++) {
        marker = spbMarkerAt(markers, i);
        if (marker && spbMarkerName(marker) === name) { return marker; }
    }
    return null;
}

function spbFindManifestMarker(sequence) {
    return spbFindNamedMarker(sequence, SPB_MANIFEST_MARKER);
}

function spbWriteManifest(sequence, manifest) {
    var markers = null;
    try { markers = sequence.markers; } catch (e) { return null; }
    if (!markers) { return null; }
    var text = SPB_JSON.stringify(manifest);
    var existing = spbFindManifestMarker(sequence);
    try {
        if (existing) {
            existing.comments = text;
            return manifest;
        }
        var marker = markers.createMarker(0);
        if (!marker) { return null; }
        marker.name = SPB_MANIFEST_MARKER;
        marker.comments = text;
        return manifest;
    } catch (e2) {
        return null;
    }
}

function spbReadManifest(sequence) {
    var marker = spbFindManifestMarker(sequence);
    if (!marker) { return null; }
    var text = spbMarkerComments(marker);
    if (!text) { return null; }
    try { return SPB_JSON.parse(text); } catch (e) { return null; }
}

/* ---------------------------------------------------------------------------
 * Marker memory: the previous names and undo snapshot, stored on the sequence
 * -------------------------------------------------------------------------
 * A write has to know what it wrote last time to tell a hand-edited marker
 * from its own, and the undo snapshot has to outlive the panel. Both live in
 * an `SPB markers` marker (JSON in its comments, keyed by assignment prefix),
 * next to the build manifest and outside every assignment prefix, so
 * writeMarkers/clearMarkers never touch it and it travels with the project.
 */
var SPB_MARKER_MEMORY = 'SPB markers';
var SPB_MARKER_MEMORY_SCHEMA = 'character-scenepacks/markers';

function spbEmptyMarkerMemory() {
    return { schema: SPB_MARKER_MEMORY_SCHEMA, version: 1, entries: {} };
}

function spbHasEntries(entries) {
    for (var k in entries) {
        if (entries.hasOwnProperty(k)) { return true; }
    }
    return false;
}

function spbReadMarkerMemoryStore(sequence) {
    var marker = spbFindNamedMarker(sequence, SPB_MARKER_MEMORY);
    if (!marker) { return spbEmptyMarkerMemory(); }
    var text = spbMarkerComments(marker);
    if (!text) { return spbEmptyMarkerMemory(); }
    var parsed = null;
    try { parsed = SPB_JSON.parse(text); } catch (e) { return spbEmptyMarkerMemory(); }
    if (!parsed || typeof parsed !== 'object' || !parsed.entries || typeof parsed.entries !== 'object') {
        return spbEmptyMarkerMemory();
    }
    return { schema: SPB_MARKER_MEMORY_SCHEMA, version: 1, entries: parsed.entries };
}

/** Returns false when the host refused to store it on the sequence. */
function spbWriteMarkerMemoryStore(sequence, store) {
    var markers = null;
    try { markers = sequence.markers; } catch (e) { return false; }
    if (!markers) { return false; }
    var marker = spbFindNamedMarker(sequence, SPB_MARKER_MEMORY);

    if (!spbHasEntries(store.entries)) {
        if (!marker) { return true; }
        // Nothing left to remember; drop the marker when the host allows it.
        if (spbDeleteNamedMarker(sequence, SPB_MARKER_MEMORY)) { return true; }
    }
    try {
        if (!marker) {
            marker = markers.createMarker(0);
            if (!marker) { return false; }
            marker.name = SPB_MARKER_MEMORY;
        }
        marker.comments = SPB_JSON.stringify(store);
        return true;
    } catch (e2) {
        return false;
    }
}

/*
 * A long sequence would otherwise write a snapshot for every marker into one
 * marker comment. Keeping the newest entries keeps Undo useful where it
 * matters and keeps the record small; the drop counts are reported so the
 * panel can say that undo is partial instead of silently restoring half a
 * timeline.
 */
var SPB_MARKER_MEMORY_LIMIT = 500;

function spbCapList(list, limit) {
    if (!list) { return { list: [], dropped: 0 }; }
    if (list.length <= limit) { return { list: list, dropped: 0 }; }
    return { list: list.slice(list.length - limit), dropped: list.length - limit };
}

function spbReadMarkerMemory(sequence, prefix) {
    var store = spbReadMarkerMemoryStore(sequence);
    var entry = store.entries[prefix];
    if (!entry || typeof entry !== 'object') { return null; }
    return {
        prefix: prefix,
        previous: entry.previous || [],
        snapshot: entry.snapshot || [],
        savedAt: entry.savedAt || '',
        snapshotComplete: entry.snapshotComplete !== false,
        truncated: entry.truncated || { previous: 0, snapshot: 0 }
    };
}

function spbWriteMarkerMemory(sequence, prefix, entry) {
    var store = spbReadMarkerMemoryStore(sequence);
    var previous = spbCapList(entry.previous || [], SPB_MARKER_MEMORY_LIMIT);
    var snapshot = spbCapList(entry.snapshot || [], SPB_MARKER_MEMORY_LIMIT);
    // Undo deletes every marker and puts the snapshot back, so a partial
    // snapshot would destroy the markers it left out. When the snapshot does
    // not fit, drop it entirely: no undo is far better than a lossy undo.
    var snapshotComplete = snapshot.dropped === 0;
    store.entries[prefix] = {
        prefix: prefix,
        previous: previous.list,
        snapshot: snapshotComplete ? snapshot.list : [],
        snapshotComplete: snapshotComplete,
        savedAt: entry.savedAt || spbIsoNow(),
        truncated: { previous: previous.dropped, snapshot: snapshot.dropped }
    };
    return {
        saved: spbWriteMarkerMemoryStore(sequence, store),
        truncated: { previous: previous.dropped, snapshot: snapshot.dropped },
        snapshotComplete: snapshotComplete
    };
}

function spbClearMarkerMemory(sequence, prefix) {
    var store = spbReadMarkerMemoryStore(sequence);
    if (!store.entries[prefix]) { return true; }
    delete store.entries[prefix];
    return spbWriteMarkerMemoryStore(sequence, store);
}

/** Forgets the undo history for one prefix (the panel's "Forget undo"). */
function spbApiClearMarkerMemory(args) {
    var prefix = spbMarkerPrefix(args.prefix);
    var sequence = null;
    if (args.sequenceId) {
        try { sequence = spbResolveSequence(args.sequenceId); } catch (e) { sequence = null; }
    }
    if (!sequence) { return { sequenceId: '', prefix: prefix, cleared: false }; }
    var had = !!spbReadMarkerMemory(sequence, prefix);
    var removed = spbClearMarkerMemory(sequence, prefix);
    return {
        sequenceId: String(sequence.sequenceID),
        prefix: prefix,
        cleared: !!(had && removed)
    };
}

/** Read-only: the panel uses it to enable Undo marker write after a reload. */
function spbApiReadMarkerMemory(args) {
    var prefix = spbMarkerPrefix(args.prefix);
    var sequence = null;
    if (args.sequenceId) {
        try { sequence = spbResolveSequence(args.sequenceId); } catch (e) { sequence = null; }
    }
    if (!sequence) { return { sequenceId: '', prefix: prefix, memory: null }; }
    return {
        sequenceId: String(sequence.sequenceID),
        prefix: prefix,
        memory: spbReadMarkerMemory(sequence, prefix)
    };
}

/* ---------------------------------------------------------------------------
 * Settings record: naming pattern, build options and roster on the sequence
 * -------------------------------------------------------------------------
 * The panel used to keep these in the browser only, so the same project opened
 * on another machine lost its roster and naming pattern. They now live in an
 * `SPB settings` marker (JSON in its comments) next to the build manifest, so
 * they travel with the project and with any copy of the sequence.
 */
var SPB_SETTINGS_MARKER = 'SPB settings';
var SPB_SETTINGS_SCHEMA = 'character-scenepacks/settings';
var SPB_SETTINGS_MAX_CHARS = 16000;

function spbReadSettings(sequence) {
    var marker = spbFindNamedMarker(sequence, SPB_SETTINGS_MARKER);
    if (!marker) { return null; }
    var text = spbMarkerComments(marker);
    if (!text) { return null; }
    var parsed = null;
    try { parsed = SPB_JSON.parse(text); } catch (e) { return null; }
    if (!parsed || typeof parsed !== 'object') { return null; }
    if (!parsed.settings || typeof parsed.settings !== 'object') { return null; }
    return {
        schema: SPB_SETTINGS_SCHEMA,
        version: spbNum(parsed.version) || 1,
        savedAt: String(parsed.savedAt || ''),
        settings: parsed.settings
    };
}

/** {saved, reason, savedAt}: reason is 'too-large' when the record was refused. */
function spbWriteSettings(sequence, settings) {
    var markers = null;
    try { markers = sequence.markers; } catch (e) { return { saved: false, reason: 'no-markers' }; }
    if (!markers) { return { saved: false, reason: 'no-markers' }; }
    var savedAt = spbIsoNow();
    var text = SPB_JSON.stringify({
        schema: SPB_SETTINGS_SCHEMA,
        version: 1,
        savedAt: savedAt,
        settings: settings || {}
    });
    if (text.length > SPB_SETTINGS_MAX_CHARS) {
        return { saved: false, reason: 'too-large' };
    }
    try {
        var marker = spbFindNamedMarker(sequence, SPB_SETTINGS_MARKER);
        if (!marker) {
            marker = markers.createMarker(0);
            if (!marker) { return { saved: false, reason: 'no-marker' }; }
            marker.name = SPB_SETTINGS_MARKER;
        }
        marker.comments = text;
        return { saved: true, reason: '', savedAt: savedAt };
    } catch (e2) {
        return { saved: false, reason: 'refused' };
    }
}

function spbApiReadSettings(args) {
    var sequence = null;
    if (args.sequenceId) {
        try { sequence = spbResolveSequence(args.sequenceId); } catch (e) { sequence = null; }
    }
    if (!sequence) { return { sequenceId: '', sequenceName: '', settings: null, savedAt: '' }; }
    var record = spbReadSettings(sequence);
    return {
        sequenceId: String(sequence.sequenceID),
        sequenceName: spbItemName(sequence.projectItem),
        settings: record ? record.settings : null,
        savedAt: record ? record.savedAt : ''
    };
}

function spbApiWriteSettings(args) {
    spbEnsureProject();
    var sequence = spbResolveSequence(args.sequenceId);
    if (!sequence) {
        throw new Error('No sequence to store the settings on: pick one and refresh.');
    }
    if (!args.settings || typeof args.settings !== 'object') {
        throw new Error('writeSettings needs a settings object.');
    }
    var res = spbWriteSettings(sequence, args.settings);
    return {
        sequenceId: String(sequence.sequenceID),
        saved: res.saved,
        reason: res.reason || '',
        savedAt: res.savedAt || ''
    };
}

/* ---------------------------------------------------------------------------
 * Project records: what the panel keeps on each sequence
 * -------------------------------------------------------------------------
 * Three named markers now live at tick 0 (manifest, marker history, settings).
 * This is the inventory the panel's Records report uses, plus a scoped cleanup
 * so a sequence does not have to carry bookkeeping its owner does not want.
 */
function spbRecordSummary(sequence) {
    var manifest = spbFindNamedMarker(sequence, SPB_MANIFEST_MARKER);
    var memory = spbFindNamedMarker(sequence, SPB_MARKER_MEMORY);
    var settings = spbFindNamedMarker(sequence, SPB_SETTINGS_MARKER);
    var build = spbFindNamedMarker(sequence, SPB_BUILD_JOURNAL);
    return {
        hasManifest: !!manifest,
        hasMarkerMemory: !!memory,
        hasSettings: !!settings,
        hasBuildJournal: !!build,
        manifestChars: manifest ? spbMarkerComments(manifest).length : 0,
        markerMemoryChars: memory ? spbMarkerComments(memory).length : 0,
        settingsChars: settings ? spbMarkerComments(settings).length : 0,
        buildChars: build ? spbMarkerComments(build).length : 0
    };
}

function spbApiProjectRecords(args) {
    spbEnsureProject();
    var seqs = spbAllSequences();
    var out = [], total = 0, withRecords = 0, i, s, row, summary;
    for (i = 0; i < seqs.length; i++) {
        s = seqs[i];
        row = {
            sequenceId: '', name: '', hasManifest: false, hasMarkerMemory: false,
            hasSettings: false, hasBuildJournal: false, recordsBytes: 0, error: ''
        };
        try { row.sequenceId = String(s.sequenceID); } catch (e0) { continue; }
        try { row.name = spbItemName(s.projectItem); } catch (e1) { row.name = '(unnamed sequence)'; }
        try {
            summary = spbRecordSummary(s);
            row.hasManifest = summary.hasManifest;
            row.hasMarkerMemory = summary.hasMarkerMemory;
            row.hasSettings = summary.hasSettings;
            row.hasBuildJournal = summary.hasBuildJournal;
            row.recordsBytes = summary.manifestChars + summary.markerMemoryChars +
                summary.settingsChars + summary.buildChars;
        } catch (e2) {
            row.error = spbMsg(e2);
        }
        if (row.hasManifest || row.hasMarkerMemory || row.hasSettings || row.hasBuildJournal) {
            withRecords++;
        }
        total += row.recordsBytes;
        out.push(row);
    }
    return {
        sequences: out,
        sequenceCount: out.length,
        withRecords: withRecords,
        totalBytes: total
    };
}

/**
 * scope: "markers" (undo history) | "settings" | "panel" (both) | "manifest" |
 * "build" (the one-step undo record) | "all". The build journal is never part
 * of "markers": clearing marker history must not silently delete the record
 * that undoes the last build.
 */
function spbApiClearRecords(args) {
    spbEnsureProject();
    var sequence = spbResolveSequence(args.sequenceId);
    if (!sequence) { throw new Error('No sequence to clean: pick one and refresh.'); }
    var scope = (args.scope === 'all' || args.scope === 'settings' || args.scope === 'manifest' ||
        args.scope === 'panel' || args.scope === 'build') ? args.scope : 'markers';
    var markers = null;
    try { markers = sequence.markers; } catch (e0) { markers = null; }
    if (!markers) {
        throw new Error('The sequence "' + spbItemName(sequence.projectItem) + '" does not expose a marker collection.');
    }

    var names = [];
    if (scope === 'all' || scope === 'markers' || scope === 'panel') { names.push(SPB_MARKER_MEMORY); }
    if (scope === 'all' || scope === 'settings' || scope === 'panel') { names.push(SPB_SETTINGS_MARKER); }
    if (scope === 'all' || scope === 'manifest') { names.push(SPB_MANIFEST_MARKER); }
    if (scope === 'all' || scope === 'build') { names.push(SPB_BUILD_JOURNAL); }

    var removed = [], i;
    for (i = 0; i < names.length; i++) {
        // The verified delete reports only markers that are actually gone, so
        // "Removed …" cannot name a record the host refused to drop.
        if (spbDeleteNamedMarker(sequence, names[i])) { removed.push(names[i]); }
    }
    var left = spbRecordSummary(sequence);
    return {
        sequenceId: String(sequence.sequenceID),
        scope: scope,
        removed: removed,
        remaining: {
            hasManifest: left.hasManifest,
            hasMarkerMemory: left.hasMarkerMemory,
            hasSettings: left.hasSettings,
            hasBuildJournal: left.hasBuildJournal
        }
    };
}

/* ---------------------------------------------------------------------------
 * Plan preview: what a build would do, without touching the project
 * -------------------------------------------------------------------------
 * validateJob already reports per-character totals; this returns the per-cut
 * rows (position, media range, insert time) so the plan can be exported and
 * reviewed before anything is created.
 */
function spbApiPreviewPlan(args) {
    spbEnsureProject();
    var source = spbResolveSequence(args.sourceSequenceId);
    if (!source) {
        throw new Error('The Main (Cut) sequence is no longer available. Re-scan and try again.');
    }
    var info = spbDescribeSequence(source);
    var opts = spbNormalizeOptions(args.options);
    spbWarmMediaRegistry(source);
    var trackIndex = Math.max(0, Math.round(spbNum(args.videoTrackIndex)));
    var bounds = (opts.handles.enabled && opts.handles.sceneSafe)
        ? spbTrackBounds(source, trackIndex, info) : [];
    var chars = args.characters || [];
    var rawNames = [], ri;
    for (ri = 0; ri < chars.length; ri++) { rawNames.push(chars[ri] && chars[ri].character); }
    spbRejectBadNames(rawNames);

    var sourceFingerprint = spbSourceFingerprint(source, trackIndex, info);
    var optionsKey = spbOptionsKey(opts);
    var out = [], totalDuration = 0, totalCuts = 0, totalSkipped = 0;
    var willClear = 0, clearClips = 0;
    var i, j, step, rows, skipped, character, plan, dur, cut;

    for (i = 0; i < chars.length; i++) {
        character = spbSanitizeName(chars[i].character) || 'Character';
        plan = spbPlan({ cuts: chars[i].cuts || [], options: args.options, bounds: bounds }, info);
        var target = spbTargetInfo(opts, character, chars[i].cuts || [], info, optionsKey, sourceFingerprint);
        rows = [];
        skipped = [];
        dur = 0;
        for (j = 0; j < plan.steps.length; j++) {
            step = plan.steps[j];
            rows.push({
                index: step.index,
                clipName: step.clipName,
                startTc: spbTc(step.start, info.fps),
                endTc: spbTc(step.start + step.duration, info.fps),
                insertTc: spbTc(step.insertAt, info.fps),
                insertTicks: step.insertAt,
                inFrame: Math.round(step.inPoint / spbFrameTicks(info.fps)),
                outFrame: Math.round(step.outPoint / spbFrameTicks(info.fps)),
                durationTicks: step.duration
            });
            dur += step.duration;
        }
        for (j = 0; j < plan.failures.length; j++) {
            cut = spbCutByIndex(chars[i].cuts || [], plan.failures[j].index);
            skipped.push({
                index: plan.failures[j].index,
                clipName: cut ? String(cut.clipName || '') : '',
                startTc: cut ? spbTc(spbTicks(cut.start), info.fps) : '',
                reason: plan.failures[j].reason
            });
        }
        // Reuse & rebuild empties an existing sequence, so the dry run has to
        // say so: that is the most destructive thing a build does.
        if (target.exists && opts.existingPolicy === 'reuse') {
            willClear++;
            clearClips += target.existingClips;
        }
        totalDuration += dur;
        totalCuts += rows.length;
        totalSkipped += skipped.length;
        out.push({
            character: character,
            sequenceName: target.sequenceName,
            binPath: opts.rootBinName + (opts.perCharBin ? ' / ' + character : ''),
            cuts: rows,
            skipped: skipped,
            clipCount: rows.length,
            skippedCount: skipped.length,
            durationTicks: dur,
            failed: plan.failures.length,
            failures: plan.failures.slice(0, 10),
            warnings: plan.warnings,
            exists: target.exists,
            existingClips: target.existingClips,
            binNameCollisions: target.binNameCollisions,
            unchanged: target.unchanged
        });
    }

    return {
        sequence: { name: info.name, fps: info.fps },
        characters: out,
        totalCuts: totalCuts,
        totalSkipped: totalSkipped,
        totalDurationTicks: totalDuration,
        willClear: willClear,
        clearClips: clearClips,
        options: opts
    };
}

/**
 * Best-effort check that Premiere actually wrote the file it was asked for.
 * exportAsFinalCutProXML() returns nothing, so without this a refused write
 * would be reported as a success. null means the host cannot tell.
 */
function spbFileInfo(path) {
    try {
        if (typeof File === 'undefined') { return null; }
        var f = new File(String(path));
        return f.exists === true ? { exists: true, bytes: spbNum(f.length) } : { exists: false, bytes: 0 };
    } catch (e) {
        return null;
    }
}

/**
 * Writes a Final Cut Pro 7 XML of a built sequence (or of the whole project)
 * so the timeline can be opened in Resolve/FCP without a manual rebuild.
 */
function spbApiExportXml(args) {
    spbEnsureProject();
    var path = spbTrim(args.path == null ? '' : String(args.path));
    if (!path) {
        throw new Error('No output path was supplied for the XML export.');
    }
    if (args.projectWide) {
        if (typeof app.project.exportFinalCutProXML !== 'function') {
            throw new Error('This Premiere build does not expose Project.exportFinalCutProXML().');
        }
        try { app.project.exportFinalCutProXML(path, 1); } catch (e) {
            throw new Error('Premiere refused the project XML export: ' + spbMsg(e));
        }
        return { mode: 'project', path: path, exported: true, file: spbFileInfo(path) };
    }

    var sequence = spbResolveSequence(args.sequenceId);
    if (!sequence) {
        throw new Error('No Main (Cut) sequence: nothing is active and the saved sequence is gone. Pick one and refresh.');
    }
    if (typeof sequence.exportAsFinalCutProXML !== 'function') {
        throw new Error('This Premiere build does not expose Sequence.exportAsFinalCutProXML().');
    }
    try { sequence.exportAsFinalCutProXML(path); } catch (e2) {
        throw new Error('Premiere refused the XML export: ' + spbMsg(e2));
    }
    return {
        mode: 'sequence',
        sequenceId: String(sequence.sequenceID),
        sequenceName: spbDescribeSequence(sequence).name,
        path: path,
        exported: true,
        file: spbFileInfo(path)
    };
}

function spbApiReadManifest(args) {
    spbEnsureProject();
    var sequence = spbResolveSequence(args.sequenceId);
    if (!sequence) {
        throw new Error('No Main (Cut) sequence: nothing is active and the saved sequence is gone. Pick one and refresh.');
    }
    return {
        sequenceId: String(sequence.sequenceID),
        sequenceName: spbItemName(sequence.projectItem),
        manifest: spbReadManifest(sequence)
    };
}

/* ---------------------------------------------------------------------------
 * API commands
 * ------------------------------------------------------------------------- */
function spbApiPing() {
    return {
        version: SPB_VERSION,
        app: (typeof app !== 'undefined' && app.version) ? String(app.version) : '',
        project: (app.project && app.project.name) ? String(app.project.name) : '',
        projectOpen: !!app.project
    };
}

function spbApiGetSequences() {
    spbEnsureProject();
    var list = [], seqs = spbAllSequences(), i, s, row;
    for (i = 0; i < seqs.length; i++) {
        s = seqs[i];
        row = {
            sequenceId: '',
            name: '',
            videoTracks: 0,
            audioTracks: 0,
            durationTicks: 0,
            isActive: false
        };
        try { row.sequenceId = String(s.sequenceID); } catch (e) { continue; }
        try { row.name = String(s.name); } catch (e2) { row.name = '(unnamed sequence)'; }
        try { row.videoTracks = s.videoTracks.numTracks; } catch (e3) { /* unknown */ }
        try { row.audioTracks = s.audioTracks.numTracks; } catch (e4) { /* unknown */ }
        try { row.durationTicks = spbTicks(s.end); } catch (e5) { /* unknown */ }
        list.push(row);
    }
    var activeId = spbActiveSequenceId();
    for (i = 0; i < list.length; i++) { list[i].isActive = (list[i].sequenceId === activeId); }
    return {
        sequences: list,
        activeSequenceId: activeId,
        projectName: (app.project && app.project.name) ? String(app.project.name) : ''
    };
}

function spbApiScanSequence(args) {
    spbEnsureProject();
    var sequence = spbResolveSequence(args.sequenceId);
    if (!sequence) {
        throw new Error('No Main (Cut) sequence: nothing is active and the saved sequence is gone. Pick one and refresh.');
    }
    var info = spbDescribeSequence(sequence);
    var trackIndex = Math.max(0, Math.round(spbNum(args.videoTrackIndex)));
    var mode = args.mode === 'clips' || args.mode === 'markers' ? args.mode : 'auto';
    var warnings = [];
    var cuts = [];
    var used = 'clips';
    var track = null;

    try { track = sequence.videoTracks[trackIndex]; } catch (e) { track = null; }
    if (!track) {
        throw new Error('The sequence "' + info.name + '" has no video track V' + (trackIndex + 1) + '.');
    }
    if (mode !== 'markers') {
        try {
            cuts = spbReadClipCuts(sequence, track, info, trackIndex);
        } catch (e2) {
            warnings.push('Clip scan failed: ' + spbMsg(e2));
        }
    }

    if (mode === 'markers' || (mode === 'auto' && cuts.length < 2)) {
        var markerCuts = [];
        try {
            markerCuts = spbReadMarkerCuts(sequence, track, info, trackIndex);
        } catch (e3) {
            warnings.push('Marker scan failed: ' + spbMsg(e3));
        }
        if (mode === 'markers' || markerCuts.length > cuts.length) {
            if (mode === 'auto') {
                warnings.push('Scene markers looked better than the clip list (' + markerCuts.length + ' vs ' + cuts.length + '), so they were used.');
            }
            cuts = markerCuts;
            used = 'markers';
        }
    }

    if (!cuts.length) {
        throw new Error('No cuts found on V' + (trackIndex + 1) + ' of "' + info.name + '". Run Scene Edit Detection first, or switch the detection mode.');
    }

    var truncated = 0;
    for (var i = 0; i < cuts.length; i++) { if (cuts[i].truncated) { truncated++; } }
    if (truncated) {
        warnings.push(truncated + ' marker segment(s) ran past the end of their clip and were shortened to the media bounds.');
    }

    // Restore path: hand each cut whatever characters its marker carries.
    var markerInfo = { prefix: spbMarkerPrefix(args.prefix), found: 0, applied: 0, orphaned: 0 };
    try {
        markerInfo = spbAttachMarkerCharacters(sequence, cuts, markerInfo.prefix, info.fps);
    } catch (e4) {
        warnings.push('Character markers could not be read back: ' + spbMsg(e4));
    }
    if (markerInfo.orphaned) {
        warnings.push(markerInfo.orphaned + ' marker(s) with the prefix "' + markerInfo.prefix +
            '" sit where no cut starts; they were ignored (re-cut since they were written?).');
    }

    return {
        sequence: info,
        mode: used,
        videoTrackIndex: trackIndex,
        cuts: cuts,
        markers: markerInfo,
        warnings: warnings
    };
}

/**
 * Moves the Timeline playhead to a scanned cut (ticks). Premiere only shows a
 * CTI for the sequence that is open in the Timeline, so a sequence that is not
 * active is reported instead of moved silently.
 */
function spbApiSeekSequence(args) {
    spbEnsureProject();
    var sequence = spbResolveSequence(args.sequenceId);
    if (!sequence) {
        throw new Error('No Main (Cut) sequence: nothing is active and the saved sequence is gone. Pick one and refresh.');
    }
    var id = String(sequence.sequenceID);
    var activeId = spbActiveSequenceId();
    var target = Math.max(0, spbTicks(args.ticks));
    var out = {
        sequenceId: id,
        activeSequenceId: activeId,
        active: activeId === id,
        targetTicks: target,
        moved: false,
        reason: ''
    };
    if (activeId !== id) {
        out.reason = 'The scanned sequence is not the one open in the Timeline, so the playhead did not move.';
        return out;
    }
    if (typeof sequence.setPlayerPosition !== 'function') {
        out.reason = 'This Premiere build does not expose Sequence.setPlayerPosition().';
        return out;
    }
    try {
        sequence.setPlayerPosition(target);
        out.moved = true;
    } catch (e) {
        out.reason = 'Premiere refused setPlayerPosition(): ' + spbMsg(e);
    }
    return out;
}

/**
 * The clips currently selected in the Timeline of the scanned sequence.
 * Sequence.getSelection() only reflects the sequence that is open, so an
 * inactive sequence returns an empty list and says why.
 */
function spbApiGetSelection(args) {
    spbEnsureProject();
    var sequence = spbResolveSequence(args.sequenceId);
    if (!sequence) {
        throw new Error('No Main (Cut) sequence: nothing is active and the saved sequence is gone. Pick one and refresh.');
    }
    var id = String(sequence.sequenceID);
    var activeId = spbActiveSequenceId();
    var info = spbDescribeSequence(sequence);
    var out = {
        sequenceId: id,
        activeSequenceId: activeId,
        active: activeId === id,
        selected: [],
        count: 0,
        reason: ''
    };
    if (!out.active) {
        out.reason = 'The scanned sequence is not the one open in the Timeline, so its selection cannot be read.';
        return out;
    }
    if (typeof sequence.getSelection !== 'function') {
        out.reason = 'This Premiere build does not expose Sequence.getSelection().';
        return out;
    }

    var picked = [], t, i, clips, clip;
    try { picked = sequence.getSelection() || []; } catch (e) { picked = []; }
    var wanted = [];
    for (t = 0; t < sequence.videoTracks.numTracks; t++) {
        try { clips = sequence.videoTracks[t].clips; } catch (e2) { continue; }
        if (!clips) { continue; }
        for (i = 0; i < clips.numItems; i++) {
            clip = clips[i];
            for (var k = 0; k < picked.length; k++) {
                if (picked[k] === clip) {
                    var item = null;
                    try { item = clip.projectItem; } catch (e3) { item = null; }
                    wanted.push({
                        track: 'V' + (t + 1),
                        trackIndex: t,
                        start: spbTicks(clip.start),
                        end: spbTicks(clip.end),
                        inPoint: spbTicks(clip.inPoint),
                        outPoint: spbTicks(clip.outPoint),
                        mediaId: item ? spbItemNodeId(item) : '',
                        clipName: spbClipName(clip, item)
                    });
                }
            }
        }
    }
    wanted.sort(function (a, b) { return a.start - b.start; });
    out.selected = wanted;
    out.count = wanted.length;
    out.fps = info.fps;
    if (!wanted.length) {
        out.reason = 'No clips are selected in the Timeline.';
    }
    return out;
}

/**
 * Reads the scanned track WITHOUT substituting a missing out point, so speed
 * remaps, stills and nested sequences (where the timeline duration and the
 * media range disagree) stay visible. spbReadClipCuts fills that gap for the
 * build, which would hide exactly these problems.
 */
function spbApiAuditSource(args) {
    spbEnsureProject();
    var sequence = spbResolveSequence(args.sequenceId);
    if (!sequence) {
        throw new Error('No Main (Cut) sequence: nothing is active and the saved sequence is gone. Pick one and refresh.');
    }
    var info = spbDescribeSequence(sequence);
    var trackIndex = Math.max(0, Math.round(spbNum(args.videoTrackIndex)));
    var track = null;
    try { track = sequence.videoTracks[trackIndex]; } catch (e) { track = null; }
    if (!track) {
        throw new Error('The sequence "' + info.name + '" has no video track V' + (trackIndex + 1) + '.');
    }
    var minFrames = Math.round(spbNum(args.minFrames));
    if (!(minFrames > 0)) { minFrames = 6; }

    var frame = spbFrameTicks(info.fps);
    var rows = [], clips = null, i, clip, item, start, end, inP, outP, mediaId;
    try { clips = track.clips; } catch (e2) { clips = null; }
    if (!clips) { throw new Error('The clips on V' + (trackIndex + 1) + ' are not readable.'); }

    for (i = 0; i < clips.numItems; i++) {
        clip = clips[i];
        start = 0; end = 0;
        try { start = spbTicks(clip.start); end = spbTicks(clip.end); } catch (e3) { continue; }
        if (!(end > start)) { continue; }
        item = null;
        try { item = clip.projectItem; } catch (e4) { item = null; }
        inP = 0; outP = 0;
        try { inP = spbTicks(clip.inPoint); } catch (e5) { inP = 0; }
        try { outP = spbTicks(clip.outPoint); } catch (e6) { outP = 0; }
        mediaId = item ? spbItemNodeId(item) : '';
        rows.push({
            start: start, end: end, inPoint: inP, outPoint: outP,
            duration: end - start, mediaId: mediaId,
            name: spbClipName(clip, item),
            offline: spbIsOffline(item),
            nested: spbIsNested(item)
        });
    }
    rows.sort(function (a, b) { return a.start - b.start; });

    var issues = [], counts = { gap: 0, overlap: 0, duplicate: 0, short: 0, offline: 0, mismatch: 0, nested: 0 };
    var seen = {}, i2, key, row, prev = null;

    function add(type, rowIndex, detail) {
        counts[type] = (counts[type] || 0) + 1;
        issues.push({ type: type, index: rowIndex, detail: detail });
    }

    for (i2 = 0; i2 < rows.length; i2++) {
        row = rows[i2];
        if (prev) {
            if (row.start > prev.end + frame) {
                add('gap', i2 + 1, 'Gap of ' + Math.round((row.start - prev.end) / frame) + ' frame(s) before this cut.');
            } else if (row.start < prev.end - frame) {
                add('overlap', i2 + 1, 'Overlaps the previous clip by ' + Math.round((prev.end - row.start) / frame) + ' frame(s).');
            }
        }
        if (row.duration < minFrames * frame) {
            add('short', i2 + 1, 'Only ' + Math.round(row.duration / frame) + ' frame(s) long (threshold ' + minFrames + ').');
        }
        if (row.offline) {
            add('offline', i2 + 1, 'The source media is offline.');
        }
        if (row.nested) {
            add('nested', i2 + 1, 'This clip is a nested sequence, not plain media.');
        }
        if (row.outPoint > row.inPoint && Math.abs(row.duration - (row.outPoint - row.inPoint)) > frame) {
            add('mismatch', i2 + 1, 'Timeline duration (' + Math.round(row.duration / frame) +
                ' frames) does not match the media range (' + Math.round((row.outPoint - row.inPoint) / frame) +
                ' frames): speed change, still or nested sequence.');
        }
        if (row.mediaId && row.outPoint > row.inPoint) {
            key = row.mediaId + '|' + row.inPoint + '|' + row.outPoint;
            if (seen[key] !== undefined) {
                add('duplicate', i2 + 1, 'Same media range as cut #' + seen[key] + ' (the same shot twice).');
            } else {
                seen[key] = i2 + 1;
            }
        }
        prev = row;
    }

    var totalIssues = issues.length;
    return {
        sequenceId: String(sequence.sequenceID),
        sequenceName: info.name,
        fps: info.fps,
        videoTrackIndex: trackIndex,
        cutCount: rows.length,
        minFrames: minFrames,
        durationTicks: rows.length ? rows[rows.length - 1].end : 0,
        counts: counts,
        issues: issues,
        clean: totalIssues === 0
    };
}

function spbIsOffline(item) {
    if (!item) { return true; }
    try { return typeof item.isOffline === 'function' ? item.isOffline() === true : false; } catch (e) { return false; }
}

function spbIsNested(item) {
    if (!item) { return false; }
    try { return typeof item.isSequence === 'function' ? item.isSequence() === true : false; } catch (e) { return false; }
}

/* ---------------------------------------------------------------------------
 * Character names
 * -------------------------------------------------------------------------
 * The panel rejects unusable names, but these commands are also callable
 * directly (and will be reused by the UXP port), so the host checks too rather
 * than letting a bad name become a bin.
 */
var SPB_NAME_MAX = 64;
var SPB_ILLEGAL_NAME = /[\\/:*?"<>|\u0000-\u001f]/;
var SPB_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** Empty string when the name is usable, otherwise why it is not. */
function spbNameProblem(raw) {
    var text = String(raw == null ? '' : raw);
    var trimmed = spbTrim(text);
    var bad = text.match(SPB_ILLEGAL_NAME);
    if (!trimmed) { return 'is empty'; }
    if (bad) { return 'contains "' + bad[0] + '", which Premiere cannot use in a bin name'; }
    if (/^\.+$/.test(trimmed)) { return 'is only dots'; }
    if (trimmed.charAt(trimmed.length - 1) === '.' || trimmed.charAt(trimmed.length - 1) === ' ') {
        return 'ends with a dot or a space';
    }
    if (SPB_RESERVED_NAME.test(trimmed)) { return 'is a device name Windows reserves'; }
    if (spbSanitizeName(text).length > SPB_NAME_MAX) {
        return 'is longer than ' + SPB_NAME_MAX + ' characters';
    }
    return '';
}

function spbRejectBadNames(names) {
    var bad = [], i, issue;
    for (i = 0; i < (names || []).length; i++) {
        issue = spbNameProblem(names[i]);
        if (issue) { bad.push('"' + String(names[i]) + '" ' + issue); }
    }
    if (bad.length) {
        throw new Error('Character name(s) Premiere cannot use as a bin name: ' +
            bad.slice(0, 5).join('; ') + (bad.length > 5 ? ' …and ' + (bad.length - 5) + ' more' : '') + '.');
    }
}

/**
 * Where a build for one character would land. Shared by validateJob and
 * previewPlan so the dry run cannot drift from what the build will do.
 */
function spbTargetInfo(opts, character, cuts, info, optionsKey, sourceFingerprint) {
    var seqName = spbFormatName(opts.namePattern, character, info.name, 1);
    var targetBin = spbFindBin(app.project.rootItem, opts.rootBinName);
    if (targetBin && opts.perCharBin) {
        targetBin = spbFindBin(targetBin, spbSanitizeName(character) || 'Character');
    }
    var existingSeq = targetBin ? spbFindChildSequence(targetBin, seqName) : null;
    var signature = spbSignatureOf(cuts || []);
    var manifest = existingSeq ? spbReadManifest(existingSeq) : null;
    // Unchanged means the same cuts, settings and source as the last build AND
    // that build actually finished: a sequence left short by failed inserts or
    // a failed read-back must be rebuilt, never skipped.
    var unchanged = !!(manifest && manifest.signature === signature &&
        manifest.optionsKey === optionsKey &&
        manifest.sourceFingerprint === sourceFingerprint &&
        manifest.verified === true && manifest.complete === true &&
        (opts.audioMode !== 'linked' || manifest.audioVerified === true));

    // Version mode creates a sibling bin per build, so a bin that differs only
    // in case would split the same character across two bins.
    var collisions = [];
    var rootBin = spbFindBin(app.project.rootItem, opts.rootBinName);
    if (rootBin && opts.perCharBin) {
        var wantedBin = spbSanitizeName(character) || 'Character';
        var kids = null, k;
        try { kids = rootBin.children; } catch (e) { kids = null; }
        if (kids) {
            for (k = 0; k < kids.numItems; k++) {
                if (!spbIsBin(kids[k])) { continue; }
                if (String(spbItemName(kids[k])).toLowerCase() === wantedBin.toLowerCase() &&
                    spbItemName(kids[k]) !== wantedBin) {
                    collisions.push(spbItemName(kids[k]));
                }
            }
        }
    }

    return {
        sequenceName: seqName,
        exists: !!existingSeq,
        existingClips: existingSeq ? spbCountClips(existingSeq) : 0,
        binNameCollisions: collisions,
        signature: signature,
        manifest: manifest,
        unchanged: unchanged
    };
}

/** The cut with this index, or null (plan failures only carry the index). */
function spbCutByIndex(cuts, index) {
    var wanted = Number(index);
    for (var i = 0; i < (cuts || []).length; i++) {
        if (Number(cuts[i].index) === wanted) { return cuts[i]; }
    }
    return null;
}

function spbApiValidateJob(args) {
    spbEnsureProject();
    var source = spbResolveSequence(args.sourceSequenceId);
    if (!source) { throw new Error('The Main (Cut) sequence is no longer available. Re-scan and try again.'); }
    var info = spbDescribeSequence(source);
    var opts = spbNormalizeOptions(args.options);
    spbWarmMediaRegistry(source);

    var chars = args.characters || [];
    var rawNames = [], ri;
    for (ri = 0; ri < chars.length; ri++) { rawNames.push(chars[ri] && chars[ri].character); }
    spbRejectBadNames(rawNames);

    var out = [], total = 0, i, plan, dur, j, character;
    var trackIndex = Math.max(0, Math.round(spbNum(args.videoTrackIndex)));
    var bounds = (opts.handles.enabled && opts.handles.sceneSafe)
        ? spbTrackBounds(source, trackIndex, info) : [];
    var sourceFingerprint = spbSourceFingerprint(source, trackIndex, info);
    var optionsKey = spbOptionsKey(opts);

    for (i = 0; i < chars.length; i++) {
        character = spbSanitizeName(chars[i].character) || 'Character';
        plan = spbPlan({ cuts: chars[i].cuts || [], options: args.options, bounds: bounds }, info);
        dur = 0;
        for (j = 0; j < plan.steps.length; j++) { dur += plan.steps[j].duration; }
        total += dur;

        // Where the build would land, and whether that would clear something.
        var target = spbTargetInfo(opts, character, chars[i].cuts || [], info, optionsKey, sourceFingerprint);

        out.push({
            character: character,
            requested: (chars[i].cuts || []).length,
            valid: plan.steps.length,
            failed: plan.failures.length,
            failures: plan.failures.slice(0, 10),
            warnings: plan.warnings,
            durationTicks: dur,
            headClamps: plan.headClamps,
            tailClamps: plan.tailClamps,
            sceneClamps: plan.sceneHead + plan.sceneTail,
            unknownTail: plan.unknownTail,
            sequenceName: target.sequenceName,
            exists: target.exists,
            existingClips: target.existingClips,
            binNameCollisions: target.binNameCollisions,
            signature: target.signature,
            manifest: target.manifest,
            unchanged: target.unchanged
        });
    }

    return {
        sequence: info,
        characters: out,
        totalDurationTicks: total,
        options: opts,
        sourceFingerprint: sourceFingerprint,
        optionsKey: optionsKey
    };
}

/**
 * Re-reads the built sequence and compares it with the plan. overwriteClip's
 * return value can be optimistic: a clip can land at the wrong range or not at
 * all. Count, per-clip in/out and total duration are checked here.
 */
function spbVerifyBuild(sequence, steps, info, audio) {
    var label = audio ? "A1" : "V1";
    var frame = spbFrameTicks(info.fps);
    // Clips are read back sorted by start, so compare against steps in the same
    // order: "original Main (Cut) timecode" keeps the cut order, which is not
    // always the insertion order once cuts are re-imported or edited.
    var expected = (steps || []).slice().sort(function (a, b) { return a.insertAt - b.insertAt; });
    var clips = [], list = null, i, clip, start, end, inP, outP;
    try {
        list = (audio ? sequence.audioTracks : sequence.videoTracks)[0].clips;
    } catch (e) { list = null; }
    var out = {
        ok: false,
        clipCount: 0,
        expectedClips: expected.length,
        durationTicks: 0,
        expectedDurationTicks: 0,
        issues: []
    };
    if (!list) {
        out.issues.push({ index: 0, type: 'unreadable', detail: label + ' could not be read back for verification.' });
        return out;
    }
    for (i = 0; i < list.numItems; i++) {
        clip = list[i];
        try { start = spbTicks(clip.start); end = spbTicks(clip.end); } catch (e2) { continue; }
        if (!(end > start)) { continue; }
        try { inP = spbTicks(clip.inPoint); } catch (e3) { inP = 0; }
        try { outP = spbTicks(clip.outPoint); } catch (e4) { outP = 0; }
        clips.push({ start: start, end: end, inPoint: inP, outPoint: outP });
    }
    clips.sort(function (a, b) { return a.start - b.start; });
    out.clipCount = clips.length;

    var expectedDuration = 0;
    for (i = 0; i < expected.length; i++) { expectedDuration += expected[i].duration; }
    out.expectedDurationTicks = expectedDuration;
    for (i = 0; i < clips.length; i++) { out.durationTicks += clips[i].end - clips[i].start; }

    if (clips.length !== expected.length) {
        out.issues.push({
            index: 0,
            type: 'count',
            detail: label + ' holds ' + clips.length + ' clip(s); the plan inserted ' + expected.length + '.'
        });
    }

    var limit = Math.min(clips.length, expected.length);
    for (i = 0; i < limit; i++) {
        if (Math.abs(clips[i].start - expected[i].insertAt) > frame) {
            out.issues.push({
                index: expected[i].index, type: 'position',
                detail: label + ' cut #' + expected[i].index + ' starts at ' + spbTc(clips[i].start, info.fps) +
                    ', the plan put it at ' + spbTc(expected[i].insertAt, info.fps) + '.'
            });
        }
        if (Math.abs(clips[i].inPoint - expected[i].inPoint) > frame ||
            Math.abs(clips[i].outPoint - expected[i].outPoint) > frame) {
            out.issues.push({
                index: expected[i].index, type: 'range',
                detail: label + ' cut #' + expected[i].index + ' landed with a different media range (in ' +
                    Math.round(clips[i].inPoint / frame) + '/out ' + Math.round(clips[i].outPoint / frame) +
                    ' instead of in ' + Math.round(expected[i].inPoint / frame) + '/out ' + Math.round(expected[i].outPoint / frame) + ').'
            });
        }
    }
    if (Math.abs(out.durationTicks - expectedDuration) > frame) {
        out.issues.push({
            index: 0, type: 'duration',
            detail: label + ' duration is ' + spbTc(out.durationTicks, info.fps) +
                ', the plan is ' + spbTc(expectedDuration, info.fps) + '.'
        });
    }
    out.ok = out.issues.length === 0;
    return out;
}

function spbApiBuildCharacter(args) {
    spbEnsureProject();
    spbRejectBadNames([args.character]);
    var source = spbResolveSequence(args.sourceSequenceId);
    if (!source) { throw new Error('The Main (Cut) sequence is no longer available. Re-scan and try again.'); }

    var info = spbDescribeSequence(source);
    var opts = spbNormalizeOptions(args.options);
    var character = spbSanitizeName(args.character) || 'Character';
    spbWarmMediaRegistry(source);

    var trackIndex = Math.max(0, Math.round(spbNum(args.videoTrackIndex)));
    var bounds = (opts.handles.enabled && opts.handles.sceneSafe)
        ? spbTrackBounds(source, trackIndex, info) : [];
    var plan = spbPlan({ cuts: args.cuts || [], options: args.options, bounds: bounds }, info);
    if (!plan.steps.length) {
        throw new Error('Nothing to insert for "' + character + '": ' +
            (plan.failures.length ? plan.failures[0].reason : 'no cuts were supplied.'));
    }

    var binInfo = spbEnsureBinTree(opts.rootBinName, opts.perCharBin ? character : '');
    var seqName = spbFormatName(opts.namePattern, character, info.name, 1);
    var obtained = spbObtainSequence(binInfo.bin, seqName, source, plan.steps[0].item, opts, plan.warnings,
        spbPendingBuildTarget(source, character, binInfo.path, seqName, opts, args.buildJournalId));
    var sequence = obtained.sequence;

    try { app.project.openSequence(String(sequence.sequenceID)); } catch (e) { /* not fatal */ }

    var vTrack = null;
    try { vTrack = sequence.videoTracks[0]; } catch (e2) { vTrack = null; }
    if (!vTrack) { throw new Error('The sequence "' + obtained.name + '" has no video track to insert into.'); }

    var aTrack = null;
    if (opts.audioMode === 'linked') {
        try {
            if (sequence.audioTracks.numTracks > 0) { aTrack = sequence.audioTracks[0]; }
        } catch (e3) { aTrack = null; }
        if (!aTrack) { plan.warnings.push('Audio was requested but the sequence has no audio track; only video was inserted.'); }
    }

    var backups = [];
    var backedUp = {};
    var failures = plan.failures;
    var inserted = 0, audioFailures = [];
    var i, step, item, key, okVideo;

    try {
        for (i = 0; i < plan.steps.length; i++) {
            step = plan.steps[i];
            item = step.item;
            key = step.mediaId || ('k' + i);
            if (!backedUp[key]) {
                backedUp[key] = true;
                backups.push({ item: item, rec: spbCaptureMarks(item) });
            }
            try {
                item.setInPoint(step.inPoint, 4);
                item.setOutPoint(step.outPoint, 4);
                okVideo = vTrack.overwriteClip(item, step.insertAt);
                if (okVideo === false) { throw new Error('Premiere refused the overwrite on V1.'); }
                inserted++;
                if (aTrack) {
                    try {
                        if (aTrack.overwriteClip(item, step.insertAt) === false) {
                            throw new Error('Premiere refused the overwrite on A1.');
                        }
                    } catch (audioError) {
                        audioFailures.push({ index: step.index, type: 'audio', detail: spbMsg(audioError) });
                    }
                }
            } catch (err) {
                failures.push({ index: step.index, reason: 'Insert failed: ' + spbMsg(err) });
            }
        }
    } finally {
        // Put the master clips' source marks back the way we found them - also
        // when something escapes the per-clip catch above, so a failed build
        // never leaves the build's in/out points on the user's media.
        for (i = 0; i < backups.length; i++) { spbRestoreMarks(backups[i].item, backups[i].rec); }
    }

    var sequenceEnd = 0;
    try { sequenceEnd = spbTicks(sequence.end); } catch (e4) { /* unknown */ }

    var verification;
    try {
        verification = spbVerifyBuild(sequence, plan.steps, info);
        if (opts.audioMode === 'linked') {
            var audioVerification = spbVerifyBuild(sequence, plan.steps, info, true);
            verification.audio = audioVerification;
            verification.issues = verification.issues.concat(audioFailures, audioVerification.issues);
            verification.ok = verification.ok && audioVerification.ok && audioFailures.length === 0;
        }
    } catch (e5) {
        verification = {
            ok: false, clipCount: 0, expectedClips: plan.steps.length,
            durationTicks: 0, expectedDurationTicks: 0,
            issues: [{ index: 0, type: 'unreadable', detail: 'Verification failed: ' + spbMsg(e5) }]
        };
    }
    if (!verification.ok) {
        plan.warnings.push('Post-build verification found ' + verification.issues.length +
            ' problem(s): ' + verification.issues[0].detail);
    }

    // Why the build did not come out clean. The manifest used to record only
    // `verified: false` / `complete: false`, so "why?" was answerable only while
    // the activity log was still on screen — after a panel reload the record
    // said nothing. Kept short and human-readable; the full lists stay in the
    // response.
    var problems = [], pi;
    for (pi = 0; pi < failures.length && problems.length < 20; pi++) {
        problems.push('cut #' + failures[pi].index + ': ' + failures[pi].reason);
    }
    if (!verification.ok && verification.issues) {
        for (pi = 0; pi < verification.issues.length && problems.length < 20; pi++) {
            problems.push(verification.issues[pi].detail);
        }
    }
    if (!verification.ok && !problems.length) {
        problems.push('post-build verification failed without a detail');
    }

    var manifest = {
        schema: 'character-scenepacks/manifest',
        version: 1,
        builtAt: spbIsoNow(),
        character: character,
        sequenceId: String(sequence.sequenceID),
        sourceSequenceId: String(source.sequenceID),
        sourceName: info.name,
        sourceFingerprint: spbSourceFingerprint(source, trackIndex, info),
        optionsKey: spbOptionsKey(opts),
        signature: spbSignatureOf(args.cuts || []),
        cutCount: plan.steps.length,
        requestedCuts: (args.cuts || []).length,
        insertedCount: inserted,
        durationTicks: sequenceEnd,
        verified: verification.ok,
        audioVerified: opts.audioMode === 'linked' && verification.ok,
        complete: verification.ok && failures.length === 0 && inserted === plan.steps.length,
        // Empty on a clean build. Older manifests do not have this key at all.
        problems: problems
    };
    spbWriteManifest(sequence, manifest);

    return {
        character: character,
        sequenceName: obtained.name,
        sequenceId: String(sequence.sequenceID),
        binPath: binInfo.path,
        created: obtained.created,
        reused: !obtained.created,
        backup: obtained.backup,
        settings: obtained.settings,
        placement: opts.placement,
        audioMode: opts.audioMode,
        handleFrames: opts.handles.enabled ? opts.handles.frames : 0,
        requestedCuts: (args.cuts || []).length,
        inserted: inserted,
        skipped: failures.length,
        failures: failures,
        verified: verification.ok,
        verification: verification,
        manifest: manifest,
        warnings: plan.warnings,
        headClamps: plan.headClamps,
        tailClamps: plan.tailClamps,
        sceneClamps: plan.sceneHead + plan.sceneTail,
        unknownTail: plan.unknownTail,
        durationTicks: sequenceEnd
    };
}

/* ---------------------------------------------------------------------------
 * Self-test: prove the host DOM paths on a real install, then clean up
 * ---------------------------------------------------------------------------
 * Creates a throwaway bin + sequence from the first clip of the given (or
 * active) sequence, exercises the calls this panel depends on, deletes both and
 * re-opens the source sequence. Nothing the user owns is modified.
 */
function spbApiSelfTest(args) {
    spbEnsureProject();
    var report = { checks: [], warnings: [], support: {}, passed: 0, failed: 0, allPassed: false, cleaned: false };
    var source = null, info = null, bin = null, sequence = null, refItem = null;
    var trackIndex = Math.max(0, Math.round(spbNum(args.videoTrackIndex)));
    var i;

    function check(name, fn) {
        var row = { name: name, ok: false, detail: '' };
        try {
            var detail = fn();
            row.ok = true;
            if (detail !== undefined && detail !== null) { row.detail = String(detail); }
        } catch (e) {
            row.detail = spbMsg(e);
        }
        report.checks.push(row);
        return row.ok;
    }

    check('project is open', function () {
        return (app.project.name ? String(app.project.name) : 'untitled project');
    });

    if (check('a Main (Cut) sequence is available', function () {
        source = spbResolveSequence(args.sequenceId);
        if (!source) { throw new Error('No sequence: open one in the Timeline or pick one in the panel first.'); }
        info = spbDescribeSequence(source);
        return info.name + ' · ' + info.fps + ' fps · V' + (trackIndex + 1);
    }) && check('that sequence has a clip to test with', function () {
        var track = null;
        try { track = source.videoTracks[trackIndex]; } catch (e) { track = null; }
        if (!track || track.clips.numItems === 0) {
            throw new Error('V' + (trackIndex + 1) + ' is empty; put one clip on it and run the self-test again.');
        }
        refItem = track.clips[0].projectItem;
        if (!refItem) { throw new Error('The first clip has no project item.'); }
        return spbItemName(refItem);
    }) && check('a temporary bin can be created', function () {
        bin = app.project.rootItem.createBin('SPB Self Test ' + new Date().getTime());
        if (!bin) { throw new Error('createBin returned nothing.'); }
        return spbItemName(bin);
    }) && check('a sequence can be created from that clip', function () {
        sequence = app.project.createNewSequenceFromClips('SPB Self Test', [refItem], bin);
        if (!sequence || sequence === 0) { throw new Error('createNewSequenceFromClips returned nothing.'); }
        return sequence.name;
    })) {
        check('the new sequence can be emptied (TrackItem.remove)', function () {
            var cleared = spbClearSequence(sequence);
            report.support.clearSequence = cleared >= 0;
            if (cleared < 0) {
                throw new Error('TrackItem.remove() was refused: "Reuse & rebuild" cannot clear an existing sequence.');
            }
            return cleared + ' clip(s) removed';
        });

        check('Main (Cut) settings can be applied (Sequence.setSettings)', function () {
            try {
                sequence.setSettings(source.getSettings());
                report.support.setSettings = true;
            } catch (e) {
                report.support.setSettings = false;
                throw new Error('setSettings failed: ' + spbMsg(e) + ' (the media-derived settings would be kept)');
            }
            var cmp = spbCompareSettings(source, sequence);
            if (cmp.mismatches.length) { throw new Error(cmp.mismatches.join('; ')); }
            return 'resolution, PAR, fps and audio channels match the Main (Cut)';
        });

        check('a clip range can be inserted on V1 (overwriteClip)', function () {
            var track = null;
            try { track = sequence.videoTracks[0]; } catch (e) { track = null; }
            if (!track) { throw new Error('The test sequence has no video track.'); }
            var before = track.clips ? track.clips.numItems : 0;
            var rec = spbCaptureMarks(refItem);
            try {
                var outTicks = spbTicks(refItem.getOutPoint());
                var wanted = spbFrameTicks(info.fps) * 10;
                refItem.setInPoint(0, 4);
                refItem.setOutPoint(outTicks > 0 ? Math.min(wanted, outTicks) : wanted, 4);
                if (track.overwriteClip(refItem, 0) === false) { throw new Error('overwriteClip returned false.'); }
            } finally {
                spbRestoreMarks(refItem, rec);
            }
            var after = track.clips ? track.clips.numItems : 0;
            if (after !== before + 1) { throw new Error('V1 went from ' + before + ' to ' + after + ' clip(s).'); }
            return 'V1 now holds ' + after + ' clip(s)';
        });

        // The checks above prove the individual calls. This one proves the path
        // they are put together into: two ranges inserted back-to-back with the
        // running cursor the build uses, then read back off the track.
        check('two cuts can be built back-to-back (end-to-end)', function () {
            var track = null;
            try { track = sequence.videoTracks[0]; } catch (e) { track = null; }
            if (!track) { throw new Error('The test sequence has no video track.'); }
            if (spbClearSequence(sequence) < 0) { throw new Error('The test sequence could not be emptied.'); }
            var frame = spbFrameTicks(info.fps);
            var media = spbMediaDuration(refItem, spbItemNodeId(refItem));
            var len = Math.max(frame, Math.round(frame * 10));
            if (media > 0) { len = Math.min(len, Math.floor(media / 2) || frame); }
            var rec = spbCaptureMarks(refItem);
            var cursor = 0, made = 0, k;
            try {
                for (k = 0; k < 2; k++) {
                    refItem.setInPoint(cursor, 4);
                    refItem.setOutPoint(cursor + len, 4);
                    if (track.overwriteClip(refItem, cursor) === false) {
                        throw new Error('insert ' + (k + 1) + ' of 2 was refused.');
                    }
                    cursor += len;
                }
                made = track.clips ? track.clips.numItems : 0;
            } finally {
                spbRestoreMarks(refItem, rec);
            }
            if (made !== 2) {
                throw new Error('V1 holds ' + made + ' clip(s) after two inserts; expected 2.');
            }
            return 'two ' + (len / frame) + '-frame clips sit back-to-back on V1';
        });

        // The `SPB settings` and `SPB markers` records put JSON in one marker
        // comment; their size caps are only sensible if the host really keeps
        // comments that long. This measures it on the throwaway sequence, so a
        // user can report the real limit without risking their own markers.
        check('marker comments keep long text (record size probe)', function () {
            var markers = sequence.markers;
            var sizes = [2000, 8000, 16000];
            var accepted = 0, probe, text, got, i;
            for (i = 0; i < sizes.length; i++) {
                probe = markers.createMarker(0);
                if (!probe) { throw new Error('createMarker returned nothing.'); }
                text = '';
                while (text.length < sizes[i]) { text += 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'; }
                text = text.substring(0, sizes[i]);
                try { probe.comments = text; } catch (e1) { /* reported below */ }
                got = spbMarkerComments(probe);
                spbDeleteMarker(markers, probe);
                if (got.length < sizes[i]) { break; }
                accepted = sizes[i];
            }
            report.markerCommentChars = accepted;
            if (accepted < SPB_SETTINGS_MAX_CHARS) {
                throw new Error('Only ' + accepted + ' characters came back; the ' + SPB_SETTINGS_MAX_CHARS +
                    '-character settings record would be truncated. Reduce SPB_SETTINGS_MAX_CHARS.');
            }
            return 'marker comments kept ' + accepted + ' characters (records need ' + SPB_SETTINGS_MAX_CHARS + ')';
        });

        check('a sequence marker can be created, found and deleted', function () {
            var markers = sequence.markers;
            var marker = markers.createMarker(0);
            if (!marker) { throw new Error('createMarker returned nothing.'); }
            try { marker.name = 'SPB self test'; } catch (e) { /* name is best effort */ }
            var found = spbFindOwnMarker(markers, 0, 10, 'SPB ') !== null;
            var removed = spbDeleteMarker(markers, marker);
            report.support.markerDelete = removed;
            if (!found) { throw new Error('The marker was created but not found by name/position.'); }
            if (!removed) { throw new Error('No marker delete API: stale labels would be renamed instead of removed.'); }
            return 'create, name, find and delete all work';
        });
    }

    check('the self-test cleans up after itself', function () {
        var problems = [];
        // Premiere may have opened the new sequence; close it by re-opening the
        // source, otherwise deleting an active sequence can be refused.
        if (source) {
            try { app.project.openSequence(String(source.sequenceID)); } catch (e0) { /* best effort */ }
        }
        // Documented API: Project.deleteSequence(sequence), then
        // ProjectItem.deleteBin() for the now-empty temporary bin.
        if (sequence) {
            try {
                if (typeof app.project.deleteSequence !== 'function') {
                    throw new Error('no Project.deleteSequence()');
                }
                if (app.project.deleteSequence(sequence) === false) {
                    throw new Error('Premiere refused deleteSequence().');
                }
            } catch (e1) { problems.push('sequence: ' + spbMsg(e1)); }
        }
        if (bin) {
            try {
                if (typeof bin.deleteBin !== 'function') {
                    throw new Error('no ProjectItem.deleteBin()');
                }
                if (bin.deleteBin() === false) {
                    throw new Error('Premiere refused deleteBin().');
                }
            } catch (e2) { problems.push('bin: ' + spbMsg(e2)); }
        }
        if (problems.length) {
            throw new Error(problems.join('; ') + ' — remove "SPB Self Test" from the project by hand if it is still there.');
        }
        if (!sequence && !bin) { return 'nothing was created, so nothing had to be removed'; }
        report.cleaned = true;
        return 'temporary bin and sequence removed';
    });

    if (source) {
        try { app.project.openSequence(String(source.sequenceID)); } catch (e3) { /* cosmetic */ }
    }

    for (i = 0; i < report.checks.length; i++) {
        if (report.checks[i].ok) { report.passed++; } else { report.failed++; }
    }
    report.allPassed = report.failed === 0;
    report.schema = 'character-scenepacks/selftest';
    report.version = 1;
    report.at = spbIsoNow();
    report.app = (typeof app !== 'undefined' && app.version) ? String(app.version) : '';
    report.project = (app.project && app.project.name) ? String(app.project.name) : '';
    report.projectPath = '';
    try { report.projectPath = (app.project && app.project.path) ? String(app.project.path) : ''; } catch (e9) { report.projectPath = ''; }
    // Everything a bug report needs to be reproducible, in one object.
    report.environment = {
        app: report.app,
        project: report.project,
        projectPath: report.projectPath,
        hostscript: SPB_VERSION,
        source: info ? info.name : '',
        fps: info ? info.fps : 0,
        videoTrack: 'V' + (trackIndex + 1)
    };
    if (report.support.clearSequence === false) {
        report.warnings.push('TrackItem.remove() is not available: "Reuse & rebuild" would fall back to a versioned copy.');
    }
    if (report.support.markerDelete === false) {
        report.warnings.push('Marker deletion is not available: Clear would rename markers instead of removing them.');
    }
    return report;
}

/* ---------------------------------------------------------------------------
 * Diagnostics file: a concrete report a bug report can point at
 * -------------------------------------------------------------------------
 * The clipboard copy is easy to lose and impossible to attach. This writes the
 * same text next to the project (falling back to the desktop, then the temp
 * folder) so a report can be attached instead of retyped.
 */
function spbApiWriteDiagnostics(args) {
    var text = String(args && args.text != null ? args.text : '');
    if (!text) { throw new Error('There is no diagnostics text to write.'); }
    var name = String((args && args.fileName) || 'SPB-diagnostics.txt').replace(/[\\\/:*?"<>|]/g, '-');
    if (!/\.txt$/i.test(name)) { name += '.txt'; }

    var projectPath = '';
    try { projectPath = (app.project && app.project.path) ? String(app.project.path) : ''; } catch (e0) { projectPath = ''; }

    var folder = null, where = '';
    if (projectPath) {
        try {
            // app.project.path is the .prproj FILE. new Folder(file) is not a
            // valid folder, so "next to the project" means the file's parent.
            var projectFile = new File(projectPath);
            var parentFolder = projectFile ? projectFile.parent : null;
            if (parentFolder && parentFolder.exists) { folder = parentFolder; }
        } catch (e1) { folder = null; }
        if (folder) { where = 'project'; }
    }
    if (!folder) {
        try { if (Folder.desktop && Folder.desktop.exists) { folder = Folder.desktop; where = 'desktop'; } } catch (e2) { folder = null; }
    }
    if (!folder) {
        try { folder = Folder.temp; where = 'temp'; } catch (e3) { folder = null; }
    }
    if (!folder) {
        throw new Error('No folder is available for the diagnostics file (the project is unsaved and there is no desktop or temp folder). Use the clipboard copy instead.');
    }

    var file = new File(folder.fsName + '/' + name);
    file.encoding = 'UTF-8';
    if (!file.open('w')) {
        throw new Error('Could not write ' + file.fsName + ' \u2014 the folder may be read-only. Use the clipboard copy instead.');
    }
    file.write(text);
    file.close();
    return {
        path: file.fsName,
        folder: folder.fsName,
        where: where,
        bytes: text.length,
        fileName: name
    };
}

/* ---------------------------------------------------------------------------
 * Build journal: enough state to undo the last build in one step
 * -------------------------------------------------------------------------
 * Before a rebuild starts, every sequence it is about to touch is read (every
 * clip on every track: position, media range and source) and stored in an
 * `SPB build` marker on the Main (Cut). Undo then deletes the sequences the
 * build created, or clears and refills the ones it emptied, so a wrong roster
 * costs one click instead of a trip through _Previous builds.
 */
var SPB_BUILD_JOURNAL = 'SPB build';
var SPB_BUILD_JOURNAL_SCHEMA = 'character-scenepacks/build';
var SPB_BUILD_JOURNAL_MAX_CHARS = 14000;
var SPB_BUILD_JOURNAL_MAX_CLIPS = 800;

function spbWriteNamedMarker(sequence, name, text) {
    var markers = null;
    try { markers = sequence.markers; } catch (e) { return false; }
    if (!markers) { return false; }
    var existing = spbFindNamedMarker(sequence, name);
    try {
        if (existing) { existing.comments = text; return true; }
        var marker = markers.createMarker(0);
        if (!marker) { return false; }
        marker.name = name;
        marker.comments = text;
        return true;
    } catch (e2) {
        return false;
    }
}

function spbDeleteNamedMarker(sequence, name) {
    var markers = null, marker;
    try { markers = sequence.markers; } catch (e) { return false; }
    if (!markers) { return false; }
    marker = spbFindNamedMarker(sequence, name);
    // false when there was nothing to delete, so the result answers "did this
    // remove a record?"; callers that only tidy up ignore it.
    if (!marker) { return false; }
    if (!spbDeleteMarker(markers, marker)) { return false; }
    // The host can accept remove()/deleteMarker() without actually removing
    // the marker; answer from a fresh lookup rather than the call's return.
    return !spbFindNamedMarker(sequence, name);
}

function spbReadBuildJournal(sequence) {
    var marker = spbFindNamedMarker(sequence, SPB_BUILD_JOURNAL);
    if (!marker) { return null; }
    var text = spbMarkerComments(marker);
    if (!text) { return null; }
    var parsed = null;
    try { parsed = SPB_JSON.parse(text); } catch (e) { return null; }
    if (!parsed || parsed.schema !== SPB_BUILD_JOURNAL_SCHEMA ||
        String(parsed.sourceSequenceId) !== String(sequence.sequenceID) ||
        Object.prototype.toString.call(parsed.entries) !== '[object Array]') { return null; }
    return parsed;
}

/** Records what the build is about to overwrite, before it starts. */
function spbApiBeginBuild(args) {
    spbEnsureProject();
    var source = spbResolveSequence(args.sourceSequenceId);
    if (!source) {
        throw new Error('The Main (Cut) sequence is no longer available, so this build cannot be made undoable.');
    }
    // Replace, never merge: the old record is removed first, and a failed new
    // write removes it again, so a previous build is never offered as this
    // build's undo. A build that cannot be undone (versioned copies, cap)
    // still replaces the old record, so the button never names an older build.
    var hadJournal = spbFindNamedMarker(source, SPB_BUILD_JOURNAL) !== null;
    var journalCleared = spbDeleteNamedMarker(source, SPB_BUILD_JOURNAL);
    var info = spbDescribeSequence(source);
    var opts = spbNormalizeOptions(args.options);
    var rootLabel = spbSanitizeName(opts.rootBinName) || 'Character Scenepacks';
    var characters = args.characters || [];
    var journal = {
        schema: SPB_BUILD_JOURNAL_SCHEMA,
        version: 2,
        id: spbGuid(),
        at: spbIsoNow(),
        sourceSequenceId: String(source.sequenceID),
        sourceName: info.name,
        rootBinName: rootLabel,
        policy: opts.existingPolicy,
        available: true,
        reason: '',
        entries: []
    };

    if (opts.existingPolicy !== 'reuse') {
        journal.available = false;
        journal.reason = 'Versioned copies leave the previous sequences alone, so there is nothing to undo. ' +
            'Use "Reuse & rebuild" to make the build undoable.';
    }

    var i, character, rootBin, charBin, seqName, seq, count, clips = 0;
    for (i = 0; i < characters.length && journal.available; i++) {
        character = spbSanitizeName(characters[i]) || 'Character';
        seqName = spbFormatName(opts.namePattern, character, info.name, 1);
        rootBin = spbFindBin(app.project.rootItem, rootLabel);
        charBin = rootBin;
        if (rootBin && opts.perCharBin) { charBin = spbFindBin(rootBin, character); }
        seq = charBin ? spbFindChildSequence(charBin, seqName) : null;
        count = seq ? spbCountClips(seq) : 0;
        // Check before recording: the cap exists so the snapshot is never
        // carried past what a marker can hold, so the work stops here.
        if (clips + count > SPB_BUILD_JOURNAL_MAX_CLIPS) {
            journal.available = false;
            journal.reason = 'This build would touch more than ' + SPB_BUILD_JOURNAL_MAX_CLIPS +
                ' clip(s), which is more than a marker can record for one-step undo. ' +
                'Use "Keep a copy of the previous build" for this one.';
            break;
        }
        clips += count;
        journal.entries.push({
            character: character,
            sequenceName: seqName,
            binPath: rootLabel + (opts.perCharBin ? ' / ' + character : ''),
            existed: !!seq,
            clipCount: count,
            targetId: '',
            recoveryId: ''
        });
    }
    if (journal.available && !journal.entries.length) {
        journal.available = false;
        journal.reason = 'No character was part of this build.';
    }

    var payload = SPB_JSON.stringify(journal);
    if (journal.available && payload.length > SPB_BUILD_JOURNAL_MAX_CHARS) {
        journal.entries = [];
        journal.available = false;
        journal.reason = 'The previous content of these sequences is too large to record for one-step undo. ' +
            'Use "Keep a copy of the previous build" for this one.';
        payload = SPB_JSON.stringify(journal);
    }

    var saved = spbSaveBuildJournal(source, journal);
    if (!saved && hadJournal && !journalCleared) {
        // The write failed and the removal before it did not take; try once
        // more rather than leave a stale record that reads as this build's.
        spbDeleteNamedMarker(source, SPB_BUILD_JOURNAL);
    }
    return {
        sequenceId: String(source.sequenceID),
        sequenceName: info.name,
        saved: saved,
        available: journal.available && saved,
        journalId: journal.available && saved ? journal.id : null,
        reason: saved ? journal.reason : 'The undo record could not be stored on the sequence.',
        entries: journal.entries.length,
        clipCount: clips,
        chars: payload.length
    };
}

function spbSaveBuildJournal(source, journal) {
    var text = SPB_JSON.stringify(journal);
    return text.length <= SPB_BUILD_JOURNAL_MAX_CHARS &&
        spbWriteNamedMarker(source, SPB_BUILD_JOURNAL, text) &&
        spbMarkerComments(spbFindNamedMarker(source, SPB_BUILD_JOURNAL)) === text;
}

function spbPendingBuildTarget(source, character, binPath, name, opts, journalId) {
    if (opts.existingPolicy !== 'reuse') { return null; }
    var journal = spbReadBuildJournal(source), i, entry;
    if (!journal || journal.version !== 2 || !journal.available ||
        (journalId !== undefined && journalId !== journal.id)) { return null; }
    for (i = 0; i < journal.entries.length; i++) {
        entry = journal.entries[i];
        if (!entry.targetId && entry.character === character && entry.binPath === binPath &&
            entry.sequenceName === name) {
            return { source: source, journal: journal, entry: entry };
        }
    }
    return null;
}

function spbRecordBuildTarget(undo, target, recovery) {
    undo.entry.targetId = target ? String(target.sequenceID) : '';
    undo.entry.recoveryId = recovery ? String(recovery.sequenceID) : '';
    if (!spbSaveBuildJournal(undo.source, undo.journal)) {
        throw new Error('Premiere could not save the updated build undo record.');
    }
}

function spbApiReadBuildJournal(args) {
    spbEnsureProject();
    var sequence = spbResolveSequence(args.sequenceId);
    if (!sequence) { return { available: false, reason: 'No sequence is selected.', entries: [] }; }
    var journal = spbReadBuildJournal(sequence);
    if (!journal) { return { available: false, reason: 'No build has been recorded on this sequence.', entries: [] }; }
    if (journal.version !== 2) {
        return { available: false, reason: 'This older undo record cannot safely restore clip edits.', entries: [] };
    }
    var rows = [], i, e;
    for (i = 0; i < journal.entries.length; i++) {
        e = journal.entries[i];
        if (!e.targetId) { continue; }
        rows.push({
            character: e.character,
            sequenceName: e.sequenceName,
            existed: !!e.recoveryId,
            clipCount: e.recoveryId ? e.clipCount : 0
        });
    }
    return {
        available: !!journal.available && rows.length > 0,
        reason: journal.reason || (rows.length ? '' : 'No sequence was changed by this build.'),
        at: journal.at || '',
        entries: rows
    };
}

/** Restores only the exact targets recorded as the build touched them. */
function spbApiUndoBuild(args) {
    spbEnsureProject();
    var source = spbResolveSequence(args.sourceSequenceId);
    if (!source) { throw new Error('The Main (Cut) sequence is gone, so its build record cannot be read.'); }
    var journal = spbReadBuildJournal(source);
    if (!journal) { throw new Error('There is no recorded build to undo on this sequence.'); }
    if (journal.version !== 2 || !journal.available) {
        throw new Error(journal.reason || 'This older undo record cannot safely restore clip edits.');
    }

    var results = [], problems = [], warnings = [], i, p, entry, parts, bin, seq, clone, action;
    for (i = journal.entries.length - 1; i >= 0; i--) {
        entry = journal.entries[i];
        if (!entry.targetId) { continue; }
        seq = spbResolveSequence(entry.targetId);
        try {
            if (entry.recoveryId) {
                clone = spbResolveSequence(entry.recoveryId);
                if (!seq || !clone) { throw new Error('The target sequence or its recovery copy is missing.'); }
                parts = String(entry.binPath).split(' / ');
                bin = app.project.rootItem;
                for (p = 0; p < parts.length && bin; p++) { bin = spbFindBin(bin, parts[p]); }
                if (!bin) { throw new Error('The original destination bin is missing.'); }
                spbPromoteRecovery(seq, clone, bin, entry.sequenceName, 'before undo', warnings, journal.rootBinName);
                action = 'restored';
            } else {
                if (seq) { spbDeleteSequenceChecked(seq); }
                action = seq ? 'deleted' : 'missing';
            }
            entry.targetId = '';
            entry.recoveryId = '';
            if (!spbSaveBuildJournal(source, journal)) { throw new Error('Could not update the undo record.'); }
            results.push({ character: entry.character, action: action, ok: true,
                clips: action === 'restored' ? spbCountClips(clone) : 0 });
        } catch (err) {
            problems.push(entry.character + ': ' + spbMsg(err));
            results.push({ character: entry.character, action: 'undo failed', ok: false, clips: 0 });
        }
    }

    // Put the Timeline back on the Main (Cut).
    try { app.project.openSequence(String(source.sequenceID)); } catch (e5) { /* cosmetic */ }

    if (!problems.length) { spbDeleteNamedMarker(source, SPB_BUILD_JOURNAL); }
    return {
        ok: problems.length === 0,
        results: results,
        problems: problems,
        warnings: warnings,
        entries: results.length
    };
}

/* ---------------------------------------------------------------------------
 * Bins: what a batch build can target without leaving the panel
 * ------------------------------------------------------------------------- */
function spbSequencesInBin(bin) {
    var out = [], children = null, i, seq;
    if (!bin) { return out; }
    try { children = bin.children; } catch (e) { return out; }
    if (!children) { return out; }
    for (i = 0; i < children.numItems; i++) {
        if (spbIsBin(children[i])) { continue; }
        seq = spbSequenceForItem(children[i]);
        if (!seq) { continue; }
        out.push({
            name: spbItemName(children[i]),
            sequenceId: String(seq.sequenceID),
            clipCount: spbCountClips(seq)
        });
    }
    return out;
}

var SPB_BIN_DEPTH_LIMIT = 6;

function spbCollectBins(item, prefix, out, depth, stats) {
    var children = null, i, child, name, path, hidden = 0;
    if (!item) { return; }
    if (depth > SPB_BIN_DEPTH_LIMIT) {
        // Report what is hidden instead of quietly listing fewer bins than the
        // project has: a truncated batch picker looks like an empty project.
        try { children = item.children; } catch (e0) { children = null; }
        if (children) {
            for (i = 0; i < children.numItems; i++) { if (spbIsBin(children[i])) { hidden++; } }
        }
        if (hidden && stats) { stats.truncated += hidden; }
        return;
    }
    try { children = item.children; } catch (e) { return; }
    if (!children) { return; }
    for (i = 0; i < children.numItems; i++) {
        child = children[i];
        if (!spbIsBin(child)) { continue; }
        name = spbItemName(child);
        path = prefix ? (prefix + ' / ' + name) : name;
        out.push({ path: path, name: name, sequenceCount: spbSequencesInBin(child).length });
        spbCollectBins(child, path, out, depth + 1, stats);
    }
}

/** Without binPath: the bins and how many sequences each holds directly. */
function spbApiBinSequences(args) {
    spbEnsureProject();
    var path = (args && args.binPath) ? String(args.binPath) : '';
    if (!path) {
        var bins = [], stats = { truncated: 0 };
        spbCollectBins(app.project.rootItem, '', bins, 0, stats);
        return {
            bins: bins, binPath: '', sequences: [],
            depthLimit: SPB_BIN_DEPTH_LIMIT, truncated: stats.truncated
        };
    }
    var parts = path.split(' / '), i, node = app.project.rootItem;
    for (i = 0; i < parts.length && node; i++) { node = spbFindBin(node, parts[i]); }
    if (!node) { throw new Error('The bin "' + path + '" is no longer in the project. Refresh and try again.'); }
    return { bins: [], binPath: path, sequences: spbSequencesInBin(node) };
}

/* ---------------------------------------------------------------------------
 * Character reference bins: rename an existing per-character bin
 * -------------------------------------------------------------------------
 * A character reference (photo + name) is authoritative for the bin name, so a
 * renamed character moves its bin instead of leaving the old one behind and
 * creating a second one at the next build. Lookup only: nothing is created, and
 * a bin whose name is already taken is reported rather than merged.
 */
function spbApiRenameCharacterBin(args) {
    spbEnsureProject();
    var opts = spbNormalizeOptions(args.options);
    var from = spbSanitizeName(args.from);
    var to = spbSanitizeName(args.to);
    var out = {
        renamed: false, verified: false, conflict: false, sequenceRenamed: false,
        from: from, to: to, path: '', sequenceCount: 0, reason: ''
    };

    if (!opts.perCharBin) {
        out.reason = 'Per-character bins are off, so there is no character bin to rename.';
        return out;
    }
    // Reject the RAW name before looking anything up: the build refuses a name
    // Premiere cannot use, and sanitising "A/B" into "A-B" here would rename a
    // bin to something nobody typed. A half-renamed project is worse than a
    // clear error.
    spbRejectBadNames([args.to]);
    if (!from) {
        out.reason = 'There is no previous name; the bin will be named at the next build.';
        return out;
    }
    out.path = opts.rootBinName + ' / ' + to;
    if (from === to) {
        out.reason = 'The bin already carries that name.';
        return out;
    }

    var root = spbFindBin(app.project.rootItem, opts.rootBinName);
    if (!root) {
        out.reason = 'There is no "' + opts.rootBinName + '" bin in this project yet.';
        return out;
    }
    var source = spbFindBin(root, from);
    if (!source) {
        out.reason = 'There is no bin named "' + from + '"; the next build creates one as "' + to + '"';
        return out;
    }
    var taken = spbFindBin(root, to);
    if (taken && taken !== source) {
        out.conflict = true;
        out.reason = 'A bin named "' + to + '" already exists; merge or rename it first.';
        return out;
    }

    try {
        source.name = to;
    } catch (e) {
        throw new Error('Premiere refused to rename the bin "' + from + '": ' + spbMsg(e));
    }
    // Read the name back: a host that ignores the write must be reported, not
    // assumed to have renamed anything.
    var readBack = '';
    try { readBack = spbItemName(source); } catch (e2) { readBack = ''; }
    out.verified = readBack === to;
    out.renamed = out.verified;
    if (!out.renamed) {
        out.reason = 'The bin did not report the new name back ("' + (readBack || 'blank') +
            '"); check it in the project before building.';
        return out;
    }
    // The sequence a build made is named from the same character. Renaming only
    // the bin would leave the old sequence behind and make the next build a
    // second one beside it, so rename the sequence too — but only when it still
    // carries exactly the name the old character produced.
    if (args.sequenceFrom && args.sequenceTo) {
        var seqFrom = spbSanitizeName(args.sequenceFrom);
        var seqTo = spbSanitizeName(args.sequenceTo);
        if (seqFrom && seqTo && seqFrom !== seqTo) {
            var oldSequence = spbFindChildSequence(source, seqFrom);
            var takenSequence = spbFindChildSequence(source, seqTo);
            if (oldSequence && !takenSequence) {
                try {
                    oldSequence.projectItem.name = seqTo;
                    out.sequenceRenamed = spbItemName(oldSequence.projectItem) === seqTo;
                } catch (e3) {
                    out.sequenceRenamed = false;
                }
                if (!out.sequenceRenamed) {
                    out.reason = (out.reason ? out.reason + ' ' : '') +
                        'The bin was renamed but the sequence inside it was not; rename or remove "' +
                        seqFrom + '" before the next build.';
                }
            }
        }
    }
    out.sequenceCount = spbSequencesInBin(source).length;
    return out;
}

/* ---------------------------------------------------------------------------
 * Entry point
 * ------------------------------------------------------------------------- */
function spbInvoke(command, argsJson) {
    var args = {};
    if (argsJson) {
        try {
            args = SPB_JSON.parse(argsJson);
        } catch (e) {
            return SPB_JSON.stringify({ ok: false, error: 'Could not read the arguments: ' + spbMsg(e) });
        }
    }
    try {
        var data;
        if (command === 'ping') { data = spbApiPing(); }
        else if (command === 'getSequences') { data = spbApiGetSequences(); }
        else if (command === 'scanSequence') { data = spbApiScanSequence(args); }
        else if (command === 'validateJob') { data = spbApiValidateJob(args); }
        else if (command === 'buildCharacter') { data = spbApiBuildCharacter(args); }
        else if (command === 'seekSequence') { data = spbApiSeekSequence(args); }
        else if (command === 'getSelection') { data = spbApiGetSelection(args); }
        else if (command === 'auditSource') { data = spbApiAuditSource(args); }
        else if (command === 'readManifest') { data = spbApiReadManifest(args); }
        else if (command === 'readMarkerMemory') { data = spbApiReadMarkerMemory(args); }
        else if (command === 'clearMarkerMemory') { data = spbApiClearMarkerMemory(args); }
        else if (command === 'readSettings') { data = spbApiReadSettings(args); }
        else if (command === 'writeSettings') { data = spbApiWriteSettings(args); }
        else if (command === 'previewPlan') { data = spbApiPreviewPlan(args); }
        else if (command === 'projectRecords') { data = spbApiProjectRecords(args); }
        else if (command === 'clearRecords') { data = spbApiClearRecords(args); }
        else if (command === 'exportXml') { data = spbApiExportXml(args); }
        else if (command === 'writeMarkers') { data = spbApiWriteMarkers(args); }
        else if (command === 'clearMarkers') { data = spbApiClearMarkers(args); }
        else if (command === 'restoreMarkers') { data = spbApiRestoreMarkers(args); }
        else if (command === 'selfTest') { data = spbApiSelfTest(args); }
        else if (command === 'writeDiagnostics') { data = spbApiWriteDiagnostics(args); }
        else if (command === 'beginBuild') { data = spbApiBeginBuild(args); }
        else if (command === 'readBuildJournal') { data = spbApiReadBuildJournal(args); }
        else if (command === 'undoBuild') { data = spbApiUndoBuild(args); }
        else if (command === 'binSequences') { data = spbApiBinSequences(args); }
        else if (command === 'renameCharacterBin') { data = spbApiRenameCharacterBin(args); }
        else { throw new Error('Unknown command "' + command + '".'); }
        return SPB_JSON.stringify({ ok: true, data: data });
    } catch (err) {
        return SPB_JSON.stringify({ ok: false, error: spbMsg(err) });
    }
}

$._scenepack = {
    version: SPB_VERSION,
    invoke: spbInvoke,
    // Handy from the ExtendScript Toolkit console while developing:
    scan: function (sequenceId, mode) {
        return spbApiScanSequence({ sequenceId: sequenceId, mode: mode || 'auto', videoTrackIndex: 0 });
    }
};

// CEP's ScriptPath loader prints the last expression; keep it quiet.
void 0;

/*
 * state.js — persisted settings + pure helpers shared by the controllers.
 * No DOM access here so the module stays testable in a plain browser.
 */
(function (global) {
  'use strict';

  var VERSION = '2.0.0';
  var STORAGE_KEY = 'scenepack.builder.settings.v1';
  var SESSION_KEY = 'scenepack.builder.session.v1';
  var ILLEGAL_NAME_CHARS = /[\\/:*?"<>|\u0000-\u001f]/g;
  // Same characters, without the /g flag: a global regex is stateful in test().
  var ILLEGAL_TEST = /[\\/:*?"<>|\u0000-\u001f]/;
  var NAME_MAX = 64;
  var RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

  function defaults() {
    return {
      // Character bin / sequence naming
      rootBinName: 'Character Scenepacks',
      perCharBin: true,
      namePattern: '{character}',
      existingPolicy: 'reuse',
      keepPreviousBuild: false,
      incrementalRebuild: false,
      // Assembly
      placement: 'contiguous',
      audioMode: 'none',
      handlesEnabled: false,
      handleFrames: 6,
      handlesSceneSafe: true,
      // Scanning
      detectMode: 'auto',
      videoTrackIndex: 0,
      // Marker write-back
      markerPrefix: 'Char: ',
      // Roster (characters with no assigned cuts yet)
      characters: []
    };
  }

  function load() {
    var out = defaults();
    try {
      var raw = global.localStorage && global.localStorage.getItem(STORAGE_KEY);
      if (!raw) return out;
      var saved = JSON.parse(raw);
      Object.keys(out).forEach(function (k) {
        if (saved[k] !== undefined && saved[k] !== null) out[k] = saved[k];
      });
      if (!Array.isArray(out.characters)) {
        out.characters = [];
      } else {
        out.characters = out.characters.filter(function (name) {
          return typeof name === 'string' && name !== '';
        });
      }
    } catch (e) { /* corrupt storage — fall back to defaults */ }
    return out;
  }

  function save(settings) {
    try {
      if (global.localStorage) global.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch (e) { /* quota / disabled storage: settings are simply not persisted */ }
  }

  /** Small 32-bit string hash, used to recognise the same edit after a reload. */
  function hashString(text) {
    var s = String(text || ''), h = 5381, i;
    for (i = 0; i < s.length; i++) { h = ((h * 33) ^ s.charCodeAt(i)) >>> 0; }
    return h.toString(36);
  }

  /**
   * Identifies the cut list a labelling belongs to: frame rate, cut count and
   * every cut start. A re-cut sequence produces a different fingerprint, so a
   * stale session is never applied to the wrong edit.
   */
  function fingerprintCuts(cuts, fps) {
    var starts = (cuts || []).map(function (cut) { return Math.round(Number(cut.start) || 0); });
    return String(Math.round((Number(fps) || 0) * 1000)) + '|' + starts.length + '|' + hashString(starts.join(','));
  }

  var SESSION_LIMIT = 6;

  /** All saved sessions, keyed by sequence id (never throws). */
  function readSessions() {
    try {
      var raw = global.localStorage && global.localStorage.getItem(SESSION_KEY);
      if (!raw) return {};
      var parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return {};
      if (!parsed.sessions || typeof parsed.sessions !== 'object') return {};
      return parsed.sessions;
    } catch (e) { return {}; }
  }

  /** Keeps the newest SESSION_LIMIT sequences; ISO timestamps sort as text. */
  function pruneSessions(sessions) {
    var ids = Object.keys(sessions);
    if (ids.length <= SESSION_LIMIT) return sessions;
    ids.sort(function (a, b) {
      var sa = (sessions[a] && sessions[a].savedAt) ? sessions[a].savedAt : '';
      var sb = (sessions[b] && sessions[b].savedAt) ? sessions[b].savedAt : '';
      return sa < sb ? -1 : (sa > sb ? 1 : 0);
    });
    while (ids.length > SESSION_LIMIT) { delete sessions[ids.shift()]; }
    return sessions;
  }

  /** Assignments survive closing the panel, per sequence + cut fingerprint. */
  function saveSession(sequenceId, fingerprint, assignments) {
    try {
      if (!global.localStorage) return false;
      var id = String(sequenceId || '');
      if (!id) return false;
      var sessions = readSessions();
      sessions[id] = {
        fingerprint: String(fingerprint || ''),
        savedAt: new Date().toISOString(),
        assignments: assignments || {}
      };
      pruneSessions(sessions);
      global.localStorage.setItem(SESSION_KEY, JSON.stringify({ version: 1, sessions: sessions }));
      return true;
    } catch (e) { return false; }
  }

  function loadSession(sequenceId, fingerprint) {
    try {
      var saved = readSessions()[String(sequenceId || '')];
      if (!saved || !saved.assignments) return null;
      if (String(saved.fingerprint) !== String(fingerprint)) return null;
      var out = {};
      Object.keys(saved.assignments).forEach(function (key) {
        var list = saved.assignments[key];
        if (!Array.isArray(list)) return;
        var clean = list.filter(function (n) { return typeof n === 'string' && n !== ''; });
        if (clean.length) out[key] = clean;
      });
      return { assignments: out, savedAt: saved.savedAt || '' };
    } catch (e) { return null; }
  }

  function clearSession(sequenceId) {
    try {
      if (!global.localStorage) return;
      if (sequenceId === undefined) {
        global.localStorage.removeItem(SESSION_KEY);
        return;
      }
      var sessions = readSessions();
      delete sessions[String(sequenceId)];
      global.localStorage.setItem(SESSION_KEY, JSON.stringify({ version: 1, sessions: sessions }));
    } catch (e) { /* storage disabled */ }
  }

  function sanitizeName(name) {
    return String(name == null ? '' : name).replace(ILLEGAL_NAME_CHARS, '-').replace(/\s+/g, ' ').trim();
  }

  /**
   * Checks a character name BEFORE it is sanitised: silently turning "A/B"
   * into "A-B" is how a bin ends up with a name nobody typed. Returns
   * {ok, name, issue}; `name` is the sanitised form to use when ok.
   */
  function validateCharacterName(raw) {
    var text = String(raw == null ? '' : raw);
    var trimmed = text.replace(/^\s+|\s+$/g, '');
    var name = sanitizeName(text);
    if (!trimmed) { return { ok: false, name: '', issue: 'is empty' }; }
    var bad = ILLEGAL_TEST.exec(trimmed);
    if (bad) {
      return { ok: false, name: name, issue: 'contains "' + bad[0] + '", which Premiere cannot use in a bin or sequence name' };
    }
    if (/^\.+$/.test(trimmed)) { return { ok: false, name: name, issue: 'is only dots' }; }
    if (/[. ]$/.test(trimmed)) { return { ok: false, name: name, issue: 'ends with a dot or a space' }; }
    if (RESERVED_NAMES.test(trimmed)) { return { ok: false, name: name, issue: 'is a device name Windows reserves (CON, NUL, COM1 …)' }; }
    if (name.length > NAME_MAX) {
      return { ok: false, name: name, issue: 'is longer than ' + NAME_MAX + ' characters' };
    }
    return { ok: true, name: name, issue: '' };
  }

  /** Every unusable name in a list, as {name, issue}. */
  function characterNameIssues(names) {
    var out = [];
    (names || []).forEach(function (raw) {
      var res = validateCharacterName(raw);
      if (!res.ok) { out.push({ name: String(raw == null ? '' : raw), issue: res.issue }); }
    });
    return out;
  }

  /**
   * Applies settings stored on the sequence over the current ones. Only known
   * keys are taken, and only when their type matches, so a corrupt record can
   * never turn a checkbox into a string or invent a setting.
   */
  function mergeSettings(base, saved) {
    var out = {};
    var src = base || defaults();
    Object.keys(src).forEach(function (k) { out[k] = src[k]; });
    if (!saved || typeof saved !== 'object') { return out; }
    Object.keys(out).forEach(function (k) {
      var value = saved[k];
      if (value === undefined || value === null) { return; }
      var want = typeof out[k];
      if (want !== 'undefined' && typeof value !== want && !(want === 'object' && typeof value === 'object')) { return; }
      out[k] = value;
    });
    if (!Array.isArray(out.characters)) { out.characters = []; }
    out.characters = out.characters.filter(function (name) { return typeof name === 'string' && name !== ''; });
    return out;
  }

  /**
   * Compares two dotted versions ("1.10.0" > "1.9.9"). Returns -1, 0 or 1.
   * A prerelease suffix sorts before the release it belongs to, and anything
   * unparseable compares equal so a bad tag can never offer a fake update.
   *
   * Prerelease identifiers are compared the way semver defines it: numeric
   * identifiers compare as numbers, so `rc.10` is newer than `rc.9`. A plain
   * string comparison would order "rc.10" before "rc.9" and stop offering the
   * tenth release candidate to anyone on the ninth.
   */
  function comparePre(left, right) {
    if (left === right) { return 0; }
    // A version with no prerelease is newer than any prerelease of the same core.
    if (!left) { return 1; }
    if (!right) { return -1; }
    var a = left.split('.'), b = right.split('.');
    var len = Math.max(a.length, b.length);
    for (var i = 0; i < len; i++) {
      var x = a[i], y = b[i];
      // A shorter identifier list is lower: 1.0.0-rc < 1.0.0-rc.1
      if (x === undefined) { return -1; }
      if (y === undefined) { return 1; }
      var nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
      if (nx && ny) {
        var dx = Number(x), dy = Number(y);
        if (dx !== dy) { return dx < dy ? -1 : 1; }
      } else if (nx !== ny) {
        // Numeric identifiers always have lower precedence than alphanumeric.
        return nx ? -1 : 1;
      } else if (x !== y) {
        return x < y ? -1 : 1;
      }
    }
    return 0;
  }

  function compareVersions(a, b) {
    function parse(value) {
      var match = String(value == null ? '' : value).replace(/^v/i, '')
        .match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.\-]+))?(?:\+[0-9A-Za-z.\-]+)?$/);
      if (!match) { return null; }
      return { parts: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] || '' };
    }
    var left = parse(a), right = parse(b);
    if (!left || !right) { return 0; }
    for (var i = 0; i < 3; i++) {
      if (left.parts[i] !== right.parts[i]) { return left.parts[i] < right.parts[i] ? -1 : 1; }
    }
    return comparePre(left.pre, right.pre);
  }

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  /**
   * Expand a sequence-name pattern.
   * Tokens: {character} {source} {date} {time} {index}
   */
  function formatSequenceName(pattern, tokens) {
    var t = tokens || {};
    var date = t.date || new Date();
    var out = String(pattern || '{character}');
    out = out.replace(/\{character\}/g, t.character || 'Character');
    out = out.replace(/\{source\}/g, t.source || 'MainCut');
    out = out.replace(/\{date\}/g, date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate()));
    out = out.replace(/\{time\}/g, pad2(date.getHours()) + pad2(date.getMinutes()));
    out = out.replace(/\{index\}/g, t.index == null ? '' : String(t.index));
    out = sanitizeName(out);
    return out || sanitizeName(t.character) || 'Character';
  }

  /** Sorted, de-duplicated union of roster + every assigned character. */
  function effectiveCharacters(roster, assignments) {
    var seen = {};
    var out = [];
    (roster || []).forEach(function (name) {
      var clean = sanitizeName(name);
      if (!clean || seen[clean.toLowerCase()]) return;
      seen[clean.toLowerCase()] = true;
      out.push(clean);
    });
    Object.keys(assignments || {}).forEach(function (idx) {
      (assignments[idx] || []).forEach(function (name) {
        var clean = sanitizeName(name);
        if (!clean || seen[clean.toLowerCase()]) return;
        seen[clean.toLowerCase()] = true;
        out.push(clean);
      });
    });
    return out.sort(function (a, b) { return a.localeCompare(b); });
  }

  function makeAssignments(cuts, legacy) {
    var out = {};
    (cuts || []).forEach(function (cut) {
      var list = legacy && legacy[cut.index];
      if (list && list.length) out[cut.index] = list.slice();
    });
    return out;
  }

  function assignedCount(assignments) {
    var n = 0;
    Object.keys(assignments || {}).forEach(function (k) { if (assignments[k] && assignments[k].length) n++; });
    return n;
  }

  /**
   * Fills assignments from the characters the host read off the Main (Cut)
   * markers. A cut that already has characters keeps them: local edits win, so
   * a re-scan never undoes work done in the panel.
   */
  function restoreFromMarkers(assignments, cuts) {
    var out = {};
    Object.keys(assignments || {}).forEach(function (k) { out[k] = assignments[k]; });
    var restored = 0;
    (cuts || []).forEach(function (cut) {
      var fromMarkers = cut.markerCharacters || [];
      if (!fromMarkers.length) return;
      if ((out[cut.index] || []).length) return;
      out[cut.index] = fromMarkers.slice();
      restored++;
    });
    return { assignments: out, restored: restored };
  }

  /** Character -> ordered cut list (chronological by start). */
  function buildPlan(cuts, assignments) {
    var byChar = {};
    (cuts || []).forEach(function (cut) {
      var names = assignments[cut.index] || [];
      names.forEach(function (name) {
        if (!byChar[name]) byChar[name] = [];
        byChar[name].push(cut);
      });
    });
    return Object.keys(byChar).sort(function (a, b) { return a.localeCompare(b); }).map(function (name) {
      return { character: name, cuts: byChar[name] };
    });
  }

  global.SPBState = {
    VERSION: VERSION,
    NAME_MAX: NAME_MAX,
    STORAGE_KEY: STORAGE_KEY,
    SESSION_KEY: SESSION_KEY,
    compareVersions: compareVersions,
    fingerprintCuts: fingerprintCuts,
    saveSession: saveSession,
    loadSession: loadSession,
    clearSession: clearSession,
    defaults: defaults,
    load: load,
    save: save,
    sanitizeName: sanitizeName,
    validateCharacterName: validateCharacterName,
    characterNameIssues: characterNameIssues,
    mergeSettings: mergeSettings,
    formatSequenceName: formatSequenceName,
    effectiveCharacters: effectiveCharacters,
    makeAssignments: makeAssignments,
    restoreFromMarkers: restoreFromMarkers,
    assignedCount: assignedCount,
    buildPlan: buildPlan
  };
})(window);

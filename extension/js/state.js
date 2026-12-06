/*
 * state.js — persisted settings + pure helpers shared by the controllers.
 * No DOM access here so the module stays testable in a plain browser.
 */
(function (global) {
  'use strict';

  var VERSION = '3.6.0';
  var STORAGE_KEY = 'scenepack.builder.settings.v1';
  var SESSION_KEY = 'scenepack.builder.session.v1';
  // Character references (photo + name) live in their own key: the settings
  // record on the sequence is capped at 16,000 characters, and re-serialising
  // photos on every settings save would be wasted work.
  var REFS_KEY = 'scenepack.builder.references.v1';
  var REF_MAX = 60;
  var REF_PHOTO_MAX = 400 * 1024;
  var REF_TOTAL_MAX = 2 * 1024 * 1024;
  // Only our own data URLs are ever stored or rendered: a path, an http(s) URL
  // or a javascript: URL from a corrupt record is dropped on load.
  var DATA_IMAGE = /^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+$/;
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
        if (clean.length || !list.length) { out[key] = clean; }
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

  /* ── character references (photo + name) ─────────────────────────────── */
  /*
   * A reference is the character's photo plus the name its bin should carry.
   * The name is the roster entry (so it travels with the project in the
   * `SPB settings` marker); the photo is machine-local and never leaves this
   * key. Every entry is validated on load, so a hand-edited or corrupt record
   * cannot inject markup or a URL into an <img src>.
   */

  function referenceKey(name) { return sanitizeName(name).toLowerCase(); }

  function normalizeReference(entry) {
    if (!entry || typeof entry !== 'object') { return null; }
    var name = sanitizeName(entry.name);
    if (!name) { return null; }
    var photo = typeof entry.photo === 'string' ? entry.photo : '';
    if (photo && (!DATA_IMAGE.test(photo) || photo.length > REF_PHOTO_MAX)) { photo = ''; }
    return { name: name, photo: photo, addedAt: String(entry.addedAt || '') };
  }

  /** Every stored reference, keyed by lower-cased name (never throws). */
  function loadReferences() {
    var out = Object.create(null);
    try {
      var raw = global.localStorage && global.localStorage.getItem(REFS_KEY);
      if (!raw) { return out; }
      var saved = JSON.parse(raw);
      Object.keys(saved || {}).forEach(function (key) {
        var entry = normalizeReference(saved[key]);
        if (entry) { out[referenceKey(entry.name)] = entry; }
      });
    } catch (e) { /* corrupt or disabled storage: start with no references */ }
    return out;
  }

  /** {ok, bytes}; a refused write (quota, storage disabled) is reported. */
  function saveReferences(map) {
    try {
      if (!global.localStorage) { return { ok: false, bytes: 0 }; }
      var text = JSON.stringify(map || {});
      global.localStorage.setItem(REFS_KEY, text);
      return { ok: true, bytes: text.length };
    } catch (e) {
      return { ok: false, bytes: 0 };
    }
  }

  function referencesBytes(map) {
    var total = 0;
    Object.keys(map || {}).forEach(function (k) {
      if (map[k] && map[k].photo) { total += map[k].photo.length; }
    });
    return total;
  }

  function referenceCount(map) { return Object.keys(map || {}).length; }

  /** The stored reference for a character, or null. */
  function referenceFor(map, name) {
    var key = referenceKey(name);
    return map && Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null;
  }

  /**
   * {ok, reason}: checked BEFORE anything is stored, because localStorage
   * refuses the whole key rather than one oversized value.
   */
  function checkReferenceRoom(map, name, photo) {
    if (!referenceKey(name)) { return { ok: false, reason: 'has no usable name' }; }
    if (photo && (!DATA_IMAGE.test(photo) || photo.length > REF_PHOTO_MAX)) {
      return {
        ok: false,
        reason: 'the photo is not a small PNG/JPEG/WebP/GIF image (limit ' +
          Math.round(REF_PHOTO_MAX / 1024) + ' KB)'
      };
    }
    var existing = referenceFor(map, name);
    if (!existing && referenceCount(map) >= REF_MAX) {
      return { ok: false, reason: 'there are already ' + REF_MAX + ' character references; remove one first' };
    }
    var keep = existing && existing.photo ? existing.photo.length : 0;
    var bytes = referencesBytes(map) - keep + (photo ? photo.length : 0);
    if (bytes > REF_TOTAL_MAX) {
      return {
        ok: false,
        reason: 'the reference photos already use ' + Math.round(referencesBytes(map) / 1024) +
          ' KB of the ' + Math.round(REF_TOTAL_MAX / 1024) + ' KB budget'
      };
    }
    return { ok: true, reason: '' };
  }

  /** A shallow copy: entries are replaced, never mutated, so a caller can roll
   *  back by keeping the map it passed in (a failed localStorage write, say). */
  function cloneReferences(map) {
    var out = Object.create(null);
    Object.keys(map || {}).forEach(function (k) { out[k] = map[k]; });
    return out;
  }

  function setReference(map, name, photo, addedAt) {
    var out = cloneReferences(map);
    var clean = sanitizeName(name);
    if (!clean) { return out; }
    var key = referenceKey(clean);
    var previous = out[key];
    out[key] = {
      name: clean,
      photo: typeof photo === 'string' ? photo : '',
      addedAt: String(addedAt || (previous && previous.addedAt) || '')
    };
    return out;
  }

  function removeReference(map, name) {
    var out = cloneReferences(map);
    delete out[referenceKey(name)];
    return out;
  }

  /** Moves a reference to a new name (a rename never loses the photo). */
  function renameReference(map, from, to) {
    var out = cloneReferences(map);
    var key = referenceKey(from);
    var clean = sanitizeName(to);
    var entry = out[key];
    if (!entry || !clean || referenceKey(clean) === key) { return out; }
    delete out[key];
    out[referenceKey(clean)] = { name: clean, photo: entry.photo || '', addedAt: entry.addedAt || '' };
    return out;
  }

  /**
   * "C:\\refs\\Lilith_ref.png" -> "Lilith": the file name is the fastest way to
   * name a reference without typing it. Anything odd is left to the validator.
   */
  function nameFromPhotoPath(filePath) {
    var text = String(filePath == null ? '' : filePath).replace(/\\/g, '/');
    var file = text.slice(text.lastIndexOf('/') + 1);
    file = file.replace(/\.[A-Za-z0-9]{1,5}$/, '');
    file = file.replace(/_+/g, ' ').replace(/\s+/g, ' ').trim();
    // Strip a trailing "ref"/"reference"/"photo"/…, but never the whole name:
    // a character actually called "Photo" keeps its name.
    var stripped = file.replace(/[\s.\-]+(ref|reference|photo|headshot|copy)$/i, '').trim();
    if (stripped) { file = stripped; }
    return sanitizeName(file);
  }

  /**
   * Renames a character in the roster and in every cut's assignment. Matching
   * is case-insensitive, like the panel's sameName(), and the result is
   * de-duplicated so a rename can never create two chips that differ in case.
   */
  function renameCharacterNames(roster, assignments, from, to) {
    var clean = sanitizeName(to);
    var oldKey = sanitizeName(from).toLowerCase();
    var characters = [];
    function mapName(value) {
      var text = String(value == null ? '' : value);
      return text.toLowerCase() === oldKey ? clean : sanitizeName(text);
    }
    function addUnique(list, value) {
      if (!value) { return; }
      var key = value.toLowerCase();
      for (var i = 0; i < list.length; i++) {
        if (list[i].toLowerCase() === key) { return; }
      }
      list.push(value);
    }
    (roster || []).forEach(function (name) { addUnique(characters, mapName(name)); });
    var out = {};
    Object.keys(assignments || {}).forEach(function (index) {
      var next = [];
      (assignments[index] || []).forEach(function (name) { addUnique(next, mapName(name)); });
      out[index] = next;
    });
    return { characters: characters, assignments: out };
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
   */
  /**
   * Prerelease comparison, segment by segment. `rc.10` is newer than `rc.9`:
   * a plain string compare says the opposite because "1" < "9". Numeric
   * segments compare as numbers, a numeric segment sorts before a word (the
   * semver rule), and a shorter suffix sorts first (`rc` < `rc.1`).
   */
  function comparePrerelease(left, right) {
    var a = String(left).split('.'), b = String(right).split('.');
    var n = Math.max(a.length, b.length);
    for (var i = 0; i < n; i++) {
      var x = a[i], y = b[i];
      if (x === undefined) { return -1; }
      if (y === undefined) { return 1; }
      var xNum = /^\d+$/.test(x), yNum = /^\d+$/.test(y);
      if (xNum && yNum) {
        var dx = Number(x), dy = Number(y);
        if (dx !== dy) { return dx < dy ? -1 : 1; }
      } else if (xNum !== yNum) {
        return xNum ? -1 : 1;
      } else if (x !== y) {
        return x < y ? -1 : 1;
      }
    }
    return 0;
  }

  function compareVersions(a, b) {
    function parse(value) {
      var match = String(value == null ? '' : value).replace(/^v/i, '')
        .match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.\-]+))?/);
      if (!match) { return null; }
      return { parts: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] || '' };
    }
    var left = parse(a), right = parse(b);
    if (!left || !right) { return 0; }
    for (var i = 0; i < 3; i++) {
      if (left.parts[i] !== right.parts[i]) { return left.parts[i] < right.parts[i] ? -1 : 1; }
    }
    if (left.pre === right.pre) { return 0; }
    if (!left.pre) { return 1; }
    if (!right.pre) { return -1; }
    return comparePrerelease(left.pre, right.pre);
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
    var seen = Object.create(null);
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
      if (Object.prototype.hasOwnProperty.call(out, cut.index)) return;
      out[cut.index] = fromMarkers.slice();
      restored++;
    });
    return { assignments: out, restored: restored };
  }

  /** Character -> ordered cut list (chronological by start). */
  function buildPlan(cuts, assignments) {
    var byChar = Object.create(null);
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
    REFS_KEY: REFS_KEY,
    REF_MAX: REF_MAX,
    REF_PHOTO_MAX: REF_PHOTO_MAX,
    REF_TOTAL_MAX: REF_TOTAL_MAX,
    compareVersions: compareVersions,
    referenceKey: referenceKey,
    loadReferences: loadReferences,
    saveReferences: saveReferences,
    referencesBytes: referencesBytes,
    referenceCount: referenceCount,
    referenceFor: referenceFor,
    checkReferenceRoom: checkReferenceRoom,
    cloneReferences: cloneReferences,
    setReference: setReference,
    removeReference: removeReference,
    renameReference: renameReference,
    nameFromPhotoPath: nameFromPhotoPath,
    renameCharacterNames: renameCharacterNames,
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

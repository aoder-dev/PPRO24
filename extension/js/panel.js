/*
 * panel.js — panel controller.
 *
 * Responsibilities
 *   · read sequences / scan cuts through the bridge
 *   · keep cut <-> character assignments (chips, bulk, filters, JSON/CSV import-export)
 *   · drive the build one character per host call so the progress bar can move
 *
 * Long host calls block the ExtendScript engine, so the UI is only repainted
 * between characters — that is why the build loop yields with nextFrame().
 */
(function () {
  'use strict';

  var S = window.SPBState;
  var TC = window.TC;
  var host = window.SPBHost;

  var settings = S.load();
  // Machine-local reference photos, keyed by character name. Names travel with
  // the project (they are the roster); photos stay in this panel's storage.
  var references = S.loadReferences();
  var PANEL_VERSION = S.VERSION;
  var ROW_PAGE = 250;
  // Above this many visible cuts the table switches from paging to windowing:
  // only the rows around the scroll position exist in the DOM. CEP 11 ships an
  // old Chromium, and 2,500 rows of four nodes each is where it starts to stall.
  var WINDOW_MAX = 300;
  // Cuts per writeMarkers host call. Each call blocks the panel, so a long
  // timeline is written in slices with a repaint between them.
  var MARKER_CHUNK = 200;
  var UPDATE_URL = 'https://api.github.com/repos/aoder-dev/PPRO24/releases/latest';
  var UPDATE_CACHE_KEY = 'scenepack.builder.update.v1';
  var UPDATE_TTL_MS = 6 * 60 * 60 * 1000;

  var state = {
    sequences: [],
    activeSequenceId: '',
    source: null,          // scan summary for the current Main (Cut) sequence
    cuts: [],
    scanMode: '',
    fingerprint: '',       // identifies the scanned cut list for session restore
    cancelRequested: false,
    assignments: {},       // cutIndex -> [character, ...]
    selected: {},          // cutIndex -> true
    focused: null,         // cutIndex of the keyboard cursor
    reviewCharacter: '',   // '' = every cut, otherwise one character's queue
    rowLimit: ROW_PAGE,
    windowStart: 0,        // first rendered row when the table is windowed
    windowEnd: 0,
    visibleRows: 0,
    rowHeight: 0,          // measured from the first rendered row
    scrollPending: false,
    hostVersion: '',
    projectName: '',
    refCharacter: '',      // character loaded into the reference editor
    busy: false
  };

  /* ── tiny helpers ────────────────────────────────────────────────────── */
  function $(id) { return document.getElementById(id); }

  function mk(tag, className, text) {
    var node = document.createElement(tag);
    if (className) { node.className = className; }
    if (text !== undefined && text !== null) { node.textContent = String(text); }
    return node;
  }

  function on(el, type, handler) { if (el) { el.addEventListener(type, handler); } }

  function fps() { return (state.source && state.source.fps) ? state.source.fps : 25; }

  function nextFrame() { return new Promise(function (resolve) { setTimeout(resolve, 20); }); }

  /**
   * A log line. Pass a cut index to attach a "Show" button that reveals that
   * cut in the table, so an audit or a failed insert is one click from the fix
   * instead of a number to hunt down.
   */
  function log(message, level, cutIndex) {
    var body = $('logBody');
    if (!body) { return; }
    var line = mk('div', level ? 'l-' + level : '', '[' + new Date().toLocaleTimeString() + '] ' + message);
    if (cutIndex !== undefined && cutIndex !== null) {
      var jump = mk('button', 'log-jump', 'Show');
      jump.type = 'button';
      jump.setAttribute('data-cut', String(cutIndex));
      jump.title = 'Reveal cut #' + cutIndex + ' in the cut table';
      line.appendChild(jump);
    }
    body.appendChild(line);
    while (body.childNodes.length > 300) { body.removeChild(body.firstChild); }
    body.scrollTop = body.scrollHeight;
  }

  function setStatus(text, level) {
    var el = $('status');
    el.textContent = text;
    el.className = 'status' + (level ? ' ' + level : '');
  }

  function setProgress(ratio, label) {
    $('progressBar').style.width = (Math.max(0, Math.min(1, ratio)) * 100) + '%';
    $('progressText').textContent = label || '';
  }

  var BUSY_IDS = ['btnScan', 'btnBuild', 'btnValidate', 'btnRefreshSeqs', 'btnUseActive',
    'btnImport', 'btnExportJson', 'btnExportCsv', 'btnSelectAll', 'btnSelectNone', 'btnInvert',
    'btnWriteMarkers', 'btnClearMarkers', 'btnSelfTest', 'btnUndo', 'btnRedo',
    'btnAssignSelection', 'btnReviewPrev', 'btnReviewNext', 'btnUndoMarkers', 'btnExportXml',
    'btnPlanCsv', 'btnDiagnostics', 'btnForgetMarkers', 'btnRecords', 'btnResetSettings',
    'btnKeepProjectSettings', 'btnUseMySettings', 'btnRefPhoto', 'btnRefSave',
    'btnRefRename', 'btnRefClear'];

  function setBusy(busy) {
    state.busy = busy;
    BUSY_IDS.forEach(function (id) {
      var el = $(id);
      if (el) { el.disabled = busy; }
    });
    updateHistoryButtons();
    updateMarkerUndoButton();
    renderReferenceEditor();
    // Every host operation clears busy, so this is the one place that keeps the
    // "Undo last build" availability in step with what is on the sequence.
    if (!busy) { refreshBuildJournal(); }
  }

  /* ── theme ───────────────────────────────────────────────────────────── */
  function luminance(hex) {
    var h = String(hex).replace('#', '');
    if (h.length === 3) { h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2]; }
    var r = parseInt(h.substring(0, 2), 16) || 0;
    var g = parseInt(h.substring(2, 4), 16) || 0;
    var b = parseInt(h.substring(4, 6), 16) || 0;
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  }

  function luminanceRgb(color) {
    var r = color.red || 0, g = color.green || 0, b = color.blue || 0;
    // Adobe's CEP contract is 0-255 integers; a normalized 0-1 shape shows up
    // as floats in some hosts. Scale only the float shape: scaling every
    // max<=1 colour would turn a near-black {1,0,0} into saturated red.
    if (!Number.isInteger(r) || !Number.isInteger(g) || !Number.isInteger(b)) {
      r *= 255; g *= 255; b *= 255;
    }
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  }

  function applyTheme() {
    var theme = 'dark';
    try {
      var env = host.cs.getHostEnvironment() || {};
      var skin = env.appSkinColorValues || {};
      var keys = ['--panel-bg', '--uxp-host-background-color', '--background-color'];
      var found = false;
      for (var i = 0; i < keys.length; i++) {
        if (skin[keys[i]]) {
          theme = luminance(skin[keys[i]]) < 0.5 ? 'dark' : 'light';
          found = true;
          break;
        }
      }
      // Adobe's CEP HostEnvironment reports appSkinInfo.panelBackgroundColor;
      // appSkinColorValues is only present in some hosts/UXP.
      if (!found && env.appSkinInfo && env.appSkinInfo.panelBackgroundColor) {
        var color = env.appSkinInfo.panelBackgroundColor.color;
        if (color) { theme = luminanceRgb(color) < 0.5 ? 'dark' : 'light'; }
      }
    } catch (e) { /* host did not report a theme: Premiere's default is dark */ }
    document.body.setAttribute('data-theme', theme);
  }

  /* ── settings <-> inputs ─────────────────────────────────────────────── */
  function syncInputs() {
    $('rootBinName').value = settings.rootBinName || 'Character Scenepacks';
    $('perCharBin').checked = settings.perCharBin !== false;
    $('namePattern').value = settings.namePattern || '{character}';
    $('existingPolicy').value = settings.existingPolicy === 'version' ? 'version' : 'reuse';
    $('keepPreviousBuild').checked = settings.keepPreviousBuild === true;
    $('incrementalRebuild').checked = settings.incrementalRebuild === true;
    $('audioMode').value = settings.audioMode === 'linked' ? 'linked' : 'none';
    $('handlesEnabled').checked = settings.handlesEnabled === true;
    $('handleFrames').value = String(settings.handleFrames == null ? 6 : settings.handleFrames);
    $('handleFrames').disabled = settings.handlesEnabled !== true;
    $('handlesSceneSafe').checked = settings.handlesSceneSafe !== false;
    $('handlesSceneSafe').disabled = settings.handlesEnabled !== true;
    $('detectMode').value = settings.detectMode || 'auto';
    $('markerPrefix').value = settings.markerPrefix || 'Char: ';
    (settings.placement === 'timecode' ? $('placementTimecode') : $('placementContiguous')).checked = true;
    $('handleNote').textContent = settings.handlesEnabled
      ? (settings.handlesSceneSafe === false
        ? 'Handles stop at the media bounds only: they may include frames from the neighbouring shot.'
        : 'Handles stop at the media bounds and at the neighbouring cut, so no frames from the next shot are used.')
      : 'Handles are off: cuts are inserted exactly as detected on V1.';
  }

  function collectOptions() {
    return {
      rootBinName: $('rootBinName').value,
      perCharBin: $('perCharBin').checked,
      namePattern: $('namePattern').value,
      existingPolicy: $('existingPolicy').value,
      keepPreviousBuild: $('keepPreviousBuild').checked,
      incrementalRebuild: $('incrementalRebuild').checked,
      placement: $('placementTimecode').checked ? 'timecode' : 'contiguous',
      audioMode: $('audioMode').value,
      handles: {
        enabled: $('handlesEnabled').checked,
        frames: Number($('handleFrames').value) || 0,
        sceneSafe: $('handlesSceneSafe').checked
      }
    };
  }

  function persist() {
    var opts = collectOptions();
    settings.rootBinName = opts.rootBinName;
    settings.perCharBin = opts.perCharBin;
    settings.namePattern = opts.namePattern;
    settings.existingPolicy = opts.existingPolicy;
    settings.keepPreviousBuild = opts.keepPreviousBuild;
    settings.incrementalRebuild = opts.incrementalRebuild;
    settings.placement = opts.placement;
    settings.audioMode = opts.audioMode;
    settings.handlesEnabled = opts.handles.enabled;
    settings.handleFrames = opts.handles.frames;
    settings.handlesSceneSafe = opts.handles.sceneSafe;
    settings.detectMode = $('detectMode').value;
    settings.videoTrackIndex = Number($('videoTrackSelect').value || 0);
    settings.markerPrefix = $('markerPrefix').value;
    saveSettings();
  }

  /* Settings and roster are stored on the sequence as well as in the browser,
     so a project opened on another machine does not come up with an empty
     roster and a default naming pattern. */
  var settingsTimer = null;
  var settingsPendingFor = '';
  var settingsLoadedFor = '';
  var settingsWriteWarned = false;
  // What the sequence already holds, so an unchanged payload is not written
  // into the project again (every write is a project mutation).
  var lastSettingsJson = '';
  var lastSettingsSequenceId = '';
  // The browser's settings from before a project's record was applied.
  var localSettingsBeforeProject = null;

  function currentSettingsSnapshot() {
    return {
      rootBinName: settings.rootBinName,
      perCharBin: settings.perCharBin,
      namePattern: settings.namePattern,
      existingPolicy: settings.existingPolicy,
      keepPreviousBuild: settings.keepPreviousBuild,
      incrementalRebuild: settings.incrementalRebuild,
      placement: settings.placement,
      audioMode: settings.audioMode,
      handlesEnabled: settings.handlesEnabled,
      handleFrames: settings.handleFrames,
      handlesSceneSafe: settings.handlesSceneSafe,
      detectMode: settings.detectMode,
      videoTrackIndex: settings.videoTrackIndex,
      markerPrefix: settings.markerPrefix,
      characters: (settings.characters || []).slice()
    };
  }

  function settingsJson(snapshot) {
    return JSON.stringify(snapshot || currentSettingsSnapshot());
  }

  function saveSettings() {
    S.save(settings);
    // Remember which sequence the edit belonged to: a write that lands after
    // the user switched sequences must not overwrite the new one's record.
    settingsPendingFor = $('seqSelect').value || '';
    if (settingsTimer) { clearTimeout(settingsTimer); }
    settingsTimer = setTimeout(function () {
      settingsTimer = null;
      writeSequenceSettings();
    }, 500);
  }

  function writeSequenceSettings() {
    var sequenceId = settingsPendingFor || $('seqSelect').value;
    if (!sequenceId) { return Promise.resolve(null); }
    if (state.busy) {
      // Never compete with a scan or a build: the bridge allows one host call
      // at a time, so a settings write would fail (or make the build fail).
      if (settingsTimer) { clearTimeout(settingsTimer); }
      settingsTimer = setTimeout(function () {
        settingsTimer = null;
        writeSequenceSettings();
      }, 800);
      return Promise.resolve(null);
    }
    var payload = currentSettingsSnapshot();
    var json = settingsJson(payload);
    if (sequenceId === lastSettingsSequenceId && json === lastSettingsJson) {
      // Nothing changed since the sequence's copy was read: do not touch the
      // project again.
      return Promise.resolve({ saved: true, skipped: true });
    }
    return host.call('writeSettings', {
      sequenceId: sequenceId,
      settings: payload
    }).then(function (res) {
      if (res && res.saved === false && !settingsWriteWarned) {
        settingsWriteWarned = true;
        log('Settings could not be stored on the sequence (' + (res.reason || 'refused') +
          '); they stay in this panel only.', 'warn');
      }
      if (res && res.saved !== false) {
        lastSettingsJson = json;
        lastSettingsSequenceId = sequenceId;
      }
      return res;
    }).catch(function (err) {
      if (!settingsWriteWarned) {
        settingsWriteWarned = true;
        log('Settings were not stored on the sequence: ' + err.message, 'warn');
      }
      return null;
    });
  }

  function loadSequenceSettings(sequenceId) {
    if (!sequenceId || sequenceId === settingsLoadedFor) { return Promise.resolve(null); }
    settingsLoadedFor = sequenceId;
    return host.call('readSettings', { sequenceId: sequenceId }).then(function (res) {
      var stored = res && res.settings;
      if (!stored) { return null; }
      var before = settings;
      settings = S.mergeSettings(settings, stored);
      settings.sourceSequenceId = sequenceId;
      S.save(settings);
      lastSettingsJson = settingsJson(settings);
      lastSettingsSequenceId = sequenceId;
      syncInputs();
      renderAll();
      log('Applied the settings and roster stored on this sequence' +
        (res.savedAt ? ' (' + String(res.savedAt).slice(0, 10) + ')' : '') + '.', 'ok');
      // Let the user get back to their own defaults instead of having the
      // project silently win.
      if (settingsJson(before) !== settingsJson(settings)) {
        localSettingsBeforeProject = before;
        showSettingsNotice(res.sequenceName || sequenceId);
      }
      return stored;
    }).catch(function () {
      // Let a later render retry: the bridge may have been busy.
      if (settingsLoadedFor === sequenceId) { settingsLoadedFor = ''; }
      return null;
    });
  }

  function showSettingsNotice(sequenceName) {
    var notice = $('settingsNotice');
    if (!notice) { return; }
    $('settingsNoticeText').textContent = 'Using the settings and roster stored on "' + sequenceName + '".';
    notice.hidden = false;
  }

  function hideSettingsNotice() {
    var notice = $('settingsNotice');
    if (!notice) { return; }
    notice.hidden = true;
    $('settingsNoticeText').textContent = '';
  }

  function keepProjectSettings() {
    localSettingsBeforeProject = null;
    hideSettingsNotice();
    log('Keeping the settings stored on the sequence.', '');
  }

  function useLocalSettings() {
    if (!localSettingsBeforeProject) { return; }
    settings = localSettingsBeforeProject;
    localSettingsBeforeProject = null;
    hideSettingsNotice();
    syncInputs();
    saveSettings();
    renderAll();
    log('Switched back to this panel\u2019s own settings; the sequence record will be replaced.', 'ok');
  }

  function resetSettings() {
    var go = typeof window.confirm === 'function'
      ? window.confirm('Reset every setting and the character roster to their defaults?\n\n' +
        'Reference photos stored in this panel are removed too. Assignments on the ' +
        'cuts are kept; the defaults are saved to this sequence.')
      : false;
    if (!go) { return; }
    var sourceSequenceId = settings.sourceSequenceId;
    settings = S.defaults();
    settings.sourceSequenceId = sourceSequenceId || '';
    references = {};
    S.saveReferences(references);
    pendingPhoto = '';
    state.refCharacter = '';
    localSettingsBeforeProject = null;
    hideSettingsNotice();
    syncInputs();
    saveSettings();
    renderAll();
    log('All settings and the roster were reset to defaults.', 'warn');
    setStatus('Defaults restored', 'ok');
  }

  /* ── sequences ───────────────────────────────────────────────────────── */
  function refreshSequences() {
    return host.call('getSequences', {}).then(function (res) {
      state.sequences = res.sequences || [];
      state.activeSequenceId = res.activeSequenceId || '';
      state.projectName = res.projectName || '';
      renderSequenceSelect();
      if (!state.sequences.length) { log('This project contains no sequences yet.', 'warn'); }
      return res;
    }).catch(function (err) {
      log(err.message, 'err');
      setStatus('Could not read sequences', 'err');
    });
  }

  function renderSequenceSelect() {
    var select = $('seqSelect');
    var previous = select.value || settings.sourceSequenceId || '';
    select.innerHTML = '';
    if (!state.sequences.length) {
      var empty = mk('option', '', 'No sequences in project');
      empty.value = '';
      select.appendChild(empty);
      // Every sequence is gone: the cuts on screen cannot be built any more.
      if (state.source) { resetScanState(); }
      return;
    }
    state.sequences.forEach(function (seq) {
      var opt = mk('option', '', seq.name + (seq.isActive ? '  ·  active' : ''));
      opt.value = seq.sequenceId;
      select.appendChild(opt);
    });
    var ids = state.sequences.map(function (s) { return s.sequenceId; });
    if (previous && ids.indexOf(previous) >= 0) { select.value = previous; }
    else if (state.activeSequenceId && ids.indexOf(state.activeSequenceId) >= 0) { select.value = state.activeSequenceId; }
    // The cuts on screen must belong to the sequence in the picker: building
    // with another sequence's cuts was possible after a switch.
    if (state.source && state.source.sequenceId && state.source.sequenceId !== select.value) {
      resetScanState();
    }
    renderTrackSelect();
    // Undo marker write is per sequence and stored on it, so pick it back up
    // whenever the selected sequence changes; the same goes for the settings
    // and roster written to the sequence.
    loadSequenceRecords(select.value);
  }

  /*
   * The bridge runs one host call at a time, so the two per-sequence reads are
   * chained instead of fired together: a concurrent call would be rejected as
   * "another host command is already running" and the settings would silently
   * not apply.
   */
  function loadSequenceRecords(sequenceId) {
    return loadMarkerMemory(sequenceId, $('markerPrefix').value)
      .catch(function () { return null; })
      .then(function () { return loadSequenceSettings(sequenceId); });
  }

  function renderTrackSelect() {
    var select = $('videoTrackSelect');
    var id = $('seqSelect').value;
    var row = null;
    state.sequences.forEach(function (s) { if (s.sequenceId === id) { row = s; } });
    var count = (row && row.videoTracks > 0) ? row.videoTracks : 1;
    // Restore the saved choice on first render; preserve the current choice
    // when the user switches sequences.
    var previous = select.value === '' ? Number(settings.videoTrackIndex || 0) : Number(select.value || 0);
    select.innerHTML = '';
    for (var i = 0; i < count; i++) {
      var opt = mk('option', '', 'V' + (i + 1));
      opt.value = String(i);
      select.appendChild(opt);
    }
    select.value = String(Math.max(0, Math.min(previous, count - 1)));
  }

  /* ── scanning ────────────────────────────────────────────────────────── */
  function remapAssignments(oldCuts, oldAssignments, newCuts, newFps) {
    var out = {};
    if (!oldCuts || !oldCuts.length) { return out; }
    var frame = Math.max(1, TC.frameTicks(newFps || 25));
    var byStart = {};
    oldCuts.forEach(function (cut) { byStart[Math.round(cut.start / frame)] = cut.index; });
    // Only a cut that still starts at the same frame keeps its labels. Falling
    // back to the old row number would silently label a different shot after a
    // re-cut; markers and the saved session are the proper restore paths.
    newCuts.forEach(function (cut) {
      var oldIndex = byStart[Math.round(cut.start / frame)];
      var names = (oldIndex === undefined) ? null : oldAssignments[oldIndex];
      if (names) { out[cut.index] = names.slice(); }
    });
    return out;
  }

  /** Drops a scan that belongs to a different sequence than the picker shows. */
  function resetScanState() {
    state.source = null;
    state.cuts = [];
    state.assignments = {};
    state.selected = {};
    state.focused = null;
    state.scanMode = '';
    state.fingerprint = '';
    state.rowLimit = ROW_PAGE;
    history.past.length = 0;
    history.future.length = 0;
    renderAll();
    updateHistoryButtons();
  }

  function scan() {
    var sequenceId = $('seqSelect').value;
    if (!sequenceId) { log('Choose a Main (Cut) sequence first.', 'err'); return; }
    setBusy(true);
    setStatus('Scanning cuts…');
    setProgress(0.25, 'Scanning');
    host.call('scanSequence', {
      sequenceId: sequenceId,
      videoTrackIndex: Number($('videoTrackSelect').value || 0),
      mode: $('detectMode').value,
      prefix: $('markerPrefix').value
    }).then(function (res) {
      var previousCuts = state.cuts;
      var previousAssignments = state.assignments;
      state.source = res.sequence;
      state.cuts = res.cuts;
      state.scanMode = res.mode;
      var remapped = remapAssignments(previousCuts, previousAssignments, res.cuts, res.sequence.fps);
      state.fingerprint = S.fingerprintCuts(res.cuts, res.sequence.fps);
      history.past.length = 0;
      history.future.length = 0;

      // Current edits and saved clears both take precedence over old markers.
      var session = S.loadSession(sequenceId, state.fingerprint);
      var fromSession = 0;
      if (session) {
        Object.keys(session.assignments).forEach(function (key) {
          if (Object.prototype.hasOwnProperty.call(remapped, key)) { return; }
          remapped[key] = session.assignments[key].slice();
          fromSession++;
        });
      }
      var restored = S.restoreFromMarkers(remapped, res.cuts);
      state.assignments = restored.assignments;
      if (fromSession) {
        log('Restored ' + fromSession + ' cut assignment(s) from the last panel session on this sequence.', 'ok');
      }
      updateHistoryButtons();
      state.selected = {};
      state.focused = null;
      seekLastIndex = null;
      state.rowLimit = ROW_PAGE;
      settings.sourceSequenceId = sequenceId;
      saveSettings();
      renderAll();
      setProgress(1, '');
      setStatus(res.cuts.length + ' cuts scanned', 'ok');
      log('Scanned ' + res.cuts.length + ' cut(s) from "' + res.sequence.name + '" · V' +
        (res.videoTrackIndex + 1) + ' · ' + res.mode + '.', 'ok');
      (res.warnings || []).forEach(function (w) { log(w, 'warn'); });
      if (res.markers && res.markers.found) {
        log('Read ' + res.markers.found + ' marker(s) with prefix "' + res.markers.prefix +
          '" back off the Main (Cut)' +
          (restored.restored ? '; characters restored on ' + restored.restored + ' cut(s)' : '') +
          (res.markers.unlabelled ? '; ' + res.markers.unlabelled + ' marked unlabelled' : '') +
          (res.markers.cleared ? '; ' + res.markers.cleared + ' marked cleared' : '') + '.',
          res.markers.orphaned ? 'warn' : 'ok');
      } else if (restored.restored) {
        log('Characters restored on ' + restored.restored + ' cut(s) from markers.', 'ok');
      }
      if (res.sequence.fpsSource === 'fallback') {
        log('Frame rate could not be read from the sequence; 25 fps is assumed for timecode display.', 'warn');
      }
    }).catch(function (err) {
      log(err.message, 'err');
      setStatus('Scan failed', 'err');
      setProgress(0, '');
    }).then(function () { setBusy(false); });
  }

  /* ── cut table ───────────────────────────────────────────────────────── */
  function visibleCuts() {
    var q = (state.filter || '').trim().toLowerCase();
    return state.cuts.filter(function (cut) {
      var names = state.assignments[cut.index] || [];
      if (state.reviewCharacter) {
        var match = false;
        names.forEach(function (n) { if (sameName(n, state.reviewCharacter)) { match = true; } });
        if (!match) { return false; }
      }
      if (state.assignFilter === 'assigned' && !names.length) { return false; }
      if (state.assignFilter === 'unassigned' && names.length) { return false; }
      if (!q) { return true; }
      if (String(cut.index) === q || ('#' + cut.index) === q) { return true; }
      return (cut.clipName || '').toLowerCase().indexOf(q) >= 0 ||
        (cut.mediaName || '').toLowerCase().indexOf(q) >= 0;
    });
  }

  /** One <div class="cut-row"> for a cut; shared by paging and windowing. */
  function buildCutRow(cut) {
    var row = mk('div', 'cut-row' + (state.selected[cut.index] ? ' sel' : '') +
      (state.focused === cut.index ? ' focus' : ''));
    row.setAttribute('data-index', String(cut.index));
    row.setAttribute('aria-selected', state.selected[cut.index] ? 'true' : 'false');

    var sel = mk('label', 'cut-sel');
    var box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = !!state.selected[cut.index];
    box.setAttribute('data-act', 'select');
    sel.appendChild(box);
    row.appendChild(sel);

    row.appendChild(mk('div', 'cut-idx', cut.index));

    var times = mk('div', 'cut-times');
    times.appendChild(mk('span', '', TC.ticksToTimecode(cut.start, fps())));
    times.appendChild(mk('span', 'arrow', '\u2192'));
    times.appendChild(mk('span', '', TC.ticksToTimecode(cut.end, fps())));
    row.appendChild(times);

    var name = mk('div', 'cut-name', cut.clipName);
    name.title = cut.clipName + '\nSource: ' + (cut.mediaName || '—') + '\n' + cut.track;
    if (cut.truncated) {
      name.appendChild(mk('span', 'trunc', ' *'));
      name.title += '\nMarker segment extended past the clip and was shortened.';
    }
    row.appendChild(name);

    var chips = mk('div', 'cut-chips');
    var names = state.assignments[cut.index] || [];
    if (!names.length) {
      chips.appendChild(mk('span', 'chip muted', '\u2014'));
    }
    names.forEach(function (character) {
      var chip = mk('span', 'chip');
      var ref = referenceEntry(character);
      if (ref && ref.photo) {
        var thumb = document.createElement('img');
        thumb.className = 'ref-thumb';
        thumb.src = ref.photo;
        thumb.alt = '';
        thumb.title = character + ' reference photo';
        chip.appendChild(thumb);
      }
      chip.appendChild(document.createTextNode(character));
      var x = mk('button', '', '\u00d7');
      x.type = 'button';
      x.title = 'Remove ' + character + ' from this cut';
      x.setAttribute('data-act', 'unassign');
      x.setAttribute('data-character', character);
      chip.appendChild(x);
      chips.appendChild(chip);
    });
    row.appendChild(chips);
    return row;
  }

  function rowHeightPx() { return state.rowHeight || 30; }

  /** Remembers the real row height so the spacers line up with the content. */
  function measureRowHeight(table) {
    var first = table.querySelector ? table.querySelector('.cut-row') : null;
    if (first && first.offsetHeight > 0) { state.rowHeight = first.offsetHeight; }
  }

  function renderTable() {
    var table = $('cutTable');
    table.innerHTML = '';
    var rows = visibleCuts();
    state.visibleRows = rows.length;
    var more = $('btnMore');

    if (rows.length > WINDOW_MAX) {
      renderWindow(table, rows);
      more.hidden = true;
      more.textContent = '';
      return;
    }

    state.windowStart = 0;
    state.windowEnd = 0;
    var frag = document.createDocumentFragment();
    rows.slice(0, state.rowLimit).forEach(function (cut) { frag.appendChild(buildCutRow(cut)); });
    table.appendChild(frag);
    measureRowHeight(table);

    var hidden = Math.max(0, rows.length - state.rowLimit);
    more.hidden = hidden === 0;
    more.textContent = 'Show more (' + hidden + ' hidden)';
  }

  /**
   * Windowing: spacer blocks stand in for the rows outside the window, so the
   * scrollbar still reflects the whole list while the DOM stays bounded.
   */
  function renderWindow(table, rows) {
    var box = table.parentNode;
    var height = rowHeightPx();
    var total = rows.length;
    var viewport = (box && box.clientHeight) || 420;
    var visible = Math.max(8, Math.floor(viewport / height));
    var span = Math.max(WINDOW_MAX, visible + 40);
    if (span > total) { span = total; }

    var scrollTop = (box && box.scrollTop) || 0;
    var start = Math.floor(scrollTop / height) - Math.floor((span - visible) / 2);
    if (start < 0) { start = 0; }
    if (start + span > total) { start = Math.max(0, total - span); }
    var end = Math.min(total, start + span);
    state.windowStart = start;
    state.windowEnd = end;

    var top = mk('div', 'cut-spacer');
    top.style.height = (start * height) + 'px';
    table.appendChild(top);

    var frag = document.createDocumentFragment();
    rows.slice(start, end).forEach(function (cut) { frag.appendChild(buildCutRow(cut)); });
    table.appendChild(frag);
    measureRowHeight(table);

    var bottom = mk('div', 'cut-spacer');
    bottom.style.height = Math.max(0, (total - end) * height) + 'px';
    table.appendChild(bottom);
  }

  /** Re-windows a long table on scroll, at most once per frame. */
  function onCutScroll() {
    if (state.visibleRows <= WINDOW_MAX || state.scrollPending) { return; }
    state.scrollPending = true;
    var run = function () {
      state.scrollPending = false;
      renderTable();
    };
    if (typeof window.requestAnimationFrame === 'function') { window.requestAnimationFrame(run); }
    else { setTimeout(run, 16); }
  }

  /** Scrolls a windowed table so the row for `index` is inside the window. */
  function scrollToCut(index) {
    if (state.visibleRows <= WINDOW_MAX) { return false; }
    var rows = visibleCuts();
    var at = -1, i;
    for (i = 0; i < rows.length; i++) { if (rows[i].index === index) { at = i; break; } }
    if (at < 0) { return false; }
    var box = $('cutTable').parentNode;
    if (!box) { return false; }
    box.scrollTop = Math.max(0, at * rowHeightPx() - Math.round(rowHeightPx() * 3));
    renderTable();
    return true;
  }

  /* ── keyboard cursor ─────────────────────────────────────────────────── */
  function isTypingTarget(target) {
    if (!target) { return false; }
    var tag = String(target.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') { return true; }
    return target.isContentEditable === true;
  }

  /** Buttons, links and <summary> already use Space to activate themselves. */
  function usesSpace(target) {
    if (!target) { return false; }
    var tag = String(target.tagName || '').toUpperCase();
    return tag === 'BUTTON' || tag === 'A' || tag === 'SUMMARY';
  }

  function rowEl(index) {
    return $('cutTable').querySelector('.cut-row[data-index="' + index + '"]');
  }

  function cutByIndex(index) {
    var hit = null;
    state.cuts.forEach(function (cut) { if (cut.index === index) { hit = cut; } });
    return hit;
  }

  var seekTimer = null;
  var seekLastIndex = null;

  /**
   * Drops the Timeline CTI on the cut being labelled. Host calls are
   * serialised, so this is debounced and skipped while a build is running.
   */
  function syncPlayhead(index) {
    var cut = cutByIndex(index);
    if (!cut) { return; }
    if (seekLastIndex === index) { return; }
    seekLastIndex = index;
    if (seekTimer) { clearTimeout(seekTimer); }
    seekTimer = setTimeout(function () {
      seekTimer = null;
      if (state.busy || !state.cuts.length) { return; }
      var sequenceId = $('seqSelect').value;
      if (!sequenceId) { return; }
      host.call('seekSequence', { sequenceId: sequenceId, ticks: cut.start }).then(function (res) {
        if (!res.moved && res.reason) {
          log(res.reason, 'warn');
          setStatus('Playhead not moved: sequence is not active', 'warn');
        }
      }).catch(function (err) {
        log('Playhead sync failed: ' + err.message, 'warn');
      });
    }, 80);
  }

  function focusCut(index) {
    state.focused = (index === null || index === undefined) ? null : Number(index);
    renderTable();
    var row = state.focused === null ? null : rowEl(state.focused);
    // The row may be outside a windowed table; bring the window to it and retry.
    if (!row && state.focused !== null && scrollToCut(state.focused)) {
      row = rowEl(state.focused);
    }
    if (row && typeof row.scrollIntoView === 'function') {
      row.scrollIntoView({ block: 'nearest' });
    }
    if (state.focused !== null) { syncPlayhead(state.focused); }
    return row;
  }

  function focusStep(delta) {
    var rows = visibleCuts();
    if (!rows.length) { return null; }
    var at = -1;
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].index === state.focused) { at = i; break; }
    }
    var next = at < 0 ? (delta > 0 ? 0 : rows.length - 1) : at + delta;
    if (next < 0) { next = 0; }
    if (next >= rows.length) { next = rows.length - 1; }
    return focusCut(rows[next].index);
  }

  /**
   * Jumps to a cut from a log line: clears the filters that would hide it,
   * shows every row, focuses it and moves the playhead. This is what turns an
   * audit warning into something the user can act on.
   */
  function revealCut(index) {
    var cut = cutByIndex(Number(index));
    if (!cut) {
      log('Cut #' + index + ' is not in the current scan; re-scan the sequence.', 'warn');
      return;
    }
    state.filter = '';
    $('cutFilter').value = '';
    state.assignFilter = 'all';
    $('assignFilter').value = 'all';
    state.reviewCharacter = '';
    $('reviewCharacter').value = '';
    // Show enough rows to reach the cut, not the whole timeline: a 5,000-cut
    // sequence must not re-render every row to reveal one warning.
    state.rowLimit = ROW_PAGE;
    var rows = visibleCuts();
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].index === cut.index) { state.rowLimit = Math.max(ROW_PAGE, i + 1); break; }
    }
    renderTable();
    renderReviewMeta();
    scrollToCut(cut.index);
    focusCut(cut.index);
    setStatus('Cut #' + cut.index + ' \u00b7 ' + TC.ticksToTimecode(cut.start, fps()), 'ok');
  }

  function nextUnlabelled() {
    var rows = visibleCuts();
    if (!rows.length) { return; }
    var at = -1, i;
    for (i = 0; i < rows.length; i++) {
      if (rows[i].index === state.focused) { at = i; break; }
    }
    var start = at + 1;
    for (i = 0; i < rows.length; i++) {
      var cut = rows[(start + i) % rows.length];
      if (!(state.assignments[cut.index] || []).length) {
        focusCut(cut.index);
        setStatus('Next unlabelled cut: #' + cut.index, '');
        return;
      }
    }
    log('Every cut in the current view has a character.', 'ok');
    setStatus('No unlabelled cuts left', 'ok');
  }

  function targetsForAssignment() {
    var targets = selectedIndexes();
    if (!targets.length && state.focused !== null) { targets = [state.focused]; }
    return targets;
  }

  function assignName(name, label) {
    var check = S.validateCharacterName(name);
    if (!check.ok) {
      log('Character name "' + String(name) + '" ' + check.issue + '.', 'err');
      setStatus('That character name cannot be used', 'err');
      return false;
    }
    var clean = check.name;
    var targets = targetsForAssignment();
    if (!targets.length) {
      log('Select a cut, or move the keyboard cursor onto one, before pressing ' + (label || 'a shortcut') + '.', 'warn');
      return false;
    }
    pushHistory('assign ' + clean);
    targets.forEach(function (index) {
      var next = (state.assignments[index] || []).slice();
      if (!next.some(function (n) { return sameName(n, clean); })) { next.push(clean); }
      state.assignments[index] = next;
    });
    if (!hasCharacter(clean)) { settings.characters.push(clean); }
    saveSettings();
    renderAll();
    log('Assigned ' + clean + ' to ' + targets.length + ' cut(s).', 'ok');
    return true;
  }

  /** Names that would not survive as a bin or sequence name. */
  function characterNameProblems(entries) {
    // Only the characters that would actually be built: an unused roster name
    // must not block a build that never touches it.
    var names = entries
      ? entries.map(function (entry) { return entry.character; })
      : roster();
    return S.characterNameIssues(names);
  }

  /** Logs every unusable name and returns true when the action must stop. */
  function reportNameProblems(action, entries) {
    var problems = characterNameProblems(entries);
    if (!problems.length) { return false; }
    log('Cannot ' + action + ': ' + problems.length +
      ' character name(s) would fail as a bin or sequence name.', 'err');
    problems.slice(0, 10).forEach(function (p) {
      log('  "' + p.name + '" ' + p.issue + '.', 'err');
    });
    if (problems.length > 10) { log('  \u2026and ' + (problems.length - 10) + ' more.', 'err'); }
    setStatus('Fix the character names first', 'err');
    return true;
  }

  function clearFocusAndSelection() {
    state.focused = null;
    state.selected = {};
    renderTable();
  }

  function handleLabelKey(ev) {
    if (state.busy) { return false; }
    if (ev.ctrlKey || ev.metaKey || ev.altKey) { return false; }
    if (isTypingTarget(ev.target)) { return false; }
    var key = String(ev.key || '');

    if (key === 'ArrowDown' || key === 'j' || key === 'J') { focusStep(1); ev.preventDefault(); return true; }
    if (key === 'ArrowUp' || key === 'k' || key === 'K') { focusStep(-1); ev.preventDefault(); return true; }
    if (key === ' ' || key === 'Spacebar') {
      if (usesSpace(ev.target)) { return false; }
      nextUnlabelled();
      ev.preventDefault();
      return true;
    }
    if (key === 'Escape') { clearFocusAndSelection(); ev.preventDefault(); return true; }
    if (/^[1-9]$/.test(key)) {
      var names = roster();
      var picked = names[Number(key) - 1];
      if (!picked) {
        log('Only ' + names.length + ' character(s) in the roster; key ' + key + ' has nothing to assign.', 'warn');
        ev.preventDefault();
        return true;
      }
      assignName(picked, key);
      ev.preventDefault();
      return true;
    }
    return false;
  }

  function setAssignments(index, names, noHistory) {
    if (!noHistory) { pushHistory('assign cut #' + index); }
    state.assignments[index] = names || [];
    persistAssignments();
    renderTable();
    renderRoster();
    renderPatternPreview();
    updateCounts();
  }

  function setSelected(index, value) {
    if (value) { state.selected[index] = true; }
    else { delete state.selected[index]; }
    // Repainting the whole table would otherwise throw away the scroll
    // position, so a click on cut 200 of 250 jumped back to the top.
    var scroller = $('cutTable').parentNode;
    var keepTop = scroller ? scroller.scrollTop : 0;
    renderTable();
    if (scroller) { scroller.scrollTop = keepTop; }
  }

  function selectedIndexes() {
    return Object.keys(state.selected).filter(function (k) { return state.selected[k]; }).map(Number);
  }

  function bulkAssign(add) {
    var names = [], bad = [];
    $('bulkChar').value.split(',').forEach(function (raw) {
      if (!String(raw).replace(/^\s+|\s+$/g, '')) { return; }
      var check = S.validateCharacterName(raw);
      if (!check.ok) { bad.push('"' + String(raw).replace(/^\s+|\s+$/g, '') + '" ' + check.issue); }
      else { names.push(check.name); }
    });
    if (add && bad.length) {
      bad.forEach(function (issue) { log('Cannot assign ' + issue + '.', 'err'); });
      setStatus('Fix the character name first', 'err');
      return;
    }
    // Unassign clears the selection/filter and needs no character name;
    // assigning obviously does.
    if (add && !names.length) { log('Type a character name (or several, comma separated) first.', 'err'); return; }

    var targets = selectedIndexes();
    if (!targets.length) { targets = visibleCuts().map(function (c) { return c.index; }); }
    if (!targets.length) { log('No cuts match the current filter.', 'warn'); return; }

    pushHistory(add ? 'bulk assign ' + names.join(', ') : 'bulk unassign');

    targets.forEach(function (index) {
      var next = add ? (state.assignments[index] || []).slice() : [];
      if (add) {
        names.forEach(function (name) {
          if (!next.some(function (n) { return sameName(n, name); })) { next.push(name); }
        });
      }
      state.assignments[index] = next;
    });

    if (add) {
      names.forEach(function (name) {
        if (!hasCharacter(name)) { settings.characters.push(name); }
      });
    }
    saveSettings();
    renderAll();
    log((add ? 'Assigned ' + names.join(', ') : 'Unassigned') + ' on ' + targets.length + ' cut(s).', 'ok');
  }

  /* ── roster ──────────────────────────────────────────────────────────── */
  /*
   * Assigns the character typed in the bulk field to whatever is selected in
   * the Timeline. Selected clips are matched to scanned rows by start (and end)
   * within one frame, so a selection can include clips the panel does not show.
   */
  function assignTimelineSelection() {
    var name = $('bulkChar').value.split(',')[0];
    if (!S.sanitizeName(name)) {
      log('Type a character name in the bulk field first.', 'err');
      return;
    }
    var sequenceId = $('seqSelect').value;
    if (!sequenceId) { log('Choose a Main (Cut) sequence first.', 'err'); return; }
    if (!state.cuts.length) { log('Scan the Main (Cut) before using the Timeline selection.', 'err'); return; }

    setStatus('Reading the Timeline selection…');
    host.call('getSelection', { sequenceId: sequenceId }).then(function (res) {
      if (!res.active) {
        log(res.reason || 'The scanned sequence is not active in the Timeline.', 'warn');
        setStatus('Timeline selection needs the active sequence', 'warn');
        return;
      }
      if (!res.count) {
        log(res.reason || 'No clips are selected in the Timeline.', 'warn');
        setStatus('Nothing selected in the Timeline', 'warn');
        return;
      }

      var frame = Math.max(1, TC.frameTicks(fps()));
      var matched = {};
      var unmatched = 0;
      res.selected.forEach(function (pick) {
        var hit = null;
        state.cuts.forEach(function (cut) {
          if (hit) { return; }
          if (Math.abs(cut.start - pick.start) <= frame && Math.abs(cut.end - pick.end) <= frame) { hit = cut; }
        });
        if (hit) { matched[hit.index] = true; }
        else { unmatched++; }
      });

      var indexes = Object.keys(matched).map(Number);
      if (!indexes.length) {
        log('None of the ' + res.count + ' Timeline selection(s) match a scanned cut; nothing was assigned.', 'warn');
        setStatus('Timeline selection matched no cut', 'warn');
        return;
      }

      state.selected = {};
      indexes.forEach(function (index) { state.selected[index] = true; });
      state.focused = indexes[0];
      bulkAssign(true);
      log('Timeline selection: ' + indexes.length + ' cut(s) matched' +
        (unmatched ? ', ' + unmatched + ' selected clip(s) sit outside the scan' : '') + '.', 'ok');
    }).catch(function (err) {
      log('Could not read the Timeline selection: ' + err.message, 'err');
      setStatus('Timeline selection failed', 'err');
    });
  }

  function roster() { return S.effectiveCharacters(settings.characters, state.assignments); }

  function sameName(a, b) {
    return String(a == null ? '' : a).toLowerCase() === String(b == null ? '' : b).toLowerCase();
  }

  function hasCharacter(name) {
    return settings.characters.some(function (n) { return sameName(n, name); });
  }

  function countFor(character) {
    var n = 0;
    Object.keys(state.assignments).forEach(function (index) {
      var names = state.assignments[index] || [];
      for (var i = 0; i < names.length; i++) {
        if (sameName(names[i], character)) { n++; return; }
      }
    });
    return n;
  }

  function renderReviewOptions() {
    var select = $('reviewCharacter');
    if (!select) { return; }
    var names = roster();
    var keep = state.reviewCharacter;
    select.innerHTML = '';
    var all = mk('option', '', 'All characters');
    all.value = '';
    select.appendChild(all);
    names.forEach(function (name) {
      var opt = mk('option', '', name);
      opt.value = name;
      select.appendChild(opt);
    });
    var stillThere = keep === '';
    names.forEach(function (name) { if (sameName(name, keep)) { stillThere = true; } });
    if (!stillThere) {
      // The reviewed character was removed: drop the filter and repaint the
      // table now, since renderAll() painted it before the roster changed.
      state.reviewCharacter = '';
      select.value = '';
      renderTable();
      renderReviewMeta();
      return;
    }
    select.value = state.reviewCharacter;
  }

  /** Count and total runtime of the current review queue. */
  function renderReviewMeta() {
    var el = $('reviewMeta');
    if (!el) { return; }
    if (!state.reviewCharacter) {
      el.textContent = state.cuts.length
        ? state.cuts.length + ' cut(s) in view'
        : 'No character selected';
      return;
    }
    var rows = visibleCuts();
    var ticks = 0;
    rows.forEach(function (cut) { ticks += Number(cut.duration) || 0; });
    el.textContent = state.reviewCharacter + ' \u00b7 ' + rows.length + ' cut(s) \u00b7 ' +
      TC.humanDuration(ticks);
  }

  function setReviewCharacter(value) {
    state.reviewCharacter = value || '';
    state.focused = null;
    state.rowLimit = ROW_PAGE;
    renderTable();
    renderReviewMeta();
  }

  function renderRoster() {
    var wrap = $('charRoster');
    wrap.innerHTML = '';
    var names = roster();
    if (!names.length) {
      wrap.appendChild(mk('span', 'chip muted', 'No characters yet'));
    }
    names.forEach(function (name) {
      var ref = referenceEntry(name);
      var chip = mk('span', 'chip ref' + (ref && ref.photo ? '' : ' ref-none') +
        (state.refCharacter && sameName(state.refCharacter, name) ? ' sel' : ''));
      chip.setAttribute('data-character', name);
      chip.title = (ref && ref.photo)
        ? name + ' \u2014 reference photo saved. Click to edit the reference.'
        : name + ' \u2014 no reference photo. Click to add one.';
      // The thumbnail carries no text: the chip's textContent stays the name.
      if (ref && ref.photo) {
        var thumb = document.createElement('img');
        thumb.className = 'ref-thumb';
        thumb.src = ref.photo;
        thumb.alt = '';
        chip.appendChild(thumb);
      }
      chip.appendChild(document.createTextNode(name));
      chip.appendChild(mk('span', 'count-badge', ' ' + countFor(name)));
      var x = mk('button', '', '\u00d7');
      x.type = 'button';
      x.setAttribute('data-act', 'remove');
      x.title = 'Remove ' + name + ' and its assignments';
      x.addEventListener('click', function (ev) {
        if (ev && ev.stopPropagation) { ev.stopPropagation(); }
        removeCharacter(name);
      });
      chip.appendChild(x);
      wrap.appendChild(chip);
    });

    var list = $('charOptions');
    list.innerHTML = '';
    names.forEach(function (name) {
      var opt = document.createElement('option');
      opt.value = name;
      list.appendChild(opt);
    });
    renderReviewOptions();
  }

  function addCharacter(name) {
    var check = S.validateCharacterName(name);
    if (!check.ok) {
      log('Character name "' + String(name) + '" ' + check.issue + '.', 'err');
      setStatus('That character name cannot be used', 'err');
      return false;
    }
    var clean = check.name;
    if (!hasCharacter(clean)) { settings.characters.push(clean); }
    saveSettings();
    renderRoster();
    renderPatternPreview();
    updateCounts();
    return true;
  }

  function removeCharacter(name) {
    pushHistory('remove character ' + name);
    settings.characters = settings.characters.filter(function (n) { return !sameName(n, name); });
    Object.keys(state.assignments).forEach(function (index) {
      var next = (state.assignments[index] || []).filter(function (n) { return !sameName(n, name); });
      state.assignments[index] = next;
    });
    // A removed character must not leave its photo behind: the reference key is
    // the name, so an orphan would be invisible and lie about what is stored.
    if (S.referenceFor(references, name)) {
      references = S.removeReference(references, name);
      if (!S.saveReferences(references).ok) {
        log('The reference photo of "' + name + '" could not be removed from browser storage.', 'warn');
      }
    }
    if (sameName(state.refCharacter, name)) {
      state.refCharacter = '';
      pendingPhoto = '';
    }
    saveSettings();
    renderAll();
    log('Removed character "' + name + '" and its assignments.', 'warn');
  }

  /* ── character references (photo + name) ─────────────────────────────── */
  /*
   * The reference is authoritative for the bin name: saving one names (or
   * renames) the character, and renaming moves the existing bin through the
   * host instead of leaving the old one behind. Photos live in their own
   * storage key because the project's `SPB settings` record is capped at
   * 16,000 characters.
   */
  var pendingPhoto = '';   // picked but not saved yet
  var REF_PHOTO_PX = 128;
  /*
   * The largest file worth reading at all. The stored thumbnail is capped at
   * REF_PHOTO_MAX, but that cap was only consulted *after* the whole file had
   * been base64-encoded and decoded into an <img>: picking a 40 MP phone photo
   * blocked the panel for seconds and then reported "not a small image". A
   * photo shrinks to 128 px, so anything bigger than this is refused before a
   * byte is read.
   */
  var REF_SOURCE_MAX = 12 * 1024 * 1024;
  /* Base64 is ~4/3 of the file size; a read that lands past this was too big
   * even when the host could not answer stat() first. */
  var REF_BASE64_MAX = Math.ceil(REF_SOURCE_MAX * 4 / 3) + 4096;

  function referenceEntry(name) { return S.referenceFor(references, name); }

  function currentReferenceName() {
    return S.sanitizeName($('refName') ? $('refName').value : '');
  }

  function renderReferenceEditor() {
    var thumb = $('refThumb');
    var text = $('refPreviewText');
    if (!thumb || !text) { return; }
    var name = state.refCharacter || currentReferenceName();
    var entry = name ? referenceEntry(name) : null;
    var photo = pendingPhoto || (entry && entry.photo) || '';
    if (photo) {
      thumb.src = photo;
      thumb.hidden = false;
    } else {
      thumb.removeAttribute('src');
      thumb.hidden = true;
    }
    var bits = [];
    if (name) {
      bits.push('Editing "' + name + '"');
      if (pendingPhoto) { bits.push('new photo ready to save'); }
      else { bits.push(entry && entry.photo ? 'photo saved' : 'no photo yet'); }
      bits.push(countFor(name) + ' cut(s) assigned');
    } else {
      bits.push('Pick a photo to fill the name from its file, or type a name and add one');
    }
    text.textContent = bits.join(' \u00b7 ') + '.';
    var rename = $('btnRefRename');
    if (rename) {
      rename.disabled = state.busy || !state.refCharacter || !currentReferenceName() ||
        sameName(state.refCharacter, currentReferenceName());
    }
  }

  function selectReference(name) {
    state.refCharacter = name || '';
    pendingPhoto = '';
    if ($('refName')) { $('refName').value = state.refCharacter; }
    renderRoster();
    renderReferenceEditor();
    log(state.refCharacter
      ? 'Reference editor: "' + state.refCharacter + '". Change the name and press Rename & bin to move it.'
      : 'Reference editor cleared.', '');
  }

  /**
   * Shrinks a picked photo to a card-sized thumbnail. CEP's Chromium has a
   * canvas; a host without one (or a headless test) keeps the original data
   * URL and the size cap decides whether it can be stored.
   */
  function shrinkPhoto(dataUrl) {
    return new Promise(function (resolve) {
      var ImageCtor = window.Image;
      if (typeof ImageCtor !== 'function') { resolve(dataUrl); return; }
      var settled = false;
      function done(value) { if (!settled) { settled = true; resolve(value); } }
      try {
        var img = new ImageCtor();
        var timer = setTimeout(function () { done(dataUrl); }, 1500);
        img.onload = function () {
          clearTimeout(timer);
          try {
            var width = Number(img.width) || 0;
            var height = Number(img.height) || 0;
            if (!width || !height) { done(dataUrl); return; }
            var scale = Math.min(1, REF_PHOTO_PX / Math.max(width, height));
            var canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round(width * scale));
            canvas.height = Math.max(1, Math.round(height * scale));
            var ctx = canvas.getContext ? canvas.getContext('2d') : null;
            if (!ctx) { done(dataUrl); return; }
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            var small = canvas.toDataURL ? canvas.toDataURL('image/jpeg', 0.82) : '';
            done(small && small.length && small.length < dataUrl.length ? small : dataUrl);
          } catch (e) { done(dataUrl); }
        };
        img.onerror = function () { clearTimeout(timer); done(''); };
        img.src = dataUrl;
      } catch (e2) { done(dataUrl); }
    });
  }

  /** Bytes, or -1 when the host cannot tell. CEP's fs.stat is not universal. */
  function fileSize(fs, file) {
    try {
      if (!fs || typeof fs.stat !== 'function') { return -1; }
      var out = fs.stat(file);
      if (!out || out.err !== 0) { return -1; }
      var size = Number(out.data && out.data.size !== undefined ? out.data.size : out.data);
      return isFinite(size) && size >= 0 ? size : -1;
    } catch (e) {
      return -1;
    }
  }

  /**
   * Reads the picked photo with the CEP file API and keeps it as a data URL.
   *
   * The size is checked before the read so an oversized photo costs nothing:
   * the file is shrunk to 128 px, so there is no reason to base64 a 40 MB JPEG
   * and decode it just to discard it.
   */
  function chooseReferencePhoto() {
    var fs = cepFs();
    if (!fs) { log('File dialogs are not available in this host build.', 'err'); return Promise.resolve(''); }
    var res = fs.showOpenDialog(false, false, 'Character reference photo', '', ['png', 'jpg', 'jpeg', 'webp', 'gif']);
    if (!res || res.err !== 0 || !res.data || !res.data.length) { return Promise.resolve(''); }
    var file = String(res.data[0]);

    var size = fileSize(fs, file);
    if (size > REF_SOURCE_MAX) {
      log('That photo is ' + (size / (1024 * 1024)).toFixed(1) + ' MB; the limit for a reference is ' +
        Math.round(REF_SOURCE_MAX / (1024 * 1024)) + ' MB. It is shrunk to ' + REF_PHOTO_PX +
        ' px anyway, so a smaller crop or an export works just as well.', 'warn');
      setStatus('That photo is too large', 'warn');
      return Promise.resolve('');
    }

    var read = fs.readFile(file, 'Base64');
    if (!read || read.err !== 0 || !read.data) {
      log('Could not read the photo "' + file + '".', 'err');
      return Promise.resolve('');
    }
    var raw = String(read.data).replace(/\s+/g, '');
    // Second guard: a host without stat() still cannot make the panel decode a
    // file that is plainly too big.
    if (raw.length > REF_BASE64_MAX) {
      log('That photo is larger than the ' + Math.round(REF_SOURCE_MAX / (1024 * 1024)) +
        ' MB reference limit; pick a smaller image.', 'warn');
      setStatus('That photo is too large', 'warn');
      return Promise.resolve('');
    }
    var ext = (file.match(/\.([A-Za-z0-9]+)$/) || ['', 'png'])[1].toLowerCase();
    if (ext === 'jpeg') { ext = 'jpg'; }
    var dataUrl = 'data:image/' + ext + ';base64,' + raw;
    return shrinkPhoto(dataUrl).then(function (photo) {
      if (!photo) {
        log('That file could not be read as a PNG/JPEG/WebP/GIF image: ' + file, 'warn');
        return '';
      }
      pendingPhoto = photo;
      var guess = S.nameFromPhotoPath(file);
      if (guess && !currentReferenceName() && $('refName')) { $('refName').value = guess; }
      renderReferenceEditor();
      log('Reference photo ready (' + Math.max(1, Math.round(photo.length / 1024)) + ' KB): "' +
        ($('refName') ? $('refName').value : '') + '". Press Save reference to store it.', 'ok');
      return photo;
    });
  }

  function saveReference() {
    var typed = currentReferenceName();
    var check = S.validateCharacterName(typed);
    if (!check.ok) {
      log('Reference name "' + typed + '" ' + check.issue + '.', 'err');
      setStatus('That reference name cannot be used', 'err');
      return false;
    }
    var name = check.name;
    var entry = referenceEntry(name);
    var photo = pendingPhoto || (entry && entry.photo) || '';
    if (!photo) {
      log('Pick a photo first (Photo\u2026), then press Save reference.', 'err');
      return false;
    }
    var room = S.checkReferenceRoom(references, name, photo);
    if (!room.ok) {
      log('That reference was not saved: ' + room.reason + '.', 'warn');
      setStatus('Reference photo not saved', 'warn');
      return false;
    }
    var previous = references;
    references = S.setReference(references, name, photo, new Date().toISOString());
    if (!S.saveReferences(references).ok) {
      references = previous;
      log('The browser refused to store the reference photo (storage is full or disabled).', 'err');
      setStatus('Reference not saved', 'err');
      return false;
    }
    pendingPhoto = '';
    if (!hasCharacter(name)) { settings.characters.push(name); }
    state.refCharacter = name;
    if ($('refName')) { $('refName').value = name; }
    saveSettings();
    renderAll();
    log('Reference saved for "' + name + '" (' +
      Math.max(1, Math.round(photo.length / 1024)) + ' KB).', 'ok');
    setStatus('Reference saved', 'ok');
    return true;
  }

  function clearReferencePhoto() {
    var name = state.refCharacter || currentReferenceName();
    if (!name) { log('Pick a character reference first.', 'err'); return; }
    pendingPhoto = '';
    var entry = referenceEntry(name);
    if (!entry || !entry.photo) {
      renderReferenceEditor();
      log('"' + name + '" has no reference photo to remove.', '');
      return;
    }
    references = S.removeReference(references, name);
    if (!S.saveReferences(references).ok) {
      log('The browser refused to update the character references.', 'err');
    }
    renderAll();
    log('Removed the reference photo of "' + name + '". The name and its bin are unchanged.', 'warn');
  }

  /**
   * Renames the character everywhere the panel holds it, then moves its bin.
   * The roster rename never depends on the host: a refused bin rename is
   * reported and the next build simply creates the right bin.
   */
  function renameReferenceCharacter() {
    if (state.busy) { log('Finish the current host operation first.', 'warn'); return; }
    var from = state.refCharacter;
    if (!from) { log('Click a character chip first, so the panel knows what to rename.', 'err'); return; }
    var typed = currentReferenceName();
    var check = S.validateCharacterName(typed);
    if (!check.ok) {
      log('New name "' + typed + '" ' + check.issue + '.', 'err');
      return;
    }
    var to = check.name;
    if (sameName(from, to)) { log('"' + from + '" already has that name.', ''); return; }
    // Roster membership is not enough: a character can exist only in the cut
    // assignments, and renaming onto it would silently merge two characters.
    var taken = roster().some(function (n) { return sameName(n, to); });
    if (taken) {
      log('A character named "' + to + '" already exists; merge or remove it first.', 'err');
      setStatus('That character name is taken', 'err');
      return;
    }

    pushHistory('rename character ' + from + ' to ' + to);
    var renamed = S.renameCharacterNames(settings.characters, state.assignments, from, to);
    settings.characters = renamed.characters;
    state.assignments = renamed.assignments;
    if (sameName(state.reviewCharacter, from)) { state.reviewCharacter = to; }
    if ($('bulkChar') && sameName($('bulkChar').value, from)) { $('bulkChar').value = to; }
    state.refCharacter = to;
    if ($('refName')) { $('refName').value = to; }
    references = S.renameReference(references, from, to);
    if (!S.saveReferences(references).ok) {
      log('The reference photo could not be moved to the new name in browser storage.', 'warn');
    }
    saveSettings();
    renderAll();
    log('Renamed character "' + from + '" to "' + to + '" (' + countFor(to) + ' cut(s)).', 'ok');
    setStatus('Renamed ' + from + ' to ' + to, 'ok');

    // The sequence a build made carries the old name too; the host renames it
    // only when it matches exactly, so a hand-named sequence is never touched.
    var sourceName = state.source ? state.source.name : '';
    var sequenceFrom = S.formatSequenceName($('namePattern').value, { character: from, source: sourceName });
    var sequenceTo = S.formatSequenceName($('namePattern').value, { character: to, source: sourceName });
    return host.call('renameCharacterBin', {
      from: from,
      to: to,
      sequenceFrom: sequenceFrom,
      sequenceTo: sequenceTo,
      options: collectOptions()
    }).then(function (res) {
      if (res && res.renamed) {
        log('Renamed bin "' + (res.path || to) + '"' +
          (res.sequenceCount ? ' (' + res.sequenceCount + ' sequence(s))' : '') + '.', 'ok');
        if (res.sequenceRenamed) {
          log('Renamed the sequence "' + sequenceFrom + '" to "' + sequenceTo + '" inside it.', 'ok');
        }
        if (res.reason) { log(res.reason, 'warn'); }
      } else if (res && res.conflict) {
        log('The bin was not renamed: ' + res.reason, 'warn');
      } else {
        log('Bin not renamed: ' + ((res && res.reason) || 'the host reported nothing') +
          ' The next build uses "' + to + '".', '');
      }
      return res;
    }).catch(function (err) {
      log('The bin could not be renamed: ' + err.message + ' The next build uses "' + to + '".', 'warn');
      return null;
    });
  }

  /* ── summary / preview ───────────────────────────────────────────────── */
  function renderMeta() {
    var el = $('sourceMeta');
    if (!state.source) { el.textContent = 'No sequence scanned yet.'; return; }
    var s = state.source;
    var bits = [s.name];
    if (s.width && s.height) { bits.push(s.width + '\u00d7' + s.height); }
    bits.push(s.fps + ' fps' + (s.fpsSource === 'fallback' ? ' (assumed)' : ''));
    if (s.par) { bits.push('PAR ' + Number(s.par).toFixed(2)); }
    if (s.audioChannels) { bits.push(s.audioChannels + ' ch'); }
    bits.push(state.cuts.length + ' cuts');
    bits.push('detected from ' + (state.scanMode === 'markers' ? 'markers' : 'clips'));
    el.textContent = bits.join(' \u00b7 ');
  }

  function renderPatternPreview() {
    var names = roster();
    var sample = names.length ? names[0] : 'Lilith';
    var seqName = S.formatSequenceName($('namePattern').value, {
      character: sample,
      source: state.source ? state.source.name : 'MainCut'
    });
    var bin = S.sanitizeName($('rootBinName').value) || 'Character Scenepacks';
    var path = bin + ($('perCharBin').checked ? ' / ' + sample : '') + ' / ' + seqName;
    $('patternPreview').textContent = 'Creates: ' + path;
  }

  function updateCounts() {
    var assigned = S.assignedCount(state.assignments);
    $('cutCount').textContent = state.cuts.length + ' cuts \u00b7 ' + assigned + ' assigned \u00b7 ' +
      roster().length + ' character(s)';
  }

  function renderAll() {
    renderMeta();
    renderTable();
    renderRoster();
    renderReviewMeta();
    renderPatternPreview();
    renderReferenceEditor();
    updateCounts();
    persistAssignments();
  }

  /* ── session persistence (assignments survive closing the panel) ─────── */
  function persistAssignments() {
    if (!state.fingerprint) { return; }
    var sequenceId = $('seqSelect').value;
    if (!sequenceId) { return; }
    S.saveSession(sequenceId, state.fingerprint, state.assignments);
  }

  /* ── undo / redo ─────────────────────────────────────────────────────── */
  var history = { past: [], future: [], limit: 40 };

  function cloneAssignments(map) {
    var out = {};
    Object.keys(map || {}).forEach(function (key) { out[key] = (map[key] || []).slice(); });
    return out;
  }

  /**
   * An undo step holds the roster and the reference photos too: a character
   * rename must undo as one step, not leave the photo under the new name while
   * the roster goes back to the old one.
   */
  function historyEntry(label) {
    return {
      assignments: cloneAssignments(state.assignments),
      characters: (settings.characters || []).slice(),
      references: S.cloneReferences(references),
      label: label || 'edit'
    };
  }

  function pushHistory(label) {
    history.past.push(historyEntry(label));
    if (history.past.length > history.limit) { history.past.shift(); }
    history.future.length = 0;
    updateHistoryButtons();
  }

  function updateHistoryButtons() {
    var undoBtn = $('btnUndo'), redoBtn = $('btnRedo');
    if (undoBtn) {
      undoBtn.disabled = state.busy || !history.past.length;
      undoBtn.title = history.past.length
        ? 'Undo ' + history.past[history.past.length - 1].label + ' (Ctrl/Cmd+Z)'
        : 'Nothing to undo';
    }
    if (redoBtn) {
      redoBtn.disabled = state.busy || !history.future.length;
      redoBtn.title = history.future.length ? 'Redo (Ctrl/Cmd+Shift+Z)' : 'Nothing to redo';
    }
  }

  function applyHistoryEntry(entry) {
    state.assignments = cloneAssignments(entry.assignments);
    if (Array.isArray(entry.characters)) {
      settings.characters = entry.characters.slice();
      saveSettings();
    }
    if (entry.references && typeof entry.references === 'object') {
      references = S.cloneReferences(entry.references);
      S.saveReferences(references);
    }
    // The reference editor must not keep pointing at a name the restored
    // roster no longer has (undoing a rename, for example).
    if (state.refCharacter && !roster().some(function (n) { return sameName(n, state.refCharacter); })) {
      state.refCharacter = '';
      pendingPhoto = '';
      if ($('refName')) { $('refName').value = ''; }
    }
    renderAll();
    log('Undo/redo: ' + entry.label + '.', '');
  }

  function undo() {
    if (state.busy || !history.past.length) { return; }
    var entry = history.past.pop();
    history.future.push(historyEntry(entry.label));
    applyHistoryEntry(entry);
    updateHistoryButtons();
  }

  function redo() {
    if (state.busy || !history.future.length) { return; }
    var entry = history.future.pop();
    history.past.push(historyEntry(entry.label));
    applyHistoryEntry(entry);
    updateHistoryButtons();
  }

  /* ── validate / build ────────────────────────────────────────────────── */
  function planPayload() {
    return S.buildPlan(state.cuts, state.assignments).map(function (entry) {
      return { character: entry.character, cuts: entry.cuts };
    });
  }

  function logValidation(res) {
    log('Plan \u00b7 ' + res.sequence.name + ' \u00b7 ' + res.sequence.fps + ' fps \u00b7 ' +
      res.characters.length + ' character(s)', 'ok');
    res.characters.forEach(function (c) {
      log('  ' + c.character + ': ' + c.valid + '/' + c.requested + ' clips \u2192 ' + c.sequenceName +
        ' (' + TC.humanDuration(c.durationTicks) + ')' +
        (c.unchanged ? ' \u00b7 unchanged since its last build' : ''), c.failed ? 'warn' : '');
      (c.warnings || []).forEach(function (w) { log('    ' + w, 'warn'); });
      (c.failures || []).forEach(function (f) { log('    cut #' + f.index + ': ' + f.reason, 'err', f.index); });
      if (c.failed > (c.failures || []).length) {
        log('    \u2026and ' + (c.failed - c.failures.length) + ' more skipped cut(s).', 'warn');
      }
    });
    log('  total timeline to build: ' + TC.humanDuration(res.totalDurationTicks), '');
  }

  /**
   * Checks the scanned track for gaps, overlaps, duplicate ranges, very short
   * cuts, offline media and duration/media mismatches before anything is built.
   * It is advisory: a problem is logged, the build is not blocked.
   */
  function auditSource() {
    var sequenceId = $('seqSelect').value;
    if (!sequenceId) { return Promise.resolve(null); }
    return host.call('auditSource', {
      sequenceId: sequenceId,
      videoTrackIndex: Number($('videoTrackSelect').value || 0),
      minFrames: 6
    }).then(function (res) {
      if (res.clean) {
        log('Source audit: ' + res.cutCount + ' cut(s), no gaps, overlaps, duplicate ranges, short cuts, offline media or duration mismatches.', 'ok');
        return res;
      }
      res.issues.forEach(function (issue) {
        var cut = cutByIndex(Number(issue.index));
        var where = cut
          ? 'cut #' + cut.index + ' (' + TC.ticksToTimecode(cut.start, fps()) + ')'
          : 'cut #' + (issue.index || '?');
        log('Source audit \u00b7 ' + where + ': ' + issue.detail,
          issue.type === 'offline' ? 'err' : 'warn', cut ? cut.index : null);
      });
      log('Source audit found ' + res.issues.length + ' issue(s) on V' + (res.videoTrackIndex + 1) +
        '; the scan may have misread this track. Press Show on an issue to jump to that cut.', 'warn');
      setStatus('Source audit: ' + res.issues.length + ' issue(s)', 'warn');
      return res;
    }).catch(function (err) {
      log('Source audit could not run: ' + err.message, 'warn');
      return null;
    });
  }

  function validate() {
    var payload = planPayload();
    if (!payload.length) {
      log('Nothing to validate: no cut has a character yet.', 'err');
      return Promise.resolve(null);
    }
    if (!$('seqSelect').value) {
      log('Choose a Main (Cut) sequence first.', 'err');
      return Promise.resolve(null);
    }
    if (reportNameProblems('validate the plan', payload)) { return Promise.resolve(null); }
    setBusy(true);
    setStatus('Auditing the source\u2026');
    setProgress(0.2, 'Auditing source');
    return auditSource().then(function () {
      setStatus('Validating plan\u2026');
      setProgress(0.3, 'Validating');
      return host.call('validateJob', {
        sourceSequenceId: $('seqSelect').value,
        characters: payload,
        options: collectOptions(),
        videoTrackIndex: Number($('videoTrackSelect').value || 0)
      });
    }).then(function (res) {
      logValidation(res);
      setStatus('Plan validated', 'ok');
      setProgress(1, '');
      setBusy(false);
      return res;
    }).catch(function (err) {
      log(err.message, 'err');
      setStatus('Validation failed', 'err');
      setProgress(0, '');
      setBusy(false);
      return null;
    });
  }

  function build() {
    var payload = planPayload();
    if (!payload.length) {
      log('Assign at least one cut to a character before building.', 'err');
      setStatus('Nothing assigned', 'err');
      return;
    }
    var sequenceId = $('seqSelect').value;
    if (!sequenceId) { log('Choose a Main (Cut) sequence first.', 'err'); return; }
    if (reportNameProblems('build', payload)) { return; }

    var opts = collectOptions();
    var total = payload.length;
    var inserted = 0;
    var skipped = 0;
    var built = 0;
    var skippedUnchanged = 0;
    var unverified = 0;
    var aborted = false;

    state.cancelRequested = false;
    $('btnCancelBuild').hidden = false;
    $('btnCancelBuild').disabled = false;

    setBusy(true);
    setStatus('Auditing the source\u2026');
    setProgress(0.01, 'Auditing source');

    auditSource().then(function () {
      setStatus('Validating plan\u2026');
      setProgress(0.02, 'Validating');
      return host.call('validateJob', {
        sourceSequenceId: sequenceId,
        characters: payload,
        options: opts,
        videoTrackIndex: Number($('videoTrackSelect').value || 0)
      });
    }).then(function (validation) {
      logValidation(validation);
      var viable = validation.characters.filter(function (c) { return c.valid > 0; });
      if (!viable.length) {
        throw new Error('No cut in the plan can be inserted (every source clip failed validation).');
      }

      // "Reuse & rebuild" empties existing sequences: say so before doing it.
      var destructive = opts.existingPolicy === 'reuse'
        ? validation.characters.filter(function (c) { return c.exists; })
        : [];
      if (destructive.length) {
        var lines = destructive.map(function (c) {
          return '  \u2022 ' + c.sequenceName + ' \u2014 ' + c.existingClips + ' clip(s)';
        });
        var go = true;
        if (typeof window.confirm === 'function') {
          go = window.confirm('Reuse & rebuild will archive these sequences and replace them with new builds:\n\n' +
            lines.join('\n') + '\n\nExisting references will still point to the archived sequences. Continue?');
        }
        if (!go) {
          aborted = true;
          log('Build cancelled at the confirmation: nothing was changed.', 'warn');
          setStatus('Build cancelled', 'warn');
          setProgress(0, '');
          setBusy(false);
          return null;
        }
      }

      // Incremental mode: the manifest on each built sequence records its cut
      // signature, options and source, so an unchanged character can be kept.
      if (opts.incrementalRebuild) {
        payload = payload.filter(function (entry) {
          var row = null;
          // The host sanitises the character name before building, so compare
          // the same sanitised form instead of the raw field.
          var wanted = S.sanitizeName(entry.character) || 'Character';
          validation.characters.forEach(function (c) {
            if (!row && (sameName(c.character, wanted) || sameName(c.character, entry.character))) {
              row = c;
            }
          });
          if (row && row.unchanged) {
            skippedUnchanged++;
            log(entry.character + ': cuts, settings and source are unchanged since its last build; skipped.', 'ok');
            return false;
          }
          return true;
        });
        total = payload.length;
        if (!payload.length) {
          aborted = true;
          log('Nothing to rebuild: every character matches its last build.', 'ok');
          setStatus('Nothing to rebuild', 'ok');
          setProgress(1, 'Up to date');
          setBusy(false);
          return null;
        }
        log('Incremental build: ' + skippedUnchanged + ' unchanged character(s) skipped, ' +
          payload.length + ' to rebuild.', '');
      }

      // Record what this build is about to overwrite before touching anything,
      // so "Undo last build" has an exact state to go back to.
      var journalId = null;
      var chain = host.call('beginBuild', {
        sourceSequenceId: sequenceId,
        characters: payload.map(function (entry) { return entry.character; }),
        options: opts,
        videoTrackIndex: Number($('videoTrackSelect').value || 0)
      }).then(function (journal) {
        if (journal && journal.available) {
          journalId = journal.journalId || null;
          log('Undo is ready to record changes as each character builds.', '');
        } else if (journal && journal.reason) {
          log('This build is not undoable in one step: ' + journal.reason, '');
        }
        return journal;
      }, function (err) {
        log('The build could not be recorded for undo: ' + err.message, 'warn');
        return null;
      });
      payload.forEach(function (entry, i) {
        chain = chain.then(function () {
          if (state.cancelRequested) { return; }
          setProgress(i / total, 'Building ' + entry.character + ' (' + (i + 1) + '/' + total + ')');
          setStatus('Building ' + entry.character + '\u2026');
          return host.call('buildCharacter', {
            sourceSequenceId: sequenceId,
            character: entry.character,
            cuts: entry.cuts,
            buildJournalId: journalId,
            options: opts,
            videoTrackIndex: Number($('videoTrackSelect').value || 0)
          }).then(function (res) {
            inserted += res.inserted;
            skipped += res.skipped;
            built++;
            if (res.verified === false) { unverified++; }
            log(res.character + ': ' + res.inserted + '/' + res.requestedCuts + ' clip(s) \u2192 ' +
              res.binPath + ' / ' + res.sequenceName + ' (' + TC.humanDuration(res.durationTicks) + ')' +
              (res.reused ? ' [reused]' : ''), res.skipped || !res.verified ? 'warn' : 'ok');
            if (res.verification) {
              if (res.verified) {
                log('  verified: ' + res.verification.clipCount + ' clip(s) on V1 match the plan' +
                  (res.verification.audio ? ' and A1 audio verified.' : '.'), 'ok');
              } else {
                log('  verification failed:', 'err');
                (res.verification.issues || []).forEach(function (issue) {
                  log('    ' + issue.detail, 'err', issue.index || null);
                });
              }
            }
            (res.warnings || []).forEach(function (w) { log('  ' + w, 'warn'); });
            (res.failures || []).forEach(function (f) { log('  cut #' + f.index + ': ' + f.reason, 'err', f.index); });
          }, function (err) {
            skipped += entry.cuts.length;
            log(entry.character + ' failed: ' + err.message, 'err');
          }).then(nextFrame);
        });
      });
      return chain;
    }).then(function () {
      $('btnCancelBuild').hidden = true;
      if (aborted) { return; }
      if (state.cancelRequested) {
        setProgress(0, 'Cancelled');
        setStatus('Cancelled after ' + built + ' of ' + total + ' character(s)', 'warn');
        log('Build cancelled: ' + built + '/' + total + ' character(s) built, ' + inserted +
          ' clip(s) inserted. Already-built sequences were kept.', 'warn');
        setBusy(false);
        return;
      }
      setProgress(1, 'Done');
      if (built) {
        setStatus('Built ' + built + ' sequence(s), inserted ' + inserted + ' clip(s).' +
          (unverified ? ' ' + unverified + ' failed verification.' : ''), unverified || skipped ? 'warn' : 'ok');
        log('Finished: ' + inserted + ' clip(s) inserted, ' + skipped + ' skipped' +
          (skippedUnchanged ? ', ' + skippedUnchanged + ' unchanged character(s) left as they were' : '') + '.', 'ok');
      } else {
        setStatus('Nothing was built', 'warn');
      }
      setBusy(false);
    }).catch(function (err) {
      $('btnCancelBuild').hidden = true;
      log(err.message, 'err');
      setStatus('Build failed', 'err');
      setProgress(0, '');
      setBusy(false);
    });
  }

  /* ── self-test ───────────────────────────────────────────────────────── */
  function selfTest() {
    var sequenceId = $('seqSelect').value;
    setBusy(true);
    setStatus('Running self-test\u2026');
    setProgress(0.3, 'Self-test');
    host.call('selfTest', {
      sequenceId: sequenceId,
      videoTrackIndex: Number($('videoTrackSelect').value || 0)
    }).then(function (res) {
      log('Self-test on Premiere ' + (res.app || '?') + ': ' + res.passed + ' passed, ' +
        res.failed + ' failed.', res.failed ? 'err' : 'ok');
      (res.checks || []).forEach(function (c) {
        log((c.ok ? '  \u2713 ' : '  \u2717 ') + c.name + (c.detail ? ' \u2014 ' + c.detail : ''), c.ok ? '' : 'err');
      });
      (res.warnings || []).forEach(function (w) { log('  ' + w, 'warn'); });
      if (res.markerCommentChars !== undefined) {
        log('Marker comments kept ' + res.markerCommentChars + ' characters on this build; ' +
          'the settings and history records need 16000.', res.markerCommentChars < 16000 ? 'warn' : 'ok');
      }
      setStatus(res.allPassed ? 'Self-test passed' : res.failed + ' self-test check(s) failed',
        res.allPassed ? 'ok' : 'err');
      setProgress(1, '');
      // A failed sequence refresh must not turn a passing self-test red.
      return refreshSequences().catch(function () { return null; });
    }).catch(function (err) {
      log(err.message, 'err');
      setStatus('Self-test failed', 'err');
      setProgress(0, '');
    }).then(function () { setBusy(false); });
  }

  /* ── diagnostics ─────────────────────────────────────────────────────── */
  /*
   * Bug reports about a panel that cannot be run on the developer's machine
   * arrive as prose. This gathers the versions, the scanned source, the
   * settings and the tail of the activity log into one paste.
   */
  function diagnosticsText(manifest) {
    var lines = [];
    lines.push('Character Scenepack Builder diagnostics');
    lines.push('panel: v' + PANEL_VERSION);
    lines.push('hostscript: ' + (state.hostVersion ? 'v' + state.hostVersion : 'not connected'));
    lines.push('badge: ' + $('hostBadge').textContent);
    lines.push('project: ' + (state.projectName || '(unknown)'));
    lines.push('sequence: ' + ($('seqSelect').value || 'none') + ' \u00b7 V' +
      (Number($('videoTrackSelect').value || 0) + 1));
    if (state.source) {
      lines.push('source: ' + state.source.name + ' \u00b7 ' + state.source.fps + ' fps \u00b7 ' +
        state.cuts.length + ' cuts \u00b7 detected from ' + (state.scanMode || '?'));
    } else {
      lines.push('source: not scanned');
    }
    lines.push('assigned: ' + S.assignedCount(state.assignments) + ' \u00b7 characters: ' + roster().length);
    var refPhotos = 0;
    Object.keys(references).forEach(function (k) { if (references[k] && references[k].photo) { refPhotos++; } });
    lines.push('references: ' + refPhotos + ' with photo \u00b7 ' +
      (S.referenceCount(references) - refPhotos) + ' name only \u00b7 ' +
      Math.round(S.referencesBytes(references) / 1024) + ' KB');
    lines.push('settings: ' + JSON.stringify(currentSettingsSnapshot()));
    var memory = cachedMarkerMemory($('seqSelect').value, $('markerPrefix').value);
    lines.push('marker history: ' + (memory && memory.snapshot && memory.snapshot.length
      ? memory.snapshot.length + ' marker(s) to undo' : 'none'));
    lines.push('build manifest: ' + (manifest
      ? (manifest.character || '?') + ' \u00b7 ' + (manifest.cutCount || 0) + ' cut(s) \u00b7 built ' +
        (manifest.builtAt || '?') + ' \u00b7 ' + (manifest.verified ? 'verified' : 'not verified') +
        (manifest.complete === false ? ' \u00b7 incomplete' : '')
      : 'none on the selected sequence'));
    // The manifest records why an incomplete build came out that way; printing
    // only "incomplete" left the reader to guess after the log had scrolled.
    if (manifest && manifest.problems && manifest.problems.length) {
      manifest.problems.slice(0, 10).forEach(function (problem) {
        lines.push('  build problem: ' + problem);
      });
      if (manifest.problems.length > 10) {
        lines.push('  \u2026and ' + (manifest.problems.length - 10) + ' more build problem(s)');
      }
    }
    lines.push('--- recent log ---');
    lines.push(($('logBody') ? $('logBody').textContent : '').slice(-2000));
    return lines.join('\n');
  }

  function copyText(text) {
    try {
      var area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.top = '-1000px';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      var copied = !!(document.execCommand && document.execCommand('copy'));
      document.body.removeChild(area);
      if (copied) { return true; }
    } catch (e) { /* fall through to the clipboard API */ }
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text);
        return true;
      }
    } catch (e2) { /* fall through to the log */ }
    return false;
  }

  /** The selected sequence's build manifest, or null; never rejects. */
  function readBuildManifest(sequenceId) {
    if (!sequenceId) { return Promise.resolve(null); }
    return host.call('readManifest', { sequenceId: sequenceId }).then(function (res) {
      return (res && res.manifest) ? res.manifest : null;
    }, function () { return null; });
  }

  /** Clipboard first (instant), then a file next to the project (attachable). */
  function sendDiagnostics(text) {
    var copied = copyText(text);
    if (copied) {
      log('Diagnostics copied (' + text.length + ' characters). Paste them into the report.', 'ok');
      setStatus('Diagnostics copied', 'ok');
    } else {
      log('The clipboard is not available here; the diagnostics follow.', 'warn');
      log(text, '');
      setStatus('Diagnostics written to the log', 'warn');
    }
    return host.call('writeDiagnostics', { text: text, fileName: 'SPB-diagnostics.txt' }).then(function (res) {
      if (!res || !res.path) { throw new Error('the host reported no file path'); }
      log('Also saved to ' + res.path + ' (' + res.bytes + ' characters, ' + res.where + ' folder).', 'ok');
      if (copied) { setStatus('Diagnostics copied and saved', 'ok'); }
      else { setStatus('Diagnostics saved', 'ok'); }
    }).catch(function (err) {
      log('The diagnostics file could not be written: ' + err.message, 'warn');
    });
  }

  function diagnostics() {
    readBuildManifest($('seqSelect').value).then(function (manifest) {
      sendDiagnostics(diagnosticsText(manifest));
    });
  }

  /* ── undo the last build ─────────────────────────────────────────────── */
  /*
   * The build captures the sequences it is about to touch first (host:
   * beginBuild), so a wrong roster can be reverted in one step instead of
   * through a manual trip to _Previous builds. The journal lives on the
   * sequence, so the button is still offered after a panel reload.
   */
  var buildJournal = null;

  function refreshBuildJournal() {
    var button = $('btnUndoBuild');
    if (!button) { return; }
    var sequenceId = $('seqSelect') ? $('seqSelect').value : '';
    if (!sequenceId || state.busy) {
      button.disabled = true;
      if (!sequenceId) { button.title = 'Choose a Main (Cut) sequence first'; }
      return;
    }
    host.call('readBuildJournal', { sequenceId: sequenceId }).then(function (res) {
      buildJournal = res;
      var ready = !!(res && res.available && res.entries && res.entries.length);
      button.disabled = !ready;
      button.title = ready
        ? 'Undo the last build: restore ' + res.entries.length + ' sequence(s) recorded ' +
          (res.at ? 'at ' + res.at : 'on this sequence')
        : ((res && res.reason) || 'No build has been recorded on this sequence');
    }).catch(function () {
      buildJournal = null;
      button.disabled = true;
    });
  }

  function undoLastBuild() {
    var sequenceId = $('seqSelect').value;
    if (!sequenceId) { log('Choose a Main (Cut) sequence first.', 'err'); return; }
    if (!buildJournal || !buildJournal.available || !buildJournal.entries.length) {
      log('There is no recorded build to undo on this sequence.', 'warn');
      return;
    }
    var names = buildJournal.entries.map(function (e) {
      return e.sequenceName + (e.existed ? ' (restore ' + e.clipCount + ' clip(s))' : ' (remove, it did not exist)');
    });
    if (typeof window.confirm === 'function') {
      var go = window.confirm('Put these sequences back the way they were before the last build?\n\n  \u2022 ' +
        names.join('\n  \u2022 ') + '\n\nNew sequences are deleted. Rebuilt sequences are archived and the previous sequences return to their original names. Existing references still point to the renamed sequences.');
      if (!go) { log('Undo cancelled: nothing was changed.', 'warn'); return; }
    }

    setBusy(true);
    setStatus('Undoing the last build\u2026');
    setProgress(0.4, 'Undo');
    host.call('undoBuild', { sourceSequenceId: sequenceId }).then(function (res) {
      (res.results || []).forEach(function (row) {
        log('  ' + row.character + ': ' + row.action + (row.clips ? ' (' + row.clips + ' clip(s))' : ''),
          row.ok ? 'ok' : 'err');
      });
      (res.problems || []).forEach(function (p) { log('  ' + p, 'err'); });
      (res.warnings || []).forEach(function (w) { log('  ' + w, 'warn'); });
      if (res.ok) {
        log('Undo complete: ' + res.entries + ' sequence(s) put back.', 'ok');
        setStatus('Last build undone', 'ok');
      } else {
        log('Undo finished with problems; the record was kept so it can be retried.', 'err');
        setStatus('Undo had problems', 'err');
      }
      setProgress(1, '');
      return refreshSequences();
    }).catch(function (err) {
      log(err.message, 'err');
      setStatus('Undo failed', 'err');
      setProgress(0, '');
    }).then(function () {
      setBusy(false);
      refreshBuildJournal();
    });
  }

  /* ── batch build across a bin ─────────────────────────────────────────── */
  /*
   * A bin of Main (Cut) sequences is built by replaying each sequence's own
   * `Char:` markers through the single-sequence commands: scan, plan, then one
   * buildCharacter per character. Nothing here needs a batch-aware host call.
   */
  function refreshBins() {
    var select = $('binSelect');
    if (!select) { return; }
    host.call('binSequences', {}).then(function (res) {
      var previous = select.value;
      select.innerHTML = '';
      (res.bins || []).forEach(function (bin) {
        var option = document.createElement('option');
        option.value = bin.path;
        option.textContent = bin.path + ' \u00b7 ' + bin.sequenceCount + ' sequence(s)';
        select.appendChild(option);
      });
      if (!select.options.length) {
        var empty = document.createElement('option');
        empty.value = '';
        empty.textContent = 'No bins in this project yet';
        select.appendChild(empty);
      }
      if (previous) { select.value = previous; }
      if (res.truncated) {
        log('The bin list stops ' + res.depthLimit + ' levels deep: ' + res.truncated +
          ' deeper bin(s) are not listed. Move them up a level to batch build them here.', 'warn');
      }
    }).catch(function (err) {
      log('Could not read the project bins: ' + err.message, 'warn');
    });
  }

  /** Scans one bin sequence and builds every character its markers name. */
  function buildBatchSequence(seq, index, total, vtIndex, opts, results) {
    setProgress(index / total, (index + 1) + '/' + total + ' \u00b7 ' + seq.name);
    setStatus('Batch: ' + seq.name + '\u2026');
    return host.call('scanSequence', {
      sequenceId: seq.sequenceId, mode: 'auto', videoTrackIndex: vtIndex
    }).then(function (scan) {
      var cuts = scan.cuts || [];
      var plan = S.buildPlan(cuts, S.restoreFromMarkers({}, cuts).assignments);
      if (!plan.length) {
        log(seq.name + ': no Char: markers on it; skipped.', 'warn');
        results.push({ name: seq.name, ok: true, inserted: 0, note: 'no labelled cuts' });
        return null;
      }
      return host.call('beginBuild', {
        sourceSequenceId: seq.sequenceId,
        characters: plan.map(function (p) { return p.character; }),
        options: opts,
        videoTrackIndex: vtIndex
      }).then(function (journal) {
        if (!journal.available && journal.reason) {
          log('  ' + seq.name + ': undo not available \u2014 ' + journal.reason, 'warn');
        }
        var inserted = 0, failed = 0, built = 0;
        var chain = Promise.resolve();
        plan.forEach(function (entry) {
          chain = chain.then(function () {
            if (state.cancelRequested) { return null; }
            return host.call('buildCharacter', {
              sourceSequenceId: seq.sequenceId,
              character: entry.character,
              cuts: entry.cuts,
              buildJournalId: journal.journalId || null,
              options: opts,
              videoTrackIndex: vtIndex
            }).then(function (r) {
              built++;
              inserted += r.inserted;
              if (!r.verified) { failed++; }
              log('  ' + seq.name + ' / ' + r.character + ': ' + r.inserted + '/' +
                r.requestedCuts + ' clip(s) \u2192 ' + r.sequenceName,
                (r.skipped || !r.verified) ? 'warn' : 'ok');
            }, function (err) {
              failed++;
              log('  ' + seq.name + ' / ' + entry.character + ' failed: ' + err.message, 'err');
            }).then(nextFrame);
          });
        });
        return chain.then(function () {
          results.push({ name: seq.name, ok: failed === 0, built: built, inserted: inserted, failed: failed });
        });
      });
    }, function (err) {
      results.push({ name: seq.name, ok: false, inserted: 0, error: err.message });
      log(seq.name + ': scan failed \u2014 ' + err.message, 'err');
    });
  }

  function batchBuild() {
    var binPath = $('binSelect').value;
    if (!binPath) { log('Pick a bin with Main (Cut) sequences to batch build.', 'err'); return; }
    var vtIndex = Number($('videoTrackSelect').value || 0);
    var opts = collectOptions();
    var results = [];

    state.cancelRequested = false;
    $('btnCancelBuild').hidden = false;
    $('btnCancelBuild').disabled = false;
    setBusy(true);
    setStatus('Reading the bin\u2026');
    setProgress(0.01, 'Batch');

    host.call('binSequences', { binPath: binPath }).then(function (res) {
      var seqs = (res.sequences || []).filter(function (s) { return s.clipCount > 0; });
      if (!seqs.length) {
        throw new Error('The bin "' + binPath + '" holds no sequence with clips on it.');
      }
      log('Batch: ' + seqs.length + ' sequence(s) in "' + binPath +
        '". Each is built from the Char: markers already on it.', '');

      // Each sequence's beginBuild replaces its own journal; a skipped
      // sequence keeps the journal for the build that actually made it.
      var chain = Promise.resolve();
      seqs.forEach(function (seq, i) {
        chain = chain.then(function () {
          if (state.cancelRequested) { return null; }
          return buildBatchSequence(seq, i, seqs.length, vtIndex, opts, results);
        });
      });
      return chain;
    }).then(function () {
      var ok = 0, inserted = 0;
      results.forEach(function (r) { if (r.ok) { ok++; } inserted += (r.inserted || 0); });
      log('Batch finished: ' + ok + '/' + results.length + ' sequence(s) built, ' +
        inserted + ' clip(s) inserted' + (state.cancelRequested ? ' (cancelled)' : '') + '.',
        ok === results.length ? 'ok' : 'warn');
      setStatus('Batch finished', ok === results.length ? 'ok' : 'warn');
      setProgress(1, state.cancelRequested ? 'Cancelled' : 'Done');
      return refreshSequences().catch(function () { return null; });
    }).catch(function (err) {
      log(err.message, 'err');
      setStatus('Batch failed', 'err');
      setProgress(0, '');
    }).then(function () {
      $('btnCancelBuild').hidden = true;
      setBusy(false);
    });
  }

  /* ── update check ─────────────────────────────────────────────────────── */
  /*
   * One request to the public releases API, cached for a few hours, never
   * blocking: a failure (offline, rate limit, firewall) is a log line and
   * nothing else. A pre-release is never offered, so an rc never prompts.
   */
  function readUpdateCache() {
    try {
      var raw = window.localStorage && window.localStorage.getItem(UPDATE_CACHE_KEY);
      if (!raw) { return null; }
      var parsed = JSON.parse(raw);
      return (parsed && parsed.checkedAt) ? parsed : null;
    } catch (e) { return null; }
  }

  function writeUpdateCache(info) {
    try {
      if (window.localStorage) { window.localStorage.setItem(UPDATE_CACHE_KEY, JSON.stringify(info)); }
    } catch (e) { /* storage disabled: the check simply runs again next launch */ }
  }

  function requestJson(url, timeoutMs) {
    return new Promise(function (resolve, reject) {
      if (typeof window.XMLHttpRequest !== 'function') {
        reject(new Error('this host has no XMLHttpRequest'));
        return;
      }
      var xhr = new window.XMLHttpRequest();
      var done = false;
      function finish(err, value) {
        if (done) { return; }
        done = true;
        if (err) { reject(err); } else { resolve(value); }
      }
      try {
        xhr.open('GET', url, true);
        try { xhr.setRequestHeader('Accept', 'application/vnd.github+json'); } catch (e0) { /* CSP */ }
        xhr.timeout = timeoutMs || 6000;
        xhr.onload = function () {
          if (xhr.status >= 200 && xhr.status < 300) {
            try { finish(null, JSON.parse(xhr.responseText)); }
            catch (e) { finish(new Error('unreadable response')); }
          } else {
            finish(new Error('HTTP ' + xhr.status));
          }
        };
        xhr.onerror = function () { finish(new Error('network error')); };
        xhr.ontimeout = function () { finish(new Error('timed out')); };
        xhr.send();
      } catch (e2) {
        finish(e2);
      }
    });
  }

  function openUrl(url) {
    if (!url) { return; }
    try {
      if (window.cep && window.cep.util && window.cep.util.openURLInDefaultBrowser) {
        window.cep.util.openURLInDefaultBrowser(url);
        return;
      }
    } catch (e) { /* fall through */ }
    try { window.open(url, '_blank'); } catch (e2) { log('Open ' + url + ' in a browser.', 'warn'); }
  }

  function showUpdateBanner(info) {
    var banner = $('updateBanner');
    if (!banner) { return; }
    $('updateText').textContent = 'Version ' + info.version + ' is available (this panel is v' + PANEL_VERSION + ').';
    banner.setAttribute('data-url', info.url || '');
    banner.hidden = false;
  }

  /** A dismissal belongs to one panel version and expires after a week. */
  var UPDATE_DISMISS_MS = 7 * 24 * 60 * 60 * 1000;

  function updateIsDismissed(cached) {
    if (!cached || !cached.dismissedVersion) { return false; }
    if (cached.dismissedVersion !== cached.version) { return false; }
    if (cached.dismissedPanel && cached.dismissedPanel !== PANEL_VERSION) { return false; }
    var at = Number(cached.dismissedAt) || 0;
    return at > 0 && (new Date().getTime() - at) < UPDATE_DISMISS_MS;
  }

  function dismissUpdate() {
    var cached = readUpdateCache() || {};
    cached.dismissedVersion = cached.version || '';
    cached.dismissedAt = new Date().getTime();
    cached.dismissedPanel = PANEL_VERSION;
    cached.checkedAt = cached.checkedAt || new Date().getTime();
    writeUpdateCache(cached);
    var banner = $('updateBanner');
    if (banner) { banner.hidden = true; }
  }

  function checkForUpdate() {
    var cached = readUpdateCache();
    var now = new Date().getTime();
    if (cached && (now - cached.checkedAt) < UPDATE_TTL_MS) {
      var known = cached.version && S.compareVersions(cached.version, PANEL_VERSION) > 0;
      if (known && !updateIsDismissed(cached)) { showUpdateBanner(cached); }
      return Promise.resolve(cached);
    }
    return requestJson(UPDATE_URL, 6000).then(function (release) {
      // A prerelease is for testers: never offer it as an update.
      var version = (release && release.prerelease) ? '' : String((release && release.tag_name) || '').replace(/^v/i, '');
      var info = {
        version: version,
        url: (release && release.html_url) || '',
        // Stamped after the request, not before it: a slow response must not
        // write a cache entry that is already older than its TTL.
        checkedAt: new Date().getTime(),
        dismissedVersion: (cached && cached.dismissedVersion) || '',
        dismissedAt: (cached && cached.dismissedAt) || 0,
        dismissedPanel: (cached && cached.dismissedPanel) || ''
      };
      writeUpdateCache(info);
      if (version && S.compareVersions(version, PANEL_VERSION) > 0) { showUpdateBanner(info); }
      return info;
    }).catch(function (err) {
      log('Update check skipped: ' + err.message, '');
      return null;
    });
  }

  /* ── project records ─────────────────────────────────────────────────── */
  /*
   * Three bookkeeping markers can sit on a sequence (build manifest, marker
   * history, settings). This lists them across the project and offers to drop
   * them from the scanned sequence, so invisible state stays auditable.
   */
  function projectRecords() {
    if (!state.sequences.length) { log('No sequences to inspect.', 'warn'); return; }
    setBusy(true);
    setStatus('Reading project records\u2026');
    host.call('projectRecords', {}).then(function (res) {
      log('Project records: ' + res.withRecords + ' of ' + res.sequenceCount +
        ' sequence(s) carry panel data (' + (res.totalBytes / 1024).toFixed(1) + ' KB).',
        res.withRecords ? 'ok' : '');
      res.sequences.forEach(function (row) {
        if (!row.hasManifest && !row.hasMarkerMemory && !row.hasSettings) { return; }
        var bits = [];
        if (row.hasManifest) { bits.push('manifest'); }
        if (row.hasMarkerMemory) { bits.push('marker history'); }
        if (row.hasSettings) { bits.push('settings'); }
        log('  ' + row.name + ': ' + bits.join(', ') + ' \u00b7 ' + row.recordsBytes + ' B' +
          (row.error ? ' \u00b7 ' + row.error : ''), row.error ? 'warn' : '');
      });

      var sequenceId = $('seqSelect').value;
      var row = null;
      if (sequenceId) {
        res.sequences.forEach(function (r) { if (r.sequenceId === sequenceId) { row = r; } });
      }
      if (!row || (!row.hasManifest && !row.hasMarkerMemory && !row.hasSettings)) {
        setBusy(false);
        setStatus('Records listed', 'ok');
        return;
      }
      var go = typeof window.confirm === 'function'
        ? window.confirm('Delete the stored settings and marker history for "' + row.name + '"?\n\n' +
          'The markers on the timeline and the build manifest are not touched.')
        : false;
      if (!go) {
        setBusy(false);
        setStatus('Records listed', 'ok');
        return;
      }
      return host.call('clearRecords', { sequenceId: sequenceId, scope: 'panel' }).then(function (cleared) {
        setCachedMarkerMemory(sequenceId, $('markerPrefix').value, null);
        lastSettingsJson = '';
        lastSettingsSequenceId = '';
        log('Removed ' + (cleared.removed.length ? cleared.removed.join(', ') : 'nothing') +
          ' from "' + row.name + '".', 'ok');
        setStatus('Records cleared', 'ok');
        updateMarkerUndoButton();
      });
    }).catch(function (err) {
      log(err.message, 'err');
      setStatus('Could not read the project records', 'err');
    }).then(function () { setBusy(false); });
  }

  /* ── marker write-back ───────────────────────────────────────────────── */
  /* The previous names and the undo snapshot live on the Main (Cut) as an
     `SPB markers` marker (JSON in its comments), so they survive a panel
     reload and a project opened on another machine. This cache only saves a
     host round-trip when the button is repainted. */
  var markerMemoryCache = {};

  function markerMemoryKey(sequenceId, prefix) {
    return String(sequenceId || '') + '|' + String(prefix == null ? '' : prefix);
  }

  function cachedMarkerMemory(sequenceId, prefix) {
    if (!sequenceId) { return null; }
    return markerMemoryCache[markerMemoryKey(sequenceId, prefix)] || null;
  }

  /**
   * The cache only saves a host round trip, but a long session over many
   * sequences would grow it for ever. Keep the last few, oldest out first.
   */
  var MARKER_MEMORY_CACHE_LIMIT = 8;

  function setCachedMarkerMemory(sequenceId, prefix, memory) {
    var key = markerMemoryKey(sequenceId, prefix);
    // Re-insert so the key moves to the end: Object.keys() is insertion order,
    // so the first key is the least recently used one.
    delete markerMemoryCache[key];
    if (!memory) { return; }
    markerMemoryCache[key] = memory;
    var keys = Object.keys(markerMemoryCache);
    while (keys.length > MARKER_MEMORY_CACHE_LIMIT) {
      delete markerMemoryCache[keys.shift()];
    }
  }

  function loadMarkerMemory(sequenceId, prefix) {
    if (!sequenceId) {
      updateMarkerUndoButton();
      return Promise.resolve(null);
    }
    return host.call('readMarkerMemory', { sequenceId: sequenceId, prefix: prefix })
      .then(function (res) {
        setCachedMarkerMemory(sequenceId, prefix, (res && res.memory) ? res.memory : null);
        updateMarkerUndoButton();
        return (res && res.memory) ? res.memory : null;
      })
      .catch(function () {
        // Undo being unavailable must never block a write.
        updateMarkerUndoButton();
        return null;
      });
  }

  function updateMarkerUndoButton() {
    var button = $('btnUndoMarkers');
    if (!button) { return; }
    var sequenceId = $('seqSelect').value;
    var memory = cachedMarkerMemory(sequenceId, $('markerPrefix').value);
    var ready = !!(memory && memory.snapshot && memory.snapshot.length && memory.snapshotComplete !== false);
    button.disabled = state.busy || !ready;
    button.title = ready
      ? 'Restore ' + memory.snapshot.length + ' marker(s) as they were before the last write'
      : (memory && memory.snapshotComplete === false
        ? 'Undo is unavailable: the snapshot was too large to store safely. The markers themselves are unchanged.'
        : 'Nothing to undo yet: write markers first');
  }

  function markerPayload() {
    return state.cuts.map(function (cut) {
      return {
        index: cut.index,
        start: cut.start,
        end: cut.end,
        clipName: cut.clipName,
        characters: (state.assignments[cut.index] || []).slice()
      };
    });
  }

  function writeMarkers() {
    if (!state.cuts.length) {
      log('Scan the Main (Cut) first: there is nothing to mark yet.', 'err');
      return;
    }
    var sequenceId = $('seqSelect').value;
    if (!sequenceId) { log('Choose a Main (Cut) sequence first.', 'err'); return; }
    if (!S.assignedCount(state.assignments)) {
      log('Assign at least one character before writing markers.', 'err');
      return;
    }

    setBusy(true);
    setStatus('Writing markers…');
    setProgress(0.4, 'Writing markers');
    var prefix = $('markerPrefix').value;
    // Refresh the stored memory first: the round-trip is cheap and it is what
    // tells this write whether a marker was renamed by hand since the last one.
    loadMarkerMemory(sequenceId, prefix).then(function () {
      var memory = cachedMarkerMemory(sequenceId, prefix);
      var payload = markerPayload();
      var total = payload.length;
      var chunked = total > MARKER_CHUNK;
      var index = 0;
      var startedMs = new Date().getTime();
      var sums = { written: 0, updated: 0, unchanged: 0, cleared: 0, unlabelled: 0, kept: 0, durationMs: 0 };
      var warnings = [], conflicts = [], failures = [];
      var last = null;

      function merge(res) {
        Object.keys(sums).forEach(function (k) { sums[k] += (res[k] || 0); });
        (res.warnings || []).forEach(function (w) { if (warnings.indexOf(w) < 0) { warnings.push(w); } });
        (res.conflicts || []).forEach(function (c) { conflicts.push(c); });
        (res.failures || []).forEach(function (f) { failures.push(f); });
        return res;
      }

      // One host call per chunk: ExtendScript cannot be interrupted, but
      // between calls the panel repaints the progress bar and stays alive.
      function step() {
        var chunkArgs = {
          sequenceId: sequenceId,
          prefix: prefix,
          mode: 'sync',
          clearUnassigned: true,
          markUnlabelled: true,
          previous: (memory && memory.previous) ? memory.previous : [],
          cuts: chunked ? payload.slice(index, index + MARKER_CHUNK) : payload
        };
        if (chunked) { chunkArgs.chunk = { start: index, count: MARKER_CHUNK, total: total }; }
        return host.call('writeMarkers', chunkArgs).then(function (res) {
          last = merge(res);
          if (!chunked) { return res; }
          index = (res.chunk && res.chunk.next !== undefined) ? res.chunk.next : total;
          setProgress(0.4 + 0.55 * (Math.min(index, total) / Math.max(1, total)),
            'Writing markers ' + Math.min(index, total) + '/' + total);
          if (res.chunk && !res.chunk.done) { return nextFrame().then(step); }
          return res;
        });
      }

      return step().then(function (finalRes) {
        return {
          sequenceName: finalRes.sequenceName,
          prefix: finalRes.prefix,
          written: sums.written,
          updated: sums.updated,
          unchanged: sums.unchanged,
          cleared: sums.cleared,
          unlabelled: sums.unlabelled,
          kept: sums.kept,
          conflicts: conflicts,
          failures: failures,
          warnings: warnings,
          totalMarkers: last ? last.totalMarkers : 0,
          snapshot: last ? last.snapshot : [],
          previous: last ? last.previous : [],
          memorySaved: last ? last.memorySaved : false,
          memoryTruncated: last ? last.memoryTruncated : { previous: 0, snapshot: 0 },
          // Host-reported time (what Premiere blocked for), not wall clock.
          durationMs: sums.durationMs,
          wallMs: new Date().getTime() - startedMs,
          chunks: chunked ? Math.ceil(total / MARKER_CHUNK) : 1,
          requested: total
        };
      });
    }).then(function (res) {
      log('Markers on "' + res.sequenceName + '": ' + res.written + ' written, ' + res.updated +
        ' updated, ' + res.unchanged + ' already current, ' + res.cleared + ' cleared, ' +
        (res.unlabelled || 0) + ' unlabelled · ' + res.totalMarkers + ' marker(s) on the sequence.',
        res.failures.length ? 'warn' : 'ok');
      if (res.durationMs > 1000) {
        log('  The write took ' + (res.durationMs / 1000).toFixed(1) + 's across ' + res.chunks +
          ' host call(s), ' + Math.round(res.durationMs / Math.max(1, res.requested)) +
          ' ms per cut.', res.durationMs > 5000 ? 'warn' : '');
      }
      if (res.kept) {
        log('  ' + res.kept + ' marker(s) were edited by hand since the last write and were left alone.', 'warn');
      }
      (res.conflicts || []).forEach(function (c) {
        log('  cut #' + c.index + ': kept "' + c.currentName + '" instead of "' + c.wanted + '".', 'warn');
      });
      var truncated = res.memoryTruncated || { previous: 0, snapshot: 0 };
      setCachedMarkerMemory(sequenceId, prefix, {
        previous: res.previous || [],
        // Mirror what was actually stored: a snapshot too large to store is
        // not offered as an undo, even in this session, so the panel and the
        // sequence never disagree about what can be restored.
        snapshot: truncated.snapshot ? [] : (res.snapshot || []),
        snapshotComplete: !truncated.snapshot,
        truncated: truncated,
        savedAt: new Date().toISOString()
      });
      updateMarkerUndoButton();
      if (res.memorySaved === false) {
        log('  The write could not be recorded on the sequence: Undo marker write and hand-edit detection ' +
          'will be gone after a panel reload.', 'warn');
      }
      (res.warnings || []).forEach(function (w) { log('  ' + w, 'warn'); });
      (res.failures || []).forEach(function (f) { log('  cut #' + f.index + ': ' + f.reason, 'err'); });
      setStatus('Markers written', 'ok');
      setProgress(1, '');
      return nextFrame();
    }).catch(function (err) {
      log(err.message, 'err');
      setStatus('Marker write failed', 'err');
      setProgress(0, '');
    }).then(function () { setBusy(false); });
  }

  function forgetMarkerMemory() {
    var sequenceId = $('seqSelect').value;
    var prefix = $('markerPrefix').value;
    if (!sequenceId) { log('Choose a Main (Cut) sequence first.', 'err'); return; }
    setBusy(true);
    host.call('clearMarkerMemory', { sequenceId: sequenceId, prefix: prefix }).then(function (res) {
      setCachedMarkerMemory(sequenceId, prefix, null);
      log(res && res.cleared
        ? 'Cleared the stored marker history for "' + res.prefix + '". Hand-edit detection restarts with the next write.'
        : 'There was no stored marker history for this sequence and prefix.', 'ok');
      setStatus(res && res.cleared ? 'Marker history cleared' : 'Nothing to clear', 'ok');
    }).catch(function (err) {
      log(err.message, 'err');
      setStatus('Could not clear the marker history', 'err');
    }).then(function () {
      setBusy(false);
      updateMarkerUndoButton();
    });
  }

  function undoMarkerWrite() {
    var sequenceId = $('seqSelect').value;
    var prefix = $('markerPrefix').value;
    if (!sequenceId) { log('Choose a Main (Cut) sequence first.', 'err'); return; }
    var memory = cachedMarkerMemory(sequenceId, prefix);
    if (!memory || !memory.snapshot) {
      log('There is no marker write to undo for this sequence and prefix.', 'warn');
      return;
    }
    if (memory.snapshotComplete === false) {
      log('Undo is not available for this write: the snapshot was too large to store on the sequence. ' +
        'The markers were not changed by this panel since then.', 'warn');
      return;
    }
    setBusy(true);
    setStatus('Restoring markers…');
    host.call('restoreMarkers', {
      sequenceId: sequenceId,
      prefix: prefix,
      markers: memory.snapshot
    }).then(function (res) {
      log('Restored ' + res.restored + ' marker(s); ' + res.removed + ' newer marker(s) were removed.',
        res.failures.length ? 'warn' : 'ok');
      (res.warnings || []).forEach(function (w) { log('  ' + w, 'warn'); });
      setCachedMarkerMemory(sequenceId, prefix, null);
      setStatus('Markers restored', 'ok');
      setProgress(1, '');
    }).catch(function (err) {
      log(err.message, 'err');
      setStatus('Marker undo failed', 'err');
    }).then(function () {
      setBusy(false);
      updateMarkerUndoButton();
    });
  }

  function clearMarkers() {
    var sequenceId = $('seqSelect').value;
    if (!sequenceId) { log('Choose a Main (Cut) sequence first.', 'err'); return; }
    setBusy(true);
    setStatus('Clearing markers…');
    setProgress(0.4, 'Clearing markers');
    host.call('clearMarkers', {
      sequenceId: sequenceId,
      prefix: $('markerPrefix').value
    }).then(function (res) {
      log('Removed ' + res.removed + ' of ' + res.found + ' marker(s) starting with "' + res.prefix +
        '" · ' + res.totalMarkers + ' marker(s) left.', res.refused ? 'warn' : 'ok');
      (res.warnings || []).forEach(function (w) { log('  ' + w, 'warn'); });
      setStatus(res.removed ? 'Markers cleared' : 'No markers matched', res.refused ? 'warn' : 'ok');
      setProgress(1, '');
      return nextFrame();
    }).catch(function (err) {
      log(err.message, 'err');
      setStatus('Clear failed', 'err');
      setProgress(0, '');
    }).then(function () { setBusy(false); });
  }

  /* ── import / export ─────────────────────────────────────────────────── */
  function cepFs() { return window.cep && window.cep.fs ? window.cep.fs : null; }

  function saveText(defaultName, text, ext) {
    var fs = cepFs();
    if (!fs) {
      log('File dialogs are not available in this host build. The payload is printed below instead.', 'warn');
      log(text, '');
      return;
    }
    var res = fs.showSaveDialog('Export ' + defaultName, defaultName, [ext]);
    if (!res || res.err !== 0 || !res.data) {
      if (res && res.err) { log('Export cancelled or failed (code ' + res.err + ').', 'warn'); }
      return;
    }
    var write = fs.writeFile(res.data, text, 'UTF-8');
    if (write && write.err === 0) { log('Exported ' + res.data, 'ok'); }
    else { log('Could not write ' + res.data, 'err'); }
  }

  function exportJson() {
    var payload = {
      schema: 'character-scenepacks/assignments',
      version: 1,
      exportedAt: new Date().toISOString(),
      source: state.source ? {
        sequenceId: state.source.sequenceId,
        sequenceName: state.source.name,
        fps: state.source.fps,
        mode: state.scanMode
      } : null,
      options: collectOptions(),
      characters: roster(),
      cuts: state.cuts.map(function (cut) {
        return {
          index: cut.index,
          startTicks: cut.start,
          endTicks: cut.end,
          start_tc: TC.ticksToTimecode(cut.start, fps()),
          end_tc: TC.ticksToTimecode(cut.end, fps()),
          clipName: cut.clipName,
          characters: (state.assignments[cut.index] || []).slice()
        };
      })
    };
    saveText('scenepack-assignments.json', JSON.stringify(payload, null, 2), 'json');
  }

  function csvCell(value) {
    var s = String(value == null ? '' : value);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  function buildCsv() {
    var lines = ['index,start_tc,end_tc,start_ticks,clip_name,characters'];
    state.cuts.forEach(function (cut) {
      lines.push([
        cut.index,
        TC.ticksToTimecode(cut.start, fps()),
        TC.ticksToTimecode(cut.end, fps()),
        cut.start,
        csvCell(cut.clipName),
        csvCell((state.assignments[cut.index] || []).join('|'))
      ].join(','));
    });
    return lines.join('\n');
  }

  function exportCsv() {
    if (!state.cuts.length) { log('Scan a sequence before exporting.', 'err'); return; }
    saveText('scenepack-assignments.csv', buildCsv(), 'csv');
  }

  /**
   * Final Cut Pro XML of the scanned sequence, written by Premiere itself so
   * the timeline can be opened in Resolve/FCP without rebuilding by hand.
   */
  function exportXml() {
    var sequenceId = $('seqSelect').value;
    if (!sequenceId) { log('Choose a Main (Cut) sequence first.', 'err'); return; }
    var fs = cepFs();
    if (!fs) {
      log('File dialogs are not available in this host build, so the XML export needs a path from Premiere.', 'err');
      return;
    }
    var base = state.source ? state.source.name : 'sequence';
    var dialog = fs.showSaveDialog('Export Final Cut Pro XML', base + '.xml', ['xml']);
    if (!dialog || dialog.err !== 0 || !dialog.data) {
      if (dialog && dialog.err) { log('XML export cancelled or failed (code ' + dialog.err + ').', 'warn'); }
      return;
    }
    setBusy(true);
    setStatus('Exporting Final Cut Pro XML…');
    host.call('exportXml', { sequenceId: sequenceId, path: dialog.data }).then(function (res) {
      log('Exported "' + (res.sequenceName || base) + '" to ' + res.path, 'ok');
      // The export call itself reports nothing, so say so when the file is
      // missing or empty instead of claiming a success we did not see.
      if (res.file && res.file.exists === false) {
        log('Premiere reported the export but no file was written to ' + res.path + '.', 'err');
        setStatus('XML export wrote no file', 'err');
        return;
      }
      if (res.file && res.file.bytes === 0) {
        log('The exported file is empty: ' + res.path, 'warn');
        setStatus('XML export is empty', 'warn');
        return;
      }
      setStatus('XML exported', 'ok');
    }).catch(function (err) {
      log(err.message, 'err');
      setStatus('XML export failed', 'err');
    }).then(function () { setBusy(false); });
  }

  /**
   * The exact build plan (sequence names, insert times, media ranges) exported
   * as CSV before anything is created. Built by the host, so the names and
   * positions in the file are the ones the build would really use.
   */
  function planCsv(res) {
    var lines = ['character,sequence_name,bin,status,index,clip_name,start_tc,end_tc,insert_tc,in_frame,out_frame,duration_frames,reason'];
    var frame = Math.max(1, TC.frameTicks(fps()));
    var rows = 0;
    var skipped = 0;
    (res.characters || []).forEach(function (entry) {
      (entry.cuts || []).forEach(function (cut) {
        lines.push([
          csvCell(entry.character), csvCell(entry.sequenceName), csvCell(entry.binPath), 'insert',
          cut.index, csvCell(cut.clipName), cut.startTc, cut.endTc, cut.insertTc,
          cut.inFrame, cut.outFrame, Math.round(cut.durationTicks / frame), ''
        ].join(','));
        rows++;
      });
      // A dry run that silently omits the cuts it cannot insert looks complete
      // when it is not, so skipped cuts are rows of their own.
      (entry.skipped || []).forEach(function (cut) {
        lines.push([
          csvCell(entry.character), csvCell(entry.sequenceName), csvCell(entry.binPath), 'skipped',
          cut.index, csvCell(cut.clipName), cut.startTc || '', '', '', '', '', '', csvCell(cut.reason)
        ].join(','));
        rows++;
        skipped++;
      });
    });
    return { text: lines.join('\n'), rows: rows, skipped: skipped };
  }

  function exportPlan() {
    var payload = planPayload();
    if (!payload.length) { log('Nothing to plan: no cut has a character yet.', 'err'); return; }
    var sequenceId = $('seqSelect').value;
    if (!sequenceId) { log('Choose a Main (Cut) sequence first.', 'err'); return; }
    if (reportNameProblems('export the plan', payload)) { return; }
    setBusy(true);
    setStatus('Building the plan\u2026');
    host.call('previewPlan', {
      sourceSequenceId: sequenceId,
      characters: payload,
      options: collectOptions(),
      videoTrackIndex: Number($('videoTrackSelect').value || 0)
    }).then(function (res) {
      var csv = planCsv(res);
      if (!csv.rows) {
        log('The plan has no insertable cut: every source clip failed validation.', 'err');
        setStatus('The plan is empty', 'err');
        return;
      }
      saveText('scenepack-plan.csv', csv.text, 'csv');
      log('Plan: ' + res.characters.length + ' character(s), ' + (csv.rows - csv.skipped) +
        ' clip(s) to insert' + (csv.skipped ? ', ' + csv.skipped + ' skipped' : '') + ', ' +
        TC.humanDuration(res.totalDurationTicks) + ' of timeline. Nothing was created.', 'ok');
      // The preflight part: what a build would replace, skip or collide with.
      if (res.willClear) {
        log('  Reuse & rebuild would empty ' + res.willClear + ' existing sequence(s) holding ' +
          res.clearClips + ' clip(s).', 'warn');
      }
      (res.characters || []).forEach(function (entry) {
        if (entry.exists && !entry.unchanged) {
          log('  ' + entry.character + ': would replace "' + entry.sequenceName + '" (' +
            entry.existingClips + ' clip(s)).', 'warn');
        }
        if (entry.unchanged) {
          log('  ' + entry.character + ': unchanged since its last build; an incremental build would skip it.', '');
        }
        (entry.binNameCollisions || []).forEach(function (name) {
          log('  ' + entry.character + ': bin "' + name + '" differs only in case from the target bin.', 'warn');
        });
        (entry.skipped || []).forEach(function (f) {
          log('  ' + entry.character + ' \u00b7 cut #' + f.index + ': ' + f.reason, 'err', f.index);
        });
      });
      setStatus('Plan exported', 'ok');
    }).catch(function (err) {
      log(err.message, 'err');
      setStatus('Plan export failed', 'err');
    }).then(function () { setBusy(false); });
  }

  function parseCsv(text) {
    var rows = [], row = [], field = '', inQuotes = false, i, ch;
    for (i = 0; i < text.length; i++) {
      ch = text.charAt(i);
      if (inQuotes) {
        if (ch === '"') {
          if (text.charAt(i + 1) === '"') { field += '"'; i++; }
          else { inQuotes = false; }
        } else { field += ch; }
      } else if (ch === '"') { inQuotes = true; }
      else if (ch === ',') { row.push(field); field = ''; }
      else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
      else if (ch !== '\r') { field += ch; }
    }
    if (field.length || row.length) { row.push(field); rows.push(row); }
    if (rows.length < 2) { return []; }

    var header = rows[0].map(function (h) { return h.trim().toLowerCase(); });
    var out = [];
    for (i = 1; i < rows.length; i++) {
      if (!rows[i].length || (rows[i].length === 1 && !rows[i][0])) { continue; }
      var obj = {};
      header.forEach(function (key, j) { obj[key] = rows[i][j] == null ? '' : rows[i][j]; });
      out.push(obj);
    }
    return out;
  }

  function splitCharacters(value) {
    if (Array.isArray(value)) { return value; }
    return String(value == null ? '' : value).split(/[|,;]/);
  }

  function applyImport(text, sourcePath) {
    var trimmed = String(text).replace(/^\uFEFF/, '').trim();
    var rows = [];
    if (trimmed.charAt(0) === '{') {
      var payload;
      try { payload = JSON.parse(trimmed); }
      catch (e) { log('JSON could not be parsed: ' + e.message, 'err'); return; }
      if (!payload || typeof payload !== 'object') { log('No cut rows found in ' + sourcePath, 'err'); return; }
      rows = Array.isArray(payload.cuts) ? payload.cuts
        : (Array.isArray(payload.rows) ? payload.rows : []);
      if (!rows.length && payload.assignments && typeof payload.assignments === 'object') {
        rows = Object.keys(payload.assignments).map(function (index) {
          return { index: Number(index), characters: payload.assignments[index] };
        });
      }
      if (Array.isArray(payload.characters)) {
        payload.characters.forEach(addCharacter);
      }
    } else {
      rows = parseCsv(trimmed);
    }
    if (!rows.length) { log('No cut rows found in ' + sourcePath, 'err'); return; }
    if (!state.cuts.length) {
      log('Scan the Main (Cut) sequence first so imported rows can be matched to cuts.', 'err');
      return;
    }

    var frame = Math.max(1, TC.frameTicks(fps()));
    var byStart = {};
    var byIndex = {};
    state.cuts.forEach(function (cut) {
      byStart[Math.round(cut.start / frame)] = cut;
      byIndex[cut.index] = cut;
    });

    // Match by tick position within ±1 frame (the documented import contract),
    // not only on an exact frame-boundary bucket.
    function cutNear(ticks) {
      var key = Math.round(ticks / frame);
      var best = null, bestDelta = Infinity;
      [key - 1, key, key + 1].forEach(function (k) {
        var cut = byStart[k];
        if (!cut) { return; }
        var delta = Math.abs(cut.start - ticks);
        if (delta < bestDelta) { best = cut; bestDelta = delta; }
      });
      return (best && bestDelta <= frame) ? best : null;
    }

    pushHistory('import');
    // Rows in the file win for the cuts they name; cuts the file does not
    // mention keep their labels, so importing a single-character sheet no
    // longer wipes everyone else's work.
    var imported = cloneAssignments(state.assignments);
    var applied = 0;
    var clearedRows = 0;
    var unmatched = 0;

    rows.forEach(function (row) {
      var hasCharactersField = row.characters !== undefined || row.character !== undefined ||
        row.characters_list !== undefined;
      var names = splitCharacters(row.characters !== undefined ? row.characters
        : (row.character !== undefined ? row.character : row.characters_list))
        .map(function (n) { return S.sanitizeName(n); })
        .filter(function (n) { return !!n; });

      // A tick position of 0 is valid (the first cut), so test presence
      // explicitly instead of relying on truthiness.
      var rawTicks = row.startTicks;
      if (rawTicks === undefined || rawTicks === null || rawTicks === '') { rawTicks = row.start_ticks; }
      if (rawTicks === undefined || rawTicks === null || rawTicks === '') { rawTicks = row.startticks; }
      var ticks = Number(rawTicks);
      var hasTicks = rawTicks !== undefined && rawTicks !== null && rawTicks !== '' && isFinite(ticks);
      if (!hasTicks && row.start_tc) {
        ticks = TC.timecodeToTicks(row.start_tc, fps());
        hasTicks = ticks >= 0;
      }
      var target = hasTicks ? cutNear(ticks) : null;
      if (!target) { target = byIndex[Number(row.index || row.cut_index || 0)] || null; }
      if (!target) { unmatched++; return; }
      if (!names.length) {
        // An export writes an empty list for an unassigned cut, so importing
        // that row back clears it. A row without any character field at all
        // says nothing about the cut and is left as it is.
        if (hasCharactersField) {
          imported[target.index] = [];
          clearedRows++;
          applied++;
        }
        return;
      }
      imported[target.index] = names;
      applied++;
    });

    if (!applied) {
      // Import replaces the map; never wipe existing work when every row
      // belongs to another sequence / a stale scan.
      log('No row in ' + sourcePath + ' matched the current scan' +
        (unmatched ? ' (' + unmatched + ' unmatched)' : '') + '; assignments left unchanged.', 'warn');
      return;
    }

    state.assignments = imported;
    saveSettings();
    var badNames = S.characterNameIssues(
      Object.keys(imported).reduce(function (all, key) { return all.concat(imported[key] || []); }, [])
    );
    var reported = {};
    badNames.forEach(function (p) {
      var key = p.name + '|' + p.issue;
      if (reported[key]) { return; }
      reported[key] = true;
      log('Imported name "' + p.name + '" ' + p.issue + '; fix it before building.', 'warn');
    });
    renderAll();
    log('Imported assignments for ' + applied + ' cut(s) from ' + sourcePath +
      (clearedRows ? ' \u00b7 ' + clearedRows + ' cut(s) cleared by an empty row' : '') +
      (unmatched ? ' \u00b7 ' + unmatched + ' row(s) matched no scanned cut' : ''), 'ok');
  }

  function importFile() {
    var fs = cepFs();
    if (!fs) { log('File dialogs are not available in this host build.', 'err'); return; }
    var res = fs.showOpenDialog(false, false, 'Import assignments (JSON or CSV)', '', ['json', 'csv']);
    if (!res || res.err !== 0 || !res.data || !res.data.length) { return; }
    var path = res.data[0];
    var read = fs.readFile(path, 'UTF-8');
    if (!read || read.err !== 0) { log('Could not read ' + path, 'err'); return; }
    applyImport(read.data, path);
  }

  /* ── wiring ──────────────────────────────────────────────────────────── */
  function wireEvents() {
    on($('btnReloadHost'), 'click', function () {
      setStatus('Reloading host script\u2026');
      host.boot(true).then(function (version) {
        state.hostVersion = String(version);
        $('hostBadge').textContent = 'Premiere Pro \u00b7 hostscript v' + version;
        var notice = $('skewWarning');
        if (state.hostVersion === PANEL_VERSION) {
          if (notice) { notice.hidden = true; notice.textContent = ''; }
        } else {
          warnVersionSkew(state.hostVersion);
        }
        log('hostscript.jsx reloaded (v' + version + ').', 'ok');
        setStatus('Host reloaded', 'ok');
        return refreshSequences();
      }).catch(function (err) {
        log(err.message, 'err');
        setStatus('Reload failed', 'err');
      });
    });

    on($('btnRefreshSeqs'), 'click', function () { refreshSequences(); });

    on($('btnUseActive'), 'click', function () {
      if (!state.activeSequenceId) { log('No sequence is open in the Timeline.', 'warn'); return; }
      $('seqSelect').value = state.activeSequenceId;
      renderTrackSelect();
      log('Using the active sequence.', '');
    });

    on($('seqSelect'), 'change', function () { renderTrackSelect(); });
    on($('btnScan'), 'click', scan);

    on($('cutFilter'), 'input', function (ev) {
      state.filter = ev.target.value;
      state.rowLimit = ROW_PAGE;
      renderTable();
    });

    on($('assignFilter'), 'change', function (ev) {
      state.assignFilter = ev.target.value;
      state.rowLimit = ROW_PAGE;
      renderTable();
      renderReviewMeta();
    });

    on($('reviewCharacter'), 'change', function (ev) { setReviewCharacter(ev.target.value); });
    on($('btnReviewPrev'), 'click', function () { focusStep(-1); });
    on($('btnReviewNext'), 'click', function () { focusStep(1); });

    on($('btnSelectAll'), 'click', function () {
      visibleCuts().forEach(function (cut) { state.selected[cut.index] = true; });
      renderTable();
    });

    on($('btnSelectNone'), 'click', function () {
      state.selected = {};
      renderTable();
    });

    on($('btnInvert'), 'click', function () {
      var next = {};
      visibleCuts().forEach(function (cut) {
        if (!state.selected[cut.index]) { next[cut.index] = true; }
      });
      state.selected = next;
      renderTable();
    });

    on($('btnMore'), 'click', function () {
      state.rowLimit += ROW_PAGE;
      renderTable();
    });

    // Keyboard-first labelling: arrows/J/K move the cursor, 1–9 assign the
    // matching roster character, Space jumps to the next unlabelled cut.
    document.addEventListener('keydown', handleLabelKey);

    on($('btnBulkAssign'), 'click', function () { bulkAssign(true); });
    on($('btnBulkClear'), 'click', function () { bulkAssign(false); });
    on($('btnAssignSelection'), 'click', assignTimelineSelection);
    on($('bulkChar'), 'keydown', function (ev) {
      if (ev.key === 'Enter') { bulkAssign(true); }
    });

    on($('cutTable'), 'click', function (ev) {
      var row = ev.target.closest ? ev.target.closest('.cut-row') : null;
      if (!row) { return; }
      var index = Number(row.getAttribute('data-index'));
      var action = ev.target.getAttribute ? ev.target.getAttribute('data-act') : null;
      if (action === 'unassign') {
        ev.stopPropagation();
        var character = ev.target.getAttribute('data-character');
        setAssignments(index, (state.assignments[index] || []).filter(function (n) { return n !== character; }));
        return;
      }
      if (ev.target.tagName === 'INPUT') { return; }
      state.focused = index;
      setSelected(index, !state.selected[index]);
      syncPlayhead(index);
    });

    on($('cutTable'), 'change', function (ev) {
      var action = ev.target.getAttribute ? ev.target.getAttribute('data-act') : null;
      if (action !== 'select') { return; }
      var row = ev.target.closest('.cut-row');
      if (!row) { return; }
      setSelected(Number(row.getAttribute('data-index')), ev.target.checked);
    });

    on($('btnAddChar'), 'click', function () {
      addCharacter($('charInput').value);
      $('charInput').value = '';
    });

    on($('charInput'), 'keydown', function (ev) {
      if (ev.key === 'Enter') {
        addCharacter($('charInput').value);
        $('charInput').value = '';
      }
    });

    on($('btnRefPhoto'), 'click', function () { chooseReferencePhoto(); });
    on($('btnRefSave'), 'click', saveReference);
    on($('btnRefRename'), 'click', renameReferenceCharacter);
    on($('btnRefClear'), 'click', clearReferencePhoto);
    on($('refName'), 'input', renderReferenceEditor);
    on($('charRoster'), 'click', function (ev) {
      if (ev.target && ev.target.tagName === 'BUTTON') { return; }
      var chip = ev.target && ev.target.closest ? ev.target.closest('.chip[data-character]') : null;
      if (!chip) { return; }
      selectReference(chip.getAttribute('data-character'));
    });

    // Settings are committed on change/blur, not on every keystroke: each
    // write touches the project's marker comments, which is not free.
    ['rootBinName', 'namePattern', 'perCharBin', 'existingPolicy', 'keepPreviousBuild',
      'incrementalRebuild', 'audioMode',
      'handlesEnabled', 'handleFrames', 'handlesSceneSafe', 'detectMode'].forEach(function (id) {
      on($(id), 'change', function () {
        if (id === 'handlesEnabled') {
          $('handleFrames').disabled = !$('handlesEnabled').checked;
          $('handlesSceneSafe').disabled = !$('handlesEnabled').checked;
        }
        if (id === 'handlesEnabled' || id === 'handlesSceneSafe') {
          $('handleNote').textContent = !$('handlesEnabled').checked
            ? 'Handles are off: cuts are inserted exactly as detected on V1.'
            : ($('handlesSceneSafe').checked
              ? 'Handles stop at the media bounds and at the neighbouring cut: no frames from the next shot.'
              : 'Handles stop at the media bounds only: they may include frames from the neighbouring shot.');
        }
        persist();
        renderPatternPreview();
      });
    });

    // Live preview while typing, without writing anything to the project.
    ['rootBinName', 'namePattern', 'handleFrames'].forEach(function (id) {
      on($(id), 'input', function () { renderPatternPreview(); });
    });

    on($('markerPrefix'), 'change', persist);

    on($('placementContiguous'), 'change', persist);
    on($('placementTimecode'), 'change', persist);

    on($('btnValidate'), 'click', function () { validate(); });
    on($('btnBuild'), 'click', build);
    on($('btnSelfTest'), 'click', selfTest);
    on($('btnUndoBuild'), 'click', undoLastBuild);
    on($('btnBatchBuild'), 'click', batchBuild);
    on($('btnRefreshBins'), 'click', refreshBins);
    on($('btnUpdateGet'), 'click', function () {
      var banner = $('updateBanner');
      openUrl(banner ? banner.getAttribute('data-url') : '');
    });
    on($('btnUpdateDismiss'), 'click', dismissUpdate);
    var cutsBox = $('cutTable') ? $('cutTable').parentNode : null;
    if (cutsBox) { cutsBox.addEventListener('scroll', onCutScroll); }
    on($('btnUndo'), 'click', undo);
    on($('btnRedo'), 'click', redo);

    on($('btnCancelBuild'), 'click', function () {
      if (!state.busy) { return; }
      state.cancelRequested = true;
      $('btnCancelBuild').disabled = true;
      setStatus('Cancelling after the current character\u2026', 'warn');
      log('Cancelling: the character being built finishes first (ExtendScript cannot be interrupted mid-call).', 'warn');
    });

    document.addEventListener('keydown', function (ev) {
      var mod = ev.metaKey || ev.ctrlKey;
      if (!mod) { return; }
      var key = String(ev.key || '').toLowerCase();
      if (key !== 'z') { return; }
      var tag = ev.target && ev.target.tagName ? ev.target.tagName : '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') { return; }
      ev.preventDefault();
      if (ev.shiftKey) { redo(); } else { undo(); }
    });
    on($('btnWriteMarkers'), 'click', writeMarkers);
    on($('btnClearMarkers'), 'click', clearMarkers);
    on($('btnUndoMarkers'), 'click', undoMarkerWrite);
    on($('markerPrefix'), 'change', function () {
      loadMarkerMemory($('seqSelect').value, $('markerPrefix').value);
    });
    on($('seqSelect'), 'change', function () {
      // The notice belongs to the sequence it named; offering to keep or replace
      // that record on another sequence would act on the wrong one.
      hideSettingsNotice();
      localSettingsBeforeProject = null;
      if (state.source && state.source.sequenceId && state.source.sequenceId !== $('seqSelect').value) {
        resetScanState();
        setStatus('Sequence changed \u2014 scan it to load its cuts', '');
      }
      loadSequenceRecords($('seqSelect').value);
      refreshBuildJournal();
    });
    on($('btnForgetMarkers'), 'click', forgetMarkerMemory);
    on($('btnDiagnostics'), 'click', diagnostics);
    on($('btnRecords'), 'click', projectRecords);
    on($('btnResetSettings'), 'click', resetSettings);
    on($('btnKeepProjectSettings'), 'click', keepProjectSettings);
    on($('btnUseMySettings'), 'click', useLocalSettings);
    on($('btnPlanCsv'), 'click', exportPlan);
    on($('logBody'), 'click', function (ev) {
      var cut = ev.target && ev.target.getAttribute ? ev.target.getAttribute('data-cut') : null;
      if (cut !== null && cut !== undefined) { revealCut(Number(cut)); }
    });
    on($('btnExportJson'), 'click', exportJson);
    on($('btnExportCsv'), 'click', exportCsv);
    on($('btnExportXml'), 'click', exportXml);
    on($('btnImport'), 'click', importFile);
  }

  /* ── boot ────────────────────────────────────────────────────────────── */
  /**
   * A copied install (the docs also describe copying instead of symlinking)
   * can leave an old hostscript.jsx next to a new panel. Host and panel talk
   * over a command list, so a mismatch shows up as a missing command much
   * later; say it at boot instead.
   */
  function warnVersionSkew(hostVersion) {
    var notice = $('skewWarning');
    var text = 'Panel v' + PANEL_VERSION + ' is running with hostscript v' + hostVersion +
      '. Re-run tools/install-cep.sh (or copy extension/ again) and reload the host before building.';
    if (notice) {
      notice.textContent = text;
      notice.hidden = false;
    }
    log(text, 'err');
    setStatus('Panel and hostscript versions differ', 'err');
  }

  function init() {
    applyTheme();
    try {
      host.cs.addEventListener(window.CSInterface.THEME_COLOR_CHANGED_EVENT, applyTheme);
    } catch (e) { /* no theme events in this host */ }

    syncInputs();
    wireEvents();
    renderAll();
    updateHistoryButtons();
    updateMarkerUndoButton();
    setStatus('Ready');
    setProgress(0, '');

    host.boot().then(function (version) {
      state.hostVersion = String(version);
      $('hostBadge').textContent = 'Premiere Pro \u00b7 hostscript v' + version;
      log('Connected to hostscript v' + version + '.', 'ok');
      if (state.hostVersion !== PANEL_VERSION) { warnVersionSkew(state.hostVersion); }
      return refreshSequences().then(function () {
        refreshBins();
        refreshBuildJournal();
        // Never blocking, never fatal: a failed check is one log line.
        checkForUpdate();
      });
    }).catch(function (err) {
      $('hostBadge').textContent = 'Host not connected';
      log(err.message, 'err');
      setStatus('Host not connected', 'err');
    });
  }

  /*
   * Machine-readable diagnostics for tools/testppro2024.exe (js/diagnostics.js).
   * The same text the Diagnostics button copies, exposed without touching the
   * clipboard, the log or the DOM, so an external runner can read it over the
   * CEP debug port.
   */
  window.SPBDiagnosticsPanel = {
    version: PANEL_VERSION,
    text: function (manifest) { return diagnosticsText(manifest || null); }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();

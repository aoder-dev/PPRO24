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
  var ROW_PAGE = 250;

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

  function log(message, level) {
    var body = $('logBody');
    if (!body) { return; }
    var line = mk('div', level ? 'l-' + level : '', '[' + new Date().toLocaleTimeString() + '] ' + message);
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
    'btnAssignSelection', 'btnReviewPrev', 'btnReviewNext', 'btnUndoMarkers', 'btnExportXml'];

  function setBusy(busy) {
    state.busy = busy;
    BUSY_IDS.forEach(function (id) {
      var el = $(id);
      if (el) { el.disabled = busy; }
    });
    updateHistoryButtons();
    updateMarkerUndoButton();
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
    return (0.2126 * (color.red || 0) + 0.7152 * (color.green || 0) + 0.0722 * (color.blue || 0)) / 255;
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
    S.save(settings);
  }

  /* ── sequences ───────────────────────────────────────────────────────── */
  function refreshSequences() {
    return host.call('getSequences', {}).then(function (res) {
      state.sequences = res.sequences || [];
      state.activeSequenceId = res.activeSequenceId || '';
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
    renderTrackSelect();
    // Undo marker write is per sequence and stored on it, so pick it back up
    // whenever the selected sequence changes.
    loadMarkerMemory(select.value, $('markerPrefix').value);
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
      if (names && names.length) { out[cut.index] = names.slice(); }
    });
    return out;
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
      var restored = S.restoreFromMarkers(remapped, res.cuts);
      state.assignments = restored.assignments;
      state.fingerprint = S.fingerprintCuts(res.cuts, res.sequence.fps);
      history.past.length = 0;
      history.future.length = 0;

      // The panel's own last session wins over markers (markers may be stale).
      var session = S.loadSession(sequenceId, state.fingerprint);
      var fromSession = 0;
      if (session) {
        Object.keys(session.assignments).forEach(function (key) {
          state.assignments[key] = session.assignments[key].slice();
          fromSession++;
        });
      }
      if (fromSession) {
        log('Restored ' + fromSession + ' cut assignment(s) from the last panel session on this sequence.', 'ok');
      }
      updateHistoryButtons();
      state.selected = {};
      state.focused = null;
      seekLastIndex = null;
      state.rowLimit = ROW_PAGE;
      settings.sourceSequenceId = sequenceId;
      S.save(settings);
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

  function renderTable() {
    var table = $('cutTable');
    table.innerHTML = '';
    var rows = visibleCuts();
    var frag = document.createDocumentFragment();

    rows.slice(0, state.rowLimit).forEach(function (cut) {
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

      frag.appendChild(row);
    });

    table.appendChild(frag);
    var more = $('btnMore');
    var hidden = Math.max(0, rows.length - state.rowLimit);
    more.hidden = hidden === 0;
    more.textContent = 'Show more (' + hidden + ' hidden)';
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
    var clean = S.sanitizeName(name);
    if (!clean) { return false; }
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
    S.save(settings);
    renderAll();
    log('Assigned ' + clean + ' to ' + targets.length + ' cut(s).', 'ok');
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
    if (names && names.length) { state.assignments[index] = names; }
    else { delete state.assignments[index]; }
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
    var names = $('bulkChar').value.split(',')
      .map(function (n) { return S.sanitizeName(n); })
      .filter(function (n) { return !!n; });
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
      if (next.length) { state.assignments[index] = next; }
      else { delete state.assignments[index]; }
    });

    if (add) {
      names.forEach(function (name) {
        if (!hasCharacter(name)) { settings.characters.push(name); }
      });
    }
    S.save(settings);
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
      var chip = mk('span', 'chip');
      chip.appendChild(document.createTextNode(name));
      chip.appendChild(mk('span', 'count-badge', ' ' + countFor(name)));
      var x = mk('button', '', '\u00d7');
      x.type = 'button';
      x.title = 'Remove ' + name + ' and its assignments';
      x.addEventListener('click', function () { removeCharacter(name); });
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
    var clean = S.sanitizeName(name);
    if (!clean) { return; }
    if (!hasCharacter(clean)) { settings.characters.push(clean); }
    S.save(settings);
    renderRoster();
    renderPatternPreview();
    updateCounts();
  }

  function removeCharacter(name) {
    pushHistory('remove character ' + name);
    settings.characters = settings.characters.filter(function (n) { return !sameName(n, name); });
    Object.keys(state.assignments).forEach(function (index) {
      var next = (state.assignments[index] || []).filter(function (n) { return !sameName(n, name); });
      if (next.length) { state.assignments[index] = next; }
      else { delete state.assignments[index]; }
    });
    S.save(settings);
    renderAll();
    log('Removed character "' + name + '" and its assignments.', 'warn');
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

  function pushHistory(label) {
    history.past.push({ assignments: cloneAssignments(state.assignments), label: label || 'edit' });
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
    renderAll();
    log('Undo/redo: ' + entry.label + '.', '');
  }

  function undo() {
    if (state.busy || !history.past.length) { return; }
    var entry = history.past.pop();
    history.future.push({ assignments: cloneAssignments(state.assignments), label: entry.label });
    applyHistoryEntry(entry);
    updateHistoryButtons();
  }

  function redo() {
    if (state.busy || !history.future.length) { return; }
    var entry = history.future.pop();
    history.past.push({ assignments: cloneAssignments(state.assignments), label: entry.label });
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
      (c.failures || []).forEach(function (f) { log('    cut #' + f.index + ': ' + f.reason, 'err'); });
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
        log('Source audit \u00b7 cut #' + (issue.index || '?') + ': ' + issue.detail,
          issue.type === 'offline' ? 'err' : 'warn');
      });
      log('Source audit found ' + res.issues.length + ' issue(s) on V' + (res.videoTrackIndex + 1) +
        '; the scan may have misread this track.', 'warn');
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

    var opts = collectOptions();
    var total = payload.length;
    var inserted = 0;
    var skipped = 0;
    var built = 0;
    var skippedUnchanged = 0;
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
          go = window.confirm('Reuse & rebuild will empty these sequences, then rebuild them:\n\n' +
            lines.join('\n') + '\n\nContinue?');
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

      var chain = Promise.resolve();
      payload.forEach(function (entry, i) {
        chain = chain.then(function () {
          if (state.cancelRequested) { return; }
          setProgress(i / total, 'Building ' + entry.character + ' (' + (i + 1) + '/' + total + ')');
          setStatus('Building ' + entry.character + '\u2026');
          return host.call('buildCharacter', {
            sourceSequenceId: sequenceId,
            character: entry.character,
            cuts: entry.cuts,
            options: opts,
            videoTrackIndex: Number($('videoTrackSelect').value || 0)
          }).then(function (res) {
            inserted += res.inserted;
            skipped += res.skipped;
            built++;
            log(res.character + ': ' + res.inserted + '/' + res.requestedCuts + ' clip(s) \u2192 ' +
              res.binPath + ' / ' + res.sequenceName + ' (' + TC.humanDuration(res.durationTicks) + ')' +
              (res.reused ? ' [reused]' : ''), res.skipped ? 'warn' : 'ok');
            if (res.verification) {
              if (res.verified) {
                log('  verified: ' + res.verification.clipCount + ' clip(s) on V1 match the plan.', 'ok');
              } else {
                log('  verification failed:', 'err');
                (res.verification.issues || []).forEach(function (issue) {
                  log('    ' + issue.detail, 'err');
                });
              }
            }
            (res.warnings || []).forEach(function (w) { log('  ' + w, 'warn'); });
            (res.failures || []).forEach(function (f) { log('  cut #' + f.index + ': ' + f.reason, 'err'); });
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
        setStatus('Built ' + built + ' sequence(s), inserted ' + inserted + ' clip(s).', 'ok');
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

  function setCachedMarkerMemory(sequenceId, prefix, memory) {
    var key = markerMemoryKey(sequenceId, prefix);
    if (memory) { markerMemoryCache[key] = memory; }
    else { delete markerMemoryCache[key]; }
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
    var ready = !!(memory && memory.snapshot && memory.snapshot.length);
    button.disabled = state.busy || !ready;
    button.title = ready
      ? 'Restore ' + memory.snapshot.length + ' marker(s) as they were before the last write'
      : 'Nothing to undo yet: write markers first';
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
      return host.call('writeMarkers', {
        sequenceId: sequenceId,
        prefix: prefix,
        mode: 'sync',
        clearUnassigned: true,
        markUnlabelled: true,
        previous: (memory && memory.previous) ? memory.previous : [],
        cuts: markerPayload()
      });
    }).then(function (res) {
      log('Markers on "' + res.sequenceName + '": ' + res.written + ' written, ' + res.updated +
        ' updated, ' + res.unchanged + ' already current, ' + res.cleared + ' cleared, ' +
        (res.unlabelled || 0) + ' unlabelled · ' + res.totalMarkers + ' marker(s) on the sequence.',
        res.failures.length ? 'warn' : 'ok');
      if (res.kept) {
        log('  ' + res.kept + ' marker(s) were edited by hand since the last write and were left alone.', 'warn');
      }
      (res.conflicts || []).forEach(function (c) {
        log('  cut #' + c.index + ': kept "' + c.currentName + '" instead of "' + c.wanted + '".', 'warn');
      });
      setCachedMarkerMemory(sequenceId, prefix, {
        previous: res.previous || [],
        snapshot: res.snapshot || [],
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

  function undoMarkerWrite() {
    var sequenceId = $('seqSelect').value;
    var prefix = $('markerPrefix').value;
    if (!sequenceId) { log('Choose a Main (Cut) sequence first.', 'err'); return; }
    var memory = cachedMarkerMemory(sequenceId, prefix);
    if (!memory || !memory.snapshot) {
      log('There is no marker write to undo for this sequence and prefix.', 'warn');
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
          delete imported[target.index];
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
    S.save(settings);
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
      host.boot(true).then(function () {
        log('hostscript.jsx reloaded.', 'ok');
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

    ['rootBinName', 'namePattern', 'perCharBin', 'existingPolicy', 'keepPreviousBuild',
      'incrementalRebuild', 'audioMode',
      'handlesEnabled', 'handleFrames', 'handlesSceneSafe', 'detectMode'].forEach(function (id) {
      on($(id), (id === 'handlesEnabled' || id === 'perCharBin' || id === 'namePattern' ||
        id === 'rootBinName' || id === 'handleFrames' || id === 'keepPreviousBuild' ||
        id === 'incrementalRebuild') ? 'input' : 'change', function () {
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

    on($('markerPrefix'), 'input', persist);

    on($('placementContiguous'), 'change', persist);
    on($('placementTimecode'), 'change', persist);

    on($('btnValidate'), 'click', function () { validate(); });
    on($('btnBuild'), 'click', build);
    on($('btnSelfTest'), 'click', selfTest);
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
      loadMarkerMemory($('seqSelect').value, $('markerPrefix').value);
    });
    on($('btnExportJson'), 'click', exportJson);
    on($('btnExportCsv'), 'click', exportCsv);
    on($('btnExportXml'), 'click', exportXml);
    on($('btnImport'), 'click', importFile);
  }

  /* ── boot ────────────────────────────────────────────────────────────── */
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
      $('hostBadge').textContent = 'Premiere Pro \u00b7 hostscript v' + version;
      log('Connected to hostscript v' + version + '.', 'ok');
      return refreshSequences();
    }).catch(function (err) {
      $('hostBadge').textContent = 'Host not connected';
      log(err.message, 'err');
      setStatus('Host not connected', 'err');
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();

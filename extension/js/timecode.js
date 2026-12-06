/*
 * timecode.js — tick <-> frame <-> timecode conversion.
 *
 * Premiere works in ticks: 254016000000 ticks per second (exactly 254016000000,
 * chosen because it divides every broadcast frame rate).
 */
(function (global) {
  'use strict';

  var TICKS_PER_SECOND = 254016000000;

  function pad(n, width) {
    var s = String(Math.abs(Math.round(n)));
    while (s.length < (width || 2)) s = '0' + s;
    return s;
  }

  function isDropFrame(fps) {
    return Math.abs(fps - 29.97) < 0.02 || Math.abs(fps - 59.94) < 0.02 || Math.abs(fps - 47.952) < 0.02;
  }

  function framesToTicks(frames, fps) {
    if (!fps) return 0;
    return Math.round((frames / fps) * TICKS_PER_SECOND);
  }

  function ticksToFrames(ticks, fps) {
    if (!fps) return 0;
    return Math.round((ticks / TICKS_PER_SECOND) * fps);
  }

  function frameTicks(fps) {
    if (!fps) return 0;
    return Math.round(TICKS_PER_SECOND / fps);
  }

  /** 1234 frames @ 23.976 -> "00:00:51:10" */
  function framesToTimecode(frames, fps) {
    var nominal = Math.max(1, Math.round(fps || 25));
    var drop = isDropFrame(fps);
    var f = Math.round(frames);
    var sep = drop ? ';' : ':';

    if (drop) {
      // Standard drop-frame compensation (2 frames/min at 29.97, 4 at 59.94).
      var dropFrames = Math.round((fps || 30) * 0.066666);
      var framesPerMinute = nominal * 60 - dropFrames;
      var framesPer10Minutes = nominal * 60 * 10 - dropFrames * 9;
      var tenMinuteBlocks = Math.floor(f / framesPer10Minutes);
      var remainder = f % framesPer10Minutes;
      f += dropFrames * 9 * tenMinuteBlocks;
      if (remainder > dropFrames) f += dropFrames * Math.floor((remainder - dropFrames) / framesPerMinute);
    }

    var ff = f % nominal;
    var ss = Math.floor(f / nominal) % 60;
    var mm = Math.floor(f / (nominal * 60)) % 60;
    var hh = Math.floor(f / (nominal * 3600));
    return pad(hh) + ':' + pad(mm) + ':' + pad(ss) + sep + pad(ff);
  }

  function ticksToTimecode(ticks, fps) {
    return framesToTimecode(ticksToFrames(ticks, fps), fps);
  }

  /** "00:00:51:10" | "00:00:51;10" -> ticks. Returns -1 when unparseable. */
  function timecodeToTicks(tc, fps) {
    if (!tc) return -1;
    var m = String(tc).trim().match(/^(\d{1,2}):(\d{2}):(\d{2})[:;.](\d{1,3})$/);
    if (!m) return -1;
    var nominal = Math.max(1, Math.round(fps || 25));
    var hh = +m[1], mm = +m[2], ss = +m[3], ff = +m[4];
    // A field out of range is a typo in an imported file, not a position.
    if (mm > 59 || ss > 59 || ff >= nominal) { return -1; }
    var dropFrames = 0;
    if (isDropFrame(fps)) {
      dropFrames = Math.round((fps || 30) * 0.066666);
      // Drop-frame timecode has no frame numbers below the drop count at the
      // start of a minute that is not a multiple of ten.
      if (ss === 0 && ff < dropFrames && (mm % 10) !== 0) { return -1; }
    }
    var frames = (hh * 3600 + mm * 60 + ss) * nominal + ff;
    if (dropFrames) {
      // Drop-frame timecode skips numbers, not actual frames. Undo the skip
      // so the result is the same frame index framesToTimecode() started from:
      // 2 frames per minute (4 at 59.94), except every 10th minute.
      var totalMinutes = hh * 60 + mm;
      frames -= dropFrames * (totalMinutes - Math.floor(totalMinutes / 10));
    }
    return frames < 0 ? -1 : framesToTicks(frames, fps);
  }

  /** Compact duration for meta lines: "3.2s", "1:04", "12:03" */
  function humanDuration(ticks) {
    var secs = ticks / TICKS_PER_SECOND;
    if (!isFinite(secs) || secs < 0) { secs = 0; }
    // The sub-minute form prints exactly one decimal, so the switch to m:ss has
    // to happen where that decimal would read "60.0" — not at a whole minute.
    // Rounding to tenths first also keeps 59.9s reading "59.9s" (a plain
    // Math.round(secs) < 60 test turned it into "1:00").
    var tenths = Math.round(secs * 10);
    if (tenths < 600) { return (tenths / 10).toFixed(1) + 's'; }
    var total = Math.round(secs);
    var m = Math.floor(total / 60);
    var s = total % 60;
    return m + ':' + pad(s);
  }

  global.TC = {
    TICKS_PER_SECOND: TICKS_PER_SECOND,
    isDropFrame: isDropFrame,
    frameTicks: frameTicks,
    framesToTicks: framesToTicks,
    ticksToFrames: ticksToFrames,
    framesToTimecode: framesToTimecode,
    ticksToTimecode: ticksToTimecode,
    timecodeToTicks: timecodeToTicks,
    humanDuration: humanDuration,
    pad: pad
  };
})(window);

#!/usr/bin/env node
/*
 * test-timecode.js — fuzz + known-value tests for extension/js/timecode.js.
 *
 * timecode.js is loaded by the panel and by nothing else, so a rounding or
 * drop-frame mistake there only shows up as a wrong number in the cut table.
 * These tests are deterministic (a seeded LCG, never Math.random) so a failure
 * reproduces byte-for-byte, and they exercise the real file in a vm context.
 *
 *   · 23.976 / 24 / 25 / 29.97 / 30 / 47.952 / 50 / 59.94 / 60 fps fuzz
 *   · drop-frame (29.97, 59.94, 47.952) known values and separators
 *   · frame <-> tick round-trips
 *   · humanDuration boundaries
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const TC = (() => {
  const sandbox = { window: {} };
  vm.createContext(sandbox);
  vm.runInContext(
    fs.readFileSync(path.join(ROOT, 'extension/js/timecode.js'), 'utf8'),
    sandbox,
    { filename: 'extension/js/timecode.js' }
  );
  return sandbox.window.TC;
})();

const TPS = TC.TICKS_PER_SECOND;
let checks = 0;

/** Runs one check; a failure is reported and remembered instead of aborting. */
function ok(name, fn) {
  try {
    fn();
    checks += 1;
    console.log('  ok   ' + name);
  } catch (err) {
    checks += 1;
    console.log('  FAIL ' + name + ': ' + err.message);
    process.exitCode = 1;
  }
}

/* Deterministic 31-bit LCG: same sequence on every machine and run. */
let seed = 0x1f2e3d4c;
function rand() {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
}

const RATES = [23.976, 24, 25, 29.97, 30, 47.952, 50, 59.94, 60];
const THREE_HOURS = 3 * 3600;

console.log('\n== timecode.js ==\n');

ok('TC exposes the documented surface', () => {
  ['TICKS_PER_SECOND', 'isDropFrame', 'frameTicks', 'framesToTicks', 'ticksToFrames',
    'framesToTimecode', 'ticksToTimecode', 'timecodeToTicks', 'humanDuration', 'pad']
    .forEach((key) => assert.ok(TC[key] !== undefined, 'TC.' + key + ' is missing'));
  assert.strictEqual(TPS, 254016000000);
});

ok('non-drop 24 fps exact values', () => {
  assert.strictEqual(TC.framesToTimecode(0, 24), '00:00:00:00');
  assert.strictEqual(TC.framesToTimecode(24, 24), '00:00:01:00');
  assert.strictEqual(TC.framesToTimecode(86399, 24), '00:59:59:23');
  assert.strictEqual(TC.framesToTimecode(86400, 24), '01:00:00:00');
});

ok('drop-frame 29.97 known values', () => {
  // Drop-frame skips the frame *numbers* 00 and 01 at the start of every
  // minute except each tenth minute; frame 1800 is therefore 00:01:00;02.
  assert.strictEqual(TC.framesToTimecode(1800, 29.97), '00:01:00;02');
  assert.strictEqual(TC.framesToTimecode(1799, 29.97), '00:00:59;29');
  assert.strictEqual(TC.framesToTimecode(17982, 29.97), '00:10:00;00');
  assert.strictEqual(TC.framesToTimecode(0, 29.97), '00:00:00;00');
});

ok('drop-frame 59.94 known values', () => {
  // 4 dropped frames per minute at 59.94, 60 nominal.
  assert.strictEqual(TC.framesToTimecode(0, 59.94), '00:00:00;00');
  assert.strictEqual(TC.framesToTimecode(3596, 59.94), '00:00:59;56');
  assert.strictEqual(TC.framesToTimecode(3600, 59.94), '00:01:00;04');
  assert.strictEqual(TC.framesToTimecode(35964, 59.94), '00:10:00;00');
});

ok('separators: ; for drop-frame, : otherwise', () => {
  [29.97, 59.94, 47.952].forEach((fps) => {
    assert.ok(TC.framesToTimecode(900, fps).includes(';'), fps + ' should use ";"');
  });
  [23.976, 24, 25, 30, 50, 60].forEach((fps) => {
    const tc = TC.framesToTimecode(900, fps);
    assert.ok(!tc.includes(';') && tc.includes(':'), fps + ' should use ":"');
  });
});

ok('frameTicks matches one frame in ticks', () => {
  RATES.forEach((fps) => {
    assert.strictEqual(TC.frameTicks(fps), Math.round(TPS / fps), 'frameTicks(' + fps + ')');
    // A frame at these rates is never more than a tick or two from nominal.
    assert.ok(Math.abs(TC.frameTicks(fps) - TPS / fps) <= 1, 'frameTicks(' + fps + ') is off');
  });
});

ok('ticksToFrames(framesToTicks(n)) === n for sampled frames', () => {
  RATES.forEach((fps) => {
    for (let n = 0; n <= THREE_HOURS * fps; n += 997) {
      const ticks = TC.framesToTicks(n, fps);
      assert.strictEqual(TC.ticksToFrames(ticks, fps), n,
        'frame round-trip at ' + fps + ' fps, frame ' + n);
    }
  });
});

ok('fuzz: timecode -> ticks stays within half a frame', () => {
  RATES.forEach((fps) => {
    for (let i = 0; i < 400; i++) {
      const frames = Math.floor(rand() * THREE_HOURS * fps);
      const tc = TC.framesToTimecode(frames, fps);
      const ticks = TC.timecodeToTicks(tc, fps);
      const want = TC.framesToTicks(frames, fps);
      assert.ok(ticks >= 0, 'could not parse ' + tc + ' at ' + fps);
      assert.ok(Math.abs(ticks - want) <= TPS / fps / 2,
        fps + ' fps frame ' + frames + ' -> ' + tc + ' -> ' + ticks +
        ' ticks, expected ' + want);
    }
  });
});

ok('fuzz: generated timecode parses back to the same frame', () => {
  RATES.forEach((fps) => {
    for (let i = 0; i < 400; i++) {
      const frames = Math.floor(rand() * THREE_HOURS * fps);
      const tc = TC.framesToTimecode(frames, fps);
      assert.strictEqual(TC.ticksToFrames(TC.timecodeToTicks(tc, fps), fps), frames,
        fps + ' fps frame ' + frames + ' -> ' + tc + ' did not round-trip');
    }
  });
});

ok('fuzz: ticksToTimecode(ticksToFrames(ticks)) is stable', () => {
  RATES.forEach((fps) => {
    for (let i = 0; i < 200; i++) {
      const frames = Math.floor(rand() * THREE_HOURS * fps);
      const ticks = TC.framesToTicks(frames, fps);
      const once = TC.ticksToTimecode(ticks, fps);
      const twice = TC.ticksToTimecode(TC.framesToTicks(TC.ticksToFrames(ticks, fps), fps), fps);
      assert.strictEqual(once, twice, 'unstable timecode at ' + fps + ' fps: ' + once);
    }
  });
});

ok('timecodeToTicks rejects unparseable input', () => {
  assert.strictEqual(TC.timecodeToTicks('', 24), -1);
  assert.strictEqual(TC.timecodeToTicks('nope', 24), -1);
  assert.strictEqual(TC.timecodeToTicks('00:00', 24), -1);
  assert.strictEqual(TC.timecodeToTicks('00:00:00:', 24), -1);
  assert.ok(TC.timecodeToTicks(' 00:00:01:00 ', 24) >= 0, 'surrounding spaces should be tolerated');
});

ok('humanDuration boundaries', () => {
  assert.strictEqual(TC.humanDuration(0), '0.0s');
  assert.strictEqual(TC.humanDuration(TPS * 3.2), '3.2s');
  assert.strictEqual(TC.humanDuration(Math.round(TPS * 59.9)), '59.9s');
  // 59.96s rounds to "60.0s" in one decimal, which is not a duration anyone
  // should read: the switch to m:ss happens there, not at a whole minute.
  assert.strictEqual(TC.humanDuration(Math.round(TPS * 59.96)), '1:00');
  assert.strictEqual(TC.humanDuration(TPS * 60), '1:00');
  assert.strictEqual(TC.humanDuration(TPS * 61), '1:01');
  assert.strictEqual(TC.humanDuration(TPS * 119.7), '2:00');
  assert.strictEqual(TC.humanDuration(TPS * 3661), '61:01');
});

ok('humanDuration survives nonsense instead of printing NaN', () => {
  assert.strictEqual(TC.humanDuration(NaN), '0.0s');
  assert.strictEqual(TC.humanDuration(Infinity), '0.0s');
  assert.strictEqual(TC.humanDuration(-5 * TPS), '0.0s');
});

ok('timecodeToTicks rejects fields that cannot exist', () => {
  // 99:99:99:99 used to be accepted and turned into a cut far off the timeline.
  assert.strictEqual(TC.timecodeToTicks('99:99:99:99', 24), -1, 'minutes/seconds out of range');
  assert.strictEqual(TC.timecodeToTicks('00:60:00:00', 24), -1, '60 minutes');
  assert.strictEqual(TC.timecodeToTicks('00:00:60:00', 24), -1, '60 seconds');
  assert.strictEqual(TC.timecodeToTicks('00:00:00:24', 24), -1, 'frame 24 at 24 fps');
  assert.strictEqual(TC.timecodeToTicks('00:00:00:23', 24), TC.framesToTicks(23, 24));
  const ticks = TC.timecodeToTicks('01:23:45:06', 24);
  assert.ok(ticks > 0, 'a valid timecode still parses');
});

ok('timecodeToTicks rejects the dropped numbers in drop-frame', () => {
  // 00:01:00;00 and ;01 are skipped at 29.97: they are not real positions.
  assert.strictEqual(TC.timecodeToTicks('00:01:00;00', 29.97), -1);
  assert.strictEqual(TC.timecodeToTicks('00:01:00;01', 29.97), -1);
  assert.ok(TC.timecodeToTicks('00:01:00;02', 29.97) >= 0, ';02 is the first real frame');
  // Every tenth minute keeps 00 and 01.
  assert.ok(TC.timecodeToTicks('00:10:00;00', 29.97) >= 0, 'the tenth minute is not skipped');
});

console.log('\n' + checks + ' timecode checks, ' +
  (process.exitCode ? 'FAILURES above.' : 'all passed.') + '\n');

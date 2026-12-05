/*
 * host-uxp.js — UXP adapter skeleton (Premiere Pro 25.2+)
 * =========================================================
 *
 * ⚠ UNVERIFIED SCAFFOLD. The shipping target of this project is Premiere Pro
 *   2024 (24.x), which has no UXP panel runtime. This file exists so the panel
 *   UI can be reused unchanged once the mutation commands are ported against the
 *   UXP API of the Premiere build you actually ship.
 *
 * It exposes the same surface the CEP panel uses:
 *
 *     window.SPBHost.call(command, args) -> Promise<data>
 *
 * so index.html only has to load this file instead of js/bridge.js + panel JSX.
 * Read commands below follow the documented `premierepro` API shape; anything
 * marked TODO must be completed and verified in UXP Developer Tool before use.
 */

/* global require */

const ppro = require('premierepro');
const app = ppro.app;
const Constants = ppro.Constants;

const TICKS_PER_SECOND = 254016000000;

/* ── helpers ─────────────────────────────────────────────────────────────── */

function ticksOf(timeLike) {
  if (!timeLike) return 0;
  if (typeof timeLike === 'number') return Math.round(timeLike);
  if (typeof timeLike.ticks === 'number') return Math.round(timeLike.ticks);
  if (typeof timeLike.seconds === 'number') return Math.round(timeLike.seconds * TICKS_PER_SECOND);
  return 0;
}

async function describeSequence(sequence) {
  const settings = await sequence.getSettings();
  const fps = settings.videoFrameRate ? ticksOf(settings.videoFrameRate) : 0;
  const resolvedFps = fps > 0 ? TICKS_PER_SECOND / fps : 25;
  return {
    sequenceId: String(sequence.guid || sequence.id || ''),
    name: String(sequence.name || ''),
    fps: Math.round(resolvedFps * 1000) / 1000,
    width: settings.videoFrameWidth || 0,
    height: settings.videoFrameHeight || 0,
    par: settings.videoPixelAspectRatio || 0,
    audioChannels: settings.audioChannelCount || 0,
    audioSampleRate: 0,
    durationTicks: 0,
    videoTracks: 0,
    audioTracks: 0,
    fpsSource: fps > 0 ? 'sequence' : 'fallback'
  };
}

/* ── read commands (port and verify these first) ─────────────────────────── */

async function getSequences() {
  const project = await app.getActiveProject();
  if (!project) throw new Error('Open a Premiere Pro project first.');
  const sequences = await project.getSequences();
  const active = await project.getActiveSequence();
  const activeId = active ? String(active.guid || active.id || '') : '';

  const list = [];
  for (const sequence of sequences) {
    const info = await describeSequence(sequence);
    info.isActive = info.sequenceId === activeId;
    // TODO: videoTracks / audioTracks counts and durationTicks via
    // sequence.getVideoTrackCount() / getAudioTrackCount() / sequence.getEnd()
    // on the API version you ship.
    list.push(info);
  }
  return { sequences: list, activeSequenceId: activeId, projectName: String(project.name || '') };
}

async function scanSequence(args) {
  const project = await app.getActiveProject();
  if (!project) throw new Error('Open a Premiere Pro project first.');
  const sequences = await project.getSequences();
  const sequence = sequences.find((s) => String(s.guid || s.id) === String(args.sequenceId));
  if (!sequence) throw new Error('No Main (Cut) sequence: the saved sequence is gone. Pick one and refresh.');

  const info = await describeSequence(sequence);
  const track = await sequence.getVideoTrack(args.videoTrackIndex || 0);
  if (!track) throw new Error('That video track does not exist.');

  const items = await track.getTrackItems(Constants.TrackItemType.CLIP, false);
  const cuts = [];
  for (const item of items) {
    const projectItem = await item.getProjectItem();
    if (!projectItem) continue;                       // gap / synthetic item
    const start = ticksOf(await item.getStart());
    const end = ticksOf(await item.getEnd());
    if (end <= start) continue;
    const inPoint = ticksOf(await item.getInPoint());
    const outPoint = ticksOf(await item.getOutPoint());
    cuts.push({
      index: cuts.length + 1,
      start,
      end,
      inPoint,
      outPoint: outPoint > inPoint ? outPoint : inPoint + (end - start),
      duration: end - start,
      clipName: String((await item.getName()) || (await projectItem.getName()) || '(unnamed)'),
      mediaId: String(projectItem.guid || projectItem.id || ''),
      mediaName: String(await projectItem.getName()),
      mediaPath: '',                                   // TODO: projectItem.getMediaPath()
      mediaDuration: 0,                                 // TODO: media length for handle clamping
      truncated: false,
      hasAudio: false,                                  // TODO: match audio track items by start/end
      track: 'V' + ((args.videoTrackIndex || 0) + 1)
    });
  }
  cuts.sort((a, b) => a.start - b.start).forEach((cut, i) => { cut.index = i + 1; });

  return {
    sequence: info,
    mode: 'clips',
    videoTrackIndex: args.videoTrackIndex || 0,
    cuts,
    warnings: ['UXP adapter: marker detection, audio linkage and media length are not ported yet.']
  };
}

/* ── mutation commands (TODO before shipping) ────────────────────────────── */

async function buildCharacter() {
  // Port plan: one transaction per character.
  //
  //   await project.executeTransaction(async (compoundAction) => {
  //     const bin = await ensureBin(project, options.rootBinName, character);
  //     const sequence = await project.createSequence(sequenceName, bin);
  //     await sequence.setSettings(await mainCut.getSettings());
  //     const track = await sequence.getVideoTrack(0);
  //     for (const step of steps) {
  //       track.createInsertProjectItemAction(step.projectItem, step.insertAt, ...);
  //     }
  //   });
  //
  // Keeping this a hard failure is deliberate: a silently wrong insert is worse
  // than an unimplemented command.
  throw new Error('buildCharacter is not implemented in the UXP adapter yet. Use the CEP panel for Premiere Pro 2024.');
}

/* ── dispatch, matching jsx/hostscript.jsx ───────────────────────────────── */

const handlers = {
  ping: async () => ({
    version: '1.0.0-uxp',
    app: String(app.version || ''),
    project: '',
    projectOpen: !!(await app.getActiveProject())
  }),
  getSequences,
  scanSequence,
  validateJob: async () => {
    throw new Error('validateJob is not implemented in the UXP adapter yet.');
  },
  buildCharacter
};

async function invoke(command, args) {
  const handler = handlers[command];
  if (!handler) return { ok: false, error: `Unknown command "${command}".` };
  try {
    return { ok: true, data: await handler(args || {}) };
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) };
  }
}

window.SPBHost = {
  cs: {
    getHostEnvironment: () => ({}),
    getSystemPath: () => '',
    addEventListener: () => {},
    evalScript: () => {}
  },
  ready: true,
  boot: () => Promise.resolve('1.0.0-uxp'),
  evalScript: () => Promise.resolve(''),
  call: async (command, args) => {
    const res = await invoke(command, args);
    if (!res.ok) throw new Error(res.error);
    return res.data;
  }
};

/**
 * Kombine — procedural audio.
 *
 * Everything the app ships with is synthesized here in OfflineAudioContexts:
 * two arranged 32-bar demo tracks and the eight-pad sampler kit. No binary
 * assets. Rendering happens at the caller's sample rate so buffers plug
 * straight into the live AudioContext.
 */

import type { DemoTrackSpec, SampleId, SamplePad, Tint } from "../types";

/* ───────────────────────────── shared helpers ───────────────────────────── */

/** Deterministic PRNG so renders are reproducible across sessions. */
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function midiHz(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/** One shared noise buffer per render — every noise voice reads from it. */
function makeNoise(ctx: BaseAudioContext, seconds: number, rand: () => number): AudioBuffer {
  const buf = ctx.createBuffer(1, Math.max(1, Math.round(seconds * ctx.sampleRate)), ctx.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = rand() * 2 - 1;
  return buf;
}

function tanhCurve(drive: number): Float32Array {
  const n = 257;
  const curve = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    curve[i] = Math.tanh(drive * x);
  }
  return curve;
}

/**
 * Corrective gain pass: scales the whole buffer so its peak lands exactly on
 * `target`, which both prevents clipping and guarantees a healthy level.
 */
function normalizePeak(buf: AudioBuffer, target: number): void {
  let peak = 0;
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < d.length; i++) {
      const v = Math.abs(d[i] ?? 0);
      if (v > peak) peak = v;
    }
  }
  if (peak <= 0) return;
  const gain = target / peak;
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < d.length; i++) d[i] = (d[i] ?? 0) * gain;
  }
}

/** Minimum context a voice needs; the track rig extends it. */
interface Synth {
  ctx: BaseAudioContext;
  noise: AudioBuffer;
  rand: () => number;
}

/** Noise reader with a random start offset so repeated hits do not phase. */
function noiseSource(s: Synth, t: number, dur: number): AudioBufferSourceNode {
  const src = s.ctx.createBufferSource();
  src.buffer = s.noise;
  src.loop = true;
  src.start(t, s.rand() * Math.max(0, s.noise.duration - 0.05));
  src.stop(t + dur);
  return src;
}

function biquad(ctx: BaseAudioContext, type: BiquadFilterType, freq: number, q: number): BiquadFilterNode {
  const f = ctx.createBiquadFilter();
  f.type = type;
  f.frequency.value = freq;
  f.Q.value = q;
  return f;
}

function panned(ctx: BaseAudioContext, pan: number, dest: AudioNode): StereoPannerNode {
  const p = ctx.createStereoPanner();
  p.pan.value = pan;
  p.connect(dest);
  return p;
}

/* ───────────────────────────── drum voices ───────────────────────────── */

function kick(s: Synth, t: number, vel: number, dest: AudioNode): void {
  const osc = s.ctx.createOscillator();
  osc.type = "sine";
  osc.frequency.setValueAtTime(120, t);
  osc.frequency.exponentialRampToValueAtTime(45, t + 0.09);
  const g = s.ctx.createGain();
  g.gain.setValueAtTime(vel, t);
  g.gain.exponentialRampToValueAtTime(0.001, t + 0.35);
  g.gain.linearRampToValueAtTime(0, t + 0.36);
  osc.connect(g).connect(dest);
  osc.start(t);
  osc.stop(t + 0.37);
  // Broadband click so every beat has a hard onset for the beat-grid detector.
  const click = noiseSource(s, t, 0.005);
  const hp = biquad(s.ctx, "highpass", 3500, 0.7);
  const cg = s.ctx.createGain();
  cg.gain.setValueAtTime(vel * 0.5, t);
  cg.gain.linearRampToValueAtTime(0, t + 0.005);
  click.connect(hp).connect(cg).connect(dest);
}

function snare(s: Synth, t: number, vel: number, dest: AudioNode): void {
  const nz = noiseSource(s, t, 0.16);
  const bp = biquad(s.ctx, "bandpass", 1800, 0.9);
  const g = s.ctx.createGain();
  g.gain.setValueAtTime(vel, t);
  g.gain.exponentialRampToValueAtTime(0.001, t + 0.14);
  g.gain.linearRampToValueAtTime(0, t + 0.15);
  nz.connect(bp).connect(g).connect(dest);
  const body = s.ctx.createOscillator();
  body.type = "triangle";
  body.frequency.value = 180;
  const bg = s.ctx.createGain();
  bg.gain.setValueAtTime(vel * 0.5, t);
  bg.gain.exponentialRampToValueAtTime(0.001, t + 0.1);
  bg.gain.linearRampToValueAtTime(0, t + 0.11);
  body.connect(bg).connect(dest);
  body.start(t);
  body.stop(t + 0.12);
}

function clap(s: Synth, t: number, vel: number, dest: AudioNode): void {
  const bp = biquad(s.ctx, "bandpass", 1200, 1.5);
  bp.connect(dest);
  for (let i = 0; i < 3; i++) {
    const ti = t + i * 0.009;
    const burst = noiseSource(s, ti, 0.012);
    const g = s.ctx.createGain();
    g.gain.setValueAtTime(vel * 0.8, ti);
    g.gain.linearRampToValueAtTime(0, ti + 0.008);
    burst.connect(g).connect(bp);
  }
  const tail = noiseSource(s, t + 0.027, 0.2);
  const tg = s.ctx.createGain();
  tg.gain.setValueAtTime(vel * 0.7, t + 0.027);
  tg.gain.exponentialRampToValueAtTime(0.001, t + 0.21);
  tg.gain.linearRampToValueAtTime(0, t + 0.22);
  tail.connect(tg).connect(bp);
}

function hat(s: Synth, t: number, vel: number, open: boolean, dest: AudioNode): void {
  const decay = open ? 0.18 : 0.03;
  const nz = noiseSource(s, t, decay + 0.02);
  const hp = biquad(s.ctx, "highpass", 7200, 0.7);
  const g = s.ctx.createGain();
  g.gain.setValueAtTime(vel, t);
  g.gain.exponentialRampToValueAtTime(0.001, t + decay);
  g.gain.linearRampToValueAtTime(0, t + decay + 0.01);
  nz.connect(hp).connect(g).connect(dest);
}

function clavNote(s: Synth, t: number, midi: number, vel: number, dest: AudioNode): void {
  const osc = s.ctx.createOscillator();
  osc.type = "square";
  osc.frequency.value = midiHz(midi);
  const bp = biquad(s.ctx, "bandpass", 1600, 2.5);
  const g = s.ctx.createGain();
  g.gain.setValueAtTime(vel, t);
  g.gain.exponentialRampToValueAtTime(0.001, t + 0.08);
  g.gain.linearRampToValueAtTime(0, t + 0.09);
  osc.connect(bp).connect(g).connect(dest);
  osc.start(t);
  osc.stop(t + 0.1);
}

/* ───────────────────────────── melodic voices ───────────────────────────── */

/** Slap-ish bass: detuned saw+square pair, swept low-pass, plucky envelope. */
function bassNote(ctx: BaseAudioContext, t: number, midi: number, dur: number, vel: number, dest: AudioNode): void {
  const hz = midiHz(midi);
  const f = biquad(ctx, "lowpass", 300, 1.3);
  f.frequency.setValueAtTime(300, t);
  f.frequency.exponentialRampToValueAtTime(1200, t + Math.min(0.09, dur * 0.4));
  f.frequency.exponentialRampToValueAtTime(300, t + Math.max(0.12, dur));
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(vel, t + 0.005);
  g.gain.exponentialRampToValueAtTime(vel * 0.35, t + dur);
  g.gain.exponentialRampToValueAtTime(0.0005, t + dur + 0.06);
  g.gain.linearRampToValueAtTime(0, t + dur + 0.08);
  for (const [type, det, lvl] of [["sawtooth", -6, 1], ["square", 6, 0.45]] as const) {
    const osc = ctx.createOscillator();
    osc.type = type;
    osc.frequency.value = hz;
    osc.detune.value = det;
    const og = ctx.createGain();
    og.gain.value = lvl;
    osc.connect(og).connect(f);
    osc.start(t);
    osc.stop(t + dur + 0.1);
  }
  f.connect(g).connect(dest);
}

/** Three detuned oscillators per chord note, shared filter + envelope. */
const CHORD_OSCS = [
  ["sawtooth", -8, 0.5],
  ["sawtooth", 8, 0.5],
  ["triangle", 0, 0.7],
] as const;

function chordOscs(ctx: BaseAudioContext, t: number, midis: readonly number[], stop: number, into: AudioNode): void {
  for (const midi of midis) {
    const hz = midiHz(midi);
    for (const [type, det, lvl] of CHORD_OSCS) {
      const osc = ctx.createOscillator();
      osc.type = type;
      osc.frequency.value = hz;
      osc.detune.value = det;
      const og = ctx.createGain();
      og.gain.value = lvl;
      osc.connect(og).connect(into);
      osc.start(t);
      osc.stop(stop);
    }
  }
}

/** Plucky EP/stab chord: 250 ms decay regardless of written length. */
function stabChord(ctx: BaseAudioContext, t: number, midis: readonly number[], vel: number, dest: AudioNode, cutoff: number): void {
  const f = biquad(ctx, "lowpass", cutoff, 0.8);
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(vel, t + 0.004);
  g.gain.exponentialRampToValueAtTime(0.0005, t + 0.28);
  g.gain.linearRampToValueAtTime(0, t + 0.3);
  chordOscs(ctx, t, midis, t + 0.32, f);
  f.connect(g).connect(dest);
}

/** Sustained pad chord with a soft attack and slow release. */
function padChord(ctx: BaseAudioContext, t: number, midis: readonly number[], dur: number, vel: number, dest: AudioNode, cutoff: number): void {
  const f = biquad(ctx, "lowpass", cutoff, 0.7);
  const g = ctx.createGain();
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(vel, t + 0.35);
  g.gain.setValueAtTime(vel, t + Math.max(0.35, dur - 0.1));
  g.gain.linearRampToValueAtTime(0, t + dur + 0.35);
  chordOscs(ctx, t, midis, t + dur + 0.4, f);
  f.connect(g).connect(dest);
}

function leadNote(ctx: BaseAudioContext, t: number, midi: number, dur: number, vel: number, dest: AudioNode): void {
  const hz = midiHz(midi);
  const f = biquad(ctx, "lowpass", 3200, 1);
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(vel, t + 0.004);
  g.gain.exponentialRampToValueAtTime(vel * 0.3, t + Math.max(0.15, dur));
  g.gain.exponentialRampToValueAtTime(0.0005, t + dur + 0.08);
  g.gain.linearRampToValueAtTime(0, t + dur + 0.1);
  for (const det of [-9, 9]) {
    const osc = ctx.createOscillator();
    osc.type = "sawtooth";
    osc.frequency.value = hz;
    osc.detune.value = det;
    const og = ctx.createGain();
    og.gain.value = 0.6;
    osc.connect(og).connect(f);
    osc.start(t);
    osc.stop(t + dur + 0.12);
  }
  f.connect(g).connect(dest);
}

/* ───────────────────────────── track scheduling ───────────────────────────── */

interface Rig extends Synth {
  /** Drums bypass the sweep filter so the breakdown gesture only shapes music. */
  drums: AudioNode;
  /** Musical bus: a low-pass that opens back up across the breakdown. */
  music: BiquadFilterNode;
  /** Bass sum feeding the shared tanh overdrive. */
  bassBus: GainNode;
  barDur: number;
  stepDur: number;
}

/** [startBar, barCount] section spans. */
type Span = readonly [number, number];

/**
 * Step patterns are 16ths per bar. "." is a rest, hex 1..f is velocity/15.
 * Patterns longer than 16 chars tile across bars (32 chars = a 2-bar figure).
 * `swing` shifts odd 16th steps late by that fraction of a step — hats only;
 * kick/snare stay machine-tight for the beat grid.
 */
function eachStep(
  r: Rig,
  spans: readonly Span[],
  pattern: string,
  hit: (t: number, vel: number, step: number) => void,
  swing = 0,
): void {
  for (const [startBar, barCount] of spans) {
    for (let b = 0; b < barCount; b++) {
      for (let step = 0; step < 16; step++) {
        const c = pattern.charAt((b * 16 + step) % pattern.length);
        if (c === ".") continue;
        const vel = parseInt(c, 16);
        if (Number.isNaN(vel)) continue;
        const shift = swing > 0 && step % 2 === 1 ? swing * r.stepDur : 0;
        hit((startBar + b) * r.barDur + step * r.stepDur + shift, vel / 15, step);
      }
    }
  }
}

/** [barInLoop, step, midi, lengthInSteps, velocity] */
type NoteEvent = readonly [number, number, number, number, number];
/** [barInLoop, step, midis, lengthInSteps, velocity] */
type ChordEvent = readonly [number, number, readonly number[], number, number];

function eachNote(
  r: Rig,
  spans: readonly Span[],
  loopBars: number,
  notes: readonly NoteEvent[],
  play: (t: number, midi: number, durSec: number, vel: number) => void,
): void {
  for (const [startBar, barCount] of spans) {
    for (let off = 0; off < barCount; off += loopBars) {
      for (const [bar, step, midi, len, vel] of notes) {
        if (off + bar >= barCount) continue;
        play((startBar + off + bar) * r.barDur + step * r.stepDur, midi, len * r.stepDur, vel);
      }
    }
  }
}

function eachChord(
  r: Rig,
  spans: readonly Span[],
  loopBars: number,
  chords: readonly ChordEvent[],
  play: (t: number, midis: readonly number[], durSec: number, vel: number) => void,
): void {
  for (const [startBar, barCount] of spans) {
    for (let off = 0; off < barCount; off += loopBars) {
      for (const [bar, step, midis, len, vel] of chords) {
        if (off + bar >= barCount) continue;
        play((startBar + off + bar) * r.barDur + step * r.stepDur, midis, len * r.stepDur, vel);
      }
    }
  }
}

/** Slam the music bus shut at the breakdown, then open it across the section. */
function breakdownSweep(r: Rig, fromBar: number, toBar: number): void {
  const f = r.music.frequency;
  f.setValueAtTime(15000, 0);
  f.setValueAtTime(230, fromBar * r.barDur);
  f.exponentialRampToValueAtTime(15000, toBar * r.barDur);
}

async function renderTrack(bpm: number, bars: number, sampleRate: number, build: (r: Rig) => void): Promise<AudioBuffer> {
  const barDur = 240 / bpm;
  const ctx = new OfflineAudioContext(2, Math.round(bars * barDur * sampleRate), sampleRate);

  // Master chain: sum → gentle glue compressor → make-up gain → destination.
  const comp = ctx.createDynamicsCompressor();
  comp.threshold.value = -14;
  comp.knee.value = 12;
  comp.ratio.value = 3;
  comp.attack.value = 0.004;
  comp.release.value = 0.18;
  const makeup = ctx.createGain();
  makeup.gain.value = 1.35;
  comp.connect(makeup).connect(ctx.destination);
  const master = ctx.createGain();
  master.gain.value = 0.85;
  master.connect(comp);

  const music = biquad(ctx, "lowpass", 15000, 0.8);
  music.connect(master);

  // Shared bass overdrive: hot bus into a tanh shaper, trimmed back after.
  const shaper = ctx.createWaveShaper();
  shaper.curve = tanhCurve(2.5);
  shaper.oversample = "2x";
  const bassOut = ctx.createGain();
  bassOut.gain.value = 0.6;
  shaper.connect(bassOut).connect(music);
  const bassBus = ctx.createGain();
  bassBus.gain.value = 1.2;
  bassBus.connect(shaper);

  const rand = lcg(0x9e3779b9 ^ (bpm << 8));
  build({
    ctx,
    noise: makeNoise(ctx, 1, rand),
    rand,
    drums: master,
    music,
    bassBus,
    barDur,
    stepDur: barDur / 16,
  });

  const buf = await ctx.startRendering();
  normalizePeak(buf, 0.89);
  return buf;
}

/* ───────────────────────────── GLITTER BRIDGE ─────────────────────────────
 * 102 BPM funk in E minor. Arrangement (32 bars):
 * 0–3 intro (drums build) · 4–11 groove · 12–15 breakdown (bass/keys, filter
 * opens) · 16–27 groove + lead · 28–31 outro (drums thin out).
 */
function buildBoogie(r: Rig): void {
  const hats = panned(r.ctx, 0.18, r.drums);
  const clav = panned(r.ctx, -0.22, r.drums);
  const keys = panned(r.ctx, 0.12, r.music);
  const lead = panned(r.ctx, -0.1, r.music);
  breakdownSweep(r, 12, 16);

  const GROOVE: readonly Span[] = [[4, 8], [16, 12]];

  // Kick on all four beats — the beat grid anchors here.
  eachStep(r, [[0, 4], ...GROOVE, [28, 4]], "f...b...d...b...", (t, v) => kick(r, t, v * 0.9, r.drums));
  eachStep(r, [[2, 2], ...GROOVE], "....f.......f...", (t, v) => snare(r, t, v * 0.8, r.drums));
  eachStep(
    r,
    [[0, 4], ...GROOVE, [28, 2]],
    "a454a454a454a4.4",
    (t, v) => hat(r, t, v * 0.3 * (0.85 + r.rand() * 0.3), false, hats),
    0.08,
  );
  eachStep(r, GROOVE, "..............9.", (t, v) => hat(r, t, v * 0.32, true, hats));
  eachStep(r, [[2, 2], ...GROOVE], "..7....7..7....7", (t, v) => clavNote(r, t, 64, v * 0.3, clav));

  // Syncopated slap bass, 2-bar figure. E minor: E1 28, G1 31, A1 33, B1 35,
  // C2 36 (passing), D2 38, E2 40.
  const BASS: readonly NoteEvent[] = [
    [0, 0, 28, 2, 1], [0, 3, 40, 1, 0.6], [0, 6, 28, 1, 0.9], [0, 8, 38, 1, 0.7],
    [0, 10, 35, 2, 0.85], [0, 14, 31, 1, 0.7],
    [1, 0, 28, 2, 1], [1, 3, 40, 1, 0.6], [1, 6, 28, 1, 0.9], [1, 8, 33, 1, 0.8],
    [1, 9, 35, 1, 0.7], [1, 10, 36, 1, 0.65], [1, 12, 38, 2, 0.85], [1, 15, 40, 1, 0.55],
  ];
  eachNote(r, [[4, 8], [12, 4], [16, 12], [28, 2]], 2, BASS, (t, m, d, v) =>
    bassNote(r.ctx, t, m, d * 0.9, v * 0.5, r.bassBus));

  // Em7 / A9 EP vamp, offbeat stabs.
  const EM7 = [64, 67, 71, 74];
  const A9 = [64, 67, 69, 73];
  const STABS: readonly ChordEvent[] = [
    [0, 6, EM7, 2, 0.8], [0, 13, EM7, 2, 0.55],
    [1, 6, A9, 2, 0.8], [1, 10, A9, 2, 0.6],
  ];
  eachChord(r, [[4, 8], [12, 4], [16, 12]], 2, STABS, (t, ms, _d, v) =>
    stabChord(r.ctx, t, ms, v * 0.22, keys, 2600));

  // Breakdown pad: low whole-note voicings under the opening filter.
  const PAD: readonly ChordEvent[] = [
    [0, 0, [52, 55, 59, 62], 16, 0.5], [1, 0, [45, 52, 55, 61], 16, 0.5],
    [2, 0, [52, 55, 59, 62], 16, 0.5], [3, 0, [45, 52, 55, 61], 16, 0.55],
  ];
  eachChord(r, [[12, 4]], 4, PAD, (t, ms, d, v) => padChord(r.ctx, t, ms, d, v * 0.16, keys, 1300));

  // E-minor pentatonic lead, 4-bar phrase over the second groove.
  const LEAD: readonly NoteEvent[] = [
    [0, 0, 76, 1, 0.7], [0, 2, 74, 1, 0.6], [0, 4, 71, 2, 0.8], [0, 8, 69, 1, 0.6],
    [0, 10, 67, 2, 0.7], [0, 14, 64, 2, 0.6],
    [1, 0, 67, 1, 0.6], [1, 2, 69, 1, 0.6], [1, 4, 71, 3, 0.8], [1, 10, 74, 1, 0.7], [1, 12, 76, 3, 0.8],
    [2, 0, 76, 1, 0.7], [2, 2, 74, 1, 0.6], [2, 4, 71, 2, 0.8], [2, 8, 74, 1, 0.65],
    [2, 10, 76, 2, 0.75], [2, 14, 79, 1, 0.6],
    [3, 0, 74, 2, 0.75], [3, 4, 71, 2, 0.7], [3, 8, 69, 2, 0.65], [3, 12, 64, 4, 0.7],
  ];
  eachNote(r, [[16, 12]], 4, LEAD, (t, m, d, v) => leadNote(r.ctx, t, m, d, v * 0.3, lead));
}

/* ───────────────────────────── ORBITAL DISCO ─────────────────────────────
 * 124 BPM italo in A minor. Same 32-bar arc; the arp lead owns bars 20–27.
 */
function buildOrbital(r: Rig): void {
  const hats = panned(r.ctx, 0.16, r.drums);
  const claps = panned(r.ctx, -0.12, r.drums);
  const pads = panned(r.ctx, 0.1, r.music);
  const lead = panned(r.ctx, -0.14, r.music);
  breakdownSweep(r, 12, 16);

  const GROOVE: readonly Span[] = [[4, 8], [16, 12]];

  eachStep(r, [[0, 4], ...GROOVE, [28, 4]], "f...d...f...d...", (t, v) => kick(r, t, v * 0.9, r.drums));
  eachStep(r, [[2, 2], ...GROOVE], "....e.......e...", (t, v) => clap(r, t, v * 0.7, claps));
  eachStep(
    r,
    [[0, 4], ...GROOVE, [28, 2]],
    "8..38..38..38..3",
    (t, v) => hat(r, t, v * 0.28 * (0.85 + r.rand() * 0.3), false, hats),
    0.04,
  );
  eachStep(r, [[2, 2], ...GROOVE, [28, 2]], "..b...b...b...b.", (t, v) =>
    hat(r, t, v * 0.3 * (0.9 + r.rand() * 0.2), true, hats));

  // Octave-jumping 8th-note bass over Am · Am · F · G.
  const ROOTS = [33, 33, 29, 31] as const;
  const BASS: NoteEvent[] = [];
  ROOTS.forEach((root, bar) => {
    for (let e = 0; e < 8; e++) {
      BASS.push([bar, e * 2, e % 2 === 1 ? root + 12 : root, 1, e % 2 === 1 ? 0.7 : 0.95]);
    }
  });
  eachNote(r, [[4, 8], [12, 4], [16, 12], [28, 2]], 4, BASS, (t, m, d, v) =>
    bassNote(r.ctx, t, m, d * 0.8, v * 0.5, r.bassBus));

  // Saw string pad, one chord per bar (second Am gets an add9 colour).
  const PAD: readonly ChordEvent[] = [
    [0, 0, [57, 60, 64, 69], 16, 0.5], [1, 0, [57, 60, 64, 71], 16, 0.5],
    [2, 0, [53, 57, 60, 65], 16, 0.5], [3, 0, [55, 59, 62, 67], 16, 0.55],
  ];
  eachChord(r, [[4, 8], [12, 4], [16, 12]], 4, PAD, (t, ms, d, v) =>
    padChord(r.ctx, t, ms, d, v * 0.15, pads, 1800));

  // 16th arpeggio over the chord tones, last 8 bars of the second groove.
  const TONES: readonly (readonly number[])[] = [
    [69, 72, 76, 81], [69, 72, 76, 81], [65, 69, 72, 77], [67, 71, 74, 79],
  ];
  const ARP: NoteEvent[] = [];
  TONES.forEach((tones, bar) => {
    for (let step = 0; step < 16; step++) {
      const m = tones[step % 4];
      if (m !== undefined) ARP.push([bar, step, m, 1, step % 4 === 0 ? 0.75 : 0.5]);
    }
  });
  eachNote(r, [[20, 8]], 4, ARP, (t, m, d, v) => leadNote(r.ctx, t, m, d * 0.9, v * 0.28, lead));
}

/* ───────────────────────────── public: demo tracks ───────────────────────────── */

export function demoTracks(): DemoTrackSpec[] {
  return [
    {
      id: "demo-boogie",
      title: "GLITTER BRIDGE",
      bpm: 102,
      bars: 32,
      render: (sampleRate) => renderTrack(102, 32, sampleRate, buildBoogie),
    },
    {
      id: "demo-orbital",
      title: "ORBITAL DISCO",
      bpm: 124,
      bars: 32,
      render: (sampleRate) => renderTrack(124, 32, sampleRate, buildOrbital),
    },
  ];
}

/* ───────────────────────────── sampler kit ───────────────────────────── */

interface PadSpec {
  id: SampleId;
  label: string;
  tint: Tint;
  gated: boolean;
  seconds: number;
  build: (s: Synth, dest: AudioNode) => void;
}

/** Classic 808-style cowbell: two squares through a band-pass. */
function buildCowbell(s: Synth, dest: AudioNode): void {
  const bp = biquad(s.ctx, "bandpass", 1250, 1);
  const g = s.ctx.createGain();
  g.gain.setValueAtTime(1, 0);
  g.gain.exponentialRampToValueAtTime(0.4, 0.035);
  g.gain.exponentialRampToValueAtTime(0.001, 0.38);
  bp.connect(g).connect(dest);
  for (const hz of [540, 800]) {
    const osc = s.ctx.createOscillator();
    osc.type = "square";
    osc.frequency.value = hz;
    const og = s.ctx.createGain();
    og.gain.value = 0.5;
    osc.connect(og).connect(bp);
    osc.start(0);
    osc.stop(0.4);
  }
}

/** Detuned saw stack with a rising bend into a heavy band-pass. */
function buildAirhorn(s: Synth, dest: AudioNode): void {
  const bp = biquad(s.ctx, "bandpass", 950, 2.5);
  const g = s.ctx.createGain();
  g.gain.setValueAtTime(1, 0);
  g.gain.setValueAtTime(1, 0.85);
  g.gain.linearRampToValueAtTime(0, 1.15);
  bp.connect(g).connect(dest);
  for (const det of [-18, -6, 6, 18]) {
    const osc = s.ctx.createOscillator();
    osc.type = "sawtooth";
    osc.detune.value = det;
    osc.frequency.setValueAtTime(392, 0);
    osc.frequency.exponentialRampToValueAtTime(466, 0.12);
    osc.frequency.setValueAtTime(466, 0.8);
    osc.frequency.exponentialRampToValueAtTime(415, 1.1);
    const og = s.ctx.createGain();
    og.gain.value = 0.3;
    osc.connect(og).connect(bp);
    osc.start(0);
    osc.stop(1.18);
  }
}

/** Formant "yeah": three saw voices through F1/F2/F3 band-passes. */
function buildVox(s: Synth, dest: AudioNode): void {
  const g = s.ctx.createGain();
  g.gain.setValueAtTime(1, 0);
  g.gain.setValueAtTime(1, 0.22);
  g.gain.linearRampToValueAtTime(0, 0.44);
  g.connect(dest);
  for (const [freq, lvl, q, det] of [[730, 1, 7, 0], [1090, 0.55, 9, 6], [2440, 0.3, 11, -6]] as const) {
    const osc = s.ctx.createOscillator();
    osc.type = "sawtooth";
    osc.detune.value = det;
    osc.frequency.setValueAtTime(185, 0);
    osc.frequency.exponentialRampToValueAtTime(125, 0.4);
    const bp = biquad(s.ctx, "bandpass", freq, q);
    const og = s.ctx.createGain();
    og.gain.value = lvl;
    osc.connect(bp).connect(og).connect(g);
    osc.start(0);
    osc.stop(0.46);
  }
}

/** Noise + saw through a resonant rising band-pass with accelerating tremolo. */
function buildRiser(s: Synth, dest: AudioNode): void {
  const bp = biquad(s.ctx, "bandpass", 200, 6);
  bp.frequency.setValueAtTime(200, 0);
  bp.frequency.exponentialRampToValueAtTime(4200, 2.45);
  const trem = s.ctx.createGain();
  trem.gain.value = 0.65;
  const lfo = s.ctx.createOscillator();
  lfo.type = "sine";
  lfo.frequency.setValueAtTime(4, 0);
  lfo.frequency.linearRampToValueAtTime(18, 2.45);
  const depth = s.ctx.createGain();
  depth.gain.value = 0.35;
  lfo.connect(depth).connect(trem.gain);
  lfo.start(0);
  lfo.stop(2.5);
  const g = s.ctx.createGain();
  g.gain.setValueAtTime(0.5, 0);
  g.gain.linearRampToValueAtTime(1, 2.3);
  g.gain.linearRampToValueAtTime(0, 2.5);
  bp.connect(trem).connect(g).connect(dest);
  const nz = noiseSource(s, 0, 2.5);
  const ng = s.ctx.createGain();
  ng.gain.value = 0.8;
  nz.connect(ng).connect(bp);
  const saw = s.ctx.createOscillator();
  saw.type = "sawtooth";
  saw.frequency.setValueAtTime(70, 0);
  saw.frequency.exponentialRampToValueAtTime(560, 2.45);
  const sg = s.ctx.createGain();
  sg.gain.value = 0.5;
  saw.connect(sg).connect(bp);
  saw.start(0);
  saw.stop(2.5);
  // Short broadband tick so the pad speaks the instant it is struck.
  const tick = noiseSource(s, 0, 0.005);
  const hp = biquad(s.ctx, "highpass", 1000, 0.7);
  const tg = s.ctx.createGain();
  tg.gain.setValueAtTime(0.5, 0);
  tg.gain.linearRampToValueAtTime(0, 0.005);
  tick.connect(hp).connect(tg).connect(dest);
}

const KIT: readonly PadSpec[] = [
  { id: "kick", label: "KICK", tint: "hazard", gated: false, seconds: 0.45, build: (s, d) => kick(s, 0, 1, d) },
  { id: "snare", label: "SNARE", tint: "yellow", gated: false, seconds: 0.3, build: (s, d) => snare(s, 0, 1, d) },
  { id: "clap", label: "CLAP", tint: "bone", gated: false, seconds: 0.35, build: (s, d) => clap(s, 0, 1, d) },
  { id: "hat", label: "HAT", tint: "cyan", gated: false, seconds: 0.12, build: (s, d) => hat(s, 0, 1, false, d) },
  { id: "cowbell", label: "BELL", tint: "green", gated: false, seconds: 0.4, build: buildCowbell },
  { id: "airhorn", label: "HORN", tint: "red", gated: true, seconds: 1.2, build: buildAirhorn },
  { id: "vox", label: "YEAH", tint: "magenta", gated: false, seconds: 0.5, build: buildVox },
  { id: "riser", label: "RISER", tint: "hazard", gated: true, seconds: 2.5, build: buildRiser },
];

async function renderPad(sampleRate: number, spec: PadSpec): Promise<SamplePad> {
  const ctx = new OfflineAudioContext(1, Math.max(1, Math.round(spec.seconds * sampleRate)), sampleRate);
  const rand = lcg(0x51ab5eed ^ spec.seconds * 1000);
  const s: Synth = { ctx, noise: makeNoise(ctx, spec.seconds, rand), rand };
  spec.build(s, ctx.destination);
  const buffer = await ctx.startRendering();
  normalizePeak(buffer, 0.9);
  return { id: spec.id, label: spec.label, tint: spec.tint, buffer, gated: spec.gated };
}

export function renderSamplerKit(sampleRate: number): Promise<SamplePad[]> {
  return Promise.all(KIT.map((spec) => renderPad(sampleRate, spec)));
}

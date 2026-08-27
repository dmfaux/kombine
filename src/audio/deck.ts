import type { DeckId, DeckState, LevelFrame, LoopState, Track } from "../types";
import { FxUnit } from "./fx";

/** EQ knob travel. The bottom of the range is a full kill, like real DJ gear. */
const EQ_MIN_DB = -26;
const EQ_MAX_DB = 6;
const EQ_KILL_DB = -60;

/** Rate ramps. Short enough to feel instant, long enough to avoid a click. */
const RAMP_START = 0.014;
const RAMP_STOP = 0.05;
const RAMP_SCRATCH = 0.008;
const RAMP_RELEASE = 0.07;

const CUE_COUNT = 4;

function dbToGain(db: number): number {
  return Math.pow(10, db / 20);
}

/**
 * One playback deck: the worklet player plus its whole channel strip.
 *
 * Transport is expressed entirely through the worklet's `rate` AudioParam —
 * play, pause, pitch, brake, pitch bend and scratch are all just different
 * ramps on one number, and the worklet integrates it into a sample position.
 * That is what makes reverse scratching and sample-accurate loops fall out for
 * free instead of needing a separate code path each.
 */
export class Deck {
  readonly id: DeckId;
  readonly fx: FxUnit;
  /** Post-fader tap; the engine wires this into the crossfader. */
  readonly output: GainNode;
  /** Pre-fader tap used by the pre-listen (CUE) bus. */
  readonly monitor: GainNode;

  track: Track | null = null;

  private readonly ctx: AudioContext;
  private readonly node: AudioWorkletNode;
  private readonly rateParam: AudioParam;
  private readonly trim: GainNode;
  private readonly eqLow: BiquadFilterNode;
  private readonly eqMid: BiquadFilterNode;
  private readonly eqHigh: BiquadFilterNode;
  private readonly lp: BiquadFilterNode;
  private readonly hp: BiquadFilterNode;
  private readonly volume: GainNode;
  private readonly analyser: AnalyserNode;
  private readonly samples: Float32Array;

  private pitchPercent = 0;
  /**
   * Tempo multiplier applied by SYNC, on top of the pitch fader. Kept separate
   * so a beginner can beat-match tracks that are 20% apart (well outside the
   * ±8% fader) and still nudge with the fader afterwards.
   */
  private syncRatio = 1;
  private bend = 0;
  private playing = false;
  private scratching = false;
  private scratchRate = 0;
  private synced = false;
  /** In-flight tempo ride; see `glideToRatio`. */
  private glide: { from: number; to: number; startedAt: number; duration: number } | null = null;
  /** True when the running ride should drop SYNC once it lands. */
  private releasing = false;

  private posAtReport = 0;
  private clockAtReport = 0;
  private reportedRate = 0;

  private readonly cues: (number | null)[] = new Array(CUE_COUNT).fill(null);
  private cuePoint = 0;
  private loopState: LoopState = { enabled: false, start: 0, end: 0, beats: null };

  private peakHold = 0;
  private clipUntil = 0;

  onEnded: (() => void) | null = null;

  constructor(ctx: AudioContext, id: DeckId) {
    this.ctx = ctx;
    this.id = id;

    this.node = new AudioWorkletNode(ctx, "deck-processor", {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    });
    const rate = this.node.parameters.get("rate");
    if (!rate) throw new Error("deck-processor is missing its rate parameter");
    this.rateParam = rate;
    this.node.port.onmessage = (event) => this.onWorkletMessage(event.data);

    this.trim = ctx.createGain();
    this.eqLow = ctx.createBiquadFilter();
    this.eqLow.type = "lowshelf";
    this.eqLow.frequency.value = 220;
    this.eqMid = ctx.createBiquadFilter();
    this.eqMid.type = "peaking";
    this.eqMid.frequency.value = 1000;
    this.eqMid.Q.value = 0.9;
    this.eqHigh = ctx.createBiquadFilter();
    this.eqHigh.type = "highshelf";
    this.eqHigh.frequency.value = 3200;

    this.lp = ctx.createBiquadFilter();
    this.lp.type = "lowpass";
    this.lp.frequency.value = 22050;
    this.hp = ctx.createBiquadFilter();
    this.hp.type = "highpass";
    this.hp.frequency.value = 20;

    this.fx = new FxUnit(ctx);
    this.volume = ctx.createGain();
    this.volume.gain.value = 0.8;
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 1024;
    this.analyser.smoothingTimeConstant = 0;
    this.samples = new Float32Array(this.analyser.fftSize);

    this.output = ctx.createGain();
    this.monitor = ctx.createGain();

    this.node
      .connect(this.trim)
      .connect(this.eqLow)
      .connect(this.eqMid)
      .connect(this.eqHigh)
      .connect(this.lp)
      .connect(this.hp)
      .connect(this.fx.input);
    this.fx.output.connect(this.monitor);
    this.fx.output.connect(this.volume).connect(this.output);
    this.volume.connect(this.analyser);
  }

  /* ─────────────────────────── loading ─────────────────────────── */

  /**
   * Hands raw PCM to the worklet. The Float32Arrays are transferred, not
   * copied: a five-minute stereo track is ~100 MB and an iPad cannot afford two
   * copies of it. Callers must not touch `channels` afterwards.
   */
  load(track: Track, channels: Float32Array[]): void {
    this.track = track;
    this.playing = false;
    this.synced = false;
    this.syncRatio = 1;
    this.glide = null;
    this.releasing = false;
    this.scratching = false;
    this.bend = 0;
    this.posAtReport = 0;
    this.clockAtReport = this.ctx.currentTime;
    this.reportedRate = 0;
    this.cues.fill(null);
    this.cuePoint = track.analysis.beatOffset;
    this.loopState = { enabled: false, start: 0, end: 0, beats: null };
    this.rateParam.cancelScheduledValues(this.ctx.currentTime);
    this.rateParam.setValueAtTime(0, this.ctx.currentTime);
    this.node.port.postMessage(
      { type: "load", channels, sampleRate: track.sampleRate },
      channels.map((c) => c.buffer),
    );
    this.node.port.postMessage({ type: "loop", enabled: false, start: 0, end: 0 });
    this.fx.setBeatPeriod(60 / track.analysis.bpm);
  }

  eject(): void {
    this.stop();
    this.track = null;
    this.cues.fill(null);
    this.loopState = { enabled: false, start: 0, end: 0, beats: null };
    this.node.port.postMessage({ type: "clear" });
    this.fx.reset();
  }

  /* ─────────────────────────── transport ─────────────────────────── */

  get isPlaying(): boolean {
    return this.playing;
  }

  /** Rate the deck runs at when playing, before bend and scratch. */
  get nominalRate(): number {
    return this.syncRatio * (1 + this.pitchPercent / 100);
  }

  play(): void {
    if (!this.track || this.playing) return;
    this.playing = true;
    this.applyRate(RAMP_START);
  }

  stop(): void {
    if (!this.playing) return;
    this.playing = false;
    this.applyRate(RAMP_STOP);
  }

  toggle(): void {
    if (this.playing) this.stop();
    else this.play();
  }

  seek(position: number): void {
    if (!this.track) return;
    const clamped = Math.min(Math.max(position, 0), this.track.duration);
    this.posAtReport = clamped;
    this.clockAtReport = this.ctx.currentTime;
    this.node.port.postMessage({ type: "seek", position: clamped });
  }

  /** CDJ-style cue: from playing it drops back to the cue point and stops. */
  cueDown(): void {
    if (!this.track) return;
    if (this.playing) {
      this.stop();
      this.seek(this.cuePoint);
      return;
    }
    const atCue = Math.abs(this.position - this.cuePoint) < 0.02;
    if (!atCue) {
      this.cuePoint = this.quantizeToBeat(this.position);
      this.seek(this.cuePoint);
      return;
    }
    // Held preview from the cue point.
    this.playing = true;
    this.applyRate(RAMP_START);
  }

  cueUp(): void {
    if (!this.track || !this.playing) return;
    const atCuePreview = this.position > this.cuePoint;
    if (!atCuePreview) return;
    this.playing = false;
    this.applyRate(RAMP_STOP);
    this.seek(this.cuePoint);
  }

  /* ─────────────────────────── pitch & sync ─────────────────────────── */

  get pitch(): number {
    return this.pitchPercent;
  }

  /** `fromSync` keeps the SYNC lamp lit; a manual move breaks sync. */
  setPitch(percent: number, fromSync = false): void {
    this.pitchPercent = Math.min(8, Math.max(-8, percent));
    if (!fromSync) {
      this.synced = false;
      // A hand on the pitch fader outranks an automated ride.
      this.glide = null;
      this.releasing = false;
    }
    this.applyRate(RAMP_START);
    this.retuneFx();
  }

  setSyncRatio(ratio: number): void {
    this.glide = null;
    this.releasing = false;
    this.syncRatio = Math.min(2, Math.max(0.5, ratio));
    this.applyRate(RAMP_START);
    this.retuneFx();
  }

  /**
   * Rides the tempo to `targetRatio` over `beats` beats rather than stepping.
   *
   * The path is exponential in the ratio, because perceived tempo (like pitch)
   * is logarithmic: a linear rate ramp lurches at the start and crawls at the
   * end, while a constant-ratio ramp changes at a steady musical rate. A
   * stopped deck has nothing to hear, so it just takes the new ratio.
   */
  glideToRatio(targetRatio: number, beats: number): void {
    const target = Math.min(2, Math.max(0.5, targetRatio));
    if (!this.track || !this.playing || Math.abs(this.syncRatio - target) < 1e-4) {
      this.setSyncRatio(target);
      return;
    }
    const secondsPerBeat = 60 / (this.track.analysis.bpm * this.nominalRate);
    this.glide = {
      from: this.syncRatio,
      to: target,
      startedAt: this.ctx.currentTime,
      duration: Math.max(0.25, beats * secondsPerBeat),
    };
  }

  /** Hands the deck back its own tempo over `beats` beats, then drops SYNC. */
  releaseSync(beats: number): void {
    this.glideToRatio(1, beats);
    if (this.glide) this.releasing = true;
    else this.synced = false;
  }

  /** Advances an in-flight tempo ride. Returns true while one is running. */
  advanceGlide(): boolean {
    const g = this.glide;
    if (!g) return false;
    const elapsed = this.ctx.currentTime - g.startedAt;
    const t = Math.min(1, Math.max(0, elapsed / g.duration));
    // Smoothstep removes the corner at both ends of the exponential path.
    const eased = t * t * (3 - 2 * t);
    this.syncRatio = g.from * Math.pow(g.to / g.from, eased);
    this.applyRate(RAMP_START);
    this.retuneFx();
    if (t >= 1) {
      this.syncRatio = g.to;
      this.glide = null;
      if (this.releasing) {
        this.releasing = false;
        this.synced = false;
      }
      return false;
    }
    return true;
  }

  get isRidingTempo(): boolean {
    return this.glide !== null;
  }

  private retuneFx(): void {
    if (this.track) this.fx.setBeatPeriod(60 / (this.track.analysis.bpm * this.nominalRate));
  }

  get isSynced(): boolean {
    return this.synced;
  }

  markSynced(value: boolean): void {
    this.synced = value;
  }

  /** Outer-ring pitch bend, -1..1, released back to 0. */
  setBend(amount: number): void {
    this.bend = Math.min(1, Math.max(-1, amount));
    if (!this.scratching) this.applyRate(RAMP_SCRATCH);
  }

  /* ─────────────────────────── scratch ─────────────────────────── */

  grabPlatter(): void {
    if (!this.track) return;
    this.scratching = true;
    this.scratchRate = 0;
    this.applyRate(RAMP_SCRATCH);
  }

  /** `velocity` is a signed multiple of nominal speed; negative plays backwards. */
  movePlatter(velocity: number): void {
    if (!this.scratching) return;
    this.scratchRate = Math.min(4, Math.max(-4, velocity));
    this.applyRate(RAMP_SCRATCH);
  }

  releasePlatter(): void {
    if (!this.scratching) return;
    this.scratching = false;
    this.scratchRate = 0;
    this.applyRate(RAMP_RELEASE);
  }

  get isScratching(): boolean {
    return this.scratching;
  }

  private applyRate(ramp: number): void {
    const now = this.ctx.currentTime;
    const target = this.scratching
      ? this.scratchRate
      : this.playing
        ? this.nominalRate * (1 + this.bend * 0.28)
        : 0;
    this.rateParam.cancelScheduledValues(now);
    this.rateParam.setTargetAtTime(target, now, ramp);
  }

  /* ─────────────────────────── beat grid ─────────────────────────── */

  /** Beat length in track time; unaffected by pitch. */
  get beatPeriod(): number {
    return this.track ? 60 / this.track.analysis.bpm : 0.5;
  }

  /** Effective tempo the listener hears. */
  get bpm(): number {
    return this.track ? this.track.analysis.bpm * this.nominalRate : 0;
  }

  /** Fractional beat index since the first downbeat. */
  beatAt(position: number): number {
    if (!this.track) return 0;
    return (position - this.track.analysis.beatOffset) / this.beatPeriod;
  }

  timeOfBeat(beat: number): number {
    if (!this.track) return 0;
    return this.track.analysis.beatOffset + beat * this.beatPeriod;
  }

  quantizeToBeat(position: number): number {
    if (!this.track) return position;
    return this.timeOfBeat(Math.round(this.beatAt(position)));
  }

  /* ─────────────────────────── cues & loops ─────────────────────────── */

  get cuePoints(): readonly (number | null)[] {
    return this.cues;
  }

  hitCue(index: number): void {
    if (!this.track || index < 0 || index >= CUE_COUNT) return;
    const existing = this.cues[index];
    if (existing == null) {
      this.cues[index] = this.quantizeToBeat(this.position);
      return;
    }
    this.seek(existing);
    if (!this.playing) this.play();
  }

  clearCue(index: number): void {
    if (index < 0 || index >= CUE_COUNT) return;
    this.cues[index] = null;
  }

  get loop(): LoopState {
    return this.loopState;
  }

  setLoopBeats(beats: number): void {
    if (!this.track) return;
    const start = this.timeOfBeat(Math.floor(this.beatAt(this.position)));
    this.applyLoop(start, start + beats * this.beatPeriod, beats);
  }

  halveLoop(): void {
    const l = this.loopState;
    if (!l.enabled || l.beats === null || l.beats <= 0.125) return;
    this.applyLoop(l.start, l.start + ((l.end - l.start) / 2), l.beats / 2);
  }

  doubleLoop(): void {
    const l = this.loopState;
    if (!l.enabled || l.beats === null || l.beats >= 32) return;
    this.applyLoop(l.start, l.start + (l.end - l.start) * 2, l.beats * 2);
  }

  exitLoop(): void {
    this.loopState = { enabled: false, start: 0, end: 0, beats: null };
    this.node.port.postMessage({ type: "loop", enabled: false, start: 0, end: 0 });
  }

  /** Beat jump; inside a loop it moves the whole loop with the playhead. */
  jumpBeats(beats: number): void {
    if (!this.track) return;
    const delta = beats * this.beatPeriod;
    if (this.loopState.enabled) {
      this.applyLoop(
        this.loopState.start + delta,
        this.loopState.end + delta,
        this.loopState.beats,
      );
    }
    this.seek(this.position + delta);
  }

  private applyLoop(start: number, end: number, beats: number | null): void {
    if (!this.track) return;
    const s = Math.max(0, Math.min(start, this.track.duration - 0.05));
    const e = Math.min(this.track.duration, Math.max(s + 0.01, end));
    this.loopState = { enabled: true, start: s, end: e, beats };
    this.node.port.postMessage({ type: "loop", enabled: true, start: s, end: e });
    if (this.position < s || this.position > e) this.seek(s);
  }

  /* ─────────────────────────── mixer strip ─────────────────────────── */

  setTrimDb(db: number): void {
    this.trim.gain.setTargetAtTime(dbToGain(db), this.ctx.currentTime, 0.02);
  }

  setEq(band: "low" | "mid" | "high", db: number): void {
    const node = band === "low" ? this.eqLow : band === "mid" ? this.eqMid : this.eqHigh;
    const value = db <= EQ_MIN_DB + 1 ? EQ_KILL_DB : Math.min(EQ_MAX_DB, db);
    node.gain.setTargetAtTime(value, this.ctx.currentTime, 0.02);
  }

  /** One bipolar knob: left sweeps a low-pass down, right sweeps a high-pass up. */
  setFilter(value: number): void {
    const now = this.ctx.currentTime;
    const v = Math.min(1, Math.max(-1, value));
    if (Math.abs(v) < 0.03) {
      this.lp.frequency.setTargetAtTime(22050, now, 0.02);
      this.hp.frequency.setTargetAtTime(20, now, 0.02);
      this.lp.Q.setTargetAtTime(0.7, now, 0.02);
      this.hp.Q.setTargetAtTime(0.7, now, 0.02);
      return;
    }
    if (v < 0) {
      const t = -v;
      this.lp.frequency.setTargetAtTime(22050 * Math.pow(110 / 22050, t), now, 0.02);
      this.lp.Q.setTargetAtTime(0.7 + t * 5, now, 0.02);
      this.hp.frequency.setTargetAtTime(20, now, 0.02);
    } else {
      this.hp.frequency.setTargetAtTime(20 * Math.pow(3200 / 20, v), now, 0.02);
      this.hp.Q.setTargetAtTime(0.7 + v * 5, now, 0.02);
      this.lp.frequency.setTargetAtTime(22050, now, 0.02);
    }
  }

  setVolume(value: number): void {
    // Slight curve so the bottom of the fader is usable rather than a cliff.
    const v = Math.min(1, Math.max(0, value));
    this.volume.gain.setTargetAtTime(v * v * 0.9 + v * 0.1, this.ctx.currentTime, 0.012);
  }

  setMonitor(on: boolean): void {
    this.monitor.gain.setTargetAtTime(on ? 1 : 0, this.ctx.currentTime, 0.03);
  }

  /* ─────────────────────────── state readout ─────────────────────────── */

  get position(): number {
    if (!this.track) return 0;
    // The worklet reports every ~11 ms; extrapolate between reports so the
    // waveform scrolls smoothly instead of stepping at the message rate.
    const elapsed = this.ctx.currentTime - this.clockAtReport;
    let pos = this.posAtReport + elapsed * this.reportedRate;
    const l = this.loopState;
    if (l.enabled && this.reportedRate > 0 && pos > l.end) {
      const span = l.end - l.start;
      pos = l.start + ((pos - l.start) % span);
    }
    return Math.min(Math.max(pos, 0), this.track.duration);
  }

  /** Fills `out` from the post-fader analyser. Allocation-free. */
  readLevel(out: LevelFrame): void {
    this.analyser.getFloatTimeDomainData(this.samples);
    let peak = 0;
    let sum = 0;
    for (let i = 0; i < this.samples.length; i++) {
      const s = this.samples[i] ?? 0;
      const a = s < 0 ? -s : s;
      if (a > peak) peak = a;
      sum += s * s;
    }
    const rms = Math.sqrt(sum / this.samples.length);
    const now = performance.now();
    if (peak >= 0.999) this.clipUntil = now + 600;
    this.peakHold = peak > this.peakHold ? peak : this.peakHold - 0.012;
    out.peak = Math.max(0, Math.min(1, this.peakHold));
    // ~ -30 dBFS floor maps to the bottom of the meter.
    out.rms = Math.max(0, Math.min(1, Math.pow(rms, 0.55) * 1.6));
    out.clip = now < this.clipUntil;
  }

  writeState(out: DeckState, level: LevelFrame): void {
    const position = this.position;
    out.id = this.id;
    out.track = this.track;
    out.position = position;
    out.playing = this.playing;
    out.rate = this.reportedRate;
    out.pitch = this.pitchPercent;
    out.bpm = this.bpm;
    const beat = this.track ? this.beatAt(position) : 0;
    out.beat = beat;
    out.beatPhase = beat - Math.floor(beat);
    out.loop = this.loopState;
    out.cues = this.cues;
    out.cuePoint = this.cuePoint;
    out.synced = this.synced;
    out.scratching = this.scratching;
    out.level.peak = level.peak;
    out.level.rms = level.rms;
  }

  private onWorkletMessage(data: unknown): void {
    if (typeof data !== "object" || data === null || !("type" in data)) return;
    const type = data.type;
    if (type === "position") {
      if ("position" in data && typeof data.position === "number") {
        this.posAtReport = data.position;
      }
      if ("rate" in data && typeof data.rate === "number") {
        this.reportedRate = data.rate;
      }
      this.clockAtReport = this.ctx.currentTime;
    } else if (type === "ended") {
      this.playing = false;
      this.applyRate(RAMP_STOP);
      this.onEnded?.();
    }
  }
}

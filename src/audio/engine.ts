import type { DeckId, LevelFrame, SampleId, SamplePad } from "../types";
import { Deck } from "./deck";

export type CrossfaderCurve = "smooth" | "linear" | "sharp";

const CURVE_LABELS: Record<CrossfaderCurve, string> = {
  smooth: "SMOOTH",
  linear: "LINEAR",
  sharp: "SHARP",
};

export const CROSSFADER_CURVES = Object.keys(CURVE_LABELS) as CrossfaderCurve[];
export { CURVE_LABELS };

/** Preferred first: Opus in WebM. Safari only offers MP4/AAC. */
const RECORDER_MIMES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4;codecs=mp4a.40.2",
  "audio/mp4",
];

const WORKLET_URL = `${import.meta.env.BASE_URL}worklets/deck-processor.js`;

interface SamplerVoice {
  source: AudioBufferSourceNode;
  gain: GainNode;
}

/**
 * The mixer itself: two decks into a crossfader, a pre-listen bus that can
 * duck the programme, a limiter on the master so a beginner cannot hand a
 * clipped signal to the speakers, and a tap for recording the set.
 */
export class Engine {
  readonly ctx: AudioContext;
  readonly decks: Record<DeckId, Deck>;

  private readonly xf: Record<DeckId, GainNode>;
  private readonly programme: GainNode;
  private readonly cueBus: GainNode;
  private readonly sum: GainNode;
  private readonly masterGain: GainNode;
  private readonly limiter: DynamicsCompressorNode;
  private readonly masterAnalyser: AnalyserNode;
  private readonly masterSamples: Float32Array;
  private readonly samplerGain: GainNode;
  private readonly recordDest: MediaStreamAudioDestinationNode;

  private curve: CrossfaderCurve = "smooth";
  private crossfader = 0;
  private monitoring: Record<DeckId, boolean> = { a: false, b: false };

  private kit: Partial<Record<SampleId, SamplePad>> = {};
  private readonly voices: Partial<Record<SampleId, SamplerVoice>> = {};

  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private recordStartedAt = 0;

  private masterPeakHold = 0;
  private masterClipUntil = 0;

  private constructor(ctx: AudioContext) {
    this.ctx = ctx;

    this.sum = ctx.createGain();
    this.programme = ctx.createGain();
    this.cueBus = ctx.createGain();
    this.masterGain = ctx.createGain();
    this.masterGain.gain.value = 0.85;

    // A limiter, not a compressor voice: fast attack, high ratio, just enough
    // release to stay musical when two loud tracks overlap mid-transition.
    this.limiter = ctx.createDynamicsCompressor();
    this.limiter.threshold.value = -3;
    this.limiter.knee.value = 2;
    this.limiter.ratio.value = 12;
    this.limiter.attack.value = 0.003;
    this.limiter.release.value = 0.16;

    this.masterAnalyser = ctx.createAnalyser();
    this.masterAnalyser.fftSize = 1024;
    this.masterAnalyser.smoothingTimeConstant = 0;
    this.masterSamples = new Float32Array(this.masterAnalyser.fftSize);

    this.samplerGain = ctx.createGain();
    this.samplerGain.gain.value = 0.7;

    this.decks = { a: new Deck(ctx, "a"), b: new Deck(ctx, "b") };
    this.xf = { a: ctx.createGain(), b: ctx.createGain() };

    for (const id of ["a", "b"] as const) {
      this.decks[id].output.connect(this.xf[id]);
      this.xf[id].connect(this.programme);
      this.decks[id].monitor.connect(this.cueBus);
      this.decks[id].setMonitor(false);
    }

    this.programme.connect(this.sum);
    this.cueBus.connect(this.sum);
    this.samplerGain.connect(this.sum);
    this.sum.connect(this.masterGain).connect(this.limiter);
    this.limiter.connect(this.masterAnalyser);
    this.limiter.connect(ctx.destination);

    this.recordDest = ctx.createMediaStreamDestination();
    this.limiter.connect(this.recordDest);

    this.applyCrossfader();
  }

  static async create(): Promise<Engine> {
    // AudioWorklet requires Safari 14.1+, which already ships unprefixed
    // AudioContext, so there is no prefixed fallback worth carrying.
    const ctx = new AudioContext({ latencyHint: "interactive" });
    // `audioWorklet` is only exposed in a secure context. Plain HTTP on a LAN
    // address — exactly how you reach a dev server from an iPad — leaves it
    // undefined, and the raw failure reads as an unrelated TypeError. Say what
    // is actually wrong instead.
    if (!ctx.audioWorklet) {
      const insecure = !window.isSecureContext;
      throw new Error(
        insecure
          ? `Kombine's audio engine needs a secure connection. This page is on ${location.protocol}//${location.host}, and browsers only expose AudioWorklet over https:// or on localhost. Restart the server with "npm run dev:device", reload over https, and accept the certificate once.`
          : "This browser has no AudioWorklet support. Kombine needs Safari 14.1+, Chrome 66+ or Firefox 76+.",
      );
    }
    await ctx.audioWorklet.addModule(WORKLET_URL);
    return new Engine(ctx);
  }

  /** Safari suspends the context until a real gesture; call from a listener. */
  async resume(): Promise<void> {
    if (this.ctx.state !== "running") await this.ctx.resume();
  }

  /* ─────────────────────────── crossfader ─────────────────────────── */

  /** -1 = hard A, 0 = both, +1 = hard B. */
  setCrossfader(value: number): void {
    this.crossfader = Math.min(1, Math.max(-1, value));
    this.applyCrossfader();
  }

  get crossfaderValue(): number {
    return this.crossfader;
  }

  setCurve(curve: CrossfaderCurve): void {
    this.curve = curve;
    this.applyCrossfader();
  }

  private applyCrossfader(): void {
    const t = (this.crossfader + 1) / 2;
    let ga: number;
    let gb: number;
    switch (this.curve) {
      case "linear":
        ga = 1 - t;
        gb = t;
        break;
      case "sharp":
        // Both channels stay open across the middle so the fader can be used
        // as a cut/transformer for scratch tricks.
        ga = Math.min(1, Math.max(0, (0.5 - t) * 8 + 1));
        gb = Math.min(1, Math.max(0, (t - 0.5) * 8 + 1));
        break;
      case "smooth":
      default:
        // Constant power: no level dip when both decks are up.
        ga = Math.cos((t * Math.PI) / 2);
        gb = Math.sin((t * Math.PI) / 2);
        break;
    }
    const now = this.ctx.currentTime;
    this.xf.a.gain.setTargetAtTime(ga, now, 0.008);
    this.xf.b.gain.setTargetAtTime(gb, now, 0.008);
  }

  /* ─────────────────────────── master & cue ─────────────────────────── */

  setMasterLevel(value: number): void {
    const v = Math.min(1, Math.max(0, value));
    this.masterGain.gain.setTargetAtTime(v * v * 1.1, this.ctx.currentTime, 0.02);
  }

  setMonitor(id: DeckId, on: boolean): void {
    this.monitoring[id] = on;
    this.decks[id].setMonitor(on);
    const any = this.monitoring.a || this.monitoring.b;
    // Pre-listen has to be audible on a single stereo output, so the programme
    // ducks instead of routing to a second (non-existent) headphone device.
    this.programme.gain.setTargetAtTime(any ? 0.2 : 1, this.ctx.currentTime, 0.04);
  }

  isMonitoring(id: DeckId): boolean {
    return this.monitoring[id];
  }

  readMasterLevel(out: LevelFrame): void {
    this.masterAnalyser.getFloatTimeDomainData(this.masterSamples);
    let peak = 0;
    let sum = 0;
    for (let i = 0; i < this.masterSamples.length; i++) {
      const s = this.masterSamples[i] ?? 0;
      const a = s < 0 ? -s : s;
      if (a > peak) peak = a;
      sum += s * s;
    }
    const now = performance.now();
    if (peak >= 0.999) this.masterClipUntil = now + 600;
    this.masterPeakHold = peak > this.masterPeakHold ? peak : this.masterPeakHold - 0.012;
    out.peak = Math.max(0, Math.min(1, this.masterPeakHold));
    out.rms = Math.max(0, Math.min(1, Math.pow(Math.sqrt(sum / this.masterSamples.length), 0.55) * 1.6));
    out.clip = now < this.masterClipUntil;
  }

  /* ─────────────────────────── sync ─────────────────────────── */

  /**
   * Matches `follower` to `leader` in tempo and beat phase.
   * Returns false when either deck has no analysed beat grid to work from.
   */
  sync(follower: DeckId, leader: DeckId): boolean {
    const f = this.decks[follower];
    const l = this.decks[leader];
    if (!f.track || !l.track || l.bpm <= 0) return false;

    f.setSyncRatio(l.bpm / f.track.analysis.bpm);
    f.markSynced(true);

    // Phase-align by nudging the follower to the nearest matching beat. Half a
    // beat is the worst case, which is imperceptible as a jump at mix volume.
    const drift = l.beatAt(l.position) - f.beatAt(f.position);
    let delta = drift % 1;
    if (delta > 0.5) delta -= 1;
    if (delta < -0.5) delta += 1;
    f.seek(f.position + delta * f.beatPeriod);
    return true;
  }

  /** Beat offset of `a` relative to `b`, in beats, or null if unknowable. */
  drift(from: DeckId, to: DeckId): number | null {
    const f = this.decks[from];
    const t = this.decks[to];
    if (!f.track || !t.track || !f.isPlaying || !t.isPlaying) return null;
    let d = (f.beatAt(f.position) - t.beatAt(t.position)) % 1;
    if (d > 0.5) d -= 1;
    if (d < -0.5) d += 1;
    return d;
  }

  /* ─────────────────────────── sampler ─────────────────────────── */

  loadKit(pads: SamplePad[]): void {
    const next: Partial<Record<SampleId, SamplePad>> = {};
    for (const pad of pads) next[pad.id] = pad;
    this.kit = next;
  }

  get pads(): Partial<Record<SampleId, SamplePad>> {
    return this.kit;
  }

  setSamplerLevel(value: number): void {
    this.samplerGain.gain.setTargetAtTime(
      Math.min(1, Math.max(0, value)),
      this.ctx.currentTime,
      0.02,
    );
  }

  triggerSample(id: SampleId): void {
    const pad = this.kit[id];
    if (!pad) return;
    this.releaseSample(id, true);
    const source = this.ctx.createBufferSource();
    source.buffer = pad.buffer;
    const gain = this.ctx.createGain();
    source.connect(gain).connect(this.samplerGain);
    source.start();
    const voice: SamplerVoice = { source, gain };
    this.voices[id] = voice;
    source.onended = () => {
      if (this.voices[id] === voice) delete this.voices[id];
    };
  }

  releaseSample(id: SampleId, immediate = false): void {
    const voice = this.voices[id];
    if (!voice) return;
    const pad = this.kit[id];
    if (!immediate && pad && !pad.gated) return;
    const now = this.ctx.currentTime;
    voice.gain.gain.cancelScheduledValues(now);
    voice.gain.gain.setTargetAtTime(0, now, 0.02);
    voice.source.stop(now + 0.12);
    delete this.voices[id];
  }

  /* ─────────────────────────── recording ─────────────────────────── */

  get recordingMime(): string | null {
    if (typeof MediaRecorder === "undefined") return null;
    for (const mime of RECORDER_MIMES) {
      if (MediaRecorder.isTypeSupported(mime)) return mime;
    }
    return null;
  }

  get isRecording(): boolean {
    return this.recorder !== null;
  }

  get recordingSeconds(): number {
    return this.recorder ? (performance.now() - this.recordStartedAt) / 1000 : 0;
  }

  startRecording(): boolean {
    const mime = this.recordingMime;
    if (!mime || this.recorder) return false;
    this.chunks = [];
    const recorder = new MediaRecorder(this.recordDest.stream, { mimeType: mime });
    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) this.chunks.push(event.data);
    };
    recorder.start(1000);
    this.recorder = recorder;
    this.recordStartedAt = performance.now();
    return true;
  }

  async stopRecording(): Promise<Blob | null> {
    const recorder = this.recorder;
    if (!recorder) return null;
    this.recorder = null;
    const mime = recorder.mimeType;
    const { promise, resolve } = Promise.withResolvers<void>();
    recorder.onstop = () => resolve();
    recorder.stop();
    await promise;
    const blob = new Blob(this.chunks, { type: mime });
    this.chunks = [];
    return blob;
  }
}

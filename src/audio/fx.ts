import type { FxDescriptor, FxId } from "../types";

export const FX: readonly FxDescriptor[] = [
  { id: "echo", label: "ECHO", hint: "delay time + feedback", tint: "hazard" },
  { id: "reverb", label: "REVERB", hint: "tail brightness", tint: "cyan" },
  { id: "flange", label: "FLANGE", hint: "depth + speed", tint: "magenta" },
  { id: "crush", label: "CRUSH", hint: "bit depth + drive", tint: "yellow" },
];

/** Beat divisions the echo snaps to as AMOUNT sweeps up. */
const ECHO_DIVISIONS = [0.25, 0.5, 0.75, 1] as const;

const RAMP = 0.02;

function setNow(param: AudioParam, value: number, at: number): void {
  param.setTargetAtTime(value, at, RAMP);
}

/**
 * Generates a decaying-noise impulse response. A real convolution reverb needs
 * a real IR; synthesising one keeps the app asset-free while still sounding
 * like a room rather than a comb filter.
 */
function makeImpulse(ctx: BaseAudioContext, seconds: number, decay: number): AudioBuffer {
  const frames = Math.max(1, Math.floor(ctx.sampleRate * seconds));
  const ir = ctx.createBuffer(2, frames, ctx.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const data = ir.getChannelData(ch);
    // Two cascaded one-pole low-passes turn white noise into something with a
    // plausible spectral tilt; the early section is sparser than the tail.
    let lp1 = 0;
    let lp2 = 0;
    for (let i = 0; i < frames; i++) {
      const t = i / frames;
      const envelope = Math.pow(1 - t, decay);
      const noise = Math.random() * 2 - 1;
      lp1 += 0.42 * (noise - lp1);
      lp2 += 0.42 * (lp1 - lp2);
      const early = i < frames * 0.02 ? 1 + (1 - i / (frames * 0.02)) * 2 : 1;
      data[i] = lp2 * envelope * early;
    }
  }
  return ir;
}

/**
 * Bit-crusher transfer curve. Quantising in the waveshaper is cheaper and more
 * stable than resampling, and pairs with a low-pass to fake the lost bandwidth.
 */
function crushCurve(target: Float32Array, steps: number, drive: number): void {
  const n = target.length;
  const q = Math.max(2, Math.round(steps));
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    const shaped = Math.tanh(x * drive) / Math.tanh(drive);
    target[i] = Math.round(shaped * q) / q;
  }
}

/**
 * One insert effect slot per deck. All four effects are built lazily on first
 * selection and then left in the graph with their input gate closed — building
 * on demand keeps a cold start cheap, keeping them alive avoids a click when a
 * DJ toggles the same effect repeatedly.
 */
export class FxUnit {
  readonly input: GainNode;
  readonly output: GainNode;

  private readonly ctx: AudioContext;
  private readonly dry: GainNode;
  private readonly wet: GainNode;
  private readonly send: GainNode;
  private readonly gates: Partial<Record<FxId, GainNode>> = {};

  private active: FxId | null = null;
  private amount = 0.4;
  private mix = 0;
  private beatPeriod = 60 / 120;

  private echoDelay: DelayNode | null = null;
  private echoFeedback: GainNode | null = null;
  private reverbTone: BiquadFilterNode | null = null;
  private flangeDelay: DelayNode | null = null;
  private flangeLfo: OscillatorNode | null = null;
  private flangeDepth: GainNode | null = null;
  private flangeFeedback: GainNode | null = null;
  private crushShaper: WaveShaperNode | null = null;
  private crushTone: BiquadFilterNode | null = null;
  private readonly crushTable = new Float32Array(1024);

  constructor(ctx: AudioContext) {
    this.ctx = ctx;
    this.input = ctx.createGain();
    this.output = ctx.createGain();
    this.dry = ctx.createGain();
    this.wet = ctx.createGain();
    this.send = ctx.createGain();

    this.input.connect(this.dry).connect(this.output);
    this.input.connect(this.send);
    this.wet.connect(this.output);
    this.wet.gain.value = 0;
    this.dry.gain.value = 1;
  }

  /** Keeps the echo locked to the deck's tempo so delays land on the beat. */
  setBeatPeriod(seconds: number): void {
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    this.beatPeriod = seconds;
    if (this.active === "echo") this.applyAmount();
  }

  select(id: FxId | null): void {
    if (this.active === id) return;
    const now = this.ctx.currentTime;
    if (this.active) setNow(this.gateFor(this.active).gain, 0, now);
    this.active = id;
    if (id) {
      this.build(id);
      setNow(this.gateFor(id).gain, 1, now);
      this.applyAmount();
    }
    this.applyMix();
  }

  get selected(): FxId | null {
    return this.active;
  }

  setAmount(value: number): void {
    this.amount = Math.min(1, Math.max(0, value));
    this.applyAmount();
  }

  setMix(value: number): void {
    this.mix = Math.min(1, Math.max(0, value));
    this.applyMix();
  }

  reset(): void {
    this.select(null);
    this.setMix(0);
    this.setAmount(0.4);
  }

  private applyMix(): void {
    const now = this.ctx.currentTime;
    const id = this.active;
    const wet = id ? this.mix : 0;
    // Echo and reverb are parallel sends — the dry signal must survive or the
    // track ducks out. Flange and crush are inserts and cross-fade.
    const parallel = id === "echo" || id === "reverb";
    setNow(this.wet.gain, wet, now);
    setNow(this.dry.gain, parallel ? 1 : 1 - wet, now);
  }

  private applyAmount(): void {
    const now = this.ctx.currentTime;
    const a = this.amount;
    switch (this.active) {
      case "echo": {
        if (!this.echoDelay || !this.echoFeedback) return;
        const idx = Math.min(
          ECHO_DIVISIONS.length - 1,
          Math.floor(a * ECHO_DIVISIONS.length),
        );
        const division = ECHO_DIVISIONS[idx] ?? 0.5;
        setNow(this.echoDelay.delayTime, this.beatPeriod * division, now);
        setNow(this.echoFeedback.gain, 0.25 + a * 0.5, now);
        break;
      }
      case "reverb": {
        if (!this.reverbTone) return;
        setNow(this.reverbTone.frequency, 600 * Math.pow(14000 / 600, a), now);
        break;
      }
      case "flange": {
        if (!this.flangeLfo || !this.flangeDepth || !this.flangeFeedback) return;
        setNow(this.flangeLfo.frequency, 0.15 + a * 2.4, now);
        setNow(this.flangeDepth.gain, 0.0004 + a * 0.0036, now);
        setNow(this.flangeFeedback.gain, 0.25 + a * 0.45, now);
        break;
      }
      case "crush": {
        if (!this.crushShaper || !this.crushTone) return;
        crushCurve(this.crushTable, 2 + (1 - a) * 30, 1 + a * 8);
        this.crushShaper.curve = this.crushTable;
        setNow(this.crushTone.frequency, 16000 * Math.pow(1600 / 16000, a), now);
        break;
      }
      case null:
        break;
    }
  }

  private gateFor(id: FxId): GainNode {
    const existing = this.gates[id];
    if (existing) return existing;
    const gate = this.ctx.createGain();
    gate.gain.value = 0;
    this.send.connect(gate);
    this.gates[id] = gate;
    return gate;
  }

  private build(id: FxId): void {
    const ctx = this.ctx;
    const gate = this.gateFor(id);
    switch (id) {
      case "echo": {
        if (this.echoDelay) return;
        const delay = ctx.createDelay(2);
        const feedback = ctx.createGain();
        const damp = ctx.createBiquadFilter();
        damp.type = "lowpass";
        damp.frequency.value = 4200;
        delay.delayTime.value = this.beatPeriod * 0.5;
        feedback.gain.value = 0.45;
        gate.connect(delay);
        delay.connect(damp).connect(feedback).connect(delay);
        delay.connect(this.wet);
        this.echoDelay = delay;
        this.echoFeedback = feedback;
        break;
      }
      case "reverb": {
        if (this.reverbTone) return;
        const convolver = ctx.createConvolver();
        convolver.buffer = makeImpulse(ctx, 2.4, 2.6);
        const tone = ctx.createBiquadFilter();
        tone.type = "lowpass";
        tone.frequency.value = 6000;
        const predelay = ctx.createDelay(0.2);
        predelay.delayTime.value = 0.018;
        gate.connect(predelay).connect(convolver).connect(tone).connect(this.wet);
        this.reverbTone = tone;
        break;
      }
      case "flange": {
        if (this.flangeDelay) return;
        const delay = ctx.createDelay(0.05);
        delay.delayTime.value = 0.0032;
        const lfo = ctx.createOscillator();
        lfo.type = "triangle";
        lfo.frequency.value = 0.5;
        const depth = ctx.createGain();
        depth.gain.value = 0.0018;
        const feedback = ctx.createGain();
        feedback.gain.value = 0.4;
        lfo.connect(depth).connect(delay.delayTime);
        lfo.start();
        gate.connect(delay);
        delay.connect(feedback).connect(delay);
        delay.connect(this.wet);
        this.flangeDelay = delay;
        this.flangeLfo = lfo;
        this.flangeDepth = depth;
        this.flangeFeedback = feedback;
        break;
      }
      case "crush": {
        if (this.crushShaper) return;
        crushCurve(this.crushTable, 16, 3);
        const shaper = ctx.createWaveShaper();
        shaper.curve = this.crushTable;
        shaper.oversample = "none";
        const tone = ctx.createBiquadFilter();
        tone.type = "lowpass";
        tone.frequency.value = 7000;
        gate.connect(shaper).connect(tone).connect(this.wet);
        this.crushShaper = shaper;
        this.crushTone = tone;
        break;
      }
    }
  }
}

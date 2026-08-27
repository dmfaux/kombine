/**
 * Kombine deck processor — a sample-accurate, scratch-capable buffer player.
 *
 * The main thread expresses play/pause/pitch/scratch/brake purely by ramping
 * the "rate" AudioParam (0 = stopped, negative = reverse); this processor's
 * only job is to integrate that param into a float read cursor and linearly
 * interpolate the loaded PCM. Everything is pre-allocated: process() never
 * creates objects, arrays, or closures.
 */

const MIN_LOOP_SECONDS = 0.008;

class DeckProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: "rate", defaultValue: 0, minValue: -4, maxValue: 4, automationRate: "a-rate" },
    ];
  }

  constructor() {
    super();
    /** @type {Float32Array|null} left/mono source channel */
    this.ch0 = null;
    /** @type {Float32Array|null} right source channel (=== ch0 for mono) */
    this.ch1 = null;
    /** @type {number} total source frames */
    this.frames = 0;
    /** @type {number} source sample rate (track's own, not the context's) */
    this.trackRate = sampleRate;
    /** @type {number} float read cursor, in source sample frames */
    this.cursor = 0;
    /** @type {boolean} true once the end was hit with a positive rate */
    this.ended = false;
    this.loopEnabled = false;
    /** @type {number} loop start, float sample index */
    this.loopStart = 0;
    /** @type {number} loop end (exclusive), float sample index */
    this.loopEnd = 0;
    /** @type {number} rendered-quanta counter for throttled position posts */
    this.quanta = 0;
    /** @type {number} last rate value observed, echoed in position posts */
    this.lastRate = 0;
    // Reused outbound message envelopes so process() never builds literals.
    this.positionMsg = { type: "position", position: 0, rate: 0 };
    this.loadedMsg = { type: "loaded", duration: 0 };
    this.endedMsg = { type: "ended" };
    this.port.onmessage = (event) => {
      this.handleMessage(event.data);
    };
  }

  /** @param {unknown} msg */
  handleMessage(msg) {
    if (msg === null || typeof msg !== "object") return;
    const type = /** @type {{ type?: unknown }} */ (msg).type;
    if (type === "load") {
      const m = /** @type {{ channels?: unknown, sampleRate?: unknown }} */ (msg);
      if (!Array.isArray(m.channels) || m.channels.length === 0) return;
      const ch0 = m.channels[0];
      if (!(ch0 instanceof Float32Array) || ch0.length === 0) return;
      // Sources with >2 channels: use channels 0 and 1; mono: duplicate 0.
      let ch1 = m.channels.length > 1 ? m.channels[1] : ch0;
      if (!(ch1 instanceof Float32Array) || ch1.length !== ch0.length) ch1 = ch0;
      const sr = m.sampleRate;
      this.trackRate = typeof sr === "number" && Number.isFinite(sr) && sr > 0 ? sr : sampleRate;
      this.ch0 = ch0;
      this.ch1 = ch1;
      this.frames = ch0.length;
      this.cursor = 0;
      this.ended = false;
      this.loadedMsg.duration = this.frames / this.trackRate;
      this.port.postMessage(this.loadedMsg);
    } else if (type === "seek") {
      const pos = /** @type {{ position?: unknown }} */ (msg).position;
      if (typeof pos !== "number" || !Number.isFinite(pos)) return;
      const last = this.frames > 0 ? this.frames - 1 : 0;
      let cursor = pos * this.trackRate;
      if (cursor < 0) cursor = 0;
      else if (cursor > last) cursor = last;
      this.cursor = cursor;
      this.ended = false;
    } else if (type === "loop") {
      const m = /** @type {{ enabled?: unknown, start?: unknown, end?: unknown }} */ (msg);
      if (
        m.enabled !== true ||
        typeof m.start !== "number" || !Number.isFinite(m.start) ||
        typeof m.end !== "number" || !Number.isFinite(m.end) ||
        m.end - m.start < MIN_LOOP_SECONDS
      ) {
        this.loopEnabled = false;
        return;
      }
      this.loopStart = (m.start < 0 ? 0 : m.start) * this.trackRate;
      this.loopEnd = m.end * this.trackRate;
      this.loopEnabled = true;
      // A live loop region revives a deck that had run off the end.
      this.ended = false;
    } else if (type === "clear") {
      this.ch0 = null;
      this.ch1 = null;
      this.frames = 0;
      this.cursor = 0;
      this.ended = false;
      this.loopEnabled = false;
    }
  }

  /**
   * @param {Float32Array[][]} _inputs
   * @param {Float32Array[][]} outputs
   * @param {Record<string, Float32Array>} params
   * @returns {boolean}
   */
  process(_inputs, outputs, params) {
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const left = out[0];
    const right = out.length > 1 ? out[1] : left;
    const stereoOut = right !== left;
    const n = left.length;
    const ch0 = this.ch0;
    const ch1 = this.ch1;
    const frames = this.frames;

    if (ch0 === null || ch1 === null || frames === 0) {
      left.fill(0);
      if (stereoOut) right.fill(0);
      this.lastRate = 0;
      return true;
    }

    const rates = params.rate;
    // k-rate collapse: the param array is length 1 when the value is constant.
    const aRate = rates.length > 1;
    let rate = rates[0];
    const last = frames - 1;
    let cursor = this.cursor;
    let ended = this.ended;

    // Resolve effective loop bounds once per quantum; loop points may have
    // been set before the track loaded or past its end.
    let loopOn = this.loopEnabled;
    let loopStart = this.loopStart;
    let loopEnd = this.loopEnd;
    if (loopOn) {
      if (loopStart < 0) loopStart = 0;
      if (loopEnd > frames) loopEnd = frames;
      if (loopEnd - loopStart < MIN_LOOP_SECONDS * this.trackRate) loopOn = false;
    }
    const span = loopEnd - loopStart;

    for (let i = 0; i < n; i++) {
      if (aRate) rate = rates[i];

      if (ended) {
        if (rate < 0) {
          ended = false; // reversing off the end resumes playback
        } else {
          left[i] = 0;
          if (stereoOut) right[i] = 0;
          continue;
        }
      }

      const i0 = cursor | 0;
      const frac = cursor - i0;
      const i1 = i0 < last ? i0 + 1 : last;
      const l0 = ch0[i0];
      left[i] = l0 + (ch0[i1] - l0) * frac;
      if (stereoOut) {
        const r0 = ch1[i0];
        right[i] = r0 + (ch1[i1] - r0) * frac;
      }

      cursor += rate;

      if (loopOn) {
        // Safe for any rate: |rate| <= 4 wraps at most a handful of times,
        // and a stale far-out cursor still converges because span > 0.
        while (cursor >= loopEnd) cursor -= span;
        while (cursor < loopStart) cursor += span;
      } else if (cursor >= last) {
        cursor = last;
        if (rate > 0 && !ended) {
          ended = true;
          this.port.postMessage(this.endedMsg);
        }
      } else if (cursor < 0) {
        cursor = 0;
      }
    }

    this.cursor = cursor;
    this.ended = ended;
    this.lastRate = rate;

    this.quanta++;
    if ((this.quanta & 3) === 0) {
      this.positionMsg.position = cursor / this.trackRate;
      this.positionMsg.rate = rate;
      this.port.postMessage(this.positionMsg);
    }

    return true;
  }
}

registerProcessor("deck-processor", DeckProcessor);

/**
 * Kombine track analysis — 3-band waveform envelope plus tempo / beat-grid
 * detection. DOM-free and worker-safe: pure math over raw channel data, no
 * AudioContext, no FFT. Designed to chew through a 5-minute stereo track in
 * a few hundred milliseconds: one pass over the samples builds the band
 * envelopes, everything after that works on a ~172 Hz decimated signal.
 */

import type { BandPeaks, TrackAnalysis } from "../types";

const TWO_PI = Math.PI * 2;
/** Low band lives below ~200 Hz. */
const LOW_CUT_HZ = 200;
/** High band lives above ~2 kHz; mid is the residual between the two. */
const HIGH_CUT_HZ = 2000;
/** Default bucket ≈ 512 samples at 44.1 kHz (≈11.6 ms). */
const REF_BUCKET_SAMPLES = 512;
/** Onset envelope hop ≈ 256 samples at 44.1 kHz (≈172 Hz frame rate). */
const REF_HOP_SAMPLES = 256;
/** Moving-average threshold window for onset strength, in seconds. */
const THRESHOLD_WINDOW_S = 0.4;
const BPM_MIN = 70;
const BPM_MAX = 180;
/** Candidates step 0.1 BPM: 70.0, 70.1, …, 180.0. */
const BPM_STEPS = (BPM_MAX - BPM_MIN) * 10 + 1;
/** Octave fix-up prefers this range when half/double scores comparably. */
const OCTAVE_PREF_LOW = 82;
const OCTAVE_PREF_HIGH = 165;
const OCTAVE_TOLERANCE = 0.85;

function onePoleCoeff(cutoffHz: number, sampleRate: number): number {
  return 1 - Math.exp((-TWO_PI * cutoffHz) / sampleRate);
}

function normalizeInPlace(values: Float32Array): void {
  let max = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i] ?? 0;
    if (v > max) max = v;
  }
  if (max <= 0) return; // all-silent stays all-zero
  const inv = 1 / max;
  for (let i = 0; i < values.length; i++) {
    values[i] = (values[i] ?? 0) * inv;
  }
}

/** Linear interpolation of the autocorrelation at a fractional lag. */
function lagValue(ac: Float64Array, lag: number): number {
  const i0 = Math.floor(lag);
  const i1 = i0 + 1;
  if (i0 < 1 || i1 >= ac.length) return 0;
  const frac = lag - i0;
  const v0 = ac[i0] ?? 0;
  const v1 = ac[i1] ?? 0;
  return v0 + (v1 - v0) * frac;
}

/** True when a/b sit near a small rational tempo relationship (1, 2, 3, 3/2…). */
function tempoRelated(a: number, b: number): boolean {
  const ratio = a > b ? a / b : b / a;
  // 1, 3/2, 2, 3, 4 cover the metrical family of a 4/4 candidate.
  return (
    Math.abs(ratio - 1) < 0.04 ||
    Math.abs(ratio - 1.5) < 0.06 ||
    Math.abs(ratio - 2) < 0.08 ||
    Math.abs(ratio - 3) < 0.12 ||
    Math.abs(ratio - 4) < 0.16
  );
}

export function computePeaks(
  channels: Float32Array[],
  sampleRate: number,
  targetBuckets?: number,
): BandPeaks {
  const c0 = channels[0];
  const n = c0 ? c0.length : 0;

  let samplesPerBucket: number;
  if (targetBuckets !== undefined && targetBuckets > 0) {
    samplesPerBucket = Math.max(1, Math.ceil(n / targetBuckets));
  } else {
    samplesPerBucket = Math.max(1, Math.round((REF_BUCKET_SAMPLES * sampleRate) / 44100));
  }
  const count = n > 0 ? Math.ceil(n / samplesPerBucket) : 0;

  const low = new Float32Array(count);
  const mid = new Float32Array(count);
  const high = new Float32Array(count);
  const peak = new Float32Array(count);
  const result: BandPeaks = {
    count,
    samplesPerBucket,
    secondsPerBucket: samplesPerBucket / sampleRate,
    low,
    mid,
    high,
    peak,
  };
  if (!c0 || n === 0) return result;

  const chCount = channels.length;
  const c1 = chCount >= 2 ? channels[1] : undefined;

  // Two cascaded one-pole low-passes per corner so the bands truly separate:
  // low = LP200², high = x − LP2k², mid = LP2k² − LP200² (≈ 200 Hz–2 kHz).
  const aLow = onePoleCoeff(LOW_CUT_HZ, sampleRate);
  const aHigh = onePoleCoeff(HIGH_CUT_HZ, sampleRate);
  let lp200a = 0;
  let lp200b = 0;
  let lp2ka = 0;
  let lp2kb = 0;

  let bLow = 0;
  let bMid = 0;
  let bHigh = 0;
  let bPeak = 0;
  let bucket = 0;
  let fill = 0;

  for (let i = 0; i < n; i++) {
    let x: number;
    if (c1 !== undefined && chCount === 2) {
      x = ((c0[i] ?? 0) + (c1[i] ?? 0)) * 0.5;
    } else if (chCount === 1) {
      x = c0[i] ?? 0;
    } else {
      let sum = 0;
      for (let c = 0; c < chCount; c++) {
        const ch = channels[c];
        sum += ch ? (ch[i] ?? 0) : 0;
      }
      x = sum / chCount;
    }

    lp200a += aLow * (x - lp200a);
    lp200b += aLow * (lp200a - lp200b);
    lp2ka += aHigh * (x - lp2ka);
    lp2kb += aHigh * (lp2ka - lp2kb);

    const lo = lp200b < 0 ? -lp200b : lp200b;
    const mdRaw = lp2kb - lp200b;
    const md = mdRaw < 0 ? -mdRaw : mdRaw;
    const hiRaw = x - lp2kb;
    const hi = hiRaw < 0 ? -hiRaw : hiRaw;
    const pk = x < 0 ? -x : x;

    if (lo > bLow) bLow = lo;
    if (md > bMid) bMid = md;
    if (hi > bHigh) bHigh = hi;
    if (pk > bPeak) bPeak = pk;

    fill++;
    if (fill === samplesPerBucket) {
      low[bucket] = bLow;
      mid[bucket] = bMid;
      high[bucket] = bHigh;
      peak[bucket] = bPeak;
      bucket++;
      bLow = 0;
      bMid = 0;
      bHigh = 0;
      bPeak = 0;
      fill = 0;
    }
  }
  if (fill > 0 && bucket < count) {
    low[bucket] = bLow;
    mid[bucket] = bMid;
    high[bucket] = bHigh;
    peak[bucket] = bPeak;
  }

  normalizeInPlace(low);
  normalizeInPlace(mid);
  normalizeInPlace(high);
  normalizeInPlace(peak);
  return result;
}

export function analyzeTrack(channels: Float32Array[], sampleRate: number): TrackAnalysis {
  const peaks = computePeaks(channels, sampleRate);
  const c0 = channels[0];
  const n = c0 ? c0.length : 0;
  const fallback: TrackAnalysis = { bpm: 120, bpmConfidence: 0, beatOffset: 0, peaks };
  if (!c0 || n < sampleRate * 2) return fallback;

  const chCount = channels.length;
  const c1 = chCount >= 2 ? channels[1] : undefined;

  /* ── 1. Band-weighted frame energy, single pass over the samples ── */
  const hop = Math.max(1, Math.round((REF_HOP_SAMPLES * sampleRate) / 44100));
  const frameRate = sampleRate / hop;
  const nFrames = Math.floor(n / hop);
  if (nFrames < 16) return fallback;

  const energy = new Float32Array(nFrames);
  const aLow = onePoleCoeff(LOW_CUT_HZ, sampleRate);
  const aHigh = onePoleCoeff(HIGH_CUT_HZ, sampleRate);
  let lp200a = 0;
  let lp200b = 0;
  let lp2ka = 0;
  let lp2kb = 0;
  let acc = 0;
  let frame = 0;
  let fill = 0;
  const total = nFrames * hop;
  for (let i = 0; i < total; i++) {
    let x: number;
    if (c1 !== undefined && chCount === 2) {
      x = ((c0[i] ?? 0) + (c1[i] ?? 0)) * 0.5;
    } else if (chCount === 1) {
      x = c0[i] ?? 0;
    } else {
      let sum = 0;
      for (let c = 0; c < chCount; c++) {
        const ch = channels[c];
        sum += ch ? (ch[i] ?? 0) : 0;
      }
      x = sum / chCount;
    }

    lp200a += aLow * (x - lp200a);
    lp200b += aLow * (lp200a - lp200b);
    lp2ka += aHigh * (x - lp2ka);
    lp2kb += aHigh * (lp2ka - lp2kb);

    const lo = lp200b;
    const md = lp2kb - lp200b;
    const hi = x - lp2kb;
    // Kick and hat carry the beat: weight low + high over mid.
    acc += lo * lo + 0.4 * md * md + hi * hi;

    fill++;
    if (fill === hop) {
      energy[frame] = acc;
      frame++;
      acc = 0;
      fill = 0;
    }
  }

  /* ── 2. Onset strength: rectified flux minus a moving-average threshold ── */
  const flux = new Float32Array(nFrames);
  for (let f = 1; f < nFrames; f++) {
    const d = (energy[f] ?? 0) - (energy[f - 1] ?? 0);
    flux[f] = d > 0 ? d : 0;
  }
  const half = Math.max(1, Math.round((THRESHOLD_WINDOW_S * frameRate) / 2));
  const prefix = new Float64Array(nFrames + 1);
  for (let f = 0; f < nFrames; f++) {
    prefix[f + 1] = (prefix[f] ?? 0) + (flux[f] ?? 0);
  }
  const onset = new Float32Array(nFrames);
  let onsetMax = 0;
  for (let f = 0; f < nFrames; f++) {
    const lo = f - half > 0 ? f - half : 0;
    const hi = f + half + 1 < nFrames ? f + half + 1 : nFrames;
    const mean = ((prefix[hi] ?? 0) - (prefix[lo] ?? 0)) / (hi - lo);
    const v = (flux[f] ?? 0) - mean;
    const rectified = v > 0 ? v : 0;
    onset[f] = rectified;
    if (rectified > onsetMax) onsetMax = rectified;
  }
  if (onsetMax <= 0 || !Number.isFinite(onsetMax)) return fallback;
  const invOnsetMax = 1 / onsetMax;
  for (let f = 0; f < nFrames; f++) {
    onset[f] = (onset[f] ?? 0) * invOnsetMax;
  }

  /* ── 3. Autocorrelation of the onset envelope out to 3× the slowest beat ── */
  const slowestPeriod = (frameRate * 60) / BPM_MIN;
  const maxLag = Math.min(nFrames - 1, Math.ceil(3 * slowestPeriod) + 2);
  if (maxLag < 4) return fallback;
  const ac = new Float64Array(maxLag + 1);
  for (let lag = 1; lag <= maxLag; lag++) {
    let sum = 0;
    const lim = nFrames - lag;
    for (let t = 0; t < lim; t++) {
      sum += (onset[t] ?? 0) * (onset[t + lag] ?? 0);
    }
    // Normalise by overlap so long lags are not penalised for fewer taps.
    ac[lag] = lim > 0 ? sum / lim : 0;
  }

  /* ── 4. Comb score every BPM candidate against the autocorrelation ── */
  const scores = new Float64Array(BPM_STEPS);
  for (let ci = 0; ci < BPM_STEPS; ci++) {
    const bpm = (BPM_MIN * 10 + ci) / 10;
    const p = (frameRate * 60) / bpm;
    const s =
      lagValue(ac, p) +
      0.6 * lagValue(ac, 2 * p) +
      0.3 * lagValue(ac, 3 * p) +
      0.3 * lagValue(ac, 0.5 * p);
    scores[ci] = s / 2.2; // normalise by tap weight so scores are comparable
  }

  let bestIdx = 0;
  let bestScore = -1;
  for (let ci = 0; ci < BPM_STEPS; ci++) {
    const s = scores[ci] ?? 0;
    if (s > bestScore) {
      bestScore = s;
      bestIdx = ci;
    }
  }
  if (bestScore <= 0 || !Number.isFinite(bestScore)) return fallback;

  // Octave ambiguity: prefer 82–165 BPM when the half/double candidate
  // scores within ~15% of the winner.
  let bpm = (BPM_MIN * 10 + bestIdx) / 10;
  if (bpm < OCTAVE_PREF_LOW && bpm * 2 <= BPM_MAX) {
    const doubleIdx = Math.round((bpm * 2 - BPM_MIN) * 10);
    const doubleScore = scores[doubleIdx] ?? 0;
    if (doubleScore >= OCTAVE_TOLERANCE * bestScore) {
      bestIdx = doubleIdx;
      bestScore = doubleScore;
      bpm = (BPM_MIN * 10 + bestIdx) / 10;
    }
  } else if (bpm > OCTAVE_PREF_HIGH && bpm / 2 >= BPM_MIN) {
    const halfIdx = Math.round((bpm / 2 - BPM_MIN) * 10);
    const halfScore = scores[halfIdx] ?? 0;
    if (halfScore >= OCTAVE_TOLERANCE * bestScore) {
      bestIdx = halfIdx;
      bestScore = halfScore;
      bpm = (BPM_MIN * 10 + bestIdx) / 10;
    }
  }

  // The 0.1-BPM grid quantises to the frame grid (AC peaks sit on integer
  // lags), which also makes the phase comb drift over a whole track. Refine
  // the winning period to sub-frame precision with a baseline-subtracted
  // centroid of the AC peak, measured at the highest usable harmonic so the
  // quantisation error divides down.
  const gridPeriod = (frameRate * 60) / bpm;
  let refinedPeriod = gridPeriod;
  for (let m = 3; m >= 1; m--) {
    const center = Math.round(m * gridPeriod);
    if (center - 4 < 1 || center + 4 > maxLag) continue;
    let peakLag = center;
    let peakVal = -Infinity;
    for (let l = center - 2; l <= center + 2; l++) {
      const v = ac[l] ?? 0;
      if (v > peakVal) {
        peakVal = v;
        peakLag = l;
      }
    }
    let base = Infinity;
    let weight = 0;
    let moment = 0;
    for (let l = peakLag - 2; l <= peakLag + 2; l++) {
      const v = ac[l] ?? 0;
      if (v < base) base = v;
    }
    for (let l = peakLag - 2; l <= peakLag + 2; l++) {
      const w = (ac[l] ?? 0) - base;
      weight += w;
      moment += w * l;
    }
    if (weight <= 0) continue;
    const candidate = moment / weight / m;
    if (Math.abs(candidate - gridPeriod) < 0.03 * gridPeriod) {
      refinedPeriod = candidate;
      break;
    }
  }
  const refinedBpm = (frameRate * 60) / refinedPeriod;
  if (Number.isFinite(refinedBpm)) {
    // Two decimals is plenty: 0.005 BPM drifts under a hundredth of a beat
    // over a five-minute track.
    bpm = Math.round(refinedBpm * 100) / 100;
  }
  if (bpm < BPM_MIN) bpm = BPM_MIN;
  else if (bpm > BPM_MAX) bpm = BPM_MAX;

  let secondBest = 0;
  for (let ci = 0; ci < BPM_STEPS; ci++) {
    const candidate = (BPM_MIN * 10 + ci) / 10;
    if (tempoRelated(candidate, bpm)) continue;
    const s = scores[ci] ?? 0;
    if (s > secondBest) secondBest = s;
  }
  let bpmConfidence = bestScore > 0 ? 1 - secondBest / bestScore : 0;
  if (!Number.isFinite(bpmConfidence) || bpmConfidence < 0) bpmConfidence = 0;
  if (bpmConfidence > 1) bpmConfidence = 1;

  /* ── 5. Beat phase: impulse-train cross-correlation over one period ── */
  const period = (frameRate * 60) / bpm;
  const steps = Math.max(1, Math.floor(period));
  const corr = new Float64Array(steps);
  for (let s = 0; s < steps; s++) {
    let sum = 0;
    for (let pos = s; pos < nFrames - 1; pos += period) {
      const i0 = Math.floor(pos);
      const frac = pos - i0;
      sum += (onset[i0] ?? 0) * (1 - frac) + (onset[i0 + 1] ?? 0) * frac;
    }
    corr[s] = sum;
  }
  let bestPhase = 0;
  let bestCorr = -1;
  for (let s = 0; s < steps; s++) {
    const v = corr[s] ?? 0;
    if (v > bestCorr) {
      bestCorr = v;
      bestPhase = s;
    }
  }
  // Sub-frame resolution: parabolic interpolation across the peak, wrapping
  // circularly since phase is periodic.
  const y0 = corr[(bestPhase - 1 + steps) % steps] ?? 0;
  const y1 = corr[bestPhase] ?? 0;
  const y2 = corr[(bestPhase + 1) % steps] ?? 0;
  const denom = y0 - 2 * y1 + y2;
  let delta = denom !== 0 ? (0.5 * (y0 - y2)) / denom : 0;
  if (!(delta > -0.5 && delta < 0.5)) delta = 0;
  let phase = bestPhase + delta;
  while (phase < 0) phase += period;
  while (phase >= period) phase -= period;

  const beatPeriodSeconds = 60 / bpm;
  let beatOffset = (phase * hop) / sampleRate;
  if (!Number.isFinite(beatOffset) || beatOffset < 0) beatOffset = 0;
  while (beatOffset >= beatPeriodSeconds) beatOffset -= beatPeriodSeconds;

  return { bpm, bpmConfidence, beatOffset, peaks };
}

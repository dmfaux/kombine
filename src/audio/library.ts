import type { DemoTrackSpec, Track, TrackAnalysis } from "../types";
import { analyzeTrack } from "./analysis";
import type { AnalyzeRequest, AnalyzeResponse } from "./analyzer.worker";

/** A decoded track plus the PCM the caller must hand to a deck. */
export interface LoadedTrack {
  track: Track;
  channels: Float32Array[];
}

let worker: Worker | null = null;
let workerBroken = false;
let nextRequestId = 1;
const pending = new Map<number, (response: AnalyzeResponse) => void>();

function ensureWorker(): Worker | null {
  if (workerBroken) return null;
  if (worker) return worker;
  try {
    worker = new Worker(new URL("./analyzer.worker.ts", import.meta.url), {
      type: "module",
    });
    worker.onmessage = (event: MessageEvent<AnalyzeResponse>) => {
      const resolve = pending.get(event.data.id);
      if (!resolve) return;
      pending.delete(event.data.id);
      resolve(event.data);
    };
    worker.onerror = () => {
      workerBroken = true;
      worker?.terminate();
      worker = null;
    };
    return worker;
  } catch {
    workerBroken = true;
    return null;
  }
}

/**
 * Runs tempo and waveform analysis off the main thread. The PCM is transferred
 * both ways, so a 100 MB track is never copied — but that also means `channels`
 * is detached for the duration and the resolved arrays are the ones to keep.
 */
async function analyze(
  channels: Float32Array[],
  sampleRate: number,
): Promise<{ analysis: TrackAnalysis; channels: Float32Array[] }> {
  const w = ensureWorker();
  if (!w) return { analysis: analyzeTrack(channels, sampleRate), channels };

  const id = nextRequestId++;
  const request: AnalyzeRequest = { id, channels, sampleRate };
  const transfer: Transferable[] = [];
  for (const channel of channels) transfer.push(channel.buffer);
  const { promise, resolve, reject } = Promise.withResolvers<{
    analysis: TrackAnalysis;
    channels: Float32Array[];
  }>();
  const timeout = window.setTimeout(() => {
    pending.delete(id);
    reject(new Error("Track analysis timed out"));
  }, 30_000);
  pending.set(id, (response) => {
    window.clearTimeout(timeout);
    resolve({ analysis: response.analysis, channels: response.channels });
  });
  w.postMessage(request, transfer);
  return promise;
}

/**
 * Copies at most the first two channels out of a decoded buffer.
 *
 * The copy is deliberate: `getChannelData` hands back arrays owned by the
 * AudioBuffer, and transferring those to a worker would detach memory the
 * buffer still thinks it owns. Copying costs one extra allocation which the
 * decoded AudioBuffer immediately releases.
 */
function extractChannels(buffer: AudioBuffer): Float32Array[] {
  const count = Math.min(2, buffer.numberOfChannels);
  const out: Float32Array[] = [];
  for (let i = 0; i < count; i++) out.push(buffer.getChannelData(i).slice());
  return out;
}

function titleFromFilename(name: string): string {
  const stem = name.replace(/\.[^.]+$/, "");
  const cleaned = stem.replace(/[_]+/g, " ").replace(/\s+/g, " ").trim();
  return (cleaned || "UNTITLED").toUpperCase();
}

async function build(
  id: string,
  title: string,
  origin: Track["origin"],
  buffer: AudioBuffer,
): Promise<LoadedTrack> {
  const raw = extractChannels(buffer);
  const { analysis, channels } = await analyze(raw, buffer.sampleRate);
  return {
    track: {
      id,
      title,
      origin,
      duration: buffer.duration,
      sampleRate: buffer.sampleRate,
      analysis,
    },
    channels,
  };
}

export async function loadFile(ctx: BaseAudioContext, file: File): Promise<LoadedTrack> {
  // A file picked from iCloud Drive that has not been downloaded to the device
  // arrives as zero bytes rather than as an error, which otherwise surfaces as
  // an unexplained decode failure.
  if (file.size === 0) {
    throw new Error(
      `"${file.name}" is empty on this device. If it lives in iCloud Drive, open it in the Files app once to download it, then load it here.`,
    );
  }

  let bytes: ArrayBuffer;
  try {
    bytes = await file.arrayBuffer();
  } catch {
    throw new Error(
      `"${file.name}" could not be read. iCloud files must be downloaded to the device first.`,
    );
  }

  let buffer: AudioBuffer;
  try {
    buffer = await ctx.decodeAudioData(bytes);
  } catch (error) {
    // Safari rejects decodeAudioData with null for audio it cannot handle, so
    // the raw rejection is useless on its own.
    const detail = error instanceof Error && error.message ? ` (${error.message})` : "";
    throw new Error(
      `"${file.name}" is not audio this browser can decode${detail}. MP3, M4A/AAC and WAV are the safest bets; some FLAC and OGG files are not supported on iOS.`,
    );
  }

  if (buffer.duration < 0.5) {
    throw new Error(`"${file.name}" decoded to only ${buffer.duration.toFixed(2)}s of audio.`);
  }

  return build(
    `file-${file.name}-${file.size}`,
    titleFromFilename(file.name),
    "file",
    buffer,
  );
}

export async function loadDemo(spec: DemoTrackSpec): Promise<LoadedTrack> {
  const buffer = await spec.render(44100);
  return build(spec.id, spec.title, "demo", buffer);
}

import { analyzeTrack } from "./analysis";
import type { TrackAnalysis } from "../types";

export interface AnalyzeRequest {
  id: number;
  channels: Float32Array[];
  sampleRate: number;
}

export interface AnalyzeResponse {
  id: number;
  analysis: TrackAnalysis;
  /** The same PCM, handed back so the caller can give it to the worklet. */
  channels: Float32Array[];
}

/** Minimal view of the worker global; the project compiles against the DOM lib. */
interface WorkerScope {
  onmessage: ((event: MessageEvent<AnalyzeRequest>) => void) | null;
  postMessage(message: AnalyzeResponse, transfer: Transferable[]): void;
}
const worker = self as unknown as WorkerScope;

worker.onmessage = (event: MessageEvent<AnalyzeRequest>) => {
  const { id, channels, sampleRate } = event.data;
  const analysis = analyzeTrack(channels, sampleRate);
  const response: AnalyzeResponse = { id, analysis, channels };
  // The peaks own fresh buffers and the PCM goes straight back, so a track is
  // never resident in two threads at once.
  const transfer: Transferable[] = [];
  for (const channel of channels) transfer.push(channel.buffer);
  transfer.push(
    analysis.peaks.low.buffer,
    analysis.peaks.mid.buffer,
    analysis.peaks.high.buffer,
    analysis.peaks.peak.buffer,
  );
  worker.postMessage(response, transfer);
};

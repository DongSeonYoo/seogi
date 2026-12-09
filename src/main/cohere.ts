import { storedMessage } from "../shared/i18n.ts";
import { MODEL_NAME, type LiveEvent, type LocalDownloadModel } from "../shared/types.ts";
import { CommitPolicy, LONG_SEC, quietestCut, type LiveStream } from "./live.ts";
import { loadTranscribe, modelPath, modelReady } from "./localModels.ts";
import { SAMPLE_RATE, toFloat32, wavToFloat32 } from "./wav.ts";

/**
 * Cohere Transcribe 2 on this Mac via transcribe.cpp (ggml + Metal).
 * Live captions come a stretch at a time, cut at pauses: Cohere Transcribe 2 reads whole
 * stretches rather than streaming token by token, and returns 10 ms word timestamps.
 */
export type CohereModelId = LocalDownloadModel;

/** Cohere Transcribe 2 rejects audio shorter than 20 ms (320 samples at 16 kHz). */
const MIN_SAMPLES = Math.ceil(0.02 * SAMPLE_RATE);

type Loaded = { id: CohereModelId; model: import("transcribe-cpp").TranscribeModel; session: import("transcribe-cpp").Session };

let loaded: Loaded | undefined;
/**
 * transcribe.cpp 0.x allows at most one compute call in flight per model across all sessions, so
 * both recording tracks (mic + system) and file import turns serialize through this chain.
 */
let serial: Promise<unknown> = Promise.resolve();

function runSerialized<T>(fn: () => Promise<T>): Promise<T> {
  const next = serial.then(fn, fn);
  serial = next.catch(() => {});
  return next;
}

async function ensureSession(id: CohereModelId): Promise<Loaded> {
  if (loaded?.id === id) return loaded;
  if (!modelReady(id)) {
    throw new Error(storedMessage("error.cohereMissing", { name: MODEL_NAME[id] }));
  }
  if (loaded) {
    loaded.session.dispose();
    loaded.model.dispose();
    loaded = undefined;
  }
  const { TranscribeModel } = await loadTranscribe();
  const model = await TranscribeModel.load(modelPath(id));
  const session = model.createSession();
  loaded = { id, model, session };
  return loaded;
}

export type CohereResult = {
  text: string;
  words: { text: string; startSecond: number; endSecond: number }[];
};

/** Pre-loads the model in the background while the first words are spoken. */
export function warmupCohere(id: CohereModelId): Promise<void> {
  return runSerialized(async () => {
    if (modelReady(id)) await ensureSession(id);
  });
}

/** Transcribes 16 kHz mono float32 PCM with clean formatting and 10 ms word timestamps. */
export function transcribeCoherePcm(
  id: CohereModelId,
  pcm: Float32Array,
  language: string,
  signal?: AbortSignal,
): Promise<CohereResult> {
  if (pcm.length < MIN_SAMPLES) return Promise.resolve({ text: "", words: [] });
  return runSerialized(async () => {
    if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
    const { session } = await ensureSession(id);
    const r = await session.run(pcm, {
      ...(language && language !== "auto" && { language }),
      timestamps: "word",
      transcriptStyle: "clean",
      signal,
    });
    return {
      text: r.text.trim(),
      words: r.words.map((w) => ({
        text: w.text,
        startSecond: w.t0Ms / 1000,
        endSecond: w.t1Ms / 1000,
      })),
    };
  });
}

/** Transcribes a 16 kHz mono WAV buffer (used for file imports and opening audio). */
export function transcribeCohereWav(
  id: CohereModelId,
  wav: Uint8Array,
  language: string,
  signal?: AbortSignal,
): Promise<CohereResult> {
  return transcribeCoherePcm(id, wavToFloat32(wav), language, signal);
}

/** Releases the loaded Metal model and session before the app exits. */
export function stopCohere(): Promise<void> {
  return runSerialized(async () => {
    if (!loaded) return;
    loaded.session.dispose();
    loaded.model.dispose();
    loaded = undefined;
  });
}

/** Tightens a piece's time range to its actual first and last timed words. */
export function segmentBounds(startSec: number, endSec: number, words: CohereResult["words"]) {
  if (!words.length) return { startSec, endSec };
  const first = startSec + Math.max(0, words[0].startSecond);
  const last = startSec + Math.max(words[0].startSecond, words.at(-1)!.endSecond);
  return { startSec: Math.min(endSec, first), endSec: Math.min(endSec, Math.max(first, last)) };
}

/** One track's live captions: each stretch of speech, cut at a pause, read whole when it ends. */
export function openCohereStream(
  id: CohereModelId,
  language: string,
  emit: (e: LiveEvent) => void,
  transcribe?: (pcm: Float32Array) => Promise<CohereResult>,
): LiveStream {
  const run = transcribe ?? ((audio: Float32Array) => transcribeCoherePcm(id, audio, language));
  if (!transcribe) void warmupCohere(id).catch(() => {});
  const policy = new CommitPolicy();
  let pcm = new Int16Array(0); // the stretch being gathered
  let from = 0; // its first sample
  let n = 0;
  let queue = Promise.resolve();
  const send = (upTo = pcm.length) => {
    const piece = pcm.slice(0, upTo);
    const [startSec, endSec] = [from / SAMPLE_RATE, (from + upTo) / SAMPLE_RATE];
    const segId = `c${n++}`;
    pcm = pcm.slice(upTo);
    from += upTo;
    queue = queue
      .then(() => run(toFloat32(piece)))
      .then((r) => {
        if (!r.text) return;
        const bounds = segmentBounds(startSec, endSec, r.words);
        emit({ type: "segment", id: segId, text: r.text, startSec: bounds.startSec, endSec: bounds.endSec });
      })
      .catch((e) => emit({ type: "error", message: e instanceof Error ? e.message : String(e) }));
  };
  return {
    audio(chunk) {
      const grown = new Int16Array(pcm.length + chunk.length);
      grown.set(pcm);
      grown.set(chunk, pcm.length);
      pcm = grown;
      const decision = policy.push(chunk);
      if (decision === "commit") {
        policy.reset();
        send();
      } else if (decision === "clear") {
        policy.reset();
        from += pcm.length;
        pcm = new Int16Array(0);
      } else if (pcm.length >= LONG_SEC * SAMPLE_RATE) send(quietestCut(pcm));
    },
    async stop() {
      if (policy.hasSpeech && pcm.length) send();
      await queue;
    },
  };
}

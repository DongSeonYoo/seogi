import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { storedMessage } from "../shared/i18n.ts";
import { MODEL_NAME, type LiveEvent, type LocalDownloadModel } from "../shared/types.ts";
import { CommitPolicy, LONG_SEC, quietestCut, type LiveStream } from "./live.ts";
import { SAMPLE_RATE, toFloat32, wavToFloat32 } from "./wav.ts";

/**
 * Cohere Transcribe 2 on this Mac via transcribe.cpp (ggml + Metal).
 * Live captions come a stretch at a time, cut at pauses: Cohere Transcribe 2 reads whole
 * stretches rather than streaming token by token, and returns 10 ms word timestamps.
 */
export type CohereModelId = LocalDownloadModel;

export type CohereModelSpec = { file: string; url: string; bytes: number };

export const COHERE_MODELS: Record<CohereModelId, CohereModelSpec> = {
  "cohere-2": {
    file: "cohere-transcribe-2.0-Q8_0.gguf",
    url: "https://huggingface.co/handy-computer/cohere-transcribe-2.0-gguf/resolve/main/cohere-transcribe-2.0-Q8_0.gguf",
    bytes: 2_352_361_856,
  },
  "cohere-2-nano": {
    file: "cohere-transcribe-2.0-nano-Q8_0.gguf",
    url: "https://huggingface.co/handy-computer/cohere-transcribe-2.0-nano-gguf/resolve/main/cohere-transcribe-2.0-nano-Q8_0.gguf",
    bytes: 527_797_280,
  },
};

export const isCohereModel = (id: string): id is CohereModelId => id in COHERE_MODELS;

/** Cohere Transcribe 2 rejects audio shorter than 20 ms (320 samples at 16 kHz). */
const MIN_SAMPLES = Math.ceil(0.02 * SAMPLE_RATE);

/** The data folder's models directory and packaging mode, set once at startup. */
let modelsDir = "";
let isPackaged = false;
export function setCohereDir(dir: string, packaged = false) {
  modelsDir = dir;
  isPackaged = packaged;
}

export const cohereModelPath = (id: CohereModelId) => path.join(modelsDir, COHERE_MODELS[id].file);
export const cohereReady = (id: CohereModelId) => !!modelsDir && existsSync(cohereModelPath(id));

/** Downloads the model, reporting the fraction done; a second call for the same model joins it. */
const downloading = new Map<CohereModelId, { promise: Promise<void>; listeners: Set<(done: number) => void> }>();

export function downloadCohere(id: CohereModelId, progress: (done: number) => void): Promise<void> {
  const active = downloading.get(id);
  if (active) {
    active.listeners.add(progress);
    return active.promise;
  }
  const spec = COHERE_MODELS[id];
  const dest = cohereModelPath(id);
  const listeners = new Set<(done: number) => void>([progress]);
  const notify = (done: number) => listeners.forEach((fn) => fn(done));
  const promise = (async () => {
    mkdirSync(modelsDir, { recursive: true });
    const part = `${dest}.part`;
    try {
      const res = await fetch(spec.url);
      if (!res.ok || !res.body) throw new Error(`Model download failed: ${res.status}`);
      const total = Number(res.headers.get("content-length")) || spec.bytes;
      let got = 0;
      let shown = 0;
      const count = new Transform({
        transform(chunk: Buffer, _enc, done) {
          got += chunk.length;
          if (got - shown > total / 200) notify((shown = got) / total);
          done(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream), count, createWriteStream(part));
      renameSync(part, dest);
      notify(1);
    } catch (e) {
      rmSync(part, { force: true });
      throw e;
    }
  })().finally(() => downloading.delete(id));
  downloading.set(id, { promise, listeners });
  return promise;
}

type TranscribeModule = typeof import("transcribe-cpp");
type Loaded = { id: CohereModelId; model: import("transcribe-cpp").TranscribeModel; session: import("transcribe-cpp").Session };

let libPromise: Promise<TranscribeModule> | undefined;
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

async function loadLib(): Promise<TranscribeModule> {
  return (libPromise ??= (async () => {
    const mod = await import("transcribe-cpp");
    if (isPackaged && !process.env.TRANSCRIBE_LIBRARY) {
      const unpacked = mod.artifactDir().replace(/([\\/])app\.asar([\\/])/, "$1app.asar.unpacked$2");
      const dylib = path.join(unpacked, "libtranscribe.dylib");
      if (existsSync(dylib)) process.env.TRANSCRIBE_LIBRARY = dylib;
    }
    // Silence verbose ggml info logs; keep warnings (2) and errors (3).
    mod.setLogHandler((level, message) => {
      if (level === 2 || level === 3) console.warn(`[transcribe.cpp] ${message.trim()}`);
    });
    return mod;
  })());
}

async function ensureSession(id: CohereModelId): Promise<Loaded> {
  if (loaded?.id === id) return loaded;
  if (!cohereReady(id)) {
    throw new Error(storedMessage("error.cohereMissing", { name: MODEL_NAME[id] }));
  }
  if (loaded) {
    loaded.session.dispose();
    loaded.model.dispose();
    loaded = undefined;
  }
  const { TranscribeModel } = await loadLib();
  const model = await TranscribeModel.load(cohereModelPath(id));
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
    if (cohereReady(id)) await ensureSession(id);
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

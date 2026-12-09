import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { LocalDownloadModel } from "../shared/types.ts";

/**
 * The on-device models Seogi downloads (GGUF files run by transcribe.cpp) and the transcribe.cpp
 * library itself, shared by Cohere Transcribe 2 and Nemotron-3-Diarization.
 */
export type ModelFileId = LocalDownloadModel | "nemotron-diar";

type ModelFile = { file: string; url: string; bytes: number };

const HF = "https://huggingface.co/handy-computer";
const MODEL_FILES: Record<ModelFileId, ModelFile> = {
  "cohere-2": {
    file: "cohere-transcribe-2.0-Q8_0.gguf",
    url: `${HF}/cohere-transcribe-2.0-gguf/resolve/main/cohere-transcribe-2.0-Q8_0.gguf`,
    bytes: 2_352_361_856,
  },
  "cohere-2-nano": {
    file: "cohere-transcribe-2.0-nano-Q8_0.gguf",
    url: `${HF}/cohere-transcribe-2.0-nano-gguf/resolve/main/cohere-transcribe-2.0-nano-Q8_0.gguf`,
    bytes: 527_797_280,
  },
  // NVIDIA Nemotron-3-Diarization (OpenMDW-1.1): who spoke when, offline and streaming.
  "nemotron-diar": {
    file: "Nemotron-3-Diarization-Q8_0.gguf",
    url: `${HF}/Nemotron-3-Diarization-gguf/resolve/main/Nemotron-3-Diarization-Q8_0.gguf`,
    bytes: 108_664_384,
  },
};

export const isCohereModel = (id: string): id is LocalDownloadModel => id !== "nemotron-diar" && id in MODEL_FILES;

/** The data folder's models directory and packaging mode, set once at startup. */
let modelsDir = "";
let isPackaged = false;
export function setModelsDir(dir: string, packaged = false) {
  modelsDir = dir;
  isPackaged = packaged;
}

export const modelPath = (id: ModelFileId) => path.join(modelsDir, MODEL_FILES[id].file);
export const modelReady = (id: ModelFileId) => !!modelsDir && existsSync(modelPath(id));

/** Downloads a model, reporting the fraction done; a second call for the same model joins it. */
const downloading = new Map<ModelFileId, { promise: Promise<void>; listeners: Set<(done: number) => void> }>();

export function downloadModel(id: ModelFileId, progress: (done: number) => void = () => {}): Promise<void> {
  const active = downloading.get(id);
  if (active) {
    active.listeners.add(progress);
    return active.promise;
  }
  const spec = MODEL_FILES[id];
  const dest = modelPath(id);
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
let libPromise: Promise<TranscribeModule> | undefined;

/** transcribe.cpp, its dylib taken from app.asar.unpacked in the packaged app. */
export function loadTranscribe(): Promise<TranscribeModule> {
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

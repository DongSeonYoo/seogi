import type { DiarizeOptions, DiarizeSession, DiarizeUpdate, SpeakerSegment as Turn, TranscribeModel } from "transcribe-cpp";
import type { VoiceStream, VoiceUpdate } from "./liveVoices.ts";
import { downloadModel, loadTranscribe, modelPath, modelReady } from "./localModels.ts";
import type { SpeakerSegment } from "./speakers.ts";

/**
 * Speaker diarization ("who spoke when") on this Mac with NVIDIA Nemotron-3-Diarization through
 * transcribe.cpp, downloaded on first use. Compute runs on libuv worker threads, off the main loop.
 */
const MODEL = "nemotron-diar";
const preset = (p: "very_high_latency" | "low_latency"): DiarizeOptions => ({ family: { kind: "nemotron3_diar_diarize", preset: p } });

async function loadModel(): Promise<TranscribeModel> {
  if (!modelReady(MODEL)) await downloadModel(MODEL);
  const { TranscribeModel } = await loadTranscribe();
  return TranscribeModel.load(modelPath(MODEL));
}

/** A failed load is forgotten, so the next call tries again. */
function lazyModel() {
  let model: Promise<TranscribeModel> | undefined;
  return {
    get: () => (model ??= loadModel().catch((e) => ((model = undefined), Promise.reject(e)))),
    async dispose() {
      const m = model;
      model = undefined;
      (await m?.catch(() => undefined))?.dispose();
    },
  };
}

const toSeconds = (turns: Turn[]): SpeakerSegment[] =>
  turns.map((t) => ({ start: t.t0Ms / 1000, end: t.t1Ms / 1000, speaker: t.speakerId }));

/** Offline runs have their own instance: one compute at a time per model, and these queue. */
const offline = lazyModel();
let serial: Promise<unknown> = Promise.resolve();

/** Who spoke when in 16 kHz mono audio, with the model's speaker ids (1, 2, … by first voice). */
export function diarize(samples: Float32Array, signal?: AbortSignal): Promise<SpeakerSegment[]> {
  const run = async () => {
    signal?.throwIfAborted();
    const session = (await offline.get()).createDiarizeSession();
    try {
      return toSeconds(await session.run(samples, { ...preset("very_high_latency"), signal }));
    } finally {
      session.dispose();
    }
  };
  const next = serial.then(run, run);
  serial = next.catch(() => {});
  return next;
}

/**
 * Live streams have their own instance: an open stream leases its model, so offline runs there
 * would fail. Streams take turns: each opens once the one before it was reset.
 */
const live = lazyModel();
let turn: Promise<void> = Promise.resolve();

export async function openVoiceStream(): Promise<VoiceStream> {
  const before = turn;
  let release!: () => void;
  turn = new Promise((resolve) => (release = resolve));
  await before;
  let session: DiarizeSession | undefined;
  try {
    session = (await live.get()).createDiarizeSession();
    const stream = await session.stream(preset("low_latency"));
    const update = (u: DiarizeUpdate): VoiceUpdate => ({ segments: toSeconds(u.segments), processedSec: u.processedMs / 1000 });
    let reset: Promise<void> | undefined;
    return {
      feed: async (pcm) => update(await stream.feed(pcm)),
      flush: async () => update(await stream.flush()),
      reset: () =>
        (reset ??= stream.reset().finally(() => {
          session!.dispose();
          release();
        })),
    };
  } catch (e) {
    session?.dispose();
    release();
    throw e;
  }
}

/** Releases the loaded models before the app exits. */
export async function stopDiarize() {
  await serial;
  await Promise.all([offline.dispose(), live.dispose()]);
}

import type { SpeakerSegment } from "./speakers.ts";

const RATE = 16000;
/** Audio goes to the model a second at a time. */
const BATCH = RATE;
/** A line whose end is not known is heard for this long. */
const LINE_SEC = 6;
/** Audio waiting on the model (a first download) beyond this turns naming off for the meeting. */
const MAX_BACKLOG = 300;

/** Who spoke when so far, in seconds of audio fed; a turn ending at `processedSec` is still open. */
export type VoiceUpdate = { segments: SpeakerSegment[]; processedSec: number };
export interface VoiceStream {
  feed(pcm: Float32Array): Promise<VoiceUpdate>;
  flush(): Promise<VoiceUpdate>;
  reset(): Promise<void>;
}

export type VoiceHooks = {
  /** Speaker numbers the meeting already uses. */
  used(): number[];
  /** Lines placed (line id → speaker number). */
  place(named: Map<number, number>): void;
};

/** A stored caption line, in meeting time. */
export type VoiceLine = { id: number; startSec: number; endSec?: number };

/** The voice (the model's speaker id) that talks most from `start` to `end`, if any does. */
export function lineVoice(line: { start: number; end: number }, segments: SpeakerSegment[]): number | undefined {
  const talk = new Map<number, number>();
  for (const s of segments) {
    const overlap = Math.min(line.end, s.end) - Math.max(line.start, s.start);
    if (overlap > 0) talk.set(s.speaker, (talk.get(s.speaker) ?? 0) + overlap);
  }
  return [...talk].sort((a, b) => b[1] - a[1])[0]?.[0];
}

/**
 * Names the other side's voices while a meeting is recorded: its system audio streams through
 * Nemotron, and each caption line takes the voice heard most during it once the stream has
 * passed its end. One per recording, across pauses: each capture session's audio continues the
 * stream, and line times map to stream time through the session they fall in.
 */
export class LiveVoices {
  private stream: Promise<VoiceStream> | undefined;
  private chain: Promise<void> = Promise.resolve();
  private batch = new Float32Array(BATCH);
  private filled = 0;
  /** Samples taken in: the stream's clock, including a batch not yet fed. */
  private accepted = 0;
  private backlog = 0;
  private sessions: { offsetSec: number; streamStartSec: number }[] = [];
  /** Lines the stream has not passed yet; `speaker` is a name given by hand meanwhile. */
  private pending: (VoiceLine & { speaker?: number })[] = [];
  private voiceOfLine = new Map<number, number>();
  /** The model's speaker id → Seogi's speaker number. */
  private speakerOf = new Map<number, number>();
  private off = false;
  private ended = false;

  private readonly open: () => Promise<VoiceStream>;
  private readonly hooks: VoiceHooks;

  constructor(open: () => Promise<VoiceStream>, hooks: VoiceHooks) {
    this.open = open;
    this.hooks = hooks;
  }

  /** A capture session starts at `offsetSec` of the meeting. */
  session(offsetSec: number) {
    this.sessions.push({ offsetSec, streamStartSec: this.accepted / RATE });
  }

  audio(pcm: Int16Array) {
    if (this.off || this.ended) return;
    for (let i = 0; i < pcm.length; ) {
      const n = Math.min(pcm.length - i, BATCH - this.filled);
      for (let k = 0; k < n; k++) this.batch[this.filled + k] = pcm[i + k] / 32768;
      this.filled += n;
      this.accepted += n;
      i += n;
      if (this.filled === BATCH) this.feed(this.takeBatch());
    }
  }

  lines(lines: VoiceLine[]) {
    if (!this.off) this.pending.push(...lines);
  }

  /** Line `id` was named `speaker` by hand, merging speaker `from` into it when given. */
  named(id: number, speaker: number, from?: number) {
    if (from !== undefined) for (const [voice, n] of this.speakerOf) if (n === from) this.speakerOf.set(voice, speaker);
    const voice = this.voiceOfLine.get(id);
    if (voice !== undefined) this.speakerOf.set(voice, speaker);
    const line = this.pending.find((l) => l.id === id);
    if (line) line.speaker = speaker; // its voice takes the name once the stream reaches it
  }

  /** The meeting ended: the rest of the audio is processed and the remaining lines placed. */
  async finish() {
    if (this.ended) return;
    this.ended = true;
    if (this.accepted) {
      if (this.filled) this.feed(this.takeBatch());
      this.step(async (s) => this.update(await s.flush(), true));
    }
    await this.close();
  }

  /** The recording was thrown away. */
  async abort() {
    this.ended = this.off = true;
    await this.close();
  }

  private takeBatch() {
    const pcm = this.batch.subarray(0, this.filled);
    this.batch = new Float32Array(BATCH); // the model borrows what it is fed
    this.filled = 0;
    return pcm;
  }

  private feed(pcm: Float32Array) {
    if (++this.backlog > MAX_BACKLOG) return this.fail(new Error("the speaker model is not ready"));
    this.step(async (s) => {
      this.backlog--;
      this.update(await s.feed(pcm));
    });
  }

  /** Runs `fn` on the stream after everything before it, opening the stream on first use. */
  private step(fn: (s: VoiceStream) => Promise<void>) {
    this.chain = this.chain.then(async () => {
      if (this.off) return;
      try {
        await fn(await (this.stream ??= this.open()));
      } catch (e) {
        this.fail(e);
      }
    });
  }

  private fail(e: unknown) {
    if (this.off) return;
    this.off = true;
    this.pending = [];
    console.warn("[seogi] naming voices live is off for this meeting:", e);
    void this.close();
  }

  /** A stream holds the live model until it is reset, so every end resets it. */
  private async close() {
    await this.chain;
    const stream = await this.stream?.catch(() => undefined);
    await stream?.reset().catch((e: unknown) => console.warn("[seogi] voice stream reset failed:", e));
  }

  /** Line times in stream time, through the capture session the line starts in. */
  private span(line: VoiceLine) {
    const i = Math.max(0, this.sessions.findLastIndex((s) => s.offsetSec <= line.startSec));
    const { offsetSec, streamStartSec } = this.sessions[i] ?? { offsetSec: 0, streamStartSec: 0 };
    const at = (sec: number) => streamStartSec + sec - offsetSec;
    const end = Math.min(at(line.endSec ?? line.startSec + LINE_SEC), this.sessions[i + 1]?.streamStartSec ?? Infinity);
    return { start: at(line.startSec), end };
  }

  private update({ segments, processedSec }: VoiceUpdate, final = false) {
    const named = new Map<number, number>();
    this.pending = this.pending.filter((line) => {
      const span = this.span(line);
      if (!final && span.end > processedSec) return true;
      const voice = lineVoice(span, segments);
      if (voice === undefined) return false;
      this.voiceOfLine.set(line.id, voice);
      if (line.speaker) this.speakerOf.set(voice, line.speaker);
      else named.set(line.id, this.speakerFor(voice));
      return false;
    });
    if (named.size) this.hooks.place(named);
  }

  private speakerFor(voice: number) {
    let n = this.speakerOf.get(voice);
    if (n === undefined) this.speakerOf.set(voice, (n = Math.max(0, ...this.hooks.used(), ...this.speakerOf.values()) + 1));
    return n;
  }
}

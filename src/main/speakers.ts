/** A stretch of one voice from diarization; `speaker` ids are the model's own. */
export type SpeakerSegment = { start: number; end: number; speaker: number };
export type Turn = SpeakerSegment;

/** Turns are what gets transcribed: one voice, at most this long so a transcriber reads it all. */
const MAX_TURN_SEC = 30;
/** A pause this short between pieces of one voice keeps them in one turn. */
const JOIN_GAP_SEC = 1;

/**
 * Joins a voice's back-to-back segments into turns and numbers speakers 1, 2, … in order of
 * first appearance (the model's ids are arbitrary).
 */
export function speakerTurns(segments: SpeakerSegment[]): Turn[] {
  const number = new Map<number, number>();
  const turns: Turn[] = [];
  for (const s of [...segments].sort((a, b) => a.start - b.start)) {
    if (!number.has(s.speaker)) number.set(s.speaker, number.size + 1);
    const speaker = number.get(s.speaker)!;
    const last = turns.at(-1);
    if (last && last.speaker === speaker && s.start - last.end < JOIN_GAP_SEC && s.end - last.start <= MAX_TURN_SEC)
      last.end = Math.max(last.end, s.end);
    else turns.push({ start: s.start, end: s.end, speaker });
  }
  return turns;
}

/**
 * Turns fit to transcribe one by one, in time order. Nemotron finds many very short turns (a
 * quarter under 0.5 s on an hour's meeting): one shorter than `minSec` joins the turn just before
 * it, or else the one just after, when the gap is under JOIN_GAP_SEC and the joined turn stays
 * within MAX_TURN_SEC; otherwise it stays a turn of its own, so no turn reaches across silence.
 * A turn overlapping earlier ones starts where they end, so no audio is transcribed twice; one
 * inside an earlier turn is dropped.
 */
export function cleanTurns(segments: SpeakerSegment[], minSec = 0.5): SpeakerSegment[] {
  const short = (t: SpeakerSegment) => t.end - t.start < minSec;
  const joins = (a: SpeakerSegment, b: SpeakerSegment) => b.start - a.end < JOIN_GAP_SEC && b.end - a.start <= MAX_TURN_SEC;
  const pieces: SpeakerSegment[] = [];
  for (const s of [...segments].sort((a, b) => a.start - b.start)) {
    const last = pieces.at(-1);
    const start = last ? Math.max(s.start, last.end) : s.start;
    if (s.end <= start) continue;
    const piece = { start, end: s.end, speaker: s.speaker };
    if (last && short(piece) && joins(last, piece)) last.end = piece.end;
    else pieces.push(piece);
  }
  // A short piece that could not join the turn before it joins the one after, when close.
  const out: SpeakerSegment[] = [];
  for (let i = 0; i < pieces.length; i++) {
    const [piece, next] = [pieces[i], pieces[i + 1]];
    if (next && short(piece) && joins(piece, next)) next.start = piece.start;
    else out.push(piece);
  }
  return out;
}

/**
 * Gives each recorded caption line the voice that talks most during it. A line runs until the
 * next line starts (at most one turn's length); a line in no voice's stretch takes the nearest.
 * Speakers are renumbered 1, 2, … in order of first line, so a voice with no lines leaves no gap.
 */
export function assignSpeakers(lines: { id: number; startSec: number }[], turns: Turn[]): Map<number, number> {
  const sorted = [...lines].sort((a, b) => a.startSec - b.startSec);
  const number = new Map<number, number>();
  const out = new Map<number, number>();
  if (!turns.length) return out;
  sorted.forEach((line, i) => {
    const start = line.startSec;
    const end = Math.min(sorted[i + 1]?.startSec ?? Infinity, start + MAX_TURN_SEC);
    const talk = new Map<number, number>();
    for (const t of turns) {
      const overlap = Math.min(end, t.end) - Math.max(start, t.start);
      if (overlap > 0) talk.set(t.speaker, (talk.get(t.speaker) ?? 0) + overlap);
    }
    let voice = [...talk].sort((a, b) => b[1] - a[1])[0]?.[0];
    if (voice === undefined) {
      const gap = (t: Turn) => Math.max(t.start - start, start - t.end, 0);
      voice = turns.reduce((best, t) => (gap(t) < gap(best) ? t : best)).speaker;
    }
    if (!number.has(voice)) number.set(voice, number.size + 1);
    out.set(line.id, number.get(voice)!);
  });
  return out;
}

/**
 * A short line too brief to name by its sound, said between two lines of one named voice, is
 * almost always that voice (14 of 15 on the lab meeting, seogi-lab/diarize/sandwich.mjs). Longer
 * unnamed lines there were mostly someone nobody named, so they are left.
 */
const BETWEEN_MAX_SEC = 3;
/** Lone acknowledgements are as often a listener's as the speaker's, and sound cannot tell. */
const BACKCHANNEL =
  /^(?:(?:네|예|응|어|음|아|오|와|그쵸|그렇죠|맞아요|맞아|맞습니다|그래요|그래|좋아요|알겠습니다|yeah|yes|yep|yup|right|okay|ok|uh-huh|mm+|hmm+|sure|exactly|true|wow|oh|i see|got it)[\s.,!?…~]*)+$/i;
export const isBackchannel = (text: string) => BACKCHANNEL.test(text.trim());

/** Names for unnamed short lines between two lines of the same voice; `lines` in time order. */
export function nameBetween(lines: { id: number; startSec: number; speaker: number | null; text: string }[]) {
  const named = new Map<number, number>();
  for (let i = 1; i < lines.length - 1; i++) {
    const [before, line, after] = [lines[i - 1], lines[i], lines[i + 1]];
    if (line.speaker || !before.speaker || before.speaker !== after.speaker) continue;
    if (after.startSec - line.startSec <= BETWEEN_MAX_SEC && !isBackchannel(line.text)) named.set(line.id, before.speaker);
  }
  return named;
}

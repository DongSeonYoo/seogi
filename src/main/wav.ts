export const SAMPLE_RATE = 16000;

export function toFloat32(pcm: Int16Array) {
  const samples = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) samples[i] = pcm[i] / 0x8000;
  return samples;
}

/** Reads 16-bit little-endian PCM from a RIFF/WAVE buffer as mono float32 samples in [-1, 1]. */
export function wavToFloat32(wav: Uint8Array): Float32Array {
  if (wav.byteLength < 12) return new Float32Array(0);
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const tag = (at: number) => String.fromCharCode(wav[at], wav[at + 1], wav[at + 2], wav[at + 3]);
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("Not a RIFF/WAVE buffer");
  let offset = 12;
  while (offset + 8 <= wav.byteLength) {
    const id = tag(offset);
    const size = view.getUint32(offset + 4, true);
    const dataStart = offset + 8;
    if (id === "data") {
      const byteLen = Math.min(size, wav.byteLength - dataStart);
      const count = Math.floor(byteLen / 2);
      const out = new Float32Array(count);
      for (let i = 0; i < count; i++) out[i] = view.getInt16(dataStart + i * 2, true) / 0x8000;
      return out;
    }
    offset = dataStart + size + (size & 1);
  }
  return new Float32Array(0);
}

/** 16 kHz mono PCM16 RIFF/WAVE: the one format every transcription provider here accepts. */
export function toWav(pcm: Int16Array): Uint8Array {
  const buf = Buffer.alloc(44 + pcm.byteLength);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + pcm.byteLength, 4);
  buf.write("WAVEfmt ", 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(SAMPLE_RATE, 24);
  buf.writeUInt32LE(SAMPLE_RATE * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(pcm.byteLength, 40);
  Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).copy(buf, 44);
  return buf;
}

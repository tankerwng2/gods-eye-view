/**
 * Wire and turn-taking helpers for the local voice path.
 * Ported from the standalone bridge (~/Workspace/gev-local-realtime, its issue
 * #2) after a full spoken round trip against the local model on 12-17; the
 * thresholds below come from that day's two recordings, not from a guess.
 */

/** Dictation wants 16 kHz: the local engine's `REALTIME_SAMPLE_RATE` (engine/stt.py:33). */
export const UP_SAMPLE = 16000;
/** The talk model answers at 24 kHz; any other rate is refused upstream (12-17). */
export const DOWN_SAMPLE = 24000;

/**
 * Only the client can decide "finished speaking" or "interrupting": the local
 * talk endpoint refuses server-side turn detection outright
 * (`server turn detection is not supported; set turn_detection to null`).
 * Measured on 12-17 from two real recordings (144 and 200 frames of 20 ms):
 * silence floor down to -51 dB, speech median -32/-31 dB, peaks -15/-19 dB.
 */
export const VAD = Object.freeze({
  startDb: -38, // between the measured floor (≤ -45 dB) and speech median (-32 dB)
  stopDb: -42, // 4 dB below the start gate so a breath is not an end of turn
  holdMs: 700, // longest pause between words measured was ~400 ms; double it
  minSpeechMs: 120, // shortest useful phrase measured ≥ 200 ms; 6 frames rejects a cough
  frameMs: 20, // the frame length the gates above were computed with (320 @ 16 kHz)
});

/** Loudness of one frame in dBFS; digital silence reports -120 rather than -Infinity. */
export function frameDb(i16) {
  if (!i16.length) return -120;
  let acc = 0;
  for (const sample of i16) acc += sample * sample;
  const rms = Math.sqrt(acc / i16.length);
  if (rms <= 0) return -120;
  return 20 * Math.log10(rms / 32768);
}

function gcd(a, b) {
  return b ? gcd(b, a % b) : a;
}

/**
 * Drop samples on an integer ratio (24 kHz → 16 kHz keeps 2 of every 3).
 * A ratio that needs interpolation is refused rather than quietly approximated.
 */
export function decimate(i16, from, to) {
  const g = gcd(from, to);
  const drop = from / g;
  const keep = to / g;
  if (
    !Number.isInteger(drop) ||
    !Number.isInteger(keep) ||
    drop > 8 ||
    keep < 1
  )
    throw Error(
      `${from} → ${to} would need interpolation, which this path does not do`,
    );
  const groups = Math.floor(i16.length / drop);
  const out = new Int16Array(groups * keep);
  for (let k = 0; k < groups; k++)
    for (let j = 0; j < keep; j++) out[k * keep + j] = i16[k * drop + j];
  return out;
}

/** PCM16 → a mono WAV file's bytes. */
export function wavBytes(i16, sampleRate) {
  const bytes = new Uint8Array(i16.buffer, i16.byteOffset, i16.byteLength);
  const out = new Uint8Array(44 + bytes.length);
  const view = new DataView(out.buffer);
  const ascii = (offset, text) => {
    for (let i = 0; i < text.length; i++) out[offset + i] = text.charCodeAt(i);
  };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + bytes.length, true);
  ascii(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, 'data');
  view.setUint32(40, bytes.length, true);
  out.set(bytes, 44);
  return out;
}

/** Float32 microphone frames → 16-bit integers, clamped. */
export function toInt16(frames) {
  const out = new Int16Array(frames.length);
  for (let i = 0; i < frames.length; i++)
    out[i] = Math.max(-32768, Math.min(32767, Math.round(frames[i] * 32767)));
  return out;
}

/** 16-bit samples → base64, the encoding the realtime socket expects. */
export function toBase64(i16) {
  const bytes = new Uint8Array(i16.buffer, i16.byteOffset, i16.byteLength);
  let text = '';
  // 0x8000 bytes at a time: one whole call overruns the argument limit of
  // String.fromCharCode on long turns.
  for (let i = 0; i < bytes.length; i += 0x8000)
    text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

export function fromBase64(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Int16Array(bytes.buffer, 0, Math.floor(bytes.byteLength / 2));
}

/**
 * Turn detection over a stream of microphone frames.
 * feed(samples) → events: `speech_started` / `speech_stopped` with the position
 * in milliseconds. Noise shorter than `minSpeechMs` emits nothing at all.
 */
export function createTurnDetector({
  sampleRate = UP_SAMPLE,
  startDb = VAD.startDb,
  stopDb = VAD.stopDb,
  holdMs = VAD.holdMs,
  minSpeechMs = VAD.minSpeechMs,
  frameMs = VAD.frameMs,
} = {}) {
  const frameLength = Math.max(1, Math.round((sampleRate * frameMs) / 1000));
  let carry = new Int16Array(0);
  let ms = 0;
  let speaking = false;
  let pending = false;
  let startedAtMs = 0;
  let quietSinceMs = 0;

  return {
    reset() {
      carry = new Int16Array(0);
      ms = 0;
      speaking = false;
      pending = false;
    },
    feed(samples) {
      const merged = new Int16Array(carry.length + samples.length);
      merged.set(carry, 0);
      merged.set(samples, carry.length);
      carry = new Int16Array(0);
      const events = [];
      for (
        let offset = 0;
        offset + frameLength <= merged.length;
        offset += frameLength
      ) {
        const db = frameDb(merged.subarray(offset, offset + frameLength));
        const at = ms + (offset / sampleRate) * 1000;
        if (!speaking && !pending && db >= startDb) {
          pending = true;
          startedAtMs = at;
        } else if (pending && !speaking && db >= startDb) {
          if (at - startedAtMs >= minSpeechMs) {
            speaking = true;
            pending = false;
            events.push({ type: 'speech_started', ms: startedAtMs });
          }
        } else if (pending && !speaking && db < startDb) {
          pending = false; // a cough: never a turn
        }
        if (speaking) {
          if (db < stopDb) {
            if (!quietSinceMs) quietSinceMs = at;
            else if (at - quietSinceMs >= holdMs) {
              speaking = false;
              events.push({ type: 'speech_stopped', ms: at });
              quietSinceMs = 0;
            }
          } else quietSinceMs = 0;
        }
      }
      carry = merged.slice(
        Math.floor(merged.length / frameLength) * frameLength,
      );
      ms += (samples.length / sampleRate) * 1000;
      return events;
    },
  };
}

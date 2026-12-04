import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { DenoiseError } from './denoise';
import { prepareOriginalForDenoise } from './denoise-audio';

const ffmpeg = Boolean(Bun.which('ffmpeg'));
const signal = new AbortController().signal;

/** Minimal 16-bit PCM WAV writer; the fixture never leaves this test. */
function wav(options: { sampleRate?: number; seconds?: number; frequency?: number } = {}): Uint8Array<ArrayBuffer> {
  const sampleRate = options.sampleRate ?? 48_000;
  const seconds = options.seconds ?? 0.5;
  const frequency = options.frequency ?? 440;
  const frames = Math.max(0, Math.round(sampleRate * seconds));
  const dataBytes = frames * 2;
  const bytes = new Uint8Array(44 + dataBytes);
  const view = new DataView(bytes.buffer);
  const ascii = (offset: number, value: string) => {
    for (let index = 0; index < value.length; index += 1) view.setUint8(offset + index, value.charCodeAt(index));
  };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, 'data');
  view.setUint32(40, dataBytes, true);
  for (let frame = 0; frame < frames; frame += 1) {
    const sample = Math.sin((2 * Math.PI * frequency * frame) / sampleRate);
    view.setInt16(44 + frame * 2, Math.round(sample * 0.4 * 32767), true);
  }
  return bytes;
}

test.skipIf(!ffmpeg)('prepares a 48 kHz mono Opus copy with a matching hash', async () => {
  const prepared = await prepareOriginalForDenoise({ bytes: wav(), mimeType: 'audio/wav;codecs=1' }, signal);

  expect(prepared.mimeType).toBe('audio/ogg');
  expect(prepared.durationSeconds).toBeCloseTo(0.5, 2);
  expect(prepared.bytes.byteLength).toBeGreaterThan(0);
  expect(prepared.sha256).toBe(createHash('sha256').update(prepared.bytes).digest('hex'));
  // Opus at 96 kbps is far smaller than the raw PCM it replaces.
  expect(prepared.bytes.byteLength).toBeLessThan(wav().byteLength);
});

test.skipIf(!ffmpeg)('rejects an unsupported container before running ffmpeg', async () => {
  const error = await prepareOriginalForDenoise({ bytes: wav(), mimeType: 'audio/x-unknown' }, signal)
    .catch((thrown: unknown) => thrown);

  expect(error).toBeInstanceOf(DenoiseError);
  expect(error).toMatchObject({ code: 'unsupported_audio_format', retryable: false });
});

test.skipIf(!ffmpeg)('rejects bytes that do not decode as the declared format', async () => {
  const error = await prepareOriginalForDenoise({
    bytes: new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]),
    mimeType: 'audio/webm'
  }, signal).catch((thrown: unknown) => thrown);

  expect(error).toMatchObject({ code: 'unsupported_audio_format', retryable: false });
});

test.skipIf(!ffmpeg)('rejects an over-limit recording without truncating it', async () => {
  const error = await prepareOriginalForDenoise({
    bytes: wav({ sampleRate: 8_000, seconds: 601 }),
    mimeType: 'audio/wav'
  }, signal).catch((thrown: unknown) => thrown);

  expect(error).toMatchObject({ code: 'audio_too_large', retryable: false });
});

test.skipIf(!ffmpeg)('rejects audio with no samples', async () => {
  const error = await prepareOriginalForDenoise({
    bytes: wav({ seconds: 0 }),
    mimeType: 'audio/wav'
  }, signal).catch((thrown: unknown) => thrown);

  expect(error).toBeInstanceOf(DenoiseError);
  expect(error).toMatchObject({ code: 'empty_audio', retryable: false });
});

test.skipIf(!ffmpeg)('stops preparation when the caller aborts', async () => {
  const controller = new AbortController();
  controller.abort();

  const error = await prepareOriginalForDenoise({ bytes: wav(), mimeType: 'audio/wav' }, controller.signal)
    .catch((thrown: unknown) => thrown);

  expect(error).toBeInstanceOf(Error);
});

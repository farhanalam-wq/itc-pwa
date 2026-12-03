import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MAX_TRANSCRIBABLE_RECORDING_SECONDS } from '@itc/domain';
import { DENOISE_INPUT_MIME_TYPE, DENOISE_SAMPLE_RATE, DenoiseError, assertDenoiseDuration } from './denoise';

const DEMUXERS: Record<string, string> = {
  'audio/webm': 'matroska',
  'video/webm': 'matroska',
  'audio/mp4': 'mov',
  'video/mp4': 'mov',
  'audio/x-m4a': 'mov',
  'audio/m4a': 'mov',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/ogg': 'ogg',
  'audio/mp3': 'mp3',
  'audio/mpeg': 'mp3',
  'audio/mpga': 'mp3',
  'audio/flac': 'flac'
};

const BYTES_PER_SECOND = DENOISE_SAMPLE_RATE * 2;
const MIN_DURATION_SECONDS = 0.001;
const PREPARE_TIMEOUT_MS = 120_000;

export interface PreparedAudio {
  bytes: Uint8Array<ArrayBuffer>;
  mimeType: string;
  durationSeconds: number;
  sha256: string;
}

async function runFfmpeg(args: string[], signal: AbortSignal): Promise<void> {
  const ffmpeg = Bun.which('ffmpeg');
  if (!ffmpeg) {
    throw new DenoiseError('provider_not_configured', 'FFmpeg is required for server denoising.', true);
  }
  const process = Bun.spawn([ffmpeg, ...args], {
    stdout: 'ignore',
    stderr: 'ignore',
    signal: AbortSignal.any([signal, AbortSignal.timeout(PREPARE_TIMEOUT_MS)])
  });
  const code = await process.exited;
  signal.throwIfAborted();
  if (code !== 0) {
    throw new DenoiseError(
      'unsupported_audio_format',
      'The original recording could not be decoded for server denoising.',
      false
    );
  }
}

/**
 * Decodes the original into 48 kHz mono PCM for duration validation, then
 * encodes a compact 96 kbps Opus copy for the Modal transport. No partial or
 * over-limit recording is silently truncated.
 */
export async function prepareOriginalForDenoise(
  input: { bytes: Uint8Array; mimeType: string },
  signal: AbortSignal
): Promise<PreparedAudio> {
  const demuxer = DEMUXERS[input.mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? ''];
  if (!demuxer) {
    throw new DenoiseError('unsupported_audio_format', 'This recording format is not supported for server denoising.', false);
  }
  signal.throwIfAborted();
  const directory = await mkdtemp(join(tmpdir(), 'itc-denoise-prepare-'));
  try {
    const source = join(directory, 'input');
    const pcm = join(directory, 'decoded.pcm');
    const prepared = join(directory, 'prepared.ogg');
    await Bun.write(source, input.bytes);

    await runFfmpeg([
      '-nostdin', '-hide_banner', '-loglevel', 'error',
      '-protocol_whitelist', 'file', '-f', demuxer, '-i', source,
      '-map', '0:a:0', '-t', String(MAX_TRANSCRIBABLE_RECORDING_SECONDS + 1),
      '-ac', '1', '-ar', String(DENOISE_SAMPLE_RATE), '-f', 's16le', pcm
    ], signal);

    const pcmBytes = await Bun.file(pcm).bytes();
    const durationSeconds = pcmBytes.byteLength / BYTES_PER_SECOND;
    if (durationSeconds < MIN_DURATION_SECONDS) {
      throw new DenoiseError('empty_audio', 'The recording contains no usable audio.', false);
    }
    assertDenoiseDuration(durationSeconds);

    await runFfmpeg([
      '-nostdin', '-hide_banner', '-loglevel', 'error',
      '-f', 's16le', '-ar', String(DENOISE_SAMPLE_RATE), '-ac', '1', '-i', pcm,
      '-c:a', 'libopus', '-b:a', '96k', '-f', 'ogg', prepared
    ], signal);

    const bytes = await Bun.file(prepared).bytes();
    if (bytes.byteLength === 0) {
      throw new DenoiseError('empty_audio', 'The prepared analysis audio is empty.', false);
    }
    return {
      bytes,
      mimeType: DENOISE_INPUT_MIME_TYPE,
      durationSeconds,
      sha256: createHash('sha256').update(bytes).digest('hex')
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

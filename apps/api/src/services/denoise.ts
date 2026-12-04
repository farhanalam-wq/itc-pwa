import { MAX_TRANSCRIBABLE_RECORDING_SECONDS } from '@itc/domain';

export const DENOISE_MODEL = 'DeepFilterNet3';
export const DENOISE_SAMPLE_RATE = 48_000;
export const DENOISE_OUTPUT_MIME_TYPE = 'audio/ogg';
export const DENOISE_INPUT_MIME_TYPE = 'audio/ogg';

const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_MAX_INPUT_BYTES = 27_262_976; // 26 MiB of prepared Opus input.

export class DenoiseError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
    readonly remoteJobFailed = false
  ) {
    super(message);
    this.name = 'DenoiseError';
  }
}

export interface PreparedDenoiseInput {
  recordingId: string;
  bytes: Uint8Array<ArrayBuffer>;
  mimeType: string;
  durationSeconds: number;
  sha256: string;
}

export interface DenoiseResult {
  bytes: Uint8Array<ArrayBuffer>;
  mimeType: string;
  sha256: string;
  byteLength: number;
  durationSeconds: number;
  sampleRateHz: typeof DENOISE_SAMPLE_RATE;
  model: string;
  modelVersion: string;
  jobId: string;
}

export interface DenoiseProvider {
  run(input: PreparedDenoiseInput, options?: {
    resumeJobId?: string;
    onJobId?: (jobId: string) => void | Promise<void>;
    signal?: AbortSignal;
  }): Promise<DenoiseResult>;
}

export interface DenoiseConfig {
  baseUrl: URL;
  key: string;
  secret: string;
  maxAttempts: number;
  maxInputBytes: number;
}

function positiveInteger(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error('Server denoise limits must be positive integers.');
  }
  return parsed;
}

/**
 * Server denoising is opt-in. Local development without Modal returns
 * `undefined`, allowing the device-side fast path to remain usable.
 */
export function readDenoiseConfig(env: Record<string, string | undefined> = Bun.env): DenoiseConfig | undefined {
  const enabled = env.SERVER_DENOISE_ENABLED?.trim().toLowerCase();
  if (enabled === 'false' || enabled === '0' || enabled === 'off') return undefined;

  const endpoint = env.MODAL_DENOISE_URL?.trim();
  const key = env.MODAL_DENOISE_KEY?.trim();
  const secret = env.MODAL_DENOISE_SECRET?.trim();
  if (!endpoint && !key && !secret && enabled !== 'true') return undefined;
  if (!endpoint || !key || !secret) {
    throw new Error('Set MODAL_DENOISE_URL, MODAL_DENOISE_KEY, and MODAL_DENOISE_SECRET to use server denoising.');
  }

  const baseUrl = new URL(endpoint);
  if (baseUrl.protocol !== 'https:' || !baseUrl.hostname.endsWith('.modal.run') || baseUrl.username
    || baseUrl.password || baseUrl.search || baseUrl.hash || baseUrl.pathname !== '/') {
    throw new Error('MODAL_DENOISE_URL must be an HTTPS Modal app origin.');
  }

  return {
    baseUrl,
    key,
    secret,
    maxAttempts: positiveInteger(env.SERVER_DENOISE_MAX_ATTEMPTS, DEFAULT_MAX_ATTEMPTS),
    maxInputBytes: positiveInteger(env.SERVER_DENOISE_MAX_INPUT_BYTES, DEFAULT_MAX_INPUT_BYTES)
  };
}

export function assertDenoiseDuration(durationSeconds: number): void {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new DenoiseError('empty_audio', 'The recording contains no usable audio.', false);
  }
  if (durationSeconds > MAX_TRANSCRIBABLE_RECORDING_SECONDS) {
    throw new DenoiseError(
      'audio_too_large',
      `Speaker analysis currently supports recordings up to ${MAX_TRANSCRIBABLE_RECORDING_SECONDS / 60} minutes.`,
      false
    );
  }
}

export class DisabledDenoiseProvider implements DenoiseProvider {
  async run(): Promise<DenoiseResult> {
    throw new DenoiseError(
      'server_denoise_not_configured',
      'Server denoising is not configured. Set the Modal denoise environment variables and retry.',
      false
    );
  }
}

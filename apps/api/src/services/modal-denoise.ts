import {
  DENOISE_OUTPUT_MIME_TYPE,
  DENOISE_SAMPLE_RATE,
  DenoiseError,
  type DenoiseConfig,
  type DenoiseProvider,
  type DenoiseResult,
  type PreparedDenoiseInput
} from './denoise';

const REQUEST_TIMEOUT_MS = 30_000;
const POLL_INTERVAL_MS = 2_000;
const MAX_WAIT_MS = 15 * 60_000;
const JOB_ID_PATTERN = /^fc-[A-Za-z0-9_-]{8,96}$/;

interface ModalDenoiseMetadata {
  audioSha256: string;
  byteLength: number;
  durationMs: number;
  sampleRateHz: number;
  model: string;
  modelVersion: string;
  mimeType: string;
}

type HttpRequest = (url: URL, init: RequestInit) => Promise<Response>;

function parseObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Modal returned an invalid denoise response.');
  }
  return value as Record<string, unknown>;
}

function parseJobId(value: unknown): string {
  if (typeof value !== 'string' || !JOB_ID_PATTERN.test(value)) {
    throw new Error('Expected a valid Modal denoise job ID.');
  }
  return value;
}

function parseMetadata(value: unknown): ModalDenoiseMetadata {
  const result = parseObject(value);
  const audioSha256 = result.audioSha256;
  const byteLength = result.byteLength;
  const durationMs = result.durationMs;
  const sampleRateHz = result.sampleRateHz;
  const model = result.model;
  const modelVersion = result.modelVersion;
  const mimeType = result.mimeType;
  if (typeof audioSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(audioSha256)
    || typeof byteLength !== 'number' || !Number.isInteger(byteLength) || byteLength <= 0
    || typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0
    || sampleRateHz !== DENOISE_SAMPLE_RATE
    || typeof model !== 'string' || !model
    || typeof modelVersion !== 'string' || !modelVersion
    || typeof mimeType !== 'string' || !mimeType) {
    throw new Error('Modal returned invalid denoise metadata.');
  }
  return { audioSha256, byteLength, durationMs, sampleRateHz, model, modelVersion, mimeType };
}

export class ModalDenoiseClient implements DenoiseProvider {
  constructor(
    private readonly config: DenoiseConfig,
    private readonly request: HttpRequest = fetch
  ) {}

  async run(
    input: PreparedDenoiseInput,
    options: {
      resumeJobId?: string;
      onJobId?: (jobId: string) => void | Promise<void>;
      signal?: AbortSignal;
    } = {}
  ): Promise<DenoiseResult> {
    const signal = options.signal;
    signal?.throwIfAborted();
    if (input.bytes.byteLength > this.config.maxInputBytes) {
      throw new DenoiseError('denoise_input_too_large', 'The prepared analysis audio exceeds the denoise transport limit.', false);
    }
    const jobId = options.resumeJobId
      ? parseJobId(options.resumeJobId)
      : await this.submit(input, signal);
    await options.onJobId?.(jobId);

    const deadline = performance.now() + MAX_WAIT_MS;
    let metadata: ModalDenoiseMetadata | undefined;
    while (performance.now() < deadline) {
      signal?.throwIfAborted();
      let response: Response;
      try {
        response = await this.send(`/jobs/${encodeURIComponent(jobId)}`, { method: 'GET' }, signal);
      } catch {
        signal?.throwIfAborted();
        await Bun.sleep(POLL_INTERVAL_MS);
        continue;
      }
      if (response.status === 429 || response.status >= 500) {
        await response.body?.cancel();
        await Bun.sleep(POLL_INTERVAL_MS);
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new DenoiseError('denoise_poll_failed', `Modal denoise polling returned HTTP ${response.status}.`, true);
      }
      const status = parseObject(await response.json());
      if (status.state === 'completed') {
        metadata = parseMetadata(status.result);
        break;
      }
      if (status.state === 'failed') {
        const failure = parseObject(status.error);
        throw new DenoiseError(
          typeof failure.code === 'string' ? failure.code : 'denoise_failed',
          typeof failure.message === 'string' ? failure.message : 'Modal could not complete denoising.',
          failure.retryable === true,
          true
        );
      }
      if (status.state !== 'processing') {
        throw new DenoiseError('denoise_invalid_state', 'Modal returned an unknown denoise job state.', true);
      }
      await Bun.sleep(POLL_INTERVAL_MS);
    }
    if (!metadata) {
      throw new DenoiseError('denoise_timeout', 'Server denoising exceeded its processing time limit.', true);
    }

    const bytes = await this.download(jobId, signal);
    if (bytes.byteLength !== metadata.byteLength) {
      throw new DenoiseError('denoise_size_mismatch', 'The denoised audio size did not match the Modal result.', true);
    }
    const digest = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
    if (digest !== metadata.audioSha256) {
      throw new DenoiseError('denoise_hash_mismatch', 'The denoised audio hash did not match the Modal result.', true);
    }
    return {
      bytes,
      mimeType: metadata.mimeType || DENOISE_OUTPUT_MIME_TYPE,
      sha256: digest,
      byteLength: bytes.byteLength,
      durationSeconds: metadata.durationMs / 1000,
      sampleRateHz: DENOISE_SAMPLE_RATE,
      model: metadata.model,
      modelVersion: metadata.modelVersion,
      jobId
    };
  }

  private async submit(input: PreparedDenoiseInput, signal?: AbortSignal): Promise<string> {
    const response = await this.send('/jobs', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Audio-Mime-Type': input.mimeType,
        'X-Expected-Duration-Seconds': String(input.durationSeconds),
        'X-Audio-Sha256': input.sha256
      },
      body: input.bytes
    }, signal);
    if (response.status !== 202) {
      const payload = await response.json().catch(() => undefined);
      await response.body?.cancel().catch(() => undefined);
      const error = payload && typeof payload === 'object' && 'error' in payload
        ? parseObject((payload as { error: unknown }).error)
        : undefined;
      throw new DenoiseError(
        error && typeof error.code === 'string' ? error.code : 'denoise_submit_failed',
        error && typeof error.message === 'string' ? error.message : `Modal denoise submission returned HTTP ${response.status}.`,
        error?.retryable !== false
      );
    }
    return parseJobId(parseObject(await response.json()).jobId);
  }

  private async download(jobId: string, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
    const response = await this.send(`/jobs/${encodeURIComponent(jobId)}/audio`, { method: 'GET' }, signal);
    if (!response.ok) {
      await response.body?.cancel();
      throw new DenoiseError('denoise_download_failed', `Modal denoise download returned HTTP ${response.status}.`, true);
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  private send(path: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('Modal-Key', this.config.key);
    headers.set('Modal-Secret', this.config.secret);
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    return this.request(new URL(path, this.config.baseUrl), {
      ...init,
      headers,
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout
    });
  }
}

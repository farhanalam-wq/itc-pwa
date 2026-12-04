import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { DENOISE_SAMPLE_RATE, DenoiseError, type DenoiseConfig } from './denoise';
import { ModalDenoiseClient } from './modal-denoise';

const AUDIO = new Uint8Array([9, 8, 7, 6, 5]);
const AUDIO_SHA256 = createHash('sha256').update(AUDIO).digest('hex');
const JOB_ID = 'fc-abcdef1234567890';

const config: DenoiseConfig = {
  baseUrl: new URL('https://example--itc-denoise-staging.modal.run'),
  key: 'wk_test',
  secret: 'ws_test',
  maxAttempts: 5,
  maxInputBytes: 1024
};

function metadata(overrides: Record<string, unknown> = {}) {
  return {
    audioSha256: AUDIO_SHA256,
    byteLength: AUDIO.byteLength,
    durationMs: 1_500,
    sampleRateHz: DENOISE_SAMPLE_RATE,
    model: 'DeepFilterNet3',
    modelVersion: '0.5.6',
    mimeType: 'audio/ogg',
    ...overrides
  };
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

interface RecordedRequest {
  url: string;
  method: string;
  headers: Headers;
  body: BodyInit | null | undefined;
}

function transport(
  handle: (request: RecordedRequest) => Response | Promise<Response>
): { request: (url: URL, init: RequestInit) => Promise<Response>; calls: RecordedRequest[] } {
  const calls: RecordedRequest[] = [];
  return {
    calls,
    async request(url, init) {
      const recorded: RecordedRequest = {
        url: url.toString(),
        method: init.method ?? 'GET',
        headers: new Headers(init.headers),
        body: init.body
      };
      calls.push(recorded);
      return handle(recorded);
    }
  };
}

function input() {
  return {
    recordingId: 'recording-1',
    bytes: new Uint8Array([1, 2, 3]),
    mimeType: 'audio/ogg',
    durationSeconds: 1.5,
    sha256: createHash('sha256').update(new Uint8Array([1, 2, 3])).digest('hex')
  };
}

test('submits, polls, downloads, and verifies the denoised artifact', async () => {
  const fake = transport((request) => {
    if (request.url.endsWith('/jobs') && request.method === 'POST') {
      return json({ jobId: JOB_ID }, 202);
    }
    if (request.url.endsWith(`/jobs/${JOB_ID}`)) {
      return json({ state: 'completed', result: metadata() });
    }
    if (request.url.endsWith(`/jobs/${JOB_ID}/audio`)) {
      return new Response(AUDIO, { headers: { 'content-type': 'audio/ogg' } });
    }
    return json({ error: { code: 'not_found' } }, 404);
  });
  const client = new ModalDenoiseClient(config, fake.request);
  const jobIds: string[] = [];

  const result = await client.run(input(), { onJobId: (jobId) => { jobIds.push(jobId); } });

  expect(result).toMatchObject({
    jobId: JOB_ID,
    sha256: AUDIO_SHA256,
    byteLength: AUDIO.byteLength,
    durationSeconds: 1.5,
    sampleRateHz: DENOISE_SAMPLE_RATE,
    model: 'DeepFilterNet3',
    modelVersion: '0.5.6',
    mimeType: 'audio/ogg'
  });
  expect(jobIds).toEqual([JOB_ID]);

  const submit = fake.calls[0]!;
  expect(submit.url).toBe('https://example--itc-denoise-staging.modal.run/jobs');
  expect(submit.headers.get('Modal-Key')).toBe('wk_test');
  expect(submit.headers.get('Modal-Secret')).toBe('ws_test');
  expect(submit.headers.get('Content-Type')).toBe('application/octet-stream');
  expect(submit.headers.get('X-Audio-Mime-Type')).toBe('audio/ogg');
  expect(submit.headers.get('X-Audio-Sha256')).toBe(input().sha256);
});

test('resumes a stored job without resubmitting the original', async () => {
  const fake = transport((request) => {
    if (request.url.endsWith(`/jobs/${JOB_ID}`)) {
      return json({ state: 'completed', result: metadata() });
    }
    if (request.url.endsWith(`/jobs/${JOB_ID}/audio`)) return new Response(AUDIO);
    return json({ error: { code: 'unexpected' } }, 500);
  });
  const client = new ModalDenoiseClient(config, fake.request);

  await client.run(input(), { resumeJobId: JOB_ID });

  expect(fake.calls.map((call) => call.url)).toEqual([
    `https://example--itc-denoise-staging.modal.run/jobs/${JOB_ID}`,
    `https://example--itc-denoise-staging.modal.run/jobs/${JOB_ID}/audio`
  ]);
});

test('maps a failed job to a retryable denoise error', async () => {
  const fake = transport(() => json({
    state: 'failed',
    error: { code: 'denoise_timeout', message: 'Too slow.', retryable: true }
  }));
  const client = new ModalDenoiseClient(config, fake.request);

  const error = await client.run(input(), { resumeJobId: JOB_ID }).catch((thrown: unknown) => thrown);

  expect(error).toBeInstanceOf(DenoiseError);
  expect(error).toMatchObject({ code: 'denoise_timeout', message: 'Too slow.', retryable: true, remoteJobFailed: true });
});

test('keeps a permanent job failure non-retryable', async () => {
  const fake = transport(() => json({
    state: 'failed',
    error: { code: 'audio_too_large', message: 'Too long.', retryable: false }
  }));
  const client = new ModalDenoiseClient(config, fake.request);

  const error = await client.run(input(), { resumeJobId: JOB_ID }).catch((thrown: unknown) => thrown);

  expect(error).toMatchObject({ code: 'audio_too_large', retryable: false });
});

test('rejects a downloaded artifact whose hash does not match', async () => {
  const fake = transport((request) => {
    if (request.url.endsWith('/audio')) return new Response(AUDIO);
    return json({ state: 'completed', result: metadata({ audioSha256: 'a'.repeat(64) }) });
  });
  const client = new ModalDenoiseClient(config, fake.request);

  const error = await client.run(input(), { resumeJobId: JOB_ID }).catch((thrown: unknown) => thrown);

  expect(error).toMatchObject({ code: 'denoise_hash_mismatch', retryable: true });
});

test('rejects a downloaded artifact whose size does not match', async () => {
  const fake = transport((request) => {
    if (request.url.endsWith('/audio')) return new Response(AUDIO);
    return json({ state: 'completed', result: metadata({ byteLength: 99 }) });
  });
  const client = new ModalDenoiseClient(config, fake.request);

  const error = await client.run(input(), { resumeJobId: JOB_ID }).catch((thrown: unknown) => thrown);

  expect(error).toMatchObject({ code: 'denoise_size_mismatch', retryable: true });
});

test('rejects an invalid job id before polling', async () => {
  const fake = transport(() => json({ jobId: 'not-a-modal-job' }, 202));
  const client = new ModalDenoiseClient(config, fake.request);

  const error = await client.run(input()).catch((thrown: unknown) => thrown);

  expect(error).toBeInstanceOf(Error);
  expect(fake.calls).toHaveLength(1);
});

test('maps a rejected submission to its Modal error code', async () => {
  const fake = transport(() => json({
    error: { code: 'unsupported_media_type', message: 'Bad body.', retryable: false }
  }, 415));
  const client = new ModalDenoiseClient(config, fake.request);

  const error = await client.run(input()).catch((thrown: unknown) => thrown);

  expect(error).toMatchObject({ code: 'unsupported_media_type', message: 'Bad body.', retryable: false });
});

test('rejects input above the transport limit without calling Modal', async () => {
  const fake = transport(() => json({ jobId: JOB_ID }, 202));
  const client = new ModalDenoiseClient({ ...config, maxInputBytes: 2 }, fake.request);

  const error = await client.run(input()).catch((thrown: unknown) => thrown);

  expect(error).toMatchObject({ code: 'denoise_input_too_large', retryable: false });
  expect(fake.calls).toHaveLength(0);
});

test('retries a 5xx poll before accepting the result', async () => {
  let polls = 0;
  const fake = transport((request) => {
    if (request.url.endsWith('/audio')) return new Response(AUDIO);
    polls += 1;
    if (polls === 1) return json({ error: 'unavailable' }, 503);
    return json({ state: 'completed', result: metadata() });
  });
  const client = new ModalDenoiseClient(config, fake.request);

  const result = await client.run(input(), { resumeJobId: JOB_ID });

  expect(result.sha256).toBe(AUDIO_SHA256);
  expect(polls).toBe(2);
});

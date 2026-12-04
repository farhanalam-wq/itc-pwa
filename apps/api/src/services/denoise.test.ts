import { expect, test } from 'bun:test';
import {
  DENOISE_SAMPLE_RATE,
  DenoiseError,
  DisabledDenoiseProvider,
  assertDenoiseDuration,
  readDenoiseConfig
} from './denoise';

const validEnv = {
  MODAL_DENOISE_URL: 'https://example--itc-denoise-staging.modal.run',
  MODAL_DENOISE_KEY: 'wk_test',
  MODAL_DENOISE_SECRET: 'ws_test'
};

test('server denoising stays disabled when nothing is configured', () => {
  expect(readDenoiseConfig({})).toBeUndefined();
  expect(readDenoiseConfig({ SERVER_DENOISE_ENABLED: 'false', ...validEnv })).toBeUndefined();
  expect(readDenoiseConfig({ SERVER_DENOISE_ENABLED: '0', ...validEnv })).toBeUndefined();
  expect(readDenoiseConfig({ SERVER_DENOISE_ENABLED: 'off', ...validEnv })).toBeUndefined();
});

test('an enabled configuration requires every Modal credential', () => {
  expect(() => readDenoiseConfig({ SERVER_DENOISE_ENABLED: 'true' })).toThrow(/MODAL_DENOISE_URL/);
  expect(() => readDenoiseConfig({ ...validEnv, MODAL_DENOISE_SECRET: '' })).toThrow(/MODAL_DENOISE_SECRET/);
});

test('only an HTTPS Modal origin without a path is accepted', () => {
  expect(() => readDenoiseConfig({ ...validEnv, MODAL_DENOISE_URL: 'http://example.modal.run' })).toThrow();
  expect(() => readDenoiseConfig({ ...validEnv, MODAL_DENOISE_URL: 'https://example.modal.run/jobs' })).toThrow();
  expect(() => readDenoiseConfig({ ...validEnv, MODAL_DENOISE_URL: 'https://example.modal.run?x=1' })).toThrow();
  expect(() => readDenoiseConfig({ ...validEnv, MODAL_DENOISE_URL: 'https://example.example.com' })).toThrow();
});

test('reads bounded retry and transport limits', () => {
  expect(readDenoiseConfig(validEnv)).toEqual({
    baseUrl: new URL(validEnv.MODAL_DENOISE_URL),
    key: 'wk_test',
    secret: 'ws_test',
    maxAttempts: 5,
    maxInputBytes: 27_262_976
  });
  expect(readDenoiseConfig({
    ...validEnv,
    SERVER_DENOISE_MAX_ATTEMPTS: '3',
    SERVER_DENOISE_MAX_INPUT_BYTES: '1024'
  })).toMatchObject({ maxAttempts: 3, maxInputBytes: 1024 });
  expect(() => readDenoiseConfig({ ...validEnv, SERVER_DENOISE_MAX_ATTEMPTS: '0' })).toThrow();
  expect(() => readDenoiseConfig({ ...validEnv, SERVER_DENOISE_MAX_INPUT_BYTES: '1.5' })).toThrow();
});

test('duration validation rejects empty and over-limit audio', () => {
  expect(() => assertDenoiseDuration(0)).toThrow(DenoiseError);
  expect(() => assertDenoiseDuration(Number.NaN)).toThrow(DenoiseError);
  expect(() => assertDenoiseDuration(601)).toThrow(/10 minutes/);
  expect(() => assertDenoiseDuration(600)).not.toThrow();

  try {
    assertDenoiseDuration(601);
  } catch (error) {
    expect(error).toMatchObject({ code: 'audio_too_large', retryable: false });
  }
});

test('the disabled provider fails without pretending to denoise', async () => {
  const error = await new DisabledDenoiseProvider().run().catch((thrown: unknown) => thrown);

  expect(error).toBeInstanceOf(DenoiseError);
  expect(error).toMatchObject({ code: 'server_denoise_not_configured', retryable: false });
  expect(DENOISE_SAMPLE_RATE).toBe(48_000);
});

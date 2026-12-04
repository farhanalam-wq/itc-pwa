import { GEMINI_LIVE_SAMPLE_RATE, GEMINI_LIVE_TRANSCRIPTION_MODEL, transcribeGeminiLive } from './gemini-live-transcription';
import { OPENAI_LIVE_SAMPLE_RATE, OPENAI_LIVE_TRANSCRIPTION_MODEL, transcribeOpenAIRealtime } from './openai-realtime-transcription';

const fixtureText = 'The blue box contains twelve packets. This is a synthetic transcription test.';

function synthesizePcm(sampleRate: number): Uint8Array {
  const result = Bun.spawnSync([
    'ffmpeg', '-nostdin', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `flite=text='${fixtureText}'`,
    '-map', '0:a:0', '-ac', '1', '-ar', String(sampleRate), '-f', 's16le', 'pipe:1'
  ]);
  if (result.exitCode !== 0 || !result.stdout.length) {
    throw new Error('Could not generate the synthetic fixture. Use FFmpeg with the flite filter.');
  }
  return result.stdout;
}

if (import.meta.main) {
  try {
    const provider = Bun.argv[2] ?? 'openai';
    if (provider !== 'openai' && provider !== 'gemini') throw new Error('Choose openai or gemini.');
    const config = provider === 'openai'
      ? { key: 'OPENAI_API_KEY', transcribe: transcribeOpenAIRealtime, rate: OPENAI_LIVE_SAMPLE_RATE, model: OPENAI_LIVE_TRANSCRIPTION_MODEL }
      : { key: 'GEMINI_API_KEY', transcribe: transcribeGeminiLive, rate: GEMINI_LIVE_SAMPLE_RATE, model: GEMINI_LIVE_TRANSCRIPTION_MODEL };
    if (!Bun.env[config.key]?.trim()) throw new Error(`Set ${config.key} in the API environment.`);
    const pcm = synthesizePcm(config.rate);
    const startedAt = performance.now();
    const text = await config.transcribe(pcm, AbortSignal.timeout(30_000));
    if (!text.trim()) throw new Error(`${config.model} returned an empty transcript for the synthetic speech.`);
    console.log(JSON.stringify({
      fixture: 'synthetic', model: config.model,
      reference: fixtureText, transcript: text, elapsedMs: Math.round(performance.now() - startedAt)
    }, null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Transcription smoke test failed.');
    process.exitCode = 1;
  }
}

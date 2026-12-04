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
    if (!Bun.env.OPENAI_API_KEY?.trim()) throw new Error('Set OPENAI_API_KEY in the API environment.');
    const pcm = synthesizePcm(OPENAI_LIVE_SAMPLE_RATE);
    const startedAt = performance.now();
    const text = await transcribeOpenAIRealtime(pcm, AbortSignal.timeout(30_000));
    if (!text.trim()) throw new Error('OpenAI Realtime returned an empty transcript for the synthetic speech.');
    console.log(JSON.stringify({
      fixture: 'synthetic', model: OPENAI_LIVE_TRANSCRIPTION_MODEL,
      reference: fixtureText, transcript: text, elapsedMs: Math.round(performance.now() - startedAt)
    }, null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Transcription smoke test failed.');
    process.exitCode = 1;
  }
}

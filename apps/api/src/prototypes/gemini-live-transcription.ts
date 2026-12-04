import { AudioTranscriptionConfigMode, GoogleGenAI, Modality, type LiveConnectParameters, type Session } from '@google/genai';

export const GEMINI_LIVE_TRANSCRIPTION_MODEL = 'gemini-3.5-transcribe-live';
export const GEMINI_LIVE_SAMPLE_RATE = 16_000;

type LiveConnection = Pick<Session, 'sendRealtimeInput' | 'close'>;

function connectGemini(params: LiveConnectParameters): Promise<LiveConnection> {
  const apiKey = Bun.env.GEMINI_API_KEY?.trim();
  if (!apiKey) throw new Error('Set GEMINI_API_KEY in the API environment.');
  return new GoogleGenAI({ apiKey, enterprise: false, apiVersion: 'v1beta' }).live.connect(params);
}

export async function transcribeGeminiLive(
  pcm: Uint8Array,
  signal: AbortSignal,
  connect: (params: LiveConnectParameters) => Promise<LiveConnection> = connectGemini,
  languageCodes = ['en-US']
): Promise<string> {
  if (pcm.length === 0 || pcm.length % 2 !== 0) throw new Error('Gemini Live requires complete PCM16 samples.');
  signal.throwIfAborted();
  const frameBytes = GEMINI_LIVE_SAMPLE_RATE * 2 / 10;
  const stopped = new AbortController();
  const replaySignal = AbortSignal.any([signal, stopped.signal]);
  const ready = Promise.withResolvers<void>();
  let session: LiveConnection | undefined;
  let abort: () => void = () => {};
  let ended = false;
  try {
    return await new Promise<string>((resolve, reject) => {
      abort = () => reject(new Error('Gemini Live transcription exceeded its deadline or was cancelled.'));
      signal.addEventListener('abort', abort, { once: true });
      void (async () => {
        const connected = await connect({
          model: GEMINI_LIVE_TRANSCRIPTION_MODEL,
          config: {
            responseModalities: [Modality.TEXT],
            inputAudioTranscription: { mode: AudioTranscriptionConfigMode.VERBATIM, languageCodes },
            realtimeInputConfig: { automaticActivityDetection: { disabled: true } }
          },
          callbacks: {
            onmessage: (message) => {
              if (message.setupComplete) ready.resolve();
              const transcription = message.serverContent?.inputTranscription;
              if (ended && transcription && transcription.finished !== false) resolve(transcription.text ?? '');
            },
            onerror: () => reject(new Error('Gemini Live returned a connection error.')),
            onclose: ({ code }) => reject(new Error(`Gemini Live closed before sending a final transcript (${code}).`))
          }
        });
        if (replaySignal.aborted) {
          connected.close();
          return;
        }
        session = connected;
        await ready.promise;
        replaySignal.throwIfAborted();
        connected.sendRealtimeInput({ activityStart: {} });
        for (let offset = 0; offset < pcm.length; offset += frameBytes) {
          replaySignal.throwIfAborted();
          connected.sendRealtimeInput({ audio: {
            mimeType: `audio/pcm;rate=${GEMINI_LIVE_SAMPLE_RATE}`,
            data: Buffer.from(pcm.subarray(offset, offset + frameBytes)).toString('base64')
          } });
          await Bun.sleep(100);
        }
        replaySignal.throwIfAborted();
        ended = true;
        connected.sendRealtimeInput({ activityEnd: {} });
      })().catch(() => reject(new Error('Could not complete the Gemini Live transcription request.')));
    });
  } finally {
    stopped.abort();
    ready.resolve();
    signal.removeEventListener('abort', abort);
    session?.close();
  }
}

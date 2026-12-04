import { AudioTranscriptionConfigMode, GoogleGenAI, Modality, type LiveConnectParameters, type Session } from '@google/genai';
import { AudioTranscriptionError } from '../services/openai-transcription';

export const GEMINI_LIVE_TRANSCRIPTION_MODEL = 'gemini-3.5-transcribe-live';
export const GEMINI_LIVE_SAMPLE_RATE = 16_000;
const FINAL_TRANSCRIPT_TIMEOUT_MS = 15_000;

export class GeminiMissingFinalError extends AudioTranscriptionError {
  constructor() {
    super('provider_unavailable', 'Gemini Live did not return a final transcript for this clip.', true);
  }
}

type LiveConnection = Pick<Session, 'sendRealtimeInput' | 'close'>;

function connectGemini(params: LiveConnectParameters): Promise<LiveConnection> {
  const apiKey = Bun.env.GEMINI_API_KEY?.trim();
  if (!apiKey) throw new AudioTranscriptionError('provider_not_configured', 'Gemini Live is not configured.', true);
  return new GoogleGenAI({ apiKey, enterprise: false, apiVersion: 'v1beta' }).live.connect(params);
}

export async function transcribeGeminiLive(
  pcm: Uint8Array,
  signal: AbortSignal,
  connect: (params: LiveConnectParameters) => Promise<LiveConnection> = connectGemini,
  languageCodes = ['en-US'],
  finalTimeoutMs = FINAL_TRANSCRIPT_TIMEOUT_MS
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
  let finalTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<string>((resolve, reject) => {
      abort = () => reject(new AudioTranscriptionError('provider_unavailable', 'Gemini Live transcription exceeded its deadline or was cancelled.', true));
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
            onerror: () => reject(new AudioTranscriptionError('provider_unavailable', 'Gemini Live returned a connection error.', true)),
            onclose: ({ code }) => reject(new AudioTranscriptionError('provider_unavailable', `Gemini Live closed before sending a final transcript (${code}).`, true))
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
        finalTimer = setTimeout(() => reject(new GeminiMissingFinalError()), finalTimeoutMs);
        connected.sendRealtimeInput({ activityEnd: {} });
      })().catch((error: unknown) => reject(error instanceof AudioTranscriptionError ? error
        : new AudioTranscriptionError('provider_unavailable', 'Could not complete the Gemini Live transcription request.', true)));
    });
  } finally {
    stopped.abort();
    clearTimeout(finalTimer);
    ready.resolve();
    signal.removeEventListener('abort', abort);
    session?.close();
  }
}

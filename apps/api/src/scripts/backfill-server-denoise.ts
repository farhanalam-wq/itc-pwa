/**
 * Reset legacy denoise failures so the running API can prepare their analysis
 * audio again. The original recording is never modified or re-uploaded.
 *
 * Usage:
 *   bun run backfill:denoise -- --dry-run
 *   bun run backfill:denoise -- --limit 25
 *   bun run backfill:denoise -- --recording-id <uuid>
 *
 * The script only resets queue and analysis state. A running API drains the
 * queue on its next cycle; it does not call Modal or OpenAI itself.
 */

import { MongoClient } from 'mongodb';
import type { RecordingMetadata } from '@itc/domain';
import { createMongoRecordingRepository } from '../repositories/mongo-recording-repository';
import { createMongoTranscriptionRepository } from '../repositories/mongo-transcription-repository';
import { readMongoConfig } from '../services/storage/config';
import { OPENAI_TRANSCRIPTION_MODEL } from '../services/openai-transcription';

const LEGACY_DENOISE_ERRORS = new Set([
  'denoised_audio_unavailable',
  'denoiser_overloaded',
  'denoiser_unavailable',
  'denoise_unavailable',
  'server_denoise_not_configured',
  'denoise_timeout',
  'denoise_failed'
]);

const BATCH_SIZE = 25;
const BATCH_PAUSE_MS = 2_000;

interface Options {
  dryRun: boolean;
  limit?: number;
  recordingId?: string;
}

function readOptions(argv: string[]): Options {
  let dryRun = false;
  let limit: number | undefined;
  let recordingId: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === '--dry-run') dryRun = true;
    else if (value === '--limit') {
      const parsed = Number(argv[index + 1]);
      if (!Number.isInteger(parsed) || parsed <= 0) throw new Error('--limit must be a positive integer.');
      limit = parsed;
      index += 1;
    } else if (value === '--recording-id') {
      recordingId = argv[index + 1];
      if (!recordingId) throw new Error('--recording-id requires a value.');
      index += 1;
    } else if (value.startsWith('--')) {
      throw new Error(`Unknown option: ${value}`);
    }
  }
  return { dryRun, limit, recordingId };
}

function isLegacyFailure(recording: RecordingMetadata): boolean {
  if (recording.analysisState !== 'error') return false;
  const audio = recording.denoisedAnalysisAudio;
  if (audio?.state === 'ready') return false;
  const code = audio?.errorCode;
  return Boolean(code && LEGACY_DENOISE_ERRORS.has(code));
}

async function main(): Promise<void> {
  const options = readOptions(Bun.argv.slice(2));
  const mongo = readMongoConfig();
  if (!mongo) throw new Error('MONGODB_URI and MONGODB_DATABASE are required for the backfill.');

  const client = new MongoClient(mongo.uri, { serverSelectionTimeoutMS: 5_000 });
  await client.connect();
  try {
    const database = client.db(mongo.database);
    const recordings = await createMongoRecordingRepository(database);
    const jobs = await createMongoTranscriptionRepository(database);

    const candidates: RecordingMetadata[] = [];
    if (options.recordingId) {
      const recording = await recordings.getRecording(options.recordingId);
      if (!recording) throw new Error(`Recording ${options.recordingId} is not durably stored.`);
      if (!isLegacyFailure(recording)) {
        console.log(`Recording ${recording.id} is not a legacy denoise failure; nothing to do.`);
        return;
      }
      candidates.push(recording);
    } else {
      const wanted = options.limit ?? Number.POSITIVE_INFINITY;
      let offset = 0;
      while (candidates.length < wanted) {
        const page = await recordings.listRecordings({ analysisState: 'error', offset, limit: 100 });
        for (const recording of page.recordings) {
          if (candidates.length >= wanted) break;
          if (isLegacyFailure(recording)) candidates.push(recording);
        }
        if (page.nextOffset === null) break;
        offset = page.nextOffset;
      }
    }

    console.log(`${options.dryRun ? 'Would reset' : 'Resetting'} ${candidates.length} legacy denoise failure(s).`);
    for (const [index, recording] of candidates.entries()) {
      const code = recording.denoisedAnalysisAudio?.errorCode ?? 'unknown';
      if (options.dryRun) {
        console.log(`- ${recording.id} (${code})`);
        continue;
      }
      await recordings.beginServerDenoise(recording.id);
      await recordings.transitionAnalysisState(recording.id, 'preparing');
      const existing = await jobs.get(recording.id);
      if (existing) {
        const requeued = await jobs.requeueForPreparation(recording.id);
        if (!requeued) console.warn(`- ${recording.id}: the existing job could not be requeued.`);
      } else {
        await jobs.enqueue(recording.id, OPENAI_TRANSCRIPTION_MODEL, 'diarized');
      }
      console.log(`- ${recording.id} reset from ${code}`);
      if ((index + 1) % BATCH_SIZE === 0) await Bun.sleep(BATCH_PAUSE_MS);
    }
    if (!options.dryRun && candidates.length) {
      console.log('The API drain will prepare these recordings on its next cycle.');
    }
  } finally {
    await client.close();
  }
}

await main();

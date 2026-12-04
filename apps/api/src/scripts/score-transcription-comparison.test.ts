import { expect, test } from 'bun:test';
import type { TranscriptionComparison } from '@itc/domain';
import { scoreComparison } from './score-transcription-comparison';

const comparison: TranscriptionComparison = {
  id: 'synthetic-score', recordingId: 'synthetic', state: 'completed', createdAt: '2026-12-04T00:00:00.000Z',
  clips: [
    { id: 'turn-1', startMs: 0, endMs: 500, speaker: 'Speaker 1', overlapsSpeech: false },
    { id: 'turn-2', startMs: 500, endMs: 800, speaker: 'Speaker 2', overlapsSpeech: false }
  ],
  runs: [
    { provider: 'openai-file', model: 'gpt-transcribe', state: 'completed', results: {
      'turn-1': { state: 'text', text: 'Bengal, 12!' }, 'turn-2': { state: 'text', text: 'বাংলা।' }
    } },
    { provider: 'openai-realtime', model: 'gpt-live-transcribe', state: 'partial', results: {
      'turn-1': { state: 'text', text: 'Bengal 20' }, 'turn-2': { state: 'failed' }
    } }
  ]
};

test('scores script-preserving text and counts a failed speech clip as missing words', () => {
  const reference = { comparisonId: comparison.id, clips: { 'turn-1': 'bengal 12', 'turn-2': 'বাংলা' } };
  const score = scoreComparison(comparison, reference);
  expect(score.referenceWords).toBe(3);
  expect(score.results).toMatchObject([
    { wordErrorRate: 0, graphemeErrorRate: 0, speechClipsWithText: 2, missingOrFailedClips: 0 },
    { wordEdits: 2, wordErrorRate: 2 / 3, speechClipsWithText: 1, missingOrFailedClips: 1 }
  ]);
  expect(() => scoreComparison(comparison, { ...reference, comparisonId: 'other' })).toThrow('different comparison');
});

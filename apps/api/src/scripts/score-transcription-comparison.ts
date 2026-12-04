import type { TranscriptionComparison } from '@itc/domain';

const NORMALIZER = 'unicode-nfc-words-graphemes-v1';
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function normalize(text: string) {
  return text.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}\u200c\u200d]+/gu, ' ').trim();
}

function editDistance(expected: string[], actual: string[]) {
  let previous = Array.from({ length: actual.length + 1 }, (_, index) => index);
  for (const [row, token] of expected.entries()) {
    const next = [row + 1];
    for (const [column, candidate] of actual.entries()) {
      next.push(Math.min(previous[column + 1]! + 1, next[column]! + 1, previous[column]! + Number(token !== candidate)));
    }
    previous = next;
  }
  return previous[actual.length]!;
}

function words(text: string) {
  return text ? text.split(' ') : [];
}

function characters(text: string) {
  return Array.from(graphemes.segment(text), ({ segment }) => segment).filter((segment) => segment !== ' ');
}

export function scoreComparison(comparison: TranscriptionComparison, reference: { comparisonId: string; clips: Record<string, string> }) {
  if (reference.comparisonId !== comparison.id) throw new Error('The reference belongs to a different comparison.');
  const expected = comparison.clips?.map(({ id }) => {
    const text = reference.clips[id];
    if (typeof text !== 'string') throw new Error(`A human-reviewed reference is required for ${id}.`);
    const normalized = normalize(text);
    return { id, words: words(normalized), characters: characters(normalized) };
  });
  if (!expected?.length || !comparison.runs.length) throw new Error('The comparison has no clips or provider runs to score.');
  if (comparison.state !== 'completed') throw new Error('Wait for the comparison to finish before scoring.');
  if (Object.keys(reference.clips).length !== expected.length) throw new Error('The reference clip IDs must match the comparison manifest.');
  const referenceWords = expected.reduce((total, clip) => total + clip.words.length, 0);
  const referenceCharacters = expected.reduce((total, clip) => total + clip.characters.length, 0);
  const speechClips = expected.filter((clip) => clip.words.length > 0).length;
  return {
    comparisonId: comparison.id, normalizer: NORMALIZER, referenceWords, referenceCharacters, speechClips,
    results: comparison.runs.map((run) => {
      let wordEdits = 0;
      let characterEdits = 0;
      let speechClipsWithText = 0;
      let missingOrFailedClips = 0;
      let emptyClips = 0;
      for (const clip of expected) {
        const result = run.results[clip.id];
        if (!result || result.state === 'failed') missingOrFailedClips += 1;
        if (result?.state === 'empty') emptyClips += 1;
        const text = normalize(result?.state === 'text' ? result.text ?? '' : '');
        if (clip.words.length && text) speechClipsWithText += 1;
        wordEdits += editDistance(clip.words, words(text));
        characterEdits += editDistance(clip.characters, characters(text));
      }
      return {
        provider: run.provider, model: run.model, state: run.state, elapsedMs: run.elapsedMs,
        wordErrorRate: referenceWords ? wordEdits / referenceWords : null,
        graphemeErrorRate: referenceCharacters ? characterEdits / referenceCharacters : null,
        wordEdits, characterEdits, speechClipsWithText, missingOrFailedClips, emptyClips
      };
    })
  };
}

if (import.meta.main) {
  try {
    const [comparisonPath, referencePath] = Bun.argv.slice(2);
    if (!comparisonPath || !referencePath) throw new Error('Usage: bun src/scripts/score-transcription-comparison.ts comparison.json reference.json');
    const [comparison, reference] = await Promise.all([Bun.file(comparisonPath).json(), Bun.file(referencePath).json()]);
    console.log(JSON.stringify(scoreComparison(comparison, reference), null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Could not score this comparison.');
    process.exitCode = 1;
  }
}

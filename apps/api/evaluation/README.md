# Synthetic speaker and script evaluation

From the repository root, generate the fixtures using the server's configured OpenAI key. This makes four text-to-speech calls and uses Python and FFmpeg to mix the voices. Keep the generated files outside Git.

```bash
bun run --cwd apps/api evaluation/generate-synthetic-conversations.ts /tmp/itc-evaluation
bun run --cwd apps/api prototype:diarize /tmp/itc-evaluation/clean-intrasentence.wav --modal --transcribe
bun run --cwd apps/api prototype:diarize /tmp/itc-evaluation/noise-overlap.wav --modal --transcribe
```

The two samples use the same two AI-generated voices and four placements. The noisy sample mixes filtered synthetic noise at 8 dB global SNR and inserts an interruption with 720 ms of clip placement overlap. Reference JSON files describe the prompts and placement ranges. Text-to-speech may deviate from its prompt, and placement ranges include silence, so these are checks for regression and comparison rather than ground truth for diarization error rate or word error rate.

## Historical comparison results

| Synthetic sample | Speakers and order | GPT clip requests | GPT whole file | GPT clips, sequential |
| --- | --- | ---: | ---: | ---: |
| Clean within-sentence switches (20.56 s) | Two, A → B → A → B | 5 | 1.71 s | 4.89 s |
| Noise and interruption (19.66 s) | Two, A → B → A → B | 7 | 1.48 s | 5.76 s |

Community-1 flagged 557 ms of overlap in the noisy sample. In both samples, GPT still rendered some uninterrupted mixed-language phrases in the wrong script. The noisy clip transcript dropped “at nine” and rendered the short Hindi reply `बिल्कुल` as “Bill Cole.” These results support staging the speaker timeline. They do not establish reliable native-script output in field conditions.

## Multi-transcriber pilot

Set `TRANSCRIPTION_COMPARISONS_ENABLED=1` in the API environment. Set `GEMINI_API_KEY` there to include Gemini Live. Run the synthetic smoke command for each credential before processing pilot recordings.

```bash
bun run --cwd apps/api prototype:transcribe-live openai
bun run --cwd apps/api prototype:transcribe-live gemini
```

Upload a new recording with comparisons enabled. The API queues all configured models once the denoised copy is stored. In the Manager, open the transcript and choose **View transcript comparisons** to check progress. For scoring, save the completed comparison detail response from the Manager’s authenticated request to `GET /v1/recordings/:recordingId/transcript-comparisons/:comparisonId` as a local JSON file. Prepare a human-reviewed reference after listening to each clip. Use an empty reference string only when the clip contains no speech. Keep the audio and these working files outside Git.

```json
{
  "comparisonId": "the comparison ID from the response",
  "clips": {
    "turn-1": "The blue box has twelve packets.",
    "turn-2": ""
  }
}
```

The reference above is synthetic. Run the scorer from the repository root with your reviewed files.

```bash
bun apps/api/src/scripts/score-transcription-comparison.ts /tmp/comparison.json /tmp/reference.json
```

The scorer normalizes case, punctuation, and whitespace while preserving scripts and numbers. It measures word and grapheme edit rates, with missing or failed speech clips counted as deletions. The reported rates are fractions. Use coverage counts alongside the rates and manually review quantities, negation, prices and order commitments against the audio. Provider elapsed time covers the worker’s processing attempts. Use provider billing reports for actual cost.

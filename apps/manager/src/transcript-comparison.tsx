import { useEffect, useId, useState } from 'react';
import type { ApiClient } from '@itc/api-client';
import { transcriptionComparisonProviders, type TranscriptionComparison, type TranscriptionComparisonList,
  type TranscriptionComparisonProvider, type TranscriptionComparisonRun } from '@itc/domain';
import './transcript-comparison.css';

const providerLabels: Record<TranscriptionComparisonProvider, string> = {
  'openai-file': 'OpenAI File', 'openai-realtime': 'OpenAI Realtime', 'gemini-live': 'Gemini Live'
};

function isActive(comparison?: TranscriptionComparison) {
  return comparison?.state === 'queued' || comparison?.state === 'processing';
}

function clipText(result: TranscriptionComparisonRun['results'][string] | undefined) {
  if (!result) return 'Pending';
  if (result.state === 'failed') return 'Unavailable';
  if (result.state === 'empty') return 'No text returned';
  return result.text;
}

export function TranscriptComparisonPanel({ api, recordingId, audioReady, seeking, onSeek, formatTimestamp }: {
  api: ApiClient;
  recordingId: string;
  audioReady: boolean;
  seeking: boolean;
  onSeek: (startMs: number) => void;
  formatTimestamp: (ms: number) => string;
}) {
  const panelId = useId();
  const [list, setList] = useState<TranscriptionComparisonList>();
  const [comparison, setComparison] = useState<TranscriptionComparison>();
  const [selectedId, setSelectedId] = useState<string>();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const [mobileProvider, setMobileProvider] = useState<TranscriptionComparisonProvider>('openai-file');
  const [refresh, setRefresh] = useState(0);
  const active = isActive(comparison);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const loaded = await api.listTranscriptionComparisons(recordingId);
        if (cancelled) return;
        setList(loaded);
        setSelectedId((current) => current ?? loaded.comparisons[0]?.id);
        if (open && loaded.availableProviders.length && !loaded.comparisons.length) {
          timer = setTimeout(() => void load(), 3_500);
        }
      } catch (cause) {
        if (!cancelled) setError(cause instanceof Error ? cause.message : 'Could not load comparison history.');
      }
    };
    void load();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [api, open, recordingId, refresh]);

  useEffect(() => {
    if (!open || !selectedId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const result = await api.getTranscriptionComparison(recordingId, selectedId);
        if (cancelled) return;
        setComparison(result);
        setError(undefined);
        if (isActive(result)) timer = setTimeout(() => void load(), 3_500);
      } catch (cause) {
        if (cancelled) return;
        setError(cause instanceof Error ? cause.message : 'Could not load the comparison.');
      }
    };
    void load();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [api, open, recordingId, refresh, selectedId]);

  async function retry(provider: TranscriptionComparisonProvider) {
    if (!comparison) return;
    setPending(true);
    setError(undefined);
    try {
      const result = await api.retryTranscriptionComparisonRun(recordingId, comparison.id, provider);
      setComparison(result);
      setSelectedId(result.id);
      setRefresh((revision) => revision + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not retry the comparison.');
    } finally {
      setPending(false);
    }
  }

  if (!list && !error) return null;
  if (list && !list.comparisons.length && !list.availableProviders.length) return null;
  const runs = transcriptionComparisonProviders.flatMap((provider) => comparison?.runs.find((item) => item.provider === provider) ?? []);
  const selectedProvider = runs.some(({ provider }) => provider === mobileProvider) ? mobileProvider : runs[0]?.provider;
  const clips = comparison?.clips ?? [];
  const providers = list?.availableProviders ?? [];

  return <section className="transcript-comparison" aria-label="Transcript comparison">
    <button className="transcript-action" type="button" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen(!open)}>
      {open ? 'Hide transcript comparisons' : 'View transcript comparisons'}
    </button>
    {open && <div className="transcript-comparison-body" id={panelId}>
      <div className="transcript-comparison-controls">
        {Boolean(list?.comparisons.length) && <label>
          <span>Comparison run</span>
          <select value={selectedId ?? ''} disabled={pending} onChange={(event) => {
            setComparison(undefined);
            setSelectedId(event.target.value);
          }}>
            {list?.comparisons.map(({ id, createdAt }) => <option key={id} value={id}>{new Date(createdAt).toLocaleString()}</option>)}
          </select>
        </label>}
      </div>
      {error && <p className="capture-transcript-message" role="alert">{error}{' '}
        <button className="transcript-action" type="button" onClick={() => {
          setError(undefined);
          setRefresh((revision) => revision + 1);
        }}>Reload</button>
      </p>}
      {!error && !comparison && <p className="capture-transcript-message" role="status">{selectedId ? 'Loading comparison…'
        : audioReady ? 'No comparison results yet. New recordings are compared automatically.'
          : 'Comparison starts automatically when the denoised audio is ready.'}</p>}
      {comparison?.errorMessage && <p className="capture-transcript-message" role="alert">{comparison.errorMessage}</p>}
      {active && !clips.length && <p className="capture-transcript-message" role="status">{comparison?.state === 'queued' ? 'Comparison queued.' : 'Preparing the shared speaker timeline…'}</p>}
      {comparison?.state === 'failed' && comparison.retryable && providers.length > 0 &&
        <button className="transcript-action" type="button" disabled={pending} onClick={() => void retry(providers[0]!)}>Retry comparison</button>}
      {clips.length > 0 && comparison?.state !== 'stale' && <>
        <label className="transcript-comparison-mobile-provider">
          <span>Transcriber</span>
          <select value={selectedProvider} onChange={(event) => {
            const match = runs.find(({ provider }) => provider === event.target.value);
            if (match) setMobileProvider(match.provider);
          }}>
            {runs.map(({ provider }) => <option key={provider} value={provider}>{providerLabels[provider]}</option>)}
          </select>
        </label>
        <table className="transcript-comparison-table">
          <caption className="transcript-comparison-caption">Transcript results by speaker turn</caption>
          <thead><tr><th scope="col">Audio</th>{runs.map((item) => {
            const finalized = Object.values(item.results).filter(({ state }) => state !== 'failed').length;
            return <th key={item.provider} scope="col" data-secondary={item.provider !== selectedProvider}>
              <strong>{providerLabels[item.provider]}</strong>
              <span>{item.model}</span>
              <span className="transcript-comparison-status">{item.state} · {finalized}/{clips.length} clips</span>
              {item.errorMessage && <span>{item.errorMessage}</span>}
              {item.retryable && providers.includes(item.provider) &&
                <button className="transcript-action" type="button" disabled={pending || active} onClick={() => void retry(item.provider)}>Retry</button>}
            </th>;
          })}</tr></thead>
          <tbody>{clips.map((clip) => <tr key={clip.id}>
            <th scope="row">
              <button className="capture-turn-seek" type="button" disabled={seeking} onClick={() => onSeek(clip.startMs)}
                aria-label={`Seek to ${formatTimestamp(clip.startMs)} for ${clip.speaker}`}>
                {formatTimestamp(clip.startMs)}
              </button>
              <span>{clip.speaker}</span>
              {clip.overlapsSpeech && <span>Overlap</span>}
            </th>
            {runs.map(({ provider, state, results }) => <td key={provider} data-secondary={provider !== selectedProvider}>
              <span dir="auto">{(state === 'failed' || state === 'partial') && !results[clip.id] ? 'Unavailable' : clipText(results[clip.id])}</span>
            </td>)}
          </tr>)}</tbody>
        </table>
      </>}
    </div>}
  </section>;
}

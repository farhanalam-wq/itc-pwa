import type { AnalysisState } from '@itc/domain';

/** Allowed analysis transitions. Each key lists the states it may move to. */
export const ANALYSIS_TRANSITIONS: Record<AnalysisState, readonly AnalysisState[]> = {
  not_started: ['preparing', 'transcribing'],
  preparing: ['denoising', 'transcribing', 'error'],
  denoising: ['transcribing', 'error'],
  transcribing: ['analyzing', 'ready', 'error'],
  analyzing: ['ready', 'error'],
  ready: ['preparing', 'transcribing'],
  error: ['preparing', 'transcribing', 'analyzing']
};

const ANALYSIS_STATES = Object.keys(ANALYSIS_TRANSITIONS) as AnalysisState[];

/**
 * Reverse index of {@link ANALYSIS_TRANSITIONS}: for a target state, the
 * states allowed to move into it. Used to keep the transition atomic in Mongo.
 */
export const ANALYSIS_PREDECESSORS = ANALYSIS_STATES.reduce((predecessors, target) => {
  predecessors[target] = ANALYSIS_STATES.filter((from) => ANALYSIS_TRANSITIONS[from].includes(target));
  return predecessors;
}, {} as Record<AnalysisState, readonly AnalysisState[]>);

/** Repeating the current state is a no-op rather than a conflict. */
export function canTransitionAnalysis(from: AnalysisState, to: AnalysisState): boolean {
  return from === to || ANALYSIS_TRANSITIONS[from].includes(to);
}

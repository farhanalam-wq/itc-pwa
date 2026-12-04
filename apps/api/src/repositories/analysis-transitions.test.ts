import { expect, test } from 'bun:test';
import type { AnalysisState } from '@itc/domain';
import {
  ANALYSIS_PREDECESSORS,
  ANALYSIS_TRANSITIONS,
  canTransitionAnalysis
} from './analysis-transitions';

const states: AnalysisState[] = [
  'not_started', 'preparing', 'denoising', 'transcribing', 'analyzing', 'ready', 'error'
];

test('every analysis state appears in the transition graph', () => {
  expect(Object.keys(ANALYSIS_TRANSITIONS).sort()).toEqual([...states].sort());
  for (const state of states) {
    expect(Array.isArray(ANALYSIS_TRANSITIONS[state])).toBe(true);
    expect(ANALYSIS_PREDECESSORS[state]).toBeDefined();
  }
});

test('a freshly uploaded recording can enter preparation', () => {
  expect(canTransitionAnalysis('not_started', 'preparing')).toBe(true);
  expect(ANALYSIS_PREDECESSORS.preparing).toContain('not_started');
});

test('preparation progresses through denoising before transcription', () => {
  expect(canTransitionAnalysis('preparing', 'denoising')).toBe(true);
  expect(canTransitionAnalysis('denoising', 'transcribing')).toBe(true);
  expect(ANALYSIS_PREDECESSORS.transcribing).toContain('denoising');
  expect(ANALYSIS_PREDECESSORS.transcribing).toContain('preparing');
  // Denoising may never be skipped back into from transcription.
  expect(canTransitionAnalysis('transcribing', 'denoising')).toBe(false);
});

test('terminal failures can restart preparation but not skip into readiness', () => {
  expect(canTransitionAnalysis('error', 'preparing')).toBe(true);
  expect(canTransitionAnalysis('error', 'analyzing')).toBe(true);
  expect(canTransitionAnalysis('error', 'ready')).toBe(false);
  expect(ANALYSIS_PREDECESSORS.preparing).toContain('error');
});

test('repeating the current state is idempotent', () => {
  for (const state of states) {
    expect(canTransitionAnalysis(state, state)).toBe(true);
    expect(ANALYSIS_PREDECESSORS[state]).not.toContain(state);
  }
});

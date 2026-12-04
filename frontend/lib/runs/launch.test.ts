import { describe, expect, it } from 'vite-plus/test';

import { makePrompt, makeSet } from '@/test/fixtures/prompts';

import {
  auditablePrompts,
  batchLabel,
  buildLaunchPayload as buildWithLimits,
  clampRepetitions,
  launchBlocker,
  stepRepetitions,
  launchReadiness,
  promptBatches,
  PROMPT_BATCH_SIZE,
  toggleEngine,
  toggleMarket,
  type LaunchSelection,
} from './launch';

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const SET_ID = '22222222-2222-4222-8222-222222222222';
const LIMITS = { audit_repetitions_min: 1, audit_repetitions_max: 10 };
const buildLaunchPayload = (launch: LaunchSelection) => buildWithLimits(launch, LIMITS);

function selection(overrides: Partial<LaunchSelection> = {}): LaunchSelection {
  return {
    projectId: PROJECT_ID,
    promptSetId: SET_ID,
    engines: ['gemini'],
    repetitions: 3,
    ...overrides,
  };
}

describe('clampRepetitions', () => {
  it('defaults a first run to one repetition', () => {
    expect(clampRepetitions(Number.NaN, LIMITS)).toBe(1);
  });

  it('clamps below/above the range the server listed', () => {
    const limits = { audit_repetitions_min: 2, audit_repetitions_max: 6 };
    expect(clampRepetitions(0, limits)).toBe(2);
    expect(clampRepetitions(99, limits)).toBe(6);
    expect(clampRepetitions(4, limits)).toBe(4);
  });

  it('steps one at a time inside the range, and never below one before limits load', () => {
    const limits = { audit_repetitions_min: 2, audit_repetitions_max: 6 };
    expect([
      stepRepetitions(2, -1, limits),
      stepRepetitions(5, 1, limits),
      stepRepetitions(6, 1, limits),
      stepRepetitions(1, -1, null),
      stepRepetitions(Number.NaN, 1, null),
    ]).toEqual([2, 6, 6, 1, 2]);
  });
});

describe('launchBlocker', () => {
  it('requires a prompt set and at least one engine, and says which is missing', () => {
    expect(launchBlocker(selection())).toBeNull();
    expect(launchBlocker(selection({ promptSetId: null }))).toBe(
      'Choose a prompt set to launch a run.',
    );
    expect(launchBlocker(selection({ engines: [] }))).toBe(
      'Choose at least one engine to launch a run.',
    );
    expect(
      launchBlocker(
        selection({ promptSetId: null, promptIds: ['33333333-3333-4333-8333-333333333333'] }),
      ),
    ).toBeNull();
  });
});

describe('markets', () => {
  const GERMANY = '55555555-5555-4555-8555-555555555555';

  it('sends the picked markets, and refuses a launch with none', () => {
    expect(buildLaunchPayload(selection({ marketIds: [null, GERMANY] })).market_ids).toEqual([
      null,
      GERMANY,
    ]);
    expect(launchBlocker(selection({ marketIds: [] }))).toBe(
      'Choose at least one market to launch a run.',
    );
  });

  it('toggles the default market apart from a named one', () => {
    expect(toggleMarket([null, GERMANY], null)).toEqual([GERMANY]);
    expect(toggleMarket([GERMANY], null)).toEqual([GERMANY, null]);
  });
});

describe('buildLaunchPayload', () => {
  it('builds the POST /audits body from a launchable selection', () => {
    const payload = buildLaunchPayload(
      selection({ engines: ['gemini', 'claude'], repetitions: 5 }),
    );
    expect(payload).toEqual({
      project_id: PROJECT_ID,
      prompt_set_id: SET_ID,
      engines: ['gemini', 'claude'],
      repetitions: 5,
      audit_scope: 'brand',
    });
  });

  it('clamps the repetition count into range', () => {
    expect(buildLaunchPayload(selection({ repetitions: 42 })).repetitions).toBe(10);
  });

  it('launches an explicitly approved prompt selection without a prompt set', () => {
    const promptId = '33333333-3333-4333-8333-333333333333';
    expect(
      buildLaunchPayload(selection({ promptSetId: null, promptIds: [promptId] })),
    ).toMatchObject({ prompt_ids: [promptId], audit_scope: 'brand' });
  });

  it('throws on an incomplete selection', () => {
    expect(() => buildLaunchPayload(selection({ engines: [] }))).toThrow();
    expect(() => buildLaunchPayload(selection({ promptSetId: null }))).toThrow();
  });
});

describe('toggleEngine', () => {
  it('adds and removes an engine immutably', () => {
    expect(toggleEngine(['gemini'], 'claude')).toEqual(['gemini', 'claude']);
    expect(toggleEngine(['gemini', 'claude'], 'gemini')).toEqual(['claude']);
  });
});

describe('launchReadiness', () => {
  it('launches only when some set holds an active, enabled prompt', () => {
    const idle = makeSet([
      makePrompt({ id: 'archived', status: 'archived' }),
      makePrompt({ id: 'disabled', enabled: false }),
    ]);
    expect([
      launchReadiness({ status: 'success', promptSets: [] }),
      launchReadiness({ status: 'success', promptSets: [idle] }),
      launchReadiness({ status: 'success', promptSets: [idle, makeSet([makePrompt({})])] }),
      launchReadiness({ status: 'pending' }),
    ]).toEqual([
      { kind: 'blocked', reason: 'Add an active prompt to launch a run.' },
      { kind: 'blocked', reason: 'Add an active prompt to launch a run.' },
      { kind: 'ready' },
      { kind: 'checking' },
    ]);
  });
});

describe('prompt batching', () => {
  const prompts = Array.from({ length: 23 }, (_, index) =>
    makePrompt({
      id: `p${String(index).padStart(2, '0')}`,
      text: `Prompt ${index}`,
      created_at: `2026-01-${String(index + 1).padStart(2, '0')}T00:00:00Z`,
    }),
  );

  it('runs only prompts the backend would resolve, in the backend order', () => {
    const set = makeSet([
      makePrompt({ id: 'later', created_at: '2026-02-01T00:00:00Z' }),
      makePrompt({ id: 'archived', status: 'archived', created_at: '2026-01-01T00:00:00Z' }),
      makePrompt({ id: 'disabled', enabled: false, created_at: '2026-01-02T00:00:00Z' }),
      makePrompt({ id: 'earlier', created_at: '2026-01-03T00:00:00Z' }),
    ]);
    expect(auditablePrompts(set).map((prompt) => prompt.id)).toEqual(['earlier', 'later']);
  });

  it('splits into batches of ten, with a short final batch', () => {
    const batches = promptBatches(prompts);
    expect(batches.map((batch) => batch.length)).toEqual([10, 10, 3]);
    expect(batches.flat()).toHaveLength(prompts.length);
    expect(PROMPT_BATCH_SIZE).toBe(10);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects an invalid batch size of %s',
    (size) => {
      expect(() => promptBatches(prompts, size)).toThrow(
        'Prompt batch size must be a positive integer.',
      );
    },
  );

  it('labels batches the way the list reads, one-indexed and inclusive', () => {
    const batches = promptBatches(prompts);
    expect(batchLabel(0, batches[0]!)).toBe('Prompts 1-10');
    expect(batchLabel(2, batches[2]!)).toBe('Prompts 21-23');
  });

  it('launches a batch as an explicit prompt id list', () => {
    const batch = promptBatches(prompts)[1]!;
    const payload = buildLaunchPayload(selection({ promptIds: batch.map((prompt) => prompt.id) }));
    expect(payload.prompt_ids).toEqual(batch.map((prompt) => prompt.id));
    expect(payload.prompt_set_id).toBeUndefined();
  });
});

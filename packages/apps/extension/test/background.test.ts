import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SiteRun } from '@a14y/core';
import { CURRENT_RUN_KEY, type CurrentRunState } from '../src/bridge';

function makeSiteRun(url = 'https://example.com', score = 92): SiteRun {
  return {
    url,
    mode: 'site',
    scorecardVersion: '0.1.0',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:05.000Z',
    siteChecks: [],
    pages: [],
    summary: {
      score,
      grade: 'A',
      pass: 1,
      warn: 0,
      fail: 0,
      error: 0,
      na: 0,
      total: 1,
    },
  } as unknown as SiteRun;
}

interface MockChromeEnv {
  store: Record<string, unknown>;
  alarmsCreate: ReturnType<typeof vi.fn>;
  alarmsClear: ReturnType<typeof vi.fn>;
  offscreenHasDoc: ReturnType<typeof vi.fn>;
  offscreenCreateDoc: ReturnType<typeof vi.fn>;
  offscreenCloseDoc: ReturnType<typeof vi.fn>;
  storageGet: ReturnType<typeof vi.fn>;
  storageSet: ReturnType<typeof vi.fn>;
}

function setupMockChrome(overrides?: {
  onStorageGet?: (key: string) => Promise<Record<string, unknown>>;
  onStorageSet?: (items: Record<string, unknown>) => Promise<void>;
}): MockChromeEnv {
  const store: Record<string, unknown> = {};
  const alarmsCreate = vi.fn();
  const alarmsClear = vi.fn(async () => true);
  const offscreenHasDoc = vi.fn(async () => true);
  const offscreenCreateDoc = vi.fn(async () => undefined);
  const offscreenCloseDoc = vi.fn(async () => undefined);

  const storageGet = vi.fn(async (key: string) => {
    if (overrides?.onStorageGet) return overrides.onStorageGet(key);
    return { [key]: store[key] };
  });
  const storageSet = vi.fn(async (items: Record<string, unknown>) => {
    if (overrides?.onStorageSet) {
      await overrides.onStorageSet(items);
      return;
    }
    Object.assign(store, items);
  });

  (globalThis as unknown as { chrome: unknown }).chrome = {
    runtime: {
      getManifest: () => ({ version: '0.5.35' }),
      onMessage: { addListener: vi.fn() },
      onStartup: { addListener: vi.fn() },
      onInstalled: { addListener: vi.fn() },
    },
    storage: {
      local: {
        get: storageGet,
        set: storageSet,
      },
      onChanged: { addListener: vi.fn() },
    },
    alarms: {
      create: alarmsCreate,
      clear: alarmsClear,
      onAlarm: { addListener: vi.fn() },
    },
    offscreen: {
      hasDocument: offscreenHasDoc,
      createDocument: offscreenCreateDoc,
      closeDocument: offscreenCloseDoc,
    },
  };

  return {
    store,
    alarmsCreate,
    alarmsClear,
    offscreenHasDoc,
    offscreenCreateDoc,
    offscreenCloseDoc,
    storageGet,
    storageSet,
  };
}

describe('background.ts', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.doUnmock('../src/telemetry');
    vi.doUnmock('@a14y/telemetry');
    vi.restoreAllMocks();
  });

  it('startRun reads saved a14y:settings defaults including politeDelayMs = 0', async () => {
    const env = setupMockChrome();
    env.store['a14y:settings'] = {
      maxPages: 120,
      concurrency: 3,
      politeDelayMs: 0,
      telemetryEnabled: false,
    };

    const bg = await import('../src/background');
    const resp = await bg.startRun({
      type: 'start-run',
      url: 'https://example.com',
      mode: 'site',
      pageCheckConcurrency: 2,
    });

    expect(resp).toEqual({ ok: true });
    const state = env.store[CURRENT_RUN_KEY] as CurrentRunState;
    expect(state.maxPages).toBe(120);
    expect(state.concurrency).toBe(3);
    expect(state.politeDelayMs).toBe(0);
    expect(state.pageCheckConcurrency).toBe(2);

    const ready = await bg.onOffscreenReady();
    expect(ready.ok).toBe(true);
    if (ready.ok) {
      expect(ready.config.maxPages).toBe(120);
      expect(ready.config.concurrency).toBe(3);
      expect(ready.config.politeDelayMs).toBe(0);
      expect(ready.config.pageCheckConcurrency).toBe(2);
      expect(ready.config.runId).toBe(state.runId);
    }
  });

  it('explicit startRun overrides beat saved a14y:settings', async () => {
    const env = setupMockChrome();
    env.store['a14y:settings'] = {
      maxPages: 120,
      concurrency: 3,
      politeDelayMs: 500,
    };

    const bg = await import('../src/background');
    await bg.startRun({
      type: 'start-run',
      url: 'https://example.com',
      mode: 'site',
      maxPages: 10,
      concurrency: 2,
      politeDelayMs: 0,
    });

    const state = env.store[CURRENT_RUN_KEY] as CurrentRunState;
    expect(state.maxPages).toBe(10);
    expect(state.concurrency).toBe(2);
    expect(state.politeDelayMs).toBe(0);
  });

  it('onOffscreenProgress cannot revert a completed run back to running', async () => {
    const env = setupMockChrome();
    const bg = await import('../src/background');

    await bg.startRun({
      type: 'start-run',
      url: 'https://example.com',
      mode: 'page',
    });
    const runId = (env.store[CURRENT_RUN_KEY] as CurrentRunState).runId;

    await bg.onOffscreenDone(makeSiteRun(), runId);
    expect((env.store[CURRENT_RUN_KEY] as CurrentRunState).status).toBe('done');

    // Late progress message arrives after completion
    await bg.onOffscreenProgress({
      type: 'offscreen-progress',
      runId,
      phase: 'Late progress',
      visited: 5,
      pct: 50,
    });

    const finalState = env.store[CURRENT_RUN_KEY] as CurrentRunState;
    expect(finalState.status).toBe('done');
    expect(finalState.result).toBeDefined();
  });

  it('serializes concurrent onOffscreenProgress and onOffscreenDone so done is never clobbered', async () => {
    const store: Record<string, unknown> = {};
    let releaseFirstRead!: () => void;
    let firstProgressReadBlocked = false;

    setupMockChrome({
      onStorageGet: async (key: string) => {
        if (key === CURRENT_RUN_KEY && !firstProgressReadBlocked && (store[CURRENT_RUN_KEY] as CurrentRunState | undefined)?.status === 'running') {
          firstProgressReadBlocked = true;
          await new Promise<void>((resolve) => {
            releaseFirstRead = resolve;
          });
        }
        return { [key]: store[key] };
      },
      onStorageSet: async (items: Record<string, unknown>) => {
        Object.assign(store, items);
      },
    });

    const bg = await import('../src/background');
    await bg.startRun({
      type: 'start-run',
      url: 'https://example.com',
      mode: 'site',
    });
    const runId = (store[CURRENT_RUN_KEY] as CurrentRunState).runId;

    // Fire progress and done concurrently while the first progress read is stalled
    const pProgress = bg.onOffscreenProgress({
      type: 'offscreen-progress',
      runId,
      phase: 'Visited 3 pages',
      visited: 3,
      pct: 6,
    });
    const pDone = bg.onOffscreenDone(makeSiteRun(), runId);

    // Wait a tick so pProgress has reached the blocked storage read
    await Promise.resolve();
    releaseFirstRead();

    await Promise.all([pProgress, pDone]);
    const finalState = store[CURRENT_RUN_KEY] as CurrentRunState;
    expect(finalState.status).toBe('done');
    expect(finalState.progress.pct).toBe(100);
  });

  it('ignores onOffscreenProgress with mismatched runId', async () => {
    const env = setupMockChrome();
    const bg = await import('../src/background');

    await bg.startRun({
      type: 'start-run',
      url: 'https://example.com',
      mode: 'site',
    });

    await bg.onOffscreenProgress({
      type: 'offscreen-progress',
      runId: 'stale-run-id',
      phase: 'Stale phase',
      visited: 99,
      pct: 99,
    });

    const state = env.store[CURRENT_RUN_KEY] as CurrentRunState;
    expect(state.progress.phase).not.toBe('Stale phase');
    expect(state.progress.visited).toBe(0);
  });

  it('onOffscreenDone trims oldest run-history entries on quota error and retries writeCurrentRun', async () => {
    const store: Record<string, unknown> = {
      'a14y:run-history': [
        { key: 'newest', run: makeSiteRun('https://newest.example') },
        { key: 'middle', run: makeSiteRun('https://middle.example') },
        { key: 'oldest-1', run: makeSiteRun('https://old1.example') },
        { key: 'oldest-2', run: makeSiteRun('https://old2.example') },
      ],
    };

    const env = setupMockChrome({
      onStorageGet: async (key: string) => ({ [key]: store[key] }),
      onStorageSet: async (items: Record<string, unknown>) => {
        if (CURRENT_RUN_KEY in items) {
          const candidate = items[CURRENT_RUN_KEY] as CurrentRunState;
          const history = (store['a14y:run-history'] as unknown[] | undefined) ?? [];
          if (candidate.status === 'done' && history.length > 2) {
            throw new Error('Resource::kQuotaBytes quota exceeded');
          }
        }
        Object.assign(store, items);
      },
    });

    const bg = await import('../src/background');
    await bg.startRun({
      type: 'start-run',
      url: 'https://example.com',
      mode: 'site',
    });

    await bg.onOffscreenDone(makeSiteRun('https://example.com', 88));

    const state = store[CURRENT_RUN_KEY] as CurrentRunState;
    expect(state.status).toBe('done');
    expect(state.result?.summary.score).toBe(88);
    expect(env.alarmsClear).toHaveBeenCalled();
    expect(env.offscreenCloseDoc).toHaveBeenCalled();
  });

  it('onOffscreenDone persists a clean error state and still runs finally cleanup when single SiteRun exceeds quota', async () => {
    const store: Record<string, unknown> = {
      'a14y:run-history': [{ key: 'old', run: makeSiteRun('https://old.example') }],
    };

    const env = setupMockChrome({
      onStorageGet: async (key: string) => ({ [key]: store[key] }),
      onStorageSet: async (items: Record<string, unknown>) => {
        if (CURRENT_RUN_KEY in items) {
          const candidate = items[CURRENT_RUN_KEY] as CurrentRunState;
          if (candidate.status === 'done') {
            throw new Error('QUOTA_BYTES quota exceeded');
          }
        }
        Object.assign(store, items);
      },
    });

    const bg = await import('../src/background');
    await bg.startRun({
      type: 'start-run',
      url: 'https://huge.example.com',
      mode: 'site',
    });

    await expect(bg.onOffscreenDone(makeSiteRun('https://huge.example.com'))).resolves.toBeUndefined();

    const state = store[CURRENT_RUN_KEY] as CurrentRunState;
    expect(state.status).toBe('error');
    expect(state.error).toMatch(/storage quota/i);
    expect(state.result).toBeUndefined();
    expect(store['a14y:run-history']).toEqual([]);
    expect(env.alarmsClear).toHaveBeenCalled();
    expect(env.offscreenCloseDoc).toHaveBeenCalled();
  });

  it('onOffscreenDone still stops keepalive and closes offscreen doc on unexpected storage error', async () => {
    const store: Record<string, unknown> = {};

    const env = setupMockChrome({
      onStorageGet: async (key: string) => ({ [key]: store[key] }),
      onStorageSet: async (items: Record<string, unknown>) => {
        if (CURRENT_RUN_KEY in items) {
          const candidate = items[CURRENT_RUN_KEY] as CurrentRunState;
          if (candidate.status === 'done') {
            throw new Error('Disk I/O failure');
          }
        }
        Object.assign(store, items);
      },
    });

    const bg = await import('../src/background');
    await bg.startRun({
      type: 'start-run',
      url: 'https://example.com',
      mode: 'site',
    });

    await expect(bg.onOffscreenDone(makeSiteRun())).rejects.toThrow('Disk I/O failure');
    expect(env.alarmsClear).toHaveBeenCalled();
    expect(env.offscreenCloseDoc).toHaveBeenCalled();
  });

  it('onOffscreenDone and onOffscreenError do not block subsequent startRun when telemetry flush hangs', async () => {
    const flushSpy = vi.fn(() => new Promise<void>(() => {}));
    const trackSpy = vi.fn();
    vi.doMock('../src/telemetry', () => ({
      initExtensionTelemetry: vi.fn(async () => null),
      track: trackSpy,
      flush: flushSpy,
    }));

    const env = setupMockChrome();
    const bg = await import('../src/background');

    await bg.startRun({
      type: 'start-run',
      url: 'https://first.example.com',
      mode: 'page',
    });
    const firstRunId = (env.store[CURRENT_RUN_KEY] as CurrentRunState).runId;

    // flush() never resolves; onOffscreenDone must still release the lock and resolve immediately.
    await bg.onOffscreenDone(makeSiteRun('https://first.example.com'), firstRunId);
    expect(flushSpy).toHaveBeenCalledTimes(1);

    const secondStart = await bg.startRun({
      type: 'start-run',
      url: 'https://second.example.com',
      mode: 'page',
    });
    expect(secondStart).toEqual({ ok: true });
    const secondState = env.store[CURRENT_RUN_KEY] as CurrentRunState;
    expect(secondState.status).toBe('running');
    expect(secondState.url).toBe('https://second.example.com');

    // Same guarantee for onOffscreenError when flush() never resolves.
    await bg.onOffscreenError('Offscreen crashed', secondState.runId);
    expect(flushSpy).toHaveBeenCalledTimes(2);

    const thirdStart = await bg.startRun({
      type: 'start-run',
      url: 'https://third.example.com',
      mode: 'page',
    });
    expect(thirdStart).toEqual({ ok: true });
    expect((env.store[CURRENT_RUN_KEY] as CurrentRunState).url).toBe('https://third.example.com');
  });

  it('onOffscreenDone emits ext_audit_error (not ext_audit_completed or check events) on quota failure', async () => {
    const trackSpy = vi.fn();
    const flushSpy = vi.fn(async () => undefined);
    const emitChecksSpy = vi.fn(() => 0);

    vi.doMock('../src/telemetry', () => ({
      initExtensionTelemetry: vi.fn(async () => null),
      track: trackSpy,
      flush: flushSpy,
    }));
    vi.doMock('@a14y/telemetry', async (importOriginal) => {
      const actual = await importOriginal<typeof import('@a14y/telemetry')>();
      return {
        ...actual,
        emitScorecardChecksFromRun: emitChecksSpy,
      };
    });

    const store: Record<string, unknown> = {
      'a14y:run-history': [{ key: 'old', run: makeSiteRun('https://old.example') }],
    };

    setupMockChrome({
      onStorageGet: async (key: string) => ({ [key]: store[key] }),
      onStorageSet: async (items: Record<string, unknown>) => {
        if (CURRENT_RUN_KEY in items) {
          const candidate = items[CURRENT_RUN_KEY] as CurrentRunState;
          if (candidate.status === 'done') {
            throw new Error('QUOTA_BYTES quota exceeded');
          }
        }
        Object.assign(store, items);
      },
    });

    const bg = await import('../src/background');
    await bg.startRun({
      type: 'start-run',
      url: 'https://huge.example.com',
      mode: 'site',
    });
    const runId = (store[CURRENT_RUN_KEY] as CurrentRunState).runId;
    trackSpy.mockClear();

    const run = {
      ...makeSiteRun('https://huge.example.com'),
      siteChecks: [{ id: 'llms-txt.exists', status: 'pass' }],
    } as unknown as SiteRun;

    await bg.onOffscreenDone(run, runId);

    expect(trackSpy).toHaveBeenCalledWith('ext_audit_error', {
      error_class: 'QuotaExceeded',
      phase: 'persist',
      run_id: runId,
    });
    expect(trackSpy).not.toHaveBeenCalledWith('ext_audit_completed', expect.anything());
    expect(emitChecksSpy).not.toHaveBeenCalled();
    expect(flushSpy).toHaveBeenCalledTimes(1);
  });
});

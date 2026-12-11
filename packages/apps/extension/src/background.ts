/// <reference types="chrome" />

import { LATEST_SCORECARD, type SiteRun } from '@a14y/core';
import {
  bucketScore,
  bucketPageCount,
  bucketDurationMs,
  errorClassName,
  generateRunId,
  emitScorecardChecksFromRun,
} from '@a14y/telemetry';
import {
  CURRENT_RUN_KEY,
  STALE_PROGRESS_MS,
  type CurrentRunState,
  type OffscreenDoneMessage,
  type OffscreenErrorMessage,
  type OffscreenInbound,
  type OffscreenProgressMessage,
  type OffscreenReadyResponse,
  type RunRequest,
  type RunResponse,
  type StartRunResponse,
} from './bridge';
import { initExtensionTelemetry, track, flush } from './telemetry';

interface TelemetryMessage {
  type: 'telemetry-event';
  name: string;
  props?: Record<string, unknown>;
}

const RUN_HISTORY_KEY = 'a14y:run-history';
const SETTINGS_KEY = 'a14y:settings';
const HISTORY_LIMIT = 20;
const KEEPALIVE_ALARM = 'a14y-keepalive';
const KEEPALIVE_PERIOD_MIN = 0.4;

const OFFSCREEN_PATH = 'src/offscreen.html';
const OFFSCREEN_REASONS: chrome.offscreen.Reason[] = ['DOM_SCRAPING'];
const OFFSCREEN_JUSTIFICATION =
  'Run agent-readability audits in a long-lived HTML context so site crawls can outlast the service worker lifetime.';

interface SavedCrawlSettings {
  maxPages?: number;
  concurrency?: number;
  politeDelayMs?: number;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function isQuotaError(e: unknown): boolean {
  const msg = (e as { message?: string } | null)?.message ?? '';
  return /quota/i.test(msg);
}

// =========================================================================
// Run-state serialization queue
// =========================================================================

// All read-modify-write transitions on CURRENT_RUN_KEY go through this
// single in-memory promise chain so concurrent messages (e.g. a late
// offscreen-progress arriving alongside offscreen-done) can never
// interleave and clobber newer state.
let runStateChain: Promise<unknown> = Promise.resolve();

function serializeRunState<T>(fn: () => Promise<T>): Promise<T> {
  const next = runStateChain.then(fn, fn);
  // Keep the chain alive even if `fn` rejects so subsequent ops still run.
  runStateChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

// =========================================================================
// Message router
// =========================================================================

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  // Telemetry forwarder: any context can post a telemetry-event message;
  // the background is the only context that talks to the analytics endpoint.
  if ((msg as TelemetryMessage).type === 'telemetry-event') {
    const t = msg as TelemetryMessage;
    track(t.name, t.props ?? {});
    void flush().catch(() => {});
    return false;
  }

  // Popup → background
  if ((msg as RunRequest).type === 'start-run') {
    void startRun(msg as RunRequest & { type: 'start-run' })
      .then((resp) => sendResponse(resp))
      .catch(() => {});
    return true; // async response
  }
  if ((msg as RunRequest).type === 'get-recent-runs') {
    void chrome.storage.local
      .get(RUN_HISTORY_KEY)
      .then((data) => {
        sendResponse({
          type: 'recent-runs',
          runs: (data[RUN_HISTORY_KEY] as RunResponse['runs']) ?? [],
        } satisfies RunResponse);
      })
      .catch(() => {});
    return true;
  }

  // Offscreen → background
  if ((msg as OffscreenInbound).type === 'offscreen-ready') {
    void onOffscreenReady()
      .then((resp) => sendResponse(resp))
      .catch(() => {});
    return true;
  }
  if ((msg as OffscreenInbound).type === 'offscreen-progress') {
    void onOffscreenProgress(msg as OffscreenProgressMessage).catch(() => {});
    return false;
  }
  if ((msg as OffscreenInbound).type === 'offscreen-done') {
    const doneMsg = msg as OffscreenDoneMessage;
    void onOffscreenDone(doneMsg.result, doneMsg.runId).catch(() => {});
    return false;
  }
  if ((msg as OffscreenInbound).type === 'offscreen-error') {
    const errMsg = msg as OffscreenErrorMessage;
    void onOffscreenError(errMsg.error, errMsg.runId).catch(() => {});
    return false;
  }
  return false;
});

// =========================================================================
// Run lifecycle (popup-initiated)
// =========================================================================

export async function startRun(
  msg: RunRequest & { type: 'start-run' },
): Promise<StartRunResponse> {
  const started = await serializeRunState(async (): Promise<
    | { ok: true; initial: CurrentRunState }
    | { ok: false; reason: 'busy'; message: string }
  > => {
    const existing = await readCurrentRun();
    if (
      existing &&
      existing.status === 'running' &&
      Date.now() - new Date(existing.lastProgressAt).getTime() < STALE_PROGRESS_MS
    ) {
      return {
        ok: false,
        reason: 'busy',
        message: `An audit of ${existing.url} is already in progress.`,
      };
    }

    const settingsData = await chrome.storage.local.get(SETTINGS_KEY);
    const saved = (settingsData[SETTINGS_KEY] as SavedCrawlSettings | undefined) ?? {};

    const now = new Date().toISOString();
    const runId = generateRunId();
    const initial: CurrentRunState = {
      status: 'running',
      url: msg.url,
      mode: msg.mode,
      scorecardVersion: msg.scorecardVersion ?? LATEST_SCORECARD,
      maxPages: msg.maxPages ?? finiteNumber(saved.maxPages),
      concurrency: msg.concurrency ?? finiteNumber(saved.concurrency),
      pageCheckConcurrency: msg.pageCheckConcurrency,
      politeDelayMs: msg.politeDelayMs ?? finiteNumber(saved.politeDelayMs),
      runId,
      startedAt: now,
      lastProgressAt: now,
      progress: { phase: `Starting ${msg.mode} audit…`, visited: 0, pct: 0 },
    };
    await writeCurrentRun(initial);
    startKeepalive();

    track('ext_audit_started', {
      mode: msg.mode,
      scorecard_version: initial.scorecardVersion,
      run_id: runId,
    });

    return { ok: true, initial };
  });

  if (!started.ok) {
    return started;
  }

  const { initial } = started;
  try {
    // Force a fresh module load every run by closing any prior offscreen
    // doc first. The offscreen module's main() only runs once per page
    // load, so reusing an existing doc would silently skip new runs.
    await closeOffscreenDocument();
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_PATH,
      reasons: OFFSCREEN_REASONS,
      justification: OFFSCREEN_JUSTIFICATION,
    });
  } catch (e) {
    await serializeRunState(async () => {
      const current = await readCurrentRun();
      if (current && current.runId !== initial.runId) return;
      await writeCurrentRun({
        ...initial,
        status: 'error',
        error: `Failed to start audit host: ${(e as Error).message}`,
        lastProgressAt: new Date().toISOString(),
      });
      stopKeepalive();
    });
    track('ext_audit_error', {
      error_class: errorClassName(e),
      phase: 'start',
      run_id: initial.runId,
    });
    void flush().catch(() => {});
  }

  return { ok: true };
}

// =========================================================================
// Offscreen → background handlers
// =========================================================================

export async function onOffscreenReady(): Promise<OffscreenReadyResponse> {
  const state = await readCurrentRun();
  if (!state || state.status !== 'running') {
    return { ok: false, reason: 'no run pending' };
  }
  return {
    ok: true,
    config: {
      url: state.url,
      mode: state.mode,
      scorecardVersion: state.scorecardVersion,
      runId: state.runId,
      maxPages: state.maxPages,
      concurrency: state.concurrency,
      pageCheckConcurrency: state.pageCheckConcurrency,
      politeDelayMs: state.politeDelayMs,
    },
  };
}

export async function onOffscreenProgress(msg: OffscreenProgressMessage): Promise<void> {
  return serializeRunState(async () => {
    const state = await readCurrentRun();
    if (!state || state.status !== 'running') return;
    if (state.runId && msg.runId && msg.runId !== state.runId) return;
    await writeCurrentRun({
      ...state,
      status: 'running',
      lastProgressAt: new Date().toISOString(),
      progress: { phase: msg.phase, visited: msg.visited, pct: msg.pct },
    });
  });
}

export async function onOffscreenDone(run: SiteRun, runId?: string): Promise<void> {
  const outcome = await serializeRunState(async () => {
    const state = await readCurrentRun();
    if (state?.runId && runId && runId !== state.runId) return null;
    const startedAt = state ? new Date(state.startedAt).getTime() : Date.now();
    let savedResult = true;
    try {
      if (state) {
        const doneState: CurrentRunState = {
          ...state,
          status: 'done',
          lastProgressAt: new Date().toISOString(),
          progress: {
            phase: `Score ${run.summary.score}`,
            visited: run.pages.length,
            pct: 100,
          },
          result: run,
        };
        savedResult = await writeDoneStateWithQuotaRecovery(state, doneState);
      }
      if (savedResult) {
        try {
          await persistRun(run);
        } catch (e) {
          // chrome.storage.local has a 10 MB quota; large SiteRuns × HISTORY_LIMIT
          // can exceed it. Don't let history persistence block telemetry or the
          // user-facing completion flow.
          console.warn('a14y: failed to persist run history', e);
        }
      }
    } finally {
      stopKeepalive();
      await closeOffscreenDocument();
    }
    return {
      savedResult,
      mode: state?.mode ?? 'page',
      startedAt,
      effectiveRunId: state?.runId ?? runId,
    };
  });

  if (!outcome) return;

  if (!outcome.savedResult) {
    track('ext_audit_error', {
      error_class: 'QuotaExceeded',
      phase: 'persist',
      run_id: outcome.effectiveRunId,
    });
  } else {
    track('ext_audit_completed', {
      mode: outcome.mode,
      scorecard_version: run.scorecardVersion,
      score_bucket: bucketScore(run.summary.score),
      page_count_bucket: bucketPageCount(run.pages.length),
      duration_ms_bucket: bucketDurationMs(Date.now() - outcome.startedAt),
      run_id: outcome.effectiveRunId,
    });
    if (outcome.effectiveRunId) {
      emitScorecardChecksFromRun({ run, runId: outcome.effectiveRunId, surface: 'ext' });
    }
  }
  void flush().catch(() => {});
}

export async function onOffscreenError(error: string, runId?: string): Promise<void> {
  const outcome = await serializeRunState(async () => {
    const state = await readCurrentRun();
    if (state?.runId && runId && runId !== state.runId) return null;
    try {
      if (state) {
        await writeCurrentRun({
          ...state,
          status: 'error',
          error,
          lastProgressAt: new Date().toISOString(),
        });
      }
    } finally {
      stopKeepalive();
      await closeOffscreenDocument();
    }
    return {
      effectiveRunId: state?.runId ?? runId,
    };
  });

  if (!outcome) return;

  track('ext_audit_error', {
    error_class: typeof error === 'string' ? 'OffscreenError' : 'Error',
    phase: 'progress',
    run_id: outcome.effectiveRunId,
  });
  void flush().catch(() => {});
}

// =========================================================================
// Offscreen document lifecycle
// =========================================================================

async function closeOffscreenDocument(): Promise<void> {
  try {
    const has = await chrome.offscreen.hasDocument();
    if (has) await chrome.offscreen.closeDocument();
  } catch {
    // Already closed; nothing to do.
  }
}

// =========================================================================
// Storage helpers
// =========================================================================

async function readCurrentRun(): Promise<CurrentRunState | null> {
  const data = await chrome.storage.local.get(CURRENT_RUN_KEY);
  return (data[CURRENT_RUN_KEY] as CurrentRunState | undefined) ?? null;
}

async function writeCurrentRun(state: CurrentRunState): Promise<void> {
  await chrome.storage.local.set({ [CURRENT_RUN_KEY]: state });
}

async function writeDoneStateWithQuotaRecovery(
  state: CurrentRunState,
  doneState: CurrentRunState,
): Promise<boolean> {
  try {
    await writeCurrentRun(doneState);
    return true;
  } catch (e) {
    if (!isQuotaError(e)) throw e;
  }

  // Quota exceeded: trim oldest entries from run history and retry.
  const data = await chrome.storage.local.get(RUN_HISTORY_KEY);
  let history = Array.isArray(data[RUN_HISTORY_KEY])
    ? [...(data[RUN_HISTORY_KEY] as Array<{ key: string; run: SiteRun }>)]
    : [];

  while (history.length > 0) {
    history = history.length === 1 ? [] : history.slice(0, Math.floor(history.length / 2));
    try {
      await chrome.storage.local.set({ [RUN_HISTORY_KEY]: history });
    } catch (e) {
      if (!isQuotaError(e)) throw e;
      continue;
    }
    try {
      await writeCurrentRun(doneState);
      return true;
    } catch (e) {
      if (!isQuotaError(e)) throw e;
    }
  }

  // Even with run history emptied, the single SiteRun alone exceeds quota.
  // Persist a compact error state so the results page surfaces a clear
  // message instead of leaving the run stuck in `running`.
  const { result: _omit, ...baseState } = state;
  await writeCurrentRun({
    ...baseState,
    status: 'error',
    error:
      'Audit completed, but the report exceeds Chrome extension storage quota (10 MB). Try a smaller max pages limit, or run the audit from the CLI for very large sites.',
    lastProgressAt: new Date().toISOString(),
  });
  return false;
}

async function persistRun(run: SiteRun): Promise<void> {
  const data = await chrome.storage.local.get(RUN_HISTORY_KEY);
  const history = (data[RUN_HISTORY_KEY] as Array<{ key: string; run: SiteRun }>) ?? [];
  history.unshift({
    key: `${run.url}::${run.scorecardVersion}::${run.startedAt}`,
    run,
  });
  // Big audits can blow chrome.storage.local's 10 MB quota when stacked
  // HISTORY_LIMIT deep. Try the full pruned list first; if storage rejects
  // it, halve the kept count repeatedly until we fit (or give up at 1).
  let kept = history.slice(0, HISTORY_LIMIT);
  while (kept.length > 0) {
    try {
      await chrome.storage.local.set({ [RUN_HISTORY_KEY]: kept });
      return;
    } catch (e) {
      if (!isQuotaError(e)) throw e;
      if (kept.length === 1) {
        // The single newest run is itself too big to keep. Drop history.
        await chrome.storage.local.set({ [RUN_HISTORY_KEY]: [] });
        return;
      }
      kept = kept.slice(0, Math.max(1, Math.floor(kept.length / 2)));
    }
  }
}

// =========================================================================
// Keepalive
// =========================================================================

function startKeepalive(): void {
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: KEEPALIVE_PERIOD_MIN });
}

function stopKeepalive(): void {
  void Promise.resolve(chrome.alarms.clear(KEEPALIVE_ALARM)).catch(() => {});
}

chrome.alarms.onAlarm.addListener((a) => {
  if (a.name !== KEEPALIVE_ALARM) return;
  void onKeepaliveTick().catch(() => {});
});

export async function onKeepaliveTick(): Promise<void> {
  return serializeRunState(async () => {
    // Touching storage counts as SW activity and resets the idle timer.
    const state = await readCurrentRun();
    if (state?.status !== 'running') return;
    // Watchdog: if the offscreen renderer was killed (typically by an OOM
    // on a very large site), no offscreen-done / offscreen-error message
    // will ever land. The popup would otherwise wait the full 60s before
    // falling back to the stale-banner. Detect the missing document and
    // surface a clear error within one alarm period (~24s).
    let hasDoc = false;
    try {
      hasDoc = await chrome.offscreen.hasDocument();
    } catch {
      hasDoc = false;
    }
    if (!hasDoc) {
      await writeCurrentRun({
        ...state,
        status: 'error',
        error:
          'Audit host crashed (renderer out of memory). Try a smaller --max-pages, or run the audit from the CLI for very large sites.',
        lastProgressAt: new Date().toISOString(),
      });
      stopKeepalive();
    }
  });
}

// =========================================================================
// Stale-state recovery on extension startup / install
// =========================================================================

export async function recoverStaleRunOnStartup(): Promise<void> {
  return serializeRunState(async () => {
    const existing = await readCurrentRun();
    if (!existing || existing.status !== 'running') return;
    const age = Date.now() - new Date(existing.lastProgressAt).getTime();
    if (age < STALE_PROGRESS_MS) return;
    await writeCurrentRun({
      ...existing,
      status: 'error',
      error: 'Audit interrupted (extension was restarted).',
      lastProgressAt: new Date().toISOString(),
    });
    stopKeepalive();
    await closeOffscreenDocument();
  });
}

chrome.runtime.onStartup.addListener(() => {
  void recoverStaleRunOnStartup().catch(() => {});
});

chrome.runtime.onInstalled.addListener((details) => {
  console.log(`a14y extension installed (scorecard ${LATEST_SCORECARD})`);
  void recoverStaleRunOnStartup().catch(() => {});
  track('ext_installed', {
    reason: details.reason,
    previous_version: details.previousVersion,
  });
  void flush().catch(() => {});
});

// Kick off telemetry as soon as the service worker boots. Init resolves
// fast (just reads chrome.storage.local), and any track() calls before
// init resolves are no-ops by design — the runtime hooks above all run
// asynchronously after init completes.
void initExtensionTelemetry().catch(() => {});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunOptions, SiteRun } from '@a14y/core';

const validateMock = vi.fn();

vi.mock('@a14y/core', async () => {
  const actual = await vi.importActual<typeof import('@a14y/core')>('@a14y/core');
  return {
    ...actual,
    validate: (...args: unknown[]) => validateMock(...args),
  };
});

describe('offscreen.ts', () => {
  beforeEach(() => {
    vi.resetModules();
    validateMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('forwards pageCheckConcurrency to validate() and sends offscreen-done without a trailing flush', async () => {
    const sentMessages: Array<Record<string, unknown>> = [];
    const fakeRun = {
      url: 'https://example.com',
      mode: 'site',
      scorecardVersion: '0.1.0',
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: '2026-01-01T00:00:01.000Z',
      siteChecks: [],
      pages: [],
      summary: { score: 95, grade: 'A', pass: 1, warn: 0, fail: 0, error: 0, na: 0, total: 1 },
    } as unknown as SiteRun;

    validateMock.mockImplementation(async (opts: RunOptions) => {
      // Simulate immediate completion after initial progress
      return fakeRun;
    });

    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: {
        sendMessage: vi.fn(async (msg: Record<string, unknown>) => {
          sentMessages.push(msg);
          if (msg.type === 'offscreen-ready') {
            return {
              ok: true,
              config: {
                url: 'https://example.com',
                mode: 'site',
                scorecardVersion: '0.1.0',
                runId: 'run-123',
                maxPages: 50,
                concurrency: 4,
                pageCheckConcurrency: 2,
                politeDelayMs: 0,
              },
            };
          }
          return undefined;
        }),
      },
    };

    await import('../src/offscreen');
    await new Promise((r) => setTimeout(r, 10));

    expect(validateMock).toHaveBeenCalledTimes(1);
    expect(validateMock.mock.calls[0][0]).toMatchObject({
      url: 'https://example.com',
      mode: 'site',
      scorecardVersion: '0.1.0',
      maxPages: 50,
      concurrency: 4,
      pageCheckConcurrency: 2,
      politeDelayMs: 0,
    });

    // Only ready, initial progress snapshot, and offscreen-done — no redundant flush(true) right before done
    expect(sentMessages.map((m) => m.type)).toEqual([
      'offscreen-ready',
      'offscreen-progress',
      'offscreen-done',
    ]);
    expect(sentMessages[1].runId).toBe('run-123');
    expect(sentMessages[2].runId).toBe('run-123');
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type StorageChangeListener = (
  changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
  areaName: string,
) => void;

describe('telemetry.ts storage.onChanged loop guard', () => {
  let store: Record<string, unknown>;
  let listeners: StorageChangeListener[];
  let setSpy: ReturnType<typeof vi.fn>;
  let shutdownRef: (() => void) | null = null;

  beforeEach(() => {
    vi.resetModules();
    shutdownRef = null;
    store = {};
    listeners = [];

    setSpy = vi.fn(async (items: Record<string, unknown>) => {
      const changes: Record<string, { oldValue?: unknown; newValue?: unknown }> = {};
      for (const [k, v] of Object.entries(items)) {
        changes[k] = { oldValue: store[k], newValue: v };
        store[k] = v;
      }
      // Simulate Chrome firing chrome.storage.onChanged on every write
      for (const listener of listeners) {
        listener(changes, 'local');
      }
    });

    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: {
        getManifest: () => ({ version: '0.5.35' }),
      },
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: store[key] })),
          set: setSpy,
        },
        onChanged: {
          addListener: vi.fn((fn: StorageChangeListener) => {
            listeners.push(fn);
          }),
        },
      },
    };
  });

  afterEach(() => {
    shutdownRef?.();
    vi.restoreAllMocks();
  });

  it('does not write back to a14y:settings when popup dismisses banner or crawl settings change', async () => {
    const telemetryPkg = await import('@a14y/telemetry');
    shutdownRef = telemetryPkg.shutdown;
    const { initExtensionTelemetry } = await import('../src/telemetry');
    await initExtensionTelemetry();
    expect(telemetryPkg.isEnabled()).toBe(true);
    setSpy.mockClear();

    // Simulate popup dismissing the notice banner
    await chrome.storage.local.set({
      'a14y:settings': { telemetryNoticeShown: true },
    });
    // Wait microtasks for any async write-back
    await new Promise((r) => setTimeout(r, 10));

    // Only the single external write occurred, with no write-back loop.
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(telemetryPkg.isEnabled()).toBe(true);

    // Simulate Options saving crawl settings without flipping telemetry
    await chrome.storage.local.set({
      'a14y:settings': {
        telemetryNoticeShown: true,
        maxPages: 100,
        concurrency: 4,
        politeDelayMs: 0,
        telemetryEnabled: true,
      },
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(setSpy).toHaveBeenCalledTimes(2);
    expect(telemetryPkg.isEnabled()).toBe(true);
  });

  it('updates enabled state once when telemetryEnabled flips without looping', async () => {
    const telemetryPkg = await import('@a14y/telemetry');
    shutdownRef = telemetryPkg.shutdown;
    const { initExtensionTelemetry } = await import('../src/telemetry');
    await initExtensionTelemetry();
    expect(telemetryPkg.isEnabled()).toBe(true);
    setSpy.mockClear();

    const countWrites = (key: string): number =>
      setSpy.mock.calls.filter(
        ([items]) => items && typeof items === 'object' && key in (items as Record<string, unknown>),
      ).length;

    // External toggle to false (e.g. from Options page)
    await chrome.storage.local.set({
      'a14y:settings': { telemetryEnabled: false },
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(telemetryPkg.isEnabled()).toBe(false);
    // 1 external set + at most 1 setEnabled persistence write, never a loop
    expect(countWrites('a14y:settings')).toBeLessThanOrEqual(2);
    expect(countWrites('a14y:device-id')).toBe(0);

    const settingsWritesBefore = countWrites('a14y:settings');
    // Flip back to true; setEnabled(true) also lazily persists a14y:device-id once
    await chrome.storage.local.set({
      'a14y:settings': { telemetryEnabled: true },
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(telemetryPkg.isEnabled()).toBe(true);
    expect(countWrites('a14y:settings') - settingsWritesBefore).toBeLessThanOrEqual(2);
    expect(countWrites('a14y:device-id')).toBe(1);
  });
});

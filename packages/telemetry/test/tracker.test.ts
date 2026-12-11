import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  init,
  track,
  flush,
  setEnabled,
  isEnabled,
  shutdown,
} from '../src/core/tracker';
import type { Adapter, AdapterPayload } from '../src/adapters/types';
import type { ConfigProvider, DeviceIdProvider } from '../src/core/types';

function fakeRuntime(initial?: { enabled?: boolean; deviceId?: string }) {
  let enabled = initial?.enabled ?? true;
  const deviceId = initial?.deviceId ?? 'device-test-1';
  const captured: AdapterPayload[] = [];
  const adapter: Adapter = {
    name: 'capture',
    async send(payload) {
      captured.push(payload);
    },
  };
  const configProvider: ConfigProvider = {
    async isEnabled() {
      return enabled;
    },
    async setEnabled(v: boolean) {
      enabled = v;
    },
  };
  const deviceIdProvider: DeviceIdProvider = async () => deviceId;
  return { adapter, configProvider, deviceIdProvider, captured };
}

describe('tracker', () => {
  afterEach(() => {
    shutdown();
  });

  it('captures events when enabled and flushes them', async () => {
    const r = fakeRuntime();
    await init({
      appName: 'cli',
      appVersion: '0.1.0',
      adapter: r.adapter,
      configProvider: r.configProvider,
      deviceIdProvider: r.deviceIdProvider,
      flushIntervalMs: 1_000_000,
    });
    track('cli_command_invoked', { command: 'check', verbose: false });
    track('cli_run_completed', { score_bucket: '76-100' });
    await flush();
    expect(r.captured).toHaveLength(1);
    const sent = r.captured[0];
    expect(sent.clientId).toBe('device-test-1');
    expect(sent.events).toHaveLength(2);
    expect(sent.events[0].name).toBe('cli_command_invoked');
    expect(sent.events[0].params).toMatchObject({
      command: 'check',
      verbose: false,
      app_name: 'cli',
      app_version: '0.1.0',
      engagement_time_msec: 1,
    });
    expect(sent.events[0].params.session_id).toEqual(expect.any(String));
  });

  it('does not capture when disabled', async () => {
    const r = fakeRuntime({ enabled: false });
    await init({
      appName: 'cli',
      appVersion: '0.1.0',
      adapter: r.adapter,
      configProvider: r.configProvider,
      deviceIdProvider: r.deviceIdProvider,
      flushIntervalMs: 1_000_000,
    });
    track('cli_command_invoked', { command: 'check' });
    await flush();
    expect(r.captured).toEqual([]);
    expect(isEnabled()).toBe(false);
  });

  it('respects initiallyEnabled override', async () => {
    const r = fakeRuntime({ enabled: true });
    await init({
      appName: 'cli',
      appVersion: '0.1.0',
      adapter: r.adapter,
      configProvider: r.configProvider,
      deviceIdProvider: r.deviceIdProvider,
      flushIntervalMs: 1_000_000,
      initiallyEnabled: false,
    });
    track('cli_command_invoked');
    await flush();
    expect(r.captured).toEqual([]);
  });

  it('drops invalid event names', async () => {
    const r = fakeRuntime();
    await init({
      appName: 'cli',
      appVersion: '0.1.0',
      adapter: r.adapter,
      configProvider: r.configProvider,
      deviceIdProvider: r.deviceIdProvider,
      flushIntervalMs: 1_000_000,
    });
    track('1invalid');
    track('has space');
    track('valid_name');
    await flush();
    expect(r.captured[0].events.map((e) => e.name)).toEqual(['valid_name']);
  });

  it('strips PII params before queueing', async () => {
    const r = fakeRuntime();
    await init({
      appName: 'cli',
      appVersion: '0.1.0',
      adapter: r.adapter,
      configProvider: r.configProvider,
      deviceIdProvider: r.deviceIdProvider,
      flushIntervalMs: 1_000_000,
    });
    track('cli_command_invoked', { url: 'https://x.com', command: 'check' });
    await flush();
    const params = r.captured[0].events[0].params;
    expect(params.url).toBeUndefined();
    expect(params.command).toBe('check');
  });

  it('does not throw when adapter rejects', async () => {
    let enabled = true;
    const adapter: Adapter = {
      name: 'broken',
      async send() {
        throw new Error('network');
      },
    };
    await init({
      appName: 'cli',
      appVersion: '0.1.0',
      adapter,
      configProvider: { async isEnabled() { return enabled; }, async setEnabled(v) { enabled = v; } },
      deviceIdProvider: async () => 'd',
      flushIntervalMs: 1_000_000,
    });
    track('cli_command_invoked');
    await expect(flush()).resolves.toBeUndefined();
  });

  it('setEnabled flips state and persists', async () => {
    const r = fakeRuntime({ enabled: true });
    await init({
      appName: 'cli',
      appVersion: '0.1.0',
      adapter: r.adapter,
      configProvider: r.configProvider,
      deviceIdProvider: r.deviceIdProvider,
      flushIntervalMs: 1_000_000,
    });
    expect(isEnabled()).toBe(true);
    await setEnabled(false);
    expect(isEnabled()).toBe(false);
    track('cli_command_invoked');
    await flush();
    expect(r.captured).toEqual([]);
  });

  it('does nothing when track() is called before init()', async () => {
    track('cli_command_invoked');
    // No throw, no session set up.
    expect(isEnabled()).toBe(false);
  });

  it('drains 45+ events across multiple 25-event batches on a single flush()', async () => {
    const r = fakeRuntime();
    await init({
      appName: 'cli',
      appVersion: '0.1.0',
      adapter: r.adapter,
      configProvider: r.configProvider,
      deviceIdProvider: r.deviceIdProvider,
      flushIntervalMs: 1_000_000,
    });
    for (let i = 0; i < 45; i++) {
      track('scorecard_check_result', { check_index: i });
    }
    await flush();
    expect(r.captured).toHaveLength(2);
    expect(r.captured[0].events).toHaveLength(25);
    expect(r.captured[1].events).toHaveLength(20);
    const allIndices = r.captured.flatMap((p) => p.events.map((e) => e.params.check_index));
    expect(allIndices).toEqual(Array.from({ length: 45 }, (_, i) => i));
  });

  it('holds 120+ events in the default queue without evicting earlier events', async () => {
    const r = fakeRuntime();
    await init({
      appName: 'cli',
      appVersion: '0.1.0',
      adapter: r.adapter,
      configProvider: r.configProvider,
      deviceIdProvider: r.deviceIdProvider,
      flushIntervalMs: 1_000_000,
    });
    for (let i = 0; i < 120; i++) {
      track('scorecard_check_result', { check_index: i });
    }
    await flush();
    expect(r.captured.map((p) => p.events.length)).toEqual([25, 25, 25, 25, 20]);
    const allIndices = r.captured.flatMap((p) => p.events.map((e) => e.params.check_index));
    expect(allIndices).toEqual(Array.from({ length: 120 }, (_, i) => i));
  });

  it('clears queued events on setEnabled(false) so flush() sends 0 events', async () => {
    const r = fakeRuntime({ enabled: true });
    await init({
      appName: 'cli',
      appVersion: '0.1.0',
      adapter: r.adapter,
      configProvider: r.configProvider,
      deviceIdProvider: r.deviceIdProvider,
      flushIntervalMs: 1_000_000,
    });
    track('cli_command_invoked', { command: 'check' });
    track('cli_run_completed', { score_bucket: '76-100' });
    await setEnabled(false);
    await flush();
    expect(r.captured).toEqual([]);

    // Re-enabling later must not resurrect pre-opt-out events.
    await setEnabled(true);
    await flush();
    expect(r.captured).toEqual([]);
  });

  it('does not call deviceIdProvider() during init() when initiallyEnabled is false', async () => {
    const r = fakeRuntime({ enabled: true });
    let deviceIdCalls = 0;
    const countingDeviceIdProvider: DeviceIdProvider = async () => {
      deviceIdCalls++;
      return 'lazy-device-id';
    };
    await init({
      appName: 'cli',
      appVersion: '0.1.0',
      adapter: r.adapter,
      configProvider: r.configProvider,
      deviceIdProvider: countingDeviceIdProvider,
      flushIntervalMs: 1_000_000,
      initiallyEnabled: false,
    });
    track('cli_command_invoked');
    await flush();
    expect(deviceIdCalls).toBe(0);
    expect(r.captured).toEqual([]);

    // Once opted back in, deviceIdProvider is resolved lazily.
    await setEnabled(true);
    expect(deviceIdCalls).toBe(1);
    track('cli_command_invoked', { command: 'check' });
    await flush();
    expect(r.captured).toHaveLength(1);
    expect(r.captured[0].clientId).toBe('lazy-device-id');
  });

  it('serializes concurrent flush() calls without duplicating events', async () => {
    const captured: AdapterPayload[] = [];
    const adapter: Adapter = {
      name: 'delayed',
      async send(payload) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        captured.push(payload);
      },
    };
    const r = fakeRuntime();
    await init({
      appName: 'cli',
      appVersion: '0.1.0',
      adapter,
      configProvider: r.configProvider,
      deviceIdProvider: r.deviceIdProvider,
      flushIntervalMs: 1_000_000,
    });
    for (let i = 0; i < 30; i++) {
      track('scorecard_check_result', { check_index: i });
    }
    await Promise.all([flush(), flush()]);
    expect(captured.map((p) => p.events.length)).toEqual([25, 5]);
    const allIndices = captured.flatMap((p) => p.events.map((e) => e.params.check_index));
    expect(allIndices).toEqual(Array.from({ length: 30 }, (_, i) => i));
  });

  it('dispatches multiple 25-event batches concurrently within a single flush()', async () => {
    const delayMs = 100;
    const captured: AdapterPayload[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    let deviceIdCalls = 0;
    const adapter: Adapter = {
      name: 'delayed-concurrent',
      async send(payload) {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        inFlight--;
        captured.push(payload);
      },
    };
    const r = fakeRuntime();
    await init({
      appName: 'cli',
      appVersion: '0.1.0',
      adapter,
      configProvider: r.configProvider,
      deviceIdProvider: async () => {
        deviceIdCalls++;
        return 'device-concurrent-1';
      },
      flushIntervalMs: 1_000_000,
    });
    for (let i = 0; i < 75; i++) {
      track('scorecard_check_result', { check_index: i });
    }

    const start = Date.now();
    await flush();
    const elapsed = Date.now() - start;

    expect(deviceIdCalls).toBe(1);
    expect(maxInFlight).toBe(3);
    expect(elapsed).toBeLessThan(delayMs * 2.5);
    expect(captured).toHaveLength(3);
    expect(captured.map((p) => p.events.length)).toEqual([25, 25, 25]);
    const allIndices = captured
      .flatMap((p) => p.events.map((e) => e.params.check_index as number))
      .sort((a, b) => a - b);
    expect(allIndices).toEqual(Array.from({ length: 75 }, (_, i) => i));
  });

  it('does not dispatch batches if disabled while deviceIdProvider() is resolving', async () => {
    let resolveDeviceId!: (id: string) => void;
    const deviceIdPromise = new Promise<string>((resolve) => {
      resolveDeviceId = resolve;
    });
    const r = fakeRuntime();
    await init({
      appName: 'cli',
      appVersion: '0.1.0',
      adapter: r.adapter,
      configProvider: r.configProvider,
      deviceIdProvider: () => deviceIdPromise,
      flushIntervalMs: 1_000_000,
    });
    for (let i = 0; i < 30; i++) {
      track('scorecard_check_result', { check_index: i });
    }

    const flushPromise = flush();
    await setEnabled(false);
    resolveDeviceId('device-after-disable');
    await flushPromise;

    expect(r.captured).toEqual([]);
  });
});

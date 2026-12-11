import type { InitOptions, TelemetryEvent } from './types';
import { sanitizeProps, isValidEventName } from './sanitize';
import { BoundedQueue } from './queue';
import {
  setSession,
  getSession,
  resetSession,
  newSessionId,
  type Session,
} from './session';

const DEFAULT_FLUSH_INTERVAL_MS = 5_000;
const DEFAULT_MAX_QUEUE = 250;
const SEND_BATCH_SIZE = 25;

let queue = new BoundedQueue<TelemetryEvent>(DEFAULT_MAX_QUEUE);
let flushTimer: ReturnType<typeof setInterval> | null = null;
let flushInFlight: Promise<void> | null = null;

function ensureDeviceId(s: Session): Promise<string> {
  if (s.deviceId !== null) return Promise.resolve(s.deviceId);
  if (!s.deviceIdPromise) {
    s.deviceIdPromise = (async () => {
      try {
        const id = await s.deviceIdProvider();
        s.deviceId = id;
        return id;
      } catch {
        const fallback = newSessionId();
        s.deviceId = fallback;
        return fallback;
      } finally {
        s.deviceIdPromise = null;
      }
    })();
  }
  return s.deviceIdPromise;
}

export async function init(opts: InitOptions): Promise<void> {
  const enabled =
    opts.initiallyEnabled !== undefined
      ? opts.initiallyEnabled
      : await opts.configProvider.isEnabled();

  // Do not invoke deviceIdProvider() during init() — opted-out runs must never
  // create or write ~/.a14y/config.json. The device id is resolved lazily on
  // the first enabled track(), setEnabled(true), or flush().
  setSession({
    appName: opts.appName,
    appVersion: opts.appVersion,
    deviceId: null,
    deviceIdProvider: opts.deviceIdProvider,
    deviceIdPromise: null,
    sessionId: newSessionId(),
    enabled,
    adapter: opts.adapter,
    configProvider: opts.configProvider,
  });

  queue = new BoundedQueue<TelemetryEvent>(opts.maxQueue ?? DEFAULT_MAX_QUEUE);

  if (flushTimer) clearInterval(flushTimer);
  const ms = opts.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
  flushTimer = setInterval(() => {
    void flush();
  }, ms);
  const t = flushTimer as unknown as { unref?: () => void };
  if (typeof t.unref === 'function') t.unref();
}

export function track(name: string, props: Record<string, unknown> = {}): void {
  const s = getSession();
  if (!s || !s.enabled) return;
  if (!isValidEventName(name)) return;
  const params = sanitizeProps(props);
  queue.push({ name, params, ts: Date.now() });
  if (s.deviceId === null) void ensureDeviceId(s);
}

async function sendBatch(
  s: Session,
  clientId: string,
  batch: TelemetryEvent[],
): Promise<void> {
  const enveloped = batch.map((e) => ({
    name: e.name,
    ts: e.ts,
    params: {
      ...e.params,
      app_name: s.appName,
      app_version: s.appVersion,
      session_id: s.sessionId,
      engagement_time_msec: 1,
    },
  }));

  try {
    await s.adapter.send({ clientId, events: enveloped });
  } catch {
    // Telemetry never throws into the host app.
  }
}

export async function flush(): Promise<void> {
  const run = async (): Promise<void> => {
    while (true) {
      const s = getSession();
      if (!s || !s.enabled) return;
      if (queue.length === 0) return;

      const clientId = await ensureDeviceId(s);
      if (getSession() !== s || !s.enabled) return;

      const batches: TelemetryEvent[][] = [];
      while (s.enabled && queue.length > 0) {
        const batch = queue.drain(SEND_BATCH_SIZE);
        if (batch.length === 0) break;
        batches.push(batch);
      }
      if (batches.length === 0) return;
      if (getSession() !== s || !s.enabled) return;

      await Promise.allSettled(
        batches.map((batch) => sendBatch(s, clientId, batch)),
      );
    }
  };

  const prev = flushInFlight;
  const current = (prev ? prev.then(run, run) : run()).finally(() => {
    if (flushInFlight === current) flushInFlight = null;
  });
  flushInFlight = current;
  return current;
}

export async function setEnabled(enabled: boolean): Promise<void> {
  const s = getSession();
  if (!s) return;
  s.enabled = enabled;
  if (!enabled) {
    queue.clear();
  }
  await s.configProvider.setEnabled(enabled);
  if (enabled && s.enabled && s.deviceId === null) {
    await ensureDeviceId(s);
  }
}

export function isEnabled(): boolean {
  return getSession()?.enabled ?? false;
}

export function shutdown(): void {
  if (flushTimer) clearInterval(flushTimer);
  flushTimer = null;
  queue.clear();
  resetSession();
}

/// <reference types="chrome" />

import {
  init,
  track,
  flush,
  setEnabled,
  isEnabled,
  noopAdapter,
  createGa4MpAdapter,
  type Adapter,
} from '@a14y/telemetry';
import {
  createChromeExtRuntime,
  type ChromeExtRuntime,
} from '@a14y/telemetry/chrome-ext';
import {
  GA4_MEASUREMENT_ID,
  GA4_MP_API_SECRET,
} from './generated/telemetry-config';

let runtimeRef: ChromeExtRuntime | null = null;
let storageListenerRegistered = false;
let lastKnownEnabled: boolean | null = null;

export async function initExtensionTelemetry(): Promise<ChromeExtRuntime> {
  const appVersion = chrome.runtime.getManifest().version;
  const runtime = createChromeExtRuntime();
  runtimeRef = runtime;
  const adapter = pickAdapter();
  await init({
    appName: 'extension',
    appVersion,
    adapter,
    deviceIdProvider: runtime.deviceIdProvider,
    configProvider: runtime.configProvider,
    flushIntervalMs: 5_000,
  });
  lastKnownEnabled = isEnabled();
  // React to options-page toggles without a full re-init.
  // Only invoke setEnabled() when the effective boolean actually changed;
  // setEnabled() writes back into a14y:settings, so calling it on unrelated
  // setting changes (e.g. dismissing the notice banner or saving crawl limits)
  // would trigger a redundant RMW write-back loop.
  if (!storageListenerRegistered) {
    storageListenerRegistered = true;
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      const settingsChange = changes['a14y:settings'];
      if (!settingsChange) return;
      const prev = settingsChange.oldValue as { telemetryEnabled?: boolean } | undefined;
      const next = settingsChange.newValue as { telemetryEnabled?: boolean } | undefined;
      const prevEnabled = prev?.telemetryEnabled !== false;
      const nextEnabled = next?.telemetryEnabled !== false;
      if (nextEnabled === lastKnownEnabled) return;
      if (lastKnownEnabled === null && nextEnabled === prevEnabled) return;
      lastKnownEnabled = nextEnabled;
      void setEnabled(nextEnabled).catch(() => {});
    });
  }
  return runtime;
}

export function getExtensionRuntime(): ChromeExtRuntime | null {
  return runtimeRef;
}

function pickAdapter(): Adapter {
  if (!GA4_MEASUREMENT_ID || !GA4_MP_API_SECRET) return noopAdapter;
  return createGa4MpAdapter({
    measurementId: GA4_MEASUREMENT_ID,
    apiSecret: GA4_MP_API_SECRET,
  });
}

export { track, flush };

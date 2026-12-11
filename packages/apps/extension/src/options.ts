/// <reference types="chrome" />

export interface Settings {
  maxPages: number;
  concurrency: number;
  politeDelayMs: number;
  telemetryEnabled?: boolean;
  telemetryNoticeShown?: boolean;
}

export interface SettingsInput {
  maxPages: string;
  concurrency: string;
  politeDelayMs: string;
  telemetryEnabled: boolean;
}

export const DEFAULTS: Settings = {
  maxPages: 500,
  concurrency: 8,
  politeDelayMs: 250,
  telemetryEnabled: true,
};
export const STORAGE_KEY = 'a14y:settings';

export function parseSettingsInput(
  inputs: SettingsInput,
  stored: Partial<Settings> = {},
): Settings {
  const parsedMaxPages = parseInt(inputs.maxPages, 10);
  const parsedConcurrency = parseInt(inputs.concurrency, 10);
  const parsedDelay = parseInt(inputs.politeDelayMs, 10);
  return {
    ...stored,
    maxPages: Number.isNaN(parsedMaxPages)
      ? DEFAULTS.maxPages
      : Math.max(1, parsedMaxPages),
    concurrency: Number.isNaN(parsedConcurrency)
      ? DEFAULTS.concurrency
      : Math.max(1, parsedConcurrency),
    politeDelayMs: Number.isNaN(parsedDelay)
      ? DEFAULTS.politeDelayMs
      : Math.max(0, parsedDelay),
    telemetryEnabled: inputs.telemetryEnabled,
  };
}

export function changedSettingsFields(
  stored: Partial<Settings>,
  next: Settings,
): string[] {
  // Never emit telemetry when the user has telemetry disabled or is opting out.
  if (next.telemetryEnabled === false) return [];
  const fired: string[] = [];
  if (next.maxPages !== stored.maxPages) fired.push('maxPages');
  if (next.concurrency !== stored.concurrency) fired.push('concurrency');
  if (next.politeDelayMs !== stored.politeDelayMs) fired.push('politeDelayMs');
  return fired;
}

export async function saveSettings(inputs: SettingsInput): Promise<Settings> {
  const data = await chrome.storage.local.get(STORAGE_KEY);
  const stored = (data[STORAGE_KEY] as Partial<Settings> | undefined) ?? {};
  const next = parseSettingsInput(inputs, stored);

  // Track non-telemetry-toggle setting changes only when telemetry remains
  // enabled. The telemetry toggle itself is never tracked, and opting out
  // suppresses all telemetry events for the save.
  const fired = changedSettingsFields(stored, next);
  for (const field of fired) {
    chrome.runtime.sendMessage({
      type: 'telemetry-event',
      name: 'ext_settings_changed',
      props: { field },
    });
  }

  await chrome.storage.local.set({ [STORAGE_KEY]: next });
  return next;
}

if (typeof document !== 'undefined') {
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const maxPages = $<HTMLInputElement>('max-pages');
  const concurrency = $<HTMLInputElement>('concurrency');
  const politeDelay = $<HTMLInputElement>('polite-delay');
  const telemetry = $<HTMLInputElement>('telemetry-enabled');
  const saveBtn = $<HTMLButtonElement>('save');
  const savedStatus = $<HTMLElement>('saved-status');

  if (maxPages && concurrency && politeDelay && telemetry && saveBtn && savedStatus) {
    const load = async () => {
      const data = await chrome.storage.local.get(STORAGE_KEY);
      const stored = (data[STORAGE_KEY] as Partial<Settings> | undefined) ?? {};
      const s: Settings = { ...DEFAULTS, ...stored };
      maxPages.value = String(s.maxPages);
      concurrency.value = String(s.concurrency);
      politeDelay.value = String(s.politeDelayMs);
      telemetry.checked = s.telemetryEnabled !== false;
    };

    saveBtn.addEventListener('click', async () => {
      await saveSettings({
        maxPages: maxPages.value,
        concurrency: concurrency.value,
        politeDelayMs: politeDelay.value,
        telemetryEnabled: telemetry.checked,
      });
      savedStatus.textContent = 'Saved';
      setTimeout(() => (savedStatus.textContent = ''), 1500);
    });

    void load();
  }
}

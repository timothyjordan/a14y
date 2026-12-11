import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULTS,
  STORAGE_KEY,
  changedSettingsFields,
  parseSettingsInput,
  saveSettings,
  type Settings,
} from '../src/options';

describe('options.ts', () => {
  let store: Record<string, unknown>;
  let sendMessage: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    store = {};
    sendMessage = vi.fn();
    (globalThis as unknown as { chrome: unknown }).chrome = {
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: store[key] })),
          set: vi.fn(async (items: Record<string, unknown>) => {
            Object.assign(store, items);
          }),
        },
      },
      runtime: {
        sendMessage,
      },
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('parseSettingsInput', () => {
    it('preserves politeDelayMs = 0 instead of falling back to default', () => {
      const parsed = parseSettingsInput({
        maxPages: '200',
        concurrency: '4',
        politeDelayMs: '0',
        telemetryEnabled: true,
      });
      expect(parsed.politeDelayMs).toBe(0);
      expect(parsed.maxPages).toBe(200);
      expect(parsed.concurrency).toBe(4);
    });

    it('clamps negative politeDelayMs to 0 and falls back to default on NaN', () => {
      const neg = parseSettingsInput({
        maxPages: '100',
        concurrency: '4',
        politeDelayMs: '-50',
        telemetryEnabled: true,
      });
      expect(neg.politeDelayMs).toBe(0);

      const invalid = parseSettingsInput({
        maxPages: '',
        concurrency: 'abc',
        politeDelayMs: '',
        telemetryEnabled: true,
      });
      expect(invalid.maxPages).toBe(DEFAULTS.maxPages);
      expect(invalid.concurrency).toBe(DEFAULTS.concurrency);
      expect(invalid.politeDelayMs).toBe(DEFAULTS.politeDelayMs);
    });

    it('clamps maxPages and concurrency to at least 1', () => {
      const parsed = parseSettingsInput({
        maxPages: '0',
        concurrency: '-3',
        politeDelayMs: '0',
        telemetryEnabled: true,
      });
      expect(parsed.maxPages).toBe(1);
      expect(parsed.concurrency).toBe(1);
      expect(parsed.politeDelayMs).toBe(0);
    });

    it('preserves existing stored flags such as telemetryNoticeShown', () => {
      const parsed = parseSettingsInput(
        {
          maxPages: '100',
          concurrency: '4',
          politeDelayMs: '0',
          telemetryEnabled: true,
        },
        { telemetryNoticeShown: true },
      );
      expect(parsed.telemetryNoticeShown).toBe(true);
    });
  });

  describe('changedSettingsFields & saveSettings telemetry consent', () => {
    it('returns no fields when telemetryEnabled is false', () => {
      const stored: Partial<Settings> = {
        maxPages: 500,
        concurrency: 8,
        politeDelayMs: 250,
        telemetryEnabled: true,
      };
      const next: Settings = {
        maxPages: 100,
        concurrency: 2,
        politeDelayMs: 0,
        telemetryEnabled: false,
      };
      expect(changedSettingsFields(stored, next)).toEqual([]);
    });

    it('does not emit ext_settings_changed when disabling telemetry alongside crawl edits', async () => {
      store[STORAGE_KEY] = {
        maxPages: 500,
        concurrency: 8,
        politeDelayMs: 250,
        telemetryEnabled: true,
      };

      const saved = await saveSettings({
        maxPages: '100',
        concurrency: '4',
        politeDelayMs: '0',
        telemetryEnabled: false,
      });

      expect(saved).toMatchObject({
        maxPages: 100,
        concurrency: 4,
        politeDelayMs: 0,
        telemetryEnabled: false,
      });
      expect(sendMessage).not.toHaveBeenCalled();
      expect(store[STORAGE_KEY]).toEqual(saved);
    });

    it('emits ext_settings_changed for changed crawl fields when telemetry remains enabled', async () => {
      store[STORAGE_KEY] = {
        maxPages: 500,
        concurrency: 8,
        politeDelayMs: 250,
        telemetryEnabled: true,
      };

      await saveSettings({
        maxPages: '500',
        concurrency: '4',
        politeDelayMs: '0',
        telemetryEnabled: true,
      });

      expect(sendMessage).toHaveBeenCalledTimes(2);
      expect(sendMessage).toHaveBeenCalledWith({
        type: 'telemetry-event',
        name: 'ext_settings_changed',
        props: { field: 'concurrency' },
      });
      expect(sendMessage).toHaveBeenCalledWith({
        type: 'telemetry-event',
        name: 'ext_settings_changed',
        props: { field: 'politeDelayMs' },
      });
    });
  });
});

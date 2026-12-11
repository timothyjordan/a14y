import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import type { Adapter, AdapterPayload } from '@a14y/telemetry';
import {
  APP_VERSION,
  initCliTelemetry,
  flushAndShutdown,
  track,
  isEnabled,
} from '../src/telemetry';

const SAVED_ENV_KEYS = ['XDG_CONFIG_HOME', 'A14Y_TELEMETRY', 'DO_NOT_TRACK', 'CI'] as const;

let tmpRoot: string;
const savedEnv: Partial<Record<(typeof SAVED_ENV_KEYS)[number], string | undefined>> = {};

function captureAdapter() {
  const captured: AdapterPayload[] = [];
  const adapter: Adapter = {
    name: 'capture',
    async send(payload) {
      captured.push(payload);
    },
  };
  return { adapter, captured };
}

beforeEach(() => {
  tmpRoot = mkdtempSync(path.join(tmpdir(), 'a14y-cli-telemetry-test-'));
  for (const key of SAVED_ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.XDG_CONFIG_HOME = tmpRoot;
});

afterEach(async () => {
  await flushAndShutdown();
  for (const key of SAVED_ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  try {
    rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    // best-effort cleanup
  }
});

describe('CLI telemetry', () => {
  it('reads APP_VERSION from packages/apps/cli/package.json', () => {
    const pkg = JSON.parse(
      readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'),
    ) as { version: string };
    expect(APP_VERSION).toBe(pkg.version);
  });

  it('sends app_version matching package.json when enabled', async () => {
    const pkg = JSON.parse(
      readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'),
    ) as { version: string };
    const { adapter, captured } = captureAdapter();

    const res = await initCliTelemetry({ flagDisabled: false, adapter });
    expect(res.resolvedDisable).toBeNull();
    expect(isEnabled()).toBe(true);

    track('cli_command_invoked', { command: 'check', run_id: res.runId });
    await flushAndShutdown();

    expect(captured).toHaveLength(1);
    expect(captured[0].events).toHaveLength(1);
    expect(captured[0].events[0].params.app_version).toBe(pkg.version);
  });

  it('makes 0 sends and does not write config.json when --no-telemetry is set', async () => {
    const { adapter, captured } = captureAdapter();
    const res = await initCliTelemetry({ flagDisabled: true, adapter });
    expect(res.resolvedDisable).toBe('flag');
    expect(isEnabled()).toBe(false);

    track('cli_command_invoked', { command: 'check', run_id: res.runId });
    await flushAndShutdown();

    expect(captured).toEqual([]);
    expect(existsSync(path.join(tmpRoot, 'a14y', 'config.json'))).toBe(false);
  });

  it('makes 0 sends and does not write config.json when DO_NOT_TRACK=1', async () => {
    process.env.DO_NOT_TRACK = '1';
    const { adapter, captured } = captureAdapter();
    const res = await initCliTelemetry({ flagDisabled: false, adapter });
    expect(res.resolvedDisable).toBe('do_not_track');
    expect(isEnabled()).toBe(false);

    track('cli_command_invoked', { command: 'check', run_id: res.runId });
    await flushAndShutdown();

    expect(captured).toEqual([]);
    expect(existsSync(path.join(tmpRoot, 'a14y', 'config.json'))).toBe(false);
  });

  it('makes 0 sends and does not write config.json when CI=true', async () => {
    process.env.CI = 'true';
    const { adapter, captured } = captureAdapter();
    const res = await initCliTelemetry({ flagDisabled: false, adapter });
    expect(res.resolvedDisable).toBe('ci');
    expect(isEnabled()).toBe(false);

    track('cli_command_invoked', { command: 'check', run_id: res.runId });
    await flushAndShutdown();

    expect(captured).toEqual([]);
    expect(existsSync(path.join(tmpRoot, 'a14y', 'config.json'))).toBe(false);
  });

  it('makes 0 sends and does not write config.json when A14Y_TELEMETRY=0', async () => {
    process.env.A14Y_TELEMETRY = '0';
    const { adapter, captured } = captureAdapter();
    const res = await initCliTelemetry({ flagDisabled: false, adapter });
    expect(res.resolvedDisable).toBe('env');
    expect(isEnabled()).toBe(false);

    track('cli_command_invoked', { command: 'check', run_id: res.runId });
    await flushAndShutdown();

    expect(captured).toEqual([]);
    expect(existsSync(path.join(tmpRoot, 'a14y', 'config.json'))).toBe(false);
  });

  it('fails closed on corrupt config.json without overwriting or sending', async () => {
    const dir = path.join(tmpRoot, 'a14y');
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'config.json');
    writeFileSync(file, '{corrupt');

    const { adapter, captured } = captureAdapter();
    const res = await initCliTelemetry({ flagDisabled: false, adapter });
    expect(res.resolvedDisable).toBe('config');
    expect(isEnabled()).toBe(false);

    track('cli_command_invoked', { command: 'check', run_id: res.runId });
    await flushAndShutdown();

    expect(captured).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe('{corrupt');
  });
});

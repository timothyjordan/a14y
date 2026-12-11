import { promises as fs } from 'fs';
import { homedir } from 'os';
import path from 'path';
import { randomUUID } from 'crypto';
import type { ConfigProvider, DeviceIdProvider } from '../core/types';

interface ConfigFile {
  deviceId?: string;
  telemetryEnabled?: boolean;
  firstRunNoticeShown?: boolean;
}

function configDir(): string | null {
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg && xdg.length > 0) return path.join(xdg, 'a14y');
  let home: string;
  try {
    home = homedir();
  } catch {
    return null;
  }
  if (!home) return null;
  return path.join(home, '.a14y');
}

interface ReadConfigResult {
  ok: boolean;
  config: ConfigFile;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

async function readConfigFile(dir: string): Promise<ReadConfigResult> {
  const file = path.join(dir, 'config.json');
  let raw: string;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT') return { ok: true, config: {} };
    return { ok: false, config: {} };
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (isPlainObject(parsed)) return { ok: true, config: parsed as ConfigFile };
    return { ok: false, config: {} };
  } catch {
    return { ok: false, config: {} };
  }
}

async function writeConfigFile(dir: string, cfg: ConfigFile): Promise<void> {
  const file = path.join(dir, 'config.json');
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await fs.mkdir(dir, { recursive: true });
  try {
    await fs.writeFile(tmp, JSON.stringify(cfg, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
    await fs.rename(tmp, file);
  } catch (err) {
    try {
      await fs.unlink(tmp);
    } catch {
      // best-effort cleanup
    }
    throw err;
  }
}

export interface NodeRuntime {
  deviceIdProvider: DeviceIdProvider;
  configProvider: ConfigProvider;
  isFirstRunNoticeShown(): Promise<boolean>;
  markFirstRunNoticeShown(): Promise<void>;
  /** True when the on-disk config is unavailable and we're using ephemeral memory. */
  isEphemeral(): boolean;
}

export function createNodeRuntime(): NodeRuntime {
  const dir = configDir();
  let ephemeral: ConfigFile | null = null;
  let forcedEphemeral = dir === null;
  let updateChain: Promise<void> = Promise.resolve();

  function ensureEphemeral(): ConfigFile {
    if (!ephemeral) ephemeral = { deviceId: randomUUID(), telemetryEnabled: false };
    return ephemeral;
  }

  async function read(): Promise<ReadConfigResult> {
    await updateChain;
    if (forcedEphemeral || dir === null) {
      return { ok: false, config: ensureEphemeral() };
    }
    const res = await readConfigFile(dir);
    if (!res.ok) {
      return { ok: false, config: ensureEphemeral() };
    }
    return res;
  }

  function update(updater: (cfg: ConfigFile) => ConfigFile): Promise<void> {
    const run = async (): Promise<void> => {
      if (forcedEphemeral || dir === null) {
        ephemeral = { ...updater(ensureEphemeral()), telemetryEnabled: false };
        return;
      }
      const res = await readConfigFile(dir);
      if (!res.ok) {
        // Never overwrite a corrupt or unreadable config file — it may record
        // the user's opt-out. Fail closed into ephemeral memory instead.
        forcedEphemeral = true;
        ephemeral = { ...updater(ensureEphemeral()), telemetryEnabled: false };
        return;
      }
      const next = updater(res.config);
      try {
        await writeConfigFile(dir, next);
      } catch {
        forcedEphemeral = true;
        ephemeral = { ...next, telemetryEnabled: false };
      }
    };
    const next = updateChain.then(run, run);
    updateChain = next;
    return next;
  }

  return {
    async deviceIdProvider(): Promise<string> {
      const res = await read();
      if (!res.ok) {
        forcedEphemeral = true;
        return ensureEphemeral().deviceId!;
      }
      if (typeof res.config.deviceId === 'string' && res.config.deviceId.length > 0) {
        return res.config.deviceId;
      }
      let resolvedId: string = randomUUID();
      await update((c) => {
        if (typeof c.deviceId === 'string' && c.deviceId.length > 0) {
          resolvedId = c.deviceId;
          return c;
        }
        return { ...c, deviceId: resolvedId };
      });
      return resolvedId;
    },
    configProvider: {
      async isEnabled(): Promise<boolean> {
        const res = await read();
        if (!res.ok) return false;
        return res.config.telemetryEnabled !== false;
      },
      async setEnabled(enabled: boolean): Promise<void> {
        await update((c) => ({ ...c, telemetryEnabled: enabled }));
      },
    },
    async isFirstRunNoticeShown(): Promise<boolean> {
      const res = await read();
      if (!res.ok) return false;
      return res.config.firstRunNoticeShown === true;
    },
    async markFirstRunNoticeShown(): Promise<void> {
      await update((c) => ({ ...c, firstRunNoticeShown: true }));
    },
    isEphemeral(): boolean {
      return forcedEphemeral;
    },
  };
}

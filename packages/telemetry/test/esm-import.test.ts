import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const PKG_DIR = resolve(TEST_DIR, '..');
const ESM_DIR = join(PKG_DIR, 'dist', 'esm');
const CJS_DIR = join(PKG_DIR, 'dist', 'cjs');
const ESM_INDEX = join(ESM_DIR, 'index.js');
const ESM_NODE = join(ESM_DIR, 'runtime', 'node.js');
const ESM_CHROME_EXT = join(ESM_DIR, 'runtime', 'chromeExt.js');
const CJS_INDEX = join(CJS_DIR, 'index.js');
const CJS_NODE = join(CJS_DIR, 'runtime', 'node.js');
const CJS_CHROME_EXT = join(CJS_DIR, 'runtime', 'chromeExt.js');

function runNode(args: string[]): string {
  return execFileSync(process.execPath, args, {
    cwd: PKG_DIR,
    encoding: 'utf8',
  }).trim();
}

describe('@a14y/telemetry native Node ESM/CJS packaging', () => {
  beforeAll(() => {
    if (
      !existsSync(ESM_INDEX) ||
      !existsSync(ESM_NODE) ||
      !existsSync(ESM_CHROME_EXT) ||
      !existsSync(join(ESM_DIR, 'package.json')) ||
      !existsSync(CJS_INDEX) ||
      !existsSync(join(CJS_DIR, 'package.json'))
    ) {
      const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
      execFileSync(npmCmd, ['run', 'build'], {
        cwd: PKG_DIR,
        stdio: 'pipe',
      });
    }
  }, 120_000);

  it('emits module type markers in dist/esm and dist/cjs', () => {
    const esmPkg = JSON.parse(readFileSync(join(ESM_DIR, 'package.json'), 'utf8'));
    const cjsPkg = JSON.parse(readFileSync(join(CJS_DIR, 'package.json'), 'utf8'));
    expect(esmPkg.type).toBe('module');
    expect(cjsPkg.type).toBe('commonjs');
  });

  it('loads dist/esm/index.js, dist/esm/runtime/node.js, and dist/esm/runtime/chromeExt.js in native Node ESM', () => {
    const script = `
      const root = await import(${JSON.stringify(pathToFileURL(ESM_INDEX).href)});
      const nodeRt = await import(${JSON.stringify(pathToFileURL(ESM_NODE).href)});
      const chromeRt = await import(${JSON.stringify(pathToFileURL(ESM_CHROME_EXT).href)});
      const rt = nodeRt.createNodeRuntime();
      const extRt = chromeRt.createChromeExtRuntime();
      console.log(JSON.stringify({
        init: typeof root.init,
        track: typeof root.track,
        flush: typeof root.flush,
        shutdown: typeof root.shutdown,
        noopAdapter: typeof root.noopAdapter,
        noopAdapterSend: typeof root.noopAdapter?.send,
        createGa4MpAdapter: typeof root.createGa4MpAdapter,
        generateRunId: typeof root.generateRunId,
        createNodeRuntime: typeof nodeRt.createNodeRuntime,
        nodeDeviceIdProvider: typeof rt.deviceIdProvider,
        nodeConfigProvider: typeof rt.configProvider?.isEnabled,
        createChromeExtRuntime: typeof chromeRt.createChromeExtRuntime,
        extDeviceIdProvider: typeof extRt.deviceIdProvider,
      }));
    `;
    const result = JSON.parse(runNode(['--input-type=module', '-e', script]));
    expect(result).toEqual({
      init: 'function',
      track: 'function',
      flush: 'function',
      shutdown: 'function',
      noopAdapter: 'object',
      noopAdapterSend: 'function',
      createGa4MpAdapter: 'function',
      generateRunId: 'function',
      createNodeRuntime: 'function',
      nodeDeviceIdProvider: 'function',
      nodeConfigProvider: 'function',
      createChromeExtRuntime: 'function',
      extDeviceIdProvider: 'function',
    });
  });

  it('resolves bare specifiers @a14y/telemetry, @a14y/telemetry/node, and @a14y/telemetry/chrome-ext in native Node ESM', () => {
    const script = `
      import * as root from '@a14y/telemetry';
      import * as nodeRt from '@a14y/telemetry/node';
      import * as chromeRt from '@a14y/telemetry/chrome-ext';
      console.log(JSON.stringify({
        init: typeof root.init,
        track: typeof root.track,
        createNodeRuntime: typeof nodeRt.createNodeRuntime,
        createChromeExtRuntime: typeof chromeRt.createChromeExtRuntime,
      }));
    `;
    const result = JSON.parse(runNode(['--input-type=module', '-e', script]));
    expect(result).toEqual({
      init: 'function',
      track: 'function',
      createNodeRuntime: 'function',
      createChromeExtRuntime: 'function',
    });
  });

  it('still loads dist/cjs entrypoints cleanly via CommonJS require()', () => {
    const script = `
      const root = require(${JSON.stringify(CJS_INDEX)});
      const nodeRt = require(${JSON.stringify(CJS_NODE)});
      const chromeRt = require(${JSON.stringify(CJS_CHROME_EXT)});
      console.log(JSON.stringify({
        init: typeof root.init,
        createNodeRuntime: typeof nodeRt.createNodeRuntime,
        createChromeExtRuntime: typeof chromeRt.createChromeExtRuntime,
      }));
    `;
    const result = JSON.parse(runNode(['-e', script]));
    expect(result).toEqual({
      init: 'function',
      createNodeRuntime: 'function',
      createChromeExtRuntime: 'function',
    });
  });
});

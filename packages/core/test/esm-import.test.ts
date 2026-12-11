import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const PKG_DIR = resolve(TEST_DIR, '..');
const ESM_DIR = join(PKG_DIR, 'dist', 'esm');
const CJS_DIR = join(PKG_DIR, 'dist', 'cjs');
const ESM_ENTRY = join(ESM_DIR, 'index.js');
const CJS_ENTRY = join(CJS_DIR, 'index.js');

function runNode(args: string[]): string {
  return execFileSync(process.execPath, args, {
    cwd: PKG_DIR,
    encoding: 'utf8',
  }).trim();
}

describe('@a14y/core native Node ESM/CJS packaging', () => {
  beforeAll(() => {
    if (
      !existsSync(ESM_ENTRY) ||
      !existsSync(join(ESM_DIR, 'package.json')) ||
      !existsSync(CJS_ENTRY) ||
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

  it('loads dist/esm/index.js in native Node ESM and exposes key exports', () => {
    const entryUrl = pathToFileURL(ESM_ENTRY).href;
    const script = `
      const mod = await import(${JSON.stringify(entryUrl)});
      const scorecards = mod.listScorecards();
      const draftChanges = mod.loadDraftChanges();
      console.log(JSON.stringify({
        validate: typeof mod.validate,
        validateMulti: typeof mod.validateMulti,
        runPage: typeof mod.runPage,
        listScorecards: typeof mod.listScorecards,
        getScorecard: typeof mod.getScorecard,
        loadDraftChanges: typeof mod.loadDraftChanges,
        createHttpClient: typeof mod.createHttpClient,
        latestScorecard: mod.LATEST_SCORECARD,
        draftScorecardVersion: mod.DRAFT_SCORECARD_VERSION,
        scorecardCount: scorecards.length,
        draftChangesSince: draftChanges.since,
        draftChangesIsArray: Array.isArray(draftChanges.changes),
      }));
    `;
    const result = JSON.parse(runNode(['--input-type=module', '-e', script]));

    expect(result.validate).toBe('function');
    expect(result.validateMulti).toBe('function');
    expect(result.runPage).toBe('function');
    expect(result.listScorecards).toBe('function');
    expect(result.getScorecard).toBe('function');
    expect(result.loadDraftChanges).toBe('function');
    expect(result.createHttpClient).toBe('function');
    expect(typeof result.latestScorecard).toBe('string');
    expect(typeof result.draftScorecardVersion).toBe('string');
    expect(result.scorecardCount).toBeGreaterThanOrEqual(2);
    expect(typeof result.draftChangesSince).toBe('string');
    expect(result.draftChangesSince.length).toBeGreaterThan(0);
    expect(result.draftChangesIsArray).toBe(true);
  });

  it('resolves bare specifier @a14y/core via package exports in native Node ESM', () => {
    const script = `
      import * as core from '@a14y/core';
      console.log(JSON.stringify({
        validate: typeof core.validate,
        listScorecards: typeof core.listScorecards,
        loadDraftChanges: typeof core.loadDraftChanges,
      }));
    `;
    const result = JSON.parse(runNode(['--input-type=module', '-e', script]));
    expect(result).toEqual({
      validate: 'function',
      listScorecards: 'function',
      loadDraftChanges: 'function',
    });
  });

  it('still loads dist/cjs/index.js cleanly via CommonJS require()', () => {
    const script = `
      const core = require(${JSON.stringify(CJS_ENTRY)});
      console.log(JSON.stringify({
        validate: typeof core.validate,
        listScorecards: typeof core.listScorecards,
        loadDraftChanges: typeof core.loadDraftChanges,
      }));
    `;
    const result = JSON.parse(runNode(['-e', script]));
    expect(result).toEqual({
      validate: 'function',
      listScorecards: 'function',
      loadDraftChanges: 'function',
    });
  });
});

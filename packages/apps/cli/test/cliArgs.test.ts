import { describe, expect, it } from 'vitest';
import { parseIntFlag, preprocessArgv, validateIntFlag } from '../src/cliArgs';

describe('preprocessArgv (default `check` subcommand injection)', () => {
  const run = (...args: string[]) => preprocessArgv(['node', 'a14y', ...args]).slice(2);

  it('injects `check` before a bare URL', () => {
    expect(run('https://example.com')).toEqual(['check', 'https://example.com']);
    expect(run('example.com', '--output', 'json')).toEqual([
      'check',
      'example.com',
      '--output',
      'json',
    ]);
  });

  it('injects `check` before leading check options + URL', () => {
    expect(run('--mode', 'site', 'https://example.com')).toEqual([
      'check',
      '--mode',
      'site',
      'https://example.com',
    ]);
    expect(run('-o', 'json', 'https://example.com')).toEqual([
      'check',
      '-o',
      'json',
      'https://example.com',
    ]);
    expect(run('-v', 'https://example.com')).toEqual(['check', '-v', 'https://example.com']);
    expect(run('--mode=site', '-s', '0.2.0', '-s', 'draft', 'https://example.com')).toEqual([
      'check',
      '--mode=site',
      '-s',
      '0.2.0',
      '-s',
      'draft',
      'https://example.com',
    ]);
  });

  it('places `check` right after top-level `--no-telemetry` and before check flags', () => {
    expect(run('--no-telemetry', 'https://example.com')).toEqual([
      '--no-telemetry',
      'check',
      'https://example.com',
    ]);
    expect(run('--no-telemetry', '--mode', 'site', 'https://example.com')).toEqual([
      '--no-telemetry',
      'check',
      '--mode',
      'site',
      'https://example.com',
    ]);
  });

  it('does not inject `check` for known commands or top-level help/version', () => {
    expect(run()).toEqual([]);
    expect(run('--help')).toEqual(['--help']);
    expect(run('-h')).toEqual(['-h']);
    expect(run('--version')).toEqual(['--version']);
    expect(run('-V')).toEqual(['-V']);
    expect(run('--no-telemetry', '--help')).toEqual(['--no-telemetry', '--help']);
    expect(run('scorecards', '--output', 'json')).toEqual(['scorecards', '--output', 'json']);
    expect(run('--no-telemetry', 'scorecards', '--output', 'json')).toEqual([
      '--no-telemetry',
      'scorecards',
      '--output',
      'json',
    ]);
    expect(run('skill', 'install', '--target', '/tmp/x')).toEqual([
      'skill',
      'install',
      '--target',
      '/tmp/x',
    ]);
    expect(run('install', '--yes')).toEqual(['install', '--yes']);
    expect(run('check', 'https://example.com')).toEqual(['check', 'https://example.com']);
    expect(run('help', 'check')).toEqual(['help', 'check']);
  });
});

describe('parseIntFlag & validateIntFlag', () => {
  it('parses valid base-10 integers and preserves invalid raw strings', () => {
    expect(parseIntFlag('42')).toBe(42);
    expect(parseIntFlag('0')).toBe(0);
    expect(parseIntFlag('-5')).toBe(-5);
    expect(parseIntFlag('10abc')).toBe('10abc');
    expect(parseIntFlag('3.5')).toBe('3.5');
    expect(parseIntFlag('NaN')).toBe('NaN');
    expect(parseIntFlag('')).toBe('');
  });

  it('validates inclusive bounds and non-integers', () => {
    expect(validateIntFlag('--max-pages', 1, 1)).toBeNull();
    expect(validateIntFlag('--max-pages', 0, 1)).toContain('>= 1');
    expect(validateIntFlag('--max-pages', -3, 1)).toContain('>= 1');
    expect(validateIntFlag('--max-pages', '10abc', 1)).toContain('10abc');
    expect(validateIntFlag('--max-pages', Number.NaN, 1)).toContain('Invalid --max-pages');

    expect(validateIntFlag('--polite-delay', 0, 0)).toBeNull();
    expect(validateIntFlag('--polite-delay', -1, 0)).toContain('>= 0');

    expect(validateIntFlag('--fail-under', 0, 0, 100)).toBeNull();
    expect(validateIntFlag('--fail-under', 100, 0, 100)).toBeNull();
    expect(validateIntFlag('--fail-under', -1, 0, 100)).toContain('between 0 and 100');
    expect(validateIntFlag('--fail-under', 101, 0, 100)).toContain('between 0 and 100');
  });
});

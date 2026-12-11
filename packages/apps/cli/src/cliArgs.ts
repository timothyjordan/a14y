const KNOWN_COMMANDS = new Set(['check', 'scorecards', 'skill', 'install', 'help']);
const TOP_LEVEL_PASSTHROUGH_FLAGS = new Set(['-h', '--help', '-V', '--version']);
const TOP_LEVEL_FLAGS = new Set(['--no-telemetry']);
const CHECK_VALUE_OPTIONS = new Set([
  '-m',
  '--mode',
  '-s',
  '--scorecard',
  '--max-pages',
  '--concurrency',
  '--page-check-concurrency',
  '--polite-delay',
  '-o',
  '--output',
  '--fail-under',
]);

/**
 * Default to the `check` subcommand when the first true positional argument is
 * not a known subcommand. Leading `check` options before the URL (e.g.
 * `a14y --mode site https://example.com` or `a14y -o json https://example.com`)
 * stay after the injected `check`, while leading top-level options (e.g.
 * `--no-telemetry`) stay before it.
 */
export function preprocessArgv(rawArgv: readonly string[]): string[] {
  const argv = rawArgv.slice();
  let insertAt = 2;
  while (insertAt < argv.length) {
    const arg = argv[insertAt];
    if (TOP_LEVEL_PASSTHROUGH_FLAGS.has(arg)) return argv;
    if (TOP_LEVEL_FLAGS.has(arg)) {
      insertAt++;
      continue;
    }
    break;
  }

  let firstPositional = -1;
  for (let i = insertAt; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      if (i + 1 < argv.length) firstPositional = i + 1;
      break;
    }
    if (arg.startsWith('-')) {
      if (CHECK_VALUE_OPTIONS.has(arg)) {
        i++; // skip the option's value argument
      }
      continue;
    }
    firstPositional = i;
    break;
  }

  if (firstPositional !== -1 && !KNOWN_COMMANDS.has(argv[firstPositional])) {
    argv.splice(insertAt, 0, 'check');
  }
  return argv;
}

/**
 * Strictly parse a base-10 integer CLI flag value. Returns the original raw
 * string if the input is not a safe base-10 integer (rejecting `NaN`, trailing
 * junk like `10abc`, floats, and empty strings) so the action handler can emit
 * a clear validation error and exit 2.
 */
export function parseIntFlag(raw: string): number | string {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) return raw;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : raw;
}

/**
 * Validate a numeric CLI flag against inclusive bounds. Returns an error
 * message when invalid, or `null` when valid.
 */
export function validateIntFlag(
  flag: string,
  value: unknown,
  min: number,
  max?: number,
): string | null {
  const range = max !== undefined ? `between ${min} and ${max}` : `>= ${min}`;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    return `Invalid ${flag} "${String(value)}", expected an integer ${range}`;
  }
  if (value < min || (max !== undefined && value > max)) {
    return `Invalid ${flag} "${value}", expected an integer ${range}`;
  }
  return null;
}

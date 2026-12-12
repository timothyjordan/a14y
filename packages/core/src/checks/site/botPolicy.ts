import { registerCheck } from '../../scorecard/registry';
import type { SiteCheckContext, SiteCheckSpec } from '../../scorecard/types';
import { looksLikeHtml } from './_contentType';
import { wellKnownCandidates } from './_wellKnown';
import { loadRobotsTxt } from './robotsTxt';

const GROUP = 'Discoverability';

/**
 * Shared-map key populated by `runSite.ts` after the page fan-out completes,
 * capturing the `Content-Usage` HTTP response header observed on the audited
 * entry URL (or site root) so `bot-policy.content-signals` adds zero extra
 * network requests during normal `validate()` / `validateMulti()` runs.
 */
export const ENTRY_CONTENT_USAGE_KEY = 'site:entry-content-usage';

export interface EntryContentUsageRecord {
  /** True when the entry URL or site root produced an HTTP response. */
  reachable: boolean;
  /** Raw `Content-Usage` header value if present, or null when absent. */
  headerValue: string | null;
  /** Final URL of the recorded response, when available. */
  url?: string;
}

export type ContentSignalSource =
  | 'robots-txt:content-signal'
  | 'robots-txt:content-usage'
  | 'http:content-usage';

const SOURCE_LABELS: Record<ContentSignalSource, string> = {
  'robots-txt:content-signal': 'robots.txt Content-Signal',
  'robots-txt:content-usage': 'robots.txt Content-Usage',
  'http:content-usage': 'HTTP Content-Usage',
};

const CONTENT_SIGNAL_KEYS = new Set(['search', 'ai-input', 'ai-train']);
const CONTENT_SIGNAL_VALUES = new Set(['yes', 'no']);
const CONTENT_SIGNAL_TOKEN_RE = /^[A-Za-z0-9._-]+$/;

const CONTENT_USAGE_KEYS = new Set(['train-ai', 'ai-use', 'search']);
const CONTENT_USAGE_VALUES = new Set(['y', 'n']);

/**
 * Canonical 21-bot AI crawler list defined in the bot-policy spec:
 * 11 training/corpus crawlers + 10 search, live-retrieval, and user-triggered agents.
 */
export const RECOGNIZED_AI_BOTS = [
  // Training / corpus crawlers (11)
  'GPTBot',
  'ClaudeBot',
  'anthropic-ai',
  'Google-Extended',
  'CCBot',
  'Applebot-Extended',
  'Meta-ExternalAgent',
  'Bytespider',
  'Amazonbot',
  'cohere-ai',
  'cohere-training-data-crawler',
  // Search, live retrieval, and user-triggered agents (10)
  'OAI-SearchBot',
  'ChatGPT-User',
  'Claude-SearchBot',
  'Claude-User',
  'PerplexityBot',
  'Perplexity-User',
  'Google-CloudVertexBot',
  'Meta-ExternalFetcher',
  'DuckAssistBot',
  'MistralAI-User',
] as const;

const CANONICAL_AI_BOT_BY_LOWER = new Map<string, string>(
  RECOGNIZED_AI_BOTS.map((bot) => [bot.toLowerCase(), bot]),
);

export type DirectiveParseResult =
  | { ok: true; signals: Record<string, string>; path?: string }
  | { ok: false; error: string };

export interface ContentSignalDeclaration {
  source: ContentSignalSource;
  path?: string;
  signals: Record<string, string>;
}

export interface BotRuleSummary {
  allow: string[];
  disallow: string[];
  contentSignals?: string[];
  contentUsage?: string[];
  crawlDelay?: string[];
}

export interface GranularAiBotRulesResult {
  matchedBots: string[];
  rulesByBot: Record<string, BotRuleSummary>;
}

/**
 * Split a robots.txt body into normalized non-empty lines with leading BOM
 * and inline `#` comments stripped.
 */
function stripRobotsLines(body: string): string[] {
  const normalized = body.startsWith('\uFEFF') ? body.slice(1) : body;
  const rawLines = normalized.split(/\r?\n/);
  const out: string[] = [];
  for (const line of rawLines) {
    const hashIdx = line.indexOf('#');
    const clean = (hashIdx === -1 ? line : line.slice(0, hashIdx)).trim();
    if (clean.length > 0) out.push(clean);
  }
  return out;
}

/**
 * Parse the value of a Cloudflare `Content-Signal:` directive in robots.txt.
 *
 * Grammar: comma-separated `key=value` pairs (whitespace around `,` and `=` allowed).
 * Recognized keys (case-insensitive): `search`, `ai-input`, `ai-train`.
 * Recognized values (case-insensitive): `yes`, `no`.
 * Unknown well-formed `token=token` extension pairs are tolerated alongside at
 * least one recognized key with a valid value.
 */
export function parseContentSignalValue(rawValue: string): DirectiveParseResult {
  const trimmed = rawValue.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: 'empty Content-Signal value' };
  }

  const parts = trimmed.split(',');
  const signals: Record<string, string> = {};
  let recognizedCount = 0;

  for (const part of parts) {
    const pair = part.trim();
    if (pair.length === 0) {
      return { ok: false, error: 'empty pair in Content-Signal directive' };
    }
    const eqIdx = pair.indexOf('=');
    if (eqIdx === -1) {
      return { ok: false, error: `missing "=" in "${pair}"` };
    }
    const rawKey = pair.slice(0, eqIdx).trim();
    const rawVal = pair.slice(eqIdx + 1).trim();
    if (rawKey.length === 0 || rawVal.length === 0) {
      return { ok: false, error: `incomplete key=value pair "${pair}"` };
    }
    if (!CONTENT_SIGNAL_TOKEN_RE.test(rawKey)) {
      return { ok: false, error: `invalid key token "${rawKey}"` };
    }
    if (!CONTENT_SIGNAL_TOKEN_RE.test(rawVal)) {
      return { ok: false, error: `invalid value token "${rawVal}" for ${rawKey.toLowerCase()}` };
    }

    const key = rawKey.toLowerCase();
    const val = rawVal.toLowerCase();

    if (CONTENT_SIGNAL_KEYS.has(key)) {
      if (!CONTENT_SIGNAL_VALUES.has(val)) {
        return {
          ok: false,
          error: `invalid value "${rawVal}" for ${key} (expected yes or no)`,
        };
      }
      signals[key] = val;
      recognizedCount++;
    }
  }

  if (recognizedCount === 0) {
    return {
      ok: false,
      error: 'no recognized Content-Signal key (expected search, ai-input, or ai-train)',
    };
  }

  return { ok: true, signals };
}

type SfBareItem =
  | { kind: 'token'; value: string }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'string' | 'number' | 'byte-sequence' | 'date' | 'display-string' };

type SfMemberValue =
  | { kind: 'inner-list'; explicit: true }
  | (SfBareItem & { explicit: boolean });

interface SfDictMember {
  key: string;
  value: SfMemberValue;
}

type SfDictParseResult =
  | { ok: true; members: SfDictMember[] }
  | { ok: false; error: string };

const TCHAR_EXTRA = "!#$%&'*+-.^_`|~";

function isLcalpha(code: number): boolean {
  return code >= 0x61 && code <= 0x7a;
}

function isUcalpha(code: number): boolean {
  return code >= 0x41 && code <= 0x5a;
}

function isAlpha(code: number): boolean {
  return isLcalpha(code) || isUcalpha(code);
}

function isDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isLowerHex(code: number): boolean {
  return isDigit(code) || (code >= 0x61 && code <= 0x66);
}

function isKeyStart(code: number): boolean {
  return isLcalpha(code) || code === 0x2a; // a-z or '*'
}

function isKeyChar(code: number): boolean {
  return (
    isLcalpha(code) ||
    isDigit(code) ||
    code === 0x5f || // '_'
    code === 0x2d || // '-'
    code === 0x2e || // '.'
    code === 0x2a // '*'
  );
}

function isTokenStart(code: number): boolean {
  return isAlpha(code) || code === 0x2a; // ALPHA or '*'
}

function isTokenChar(ch: string, code: number): boolean {
  return (
    isAlpha(code) ||
    isDigit(code) ||
    code === 0x3a || // ':'
    code === 0x2f || // '/'
    TCHAR_EXTRA.includes(ch)
  );
}

function isBase64Char(code: number): boolean {
  return (
    isAlpha(code) ||
    isDigit(code) ||
    code === 0x2b || // '+'
    code === 0x2f || // '/'
    code === 0x3d // '='
  );
}

/**
 * Strictly linear-time RFC 9651 Structured Field Dictionary parser.
 * Supports all RFC 9651 bare item types (tokens, strings, booleans, numbers,
 * byte sequences, dates, display strings), inner lists, and parameters.
 */
function parseSfDictionary(input: string): SfDictParseResult {
  const len = input.length;
  let pos = 0;

  const skipOws = (): void => {
    while (pos < len && (input.charCodeAt(pos) === 0x20 || input.charCodeAt(pos) === 0x09)) {
      pos++;
    }
  };

  const skipSp = (): void => {
    while (pos < len && input.charCodeAt(pos) === 0x20) {
      pos++;
    }
  };

  const parseKey = (): { ok: true; key: string } | { ok: false; error: string } => {
    if (pos >= len) {
      return { ok: false, error: 'unexpected end of input while parsing key' };
    }
    const first = input.charCodeAt(pos);
    if (!isKeyStart(first)) {
      if (isUcalpha(first)) {
        return {
          ok: false,
          error: 'uppercase key is not valid in Content-Usage (RFC 9651 keys must be lowercase)',
        };
      }
      return { ok: false, error: `invalid key starting with "${input[pos]}"` };
    }
    const start = pos;
    pos++;
    while (pos < len && isKeyChar(input.charCodeAt(pos))) {
      pos++;
    }
    // Reject uppercase letters immediately following a lowercase prefix (e.g. `train-AI`).
    if (pos < len && isUcalpha(input.charCodeAt(pos))) {
      return {
        ok: false,
        error: 'uppercase key is not valid in Content-Usage (RFC 9651 keys must be lowercase)',
      };
    }
    return { ok: true, key: input.slice(start, pos) };
  };

  const parseNumber = (): { ok: true; item: SfBareItem } | { ok: false; error: string } => {
    if (pos < len && input[pos] === '-') pos++;
    let intDigits = 0;
    while (pos < len && isDigit(input.charCodeAt(pos))) {
      intDigits++;
      pos++;
    }
    if (intDigits === 0) {
      return { ok: false, error: 'malformed number in Content-Usage' };
    }
    if (pos < len && input[pos] === '.') {
      pos++;
      if (intDigits > 12) {
        return { ok: false, error: 'decimal integer part exceeds 12 digits' };
      }
      let fracDigits = 0;
      while (pos < len && isDigit(input.charCodeAt(pos))) {
        fracDigits++;
        pos++;
      }
      if (fracDigits === 0 || fracDigits > 3) {
        return { ok: false, error: 'malformed decimal fraction in Content-Usage' };
      }
    } else if (intDigits > 15) {
      return { ok: false, error: 'integer exceeds 15 digits' };
    }
    return { ok: true, item: { kind: 'number' } };
  };

  const parseString = (): { ok: true; item: SfBareItem } | { ok: false; error: string } => {
    pos++; // consume opening '"'
    while (pos < len) {
      const ch = input[pos];
      const code = input.charCodeAt(pos);
      if (ch === '\\') {
        pos++;
        if (pos >= len) {
          return { ok: false, error: 'unterminated escape sequence in string' };
        }
        const escaped = input[pos];
        if (escaped !== '"' && escaped !== '\\') {
          return { ok: false, error: `invalid escape sequence "\\${escaped}" in string` };
        }
        pos++;
        continue;
      }
      if (ch === '"') {
        pos++;
        return { ok: true, item: { kind: 'string' } };
      }
      if (code < 0x20 || code > 0x7e) {
        return { ok: false, error: 'invalid character in RFC 9651 string' };
      }
      pos++;
    }
    return { ok: false, error: 'unterminated quoted string' };
  };

  const parseByteSequence = (): { ok: true; item: SfBareItem } | { ok: false; error: string } => {
    pos++; // consume opening ':'
    while (pos < len && input[pos] !== ':') {
      if (!isBase64Char(input.charCodeAt(pos))) {
        return { ok: false, error: 'invalid character in byte sequence' };
      }
      pos++;
    }
    if (pos >= len || input[pos] !== ':') {
      return { ok: false, error: 'unterminated byte sequence' };
    }
    pos++; // consume closing ':'
    return { ok: true, item: { kind: 'byte-sequence' } };
  };

  const parseBoolean = (): { ok: true; item: SfBareItem } | { ok: false; error: string } => {
    pos++; // consume '?'
    if (pos >= len || (input[pos] !== '0' && input[pos] !== '1')) {
      return { ok: false, error: 'malformed boolean value (expected ?0 or ?1)' };
    }
    const value = input[pos] === '1';
    pos++;
    return { ok: true, item: { kind: 'boolean', value } };
  };

  const parseDate = (): { ok: true; item: SfBareItem } | { ok: false; error: string } => {
    pos++; // consume '@'
    if (pos < len && input[pos] === '-') pos++;
    let digits = 0;
    while (pos < len && isDigit(input.charCodeAt(pos))) {
      digits++;
      pos++;
    }
    if (digits === 0 || digits > 15) {
      return { ok: false, error: 'malformed date value' };
    }
    return { ok: true, item: { kind: 'date' } };
  };

  const parseDisplayString = (): { ok: true; item: SfBareItem } | { ok: false; error: string } => {
    pos++; // consume '%'
    if (pos >= len || input[pos] !== '"') {
      return { ok: false, error: 'malformed display string (expected %"...")' };
    }
    pos++; // consume opening '"'
    while (pos < len) {
      const ch = input[pos];
      const code = input.charCodeAt(pos);
      if (ch === '"') {
        pos++;
        return { ok: true, item: { kind: 'display-string' } };
      }
      if (ch === '%') {
        if (
          pos + 2 >= len ||
          !isLowerHex(input.charCodeAt(pos + 1)) ||
          !isLowerHex(input.charCodeAt(pos + 2))
        ) {
          return { ok: false, error: 'invalid percent-encoding in display string' };
        }
        pos += 3;
        continue;
      }
      if (code < 0x20 || code > 0x7e) {
        return { ok: false, error: 'invalid character in display string' };
      }
      pos++;
    }
    return { ok: false, error: 'unterminated display string' };
  };

  const parseToken = (): { ok: true; item: SfBareItem } => {
    const start = pos;
    pos++;
    while (pos < len && isTokenChar(input[pos], input.charCodeAt(pos))) {
      pos++;
    }
    return { ok: true, item: { kind: 'token', value: input.slice(start, pos) } };
  };

  const parseBareItem = (): { ok: true; item: SfBareItem } | { ok: false; error: string } => {
    if (pos >= len) {
      return { ok: false, error: 'missing value in Content-Usage dictionary' };
    }
    const ch = input[pos];
    const code = input.charCodeAt(pos);
    if (ch === '-' || isDigit(code)) return parseNumber();
    if (ch === '"') return parseString();
    if (ch === ':') return parseByteSequence();
    if (ch === '?') return parseBoolean();
    if (ch === '@') return parseDate();
    if (ch === '%') return parseDisplayString();
    if (isTokenStart(code)) return parseToken();
    return { ok: false, error: `unexpected character "${ch}" in value` };
  };

  const parseParameters = (): { ok: true } | { ok: false; error: string } => {
    while (pos < len && input[pos] === ';') {
      pos++;
      skipSp();
      const keyRes = parseKey();
      if (!keyRes.ok) return keyRes;
      if (pos < len && input[pos] === '=') {
        pos++;
        const valRes = parseBareItem();
        if (!valRes.ok) return valRes;
      }
    }
    return { ok: true };
  };

  const parseInnerList = (): { ok: true } | { ok: false; error: string } => {
    pos++; // consume '('
    skipSp();
    while (pos < len && input[pos] !== ')') {
      const itemRes = parseBareItem();
      if (!itemRes.ok) return itemRes;
      const paramRes = parseParameters();
      if (!paramRes.ok) return paramRes;
      if (pos < len && input[pos] !== ')') {
        if (input[pos] !== ' ') {
          return { ok: false, error: 'expected space or ")" in inner list' };
        }
        skipSp();
      }
    }
    if (pos >= len || input[pos] !== ')') {
      return { ok: false, error: 'unterminated inner list' };
    }
    pos++; // consume ')'
    return parseParameters();
  };

  skipOws();
  if (pos >= len) {
    return { ok: false, error: 'empty Content-Usage value' };
  }

  const members: SfDictMember[] = [];
  while (pos < len) {
    const keyRes = parseKey();
    if (!keyRes.ok) return keyRes;

    let value: SfMemberValue;
    if (pos < len && input[pos] === '=') {
      pos++;
      if (pos < len && input[pos] === '(') {
        const listRes = parseInnerList();
        if (!listRes.ok) return listRes;
        value = { kind: 'inner-list', explicit: true };
      } else {
        const itemRes = parseBareItem();
        if (!itemRes.ok) return itemRes;
        const paramRes = parseParameters();
        if (!paramRes.ok) return paramRes;
        value = { ...itemRes.item, explicit: true };
      }
    } else {
      const paramRes = parseParameters();
      if (!paramRes.ok) return paramRes;
      value = { kind: 'boolean', value: true, explicit: false };
    }

    members.push({ key: keyRes.key, value });
    skipOws();
    if (pos >= len) break;
    if (input[pos] !== ',') {
      return { ok: false, error: `unexpected token "${input.slice(pos).trim()}"` };
    }
    pos++; // consume ','
    skipOws();
    if (pos >= len) {
      return { ok: false, error: 'trailing comma in Content-Usage dictionary' };
    }
  }

  return { ok: true, members };
}

/**
 * Parse an IETF AIPREF `Content-Usage` value from either `robots.txt`
 * (`allowPathPattern: true`) or an HTTP response header (`allowPathPattern: false`).
 *
 * Recognized keys (strictly lowercase): `train-ai`, `ai-use`, `search`.
 * Recognized values (strictly lowercase RFC 9651 tokens): `y` or `n`.
 */
export function parseContentUsageValue(
  rawValue: string,
  opts: { allowPathPattern: boolean },
): DirectiveParseResult {
  const trimmed = rawValue.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: 'empty Content-Usage value' };
  }

  let dictSource = trimmed;
  let path: string | undefined;
  if (opts.allowPathPattern && trimmed.startsWith('/')) {
    let wsIdx = -1;
    for (let i = 0; i < trimmed.length; i++) {
      const code = trimmed.charCodeAt(i);
      if (code === 0x20 || code === 0x09) {
        wsIdx = i;
        break;
      }
    }
    if (wsIdx === -1) {
      return {
        ok: false,
        error: 'missing preference dictionary after path pattern in Content-Usage',
      };
    }
    path = trimmed.slice(0, wsIdx);
    dictSource = trimmed.slice(wsIdx).trim();
    if (dictSource.length === 0) {
      return {
        ok: false,
        error: 'missing preference dictionary after path pattern in Content-Usage',
      };
    }
  }

  const parsed = parseSfDictionary(dictSource);
  if (!parsed.ok) return parsed;

  const signals: Record<string, string> = {};
  let recognizedCount = 0;

  for (const { key, value } of parsed.members) {
    if (!CONTENT_USAGE_KEYS.has(key)) continue;
    if (value.kind === 'token' && CONTENT_USAGE_VALUES.has(value.value)) {
      signals[key] = value.value;
      recognizedCount++;
      continue;
    }
    if (value.kind === 'token') {
      return {
        ok: false,
        error: `invalid value "${value.value}" for ${key} (expected y or n)`,
      };
    }
    if (value.kind === 'boolean' && !value.explicit) {
      return {
        ok: false,
        error: `missing value for ${key} (expected y or n)`,
      };
    }
    return {
      ok: false,
      error: `invalid value for ${key} (expected token y or n)`,
    };
  }

  if (recognizedCount === 0) {
    return {
      ok: false,
      error: 'no recognized Content-Usage key (expected train-ai, ai-use, or search)',
    };
  }

  return path !== undefined ? { ok: true, signals, path } : { ok: true, signals };
}

/**
 * Parse a `robots.txt` body into RFC 9309 `User-agent:` groups and collect
 * all recognized AI crawler groups that define at least one rule directive.
 */
export function parseGranularAiBotRules(body: string): GranularAiBotRulesResult {
  const lines = stripRobotsLines(body);
  const matchedBots: string[] = [];
  const rulesByBot: Record<string, BotRuleSummary> = {};

  let currentAgents: string[] = [];
  let groupSeenRuleField = false;
  let groupHasQualifyingRule = false;
  let allow: string[] = [];
  let disallow: string[] = [];
  let contentSignals: string[] = [];
  let contentUsage: string[] = [];
  let crawlDelay: string[] = [];

  const flushGroup = (): void => {
    if (groupHasQualifyingRule && currentAgents.length > 0) {
      const seenInGroup = new Set<string>();
      for (const agent of currentAgents) {
        const canonical = CANONICAL_AI_BOT_BY_LOWER.get(agent.toLowerCase());
        if (!canonical || seenInGroup.has(canonical)) continue;
        seenInGroup.add(canonical);

        if (!rulesByBot[canonical]) {
          matchedBots.push(canonical);
          rulesByBot[canonical] = { allow: [], disallow: [] };
        }
        const entry = rulesByBot[canonical];
        entry.allow.push(...allow);
        entry.disallow.push(...disallow);
        if (contentSignals.length > 0) {
          entry.contentSignals = [...(entry.contentSignals ?? []), ...contentSignals];
        }
        if (contentUsage.length > 0) {
          entry.contentUsage = [...(entry.contentUsage ?? []), ...contentUsage];
        }
        if (crawlDelay.length > 0) {
          entry.crawlDelay = [...(entry.crawlDelay ?? []), ...crawlDelay];
        }
      }
    }
    currentAgents = [];
    groupSeenRuleField = false;
    groupHasQualifyingRule = false;
    allow = [];
    disallow = [];
    contentSignals = [];
    contentUsage = [];
    crawlDelay = [];
  };

  for (const line of lines) {
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    const field = line.slice(0, colonIdx).trim().toLowerCase();
    const value = line.slice(colonIdx + 1).trim();

    if (field === 'user-agent') {
      if (groupSeenRuleField) flushGroup();
      if (value.length > 0) currentAgents.push(value);
      continue;
    }

    if (currentAgents.length === 0) continue;

    if (field === 'disallow') {
      // An empty `Disallow:` line is a valid RFC 9309 allow-all directive.
      groupSeenRuleField = true;
      groupHasQualifyingRule = true;
      disallow.push(value);
    } else if (field === 'allow') {
      groupSeenRuleField = true;
      if (value.length > 0) {
        groupHasQualifyingRule = true;
        allow.push(value);
      }
    } else if (field === 'content-signal') {
      groupSeenRuleField = true;
      if (value.length > 0) {
        groupHasQualifyingRule = true;
        contentSignals.push(value);
      }
    } else if (field === 'content-usage') {
      groupSeenRuleField = true;
      if (value.length > 0) {
        groupHasQualifyingRule = true;
        contentUsage.push(value);
      }
    } else if (field === 'crawl-delay') {
      groupSeenRuleField = true;
      if (value.length > 0) {
        groupHasQualifyingRule = true;
        crawlDelay.push(value);
      }
    }
  }

  flushGroup();
  return { matchedBots, rulesByBot };
}

/**
 * Retrieve the entry/root page's `Content-Usage` HTTP header. Reuses the value
 * recorded by `runSite.ts` when available (zero extra requests), falling back
 * to a single HEAD request (retrying GET on 405 or 501) in standalone check runs.
 */
async function loadEntryContentUsage(ctx: SiteCheckContext): Promise<EntryContentUsageRecord> {
  const recorded = ctx.shared.get(ENTRY_CONTENT_USAGE_KEY) as EntryContentUsageRecord | undefined;
  if (recorded) return recorded;

  let fallbackReachable: EntryContentUsageRecord | undefined;
  for (const url of wellKnownCandidates(ctx, ['/'])) {
    try {
      let resp = await ctx.http.fetch(url, { method: 'HEAD' });
      if (resp.status === 405 || resp.status === 501) {
        try {
          resp = await ctx.http.fetch(url, { method: 'GET' });
        } catch {
          // Keep the HEAD response when the GET retry fails.
        }
      }
      const record: EntryContentUsageRecord = {
        reachable: true,
        headerValue: resp.headers.get('content-usage'),
        url: resp.url,
      };
      if (resp.status >= 200 && resp.status < 300) {
        return record;
      }
      if (!fallbackReachable) {
        fallbackReachable = record;
      }
    } catch {
      // Ignore network errors and try the next candidate.
    }
  }

  return fallbackReachable ?? { reachable: false, headerValue: null };
}

/**
 * Build a flat `signals` summary without silently overwriting colliding keys
 * across path-scoped directives or distinct surfaces (e.g. `search` declared in
 * both Content-Signal and Content-Usage). Non-colliding keys stay bare; colliding
 * keys are qualified with their path and/or source.
 */
function buildSummarySignals(declarations: ContentSignalDeclaration[]): Record<string, string> {
  const keySources = new Map<string, Set<ContentSignalSource>>();
  const keyCounts = new Map<string, number>();

  for (const decl of declarations) {
    for (const key of Object.keys(decl.signals)) {
      keyCounts.set(key, (keyCounts.get(key) ?? 0) + 1);
      let srcs = keySources.get(key);
      if (!srcs) {
        srcs = new Set();
        keySources.set(key, srcs);
      }
      srcs.add(decl.source);
    }
  }

  const out: Record<string, string> = {};
  for (const decl of declarations) {
    for (const [key, value] of Object.entries(decl.signals)) {
      const count = keyCounts.get(key) ?? 0;
      let targetKey: string;
      if (count <= 1) {
        targetKey = key;
      } else {
        const multipleSources = (keySources.get(key)?.size ?? 0) > 1;
        if (!multipleSources && decl.path) {
          targetKey = `${decl.path} ${key}`;
        } else {
          targetKey = decl.path ? `${decl.source}:${decl.path}:${key}` : `${decl.source}:${key}`;
        }
        if (Object.prototype.hasOwnProperty.call(out, targetKey)) {
          let suffix = 2;
          while (Object.prototype.hasOwnProperty.call(out, `${targetKey}#${suffix}`)) {
            suffix++;
          }
          targetKey = `${targetKey}#${suffix}`;
        }
      }
      out[targetKey] = value;
    }
  }
  return out;
}

function formatPassMessage(declarations: ContentSignalDeclaration[]): string {
  const bySource = new Map<ContentSignalSource, string[]>();
  for (const decl of declarations) {
    const pairs = Object.entries(decl.signals)
      .map(([k, v]) => `${k}=${v}`)
      .join(', ');
    const rendered = decl.path ? `${decl.path} ${pairs}` : pairs;
    const list = bySource.get(decl.source);
    if (list) {
      list.push(rendered);
    } else {
      bySource.set(decl.source, [rendered]);
    }
  }
  const parts: string[] = [];
  for (const [source, entries] of bySource) {
    parts.push(`${SOURCE_LABELS[source]} (${entries.join('; ')})`);
  }
  return `Declared via ${parts.join(', ')}`;
}

export const botPolicyContentSignals: SiteCheckSpec = {
  id: 'bot-policy.content-signals',
  scope: 'site',
  name: 'Site declares AI content usage preferences',
  group: GROUP,
  implementations: {
    '1.0.0': {
      version: '1.0.0',
      phase: 'after-pages',
      description:
        'Pass if robots.txt declares a valid Content-Signal or Content-Usage directive, or HTTP response headers declare a valid Content-Usage preference (policy-neutral); warn if a declaration is present but malformed; fail if none is declared.',
      run: async (ctx) => {
        const siteCtx = ctx as SiteCheckContext;
        const [robots, entry] = await Promise.all([
          loadRobotsTxt(siteCtx),
          loadEntryContentUsage(siteCtx),
        ]);

        const robotsReachable = Boolean(robots.reachable || robots.found);
        const httpReachable = entry.reachable;

        if (!robotsReachable && !httpReachable) {
          return {
            status: 'na',
            message: 'Neither /robots.txt nor entry page was reachable',
          };
        }

        const sources = new Set<ContentSignalSource>();
        const declarations: ContentSignalDeclaration[] = [];
        const malformed: string[] = [];

        if (robots.found && !looksLikeHtml(robots.body ?? '', robots.contentType)) {
          for (const line of stripRobotsLines(robots.body ?? '')) {
            const colonIdx = line.indexOf(':');
            if (colonIdx === -1) continue;
            const field = line.slice(0, colonIdx).trim().toLowerCase();
            const rawValue = line.slice(colonIdx + 1);

            if (field === 'content-signal') {
              const parsed = parseContentSignalValue(rawValue);
              if (parsed.ok) {
                sources.add('robots-txt:content-signal');
                declarations.push({
                  source: 'robots-txt:content-signal',
                  signals: parsed.signals,
                });
              } else {
                malformed.push(`Malformed Content-Signal in robots.txt: ${parsed.error}`);
              }
            } else if (field === 'content-usage') {
              const parsed = parseContentUsageValue(rawValue, { allowPathPattern: true });
              if (parsed.ok) {
                sources.add('robots-txt:content-usage');
                declarations.push(
                  parsed.path !== undefined
                    ? {
                        source: 'robots-txt:content-usage',
                        path: parsed.path,
                        signals: parsed.signals,
                      }
                    : {
                        source: 'robots-txt:content-usage',
                        signals: parsed.signals,
                      },
                );
              } else {
                malformed.push(`Malformed Content-Usage in robots.txt: ${parsed.error}`);
              }
            }
          }
        }

        if (entry.headerValue !== null) {
          const parsed = parseContentUsageValue(entry.headerValue, { allowPathPattern: false });
          if (parsed.ok) {
            sources.add('http:content-usage');
            declarations.push({
              source: 'http:content-usage',
              signals: parsed.signals,
            });
          } else {
            malformed.push(`Malformed Content-Usage HTTP header: ${parsed.error}`);
          }
        }

        const sourceList = [...sources];
        const signals = buildSummarySignals(declarations);

        if (malformed.length > 0) {
          const message =
            malformed.length === 1
              ? malformed[0]
              : `${malformed.length} malformed AI content preference declarations: ${malformed[0]}`;
          return {
            status: 'warn',
            message,
            details: {
              sources: sourceList,
              signals,
              declarations,
              malformed,
            },
          };
        }

        if (declarations.length > 0) {
          return {
            status: 'pass',
            message: formatPassMessage(declarations),
            details: {
              sources: sourceList,
              signals,
              declarations,
            },
          };
        }

        return {
          status: 'fail',
          message:
            'No Content-Signal or Content-Usage preference declared in robots.txt or HTTP headers',
          details: {
            sources: [],
            signals: {},
            declarations: [],
          },
        };
      },
    },
  },
};

export const botPolicyGranularAiBotRules: SiteCheckSpec = {
  id: 'bot-policy.granular-ai-bot-rules',
  scope: 'site',
  name: 'robots.txt defines explicit AI crawler rules',
  group: GROUP,
  implementations: {
    '1.0.0': {
      version: '1.0.0',
      description:
        'Pass if robots.txt defines explicit User-agent rules for at least one recognized AI crawler rather than relying solely on blanket User-agent: * rules (policy-neutral); fail if no named AI crawler rules exist; N/A if robots.txt is missing or returns HTML.',
      run: async (ctx) => {
        const r = await loadRobotsTxt(ctx as SiteCheckContext);
        if (!r.found) {
          return { status: 'na', message: 'robots.txt not present' };
        }
        if (looksLikeHtml(r.body ?? '', r.contentType)) {
          return {
            status: 'na',
            message: `${r.url} returned an HTML page, not a robots.txt file`,
          };
        }

        const { matchedBots, rulesByBot } = parseGranularAiBotRules(r.body ?? '');
        if (matchedBots.length > 0) {
          return {
            status: 'pass',
            message: `Explicit rules for: ${matchedBots.join(', ')}`,
            details: { matchedBots, rulesByBot },
          };
        }

        return {
          status: 'fail',
          message:
            'No explicit User-agent rules for named AI crawlers (only blanket or non-AI rules)',
          details: { matchedBots: [], rulesByBot: {} },
        };
      },
    },
  },
};

registerCheck(botPolicyContentSignals);
registerCheck(botPolicyGranularAiBotRules);

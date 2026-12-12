import { registerCheck } from '../../scorecard/registry';
import type { SiteCheckSpec } from '../../scorecard/types';

const GROUP = 'Discoverability';

/**
 * Spec placeholder ahead of the implementation PR (TJ-2236).
 *
 * Contract: inspect robots.txt (ignoring soft-200 HTML) for Cloudflare
 * Content-Signal directives and IETF AIPREF Content-Usage directives, plus
 * the audited entry/root HTTP response headers for IETF AIPREF Content-Usage.
 *
 * Policy-neutral: allowing or disallowing AI training both pass when
 * syntactically valid.
 *   - pass: valid Content-Signal or Content-Usage declaration with at least
 *           one recognized key and valid value, and no malformed declaration.
 *   - warn: a Content-Signal or Content-Usage directive/header is present
 *           but malformed or missing recognized keys/values.
 *   - fail: no Content-Signal or Content-Usage declaration on any inspected
 *           surface (including missing robots.txt with no HTTP header).
 *   - na:   no reachable response to inspect.
 *
 * Declared `phase: 'after-pages'` so the implementation PR can reuse the
 * entry/root response's Content-Usage header recorded during page fetch
 * without adding an extra HTTP request per scan.
 *
 * Returns `na` until detection ships in the follow-up implementation PR.
 */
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
        'Pass if robots.txt declares a valid Content-Signal or Content-Usage directive, or HTTP response headers declare a valid Content-Usage preference (policy-neutral); warn if a declaration is present but malformed; fail if none is declared. Spec placeholder: detection ships in the follow-up implementation PR.',
      run: async () => ({
        status: 'na',
        message: 'spec placeholder: detection ships in the impl PR',
      }),
    },
  },
};

/**
 * Spec placeholder ahead of the implementation PR (TJ-2236).
 *
 * Contract: inspect robots.txt (ignoring soft-200 HTML) for explicit RFC 9309
 * User-agent groups targeting recognized AI crawlers (such as GPTBot,
 * OAI-SearchBot, ChatGPT-User, ClaudeBot, Claude-SearchBot, PerplexityBot,
 * Google-Extended, CCBot) with at least one rule directive.
 *
 * Policy-neutral: explicit Allow and explicit Disallow rules both pass.
 *   - pass: at least one recognized AI crawler User-agent group with a rule.
 *   - fail: robots.txt exists (non-HTML) but has only blanket User-agent: *
 *           or non-AI bot rules.
 *   - na:   /robots.txt is missing, unreachable, or returns soft-200 HTML.
 *
 * Returns `na` until detection ships in the follow-up implementation PR.
 */
export const botPolicyGranularAiBotRules: SiteCheckSpec = {
  id: 'bot-policy.granular-ai-bot-rules',
  scope: 'site',
  name: 'robots.txt defines explicit AI crawler rules',
  group: GROUP,
  implementations: {
    '1.0.0': {
      version: '1.0.0',
      description:
        'Pass if robots.txt defines explicit User-agent rules for at least one recognized AI crawler rather than relying solely on blanket User-agent: * rules (policy-neutral); fail if no named AI crawler rules exist; N/A if robots.txt is missing or returns HTML. Spec placeholder: detection ships in the follow-up implementation PR.',
      run: async () => ({
        status: 'na',
        message: 'spec placeholder: detection ships in the impl PR',
      }),
    },
  },
};

registerCheck(botPolicyContentSignals);
registerCheck(botPolicyGranularAiBotRules);

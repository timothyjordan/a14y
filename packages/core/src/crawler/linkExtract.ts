import * as cheerio from 'cheerio';
import type { CheerioAPI } from 'cheerio';
import type { FetchedPage } from '../fetch/types';

/** Markdown-shaped pathname (`.md` / `.mdx`). */
const MARKDOWN_PATH_RE = /\.(md|mdx)(\?|$)/i;

function looksLikeMarkdown(page: FetchedPage): boolean {
  const ct = (page.headers.get('content-type') ?? '').toLowerCase();
  if (ct.startsWith('text/markdown')) return true;
  try {
    return MARKDOWN_PATH_RE.test(new URL(page.url).pathname);
  } catch {
    return false;
  }
}

/**
 * Strip inline code spans (`` `...` `` or `` ``...`` ``) from a single line in
 * strictly O(n) time so pathological backtick runs cannot trigger backtracking.
 */
function stripInlineCodeLine(line: string): string {
  if (!line.includes('`')) return line;
  const runs: Array<{ start: number; end: number; len: number }> = [];
  const byLen = new Map<number, number[]>();
  const n = line.length;
  let i = 0;
  while (i < n) {
    if (line.charCodeAt(i) === 96) {
      const start = i;
      while (i < n && line.charCodeAt(i) === 96) i++;
      const len = i - start;
      const runIdx = runs.length;
      runs.push({ start, end: i, len });
      let list = byLen.get(len);
      if (!list) {
        list = [];
        byLen.set(len, list);
      }
      list.push(runIdx);
    } else {
      i++;
    }
  }
  if (runs.length < 2) return line;

  const cursorByLen = new Map<number, number>();
  let out = '';
  let pos = 0;
  for (let r = 0; r < runs.length; r++) {
    const run = runs[r];
    const list = byLen.get(run.len)!;
    let c = cursorByLen.get(run.len) ?? 0;
    while (c < list.length && list[c] <= r) c++;
    cursorByLen.set(run.len, c);
    if (c < list.length) {
      const closeIdx = list[c];
      out += line.slice(pos, run.start);
      pos = runs[closeIdx].end;
      r = closeIdx;
    }
  }
  out += line.slice(pos);
  return out;
}

/**
 * Single-pass O(n) stripper for Markdown fenced code blocks (``` / ~~~) and
 * inline code spans (`...`). Tracks open fence character and length (`>= 3`)
 * line-by-line so unclosed fences never backtrack quadratically.
 */
function stripMarkdownExamples(body: string): string {
  const lines = body.split('\n');
  const kept: string[] = [];
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;

  for (const rawLine of lines) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    // Allow up to 3 leading spaces per CommonMark fenced code block rules.
    let i = 0;
    while (i < line.length && i < 3 && line.charCodeAt(i) === 32) i++;

    if (fenceChar === null) {
      const ch = line[i];
      if (ch === '`' || ch === '~') {
        let j = i;
        while (j < line.length && line[j] === ch) j++;
        const runLen = j - i;
        // Per CommonMark, backtick fence info strings cannot contain backticks.
        if (runLen >= 3 && (ch === '~' || line.indexOf('`', j) === -1)) {
          fenceChar = ch;
          fenceLen = runLen;
          continue;
        }
      }
      kept.push(stripInlineCodeLine(rawLine));
    } else {
      if (line[i] === fenceChar) {
        let j = i;
        while (j < line.length && line[j] === fenceChar) j++;
        if (j - i >= fenceLen) {
          let onlyWs = true;
          for (let k = j; k < line.length; k++) {
            const c = line.charCodeAt(k);
            if (c !== 32 && c !== 9) {
              onlyWs = false;
              break;
            }
          }
          if (onlyWs) {
            fenceChar = null;
            fenceLen = 0;
            continue;
          }
        }
      }
    }
  }

  return kept.join('\n');
}

/**
 * Pull every same-origin <a href> off a fetched page, normalizing relative
 * URLs and stripping URL fragments. Hosts must match the supplied origin
 * exactly so the crawler never wanders off-site.
 *
 * Anchors that appear *inside* example regions are skipped — they are
 * documentation, not navigation. Two shapes of "example" are detected:
 *
 *   1. Rendered HTML: <a> whose ancestor chain includes <pre>, <code>,
 *      <samp>, or <kbd>.
 *   2. Raw markdown: <a> tags that live inside fenced code blocks
 *      (```...``` or ~~~...~~~) or inline code spans (`...`). Cheerio
 *      doesn't model markdown fences, so when the response looks like
 *      markdown we strip those regions from a *copy* of the body before
 *      building a temporary Cheerio root for link discovery. The original
 *      page.$ / page.body are never mutated, so checks like
 *      code.language-tags continue to see the original document.
 */
export function extractSameOriginLinks(page: FetchedPage, origin: string): string[] {
  const out = new Set<string>();
  const originUrl = new URL(origin);

  let $: CheerioAPI;
  if (looksLikeMarkdown(page)) {
    $ = cheerio.load(stripMarkdownExamples(page.body));
  } else {
    $ = page.$;
  }

  $('a[href]').each((_, el) => {
    if ($(el).closest('pre, code, samp, kbd').length > 0) return;
    const raw = $(el).attr('href');
    if (!raw) return;
    let abs: URL;
    try {
      abs = new URL(raw, page.url);
    } catch {
      return;
    }
    if (abs.host !== originUrl.host) return;
    if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return;
    abs.hash = '';
    out.add(abs.toString());
  });
  return [...out];
}

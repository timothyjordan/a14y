#!/usr/bin/env node
// Post-processes TypeScript ESM output so it loads cleanly in native Node.js
// ESM (and bundlers like Vite/Astro/Rollup) with zero third-party dependencies:
//
//   1. Writes `<esmDir>/package.json` with `{ "type": "module" }` (and
//      `<cjsDir>/package.json` with `{ "type": "commonjs" }` when provided).
//   2. Walks every `.js` file under `<esmDir>` and rewrites relative ESM
//      specifiers (`import ... from`, `export ... from`, `import '...'`, and
//      dynamic `import('...')`):
//        - `.json` targets get a sibling `<file>.json.js` ESM wrapper
//          (`export default <json>;`) and the specifier is rewritten to
//          `<spec>.json.js`. This works across Node 18/20/22/24/26 and all
//          bundlers without relying on import-attribute syntax support.
//        - Extension-less specifiers are resolved to `<spec>.js` or
//          `<spec>/index.js` based on files on disk.
//
// Safe to run multiple times (idempotent).
//
// Usage: node scripts/fixup-esm.mjs <esmDir> [cjsDir]

import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'in',
  'of',
  'instanceof',
  'typeof',
  'void',
  'delete',
  'await',
  'yield',
  'new',
  'else',
  'do',
]);

const REGEX_PRECEDING_PUNCTS = new Set([
  '(',
  '[',
  '{',
  ',',
  ';',
  ':',
  '=',
  '!',
  '?',
  '&',
  '|',
  '^',
  '~',
  '+',
  '-',
  '*',
  '%',
  '<',
  '>',
]);

function isIdentStart(ch) {
  return (
    (ch >= 'a' && ch <= 'z') ||
    (ch >= 'A' && ch <= 'Z') ||
    ch === '_' ||
    ch === '$'
  );
}

function isIdentPart(ch) {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9');
}

function isFile(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isDirectory(dirPath) {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Tokenize JS source enough to reliably distinguish code tokens from comments,
 * string literals, template literals, and regex literals.
 */
function tokenize(source) {
  const tokens = [];
  const templateBraceDepths = [];
  let braceDepth = 0;
  let i = 0;
  const len = source.length;

  function prevToken() {
    return tokens.length > 0 ? tokens[tokens.length - 1] : null;
  }

  function canStartRegex() {
    const prev = prevToken();
    if (!prev) return true;
    if (prev.type === 'ident') return REGEX_PRECEDING_KEYWORDS.has(prev.value);
    if (prev.type === 'punct') return REGEX_PRECEDING_PUNCTS.has(prev.value);
    return false;
  }

  function scanTemplateChunk() {
    // Assumes `i` is positioned right after `` ` `` or closing `}` of `${...}`.
    while (i < len) {
      const ch = source[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '`') {
        i += 1;
        tokens.push({ type: 'template', value: '`', start: i - 1, end: i });
        return;
      }
      if (ch === '$' && source[i + 1] === '{') {
        i += 2;
        braceDepth += 1;
        templateBraceDepths.push(braceDepth);
        tokens.push({ type: 'punct', value: '{', start: i - 2, end: i });
        return;
      }
      i += 1;
    }
  }

  while (i < len) {
    const ch = source[i];

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f') {
      i += 1;
      continue;
    }

    // Single-line comment
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i += 1;
      continue;
    }

    // Multi-line comment
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i = Math.min(i + 2, len);
      continue;
    }

    // String literal
    if (ch === "'" || ch === '"') {
      const start = i;
      const quote = ch;
      i += 1;
      while (i < len) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      tokens.push({
        type: 'string',
        quote,
        value: source.slice(start + 1, i - 1),
        start,
        end: i,
      });
      continue;
    }

    // Template literal
    if (ch === '`') {
      i += 1;
      scanTemplateChunk();
      continue;
    }

    // Regex literal
    if (ch === '/' && canStartRegex()) {
      const start = i;
      i += 1;
      let inClass = false;
      while (i < len && source[i] !== '\n') {
        const rc = source[i];
        if (rc === '\\') {
          i += 2;
          continue;
        }
        if (rc === '[') {
          inClass = true;
        } else if (rc === ']') {
          inClass = false;
        } else if (rc === '/' && !inClass) {
          i += 1;
          while (i < len && isIdentStart(source[i])) i += 1;
          break;
        }
        i += 1;
      }
      tokens.push({ type: 'regex', value: source.slice(start, i), start, end: i });
      continue;
    }

    // Identifier / keyword
    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < len && isIdentPart(source[i])) i += 1;
      tokens.push({
        type: 'ident',
        value: source.slice(start, i),
        start,
        end: i,
      });
      continue;
    }

    // Numbers
    if (ch >= '0' && ch <= '9') {
      const start = i;
      i += 1;
      while (i < len && (isIdentPart(source[i]) || source[i] === '.')) i += 1;
      tokens.push({ type: 'number', value: source.slice(start, i), start, end: i });
      continue;
    }

    // Braces (track template `${...}` resumption)
    if (ch === '{') {
      braceDepth += 1;
      tokens.push({ type: 'punct', value: ch, start: i, end: i + 1 });
      i += 1;
      continue;
    }
    if (ch === '}') {
      if (
        templateBraceDepths.length > 0 &&
        templateBraceDepths[templateBraceDepths.length - 1] === braceDepth
      ) {
        templateBraceDepths.pop();
        braceDepth -= 1;
        i += 1;
        scanTemplateChunk();
        continue;
      }
      braceDepth = Math.max(0, braceDepth - 1);
      tokens.push({ type: 'punct', value: ch, start: i, end: i + 1 });
      i += 1;
      continue;
    }

    // Other punctuation
    tokens.push({ type: 'punct', value: ch, start: i, end: i + 1 });
    i += 1;
  }

  return tokens;
}

/**
 * Rewrite relative ESM specifiers inside a single JS source string.
 * `resolveFn(specifier)` returns the replacement specifier string.
 */
export function rewriteEsmSpecifiers(source, resolveFn) {
  const tokens = tokenize(source);
  const edits = [];

  for (let idx = 0; idx < tokens.length; idx += 1) {
    const tok = tokens[idx];
    if (tok.type !== 'ident') continue;

    const prev = idx > 0 ? tokens[idx - 1] : null;
    if (prev && prev.type === 'punct' && prev.value === '.') continue;

    let specToken = null;

    if (tok.value === 'from') {
      const next = tokens[idx + 1];
      if (next && next.type === 'string') {
        specToken = next;
      }
    } else if (tok.value === 'import') {
      const next = tokens[idx + 1];
      if (next && next.type === 'string') {
        // Side-effect import: import './foo';
        specToken = next;
      } else if (
        next &&
        next.type === 'punct' &&
        next.value === '(' &&
        tokens[idx + 2]?.type === 'string'
      ) {
        // Dynamic import: import('./foo')
        specToken = tokens[idx + 2];
      }
    }

    if (!specToken) continue;

    const nextSpec = resolveFn(specToken.value);
    if (nextSpec !== specToken.value) {
      edits.push({
        start: specToken.start,
        end: specToken.end,
        replacement: `${specToken.quote}${nextSpec}${specToken.quote}`,
      });
    }
  }

  if (edits.length === 0) return source;

  let out = '';
  let cursor = 0;
  for (const edit of edits) {
    out += source.slice(cursor, edit.start);
    out += edit.replacement;
    cursor = edit.end;
  }
  out += source.slice(cursor);
  return out;
}

function collectJsFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectJsFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out;
}

function emitJsonEsmWrapper(jsonPath, emittedJsonWrappers) {
  const wrapperPath = `${jsonPath}.js`;
  if (emittedJsonWrappers.has(wrapperPath)) return;

  const raw = readFileSync(jsonPath, 'utf8');
  const parsed = JSON.parse(raw);
  const serialized = JSON.stringify(parsed, null, 2)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  writeFileSync(wrapperPath, `export default ${serialized};\n`, 'utf8');
  emittedJsonWrappers.add(wrapperPath);
}

function resolveRelativeSpecifier(spec, filePath, emittedJsonWrappers) {
  const isRelative =
    spec === '.' ||
    spec === '..' ||
    spec.startsWith('./') ||
    spec.startsWith('../');
  if (!isRelative) return spec;

  const fileDir = dirname(filePath);

  if (spec.endsWith('.json')) {
    const jsonPath = resolve(fileDir, spec);
    if (!isFile(jsonPath)) {
      throw new Error(
        `[fixup-esm] Missing JSON target "${spec}" referenced by ${filePath}`,
      );
    }
    emitJsonEsmWrapper(jsonPath, emittedJsonWrappers);
    return `${spec}.js`;
  }

  if (
    spec.endsWith('.js') ||
    spec.endsWith('.mjs') ||
    spec.endsWith('.cjs') ||
    spec.endsWith('.node')
  ) {
    return spec;
  }

  const targetBase = resolve(fileDir, spec);
  if (isFile(`${targetBase}.js`)) {
    return `${spec}.js`;
  }
  if (isFile(join(targetBase, 'index.js'))) {
    const trimmed = spec.replace(/\/+$/, '');
    return `${trimmed}/index.js`;
  }

  throw new Error(
    `[fixup-esm] Could not resolve relative ESM specifier "${spec}" in ${filePath}`,
  );
}

export function fixupEsm(esmDir, cjsDir) {
  const absEsmDir = resolve(esmDir);
  if (!isDirectory(absEsmDir)) {
    throw new Error(`[fixup-esm] ESM directory does not exist: ${absEsmDir}`);
  }

  writeFileSync(
    join(absEsmDir, 'package.json'),
    '{\n  "type": "module"\n}\n',
    'utf8',
  );

  if (cjsDir) {
    const absCjsDir = resolve(cjsDir);
    if (!isDirectory(absCjsDir)) {
      throw new Error(`[fixup-esm] CJS directory does not exist: ${absCjsDir}`);
    }
    writeFileSync(
      join(absCjsDir, 'package.json'),
      '{\n  "type": "commonjs"\n}\n',
      'utf8',
    );
  }

  const emittedJsonWrappers = new Set();
  const jsFiles = collectJsFiles(absEsmDir);

  for (const filePath of jsFiles) {
    if (filePath.endsWith('.json.js')) continue;
    const original = readFileSync(filePath, 'utf8');
    const updated = rewriteEsmSpecifiers(original, (spec) =>
      resolveRelativeSpecifier(spec, filePath, emittedJsonWrappers),
    );
    if (updated !== original) {
      writeFileSync(filePath, updated, 'utf8');
    }
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  try {
    return realpathSync(process.argv[1]) === realpathSync(selfPath);
  } catch {
    return resolve(process.argv[1]) === selfPath;
  }
}

if (isMainModule()) {
  const [esmDir, cjsDir] = process.argv.slice(2);
  if (!esmDir) {
    console.error('Usage: node scripts/fixup-esm.mjs <esmDir> [cjsDir]');
    process.exit(1);
  }
  fixupEsm(esmDir, cjsDir);
}

// Tests for scripts/fixup-esm.mjs.
//
// Run with: node --test scripts/fixup-esm.test.mjs

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { fixupEsm, rewriteEsmSpecifiers } from './fixup-esm.mjs';

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'fixup-esm-test-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function withTempDirAsync(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'fixup-esm-test-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function appendJs(spec) {
  return spec.startsWith('.') && !spec.endsWith('.js') ? `${spec}.js` : spec;
}

describe('rewriteEsmSpecifiers', () => {
  test('rewrites static import, export-from, side-effect import, and dynamic import', () => {
    const src = [
      `import { a } from './alpha';`,
      `export { b } from "../beta";`,
      `export * from './gamma';`,
      `import './side-effect';`,
      `const lazy = () => import('./lazy');`,
      `import fs from 'node:fs';`,
    ].join('\n');

    const expected = [
      `import { a } from './alpha.js';`,
      `export { b } from "../beta.js";`,
      `export * from './gamma.js';`,
      `import './side-effect.js';`,
      `const lazy = () => import('./lazy.js');`,
      `import fs from 'node:fs';`,
    ].join('\n');

    assert.equal(rewriteEsmSpecifiers(src, appendJs), expected);
  });

  test('ignores regex literals containing quotes and fake import/from syntax', () => {
    const src = [
      `const r1 = /"from '.\\/fake1'"/;`,
      `const r2 = /'import ".\\/fake2"'/;`,
      `const r3 = /[/'"\`]/g;`,
      `const r4 = /'/;`,
      `const r5 = /"/;`,
      `function check(s) { return /'/.test(s); }`,
      `import real from './real';`,
    ].join('\n');

    const expected = [
      `const r1 = /"from '.\\/fake1'"/;`,
      `const r2 = /'import ".\\/fake2"'/;`,
      `const r3 = /[/'"\`]/g;`,
      `const r4 = /'/;`,
      `const r5 = /"/;`,
      `function check(s) { return /'/.test(s); }`,
      `import real from './real.js';`,
    ].join('\n');

    assert.equal(rewriteEsmSpecifiers(src, appendJs), expected);
  });

  test('handles template literals with ${} expressions and nested braces', () => {
    const src = [
      'const doc = `import x from \'./fake-in-template\';`;',
      'const mixed = `before ${await import(\'./real-dyn\')} from \'./fake-after-expr\'`;',
      'const nested = `a ${({ from: \'./not-spec\', m: await import(\'./nested-dyn\') }).m} import \'./fake-after-brace\'`;',
      'const deep = `outer ${`inner ${await import(\'./deep-dyn\')} from \'./fake-inner\'`} from \'./fake-outer\'`;',
      `import ok from './after-templates';`,
    ].join('\n');

    const expected = [
      'const doc = `import x from \'./fake-in-template\';`;',
      'const mixed = `before ${await import(\'./real-dyn.js\')} from \'./fake-after-expr\'`;',
      'const nested = `a ${({ from: \'./not-spec\', m: await import(\'./nested-dyn.js\') }).m} import \'./fake-after-brace\'`;',
      'const deep = `outer ${`inner ${await import(\'./deep-dyn.js\')} from \'./fake-inner\'`} from \'./fake-outer\'`;',
      `import ok from './after-templates.js';`,
    ].join('\n');

    assert.equal(rewriteEsmSpecifiers(src, appendJs), expected);
  });

  test('leaves import.meta untouched while rewriting adjacent imports', () => {
    const src = [
      `import { helper } from './helper';`,
      `const url = import.meta.url;`,
      `const resolved = import.meta.resolve('./not-rewritten');`,
      `export { helper, url, resolved };`,
    ].join('\n');

    const expected = [
      `import { helper } from './helper.js';`,
      `const url = import.meta.url;`,
      `const resolved = import.meta.resolve('./not-rewritten');`,
      `export { helper, url, resolved };`,
    ].join('\n');

    assert.equal(rewriteEsmSpecifiers(src, appendJs), expected);
  });

  test('ignores obj.from and obj.import property access and comments/strings', () => {
    const src = [
      `// import nope from './in-line-comment';`,
      `/* export * from './in-block-comment'; */`,
      `const msg = "import x from './in-string'";`,
      `const a = obj.import('./prop-import');`,
      `const b = obj.from('./prop-from');`,
      `const c = obj.from`,
      `'./asi-after-prop-from';`,
      `const map = { from: './obj-key', import: './obj-key-2' };`,
      `import real from './real';`,
    ].join('\n');

    const expected = [
      `// import nope from './in-line-comment';`,
      `/* export * from './in-block-comment'; */`,
      `const msg = "import x from './in-string'";`,
      `const a = obj.import('./prop-import');`,
      `const b = obj.from('./prop-from');`,
      `const c = obj.from`,
      `'./asi-after-prop-from';`,
      `const map = { from: './obj-key', import: './obj-key-2' };`,
      `import real from './real.js';`,
    ].join('\n');

    assert.equal(rewriteEsmSpecifiers(src, appendJs), expected);
  });
});

describe('fixupEsm', () => {
  test('rewrites directory indexes, emits .json wrappers, writes package markers, and loads in native ESM', async () => {
    await withTempDirAsync(async (dir) => {
      const esmDir = join(dir, 'esm');
      const cjsDir = join(dir, 'cjs');
      mkdirSync(join(esmDir, 'sub'), { recursive: true });
      mkdirSync(cjsDir, { recursive: true });

      writeFileSync(
        join(esmDir, 'data.json'),
        JSON.stringify({ name: 'fixture', sep: 'a\u2028b\u2029c' }),
        'utf8',
      );
      writeFileSync(
        join(esmDir, 'sub', 'index.js'),
        `export const subVal = 42;\n`,
        'utf8',
      );
      writeFileSync(
        join(esmDir, 'sub', 'child.js'),
        `export { subVal as fromParent } from '.';\n`,
        'utf8',
      );
      writeFileSync(
        join(esmDir, 'index.js'),
        [
          `import data from './data.json';`,
          `import { subVal } from './sub';`,
          `import { subVal as subSlash } from './sub/';`,
          `import { fromParent } from './sub/child';`,
          `export { data, subVal, subSlash, fromParent };`,
          '',
        ].join('\n'),
        'utf8',
      );

      fixupEsm(esmDir, cjsDir);

      // Module type markers
      assert.deepEqual(
        JSON.parse(readFileSync(join(esmDir, 'package.json'), 'utf8')),
        { type: 'module' },
      );
      assert.deepEqual(
        JSON.parse(readFileSync(join(cjsDir, 'package.json'), 'utf8')),
        { type: 'commonjs' },
      );

      // JSON ESM wrapper emitted with escaped U+2028 / U+2029
      const wrapperPath = join(esmDir, 'data.json.js');
      assert.equal(existsSync(wrapperPath), true);
      const wrapperContent = readFileSync(wrapperPath, 'utf8');
      assert.match(wrapperContent, /^export default \{/);
      assert.match(wrapperContent, /\\u2028/);
      assert.match(wrapperContent, /\\u2029/);

      // Rewritten specifiers
      const indexOut = readFileSync(join(esmDir, 'index.js'), 'utf8');
      assert.equal(
        indexOut,
        [
          `import data from './data.json.js';`,
          `import { subVal } from './sub/index.js';`,
          `import { subVal as subSlash } from './sub/index.js';`,
          `import { fromParent } from './sub/child.js';`,
          `export { data, subVal, subSlash, fromParent };`,
          '',
        ].join('\n'),
      );

      const childOut = readFileSync(join(esmDir, 'sub', 'child.js'), 'utf8');
      assert.equal(childOut, `export { subVal as fromParent } from './index.js';\n`);

      // Native Node ESM import succeeds end-to-end
      const mod = await import(pathToFileURL(join(esmDir, 'index.js')).href);
      assert.deepEqual(mod.data, { name: 'fixture', sep: 'a\u2028b\u2029c' });
      assert.equal(mod.subVal, 42);
      assert.equal(mod.subSlash, 42);
      assert.equal(mod.fromParent, 42);
    });
  });

  test('is idempotent across repeated runs', () => {
    withTempDir((dir) => {
      const esmDir = join(dir, 'esm');
      const cjsDir = join(dir, 'cjs');
      mkdirSync(join(esmDir, 'dir'), { recursive: true });
      mkdirSync(cjsDir, { recursive: true });

      writeFileSync(join(esmDir, 'cfg.json'), '{"ok":true}\n', 'utf8');
      writeFileSync(join(esmDir, 'dir', 'index.js'), 'export const n = 1;\n', 'utf8');
      writeFileSync(
        join(esmDir, 'index.js'),
        [
          `import cfg from './cfg.json';`,
          `import { n } from './dir';`,
          `export { cfg, n };`,
          '',
        ].join('\n'),
        'utf8',
      );

      fixupEsm(esmDir, cjsDir);

      const snapshotAfterFirst = {
        index: readFileSync(join(esmDir, 'index.js'), 'utf8'),
        wrapper: readFileSync(join(esmDir, 'cfg.json.js'), 'utf8'),
        esmPkg: readFileSync(join(esmDir, 'package.json'), 'utf8'),
        cjsPkg: readFileSync(join(cjsDir, 'package.json'), 'utf8'),
      };

      // Second run must be a no-op with byte-identical outputs
      fixupEsm(esmDir, cjsDir);

      assert.equal(
        readFileSync(join(esmDir, 'index.js'), 'utf8'),
        snapshotAfterFirst.index,
      );
      assert.equal(
        readFileSync(join(esmDir, 'cfg.json.js'), 'utf8'),
        snapshotAfterFirst.wrapper,
      );
      assert.equal(
        readFileSync(join(esmDir, 'package.json'), 'utf8'),
        snapshotAfterFirst.esmPkg,
      );
      assert.equal(
        readFileSync(join(cjsDir, 'package.json'), 'utf8'),
        snapshotAfterFirst.cjsPkg,
      );
    });
  });

  test('throws on an unresolved relative specifier or missing JSON target', () => {
    withTempDir((dir) => {
      const esmMissingJs = join(dir, 'missing-js');
      mkdirSync(esmMissingJs, { recursive: true });
      writeFileSync(
        join(esmMissingJs, 'index.js'),
        `import { ghost } from './does-not-exist';\n`,
        'utf8',
      );

      assert.throws(
        () => fixupEsm(esmMissingJs),
        /\[fixup-esm\] Could not resolve relative ESM specifier "\.\/does-not-exist"/,
      );

      const esmMissingJson = join(dir, 'missing-json');
      mkdirSync(esmMissingJson, { recursive: true });
      writeFileSync(
        join(esmMissingJson, 'index.js'),
        `import data from './missing.json';\n`,
        'utf8',
      );

      assert.throws(
        () => fixupEsm(esmMissingJson),
        /\[fixup-esm\] Missing JSON target "\.\/missing\.json"/,
      );
    });
  });

  test('runs CLI entrypoint when invoked through a symlinked path', () => {
    withTempDir((dir) => {
      const esmDir = join(dir, 'esm');
      const cjsDir = join(dir, 'cjs');
      mkdirSync(esmDir, { recursive: true });
      mkdirSync(cjsDir, { recursive: true });
      writeFileSync(join(esmDir, 'index.js'), 'export const ok = true;\n', 'utf8');

      const scriptReal = join(dirname(fileURLToPath(import.meta.url)), 'fixup-esm.mjs');
      const symlinkPath = join(dir, 'fixup-esm-link.mjs');
      symlinkSync(scriptReal, symlinkPath);

      execFileSync(process.execPath, [symlinkPath, esmDir, cjsDir], {
        stdio: 'pipe',
      });

      assert.deepEqual(
        JSON.parse(readFileSync(join(esmDir, 'package.json'), 'utf8')),
        { type: 'module' },
      );
      assert.deepEqual(
        JSON.parse(readFileSync(join(cjsDir, 'package.json'), 'utf8')),
        { type: 'commonjs' },
      );
    });
  });
});

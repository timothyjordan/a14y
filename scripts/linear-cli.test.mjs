import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const LINEAR_CLI = path.join(REPO_ROOT, '.agents', 'references', 'linear-cli.mjs');

function baseEnv(overrides = {}) {
  const clean = {
    PATH: process.env.PATH ?? '',
    NODE_NO_WARNINGS: '1',
  };
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== undefined && v !== null) {
      clean[k] = v;
    }
  }
  return clean;
}

async function runCli(args, { cwd = REPO_ROOT, env = {} } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [LINEAR_CLI, ...args], {
      cwd,
      env: baseEnv(env),
      encoding: 'utf8',
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return {
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? '',
    };
  }
}

async function startMockLinearServer(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const parsed = rawBody ? JSON.parse(rawBody) : null;
      const entry = {
        method: req.method,
        authorization: req.headers.authorization ?? null,
        body: parsed,
      };
      requests.push(entry);
      const responsePayload = handler
        ? handler(entry)
        : {
            data: {
              viewer: { id: 'user-1', name: 'Test User', email: 'test@example.com' },
            },
          };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(responsePayload));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const url = `http://127.0.0.1:${addr.port}/graphql`;

  return {
    url,
    requests,
    close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

test('linear-cli prints usage on --help and -h', async () => {
  for (const flag of ['--help', '-h']) {
    const res = await runCli([flag]);
    assert.equal(res.code, 0);
    assert.match(res.stdout, /Usage: linear <command> \[options\]/);
  }
});

test('linear-cli rejects unknown flags and missing flag values', async () => {
  const unknown = await runCli(['me', '--not-a-real-flag']);
  assert.notEqual(unknown.code, 0);
  assert.match(unknown.stderr, /Unknown flag: --not-a-real-flag/);

  const missingValue = await runCli(['issues', '--team']);
  assert.notEqual(missingValue.code, 0);
  assert.match(missingValue.stderr, /Missing value for flag --team\./);

  const missingMulti = await runCli(['issues', '--label']);
  assert.notEqual(missingMulti.code, 0);
  assert.match(missingMulti.stderr, /Missing value for flag --label\./);
});

test('linear-cli rejects conflicting auth-key sources', async () => {
  const twoFlags = await runCli(['auth-key', '--from-file', '/tmp/key', '--stdin']);
  assert.notEqual(twoFlags.code, 0);
  assert.match(twoFlags.stderr, /Usage: linear auth-key/);

  const flagAndPositional = await runCli(['auth-key', '--stdin', 'lin_api_example']);
  assert.notEqual(flagAndPositional.code, 0);
  assert.match(flagAndPositional.stderr, /Usage: linear auth-key/);
});

test('linear-cli collects repeatable --label flags and supports -- passthrough', async () => {
  const mock = await startMockLinearServer((req) => {
    const query = req.body?.query ?? '';
    if (query.includes('query IssueLabels')) {
      return {
        data: {
          issueLabels: {
            nodes: [
              { id: 'lbl-1', name: 'Bug', team: null },
              { id: 'lbl-2', name: 'Urgent', team: null },
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      };
    }
    if (query.includes('query Issues')) {
      return { data: { issues: { nodes: [] } } };
    }
    return { data: { ok: true } };
  });

  try {
    const env = {
      LINEAR_CLI_API_URL: mock.url,
      LINEAR_CLI_API_KEY: 'test-key-flags',
    };

    const listRes = await runCli(
      ['issues', '--label', 'Bug', '--label=Urgent', '--json'],
      { env },
    );
    assert.equal(listRes.code, 0, listRes.stderr);
    const listReq = mock.requests.find((r) => r.body?.query?.includes('query Issues'));
    assert.ok(listReq, 'expected Issues GraphQL request');
    assert.deepEqual(listReq.body.variables.filter.labels, {
      some: { id: { in: ['lbl-1', 'lbl-2'] } },
    });

    const conflictUpdate = await runCli(
      ['update', 'TJ-1', '--label', 'Bug', '--add-label', 'Docs'],
      { env },
    );
    assert.notEqual(conflictUpdate.code, 0);
    assert.match(conflictUpdate.stderr, /Cannot combine --label and --add-label/);

    const passthroughRes = await runCli(
      ['graphql', '--', '--not-a-flag'],
      { env },
    );
    assert.equal(passthroughRes.code, 0, passthroughRes.stderr);
    const lastReq = mock.requests[mock.requests.length - 1];
    assert.equal(lastReq.body.query, '--not-a-flag');
  } finally {
    await mock.close();
  }
});

test('linear-cli resolves API keys in documented precedence order and skips git-tracked cwd key files', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'a14y-linear-cli-test-'));
  const homeDir = path.join(tmpRoot, 'home');
  const appDataDir = path.join(tmpRoot, 'appdata');
  const workDir = path.join(tmpRoot, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(appDataDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });

  const explicitFile = path.join(tmpRoot, 'explicit-key.txt');
  const tokenFile = path.join(appDataDir, 'linear-token');
  const homeKeyFile = path.join(homeDir, 'linear-key.txt');
  const cwdKeyFile = path.join(workDir, 'linear-key.txt');

  fs.writeFileSync(explicitFile, 'key-from-cli-file\n');
  fs.writeFileSync(tokenFile, 'key-from-saved-token\n');
  fs.writeFileSync(homeKeyFile, 'key-from-home-file\n');
  fs.writeFileSync(cwdKeyFile, 'key-from-cwd-file\n');

  const mock = await startMockLinearServer();

  try {
    const common = {
      HOME: homeDir,
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      LINEAR_CLI_API_URL: mock.url,
    };

    // 1. LINEAR_CLI_API_KEY beats all lower sources
    let res = await runCli(['me', '--json'], {
      cwd: workDir,
      env: {
        ...common,
        LINEAR_CLI_API_KEY: 'key-from-cli-env',
        LINEAR_CLI_API_KEY_FILE: explicitFile,
        LINEAR_API_KEY: 'key-from-legacy-env',
      },
    });
    assert.equal(res.code, 0, res.stderr);
    assert.equal(mock.requests.at(-1).authorization, 'key-from-cli-env');

    // 2. LINEAR_CLI_API_KEY_FILE beats saved token and lower sources
    res = await runCli(['me', '--json'], {
      cwd: workDir,
      env: {
        ...common,
        LINEAR_CLI_API_KEY_FILE: explicitFile,
        LINEAR_API_KEY: 'key-from-legacy-env',
      },
    });
    assert.equal(res.code, 0, res.stderr);
    assert.equal(mock.requests.at(-1).authorization, 'key-from-cli-file');

    // 3. Saved <APP_DATA_DIR>/linear-token beats home/cwd/legacy sources
    res = await runCli(['me', '--json'], {
      cwd: workDir,
      env: { ...common, LINEAR_API_KEY: 'key-from-legacy-env' },
    });
    assert.equal(res.code, 0, res.stderr);
    assert.equal(mock.requests.at(-1).authorization, 'key-from-saved-token');

    // 4. Home key file beats cwd and legacy env
    fs.unlinkSync(tokenFile);
    res = await runCli(['me', '--json'], {
      cwd: workDir,
      env: { ...common, LINEAR_API_KEY: 'key-from-legacy-env' },
    });
    assert.equal(res.code, 0, res.stderr);
    assert.equal(mock.requests.at(-1).authorization, 'key-from-home-file');

    // 5. Untracked cwd key file beats legacy env
    fs.unlinkSync(homeKeyFile);
    res = await runCli(['me', '--json'], {
      cwd: workDir,
      env: { ...common, LINEAR_API_KEY: 'key-from-legacy-env' },
    });
    assert.equal(res.code, 0, res.stderr);
    assert.equal(mock.requests.at(-1).authorization, 'key-from-cwd-file');

    // 6. Git-tracked cwd key file is ignored with warning and falls back to LINEAR_API_KEY
    const gitEnv = baseEnv({ HOME: homeDir });
    execFileSync('git', ['init', '-q'], { cwd: workDir, env: gitEnv });
    execFileSync('git', ['add', 'linear-key.txt'], { cwd: workDir, env: gitEnv });
    res = await runCli(['me', '--json'], {
      cwd: workDir,
      env: { ...common, LINEAR_API_KEY: 'key-from-legacy-env' },
    });
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stderr, /Ignoring git-tracked key file/);
    assert.equal(mock.requests.at(-1).authorization, 'key-from-legacy-env');
  } finally {
    await mock.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

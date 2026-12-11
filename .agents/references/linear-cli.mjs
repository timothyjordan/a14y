#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const DEFAULT_API_URL = 'https://api.linear.app/graphql';
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const BOOLEAN_FLAGS = new Set(['json', 'help', 'stdin']);
const MULTI_VALUE_FLAGS = new Set(['label', 'add-label']);
const VALUE_FLAGS = new Set([
  'team',
  'project',
  'state',
  'assignee',
  'limit',
  'title',
  'description',
  'description-file',
  'priority',
  'parent',
  'from-file',
]);

function printUsage() {
  const lines = [
    'Usage: linear <command> [options]',
    '',
    'Commands:',
    '  auth-key --from-file <path>                  Read key from file, verify, and save linear-token (0600)',
    '  auth-key --stdin (or auth-key -)             Read key from stdin, verify, and save linear-token (0600)',
    '  auth-key                                     Prompt interactively (no echo on TTY) and save linear-token (0600)',
    '  auth-key <YOUR_LINEAR_API_KEY>               Verify key and save linear-token (0600; legacy fallback)',
    '  me | whoami [--json]                         Show authenticated Linear user',
    '  teams [--json]                               List workspace teams',
    '  projects [--json]                            List workspace projects',
    '  states [--team <KEY>] [--json]               List workflow states',
    '  labels [--team <KEY>] [--json]               List issue labels',
    '  issues | list [filters] [--json]             List issues (--project, --team, --state, --assignee, --label, --limit)',
    '  view <ISSUE-ID> [--json]                     View full issue details and comments',
    '  create --title <text> [options] [--json]     Create an issue (defaults: --state Todo, --assignee me; supports --label)',
    '  state <ISSUE-ID> "<state-name>" [--json]     Transition issue state on its team',
    '  update <ISSUE-ID> [options] [--json]         Update issue fields (supports --label, --add-label)',
    '  comment <ISSUE-ID> "<text>" [--json]         Add a comment to an issue',
    '  graphql "<query>" [\'{"var":"val"}\']          Execute raw GraphQL query or mutation',
    '',
    'Assignee values (--assignee):',
    '  me, none, email address, display name, or user UUID',
    '',
    'API key resolution order:',
    '  1. LINEAR_CLI_API_KEY environment variable',
    '  2. LINEAR_CLI_API_KEY_FILE environment variable (path to a key file)',
    '  3. <APP_DATA_DIR>/linear-token (saved by linear auth-key)',
    '  4. Mounted or staged key files: ~/upload/linear-key.txt, ~/upload/.linear-key,',
    '     ~/linear-key.txt, ~/.linear-key, ./linear-key.txt, ./.linear-key',
    '  5. LINEAR_API_KEY / LINEAR_API_KEY_FILE (legacy fallback)',
    '',
    'Endpoint override:',
    '  LINEAR_CLI_API_URL (default: https://api.linear.app/graphql; LINEAR_API_URL is ignored)',
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

function parseCliArgs(argv) {
  const flags = {};
  const positionals = [];
  let passthrough = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (passthrough) {
      positionals.push(token);
      continue;
    }
    if (token === '--') {
      passthrough = true;
      continue;
    }
    if (token === '-h') {
      flags.help = true;
      continue;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      const rawName = eqIdx === -1 ? token.slice(2) : token.slice(2, eqIdx);
      const inlineValue = eqIdx === -1 ? undefined : token.slice(eqIdx + 1);

      if (BOOLEAN_FLAGS.has(rawName)) {
        flags[rawName] =
          inlineValue === undefined ? true : inlineValue !== 'false';
        continue;
      }
      if (MULTI_VALUE_FLAGS.has(rawName)) {
        let val;
        if (inlineValue !== undefined) {
          val = inlineValue;
        } else {
          if (i + 1 >= argv.length) {
            throw new Error(`Missing value for flag --${rawName}.`);
          }
          i += 1;
          val = argv[i];
        }
        if (!Array.isArray(flags[rawName])) {
          flags[rawName] = [];
        }
        flags[rawName].push(val);
        continue;
      }
      if (VALUE_FLAGS.has(rawName)) {
        if (inlineValue !== undefined) {
          flags[rawName] = inlineValue;
        } else {
          if (i + 1 >= argv.length) {
            throw new Error(`Missing value for flag --${rawName}.`);
          }
          i += 1;
          flags[rawName] = argv[i];
        }
        continue;
      }
      throw new Error(`Unknown flag: --${rawName}`);
    }
    positionals.push(token);
  }

  return { flags, positionals };
}

function resolveEnvPaths() {
  const apiUrl =
    (process.env.LINEAR_CLI_API_URL || '').trim() || DEFAULT_API_URL;
  const appDataDir =
    (process.env.ANTIGRAVITY_APP_DATA_DIR || '').trim() ||
    path.join(os.homedir(), '.gemini', 'jetski');
  const tokenPath = path.join(appDataDir, 'linear-token');
  return { apiUrl, appDataDir, tokenPath };
}

function readExplicitKeyFile(envVarName, filePath) {
  let fileKey;
  try {
    fileKey = fs.readFileSync(filePath, 'utf8').trim();
  } catch (err) {
    throw new Error(
      `Unable to read ${envVarName} (${filePath}): ${err.message}`,
    );
  }
  if (fileKey.length === 0) {
    throw new Error(`${envVarName} (${filePath}) is empty.`);
  }
  return fileKey;
}

function readOptionalKeyFile(filePath, { ignoreNonFile = false } = {}) {
  try {
    const fileKey = fs.readFileSync(filePath, 'utf8').trim();
    return fileKey.length > 0 ? fileKey : null;
  } catch (err) {
    if (
      !err ||
      err.code === 'ENOENT' ||
      (ignoreNonFile && (err.code === 'ENOTDIR' || err.code === 'EISDIR'))
    ) {
      return null;
    }
    throw new Error(`Unable to read ${filePath}: ${err.message}`);
  }
}

function isGitTrackedFile(filePath, cwd) {
  try {
    execFileSync('git', ['ls-files', '--error-unmatch', '--', filePath], {
      cwd,
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

function resolveApiKey(tokenPath) {
  const cliEnvKey = (process.env.LINEAR_CLI_API_KEY || '').trim();
  if (cliEnvKey.length > 0) {
    return cliEnvKey;
  }

  const cliKeyFileEnv = (process.env.LINEAR_CLI_API_KEY_FILE || '').trim();
  if (cliKeyFileEnv.length > 0) {
    return readExplicitKeyFile('LINEAR_CLI_API_KEY_FILE', cliKeyFileEnv);
  }

  const savedToken = readOptionalKeyFile(tokenPath);
  if (savedToken !== null) {
    return savedToken;
  }

  const homeDir = os.homedir();
  const cwd = process.cwd();
  const homeCandidates = [
    path.join(homeDir, 'upload', 'linear-key.txt'),
    path.join(homeDir, 'upload', '.linear-key'),
    path.join(homeDir, 'linear-key.txt'),
    path.join(homeDir, '.linear-key'),
  ];

  for (const candidatePath of homeCandidates) {
    const candidateKey = readOptionalKeyFile(candidatePath, {
      ignoreNonFile: true,
    });
    if (candidateKey !== null) {
      return candidateKey;
    }
  }

  const cwdCandidates = [
    path.join(cwd, 'linear-key.txt'),
    path.join(cwd, '.linear-key'),
  ];

  for (const candidatePath of cwdCandidates) {
    const candidateKey = readOptionalKeyFile(candidatePath, {
      ignoreNonFile: true,
    });
    if (candidateKey !== null) {
      if (isGitTrackedFile(candidatePath, cwd)) {
        process.stderr.write(
          `Ignoring git-tracked key file ${candidatePath} (Linear key files must not be tracked in git).\n`,
        );
        continue;
      }
      return candidateKey;
    }
  }

  const legacyEnvKey = (process.env.LINEAR_API_KEY || '').trim();
  if (legacyEnvKey.length > 0) {
    return legacyEnvKey;
  }

  const legacyKeyFileEnv = (process.env.LINEAR_API_KEY_FILE || '').trim();
  if (legacyKeyFileEnv.length > 0) {
    return readExplicitKeyFile('LINEAR_API_KEY_FILE', legacyKeyFileEnv);
  }

  throw new Error(
    'No Linear API key found. Set LINEAR_CLI_API_KEY or LINEAR_CLI_API_KEY_FILE, mount linear-key.txt or .linear-key (in ~/upload/, ~/, or the current directory), or run: linear auth-key --from-file <path>',
  );
}

async function graphqlRequest({ apiUrl, apiKey, query, variables }) {
  const requestBody =
    variables !== undefined ? { query, variables } : { query };

  let res;
  try {
    res = await fetch(apiUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: apiKey,
      },
      body: JSON.stringify(requestBody),
    });
  } catch (err) {
    const causeMsg = err?.cause?.message ? ` (${err.cause.message})` : '';
    throw new Error(`Linear network error: ${err.message}${causeMsg}`);
  }

  const rawText = await res.text();
  let payload = null;
  try {
    payload = JSON.parse(rawText);
  } catch {
    payload = null;
  }

  if (Array.isArray(payload?.errors) && payload.errors.length > 0) {
    const messages = payload.errors
      .map((entry) => entry?.message || JSON.stringify(entry))
      .join('; ');
    throw new Error(`Linear GraphQL error: ${messages}`);
  }

  if (!res.ok) {
    throw new Error(
      `Linear HTTP ${res.status} ${res.statusText}: ${rawText.slice(0, 300)}`,
    );
  }

  if (!payload || typeof payload !== 'object') {
    throw new Error('Linear API returned an invalid JSON payload.');
  }

  return payload;
}

async function fetchViewer(ctx) {
  const payload = await graphqlRequest({
    ...ctx,
    query: 'query Viewer { viewer { id name email } }',
  });
  if (!payload.data?.viewer) {
    throw new Error('Linear viewer query returned empty viewer.');
  }
  return payload.data.viewer;
}

async function fetchTeams(ctx) {
  const payload = await graphqlRequest({
    ...ctx,
    query: 'query Teams { teams(first: 250) { nodes { id key name } } }',
  });
  return payload.data?.teams?.nodes ?? [];
}

async function fetchProjects(ctx) {
  const MAX_PAGES = 20;
  const allProjects = [];
  let after = null;

  for (let page = 0; page < MAX_PAGES; page += 1) {
    const variables = after ? { first: 50, after } : { first: 50 };
    const payload = await graphqlRequest({
      ...ctx,
      query: `query Projects($first: Int!, $after: String) {
        projects(first: $first, after: $after) {
          nodes {
            id
            name
            state
            slugId
            teams(first: 10) {
              nodes {
                id
                key
                name
              }
            }
          }
          pageInfo {
            hasNextPage
            endCursor
          }
        }
      }`,
      variables,
    });
    const connection = payload.data?.projects;
    const nodes = connection?.nodes ?? [];
    allProjects.push(...nodes);
    const pageInfo = connection?.pageInfo;
    if (!pageInfo?.hasNextPage || !pageInfo?.endCursor) {
      break;
    }
    after = pageInfo.endCursor;
  }

  return allProjects;
}

async function fetchWorkflowStates(ctx, teamId = null) {
  const filter = teamId ? { team: { id: { eq: teamId } } } : undefined;
  const payload = await graphqlRequest({
    ...ctx,
    query: `query WorkflowStates($filter: WorkflowStateFilter) {
      workflowStates(first: 250, filter: $filter) {
        nodes {
          id
          name
          type
          team {
            id
            key
            name
          }
        }
      }
    }`,
    variables: filter ? { filter } : undefined,
  });
  return payload.data?.workflowStates?.nodes ?? [];
}

async function resolveTeam(ctx, teamRef) {
  const target = teamRef.trim().toLowerCase();
  const teams = await fetchTeams(ctx);
  const match = teams.find(
    (t) =>
      t.key?.toLowerCase() === target ||
      t.id?.toLowerCase() === target ||
      t.name?.toLowerCase() === target,
  );
  if (!match) {
    const available = teams.map((t) => t.key).join(', ') || 'none';
    throw new Error(`Team "${teamRef}" not found. Available teams: ${available}`);
  }
  return match;
}

async function resolveProject(ctx, projectRef) {
  const target = projectRef.trim().toLowerCase();
  const projects = await fetchProjects(ctx);
  const match = projects.find(
    (p) =>
      p.id?.toLowerCase() === target ||
      p.slugId?.toLowerCase() === target ||
      p.name?.toLowerCase() === target,
  );
  if (!match) {
    const available = projects.map((p) => p.name).join(', ') || 'none';
    throw new Error(
      `Project "${projectRef}" not found. Available projects: ${available}`,
    );
  }
  return match;
}

async function resolveStateOnTeam(ctx, teamId, stateName, preloadedStates = null) {
  let teamStates = Array.isArray(preloadedStates) ? preloadedStates : null;
  if (!teamStates || teamStates.length === 0) {
    teamStates = await fetchWorkflowStates(ctx, teamId);
  }
  const target = stateName.trim().toLowerCase();
  const match = teamStates.find((s) => s.name?.trim().toLowerCase() === target);
  if (!match) {
    const available = teamStates.map((s) => s.name).join(', ') || 'none';
    throw new Error(
      `Workflow state "${stateName}" not found on team ${teamId}. Available states: ${available}`,
    );
  }
  return match;
}

async function fetchUsers(ctx) {
  const MAX_PAGES = 20;
  const allUsers = [];
  let after = null;

  for (let page = 0; page < MAX_PAGES; page += 1) {
    const variables = after ? { first: 250, after } : { first: 250 };
    const payload = await graphqlRequest({
      ...ctx,
      query: `query Users($first: Int!, $after: String) {
        users(first: $first, after: $after) {
          nodes {
            id
            name
            displayName
            email
          }
          pageInfo {
            hasNextPage
            endCursor
          }
        }
      }`,
      variables,
    });
    const connection = payload.data?.users;
    const nodes = connection?.nodes ?? [];
    allUsers.push(...nodes);
    const pageInfo = connection?.pageInfo;
    if (!pageInfo?.hasNextPage || !pageInfo?.endCursor) {
      break;
    }
    after = pageInfo.endCursor;
  }

  return allUsers;
}

async function resolveAssigneeId(ctx, assigneeRef, { allowNullForNone = false } = {}) {
  const trimmed = String(assigneeRef ?? '').trim();
  if (!trimmed) {
    throw new Error('Invalid --assignee: value cannot be empty.');
  }
  const lower = trimmed.toLowerCase();
  if (lower === 'none') {
    return allowNullForNone ? null : undefined;
  }
  if (lower === 'me') {
    const viewer = await fetchViewer(ctx);
    return viewer.id;
  }
  if (UUID_RE.test(trimmed)) {
    return trimmed;
  }

  const users = await fetchUsers(ctx);
  const emailMatches = users.filter(
    (u) => u.email?.trim().toLowerCase() === lower,
  );
  const matches =
    emailMatches.length > 0
      ? emailMatches
      : users.filter(
          (u) =>
            u.name?.trim().toLowerCase() === lower ||
            u.displayName?.trim().toLowerCase() === lower,
        );

  if (matches.length === 1) {
    return matches[0].id;
  }
  if (matches.length > 1) {
    const candidates = matches
      .map((u) => {
        const label = u.name || u.displayName || u.id;
        return u.email ? `${label} <${u.email}>` : label;
      })
      .join(', ');
    throw new Error(
      `Multiple Linear users match "${trimmed}": ${candidates}. Pass an email address or user UUID instead.`,
    );
  }
  throw new Error(`No Linear user found matching "${trimmed}".`);
}

function parsePriority(rawPriority) {
  const num = Number(rawPriority);
  if (!Number.isInteger(num) || num < 0 || num > 4) {
    throw new Error(
      `Invalid --priority "${rawPriority}". Expected an integer from 0 to 4.`,
    );
  }
  return num;
}

function readDescriptionFlag(flags) {
  if (
    flags.description !== undefined &&
    flags['description-file'] !== undefined
  ) {
    throw new Error(
      'Specify either --description or --description-file, not both.',
    );
  }
  if (flags['description-file'] !== undefined) {
    return fs.readFileSync(flags['description-file'], 'utf8');
  }
  if (flags.description !== undefined) {
    return flags.description;
  }
  return undefined;
}

function parseLabelArgs(rawValues) {
  const list = Array.isArray(rawValues) ? rawValues : [rawValues];
  const seen = new Set();
  const tokens = [];
  for (const item of list) {
    for (const part of String(item ?? '').split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        tokens.push(trimmed);
      }
    }
  }
  return tokens;
}

function normalizeTeamIdSet(teamIds) {
  if (!teamIds) return null;
  const arr = Array.isArray(teamIds) ? teamIds : [teamIds];
  const filtered = arr.filter(Boolean);
  return filtered.length > 0 ? new Set(filtered) : null;
}

async function fetchLabels(ctx, teamIds = null) {
  const MAX_PAGES = 20;
  const allLabels = [];
  let after = null;

  for (let page = 0; page < MAX_PAGES; page += 1) {
    const variables = after ? { first: 250, after } : { first: 250 };
    const payload = await graphqlRequest({
      ...ctx,
      query: `query IssueLabels($first: Int!, $after: String) {
        issueLabels(first: $first, after: $after) {
          nodes {
            id
            name
            team {
              id
              key
              name
            }
          }
          pageInfo {
            hasNextPage
            endCursor
          }
        }
      }`,
      variables,
    });
    const connection = payload.data?.issueLabels;
    const nodes = connection?.nodes ?? [];
    allLabels.push(...nodes);
    const pageInfo = connection?.pageInfo;
    if (!pageInfo?.hasNextPage || !pageInfo?.endCursor) {
      break;
    }
    after = pageInfo.endCursor;
  }

  const teamIdSet = normalizeTeamIdSet(teamIds);
  if (!teamIdSet) {
    return allLabels;
  }
  return allLabels.filter(
    (label) => !label.team || teamIdSet.has(label.team.id),
  );
}

async function resolveLabelIds(
  ctx,
  teamIds,
  rawValues,
  { matchAll = false } = {},
) {
  const tokens = parseLabelArgs(rawValues);
  if (tokens.length === 0) {
    throw new Error('Expected at least one non-empty label name or ID.');
  }
  const availableLabels = await fetchLabels(ctx, teamIds);
  const resolved = [];
  const seenIds = new Set();

  for (const token of tokens) {
    const target = token.toLowerCase();
    const matches = availableLabels.filter(
      (label) =>
        label.id?.toLowerCase() === target ||
        label.name?.trim().toLowerCase() === target,
    );
    if (matches.length === 0) {
      const available =
        availableLabels.map((label) => label.name).join(', ') || 'none';
      throw new Error(
        `Label "${token}" not found. Available labels: ${available}`,
      );
    }
    const chosen = matchAll ? matches : [matches[0]];
    for (const match of chosen) {
      if (!seenIds.has(match.id)) {
        seenIds.add(match.id);
        resolved.push(match.id);
      }
    }
  }

  return resolved;
}

async function resolveIssueWithTeam(ctx, issueRef) {
  const payload = await graphqlRequest({
    ...ctx,
    query: `query IssueWithTeam($id: String!) {
      issue(id: $id) {
        id
        identifier
        title
        team {
          id
          key
          name
          states(first: 100) {
            nodes {
              id
              name
              type
            }
          }
        }
      }
    }`,
    variables: { id: issueRef },
  });
  const issue = payload.data?.issue;
  if (!issue) {
    throw new Error(`Issue not found: ${issueRef}`);
  }
  return issue;
}

function writeJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function promptSecretFromTty(promptText) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    const canRaw = typeof stdin.setRawMode === 'function';
    const wasRaw = Boolean(stdin.isRaw);
    let value = '';

    const cleanup = () => {
      stdin.removeListener('data', onData);
      if (canRaw) {
        try {
          stdin.setRawMode(wasRaw);
        } catch {
          // Ignore terminal raw-mode restore failures.
        }
      }
      stdin.pause();
      process.stderr.write('\n');
    };

    const onData = (chunk) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      for (const ch of text) {
        if (ch === '\u0003') {
          cleanup();
          reject(new Error('Aborted.'));
          return;
        }
        if (ch === '\r' || ch === '\n' || ch === '\u0004') {
          cleanup();
          resolve(value.trim());
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          value = value.slice(0, -1);
          continue;
        }
        if (ch >= ' ') {
          value += ch;
        }
      }
    };

    process.stderr.write(promptText);
    if (canRaw) {
      stdin.setRawMode(true);
    }
    stdin.setEncoding('utf8');
    stdin.resume();
    stdin.on('data', onData);
  });
}

const AUTH_KEY_USAGE =
  'Usage: linear auth-key [--from-file <path> | --stdin | <YOUR_LINEAR_API_KEY>] (or auth-key -)';

async function run() {
  const { flags, positionals } = parseCliArgs(process.argv.slice(2));
  const command = positionals[0];

  if (flags.help || !command || command === 'help') {
    printUsage();
    return;
  }

  const { apiUrl, appDataDir, tokenPath } = resolveEnvPaths();

  if (command === 'auth-key') {
    const fromFile = flags['from-file'];
    const useFlagStdin = Boolean(flags.stdin);
    const positionalArg = positionals[1];
    const useDashStdin = positionalArg === '-';
    const literalPositionalKey =
      positionalArg !== undefined && !useDashStdin ? positionalArg : undefined;
    const sourceCount =
      (fromFile !== undefined ? 1 : 0) +
      (useFlagStdin ? 1 : 0) +
      (useDashStdin ? 1 : 0) +
      (literalPositionalKey !== undefined ? 1 : 0);

    if (sourceCount > 1 || positionals.length > 2) {
      throw new Error(AUTH_KEY_USAGE);
    }

    let rawKey = '';
    if (fromFile !== undefined) {
      const keyPath = fromFile.trim();
      if (!keyPath) {
        throw new Error('Flag --from-file requires a non-empty file path.');
      }
      try {
        rawKey = fs.readFileSync(keyPath, 'utf8').trim();
      } catch (err) {
        throw new Error(`Unable to read key file ${keyPath}: ${err.message}`);
      }
      if (!rawKey) {
        throw new Error(`Key file ${keyPath} is empty.`);
      }
    } else if (useFlagStdin || useDashStdin) {
      rawKey = fs.readFileSync(0, 'utf8').trim();
      if (!rawKey) {
        throw new Error('No Linear API key received on stdin.');
      }
    } else if (literalPositionalKey !== undefined) {
      rawKey = literalPositionalKey.trim();
      if (!rawKey) {
        throw new Error(AUTH_KEY_USAGE);
      }
    } else if (process.stdin.isTTY) {
      rawKey = await promptSecretFromTty('Enter Linear API key: ');
      if (!rawKey) {
        throw new Error('No Linear API key provided.');
      }
    } else {
      throw new Error(AUTH_KEY_USAGE);
    }

    const viewer = await fetchViewer({ apiUrl, apiKey: rawKey });
    fs.mkdirSync(appDataDir, { recursive: true });
    fs.writeFileSync(tokenPath, `${rawKey}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    try {
      fs.chmodSync(tokenPath, 0o600);
    } catch {
      // Ignore chmod errors on platforms without POSIX mode bits.
    }
    if (flags.json) {
      writeJson({ viewer, tokenPath });
    } else {
      process.stdout.write(
        `Authenticated as ${viewer.name} <${viewer.email}> (${viewer.id}). Saved token to ${tokenPath}\n`,
      );
    }
    return;
  }

  const apiKey = resolveApiKey(tokenPath);
  const ctx = { apiUrl, apiKey };

  if (command === 'me' || command === 'whoami') {
    const viewer = await fetchViewer(ctx);
    if (flags.json) {
      writeJson(viewer);
    } else {
      process.stdout.write(`${viewer.name} <${viewer.email}> (${viewer.id})\n`);
    }
    return;
  }

  if (command === 'teams') {
    const teams = await fetchTeams(ctx);
    if (flags.json) {
      writeJson(teams);
    } else {
      for (const team of teams) {
        process.stdout.write(`${team.key}\t${team.name}\t(${team.id})\n`);
      }
    }
    return;
  }

  if (command === 'projects') {
    const projects = await fetchProjects(ctx);
    if (flags.json) {
      writeJson(projects);
    } else {
      for (const proj of projects) {
        const teamKeys = (proj.teams?.nodes ?? []).map((t) => t.key).join(',');
        process.stdout.write(
          `${proj.name}\t[${proj.state ?? ''}]\tslug:${proj.slugId ?? ''}\tteams:${teamKeys}\t(${proj.id})\n`,
        );
      }
    }
    return;
  }

  if (command === 'states') {
    let teamFilterId = null;
    if (flags.team !== undefined) {
      const team = await resolveTeam(ctx, flags.team);
      teamFilterId = team.id;
    }
    const states = await fetchWorkflowStates(ctx, teamFilterId);
    if (flags.json) {
      writeJson(states);
    } else {
      for (const st of states) {
        process.stdout.write(
          `${st.team?.key ?? ''}\t${st.name}\t[${st.type ?? ''}]\t(${st.id})\n`,
        );
      }
    }
    return;
  }

  if (command === 'labels') {
    let teamFilterId = null;
    if (flags.team !== undefined) {
      const team = await resolveTeam(ctx, flags.team);
      teamFilterId = team.id;
    }
    const labels = await fetchLabels(ctx, teamFilterId);
    if (flags.json) {
      writeJson(labels);
    } else {
      for (const label of labels) {
        const scope = label.team ? label.team.key : 'workspace';
        process.stdout.write(`${scope}\t${label.name}\t(${label.id})\n`);
      }
    }
    return;
  }

  if (command === 'issues' || command === 'list') {
    const first = flags.limit !== undefined ? Number(flags.limit) : 50;
    if (!Number.isInteger(first) || first < 1 || first > 250) {
      throw new Error(
        `Invalid --limit "${flags.limit}". Expected an integer from 1 to 250.`,
      );
    }

    const filter = {};
    let filterTeamIds = null;
    if (flags.project !== undefined) {
      const project = await resolveProject(ctx, flags.project);
      filter.project = { id: { eq: project.id } };
      const projectTeamIds = (project.teams?.nodes ?? [])
        .map((t) => t.id)
        .filter(Boolean);
      if (projectTeamIds.length > 0) {
        filterTeamIds = projectTeamIds;
      }
    }
    if (flags.team !== undefined) {
      const team = await resolveTeam(ctx, flags.team);
      filter.team = { id: { eq: team.id } };
      filterTeamIds = [team.id];
    }
    if (flags.state !== undefined) {
      filter.state = { name: { eqIgnoreCase: flags.state.trim() } };
    }
    if (flags.assignee !== undefined) {
      if (flags.assignee.trim().toLowerCase() === 'none') {
        filter.assignee = { null: true };
      } else {
        const assigneeId = await resolveAssigneeId(ctx, flags.assignee);
        filter.assignee = { id: { eq: assigneeId } };
      }
    }
    if (flags.label !== undefined) {
      const labelIds = await resolveLabelIds(ctx, filterTeamIds, flags.label, {
        matchAll: true,
      });
      filter.labels = { some: { id: { in: labelIds } } };
    }

    const variables =
      Object.keys(filter).length > 0 ? { first, filter } : { first };
    const payload = await graphqlRequest({
      ...ctx,
      query: `query Issues($first: Int!, $filter: IssueFilter) {
        issues(first: $first, filter: $filter) {
          nodes {
            id
            identifier
            title
            priority
            url
            state { id name type }
            team { id key name }
            project { id name }
            assignee { id name email }
            labels(first: 10) { nodes { id name } }
          }
        }
      }`,
      variables,
    });
    const issues = payload.data?.issues?.nodes ?? [];
    if (flags.json) {
      writeJson(issues);
    } else {
      for (const issue of issues) {
        process.stdout.write(
          `${issue.identifier}\t[${issue.state?.name ?? ''}]\t${issue.title}\t(${issue.url ?? issue.id})\n`,
        );
      }
    }
    return;
  }

  if (command === 'view') {
    const issueRef = positionals[1];
    if (!issueRef) {
      throw new Error('Usage: linear view <ISSUE-ID> [--json]');
    }
    const payload = await graphqlRequest({
      ...ctx,
      query: `query ViewIssue($id: String!) {
        issue(id: $id) {
          id
          identifier
          title
          url
          branchName
          priority
          description
          state { id name type }
          team { id key name }
          project { id name }
          assignee { id name email }
          labels(first: 20) { nodes { id name } }
          comments {
            nodes {
              id
              body
              createdAt
              user { id name email }
            }
          }
        }
      }`,
      variables: { id: issueRef },
    });
    const issue = payload.data?.issue;
    if (!issue) {
      throw new Error(`Issue not found: ${issueRef}`);
    }
    if (flags.json) {
      writeJson(issue);
      return;
    }

    const labelNames = (issue.labels?.nodes ?? []).map((l) => l.name);
    const lines = [
      `${issue.identifier}: ${issue.title}`,
      `URL: ${issue.url ?? ''}`,
      `State: ${issue.state?.name ?? ''}`,
      `Team: ${issue.team ? `${issue.team.name} (${issue.team.key})` : ''}`,
      `Project: ${issue.project?.name ?? 'none'}`,
      `Assignee: ${issue.assignee ? `${issue.assignee.name} <${issue.assignee.email}>` : 'unassigned'}`,
      `Labels: ${labelNames.length > 0 ? labelNames.join(', ') : 'none'}`,
      `Branch: ${issue.branchName ?? ''}`,
      '',
      'Description:',
      issue.description || '(no description)',
    ];

    const comments = issue.comments?.nodes ?? [];
    if (comments.length > 0) {
      lines.push('', 'Comments:');
      for (const comment of comments) {
        const author = comment.user?.name ?? 'Unknown';
        lines.push(`[${comment.createdAt ?? ''}] ${author}: ${comment.body}`);
      }
    }
    process.stdout.write(`${lines.join('\n')}\n`);
    return;
  }

  if (command === 'create') {
    const title = (flags.title || '').trim();
    if (!title) {
      throw new Error('Usage: linear create --title <text> [options]');
    }
    const description = readDescriptionFlag(flags);

    let resolvedProject = null;
    if (flags.project !== undefined) {
      resolvedProject = await resolveProject(ctx, flags.project);
    }

    let teamId = null;
    if (flags.team !== undefined) {
      const team = await resolveTeam(ctx, flags.team);
      teamId = team.id;
    } else if (resolvedProject) {
      const projectTeams = resolvedProject.teams?.nodes ?? [];
      if (projectTeams.length === 0) {
        throw new Error(
          `Project "${resolvedProject.name}" has no associated team; pass --team <KEY>.`,
        );
      }
      if (projectTeams.length > 1) {
        const teamKeys = projectTeams
          .map((t) => t.key || t.name || t.id)
          .join(', ');
        throw new Error(
          `Project "${resolvedProject.name}" belongs to multiple teams (${teamKeys}); pass --team <KEY>.`,
        );
      }
      teamId = projectTeams[0].id;
    } else {
      const teams = await fetchTeams(ctx);
      if (teams.length === 1) {
        teamId = teams[0].id;
      } else {
        throw new Error(
          'Pass --team <KEY> or --project <name-or-id> to select the target Linear team.',
        );
      }
    }

    const stateName = flags.state ?? 'Todo';
    const matchedState = await resolveStateOnTeam(ctx, teamId, stateName);

    const assigneeArg = flags.assignee ?? 'me';
    const assigneeId = await resolveAssigneeId(ctx, assigneeArg, {
      allowNullForNone: false,
    });

    const input = {
      title,
      teamId,
      stateId: matchedState.id,
    };
    if (description !== undefined) {
      input.description = description;
    }
    if (resolvedProject) {
      input.projectId = resolvedProject.id;
    }
    if (assigneeId !== undefined) {
      input.assigneeId = assigneeId;
    }
    if (flags.priority !== undefined) {
      input.priority = parsePriority(flags.priority);
    }
    if (flags.parent !== undefined) {
      const parentIssue = await resolveIssueWithTeam(ctx, flags.parent);
      input.parentId = parentIssue.id;
    }
    if (flags.label !== undefined) {
      input.labelIds = await resolveLabelIds(ctx, teamId, flags.label);
    }

    const payload = await graphqlRequest({
      ...ctx,
      query: `mutation IssueCreate($input: IssueCreateInput!) {
        issueCreate(input: $input) {
          success
          issue {
            id
            identifier
            title
            url
            state { id name }
            team { id key name }
            project { id name }
            assignee { id name email }
            labels(first: 20) { nodes { id name } }
          }
        }
      }`,
      variables: { input },
    });
    const created = payload.data?.issueCreate?.issue;
    if (!payload.data?.issueCreate?.success || !created) {
      throw new Error('Linear issueCreate did not succeed.');
    }
    if (flags.json) {
      writeJson(created);
    } else {
      process.stdout.write(
        `Created ${created.identifier}: ${created.title} (${created.url ?? created.id})\n`,
      );
    }
    return;
  }

  if (command === 'state') {
    const issueRef = positionals[1];
    const targetStateName = positionals[2];
    if (!issueRef || !targetStateName) {
      throw new Error('Usage: linear state <ISSUE-ID> "<state-name>" [--json]');
    }
    const issue = await resolveIssueWithTeam(ctx, issueRef);
    const matchedState = await resolveStateOnTeam(
      ctx,
      issue.team.id,
      targetStateName,
      issue.team?.states?.nodes,
    );

    const payload = await graphqlRequest({
      ...ctx,
      query: `mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) {
        issueUpdate(id: $id, input: $input) {
          success
          issue {
            id
            identifier
            title
            url
            state { id name }
            team { id key name }
            project { id name }
            assignee { id name email }
          }
        }
      }`,
      variables: {
        id: issue.id,
        input: { stateId: matchedState.id },
      },
    });
    const updated = payload.data?.issueUpdate?.issue;
    if (!payload.data?.issueUpdate?.success || !updated) {
      throw new Error('Linear issueUpdate did not succeed.');
    }
    if (flags.json) {
      writeJson(updated);
    } else {
      process.stdout.write(
        `Updated ${updated.identifier} state to ${updated.state?.name ?? matchedState.name}\n`,
      );
    }
    return;
  }

  if (command === 'update') {
    const issueRef = positionals[1];
    if (!issueRef) {
      throw new Error('Usage: linear update <ISSUE-ID> [options] [--json]');
    }
    if (flags.label !== undefined && flags['add-label'] !== undefined) {
      throw new Error('Cannot combine --label and --add-label in the same update.');
    }
    const description = readDescriptionFlag(flags);
    const issue = await resolveIssueWithTeam(ctx, issueRef);
    const input = {};

    if (flags.title !== undefined) {
      const trimmedTitle = flags.title.trim();
      if (!trimmedTitle) {
        throw new Error('--title cannot be empty.');
      }
      input.title = trimmedTitle;
    }
    if (description !== undefined) {
      input.description = description;
    }
    if (flags.state !== undefined) {
      const matchedState = await resolveStateOnTeam(
        ctx,
        issue.team.id,
        flags.state,
        issue.team?.states?.nodes,
      );
      input.stateId = matchedState.id;
    }
    if (flags.project !== undefined) {
      if (flags.project.trim().toLowerCase() === 'none') {
        input.projectId = null;
      } else {
        const proj = await resolveProject(ctx, flags.project);
        input.projectId = proj.id;
      }
    }
    if (flags.assignee !== undefined) {
      input.assigneeId = await resolveAssigneeId(ctx, flags.assignee, {
        allowNullForNone: true,
      });
    }
    if (flags.priority !== undefined) {
      input.priority = parsePriority(flags.priority);
    }
    if (flags.label !== undefined) {
      input.labelIds = await resolveLabelIds(ctx, issue.team.id, flags.label);
    }
    if (flags['add-label'] !== undefined) {
      input.addedLabelIds = await resolveLabelIds(
        ctx,
        issue.team.id,
        flags['add-label'],
      );
    }

    if (Object.keys(input).length === 0) {
      throw new Error(
        'No update fields provided. Pass --state, --title, --description, --project, --assignee, --priority, --label, or --add-label.',
      );
    }

    const payload = await graphqlRequest({
      ...ctx,
      query: `mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) {
        issueUpdate(id: $id, input: $input) {
          success
          issue {
            id
            identifier
            title
            url
            state { id name }
            team { id key name }
            project { id name }
            assignee { id name email }
            labels(first: 20) { nodes { id name } }
          }
        }
      }`,
      variables: { id: issue.id, input },
    });
    const updated = payload.data?.issueUpdate?.issue;
    if (!payload.data?.issueUpdate?.success || !updated) {
      throw new Error('Linear issueUpdate did not succeed.');
    }
    if (flags.json) {
      writeJson(updated);
    } else {
      process.stdout.write(`Updated ${updated.identifier}: ${updated.title}\n`);
    }
    return;
  }

  if (command === 'comment') {
    const issueRef = positionals[1];
    const body = positionals[2];
    if (!issueRef || !body) {
      throw new Error('Usage: linear comment <ISSUE-ID> "<text>" [--json]');
    }
    const issue = await resolveIssueWithTeam(ctx, issueRef);
    const payload = await graphqlRequest({
      ...ctx,
      query: `mutation CommentCreate($input: CommentCreateInput!) {
        commentCreate(input: $input) {
          success
          comment {
            id
            body
            url
            createdAt
          }
        }
      }`,
      variables: {
        input: {
          issueId: issue.id,
          body,
        },
      },
    });
    const comment = payload.data?.commentCreate?.comment;
    if (!payload.data?.commentCreate?.success || !comment) {
      throw new Error('Linear commentCreate did not succeed.');
    }
    if (flags.json) {
      writeJson(comment);
    } else {
      process.stdout.write(
        `Added comment to ${issue.identifier} (${comment.id})\n`,
      );
    }
    return;
  }

  if (command === 'graphql') {
    const query = positionals[1];
    if (!query) {
      throw new Error('Usage: linear graphql "<query>" [\'{"var":"val"}\']');
    }
    let variables;
    if (positionals[2] !== undefined) {
      try {
        variables = JSON.parse(positionals[2]);
      } catch (err) {
        throw new Error(`Invalid GraphQL variables JSON: ${err.message}`);
      }
      if (
        typeof variables !== 'object' ||
        variables === null ||
        Array.isArray(variables)
      ) {
        throw new Error('GraphQL variables argument must be a JSON object.');
      }
    }
    const payload = await graphqlRequest({
      ...ctx,
      query,
      variables,
    });
    writeJson(payload);
    return;
  }

  throw new Error(
    `Unknown command "${command}". Run "linear --help" for available commands.`,
  );
}

run().catch((err) => {
  process.stderr.write(`${err?.message || String(err)}\n`);
  process.exit(1);
});

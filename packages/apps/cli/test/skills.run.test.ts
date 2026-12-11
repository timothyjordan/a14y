import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { runSkillsCommand, type RunSkillsDeps } from '../src/skills';
import { nodeFs, type FsFacade } from '../src/skills/fsFacade';

const skill = (v: string) => `---\nname: a14y\ndescription: d\nmetadata:\n  version: "${v}"\n---\nbody`;

/** In-memory FsFacade with files, dirs, and symlinks. */
class FakeFs implements FsFacade {
  files = new Map<string, string>();
  dirs = new Set<string>();
  links = new Map<string, string>();
  failWrite = new Set<string>();
  failSymlink = new Set<string>();

  async readFile(p: string) {
    return this.files.has(p) ? this.files.get(p)! : null;
  }
  async writeFile(p: string, content: string) {
    if (this.failWrite.has(p)) throw new Error('EACCES: permission denied');
    this.files.set(p, content);
  }
  async mkdirp(p: string) {
    let cur = p;
    while (cur && cur !== path.dirname(cur) && !this.dirs.has(cur)) {
      this.dirs.add(cur);
      cur = path.dirname(cur);
    }
  }
  async lstat(p: string) {
    if (this.links.has(p)) return { isSymbolicLink: true, isDirectory: false };
    if (this.files.has(p)) return { isSymbolicLink: false, isDirectory: false };
    if (this.dirs.has(p)) return { isSymbolicLink: false, isDirectory: true };
    return null;
  }
  async readlink(p: string) {
    return this.links.get(p) ?? null;
  }
  async symlink(target: string, linkPath: string) {
    if (this.failSymlink.has(linkPath)) throw new Error('EPERM: symlink not permitted');
    this.links.set(linkPath, target);
  }
  async rename(oldPath: string, newPath: string) {
    if (this.links.has(oldPath)) {
      this.links.set(newPath, this.links.get(oldPath)!);
      this.links.delete(oldPath);
    }
    if (this.files.has(oldPath)) {
      this.files.set(newPath, this.files.get(oldPath)!);
      this.files.delete(oldPath);
    }
    if (this.dirs.has(oldPath)) {
      this.dirs.add(newPath);
      this.dirs.delete(oldPath);
    }
    const pref = oldPath + path.sep;
    for (const [k, v] of [...this.files.entries()]) {
      if (k.startsWith(pref)) {
        this.files.set(newPath + k.slice(oldPath.length), v);
        this.files.delete(k);
      }
    }
    for (const k of [...this.dirs]) {
      if (k.startsWith(pref)) {
        this.dirs.add(newPath + k.slice(oldPath.length));
        this.dirs.delete(k);
      }
    }
    for (const [k, v] of [...this.links.entries()]) {
      if (k.startsWith(pref)) {
        this.links.set(newPath + k.slice(oldPath.length), v);
        this.links.delete(k);
      }
    }
  }
  async rm(p: string) {
    this.files.delete(p);
    this.dirs.delete(p);
    this.links.delete(p);
    const pref = p + path.sep;
    for (const k of [...this.files.keys()]) if (k.startsWith(pref)) this.files.delete(k);
    for (const k of [...this.dirs]) if (k.startsWith(pref)) this.dirs.delete(k);
    for (const k of [...this.links.keys()]) if (k.startsWith(pref)) this.links.delete(k);
  }
  async dirExists(p: string) {
    return this.dirs.has(p);
  }
}

interface Captured {
  out: string[];
  err: string[];
  events: Array<[string, Record<string, unknown> | undefined]>;
}

function deps(fs: FakeFs, extra: Partial<RunSkillsDeps> = {}): RunSkillsDeps & Captured {
  const out: string[] = [];
  const err: string[] = [];
  const events: Array<[string, Record<string, unknown> | undefined]> = [];
  return {
    out,
    err,
    events,
    stdout: (l) => out.push(l),
    stderr: (l) => err.push(l),
    fs,
    homeDir: '/home/u',
    cwd: '/work',
    env: {},
    isTTY: false,
    // Prompts default to safe stubs so a stray interactive path never blocks.
    promptChooseAgents: vi.fn(async (detected: { names: string[] }) => detected.names),
    promptLocation: vi.fn(async () => 'each-agent' as const),
    promptSelect: vi.fn(async (_m: string, choices: Array<{ value: string; selected: boolean }>) =>
      choices.filter((c) => c.selected).map((c) => c.value),
    ),
    track: (e, p) => events.push([e, p]),
    fetchImpl: vi.fn(async () => new Response(skill('0.2.0'), { status: 200 })),
    ...extra,
  };
}

const TARGET = '/work/out';
const TARGET_FILE = path.join(TARGET, 'a14y', 'SKILL.md');
const CLAUDE_FILE = '/home/u/.claude/skills/a14y/SKILL.md';
const GEMINI_FILE = '/home/u/.gemini/skills/a14y/SKILL.md';

const json = (d: Captured) => JSON.parse(d.out.join('\n'));

describe('skill install — explicit --target', () => {
  it('creates on a fresh install', async () => {
    const fs = new FakeFs();
    const d = deps(fs);
    expect(await runSkillsCommand({ target: TARGET, output: 'json' }, d)).toBe(0);
    expect(fs.files.get(TARGET_FILE)).toBe(skill('0.2.0'));
    expect(json(d).targets[0]).toMatchObject({ agents: ['custom'], outcome: 'created' });
  });

  it('is idempotent (skill already present, however installed)', async () => {
    const fs = new FakeFs();
    fs.files.set(TARGET_FILE, skill('0.2.0'));
    const d = deps(fs);
    const writeSpy = vi.spyOn(fs, 'writeFile');
    expect(await runSkillsCommand({ target: TARGET }, d)).toBe(0);
    expect(writeSpy).not.toHaveBeenCalled();
    expect(d.out.join('\n')).toContain('Up to date');
  });

  it('updates an older install, surfacing old -> new', async () => {
    const fs = new FakeFs();
    fs.files.set(TARGET_FILE, skill('0.1.0'));
    const d = deps(fs);
    expect(await runSkillsCommand({ target: TARGET, output: 'json' }, d)).toBe(0);
    expect(json(d).targets[0]).toMatchObject({ outcome: 'updated', oldVersion: '0.1.0', newVersion: '0.2.0' });
  });

  it('--check reports drift without writing and exits 1', async () => {
    const fs = new FakeFs();
    const d = deps(fs);
    expect(await runSkillsCommand({ target: TARGET, check: true }, d)).toBe(1);
    expect(fs.files.has(TARGET_FILE)).toBe(false);
  });

  it('skips a foreign file without --force, overwrites with --force', async () => {
    const fs = new FakeFs();
    fs.files.set(TARGET_FILE, 'hand written');
    expect(await runSkillsCommand({ target: TARGET }, deps(fs))).toBe(1);
    expect(await runSkillsCommand({ target: TARGET, force: true }, deps(fs))).toBe(0);
    expect(fs.files.get(TARGET_FILE)).toBe(skill('0.2.0'));
  });

  it('returns 1 and writes nothing when the fetch fails', async () => {
    const fs = new FakeFs();
    const d = deps(fs, { fetchImpl: vi.fn(async () => new Response('x', { status: 404 })) });
    expect(await runSkillsCommand({ target: TARGET }, d)).toBe(1);
    expect(fs.files.has(TARGET_FILE)).toBe(false);
    expect(d.events.map((e) => e[0])).toContain('cli_error');
  });
});

describe('skill install — auto-detect (copy mode)', () => {
  it('installs a copy into each detected agent', async () => {
    const fs = new FakeFs();
    fs.dirs.add('/home/u/.claude');
    fs.dirs.add('/home/u/.gemini');
    const d = deps(fs);
    expect(await runSkillsCommand({ output: 'json' }, d)).toBe(0);
    expect(fs.files.has(CLAUDE_FILE)).toBe(true);
    expect(fs.files.has(GEMINI_FILE)).toBe(true);
    expect(json(d).summary.created).toBe(2);
  });

  it('falls back to Claude Code when nothing is detected', async () => {
    const fs = new FakeFs();
    const d = deps(fs);
    expect(await runSkillsCommand({ output: 'json' }, d)).toBe(0);
    expect(json(d).targets[0].agents).toEqual(['claude']);
  });

  it('continues past a per-target write failure and exits 1', async () => {
    const fs = new FakeFs();
    fs.dirs.add('/home/u/.claude');
    fs.dirs.add('/home/u/.gemini');
    fs.failWrite.add(GEMINI_FILE);
    const d = deps(fs);
    expect(await runSkillsCommand({ output: 'json' }, d)).toBe(1);
    expect(fs.files.has(CLAUDE_FILE)).toBe(true);
    expect(json(d).summary.error).toBe(1);
  });
});

describe('skill install — symlink mode (--link)', () => {
  it('writes one canonical copy and symlinks each agent to it', async () => {
    const fs = new FakeFs();
    fs.dirs.add('/home/u/.claude');
    fs.dirs.add('/home/u/.cursor');
    const d = deps(fs);
    expect(await runSkillsCommand({ link: true, output: 'json' }, d)).toBe(0);
    expect(fs.files.get('/home/u/.agents/skills/a14y/SKILL.md')).toBe(skill('0.2.0'));
    expect(fs.links.get('/home/u/.claude/skills/a14y')).toBe('/home/u/.agents/skills/a14y');
    expect(fs.links.get('/home/u/.cursor/skills/a14y')).toBe('/home/u/.agents/skills/a14y');
  });

  it('is idempotent: existing correct symlinks read as up to date', async () => {
    const fs = new FakeFs();
    fs.dirs.add('/home/u/.claude');
    fs.files.set('/home/u/.agents/skills/a14y/SKILL.md', skill('0.2.0'));
    fs.links.set('/home/u/.claude/skills/a14y', '/home/u/.agents/skills/a14y');
    const d = deps(fs);
    const symlinkSpy = vi.spyOn(fs, 'symlink');
    expect(await runSkillsCommand({ link: true }, d)).toBe(0);
    expect(symlinkSpy).not.toHaveBeenCalled();
    expect(d.out.join('\n')).toContain('Up to date');
  });
});

describe('skill — interactive picker', () => {
  it('installs only the harnesses chosen in the picker (each-agent copy)', async () => {
    const fs = new FakeFs();
    fs.dirs.add('/home/u/.claude');
    fs.dirs.add('/home/u/.gemini');
    const promptChooseAgents = vi.fn(async () => ['claude']);
    const promptLocation = vi.fn(async () => 'each-agent' as const);
    const d = deps(fs, { isTTY: true, promptChooseAgents, promptLocation });
    expect(await runSkillsCommand({}, d)).toBe(0);
    expect(promptChooseAgents).toHaveBeenCalledOnce();
    expect(fs.files.has(CLAUDE_FILE)).toBe(true); // ~/.claude/skills/a14y/SKILL.md
    expect(fs.files.has(GEMINI_FILE)).toBe(false);
  });

  it('shared-global location writes the canonical copy and symlinks each agent', async () => {
    const fs = new FakeFs();
    fs.dirs.add('/home/u/.claude');
    const d = deps(fs, {
      isTTY: true,
      promptChooseAgents: vi.fn(async () => ['claude', 'cursor']),
      promptLocation: vi.fn(async () => 'global-shared' as const),
    });
    expect(await runSkillsCommand({}, d)).toBe(0);
    expect(fs.files.has('/home/u/.agents/skills/a14y/SKILL.md')).toBe(true);
    expect(fs.links.get('/home/u/.claude/skills/a14y')).toBe('/home/u/.agents/skills/a14y');
    expect(fs.links.get('/home/u/.cursor/skills/a14y')).toBe('/home/u/.agents/skills/a14y');
  });

  it('shows detected harnesses and offers the full supported list pre-checked by detection', async () => {
    const fs = new FakeFs();
    fs.dirs.add('/home/u/.claude');
    let detected: { names: string[]; labels: string[] } | undefined;
    let choices: Array<{ name: string; selected: boolean }> = [];
    const promptChooseAgents = vi.fn(async (det: typeof detected, all: typeof choices) => {
      detected = det;
      choices = all;
      return det!.names;
    });
    const d = deps(fs, { isTTY: true, promptChooseAgents });
    await runSkillsCommand({}, d);
    expect(detected!.names).toEqual(['claude']);
    expect(choices).toHaveLength(11); // every supported harness is offered
    expect(choices.find((x) => x.name === 'claude')?.selected).toBe(true);
    expect(choices.find((x) => x.name === 'cursor')?.selected).toBe(false);
    expect(d.out.join('\n')).toContain('Detected harnesses:');
  });

  it('cancelling the harness picker changes nothing', async () => {
    const fs = new FakeFs();
    fs.dirs.add('/home/u/.claude');
    const d = deps(fs, { isTTY: true, promptChooseAgents: vi.fn(async () => null) });
    expect(await runSkillsCommand({}, d)).toBe(0);
    expect(fs.files.size).toBe(0);
    expect(d.out.join('\n')).toContain('Cancelled');
  });

  it('cancelling the location prompt changes nothing', async () => {
    const fs = new FakeFs();
    fs.dirs.add('/home/u/.claude');
    const d = deps(fs, {
      isTTY: true,
      promptChooseAgents: vi.fn(async (det: { names: string[] }) => det.names),
      promptLocation: vi.fn(async () => null),
    });
    expect(await runSkillsCommand({}, d)).toBe(0);
    expect(fs.files.size).toBe(0);
  });

  it('--yes skips both prompts and installs to all detected', async () => {
    const fs = new FakeFs();
    fs.dirs.add('/home/u/.claude');
    fs.dirs.add('/home/u/.gemini');
    const promptChooseAgents = vi.fn();
    const promptLocation = vi.fn();
    const d = deps(fs, { isTTY: true, yes: true, promptChooseAgents, promptLocation });
    expect(await runSkillsCommand({ yes: true }, d)).toBe(0);
    expect(promptChooseAgents).not.toHaveBeenCalled();
    expect(promptLocation).not.toHaveBeenCalled();
    expect(fs.files.has(CLAUDE_FILE)).toBe(true);
    expect(fs.files.has(GEMINI_FILE)).toBe(true);
  });
});

describe('skill install --project', () => {
  const P_CLAUDE = '/work/.claude/skills/a14y/SKILL.md';
  const P_CURSOR = '/work/.cursor/skills/a14y/SKILL.md';
  const P_AGENTS = '/work/.agents/skills/a14y/SKILL.md';

  it('non-interactively installs the default agents plus .agents into the cwd', async () => {
    const fs = new FakeFs();
    const d = deps(fs, { yes: true });
    expect(await runSkillsCommand({ project: true, yes: true, output: 'json' }, d)).toBe(0);
    // claude/cursor/copilot default agents + the shared .agents copy.
    expect(fs.files.has(P_CLAUDE)).toBe(true);
    expect(fs.files.has(P_CURSOR)).toBe(true);
    expect(fs.files.has('/work/.github/skills/a14y/SKILL.md')).toBe(true);
    expect(fs.files.has(P_AGENTS)).toBe(true);
  });

  it('shows the project directory and a how-to-switch note', async () => {
    const fs = new FakeFs();
    const d = deps(fs, { yes: true });
    await runSkillsCommand({ project: true, yes: true }, d);
    const out = d.out.join('\n');
    expect(out).toContain('Project directory: /work');
    expect(out).toContain('re-run from inside it');
  });

  it('interactive: writes only the chosen what + agents', async () => {
    const fs = new FakeFs();
    // 1st picker (what) -> per-agent + agents; 2nd picker (agents) -> claude only.
    const promptSelect = vi
      .fn()
      .mockResolvedValueOnce(['per-agent', 'agents'])
      .mockResolvedValueOnce(['claude']);
    const d = deps(fs, { isTTY: true, promptSelect });
    expect(await runSkillsCommand({ project: true }, d)).toBe(0);
    expect(promptSelect).toHaveBeenCalledTimes(2);
    expect(fs.files.has(P_CLAUDE)).toBe(true);
    expect(fs.files.has(P_AGENTS)).toBe(true);
    expect(fs.files.has(P_CURSOR)).toBe(false);
  });

  it('interactive: choosing only .agents skips the agent picker', async () => {
    const fs = new FakeFs();
    const promptSelect = vi.fn().mockResolvedValueOnce(['agents']);
    const d = deps(fs, { isTTY: true, promptSelect });
    expect(await runSkillsCommand({ project: true }, d)).toBe(0);
    expect(promptSelect).toHaveBeenCalledOnce(); // no second (agent) prompt
    expect(fs.files.has(P_AGENTS)).toBe(true);
    expect(fs.files.has(P_CLAUDE)).toBe(false);
  });

  it('honours --agent for the per-agent set', async () => {
    const fs = new FakeFs();
    const d = deps(fs, { yes: true });
    expect(await runSkillsCommand({ project: true, yes: true, agent: ['cursor'] }, d)).toBe(0);
    expect(fs.files.has(P_CURSOR)).toBe(true);
    expect(fs.files.has(P_CLAUDE)).toBe(false);
    expect(fs.files.has(P_AGENTS)).toBe(true);
  });

  it('cancelling the first picker changes nothing', async () => {
    const fs = new FakeFs();
    const d = deps(fs, { isTTY: true, promptSelect: vi.fn(async () => null) });
    expect(await runSkillsCommand({ project: true }, d)).toBe(0);
    expect(fs.files.size).toBe(0);
    expect(d.out.join('\n')).toContain('Cancelled');
  });

  it('rejects --project combined with --link or --target with exit 2', async () => {
    const dLink = deps(new FakeFs());
    expect(await runSkillsCommand({ project: true, link: true, yes: true }, dLink)).toBe(2);
    expect(dLink.err.join('\n')).toContain('--link');

    const dTarget = deps(new FakeFs());
    expect(await runSkillsCommand({ project: true, target: TARGET, yes: true }, dTarget)).toBe(2);
    expect(dTarget.err.join('\n')).toContain('--target');
  });
});

describe('skill install — tip', () => {
  it('points users at --project after a normal install', async () => {
    const fs = new FakeFs();
    fs.dirs.add('/home/u/.claude');
    const d = deps(fs, { yes: true });
    await runSkillsCommand({ yes: true }, d);
    expect(d.out.join('\n')).toContain('a14y skill install --project');
  });
});

describe('skill uninstall', () => {
  it('removes a copy install', async () => {
    const fs = new FakeFs();
    fs.dirs.add('/home/u/.claude/skills/a14y');
    fs.files.set(CLAUDE_FILE, skill('0.2.0'));
    const d = deps(fs);
    expect(await runSkillsCommand({ action: 'uninstall', yes: true, output: 'json' }, d)).toBe(0);
    expect(fs.files.has(CLAUDE_FILE)).toBe(false);
    expect(json(d).summary.removed).toBe(1);
  });

  it('removes a symlink install', async () => {
    const fs = new FakeFs();
    fs.links.set('/home/u/.cursor/skills/a14y', '/home/u/.agents/skills/a14y');
    const d = deps(fs);
    expect(await runSkillsCommand({ action: 'uninstall', yes: true }, d)).toBe(0);
    expect(fs.links.has('/home/u/.cursor/skills/a14y')).toBe(false);
  });

  it('reports nothing to remove when not installed (exit 0)', async () => {
    const fs = new FakeFs();
    const d = deps(fs);
    expect(await runSkillsCommand({ action: 'uninstall' }, d)).toBe(0);
    expect(d.out.join('\n')).toMatch(/not installed/);
  });

  it('--check lists what would be removed and exits 1', async () => {
    const fs = new FakeFs();
    fs.dirs.add('/home/u/.claude/skills/a14y');
    fs.files.set(CLAUDE_FILE, skill('0.2.0'));
    const d = deps(fs);
    expect(await runSkillsCommand({ action: 'uninstall', check: true }, d)).toBe(1);
    expect(fs.files.has(CLAUDE_FILE)).toBe(true); // not actually removed
    expect(d.out.join('\n')).toContain('Remove');
  });

  it('ignores foreign a14y directories', async () => {
    const fs = new FakeFs();
    fs.dirs.add('/home/u/.claude/skills/a14y');
    fs.files.set(CLAUDE_FILE, '---\nname: someone-else\n---\nx');
    const d = deps(fs);
    expect(await runSkillsCommand({ action: 'uninstall', yes: true }, d)).toBe(0);
    expect(fs.files.has(CLAUDE_FILE)).toBe(true); // left alone
  });

  it('uninstall --target removes only the specified target and leaves global installs untouched', async () => {
    const fs = new FakeFs();
    fs.dirs.add('/home/u/.claude/skills/a14y');
    fs.files.set(CLAUDE_FILE, skill('0.2.0'));
    fs.dirs.add('/work/out/a14y');
    fs.files.set(TARGET_FILE, skill('0.2.0'));
    const d = deps(fs);
    expect(await runSkillsCommand({ action: 'uninstall', target: TARGET, yes: true, output: 'json' }, d)).toBe(0);
    expect(fs.files.has(TARGET_FILE)).toBe(false);
    expect(fs.files.has(CLAUDE_FILE)).toBe(true); // untouched!
    expect(json(d).summary.removed).toBe(1);
  });

  it('uninstall --agent removes only the requested agent and rejects unknown agent names with exit 2', async () => {
    const fs = new FakeFs();
    fs.dirs.add('/home/u/.claude/skills/a14y');
    fs.files.set(CLAUDE_FILE, skill('0.2.0'));
    fs.dirs.add('/home/u/.gemini/skills/a14y');
    fs.files.set(GEMINI_FILE, skill('0.2.0'));

    const bad = deps(fs);
    expect(await runSkillsCommand({ action: 'uninstall', agent: ['nope'], yes: true }, bad)).toBe(2);
    expect(bad.err.join('\n')).toContain('Unknown agent');

    const d = deps(fs);
    expect(
      await runSkillsCommand({ action: 'uninstall', agent: ['claude'], yes: true, output: 'json' }, d),
    ).toBe(0);
    expect(fs.files.has(CLAUDE_FILE)).toBe(false);
    expect(fs.files.has(GEMINI_FILE)).toBe(true); // untouched!
    expect(json(d).summary.removed).toBe(1);
  });

  it('uninstall --agent preserves .agents/skills/a14y with an explicit explanation when other agents still link to it', async () => {
    const fs = new FakeFs();
    const sharedFile = '/home/u/.agents/skills/a14y/SKILL.md';
    fs.dirs.add('/home/u/.agents/skills/a14y');
    fs.files.set(sharedFile, skill('0.2.0'));
    fs.links.set('/home/u/.claude/skills/a14y', '/home/u/.agents/skills/a14y');
    fs.links.set('/home/u/.cursor/skills/a14y', '/home/u/.agents/skills/a14y');

    // Cline shares ~/.agents/skills, but claude and cursor still symlink to it.
    const d = deps(fs);
    expect(await runSkillsCommand({ action: 'uninstall', agent: ['cline'], yes: true }, d)).toBe(0);
    expect(fs.files.has(sharedFile)).toBe(true);
    expect(fs.links.has('/home/u/.claude/skills/a14y')).toBe(true);
    expect(fs.links.has('/home/u/.cursor/skills/a14y')).toBe(true);
    const out = d.out.join('\n');
    expect(out).not.toMatch(/not installed/);
    expect(out).toContain('Kept ~/.agents/skills/a14y because');
    expect(out).toContain('Claude Code (claude)');
    expect(out).toContain('Cursor (cursor)');
    expect(out).toContain('still link to it.');

    // JSON output also surfaces the kept shared path and its dependents.
    const dJson = deps(fs);
    expect(
      await runSkillsCommand({ action: 'uninstall', agent: ['cline'], yes: true, output: 'json' }, dJson),
    ).toBe(0);
    const report = json(dJson);
    expect(report.summary.removed).toBe(0);
    expect(report.kept).toHaveLength(1);
    expect(report.kept[0]).toMatchObject({
      path: '/home/u/.agents/skills/a14y',
      dependents: ['claude', 'cursor'],
    });

    // Removing claude and cursor removes only their symlinks; then removing cline removes shared.
    expect(
      await runSkillsCommand({ action: 'uninstall', agent: ['claude', 'cursor'], yes: true }, deps(fs)),
    ).toBe(0);
    expect(fs.links.has('/home/u/.claude/skills/a14y')).toBe(false);
    expect(fs.links.has('/home/u/.cursor/skills/a14y')).toBe(false);
    expect(fs.files.has(sharedFile)).toBe(true);

    const removeShared = deps(fs);
    expect(
      await runSkillsCommand({ action: 'uninstall', agent: ['cline'], yes: true }, removeShared),
    ).toBe(0);
    expect(fs.files.has(sharedFile)).toBe(false);
    // Output lists all agents served directly by the removed shared path (Cline + Zed).
    const removeOut = removeShared.out.join('\n');
    expect(removeOut).toContain('Cline (cline)');
    expect(removeOut).toContain('Zed (zed)');
  });

  it('uninstall --agent lists all agents served by a shared path in both --check plan and removal output', async () => {
    const fs = new FakeFs();
    const localSharedFile = '/work/.agents/skills/a14y/SKILL.md';
    fs.dirs.add('/work/.agents/skills/a14y');
    fs.files.set(localSharedFile, skill('0.2.0'));

    // Dry-run plan (--check) on local scope lists all direct agents sharing .agents/skills.
    const planDeps = deps(fs);
    expect(
      await runSkillsCommand({ action: 'uninstall', local: true, agent: ['cline'], check: true }, planDeps),
    ).toBe(1);
    expect(fs.files.has(localSharedFile)).toBe(true);
    const planOut = planDeps.out.join('\n');
    expect(planOut).toContain('Codex (codex)');
    expect(planOut).toContain('Antigravity (antigravity)');
    expect(planOut).toContain('Cline (cline)');
    expect(planOut).toContain('Zed (zed)');

    // Actual removal also lists all served agents in JSON and text output.
    const rmDeps = deps(fs);
    expect(
      await runSkillsCommand({ action: 'uninstall', local: true, agent: ['cline'], yes: true, output: 'json' }, rmDeps),
    ).toBe(0);
    expect(fs.files.has(localSharedFile)).toBe(false);
    const rmReport = json(rmDeps);
    expect(rmReport.targets[0].agents).toEqual(
      expect.arrayContaining(['codex', 'antigravity', 'cline', 'zed']),
    );
    expect(rmReport.targets[0].reason).toContain('Codex (codex)');
    expect(rmReport.targets[0].reason).toContain('Zed (zed)');
  });

  it('uninstall --agent reports a preserved shared path alongside other removed agents', async () => {
    const fs = new FakeFs();
    const sharedFile = '/home/u/.agents/skills/a14y/SKILL.md';
    fs.dirs.add('/home/u/.agents/skills/a14y');
    fs.files.set(sharedFile, skill('0.2.0'));
    fs.links.set('/home/u/.claude/skills/a14y', '/home/u/.agents/skills/a14y');
    fs.dirs.add('/home/u/.gemini/skills/a14y');
    fs.files.set(GEMINI_FILE, skill('0.2.0'));

    const d = deps(fs);
    expect(
      await runSkillsCommand({ action: 'uninstall', agent: ['cline', 'gemini'], yes: true }, d),
    ).toBe(0);
    expect(fs.files.has(GEMINI_FILE)).toBe(false);
    expect(fs.files.has(sharedFile)).toBe(true);
    const out = d.out.join('\n');
    expect(out).toContain('Gemini CLI');
    expect(out).toContain('Kept ~/.agents/skills/a14y because Claude Code (claude) still links to it.');
  });

  it('ignores foreign symlinks during uninstall', async () => {
    const fs = new FakeFs();
    fs.links.set('/home/u/.cursor/skills/a14y', '/opt/unrelated/a14y');
    const d = deps(fs);
    expect(await runSkillsCommand({ action: 'uninstall', yes: true }, d)).toBe(0);
    expect(fs.links.has('/home/u/.cursor/skills/a14y')).toBe(true);
  });
});

describe('skill — symlink hardening & atomic failure handling', () => {
  it('flags a symlinked ancestor directory (e.g. .claude/skills) as conflict unless --force', async () => {
    const fs = new FakeFs();
    fs.dirs.add('/home/u/.claude');
    fs.links.set('/home/u/.claude/skills', '/opt/elsewhere/skills');
    const d = deps(fs);
    expect(await runSkillsCommand({ agent: ['claude'], output: 'json' }, d)).toBe(1);
    expect(json(d).targets[0]).toMatchObject({ outcome: 'skipped', isSymlink: true });
    expect(fs.files.has(CLAUDE_FILE)).toBe(false);

    // With --force, it proceeds.
    const forced = deps(fs);
    expect(await runSkillsCommand({ agent: ['claude'], force: true, output: 'json' }, forced)).toBe(0);
    expect(fs.files.has(CLAUDE_FILE)).toBe(true);
  });

  it('flags a dangling symlink at SKILL.md as conflict without --force', async () => {
    const fs = new FakeFs();
    fs.dirs.add('/home/u/.claude/skills/a14y');
    fs.links.set(CLAUDE_FILE, '/nonexistent/target');
    const d = deps(fs);
    expect(await runSkillsCommand({ agent: ['claude'], output: 'json' }, d)).toBe(1);
    expect(json(d).targets[0]).toMatchObject({ outcome: 'skipped', isSymlink: true });
    expect(fs.files.has(CLAUDE_FILE)).toBe(false);
  });

  it('skips dependent link targets instead of creating dangling symlinks when canonical install fails', async () => {
    const fs = new FakeFs();
    const canonicalFile = '/home/u/.agents/skills/a14y/SKILL.md';
    fs.dirs.add('/home/u/.claude');
    fs.dirs.add('/home/u/.cursor');
    fs.failWrite.add(canonicalFile);
    const d = deps(fs);
    expect(await runSkillsCommand({ link: true, output: 'json' }, d)).toBe(1);
    expect(fs.files.has(canonicalFile)).toBe(false);
    expect(fs.links.has('/home/u/.claude/skills/a14y')).toBe(false);
    expect(fs.links.has('/home/u/.cursor/skills/a14y')).toBe(false);
    const report = json(d);
    expect(report.summary.error).toBe(1);
    expect(report.summary.skipped).toBe(2);
  });

  it('skips dependent link targets when canonical is skipped on conflict and does not exist', async () => {
    const fs = new FakeFs();
    const canonicalFile = '/home/u/.agents/skills/a14y/SKILL.md';
    fs.dirs.add('/home/u/.claude');
    fs.links.set(canonicalFile, '/nonexistent/dangling');
    const d = deps(fs);
    expect(await runSkillsCommand({ link: true, output: 'json' }, d)).toBe(1);
    expect(fs.links.has('/home/u/.claude/skills/a14y')).toBe(false);
    expect(json(d).summary.skipped).toBe(2);
  });

  it('restores the previous directory when replacing with a symlink fails', async () => {
    const fs = new FakeFs();
    fs.dirs.add('/home/u/.claude/skills/a14y');
    fs.files.set(CLAUDE_FILE, skill('0.1.0'));
    fs.failSymlink.add('/home/u/.claude/skills/a14y');
    const d = deps(fs);
    expect(
      await runSkillsCommand({ agent: ['claude'], link: true, force: true, output: 'json' }, d),
    ).toBe(1);
    // Original copy must be restored intact!
    expect(fs.dirs.has('/home/u/.claude/skills/a14y')).toBe(true);
    expect(fs.files.get(CLAUDE_FILE)).toBe(skill('0.1.0'));
  });

  it('nodeFs.writeFile writes atomically via a temp file and cleans up on success', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'a14y-atomic-'));
    try {
      const target = path.join(dir, 'SKILL.md');
      await nodeFs.writeFile(target, 'first');
      await nodeFs.writeFile(target, 'second');
      expect(readFileSync(target, 'utf8')).toBe('second');
      expect(readdirSync(dir)).toEqual(['SKILL.md']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('nodeFs.writeFile writes through a leaf symlink atomically without replacing the symlink', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'a14y-symlink-write-'));
    try {
      const dotfilesDir = path.join(root, 'dotfiles');
      const agentDir = path.join(root, 'agent');
      mkdirSync(dotfilesDir);
      mkdirSync(agentDir);

      const realFile = path.join(dotfilesDir, 'SKILL.md');
      writeFileSync(realFile, 'old content', 'utf8');
      const linkPath = path.join(agentDir, 'SKILL.md');
      symlinkSync(realFile, linkPath);

      await nodeFs.writeFile(linkPath, 'new content');

      expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
      expect(readFileSync(realFile, 'utf8')).toBe('new content');
      expect(readFileSync(linkPath, 'utf8')).toBe('new content');
      expect(readdirSync(dotfilesDir)).toEqual(['SKILL.md']);
      expect(readdirSync(agentDir)).toEqual(['SKILL.md']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('nodeFs.writeFile creates the target of a dangling symlink while keeping the symlink intact', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'a14y-dangling-write-'));
    try {
      const targetDir = path.join(root, 'target');
      const linkDir = path.join(root, 'link');
      mkdirSync(targetDir);
      mkdirSync(linkDir);

      const missingTarget = path.join(targetDir, 'SKILL.md');
      const linkPath = path.join(linkDir, 'SKILL.md');
      symlinkSync(path.relative(linkDir, missingTarget), linkPath);

      await nodeFs.writeFile(linkPath, 'created through dangling link');

      expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
      expect(readFileSync(missingTarget, 'utf8')).toBe('created through dangling link');
      expect(readFileSync(linkPath, 'utf8')).toBe('created through dangling link');
      expect(readdirSync(targetDir)).toEqual(['SKILL.md']);
      expect(readdirSync(linkDir)).toEqual(['SKILL.md']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('skill — arguments + telemetry', () => {
  it('defaults to install when no action is given', async () => {
    const fs = new FakeFs();
    const d = deps(fs);
    await runSkillsCommand({ target: TARGET }, d);
    const invoked = d.events.find((e) => e[0] === 'cli_command_invoked');
    expect(invoked?.[1]).toMatchObject({ command: 'skill', action: 'install' });
  });

  it('accepts the install/update/uninstall keywords and rejects others', async () => {
    expect(await runSkillsCommand({ action: 'install', target: TARGET }, deps(new FakeFs()))).toBe(0);
    expect(await runSkillsCommand({ action: 'update', target: TARGET }, deps(new FakeFs()))).toBe(0);
    expect(await runSkillsCommand({ action: 'frobnicate' }, deps(new FakeFs()))).toBe(2);
  });

  it('installs Cursor via --agent (a skills-format agent)', async () => {
    const fs = new FakeFs();
    expect(await runSkillsCommand({ agent: ['cursor'], output: 'json' }, deps(fs))).toBe(0);
    expect(fs.files.has('/home/u/.cursor/skills/a14y/SKILL.md')).toBe(true);
  });

  it('rejects an unknown agent and conflicting --link/--copy with exit 2', async () => {
    expect(await runSkillsCommand({ agent: ['nope'] }, deps(new FakeFs()))).toBe(2);
    expect(await runSkillsCommand({ link: true, copy: true }, deps(new FakeFs()))).toBe(2);
  });
});

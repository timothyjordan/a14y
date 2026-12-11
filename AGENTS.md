# AGENTS.md: a14y (Agent Readability)

Machine-readable invariants for coding agents working in this monorepo. See [CONTRIBUTING.md](./CONTRIBUTING.md) for the full contributor guide.

## Repo boundaries

- **Published scorecards are immutable.** Never modify `packages/core/src/scorecard/v0_*.ts` or mutate an existing `'1.x.x'` entry in a check's `implementations` map. Add a new version entry and pin it in `packages/core/src/scorecard/draft.ts`.
- **Never hand-edit a `README.md`.** Edit sources under `docs/templates/` or `docs/fragments/` and run `npm run docs`.
- **Conventional Commits and branching.** Use Conventional Commits (`chore:`, `docs:`, `ci:`, `test:` do not trigger a release) on branches named `feature/*`, `fix/*`, `refactor/*`, `docs/*`, or `chore/*`.
- **Check ID parity.** Frontmatter `id` in each check doc under `packages/apps/docs/src/content/checks/` must equal its filename and its pin in `packages/core/src/scorecard/draft.ts`.
- **Docs-first for non-trivial rubric changes.** Land a spec PR (check `.md` page, `draft.ts` pin, stub version copy) before opening the implementation PR.
- **Workspace flag syntax.** Always use space form (`--workspace @a14y/core`, `--workspace @a14y/docs`), not `=`.

## Context map

- `.agents/references/scorecard-and-checks.md`: repo layout table, workspace test/doc commands, adding/updating check recipes, `refresh-draft-diff` workflow, and PR definition-of-done checklist.
- `CONTRIBUTING.md`: full contribution guide, docs site authoring, and visual parity rules.
- `RELEASING.md`: release pipeline, Conventional Commit scopes, and release-please mechanics.
- `TESTING.md`: manual smoke-test recipes for the CLI, Chrome extension, and docs site.
- `packages/apps/docs/public/AGENTS.md`: public `AGENTS.md` served to external agents at `a14y.dev` (do not confuse with repo dev rules).

<!-- reporig:start -->
<!-- Managed by /reporig (.agents/reporig.json). Edit outside this fence or run /reporig to reconfigure. -->

## Workflow rules

1. **Sync first:** Check `git status` and pull the latest default branch from origin before starting new work.

2. **Branching:** Create a focused feature branch from the default branch before editing code; never commit directly to `main`.

3. **Intent and planning:** Write and get user approval on a spec and implementation plan in `docs/superpowers/specs/` and `docs/superpowers/plans/` before non-trivial code changes.

4. **Verification oracle:** Verify against written specs as a black-box oracle rather than mirroring implementation details. Cover user-facing UI flows with Playwright E2E tests (see `.agents/references/playwright-e2e.md`).

5. **Pre-commit checks:** Run `npm test`, `npm run test:e2e --workspace @a14y/docs` and confirm green output before committing.

6. **Commit and push cadence:** Commit atomically after each completed plan task; push the feature branch once all planned tasks and local checks pass.

7. **PR and merge gate:** Push feature branch when automated checks pass, open a PR, fix issues until roborev and other CI checks are green, then summarize for the user with testing steps. Never merge without explicit user approval. Confirm GitHub Actions checks pass.

8. **Issue tracking:** Track all work in Linear (project: `a14y`) through `Todo` -> `In Progress` -> `In Review` -> `Done`. Reference exact issue IDs in commits and PRs only when directly addressed.

## Autonomy boundaries

- **Always (autonomous):** Run local read-only repo inspection, linters, typechecks, and test suites.
- **Ask first (human gate):**
  1. Install new third-party dependencies.
  2. Edit applied database migrations or public API contracts.
  3. Modify CI/CD workflows or deployment configurations.
  4. Modify any sibling or external repository.
- **Never (hard stops):**
  1. Commit, print, or expose `.env` files, API keys, tokens, or secrets.
  2. Hand-edit lockfiles or generated directories instead of running the package manager or generator.
  3. Delete or weaken failing spec tests to force a green build without user triage.
  4. Commit directly to `main` or force-push shared branches.
- **Protected paths (ask before editing):** `packages/core/src/scorecard/v0_*.ts`, `README.md`, `packages/**/README.md`.

## Tooling & references

- **SDLC providers:** Source: GitHub (`gh` CLI or GitHub MCP). Issues: Linear (project: `a14y`). CI: GitHub Actions.
- **Vendored skills:** Load repository skills from `.agents/skills/` (linked at `.claude/skills/`; run `/reporig` to reconfigure workflows or update vendored packs).
- **Workflow spine:** Follow `obra/superpowers` skills in `.agents/skills/` across discovery, planning, implementation, and review.
- **Playwright E2E:** Follow `.agents/references/playwright-e2e.md` for selector, fixture, and browser test conventions.
- **Craft and domain packs:** Apply `cloudflare/security-audit-skill`, `trailofbits/skills#appsec`, `blader/humanizer`, `pbakaus/impeccable`, `addyosmani/web-quality-skills` (and 2 more in `.agents/reporig.json`) from `.agents/skills/`.
- **Linear CLI fallback:** Prefer the connected Linear MCP server; when unavailable in remote sessions, read and follow `.agents/references/linear-cli-shim.md` to bootstrap `.agents/references/linear-cli.mjs` (never hardcode keys).

## Writing style

- Use plain, direct English in specs, code comments, commit messages, PR descriptions, and documentation; avoid filler and buzzwords.
- Never use em dashes or spaced hyphens as sentence punctuation; use commas, colons, parentheses, or separate sentences instead.
<!-- reporig:end -->

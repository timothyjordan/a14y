# Scorecard, Checks, and Repo Reference

Detailed repository conventions extracted from root `AGENTS.md`.

## Workspace commands

```sh
npm install
npm run build
npm test                           # every workspace + readme builder
npm test --workspace @a14y/core    # registry + check engine
npm test --workspace @a14y/docs    # mirror integration + coverage gate
npm run docs                       # regenerate READMEs from docs/
```

Use the space form (`--workspace @a14y/core`), not the `=` form, to match the rest of the repo.

## Where things live

| Want to change | Edit |
|---|---|
| A check's logic | `packages/core/src/checks/site/` or `packages/core/src/checks/page/` (camelCase file name; one file may declare several related check ids such as `llmsTxt.ts` declaring `llms-txt.exists`, `.content-type`, `.non-empty`, `.md-extensions`). Add a new `'1.x.x'` entry under `implementations`; do not mutate existing ones. |
| Which checks are on the rubric | `packages/core/src/scorecard/draft.ts` |
| Wire a new check into the registry | `packages/core/src/scorecard/_imports.ts` |
| A check's docs page | `packages/apps/docs/src/content/checks/<id>.md` |
| Prose pages (glossary, privacy, scorecards intro/tail) | `packages/apps/docs/src/content/pages/` |
| Landing page or `/spec/` design | `packages/apps/docs/src/pages/index.astro` and `packages/apps/docs/src/pages/spec.astro` |
| HTML-to-markdown mirror rules | `packages/apps/docs/src/lib/html-to-markdown.ts` (+ test) |
| README content | `docs/templates/` and `docs/fragments/`, then run `npm run docs` |

## Draft diff reconciliation (`refresh-draft-diff`)

If a change touches `packages/core/src/scorecard/draft.ts`, the `refresh-draft-diff` workflow reconciles `packages/core/src/scorecard/draft-changes.json` after merge to `main`. That JSON holds the attribution data the docs site reads to render each diff entry on `/scorecards/draft/` and `/scorecards/draft/changes/`.

The workflow runs on push to `main` (not on PR branches, because auto-committing back to contributor branches fails for fork PRs with read-only `GITHUB_TOKEN`). It regenerates the JSON against the live net diff and opens a separate follow-up PR (`chore/refresh-draft-diff`) for maintainer review.

To preview the would-be JSON before merging, run:

```sh
node scripts/refresh-draft-diff.mjs --local
```

If the post-merge run fails for infra reasons, trigger a catch-up from GitHub Actions (`Refresh draft diff -> Run workflow`).

## Docs-first scorecard split

Non-trivial scorecard changes ship in two PRs:

1. **Spec PR** lands and merges first: the check's `.md` page plus the `draft.ts` pin (and a stub `'1.1.0'` implementation copying the prior version when updating an existing check so the pin resolves and tests stay green).
2. **Implementation PR** replaces the stub with the real `'1.1.0'` handler.

See `CONTRIBUTING.md` ("Docs-first for scorecard changes") for full context.

## Adding a new check (recipe)

For non-trivial additions, split into spec + impl PRs. Steps for the impl PR:

1. Add `packages/core/src/checks/site/<file>.ts` or `packages/core/src/checks/page/<file>.ts` with an `implementations` map keyed by `'1.0.0'`. File name is camelCase; check ids inside it are kebab-case and scoped (e.g. `llms-txt.exists`).
2. Import it in `packages/core/src/scorecard/_imports.ts`.
3. Pin it in `packages/core/src/scorecard/draft.ts`.
4. Add `packages/apps/docs/src/content/checks/<id>.md` with required frontmatter (`id`, `title`, `group`, `scope`, `why`).
5. Run `npm test --workspace @a14y/core` and `npm test --workspace @a14y/docs`.

## Updating an existing check (recipe)

For non-trivial bumps, split into spec + impl PRs. Steps for the impl PR (after the spec PR shipped the `.md` page, `draft.ts` pin bump, and stub `'1.1.0'` copy):

1. In `packages/core/src/checks/site/<file>.ts` or `packages/core/src/checks/page/<file>.ts`, add or replace the `'1.1.0'` (or higher) entry in `implementations`. Leave the existing `'1.0.0'` entry untouched because frozen scorecards reference it by version.
2. Bump the pin in `packages/core/src/scorecard/draft.ts`.
3. Update `packages/apps/docs/src/content/checks/<id>.md` if behavior changed.
4. Run `npm test --workspace @a14y/core` and `npm test --workspace @a14y/docs`.

## Definition of done (PR checklist)

Before opening a PR, confirm:

- [ ] Affected workspace tests pass.
- [ ] No `v0_*.ts` file was modified.
- [ ] If a check changed: `draft.ts` pin, content file, and `_imports.ts` are all consistent.
- [ ] If `.astro` or global CSS changed: class-name audit diff is empty or intentional (see `CONTRIBUTING.md` -> "Visual / design parity").
- [ ] If anything under `docs/templates/` or `docs/fragments/` changed: `npm run docs` was run and regenerated READMEs are committed.
- [ ] If `draft.ts` changed: you previewed reconciled `packages/core/src/scorecard/draft-changes.json` with `node scripts/refresh-draft-diff.mjs --local`.
- [ ] If non-trivial rubric change: docs-first split was used (spec PR landed before impl PR).
- [ ] Commits follow Conventional Commits.

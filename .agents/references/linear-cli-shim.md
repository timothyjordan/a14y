# Linear CLI Fallback for Remote Agent Sessions

When a Linear MCP server is connected in the current session, use the MCP tools directly. When no Linear MCP server is connected (such as in a remote cloud or Antigravity workspace without interactive MCP OAuth), bootstrap and use `.agents/references/linear-cli.mjs`.

Default Linear project hint for this repository: `a14y`.

## Sharing a key across all chats in a project

To authenticate automatically across every chat in a remote Antigravity project without pasting a secret into chat, add a private project file resource named `linear-key.txt` (recommended because macOS and web file pickers hide dotfiles) or `.linear-key` containing only your Linear personal API key. Both filenames are ignored in `.gitignore`. Never print key contents, copy key files into tracked repository paths, or commit them.

## Session bootstrap steps

1. Resolve the Antigravity data directory with `APP_DATA_DIR="${ANTIGRAVITY_APP_DATA_DIR:-$HOME/.gemini/jetski}"`, create `"$APP_DATA_DIR/bin"` (`mkdir -p "$APP_DATA_DIR/bin"`), and ensure `"$APP_DATA_DIR/bin"` is exported on `PATH` in `~/.bashrc`.
2. If `"$APP_DATA_DIR/bin/linear"` is missing or older than `.agents/references/linear-cli.mjs`, copy `.agents/references/linear-cli.mjs` to `"$APP_DATA_DIR/bin/linear"` and run `chmod +x "$APP_DATA_DIR/bin/linear"` if permitted by the filesystem (otherwise invoke via `node "$APP_DATA_DIR/bin/linear"`).
3. Check for existing credentials in order before asking the user: `$LINEAR_CLI_API_KEY`, `$LINEAR_CLI_API_KEY_FILE`, `"$APP_DATA_DIR/linear-token"`, `linear-key.txt` or `.linear-key` in `~/upload/`, `~/`, or the current working directory (untracked only), and lowest-precedence fallback `$LINEAR_API_KEY` or `$LINEAR_API_KEY_FILE`. The CLI automatically resolves those sources in precedence order, and uses `$LINEAR_CLI_API_URL` (never `$LINEAR_API_URL`) for custom endpoints. Also check `<project_resources>` for a mounted `linear-key.txt` or `.linear-key` file.
4. If a key file is mounted at a `<project_resources>` path outside `~/upload/`, `~/`, or the current directory, persist it to `"$APP_DATA_DIR/linear-token"` (`0600`) with `linear auth-key --from-file <path>` (or set `$LINEAR_CLI_API_KEY_FILE`). For key files already in `~/upload/`, `~/`, or the current directory, you can rely on automatic resolution or persist them with `linear auth-key --from-file <path>` (or `linear auth-key --stdin` / `linear auth-key -`) so the raw key never appears in command-line arguments or shell history.
5. Only if no environment variable, saved token, or mounted key file exists, ask the user to attach a private `linear-key.txt` (or `.linear-key`) project resource, run `linear auth-key` (no-echo prompt), `linear auth-key --from-file <path>`, or `linear auth-key --stdin` / `linear auth-key -` in their own terminal, or write `"$APP_DATA_DIR/linear-token"` (`0600`) directly. Never ask the user to paste an API key into chat, and never hardcode, print, copy into tracked paths, or commit API keys.
6. Register or update any persistent `linear` skill so future remote sessions follow the same auto-discovery rules: call Antigravity's `save_skill` tool with `overwrite: true` when available, or write `~/.gemini/config/skills/linear/SKILL.md` as a local fallback, documenting `"$APP_DATA_DIR/bin/linear"` commands, automatic key file discovery (`linear-key.txt` / `.linear-key` and `linear auth-key --from-file <path>`), and the `Todo` -> `In Progress` -> `In Review` -> `Done` workflow.
7. Verify authentication and workspace access by running `linear me` and `linear projects`.

## Supported `linear` CLI commands

| Command | Purpose |
|---|---|
| `linear auth-key --from-file <path>` | Read key from a file without exposing it in argv, verify viewer, and save `<APP_DATA_DIR>/linear-token` (`0600`) |
| `linear auth-key --stdin` / `linear auth-key -` | Read key from stdin, verify viewer, and save `<APP_DATA_DIR>/linear-token` (`0600`) |
| `linear auth-key` | Prompt interactively (no echo on TTY), verify viewer, and save `<APP_DATA_DIR>/linear-token` (`0600`) |
| `linear auth-key <YOUR_LINEAR_API_KEY>` | Verify viewer identity and save `<APP_DATA_DIR>/linear-token` (`0600`; legacy fallback) |
| `linear me` / `linear whoami` | Print authenticated Linear user (`--json` supported) |
| `linear teams [--json]` | List workspace teams |
| `linear projects [--json]` | List workspace projects and linked teams |
| `linear states [--team <KEY>] [--json]` | List workflow states (case-insensitive team filter) |
| `linear labels [--team <KEY>] [--json]` | List team and workspace-wide issue labels |
| `linear issues` / `linear list` `[filters] [--json]` | Filter by `--project`, `--team`, `--state`, `--assignee`, `--label`, `--limit` |
| `linear view <ISSUE-ID> [--json]` | Show issue metadata, labels, branchName, description, and comments |
| `linear create --title <text> [options] [--json]` | Create issue (defaults `--state "Todo"` and `--assignee "me"`, inferring team from single-team `--project` and requiring `--team` on multi-team projects; supports `--label`) |
| `linear state <ISSUE-ID> "<state-name>" [--json]` | Case-insensitively resolve state on the issue team and update |
| `linear update <ISSUE-ID> [options] [--json]` | Update `--state`, `--title`, `--description`, `--project`, `--assignee`, `--priority`, `--label`, or `--add-label` |
| `linear comment <ISSUE-ID> "<text>" [--json]` | Post a Markdown comment on an issue |
| `linear graphql "<query>" ['{"var":"val"}']` | Run raw GraphQL query or mutation against Linear |

Accepted `--assignee` values: `me`, `none`, email address, display name, or user UUID.

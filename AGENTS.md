# AGENTS.md: instructions for agents working on this extension

Read by Claude Code (via `CLAUDE.md`) and by OpenCode. Applies to every harness worker.

## What this is

A private VS Code extension, "OpenCode Chat". It is a sidebar chat panel that drives the OpenCode CLI **1.19.6** (`opencode serve`) through the SDK `@opencode-ai/sdk@1.19.6` (API **v1**). The goals are in `docs/PLAN.md`: a tool close to Claude Code and GitHub Copilot Chat. The plan is written in Portuguese; the task IDs and acceptance criteria are what matter.

## Commands

```powershell
npm run typecheck   # tsc --noEmit (strict)
npm run build       # esbuild -> dist/extension.js
npm test            # unit tests (node:test)
npm run package     # vsix (typecheck + build + vsce)
```

The harness gates run `typecheck`, `build` and `test`. A task is done only when all three pass.

## Architecture

| File | Role |
|---|---|
| `src/extension.ts` | activation, command registration |
| `src/server.ts` | `opencode serve` process (port 4096, basic auth with a random password) |
| `src/opencodeClient.ts` | `OpencodeBridge`: SDK v1, SSE with reconnect, event conversion for the UI |
| `src/chatView.ts` | `ChatViewProvider`: webview, session state, actions |
| `src/context.ts` | editor selection and file as chips |
| `src/protocol.ts` | **webview <-> extension contract** (single source of truth) |
| `src/bridgeTypes.ts` | **bridge <-> view contract** |
| `src/core/` | pure logic, no `vscode` import, unit-tested |
| `media/chat.js`, `media/chat.css` | webview UI, plain JS, no dependencies |

## Rules

1. **Contracts first.** A new message between webview and extension is added to `src/protocol.ts` and handled on both sides in the same task. `media/chat.js` has no types: field names must match exactly.
2. **SDK v1 only.** Import from `@opencode-ai/sdk`, never `@opencode-ai/sdk/v2`. Before using an endpoint, confirm it in `node_modules/@opencode-ai/sdk/dist/gen/sdk.gen.d.ts`. Do not invent fields: read `types.gen.d.ts`.
3. **Pure logic outside `vscode`.** Testable code lives in `src/core/` and does not import `vscode`. Tests live in `test/unit/*.test.ts` and run with `node --test` (Node 24, TypeScript without compilation).
4. **Safe webview.** The CSP is `script-src 'nonce-…'`: no `innerHTML` with unescaped text, no inline scripts, no remote resources. External links are opened by the extension (`vscode.env.openExternal`), and only `http`/`https`.
5. **Paths.** A file is opened or edited only if it is inside a workspace folder (`isInsideFolders` with the real-path resolver).
6. **UI text in European Portuguese (pt-PT).** All user-visible strings stay in pt-PT. Code comments may be in Portuguese or English; match the surrounding file. Files are UTF-8 without BOM. Do not use PowerShell `ConvertTo-Json`/`Set-Content` to edit JSON: it breaks accented characters.
7. **Dependencies.** Do not add runtime dependencies. Dev dependencies only when the task asks for them.
8. **Scope.** Do only the requested task. If you find another bug, record it in the report and do not fix it.
9. **Git.** No commit, push, `git checkout` or `git reset`. The orchestrator handles git.
10. **Secrets.** Do not read or copy `.env`, the proxy credential file, or `~/.claude/settings.json`.
11. **Real-server scripts** (`test/e2e/`) run in a temporary folder outside any git repo (`os.tmpdir()`), guarded by `git rev-parse`. Never run them inside this repo: `session.revert`/`unrevert` restore whole-project snapshots.

## Report at the end of every task

Write `harness/runs/<ID>.md` (in English) with:
- what changed (one line per file, and why);
- the result of `npm run typecheck`, `npm run build` and `npm test`;
- what is left undone or unverified;
- bugs found outside the scope.

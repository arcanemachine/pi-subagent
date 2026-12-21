# Agent Instructions

## Workflow

ALWAYS commit when a task is completed.

## Verification

Run before completion:

```bash
npm run format:check
npm run typecheck
npm run test
npm run build
npm pack --dry-run
```

## Commit Style

Match existing commits:

- `chore: add pi-package manifest and update README`
- `style: add separators around report output`
- `fix: resolve TypeScript types and add dev dependency`

## Critical Implementation Notes

- Sub-agents run via `pi --mode rpc` with `--no-session` or `--fork`
- Built-in current-session fork agent name `fork` is reserved; its children keep the parent's tool registration to preserve prompt cache, reuse the parent's provider session-affinity headers and `prompt_cache_key`, and block `subagent_*` calls except `subagent_complete` without changing the tool set
- Fork prompts frame the child as the same assistant forked into a parallel branch; inherited history is background context only, not the assignment
- Always kill processes on `session_before_switch` (reason: "new")
- Widget updates use `ctx.ui.setWidget()` and `ctx.ui.setStatus()`

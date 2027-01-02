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

Inside a sub-agent, unset the inherited variables or many tests fail: `env -u PI_SUBAGENT_CHILD -u PI_SUBAGENT_DISABLE_RECURSION -u PI_SUBAGENT_FORK_CHILD -u PI_SUBAGENT_FORK_MAY_NEST -u PI_SUBAGENT_FORK_PARENT_SESSION_ID -u PI_SUBAGENT_KEEP_ALIVE npm run test`.

## Commit Style

Match existing commits:

- `chore: add pi-package manifest and update README`
- `style: add separators around report output`
- `fix: resolve TypeScript types and add dev dependency`

## Critical Implementation Notes

- Sub-agents run via `pi --mode rpc` and save their sessions in `~/.pi/agent/sessions/subagents/`; those started with `--fork` from a string `fork` use Pi's normal folder
- Built-in current-session fork agent name `fork` is reserved; its children keep the parent's tool registration to preserve prompt cache, reuse the parent's provider session-affinity headers and `prompt_cache_key` (only when the fork runs on the parent's model), and block `subagent_*` calls except `subagent_complete` without changing the tool set, unless `allowNestedSubagents` is on. The parent decides that at spawn (`PI_SUBAGENT_FORK_MAY_NEST` and the wording of the assignment), since the child may not trust the project's settings
- A child's `subagent` status, sent over RPC, tells the parent that the child's own agents still run. Until they finish, `agent_settled` does not count as completion. Steer such a waiting child with `prompt`: Pi only queues a `steer` between turns, and a queued message stops the nested completion from starting the next turn
- Same-model `claude-bridge` forks also copy the bridge's saved session state to the child's session ID and pass on the parent's exact system prompt. This depends on the bridge's private file format: if it changes, forks still run but miss the cache on their first request
- While the parent is idle, `ctx.getSystemPrompt()` lacks the text extensions add per run, so forks use the prompt saved at `agent_end`. After a restart or `/reload` there is none until the first run, and an idle fork then misses the cache
- `agy` forks always start uncached. Giving the child a copy of the parent's `agy` conversation (its SQLite file under a new ID, plus a resume record) does resume it, but still reads nothing from the cache, so it is not worth building
- Fork prompts frame the child as the same assistant forked into a parallel branch; inherited history is background context only, not the assignment
- Reusable agents (the default, including the built-in `fork`; never string-`fork` profiles; `reusable: false` on the type or the spawn opts out) stay alive in `idle` after successful completion; `PI_SUBAGENT_KEEP_ALIVE=1` makes `subagent_complete` skip `ctx.shutdown()`, idle agents are excluded from `maxActiveSubagents` and limited by `maxIdleSubagents` (least recently used closed first), and continuation sends a follow-up prompt over the same RPC process
- `<parent session ID>.open.json` beside the sub-agents' sessions holds what it takes to start each open agent again. An agent leaves it when it is closed on purpose, not when Pi or its own process dies. Two Pi processes with the same session are not supported: the second lists the first one's agents as stopped. `pi-claude-bridge` saves no state when a turn ends with `subagent_complete` and the process then exits, so a resumed agent misses the cache there
- Per-agent `tools`/`excludeTools` map to Pi `--tools`/`--exclude-tools` CLI flags; built-in `fork` never applies them so the parent tool set and cache prefix stay intact
- Always kill processes on `session_before_switch` (reason: "new")
- Widget updates use `ctx.ui.setWidget()` and `ctx.ui.setStatus()`

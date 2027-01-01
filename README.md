# pi-subagent

<p align="center">
  <img src="https://raw.githubusercontent.com/arcanemachine/pi-subagent/main/logo.jpg" alt="pi-subagent logo" width="250" />
</p>

A [Pi](https://pi.dev) extension for delegating work to configurable sub-agents.

Give each sub-agent its own model, thinking level, instructions, and time budget. Pi can launch several at once, continue other work while they run, and receive each result automatically. A live fleet window lets you inspect, steer, stop, and review them without leaving the session.

> Like this extension? See [my other Pi extensions](https://github.com/arcanemachine/pi-projects).

## Requirements

- Pi 1.10.0 or later
- A model configured in Pi
- Node.js 22.19.0 or later for package development

## Installation

From npm:

```bash
pi install npm:@arcanemachine/pi-subagent
```

From GitHub:

```bash
pi install git:github.com/arcanemachine/pi-subagent
```

For local development:

```bash
pi -e ./src/index.ts
```

Restart Pi after installation, or use `/reload` in an existing session.

## Quick start

pi-subagent works without a sub-agent configuration. When `pi-subagent.agents` is missing or empty, use the built-in `default` type:

```text
/subagent spawn:default Review these changes and report any problems
```

The default sub-agent uses the model and thinking level active in the current Pi session. Run `/subagent` to view, steer, stop, and review active sub-agents.

The default type is available only when no custom agent types are configured. Once you add custom types, use their names instead.

A built-in `fork` type is also available by default. It starts from the current session's active branch and inherits the current model and thinking level. It can optionally run on another model or thinking level for that spawn:

```text
/subagent spawn:fork Review these changes and report any problems
/subagent spawn:fork model:provider/model thinking:high Review these changes
```

Unlike `default`, `fork` remains available alongside custom agent types. Set `allowForkSubagent` to `false` to hide and disable it.

For different models, instructions, or session forks, define one or more custom agent types in Pi's global `~/.pi/agent/settings.json`:

```json
{
  "pi-subagent": {
    "agents": {
      "research": {
        "model": "provider/model",
        "thinkingLevel": "high",
        "tools": ["read", "grep", "find", "ls"],
        "whenToUse": "Research, source gathering, and focused investigation",
        "extraContext": "Stay focused on your work. Do not expand scope."
      }
    }
  }
}
```

Replace `provider/model` with a model available in your Pi configuration, then reload Pi. The command returns immediately. When the sub-agent finishes, its result is delivered back into the parent conversation automatically.

`model` is optional: when omitted, the agent uses the active model of the Pi session that spawns it. `thinkingLevel` inherits the parent's current thinking level when omitted.

You can also ask Pi to delegate work naturally, for example:

> Use the research sub-agent to investigate this API while you continue reviewing the implementation.

## Commands

| Command                                                                                   | Action                                     |
| ----------------------------------------------------------------------------------------- | ------------------------------------------ |
| `/subagent`                                                                               | Open the live sub-agent fleet              |
| `/subagent fleet`                                                                         | Open the same fleet window                 |
| `/subagent list`                                                                          | Show the available agent types             |
| `/subagent spawn:<agent> [model:<pattern>] [thinking:<level>] [timeout:<seconds>] <task>` | Start a configured or built-in sub-agent   |
| `/subagent steer <id\|all> <guidance>`                                                    | Redirect one or every running sub-agent    |
| `/subagent open <id>`                                                                     | Show a `pi --fork` command for a sub-agent |
| `/subagent kill <id>`                                                                     | Stop one running sub-agent                 |
| `/subagent killall`                                                                       | Stop every running sub-agent               |

Agent names are exact configuration keys. `fork` is reserved for the built-in current-session fork type and cannot be configured under `agents`. A spawn request cannot override a configured agent's model or session fork; `model` and `thinking` (`model` and `thinking_level` in `subagent_spawn`) are accepted only for `fork`.

## Live fleet

The fleet presents each sub-agent as a small, selectable Pi session. It shows the current activity, streamed response preview, elapsed time, context usage, and final result when available.

The list shows the time and context size of working agents (`01m10s·0.070Mt`, in million tokens), and the state of the others:

- **Idle:** finished, and ready for more work.
- **Done:** finished and closed. You can still open a copy.
- **Stopped:** stopped before it finished.
- **Failed:** ended with an error.

| Key                     | Action                                                |
| ----------------------- | ----------------------------------------------------- |
| `↑` / `↓`, `j` / `k`    | Select a sub-agent                                    |
| `Page Up` / `Page Down` | Scroll the selected session                           |
| `s`                     | Steer a running agent or continue an idle one         |
| `o`                     | Show a `pi --fork` command for the selected sub-agent |
| `x` / `X`               | Stop the selected sub-agent / all running             |
| `r` / `R`               | Remove the selected result / all finished             |
| `h` or `?`              | Explain the states and keys                           |
| `Escape`                | Cancel the current action or close the fleet          |

Stopping and removal require confirmation. Starting and running agents can be steered or stopped; idle reusable agents can be continued with `s` or stopped; completed, errored, and stopped agents can be removed. The fleet retains the 20 most recent finished sessions without keeping their child processes alive, while idle reusable agents stay live up to the idle limit (least recently used closed first), with closed agents remaining in finished history.

## Open a sub-agent as a session

`/subagent open <id>`, or `o` in the fleet, shows a `pi --fork` command that continues a running, idle or finished sub-agent in its own Pi session.

- The new session is a copy, so a running sub-agent keeps working.
- Run the command in the same directory, because the new session works where you start it.
- It is a normal session with your usual tools. After an ordinary sub-agent, the first message therefore misses the prompt cache once.
- Sub-agents save their sessions in `~/.pi/agent/sessions/subagents`. `pi -c` and `/resume` skip them, unless you press `Tab` in `/resume` to show all directories. Agents with a string `fork` use Pi's normal session folder instead. Nothing is deleted automatically.

## Agent tools

These tools let Pi manage sub-agents from the conversation. You normally do not need to call them yourself.

| Tool                  | Purpose                                                      |
| --------------------- | ------------------------------------------------------------ |
| `subagent_spawn`      | Start one configured sub-agent and return immediately        |
| `subagent_continue`   | Continue an idle reusable agent with a direct follow-up task |
| `subagent_list_types` | List configured agent types and their usage guidance         |
| `subagent_steer`      | Send follow-up guidance to one running agent or all of them  |
| `subagent_checkin`    | Ask one running agent for a brief progress report            |
| `subagent_status`     | Inspect structured live status when an update is needed      |
| `subagent_kill`       | Stop one running sub-agent                                   |

Sub-agents report completion automatically. Pi should never poll for progress or completion by any means, including status checks, sleep commands, or wait loops; `subagent_status` remains available for a one-time inspection rather than repeated waiting.

Reusable agents are advertised on spawn and completion. Use `subagent_continue` only for a direct follow-up to an idle reusable agent's existing task or context; use `subagent_spawn` for new or unrelated work. `subagent_checkin` is requester-initiated: the child reports once via its child-only `subagent_report` tool and continues working; reports without a pending check-in are ignored. Check-in is independent of reuse and unavailable to current-session fork agents or when `tools`/`excludeTools` removes `subagent_report` or `subagent_complete`.

Both `subagent_spawn` and `subagent_continue` accept an optional `title`, a short subject to show instead of the first line of the task.

## Configuration

The extension reads the `pi-subagent` namespace from Pi's normal settings files:

- Global: `~/.pi/agent/settings.json`
- Project: `<project>/.pi/settings.json`

Trusted project settings are deep-merged over global settings, including individual agent properties. Project settings are ignored when the project is not trusted.

Configuration keys use camelCase. Unknown keys are rejected with an error naming the key.

### Agent types

Each entry under `agents` defines one agent type:

| Property        | Required | Description                                                                                         |
| --------------- | -------- | --------------------------------------------------------------------------------------------------- |
| `model`         | No       | Exact `provider/model` used by the child; inherits the spawning session's active model when omitted |
| `thinkingLevel` | No       | Child thinking level; inherits the parent's current level when omitted                              |
| `whenToUse`     | No       | Description shown by `subagent_list_types` and spawn command completion                             |
| `extraContext`  | No       | Additional instructions prepended to every task for this agent type                                 |
| `fork`          | No       | Pi session ID or snapshot path used as the child's starting context                                 |
| `reusable`      | No       | Keep successful runs alive as idle (default `true`); `false` makes every run one-shot               |
| `tools`         | No       | Tool allowlist passed to Pi's `--tools` flag (names, patterns, or `+`/`-` entries)                  |
| `excludeTools`  | No       | Tool denylist passed to Pi's `--exclude-tools` flag (names or patterns)                             |
| `extraArgs`     | No       | More command-line arguments for the child's Pi, such as flags of your other extensions              |

Supported thinking levels are `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`. Pi may clamp a level that the selected model does not support.

The built-in `fork` agent type starts the child from the current session's active branch and inherits the session's model and thinking level. It is enabled by default; set `allowForkSubagent` to `false` to hide and disable it. The current session must be persisted to disk; ephemeral `--no-session` sessions, and sessions not yet persisted, cannot be forked.

To preserve the parent's prompt cache and provider routing affinity on the child's first turn, a fork on the parent's current model starts with the same prompt and tool set as the parent and reuses the parent's provider session-affinity headers (including OpenCode's `x-opencode-session`) and `prompt_cache_key` when they match the child session ID. If the fork is requested mid-turn, any unfinished trailing assistant tool-call message is left out of the fork point. Forked children are framed as the same assistant forked into a parallel branch, with the inherited transcript as background context only. They submit their deliverable as a normal final response. By default they cannot spawn or manage sub-agents or use subagent tools; `allowNestedSubagents` lets them. The tools stay listed either way, so the setting does not affect the prompt cache.

`fork` accepts optional per-spawn model and thinking-level overrides in both the command (`model:<pattern>`, `thinking:<level>`) and `subagent_spawn` (`model`, `thinking_level`). The model pattern uses Pi's `--model` syntax and is resolved by the child Pi process, including the optional `:<thinking>` suffix (an explicit `thinking`/`thinking_level` wins over the suffix). When neither is given, the fork inherits the parent's current model and thinking level; Pi is told to keep it that way unless there is a good reason, such as you asking. A fork on another model cannot reuse the parent's prompt cache or session-affinity setup, and its history must fit the new model's context window; a thinking-level-only change keeps the same-model cache setup.

Like other agents, a fork stays alive as `idle` for direct follow-ups unless `subagent_spawn` passes `reusable: false`. Follow-ups run in the same child session, so they extend the cached prefix instead of forking the parent again; the fork does not see parent messages added after it was spawned.

With Pi's `notices.cacheMisses` setting on, you are also warned when a sub-agent's request re-bills 20k or more tokens that should have been cached. For a same-model fork this includes its first request, compared with the parent's last one. The warning is only shown to you, not to the model. Forks on `agy` models always miss, because `pi-agy-bridge` replays the history into a new conversation.

A string `fork` follows Pi's native `--fork` behavior. Relative paths are resolved from the project working directory. Every agent saves its session; see [Open a sub-agent as a session](#open-a-sub-agent-as-a-session). Snapshots created by [`pi-session-snapshot`](https://github.com/arcanemachine/pi-session-snapshot) can be used as fork sources. Any profile with a string `fork` is one-shot and ignores `reusable`, including at spawn time.

Agents are reusable by default. Set `reusable` to `false` on an agent type to forbid reuse, or let `subagent_spawn` pass `reusable: false` for a single one-shot run. Reusable agents stay alive as `idle` after a successful completion and accept follow-up tasks through `subagent_continue` or the fleet panel. Their initial prompt does not mention reuse; continuation prompts tell them the earlier transcript is context for a follow-up task. Idle agents do not count toward `maxActiveSubagents`; at most `maxIdleSubagents` (default `3`) are kept, closing the least recently used ones when exceeded (`0` makes every agent one-shot). Closed agents remain in finished fleet history with their result, and `subagent_continue` tells you to spawn a new agent. Idle agents are stopped when the parent session ends.

Use `tools` to restrict an agent to an allowlist, or `excludeTools` to block specific tools. These map to Pi's `--tools` and `--exclude-tools` flags, so patterns such as `mcp__*` and `+name`/`-name` modifiers work the same way. An allowlist keeps MCP tools unless an entry starts with `mcp__`; use `excludeTools` to block all MCP tools. Restrictions apply to ordinary agents and string-`fork` profiles; the built-in `fork` keeps the parent's tool set to preserve its prompt-cache prefix. If `subagent_complete` is excluded, the child falls back to its final assistant response.

Use `extraArgs` to start an agent type with more Pi arguments, each as its own string. For example, with [pi-supercompact](https://github.com/arcanemachine/pi-supercompact), `"extraArgs": ["--supercompact-agent-allow"]` lets the agent compact its own context. They come last, are passed on as they are, and do not apply to the built-in `fork`.

### Runtime controls

| Setting                     | Default   | Behavior                                                                                      |
| --------------------------- | --------- | --------------------------------------------------------------------------------------------- |
| `maxActiveSubagents`        | Unlimited | Reject new spawns after the configured concurrency limit is reached                           |
| `maxIdleSubagents`          | `3`       | Keep at most this many idle reusable agents; close least recently used first (`0` keeps none) |
| `defaultTimeoutSeconds`     | `600`     | Give each child a default time budget and ask it to wrap up when reached                      |
| `allowNestedSubagents`      | `false`   | Allow spawned children, forks included, to use this extension's own sub-agent tools           |
| `allowForkSubagent`         | `true`    | Enable the built-in `fork` current-session sub-agent type                                     |
| `hideDefaultSubagentFooter` | `false`   | Hide the reminder shown below default-agent spawn messages                                    |

`maxActiveSubagents` accepts positive integers up to 100. Requests above the limit are rejected rather than queued. `maxIdleSubagents` accepts integers from 0 to 100; only idle agents whose completion has already been delivered are closed, and the agent that just finished is kept unless the limit is 0.

When the built-in `default` type is active, spawn messages show a short reminder about custom configuration. Set `hideDefaultSubagentFooter` to `true` to hide it. The reminder is shown only in the user-facing spawn display, not in the tool result sent to the model.

`defaultTimeoutSeconds` is a finishing budget, not a hard process kill. The extension warns the child as the deadline approaches and asks it to submit its best available result when time expires. Use `subagent_kill` when a child must be stopped immediately. A spawn can override the budget with `timeout_seconds` in the tool or `timeout:<seconds>` in the command.

Nested sub-agents are disabled by default to prevent unplanned recursive fan-out. Set `allowNestedSubagents` to `true` only when you explicitly want children, including current-session forks, to delegate further work. The setting is read when a child is spawned. Each child manages only the agents it spawned itself, and limits such as `maxActiveSubagents` count per session, not across levels. A child that ends its turn while its own agents still run is not finished: its result is the response after they are done, or the one it gives when its time budget runs out. Stopping a child stops its agents too.

## Completion and lifecycle

Ordinary children receive the child-only `subagent_complete` tool for returning their final deliverable. Current-session forks skip that extra tool to keep the parent's tool set and prompt cache intact; they return the deliverable as a normal final response. If any child finishes with an ordinary final response instead, that response is used as a fallback. Empty, errored, aborted, or truncated responses are reported as failures rather than silently treated as complete.

Successful reusable agents stay alive in `idle` status instead of exiting, and each `subagent_continue` run reports completion normally with the same agent ID. When more than `maxIdleSubagents` are idle, the least recently used idle agents are closed without extra notifications; their results and activity remain in the recent fleet history. Non-reusable agents, errored agents, and stopped agents leave active status and remain available in the recent fleet history. Switching or starting a new parent session stops current children, including idle ones, and clears the recent fleet history; reloading the extension preserves running and idle sub-agents plus recent fleet history, and queues completions until reload startup finishes. If a reload fails to load the extension, a 60-second watchdog stops orphaned children.

Activity and response previews are kept in bounded memory. Each sub-agent runs as a separate Pi child process and saves its session; forked agents preserve the source session context. Current-session forks use a temporary branch-only fork source that is removed once the child goes idle or exits.

## Development

```bash
npm install --ignore-scripts --workspaces=false
npm run format:check
npm run typecheck
npm run test
npm run build
npm pack --dry-run
```

Pi loads the TypeScript entrypoint directly from `src/index.ts`; no compiled runtime artifact is required.

## License

MIT

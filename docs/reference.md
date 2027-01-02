# pi-subagent Reference

Options, commands, fleet keys, agent tools, and limits for `pi-subagent`.

## Commands

| Command                                                                                   | Action                                     |
| ----------------------------------------------------------------------------------------- | ------------------------------------------ |
| `/subagent` or `/subagent fleet`                                                          | Open the live fleet window                 |
| `/subagent list`                                                                          | Show available agent types                 |
| `/subagent spawn:<agent> [model:<pattern>] [thinking:<level>] [timeout:<seconds>] <task>` | Start a configured or built-in sub-agent   |
| `/subagent steer <id\|all> <guidance>`                                                    | Redirect one or all running sub-agents     |
| `/subagent open <id>`                                                                     | Show a `pi --fork` command for a sub-agent |
| `/subagent kill <id>`                                                                     | Stop one running or idle sub-agent         |
| `/subagent killall`                                                                       | Stop all running and idle sub-agents       |

- Agent names are exact keys under `pi-subagent.agents`.
- `default` is only available when `pi-subagent.agents` is missing or empty; it inherits the parent session's model and thinking level.
- `fork` is reserved for the built-in current-session fork and cannot be configured under `agents`. It remains available alongside custom types unless `allowForkSubagent` is `false`.
- Spawn options (`model:`, `thinking:`, `timeout:`) must appear before `<task>`; after the task text they are treated as part of the task.
- `model` and `thinking` (`model` and `thinking_level` in `subagent_spawn`) are accepted only for `fork`. Spawn requests cannot override a configured agent's model or session fork.

## Live fleet window

Working agents show elapsed time and context size (`01m10s·0.070Mt`, in million tokens). Other states show a label:

- **Idle:** finished and ready for a follow-up.
- **Done:** finished and closed; you can still open a copy.
- **Stopped:** stopped before finishing, or open when you quit Pi. Continue the latter with `s`.
- **Failed:** ended with an error.

| Key                     | Action                                                           |
| ----------------------- | ---------------------------------------------------------------- |
| `↑` / `↓`, `j` / `k`    | Select a sub-agent (`Home` / `End` for first / last)             |
| `Page Up` / `Page Down` | Scroll the selected session                                      |
| `s`                     | Steer a running agent, or continue an idle or resumable one      |
| `o`                     | Show a `pi --fork` command for the selected sub-agent            |
| `x` / `X`               | Stop the selected agent / all running and idle agents            |
| `r` / `R`               | Remove the selected Done, Stopped, or Failed agent / all of them |
| `h` or `?`              | Show state and key help                                          |
| `Escape`, `q`, `Ctrl+C` | Cancel the current action or close the fleet                     |

Stopping and removal require confirmation (`Enter`, `y`, or `Y`; `Escape` cancels). The fleet retains the 20 most recent finished sessions.

## Opening a sub-agent as a session

`/subagent open <id>` or `o` in the fleet prints a `pi --fork` command to continue any running, idle, or finished sub-agent in its own Pi session:

- The new session is a copy, so a running sub-agent keeps working.
- Run the command from the same directory, because the new session works where you start it.
- It opens as a normal session with your usual tools, so after an ordinary sub-agent the first message misses the prompt cache once.
- Sub-agents save sessions in `~/.pi/agent/sessions/subagents`. `pi -c` and `/resume` skip them unless you press `Tab` in `/resume` to show all directories. Agents configured with a string `fork` use Pi's normal session folder instead. Nothing is deleted automatically.

## Agent tools

Pi uses these tools from the conversation:

| Tool                  | Purpose                                                      |
| --------------------- | ------------------------------------------------------------ |
| `subagent_spawn`      | Start a sub-agent and return immediately                     |
| `subagent_continue`   | Send a direct follow-up to an idle or resumable agent        |
| `subagent_list_types` | List available agent types and their usage guidance          |
| `subagent_steer`      | Send guidance to one running agent or `all`                  |
| `subagent_checkin`    | Ask one running agent for a brief progress report            |
| `subagent_status`     | Inspect structured live status (one-time check, not polling) |
| `subagent_kill`       | Stop one running or idle sub-agent                           |

- **No polling:** Sub-agents report completion automatically; Pi should not poll with `subagent_status`, sleeps, or wait loops.
- **Titles:** `subagent_spawn` and `subagent_continue` accept an optional `title` shown instead of the first line of the task.
- **Continuation:** Use `subagent_continue` only for a direct follow-up to the existing work of an idle or resumable agent; use `subagent_spawn` for unrelated work. Continued runs use `defaultTimeoutSeconds`.
- **Check-ins:** `subagent_checkin` requests one progress report while the agent keeps working. It is unavailable to current-session `fork` agents or when `tools`/`excludeTools` removes `subagent_report` or `subagent_complete`.

## Configuration

Settings are read from the `pi-subagent` namespace in `~/.pi/agent/settings.json` (global) and `<project>/.pi/settings.json` (project). Trusted project settings are deep-merged over global settings, including individual agent properties; untrusted project settings are ignored. Keys use camelCase, and unknown keys fail with an error naming the key.

### Agent type properties (`agents.<name>`)

| Property        | Required | Description                                                                                                                  |
| --------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `model`         | No       | `provider/model` for the child; inherits parent's active model when omitted                                                  |
| `thinkingLevel` | No       | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max` (inherits parent when omitted; Pi may clamp unsupported levels) |
| `whenToUse`     | No       | Guidance shown by `subagent_list_types` and command completion                                                               |
| `extraContext`  | No       | Instructions prepended to every task for this type                                                                           |
| `fork`          | No       | Pi session ID or snapshot path used as starting context (string only; boolean is rejected)                                   |
| `reusable`      | No       | Keep successful runs alive as `idle` (default `true`); `false` makes every run one-shot                                      |
| `tools`         | No       | Tool allowlist passed to `--tools` (names, patterns, or `+name`/`-name` modifiers)                                           |
| `excludeTools`  | No       | Tool denylist passed to `--exclude-tools` (names or patterns)                                                                |
| `extraArgs`     | No       | Extra Pi CLI flags appended last as-is (array of non-empty strings)                                                          |

- **`tools` and `excludeTools`:** Support patterns such as `mcp__*` and `+name`/`-name` modifiers (cannot mix plain names with `+`/`-`, and modifiers must be exact names). An allowlist keeps MCP tools unless an entry starts with `mcp__`; use `excludeTools` to block all MCP tools. Restrictions do not apply to the built-in `fork`.
- **`extraArgs`:** Passed in order as given (for example, `["--supercompact-agent-allow"]` with [pi-supercompact](https://github.com/arcanemachine/pi-supercompact)). Does not apply to the built-in `fork`.
- **String `fork`:** Follows Pi's `--fork` behavior. Relative paths resolve from the project working directory, and snapshots from [pi-session-snapshot](https://github.com/arcanemachine/pi-session-snapshot) work as sources. String-`fork` profiles are always one-shot and ignore `reusable`, including at spawn time.

### Runtime controls

| Setting                     | Default   | Behavior                                                                          |
| --------------------------- | --------- | --------------------------------------------------------------------------------- |
| `maxActiveSubagents`        | Unlimited | Max concurrent working agents (1–100); excess spawns are rejected, not queued     |
| `maxIdleSubagents`          | `3`       | Max idle reusable agents kept alive (0–100); `0` makes every run one-shot         |
| `defaultTimeoutSeconds`     | `600`     | Soft wrap-up budget in seconds (1–86400)                                          |
| `allowNestedSubagents`      | `false`   | Allow spawned children (including `fork`) to use this extension's sub-agent tools |
| `allowForkSubagent`         | `true`    | Enable the built-in `fork` current-session agent type                             |
| `hideDefaultSubagentFooter` | `false`   | Hide the custom-config reminder shown below `default` spawn messages              |

- **Idle limit:** Idle agents do not count toward `maxActiveSubagents`. When the idle limit is exceeded, least recently used idle agents are closed without extra notifications (keeping the agent that just finished unless the limit is `0`). Closed agents remain in finished fleet history, and `subagent_continue` tells you to spawn a new one.
- **Timeouts:** `defaultTimeoutSeconds` is a finishing budget, not a hard kill. The extension warns the child 60 seconds before the deadline, asks it to submit its result at the deadline, and escalates 30 seconds later if it is still running. Override per spawn with `timeout:<seconds>` or `timeout_seconds`.
- **Nested sub-agents:** Disabled by default. `allowNestedSubagents` is read at spawn time. Each child manages only its own spawned agents, and limits such as `maxActiveSubagents` apply per session, not across levels. A child that ends its turn while its own agents are running waits for them; stopping a child stops its agents too.

## Built-in `fork` behavior

- **Persisted session required:** The current session must be persisted to disk (`--no-session` sessions cannot be forked).
- **Model and thinking overrides:** `model:<pattern>` / `model` uses Pi's `--model` syntax, including an optional `:<thinking>` suffix (an explicit `thinking` / `thinking_level` wins over the suffix). Keeping the parent's model (even with a different thinking level) reuses the parent's prompt cache; switching models does not, and the history must fit the new model's context window.
- **Reuse:** `fork` stays alive as `idle` unless `reusable: false` or `maxIdleSubagents: 0`. Follow-ups continue in the same forked session and do not see parent messages added after the fork was spawned.
- **Cache-miss notices:** With `notices.cacheMisses: true` in `~/.pi/agent/settings.json`, you are warned when a sub-agent's request re-bills 20k+ tokens that should have been cached (including a same-model fork's first request). Forks on `agy` models always miss because `pi-agy-bridge` replays history into a new conversation.

## Lifecycle and failures

- Empty, errored, aborted, or truncated responses are reported as failures rather than treated as complete.
- Sub-agents (including idle ones) stop and finished fleet history clears when you quit Pi or leave the session (`/new`, `/resume`, `/fork`, `/clone`).
- Agents that were open then are listed as Stopped when you return to the session. `s` or `subagent_continue` resumes one from its saved session. With `pi-claude-bridge`, the first request usually sends its whole conversation again.
- Reloading the extension (`/reload`) keeps running and idle sub-agents plus finished fleet history alive and delivers completions once reload finishes.

# Changelog

## 1.23.0 - 2027-01-02

- Sub-agents that were open when you quit Pi, or when it crashed, can be continued after you reopen the session: with `s` in the fleet window, or by asking Pi. Nothing resumes by itself.

## 1.22.1 - 2027-01-01

- Rewrite the README, and move the details to `docs/reference.md`.
- The hint about custom sub-agents links to the README's "Configuration" part.

## 1.22.0 - 2027-01-01

- Fleet window: `h` explains the states and keys.
- Fleet window: clearer states. Finished agents are "Idle" while they can get more work, and "Done" once they are closed, instead of "closed: idle limit". "Error" is now "Failed".
- Fix finished agents being shown as stopped when they were closed afterwards. "Stopped" now means that an agent was stopped before it finished.

## 1.21.0 - 2026-12-31

- Add `extraArgs` to agent types: more command-line arguments for the child's Pi, such as flags of other extensions.
- Show how large a sub-agent's context is when it finishes and in its progress reports, such as "150k tokens of context".

## 1.20.2 - 2026-12-31

- Use two text colors instead of four on sub-agent messages, and drop the dim gray that was hard to read. Red and yellow now appear only for a sub-agent that failed or was interrupted.

## 1.20.1 - 2026-12-31

- Keep the background color behind the `...` of a cut-off sub-agent line.

## 1.20.0 - 2026-12-30

- `/subagent open <id>`, or `o` in the fleet, shows a `pi --fork` command that continues a running, idle or finished sub-agent in its own Pi session. The sub-agent itself keeps working.
- Save the sessions of sub-agents in `~/.pi/agent/sessions/subagents`, where `pi -c` and `/resume` for the current directory skip them. This includes `fork`, which used to appear there. Agents with a string `fork` still use Pi's normal session folder.
- Require Pi 1.10.0 or later.

## 1.19.0 - 2026-12-30

- Agents can give a sub-agent task a short `title`, shown instead of the first line of the task. It is optional.
- The collapsed line for a continued sub-agent shows its ID, type and title.
- Sub-agent messages share one color scheme: only the outcome is green, red or yellow, instead of the whole line.

## 1.18.0 - 2026-12-30

- `allowNestedSubagents` now covers the built-in `fork` too: with `true`, forks may spawn and manage their own sub-agents. The default stays `false`, which blocks them as before. The tool set and prompt prefix do not change, so forks still reuse the parent's prompt cache.
- Wait for a child's own sub-agents before reporting the child as finished. A child that ended its turn to wait for them was reported as complete with that interim response, which also affected ordinary nested children.
- Steering a child that waits for its own sub-agents wakes it instead of leaving it stuck.

## 1.17.0 - 2026-12-30

- Add `/subagent list`, which shows the available agent types with their model, thinking level and when to use them. Only you see the list; the model does not.

## 1.16.0 - 2026-12-29

- Keep sub-agents reusable by default, including the built-in `fork`: after a successful run they stay `idle` for direct follow-ups, up to `maxIdleSubagents`. Set `reusable: false` on an agent type, or pass it to `subagent_spawn`, for one-shot runs; a spawn's `false` now also applies to types configured with `true`. Types with a string `fork` stay one-shot.
- With `maxIdleSubagents: 0`, run sub-agents as one-shot instead of offering follow-ups to an agent that is closed right away.
- `subagent_list_types` shows `reusable` as `true` or `false` only; `optional` is gone.
- Stop asking the model to kill finished reusable agents, since the idle limit already closes them.

## 1.15.0 - 2026-12-29

- Warn when a sub-agent's request re-bills 20k or more tokens that should have been cached, if Pi's `notices.cacheMisses` setting is on. For a same-model fork this includes its first request, compared with the parent's last one.

## 1.14.2 - 2026-12-29

- Fix a `fork` started with `/subagent spawn:fork` while the parent is idle missing the parent's prompt cache on `claude-bridge`: it now gets the system prompt of the parent's last run, including text that extensions add per run.

## 1.14.1 - 2026-12-28

- Trim sub-agent tool descriptions, prompt guidelines, and internal completion, fork, continuation, and check-in prompts to reduce injected prompt size.

## 1.14.0 - 2026-12-27

- Allow the built-in `fork` agent to run on another model or thinking level per spawn: `/subagent spawn:fork [model:<pattern>] [thinking:<level>]` and `subagent_spawn` accept `thinking_level` plus a `model` pattern in Pi's `--model` syntax (including a `:<thinking>` suffix). Overrides apply only to `fork`, are resolved by the child Pi process, and are discouraged in Pi's guidance without a good reason. Cross-model forks skip the parent's prompt-cache and session-affinity reuse; same-model forks keep it.
- `/subagent spawn:<agent>` now reads a leading `model:` or `thinking:` as an option for every agent type, so a task cannot start with either; non-`fork` agents reject them.

## 1.13.0 - 2026-12-27

- Add `maxIdleSubagents` (default `3`, `0` keeps none) to bound idle reusable sub-agents by closing the least recently used idle agents after their completion is delivered while retaining their results in fleet history.

Releases before 1.11.0 are described by their commits.

## 1.12.0 - 2026-12-27

- Preserve the parent's `claude-bridge` prompt-cache state when forking the current session: seed the child's bridge session with the parent's recording, pass `--session-id`, and carry the parent's effective system prompt so forked children resume warm instead of re-importing the full history.

## 1.11.0 - 2026-12-26

- Allow the built-in `fork` agent to be reused: `subagent_spawn` accepts `reusable: true` for it, and follow-ups continue the same child session so its prompt cache is preserved. Forks remain one-shot by default.
- Add `subagent_checkin` to ask a running sub-agent for one brief progress report while it keeps working.
- Capitalize the `Active subagents` status bar entry.

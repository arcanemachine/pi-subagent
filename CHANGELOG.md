# Changelog

## 1.13.0 - 2026-12-27

- Add `maxIdleSubagents` (default `3`, `0` keeps none) to bound idle reusable sub-agents by closing the least recently used idle agents after their completion is delivered while retaining their results in fleet history.

Releases before 1.11.0 are described by their commits.

## 1.12.0 - 2026-12-27

- Preserve the parent's `claude-bridge` prompt-cache state when forking the current session: seed the child's bridge session with the parent's recording, pass `--session-id`, and carry the parent's effective system prompt so forked children resume warm instead of re-importing the full history.

## 1.11.0 - 2026-12-26

- Allow the built-in `fork` agent to be reused: `subagent_spawn` accepts `reusable: true` for it, and follow-ups continue the same child session so its prompt cache is preserved. Forks remain one-shot by default.
- Add `subagent_checkin` to ask a running sub-agent for one brief progress report while it keeps working.
- Capitalize the `Active subagents` status bar entry.

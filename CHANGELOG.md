# Changelog

Releases before 1.11.0 are described by their commits.

## 1.11.0 - 2026-12-26

- Allow the built-in `fork` agent to be reused: `subagent_spawn` accepts `reusable: true` for it, and follow-ups continue the same child session so its prompt cache is preserved. Forks remain one-shot by default.
- Add `subagent_checkin` to ask a running sub-agent for one brief progress report while it keeps working.
- Capitalize the `Active subagents` status bar entry.

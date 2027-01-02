# pi-subagent

<p align="center">
  <img src="https://raw.githubusercontent.com/arcanemachine/pi-subagent/main/logo.jpg" alt="pi-subagent logo" width="250" />
</p>

A [Pi](https://pi.dev) extension for background sub-agents. Run fresh or forked sub-agents in parallel, get results back automatically, and continue them after they finish.

> Like this extension? See [my other Pi extensions](https://github.com/arcanemachine/pi-projects).

## Features

- **Regular sub-agents:** Start fresh with their own model, thinking level, tools, and instructions, for independent or specialized tasks.
- **Forks:** Start with your current conversation so nothing needs explaining; on the same model, they can reuse the prompt cache.
- **Reusable by default:** Both stay open (`idle`) for follow-ups; only the last few stay open, and reuse can be turned off.
- **Live fleet window:** Watch progress, steer, continue, or stop sub-agents.
- **Open as a session:** Continue a copy of any sub-agent in a normal Pi session.

## Installation

```bash
pi install npm:@arcanemachine/pi-subagent
```

Run `/reload` in Pi (or restart it). Requires Pi 1.10.0+ and a configured model.

## Quick start

No configuration is needed. Type:

```text
/subagent spawn:default Review the uncommitted changes in this repository and report any problems
```

It starts with your current model and thinking level, and returns right away; the result appears automatically when it finishes.

## Usage

### Ask Pi to delegate

> Use a sub-agent to check the API docs while we finish the refactor.

Pi chooses a suitable agent type and starts it in the background.

### Fork the current session

```text
/subagent spawn:fork Write tests for what we just built
```

Put `model:<pattern>` or `thinking:<level>` before the task to use another model or thinking level.

### Watch and steer sub-agents

```text
/subagent
```

This opens the live fleet window with activity and output. Press `s` to steer a running agent, `x` to stop it, or `h` for all keys.

### Continue a finished sub-agent

> Ask the reviewer to check my fixes.

An `idle` sub-agent keeps its context, so it can fix what it found or check your changes. Ask Pi in plain words, or press `s` in the fleet window.

### Open a sub-agent as a session

```text
/subagent open 1
```

This prints a `pi --fork` command (or press `o` in the fleet window). Run it in the same directory to continue a copy of that sub-agent in a normal Pi session while the original keeps running.

### Commands

| Command                                     | Action                                     |
| ------------------------------------------- | ------------------------------------------ |
| `/subagent`                                 | Open the live fleet window                 |
| `/subagent list`                            | Show available agent types                 |
| `/subagent spawn:<agent> <task>`            | Start a sub-agent                          |
| `/subagent steer <id\|all> <text>`          | Redirect one or all running sub-agents     |
| `/subagent open <id>`                       | Show a `pi --fork` command for a sub-agent |
| `/subagent kill <id>` / `/subagent killall` | Stop one or all active sub-agents          |

## Configuration

Define custom agent types under `pi-subagent` in `~/.pi/agent/settings.json` (or `<project>/.pi/settings.json` for trusted projects):

```json
{
  "pi-subagent": {
    "agents": {
      "reviewer": {
        "thinkingLevel": "high",
        "excludeTools": ["edit", "write"],
        "whenToUse": "Reviewing code changes",
        "extraContext": "Report problems, do not fix them."
      }
    }
  }
}
```

Once you define any custom type, the built-in `default` type is gone. Start yours with `/subagent spawn:reviewer Review the uncommitted changes`.

The settings most people change:

- `agents.<name>.model` / `thinkingLevel`: Model (`provider/model`) and thinking level for this type (both inherit the parent session when omitted).
- `agents.<name>.tools` / `excludeTools`: Allowlist or denylist of tools for this type.
- `agents.<name>.whenToUse` / `extraContext`: When Pi should pick this type, and instructions prepended to every task.
- `maxActiveSubagents`: Limit how many sub-agents can run at once (unlimited by default).
- `defaultTimeoutSeconds`: Soft time budget in seconds; asks the sub-agent to wrap up rather than stopping it (default `600`).

See the [full reference](docs/reference.md) for all options, limits, fleet keys, and agent tools.

## Limitations

- Sub-agents work in the same directory as you and can edit files. Avoid giving two of them the same files to change.
- Sub-agents stop when you quit Pi or leave the session (`/new`, `/resume`, `/fork`, `/clone`); `/reload` keeps them running. Back in the same session, Pi can continue them.
- Each sub-agent uses your model quota, and a `fork` starts with your whole conversation.
- Sub-agent sessions are saved under `~/.pi/agent/sessions/subagents` and are not deleted automatically.

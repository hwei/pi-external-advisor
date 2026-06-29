# pi-advisor-other-agent

> A fork of [pi-advisor](https://github.com/RimuruW/pi-advisor) that replaces pi's built-in LLM provider with an **external agent CLI** (Codex CLI, Claude CLI, OpenCode, etc.) for advisor consultation.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

## Overview

`pi-advisor-other-agent` is a [Pi](https://github.com/RimuruW/pi-advisor) extension that adds an `advisor` tool to the Pi coding agent. Instead of calling pi's built-in provider system, it shells out to an external agent CLI (e.g., `codex exec`, `claude -p`, `opencode exec`) for strategic guidance.

The advisor sees a curated transcript, understands the current task stage, and returns a verdict plus numbered action items — all via an external agent without relying on pi's LLM provider registry.

## Features

- **Stage-aware guidance** — automatically detects whether the executor is exploring, stuck, or ready for final verification, and tailors the advisor prompt accordingly
- **Curated context** — sends only relevant conversation history, bounded system prompt, and recent tool activity
- **Multiple CLI backends** — swap between Codex CLI, Claude CLI, OpenCode, or any custom CLI via configuration
- **Slash commands** — `/advisor on`, `/advisor off`, `/advisor config`, `/advisor ask` with tab completion
- **Compact TUI rendering** — advisor output renders inline with CLI name and duration, no token display

## Install

### From local path

```bash
pi install /path/to/pi-advisor-other-agent
```

This is a pi package — install via local path, npm, or git.

## Usage

Enable the advisor with the default CLI (codex):

```
/advisor on
```

Enable with a specific CLI backend:

```
/advisor on claude
/advisor on opencode
```

### Commands

| Command | Description |
|---|---|
| `/advisor` | Show current status |
| `/advisor on [cli]` | Enable advisor (optionally set CLI backend) |
| `/advisor off` | Disable advisor |
| `/advisor config` | Show full configuration |
| `/advisor config key=value` | Set a config value |
| `/advisor ask` | Manually trigger advisor consultation |

### Configuration

```
/advisor config cliCommand=codex
/advisor config timeoutMs=300000
/advisor config maxContextMessages=24
```

| Key | Default | Description |
|---|---|---|
| `cliCommand` | `codex` | CLI backend (`codex`, `claude`, `opencode`, or custom path) |
| `cliArgs` | `["exec","--sandbox","read-only","-"]` | Arguments passed to the CLI when using a custom command |
| `timeoutMs` | `300000` | Max execution time per advisor call (5 min) |
| `maxUsesPerRun` | `3` | Max advisor calls per agent run |
| `maxContextMessages` | `18` | Max transcript messages sent to advisor |

Configuration persists to `~/.pi/agent/advisor.json`.

## Architecture

```
┌─────────────────────────────────────────┐
│              Executor (LLM)              │
│  ┌───────────────────────────────────┐   │
│  │  Decides when to call advisor      │   │
│  │  Reads advisor output & acts       │   │
│  └──────────────┬────────────────────┘   │
└─────────────────┼───────────────────────┘
                  │ advisor(params)
                  ▼
┌─────────────────────────────────────────┐
│       Advisor Extension (this fork)      │
│                                          │
│  1. Detect current stage                 │
│     (initial / recovery / final-check)   │
│  2. Build curated context:               │
│     - Bounded system prompt              │
│     - Active tools summary               │
│     - Recent tool activity               │
│     - Transcript (first + last N msgs)   │
│  3. Call external CLI via execSync()     │
│  4. Return verdict + action items        │
└─────────────────────────────────────────┘
                  │
                  ▼
┌─────────────────────────────────────────┐
│      External Agent CLI (Codex/Claude)   │
│  Returns:                                │
│  - Verdict: "On track" /                 │
│             "Course-correct" /           │
│             "Not done yet"               │
│  - Numbered action items (≤ 5)          │
│  - References to files, commands,        │
│    or error signals from transcript      │
└─────────────────────────────────────────┘
```

### Stage Detection

The extension infers the executor's current stage from recent tool activity:

| Stage | Trigger |
|---|---|
| **initial** | Exploratory reads/commands, no file mutations yet |
| **recovery** | Recent failure, or off-track implementation |
| **final-check** | Changes exist and verification output is in transcript |

## Project Structure

```
.
├── index.ts              # Extension entrypoint (tool + command registration)
├── src/
│   ├── advisor-messages.ts   # Transcript curation for advisor context
│   └── advisor-signals.ts    # Pure stage/signal detection logic
├── tests/
│   ├── advisor-signals.test.mjs  # Signal logic unit tests
│   └── package.test.mjs          # Package manifest & smoke tests
├── package.json
├── package-lock.json
├── tsconfig.json
├── CHANGELOG.md
├── README.md
└── LICENSE
```

## Development

```bash
# Run typecheck + tests
npm run check

# Run tests only
npm test

# Smoke-load as an extension
pi -e ./index.ts
```

## How It Differs From Original pi-advisor

| Feature | Original pi-advisor | This fork |
|---|---|---|
| Model backend | pi's built-in LLM provider (`completeSimple`) | External CLI (`execSync`) |
| Config provider | `provider/model` (e.g., `anthropic/claude-fable-5`) | `cliCommand` (e.g., `codex`, `claude`) |
| Token tracking | Input/output token counts | Execution duration |
| Authentication | pi's API key/header registry | CLI's own auth |
| Reasoning level | Configurable (`minimal`-`xhigh`) | N/A (CLI manages its own) |
| Fallback | N/A | Error handling + user-visible failure messages |

## License

MIT. See [LICENSE](LICENSE).

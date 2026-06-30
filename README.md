# pi-external-advisor

**Pi extension** that replaces pi's built-in LLM provider call with an **external agent CLI** (Codex CLI, Claude CLI, OpenCode, etc.) for strategic advisor consultation.

---

## What is this?

[pi-advisor](https://github.com/RimuruW/pi-advisor) is a pi extension that registers an `advisor` tool — when the executor model calls it, the advisor receives a curated transcript and returns strategic guidance (verdict + action items).

The original pi-advisor calls `completeSimple()` through pi's built-in LLM provider system. **This fork replaces that call with `execSync()` to an external agent CLI**, so you can use tools like Codex CLI, Claude CLI, or OpenCode as the advisor backend instead.

### Key differences from pi-advisor

| Aspect | pi-advisor | pi-external-advisor |
|--------|-----------|-------------------|
| LLM backend | pi's provider system (`completeSimple()`) | External CLI (`execSync()`) |
| Configuration | `provider`, `model`, `maxTokens`, `reasoning` | `cliCommand`, `cliArgs`, `model`, `reasoningEffort`, `timeoutMs` |
| Command syntax | `/advisor on anthropic/claude-fable-5` | `/advisor on codex` (or `claude` / `opencode`) |
| TUI display | Token counts (↑↓) | CLI name + elapsed duration |
| Dependencies | `@earendil-works/pi-ai` | No pi-ai dependency; requires external CLI installed |
---

## Prerequisites

You need at least one of these CLIs installed and configured on your system:

- **[Codex CLI](https://developers.openai.com/codex)** — `codex exec`
- **[Claude CLI](https://docs.anthropic.com/en/docs/claude-command-line)** — `claude -p`
- **[OpenCode](https://github.com/opencode-ai/opencode)** — `opencode exec`

---

## Installation

```bash
npm install pi-external-advisor
```

Or load it directly in pi:

```bash
pi -e node_modules/pi-external-advisor/index.ts
```

---

## Quick start

```bash
# Enable advisor with Codex CLI
/advisor on codex

# Or with Claude CLI
/advisor on claude

# Then call the advisor tool from the executor
# (the executor will call advisor() automatically based on guidelines)
```

---

## Commands

| Command | Description |
|---------|-------------|
| `/advisor on [cli]` | Enable advisor with specified CLI (`codex`, `claude`, `opencode`, or custom path) |
| `/advisor off` | Disable advisor |
| `/advisor config` | Show full configuration |
| `/advisor config key=value` | Set a config value |
| `/advisor ask` | Trigger a consultation manually |

### Configuration keys

| Key | Default | Description |
|-----|---------|-------------|
| `cliCommand` | `codex` | CLI executable name or path |
| `cliArgs` | `["exec","--sandbox","read-only","--skip-git-repo-check","-"]` | Arguments passed to the CLI |
| `model` | *(none)* | Override the CLI's default model (e.g. `gpt-5.5`, `anthropic/claude-sonnet-4`). Passed as `--model <value>` |
| `reasoningEffort` | *(none)* | Reasoning/thinking effort: `low`, `medium`, or `high`. Mapped per-CLI (codex: `-c model_reasoning_effort=`, opencode: `--variant`) |
| `timeoutMs` | `300000` | Max execution time (5 min) |
| `maxUsesPerRun` | `3` | Max advisor calls per run |
| `maxContextMessages` | `18` | Max transcript messages sent to advisor |
---

## How it works

1. The executor calls `advisor({ stage })` with an optional stage hint
2. pi-external-advisor curates the conversation transcript (stage detection, tool activity summary, executor signals)
3. The curated context is piped via stdin to the external CLI
4. The CLI's response (JSONL or plain text) is parsed and returned as advice
5. The executor receives a verdict (`On track` / `Course-correct` / `Not done yet`) + action items

---

## License

MIT License. Forked from [RimuruW/pi-advisor](https://github.com/RimuruW/pi-advisor).

Copyright (c) 2026 RimuruW  
Copyright (c) 2026 hwei

See [LICENSE](./LICENSE) for the full text.

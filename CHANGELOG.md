## [0.7.0] - 2026-07-07

### Added
- Session resume across consultations: the advisor now reuses one external CLI session per
  pi session (`claude -p --resume <session_id>` / `codex exec resume <thread_id>`) and sends
  only the transcript delta since the previous call, keeping the provider prompt/KV cache
  warm. Falls back to a fresh session transparently when the settings change, the transcript
  diverges (branch switch/compaction), or resuming fails.
- The advisor result footer shows the CLI and elapsed time as before; `advisor-usage` entries
  now record whether the call resumed a session (`resumed`).

### Changed
- Both CLIs now run in structured output mode (`claude -p --output-format json`,
  `codex exec --json`) so the session/thread id can be captured; plain-text output is still
  accepted as a fallback when parsing fails.
- Model/effort flags are passed after the `exec` subcommand for codex (`codex exec --model …`).

## [0.6.0] - 2026-07-03

### Added
- Interactive settings menu: `/advisor config` (no args) now opens a `/settings`-style TUI
  menu (SettingsList) covering enabled, CLI, model, reasoning effort, timeout, max uses,
  and context messages. Falls back to the text summary in non-TUI modes.
- Dynamic model/effort discovery:
  - codex: model slugs and per-model supported reasoning efforts are read from
    `~/.codex/models_cache.json` and `models_catalog_*.json` (exhaustive → strict validation).
  - claude: effort values and model aliases are parsed from `claude --help`; model names
    remain free-form (full model IDs accepted via the menu's "custom…" entry).
- Startup validation: invalid model/reasoningEffort in `advisor.json` is auto-corrected at
  session start (effort resets to the model's default when known) with a warning notification.
- claude reasoning effort is now actually applied via `--effort <level>` (previously skipped).

### Changed
- **Breaking:** `model` and `reasoningEffort` are now stored per CLI under `clis.codex` /
  `clis.claude` in `advisor.json`, so switching CLIs no longer carries over incompatible
  settings. Legacy single-slot configs are migrated automatically on load.
- **Breaking:** `/advisor on` simplified to `/advisor on [cli]`; the positional
  `[model] [reasoning]` arguments were removed (use `/advisor config` instead).
- Tab completions for `model=`/`reasoningEffort=` now come from the discovered catalogs
  instead of the hardcoded `MODEL_SUGGESTIONS` list (which was removed).

### Removed
- **Breaking:** OpenCode support (`cliCommand=opencode`) and custom CLI paths;
  `cliCommand` must now be `codex` or `claude`.

## [0.5.0] - 2026-07-01

### Added
- Tab completions for `model` and `reasoningEffort` values in `/advisor config` — model names
  are suggested per-CLI (codex, claude, opencode).
- Tab completions for `/advisor on` chain: `cli [model] [reasoning-effort]` — Tab-complete
  CLI, then model, then reasoning effort in one command.
- `MODEL_SUGGESTIONS` lookup — each CLI backend has curated model suggestions.
- Enhanced `/advisor on` syntax: `/advisor on codex gpt-5.5 high` sets CLI + model +
  reasoning effort in one command.

### Changed
- Removed `cliArgs` from `AdvisorConfig` and `advisor.json`. CLI arguments are now
  auto-generated at runtime from `CLI_DEFS` base args + `model`/`reasoningEffort` flags.
- `CLI_COMMANDS` replaced by `CLI_DEFS` — stores `baseArgs: string[]` instead of
  a combined `cmd: string`.
- `getCliString()` split into `getCliDefArgs()` + `getCliArgs()` + `getCliString()`.
  The new `getCliArgs()` builds arguments dynamically from the CLI definition,
  eliminating the error-prone `cliArgs` config field.
- Config display shows the fully resolved CLI command; help text lists all valid keys.

### Fixed
- Windows ENOENT error when spawning `codex` CLI — `spawn()` now uses `shell: true`,
  enabling execution of npm `.cmd` wrapper files via `cmd.exe`.

## [0.4.0] - 2026-06-30

### Added
- `model` config option — override the CLI's default model via `--model <name>`.
- `reasoningEffort` config option — control reasoning/thinking effort (`low`/`medium`/`high`).
  Mapped per-CLI: codex uses `-c model_reasoning_effort=`, opencode uses `--variant`.
- Cancellation support: AbortSignal from the tool execute method now kills the child process.

### Changed
- Replaced `execSync()` with async `spawn()` so the pi TUI stays responsive during advisor calls.

### Fixed
- Pi TUI freeze during advisor consultation (was blocking the event loop for up to 5 minutes).
- README duplicate table header in the key-differences comparison.
- Package manifest test assertions to match `pi-external-advisor` naming.
- README install instruction regex in package tests.

:
## [0.3.0] - 2026-06-29

:
- Fork of pi-advisor that replaces pi's built-in LLM provider with an external agent CLI.
- `execSync()` call to external CLI (Codex, Claude, OpenCode) replaces `completeSimple()`.
- CLI backend selection: `/advisor on codex|claude|opencode`.
- JSONL output parsing for Codex CLI's `--json` output format.
- Configurable `cliCommand`, `cliArgs`, and `timeoutMs` settings.

:
- `AdvisorConfig`: removed `provider`, `model`, `maxTokens`, `reasoning`; added `cliCommand`, `cliArgs`, `timeoutMs`.
- Removed `@earendil-works/pi-ai` dependency — no longer calls `completeSimple()`.
- Removed `ctx.modelRegistry.find()` and API key/header auth checks.
- TUI rendering now shows CLI name + elapsed duration instead of token counts.
- `/advisor on` now accepts CLI backend names instead of provider/model IDs.
- Config display shows CLI command string instead of provider/model.

:
- Error handling shows elapsed time on CLI execution failures.
# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.3.0] - 2026-06-12

### Added
- TypeScript typechecking: `tsconfig.json`, dev dependencies on the pi packages, and a `typecheck` script wired into `npm run check`.
- Unit tests for stage detection, tool-result summarization, exit-code parsing, and verification-command matching (`tests/advisor-signals.test.mjs`).
- Edit/write summaries in advisor context now include `(+added/-removed)` line stats derived from the edit tool's unified patch details.

### Changed
- Advisor system prompt now states it sees a curated subset of the executor's context (not "what the executor sees") and instructs the advisor to request missing evidence as its first action item instead of guessing when the transcript is too thin to judge.
- The final-check stage directive points the advisor at the original user request retained at the top of the transcript, so sign-off is checked against the user's requirements rather than the executor's interpretation.
- Context policy wording fixed to match actual behavior: tool results are summarized (not "not replayed"), truncation omits middle messages (task framing is retained), and the transcript sits above the closing context block.
- Removed the duplicated `<advisor-tool>` system prompt injection: usage guidance now lives solely in the tool's `promptGuidelines`, which pi injects natively when the tool is active. The executor system prompt no longer carries the advisor instructions twice.
- Advisor context (stage, directive, executor signals, recent tool activity) moved from the head of the transcript to the closing user message, next to where model attention is strongest; the advisor system prompt is now stage-agnostic and stable across calls.
- Advisor model calls now pass the pi session ID for provider-side cache affinity across repeated consultations.
- Extracted pure signal logic (`detectStage`, `summarizeToolResult`, `buildExecutorSignals`, `isVerificationCommand`, `shouldNudge`) into `src/advisor-signals.ts` so it is unit-testable without pi imports.
- Tool activity tracking now listens to the `tool_result` event, which carries tool input and typed details directly — the `tool_execution_start`/`tool_execution_end` bookkeeping and the per-call args map are gone.
- `isVerificationCommand` now matches the leading token of each pipeline segment instead of substrings anywhere in the command, so paths like `cat tests/foo.test.ts` no longer count as verification runs.
- Default advisor model is now `anthropic/claude-fable-5` (was `claude-opus-4-6`). Existing `advisor.json` files keep their configured model.
- Default `maxTokens` raised from `8192` to `16384` — adaptive-thinking models (Opus 4.6+, Fable 5) count thinking tokens against the output cap, and 8k risked truncated advice at `reasoning=high`.
- `/advisor on provider/model` now splits on the first slash only, so model IDs containing slashes (e.g. OpenRouter) work.

### Fixed
- Bash exit codes are now actually extracted from tool output: the parser looked for `exit code: N` while Pi's bash tool reports `Command exited with code N`, so the `(exit N)` suffix in advisor context never appeared.
- `/advisor on provider/model` no longer corrupts the in-memory config when the model is not found — validation now happens before the provider/model are assigned, so a later `/advisor config key=value` can no longer persist an invalid model.
- Failed advisor calls (model not found, missing API key, empty context) no longer consume the per-run usage quota; only calls that actually reach the model count.

## [0.2.1] - 2026-05-09

### Added
- Optional `stage` parameter for the `advisor` tool (`"initial"`, `"recovery"`, `"final-check"`) so executors can explicitly signal the current phase while preserving auto-detection as a fallback.

### Changed
- Migrated package imports and `peerDependencies` from `@mariozechner/*` to `@earendil-works/*` for the Pi namespace migration (v0.74+).
- Migrated `@sinclair/typebox` to `typebox` (TypeBox v1.x) for the Pi dependency migration.
- Rewrote `promptGuidelines` with actual function-call syntax to remove executor guesswork around advisor parameters.

## [0.2.0] - 2026-04-13

### Added
- Reasoning effort control for advisor model calls (`minimal`–`xhigh`, default `high`).
- `maxContextMessages` config to tune transcript size sent to the advisor (default `18`).
- Tab completion for `/advisor` subcommands (`on`, `off`, `config`, `ask`) and config keys (`provider=`, `model=`, `reasoning=`, etc.).

### Fixed
- Advisor tool crash on OpenAI-compatible providers caused by dangling `toolCall` blocks in the transcript — historical tool calls are now stripped from assistant messages, matching the already-skipped `toolResult` blocks.
- TUI rendering crash caused by `Box+Markdown` depth bug — replaced with `Container+Text` and corrected `renderResult` signature.
- Silent empty responses when advisor model returns only `thinking` blocks — thinking content is now used as a fallback.
- Missing error propagation when `completeSimple` returns `response.errorMessage`.

### Changed
- Moved `advisor-messages.ts` into `src/` directory for cleaner package layout.
- Rewrote README with architecture diagram, configuration reference table, and stage detection docs.
- Added LICENSE copyright holder and updated package manifest `files` field.
- Advisor prompts restructured to a consistent verdict + action items format (`On track` / `Course-correct` / `Not done yet`), with stage-specific directives for exploration, recovery, and final-check phases.
- Switched from `complete()` to `completeSimple()` to support `reasoning` parameter.

## [0.1.0] - 2026-04-10

### Added
- Initial `pi-advisor` package with a Pi extension that adds a Claude-style advisor tool for strategic guidance during complex coding tasks.
- `/advisor on`, `/advisor off`, `/advisor config`, and `/advisor ask` commands.
- Curated advisor context: bounded system prompt, active tools summary, and recent tool activity.
- Stage-aware guidance that adapts the advisor prompt based on executor activity.
- Compact advisor result rendering in the Pi TUI with token usage and expand-to-read hint.
- Per-run advisor usage limit (default 3 calls).
- Package metadata, smoke tests, MIT license, and install/use documentation for npm and GitHub distribution.

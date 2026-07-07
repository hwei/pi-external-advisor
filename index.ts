/**
 * Advisor Extension — External Agent Variant
 *
 * Fork of pi-advisor that replaces pi's built-in LLM provider call with an
 * external agent CLI (Codex CLI or Claude CLI) for strategic guidance on
 * complex decisions.
 *
 * The advisor:
 * - Sees a curated transcript plus the executor's current system prompt
 * - Returns strategic guidance (plan, correction, or stop signal)
 * - Cannot call tools — only provides text advice
 * - Is invoked at the executor's discretion
 *
 * Commands:
 * - /advisor on [cli]         — Enable advisor tool with specified CLI (persists to config)
 * - /advisor off              — Disable advisor tool (persists to config)
 * - /advisor config           — Open interactive settings menu (or key=value to edit directly)
 * - /advisor                  — Show status or manually trigger consultation
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { spawn } from "node:child_process";
import { dirname, join } from "path";
import {
	getAgentDir,
	getSelectListTheme,
	getSettingsListTheme,
	keyHint,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import {
	effortsForModel,
	loadClaudeCatalog,
	loadCodexCatalog,
	STATIC_CATALOGS,
	validateCliSettings,
	type CliCatalog,
} from "./src/advisor-cli.ts";
import {
	DEFAULT_CONFIG,
	isCliName,
	normalizeConfig,
	SUPPORTED_CLIS,
	type AdvisorConfig,
	type CliName,
	type CliSettings,
	type NormalizedConfig,
} from "./src/advisor-config.ts";
import {
	buildAdvisorTranscript,
	buildClosingContextMessage,
	truncateTranscript,
	type AdvisorMessage,
} from "./src/advisor-messages.ts";
import {
	buildExecutorSignals,
	detectStage,
	shouldNudge,
	summarizeToolResult,
	type AdvisorStage,
	type AdvisorStageInfo,
	type RunToolEvent,
} from "./src/advisor-signals.ts";
import { Box, Container, Input, SelectList, SettingsList, Spacer, Text, type Component, type SelectItem, type SettingItem } from "@earendil-works/pi-tui";
import { Type } from "typebox";

interface AdvisorUsage {
	elapsedMs: number;
	cliCommand: string;
	/** True when this consultation resumed the advisor's previous CLI session (incremental context). */
	resumed?: boolean;
}

interface AdvisorDetails {
	usage?: AdvisorUsage;
	callNumber: number;
	stage?: AdvisorStage;
	error?: string;
	message?: string;
	pendingElapsedMs?: number;
}

interface CliOutput {
	text: string;
	/** Session/thread id reported by the CLI, used to resume on the next consultation. */
	sessionId?: string;
}

interface CliDef {
	buildArgs(settings: CliSettings, resumeSessionId?: string): string[];
	parseOutput(rawOutput: string): CliOutput;
}

const CLI_DEFS: Record<CliName, CliDef> = {
	codex: {
		buildArgs(settings, resumeSessionId) {
			const args = resumeSessionId ? ["exec", "resume", resumeSessionId] : ["exec"];
			args.push("--json", "--sandbox", "read-only", "--skip-git-repo-check");
			if (settings.model) args.push("--model", settings.model);
			if (settings.reasoningEffort) args.push("-c", `model_reasoning_effort=${settings.reasoningEffort}`);
			args.push("-");
			return args;
		},
		parseOutput(rawOutput) {
			let text = "";
			let sessionId: string | undefined;
			for (const line of rawOutput.trim().split("\n")) {
				try {
					const event = JSON.parse(line);
					if (typeof event.thread_id === "string" && event.type === "thread.started") {
						sessionId = event.thread_id;
					}
					if (event.type === "item.completed" && event.item?.type === "agent_message") {
						text = event.item.text || "";
					}
				} catch {
					continue;
				}
			}
			return { text: text || rawOutput.trim(), sessionId };
		},
	},
	claude: {
		buildArgs(settings, resumeSessionId) {
			const args = ["-p", "--output-format", "json"];
			if (resumeSessionId) args.push("--resume", resumeSessionId);
			if (settings.model) args.push("--model", settings.model);
			if (settings.reasoningEffort) args.push("--effort", settings.reasoningEffort);
			return args;
		},
		parseOutput(rawOutput) {
			try {
				const parsed = JSON.parse(rawOutput.trim());
				if (parsed && typeof parsed === "object") {
					return {
						text: typeof parsed.result === "string" ? parsed.result : "",
						sessionId: typeof parsed.session_id === "string" ? parsed.session_id : undefined,
					};
				}
			} catch {
				// Not JSON (older CLI or unexpected output) — fall through to raw text.
			}
			return { text: rawOutput.trim() };
		},
	},
};

const CLI_DEFAULT_LABEL = "(CLI default)";

const MAX_SYSTEM_PROMPT_CHARS = 12000;
const RECENT_TOOL_SUMMARY_COUNT = 8;

const ADVISOR_SYSTEM_PROMPT = `You are a senior engineering advisor. The executor model is doing the work; you observe the transcript and provide strategic guidance when consulted.

Your role:
- You see a curated subset of the executor's context: a truncated transcript, tool activity summaries (not full outputs), and its system prompt
- If the evidence is too thin to judge, say so — never fill gaps with guesses
- You cannot call tools or produce user-facing output
- Your advice directly shapes the executor's next actions

What you provide depends on the stage:
1. PLAN — when the executor is still exploring: shortest viable approach, main risk to avoid, first concrete steps (here the verdict judges the exploration direction so far)
2. CORRECTION — when trajectory is weak: what to stop doing, why, and the corrected path
3. VERIFICATION — when implementation appears done: missing evidence, unmet requirements, or explicit sign-off

Output format:
- Lead with a one-sentence verdict: "On track", "Course-correct", or "Not done yet"
- Follow with numbered action items (max 5) the executor should take next
- If the transcript lacks the evidence to settle a point, make your FIRST action item the exact command or file read that would settle it (e.g. "run npm test and re-consult"), instead of guessing
- Reference specific files, commands, or error signals from the transcript
- If you disagree with evidence the executor gathered, state the conflict explicitly — don't silently override

Keep it short. The executor will read your advice and immediately act on it.`;

function configPath(): string {
	return join(getAgentDir(), "advisor.json");
}

function loadConfig(): NormalizedConfig {
	const path = configPath();
	if (!existsSync(path)) return { config: structuredClone(DEFAULT_CONFIG), notes: [] };
	try {
		return normalizeConfig(JSON.parse(readFileSync(path, "utf-8")));
	} catch {
		return { config: structuredClone(DEFAULT_CONFIG), notes: [] };
	}
}

function saveConfig(config: AdvisorConfig): void {
	const path = configPath();
	const dir = dirname(path);
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	writeFileSync(path, JSON.stringify(config, null, 2), "utf-8");
}

function getCliArgs(config: AdvisorConfig, resumeSessionId?: string): string[] {
	return CLI_DEFS[config.cliCommand].buildArgs(config.clis[config.cliCommand], resumeSessionId);
}

function getCliString(config: AdvisorConfig, resumeSessionId?: string): string {
	return [config.cliCommand, ...getCliArgs(config, resumeSessionId)].join(" ");
}

const STAGE_LABELS: Record<AdvisorStage, string> = {
	"initial": "initial",
	"recovery": "recovery",
	"final-check": "final check",
};

function stageLabel(stage: AdvisorStage): string {
	return STAGE_LABELS[stage];
}

const STAGE_DIRECTIVES: Record<AdvisorStage, string> = {
	"initial": "Executor is still exploring. Provide: (1) the shortest viable approach, (2) the main risk to avoid, (3) 2-3 concrete first steps.",
	"recovery": "Executor hit friction or is off-track. Provide: (1) what went wrong, (2) what to stop doing, (3) corrected path forward.",
	"final-check": "Implementation appears done. Verify: (1) re-read the original user request at the top of the transcript — are all of ITS requirements met, including explicit constraints? (2) is verification evidence sufficient? (3) any missing edge cases? Give explicit sign-off or list what's missing.",
};

function stageDirective(stage: AdvisorStage): string {
	return STAGE_DIRECTIVES[stage];
}

function squeezeWhitespace(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function buildActiveToolsSummary(pi: ExtensionAPI): string {
	const activeToolNames = new Set(pi.getActiveTools().filter((name) => name !== "advisor"));
	const activeTools = pi
		.getAllTools()
		.filter((tool) => activeToolNames.has(tool.name))
		.sort((a, b) => a.name.localeCompare(b.name));

	if (activeTools.length === 0) return "- No active tools recorded";

	return activeTools
		.map((tool) => `- ${tool.name}: ${squeezeWhitespace(tool.description).slice(0, 160)}`)
		.join("\n");
}

function buildRecentToolActivity(events: RunToolEvent[]): string {
	if (events.length === 0) return "";
	return events
		.slice(-RECENT_TOOL_SUMMARY_COUNT)
		.map((event) => `- ${event.summary}`)
		.join("\n");
}

function buildAdvisorPrompt(executorSystemPrompt: string, activeToolsSummary: string): string {
	const trimmedSystemPrompt = executorSystemPrompt.trim();
	const boundedSystemPrompt = trimmedSystemPrompt.length > MAX_SYSTEM_PROMPT_CHARS
		? `${trimmedSystemPrompt.slice(0, MAX_SYSTEM_PROMPT_CHARS).trimEnd()}\n[executor system prompt truncated for advisor context]`
		: trimmedSystemPrompt;

	return `${ADVISOR_SYSTEM_PROMPT}

Executor system prompt:
<<<SYSTEM_PROMPT
${boundedSystemPrompt}
SYSTEM_PROMPT>>>

Active tools available to the executor:
${activeToolsSummary}`;
}

function buildPreview(text: string, lines: number): { preview: string; truncated: boolean } {
	const split = text.split("\n");
	if (split.length <= lines) return { preview: text, truncated: false };
	return { preview: `${split.slice(0, lines).join("\n")}\n…`, truncated: true };
}

function renderMessagesText(advisorMessages: AdvisorMessage[]): string {
	return advisorMessages
		.map((m) => {
			const role = m?.role === "assistant" ? "Assistant" : "User";
			let text = "";
			if (Array.isArray(m?.content)) {
				text = (m.content as Array<{ type?: string; text?: string }>)
					.filter((c) => c.type === "text")
					.map((c) => c.text)
					.join("\n");
			} else if (typeof m?.content === "string") {
				text = m.content;
			}
			return `=== ${role} ===\n${text}`;
		})
		.join("\n\n");
}

function buildFullPromptText(advisorPrompt: string, advisorMessages: AdvisorMessage[]): string {
	return `=== User ===\n${advisorPrompt}\n\n${renderMessagesText(advisorMessages)}`;
}

const RESUME_PROMPT_HEADER = `The consultation continues in this same advisory session. Below is the executor transcript activity SINCE your previous advice, followed by the current stage context. Factor in your earlier advice — note what the executor did or did not act on.`;

function buildResumePromptText(deltaMessages: AdvisorMessage[]): string {
	return `${RESUME_PROMPT_HEADER}\n\n${renderMessagesText(deltaMessages)}`;
}

/**
 * Tracks the external CLI session shared by consultations within one pi
 * session, so repeat calls resume it and send only the transcript delta —
 * keeping the provider-side KV/prompt cache warm instead of replaying the
 * full transcript as a brand-new conversation each time.
 */
interface AdvisorCliSession {
	/** cli|model|effort — a settings change invalidates the session. */
	key: string;
	sessionId: string;
	/** Transcript messages already shown to this session. */
	sentCount: number;
	/** Fingerprint of transcript[0], to detect branch switches/compaction rewrites. */
	firstMessageMark: string;
}

function messageMark(msg: AdvisorMessage): string {
	return JSON.stringify(msg.content ?? "").slice(0, 200);
}

function sessionKey(config: AdvisorConfig): string {
	const settings = config.clis[config.cliCommand];
	return [config.cliCommand, settings.model ?? "", settings.reasoningEffort ?? ""].join("|");
}

function runCliProcess(cliString: string, input: string, timeoutMs: number, signal: AbortSignal | undefined): Promise<string> {
	return new Promise<string>((resolve, reject) => {
		const [cmd, ...args] = cliString.split(/\s+/).filter(Boolean);
		const child = spawn(cmd, args, {
			stdio: ["pipe", "pipe", "pipe"],
			timeout: timeoutMs,
			shell: true,
		});

		let stdout = "";
		let stderr = "";
		child.stdout?.on("data", (chunk) => { stdout += String(chunk); });
		child.stderr?.on("data", (chunk) => { stderr += String(chunk); });

		child.on("error", (err) => reject(err));
		child.on("close", (code) => {
			if (code === 0) {
				resolve(stdout);
			} else {
				const errMsg = (stderr || stdout || `exit code ${code}`).slice(0, 500);
				reject(new Error(`Process exited with code ${code}: ${errMsg}`));
			}
		});

		// Pipe prompt to the CLI's stdin
		child.stdin?.write(input);
		child.stdin?.end();

		// Allow cancellation via AbortSignal (user Esc/Ctrl+C).
		// With shell:true on Windows, child.kill() only kills the cmd.exe
		// wrapper, so kill the whole process tree via taskkill.
		const killChild = () => {
			if (process.platform === "win32" && child.pid) {
				spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" });
			} else {
				child.kill();
			}
		};
		if (signal && !signal.aborted) {
			signal.addEventListener("abort", killChild, { once: true });
		}
	});
}

export default function advisorExtension(pi: ExtensionAPI) {
	let config = loadConfig().config;
	let usesThisRun = 0;
	let runToolEvents: RunToolEvent[] = [];
	let cliSession: AdvisorCliSession | undefined;

	// Catalog discovery is async (claude runs `claude --help`); cache per session.
	const catalogPromises: Partial<Record<CliName, Promise<CliCatalog>>> = {};
	const catalogCache: Partial<Record<CliName, CliCatalog>> = {};

	function getCatalog(cli: CliName): Promise<CliCatalog> {
		let promise = catalogPromises[cli];
		if (!promise) {
			promise = (cli === "codex" ? Promise.resolve().then(() => loadCodexCatalog()) : loadClaudeCatalog())
				.catch(() => STATIC_CATALOGS[cli])
				.then((catalog) => {
					catalogCache[cli] = catalog;
					return catalog;
				});
			catalogPromises[cli] = promise;
		}
		return promise;
	}

	function catalogSync(cli: CliName): CliCatalog {
		return catalogCache[cli] ?? STATIC_CATALOGS[cli];
	}

	function currentSettings(): CliSettings {
		return config.clis[config.cliCommand];
	}

	pi.on("agent_start", async (_, ctx) => {
		usesThisRun = 0;
		runToolEvents = [];
		ctx.ui.setStatus("advisor-nudge", undefined);
	});

	pi.on("tool_result", async (event, ctx) => {
		if (event.toolName === "advisor") return;
		runToolEvents.push(summarizeToolResult(event));

		const hint = shouldNudge(runToolEvents, usesThisRun, config.enabled, config.maxUsesPerRun);
		ctx.ui.setStatus("advisor-nudge", hint ?? undefined);
	});

	pi.on("session_start", async (_event, ctx) => {
		cliSession = undefined;
		const { config: loaded, notes } = loadConfig();
		config = loaded;
		updateToolRegistration();
		if (notes.length > 0) {
			saveConfig(config);
			ctx.ui.notify(`Advisor config migrated:\n- ${notes.join("\n- ")}`, "warning");
		}
		// Prefetch the inactive CLI's catalog too, so the menu and completions have data ready.
		void getCatalog(config.cliCommand === "codex" ? "claude" : "codex");
		const catalog = await getCatalog(config.cliCommand);
		const { settings, warnings } = validateCliSettings(currentSettings(), catalog);
		if (warnings.length > 0) {
			config.clis[config.cliCommand] = settings;
			saveConfig(config);
			ctx.ui.notify(`Advisor config auto-corrected (${config.cliCommand}):\n- ${warnings.join("\n- ")}`, "warning");
		}
	});

	function updateToolRegistration() {
		const activeTools = pi.getActiveTools();
		if (config.enabled) {
			if (!activeTools.includes("advisor")) {
				pi.setActiveTools([...activeTools, "advisor"]);
			}
			return;
		}
		if (activeTools.includes("advisor")) {
			pi.setActiveTools(activeTools.filter((tool) => tool !== "advisor"));
		}
	}

	pi.registerTool({
		name: "advisor",
		label: "Consult advisor",
		description: `Consult an external agent (${config.cliCommand}) for strategic guidance. Returns a verdict (On track / Course-correct / Not done yet) plus numbered action items.
The advisor sees the conversation transcript, your system prompt, and recent tool activity. It cannot call tools.`,
		promptSnippet: "advisor({ stage? }): consult external agent for strategic guidance → verdict + action items",
		promptGuidelines: [
			"Call advisor({ stage: 'initial' }) for non-trivial tasks after 2-3 reads, before committing to an approach",
			"Call advisor({ stage: 'recovery' }) when stuck, confused, or after a failed attempt",
			"Call advisor({ stage: 'final-check' }) after implementation + verification, before declaring complete",
			"Call advisor() with no args to auto-detect the stage",
			"Do not call advisor for syntax questions, API lookups, routine steps, tasks completable in <5 tool calls, or when your current plan is working",
			"You remain executor: advisor only advises. Execute returned action items unless evidence contradicts — then state the conflict explicitly instead of silently ignoring",
		],
		parameters: Type.Object({
			stage: Type.Optional(Type.Union([Type.Literal("initial"), Type.Literal("recovery"), Type.Literal("final-check")])),
		}),

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			config = loadConfig().config;
			ctx.ui.setStatus("advisor-nudge", undefined);

			if (usesThisRun >= config.maxUsesPerRun) {
				return {
					content: [{ type: "text", text: `Advisor usage limit reached (${config.maxUsesPerRun} per run). Continue without advisor guidance.` }],
					details: { error: "max_uses_exceeded", callNumber: usesThisRun } as AdvisorDetails,
				};
			}

			const stageInfo: AdvisorStageInfo = params.stage
				? { stage: params.stage, reason: "Executor explicitly signaled this stage." }
				: detectStage(runToolEvents, usesThisRun + 1);
			const recentToolActivity = buildRecentToolActivity(runToolEvents);
			const branch = ctx.sessionManager.getBranch();
			const signals = buildExecutorSignals(runToolEvents);
			const transcript = buildAdvisorTranscript(branch);
			if (transcript.length === 0) {
				return {
					content: [{ type: "text", text: "No conversation context available for advisor. Continue without advice." }],
					details: { error: "no_context", callNumber: usesThisRun, stage: stageInfo.stage } as AdvisorDetails,
				};
			}
			const closingContextMessage = buildClosingContextMessage(
				{ ...stageInfo, directive: stageDirective(stageInfo.stage) },
				recentToolActivity,
				signals,
			);

			// Only count uses once all preconditions passed and a real CLI call is about to happen.
			usesThisRun++;

			// Resume the previous advisor CLI session when the transcript is a pure
			// extension of what it already saw — then only the delta is sent, and the
			// provider prompt cache stays warm across consultations.
			const key = sessionKey(config);
			const resumable = cliSession !== undefined
				&& cliSession.key === key
				&& transcript.length >= cliSession.sentCount
				&& messageMark(transcript[0]) === cliSession.firstMessageMark;

			const buildFreshPrompt = (): string => {
				const advisorPrompt = buildAdvisorPrompt(ctx.getSystemPrompt(), buildActiveToolsSummary(pi));
				return buildFullPromptText(advisorPrompt, [...truncateTranscript(transcript, config.maxContextMessages), closingContextMessage]);
			};

			const startTime = Date.now();
			// Heartbeat so the TUI shows a live "consulting…" box with elapsed time.
			const tick = () => onUpdate?.({
				content: [{ type: "text", text: "" }],
				details: { callNumber: usesThisRun, stage: stageInfo.stage, pendingElapsedMs: Date.now() - startTime } as AdvisorDetails,
			});
			tick();
			const ticker = setInterval(tick, 1000);
			let cliString = "";
			try {
				let resumed = resumable;
				let rawOutput: string;
				if (resumable && cliSession) {
					cliString = getCliString(config, cliSession.sessionId);
					const deltaPrompt = buildResumePromptText([...transcript.slice(cliSession.sentCount), closingContextMessage]);
					try {
						rawOutput = await runCliProcess(cliString, deltaPrompt, config.timeoutMs, signal);
					} catch (resumeErr) {
						if (signal?.aborted) throw resumeErr;
						// Stale/expired session (CLI restarted, session GC'd, …) — fall back to a fresh one.
						cliSession = undefined;
						resumed = false;
						cliString = getCliString(config);
						rawOutput = await runCliProcess(cliString, buildFreshPrompt(), config.timeoutMs, signal);
					}
				} else {
					cliSession = undefined;
					cliString = getCliString(config);
					rawOutput = await runCliProcess(cliString, buildFreshPrompt(), config.timeoutMs, signal);
				}
				const elapsed = Date.now() - startTime;

				const { text: adviceText, sessionId } = CLI_DEFS[config.cliCommand].parseOutput(rawOutput);

				// Claude mints a new session id on every resume; codex keeps the thread
				// id stable. Always store the latest id reported by the CLI.
				cliSession = sessionId
					? { key, sessionId, sentCount: transcript.length, firstMessageMark: messageMark(transcript[0]) }
					: undefined;

				const usage: AdvisorUsage = {
					elapsedMs: elapsed,
					cliCommand: config.cliCommand,
					resumed,
				};

				if (!adviceText) {
					return {
						content: [{ type: "text", text: `(Advisor returned empty response — CLI: ${cliString}). Check that the CLI is properly configured.` }],
						details: { usage, callNumber: usesThisRun, stage: stageInfo.stage, error: "empty_response" } as AdvisorDetails,
					};
				}

				pi.appendEntry("advisor-usage", usage);

				return {
					content: [{ type: "text", text: adviceText }],
					details: { usage, callNumber: usesThisRun, stage: stageInfo.stage } as AdvisorDetails,
				};
			} catch (err) {
				const elapsed = Date.now() - startTime;
				const msg = err instanceof Error ? err.message : String(err);
				return {
					content: [{ type: "text", text: `Advisor call failed after ${elapsed}ms: ${msg}. Continue without advice.` }],
					details: { error: "execution_failed", message: msg, callNumber: usesThisRun, stage: stageInfo.stage } as AdvisorDetails,
				};
			} finally {
				clearInterval(ticker);
			}
		},

		renderCall() {
			return new Container();
		},

		renderResult(result, options: ToolRenderResultOptions, theme, _context) {
			const details = result.details as AdvisorDetails | undefined;
			const text = result.content[0]?.type === "text" ? result.content[0].text : "(no advice)";

			if (options.isPartial) {
				let header = theme.fg("toolTitle", theme.bold(`Advisor (${config.cliCommand})`)) + theme.fg("muted", " consulting…");
				if (details?.stage) header += " " + theme.fg("muted", stageLabel(details.stage));
				if (details?.pendingElapsedMs != null) {
					header += theme.fg("dim", ` ${Math.round(details.pendingElapsedMs / 1000)}s`);
				}
				const box = new Box(1, 0, (t) => theme.bg("toolPendingBg", t));
				box.addChild(new Text(header, 0, 0));
				return box;
			}

			if (details?.error) {
				const box = new Box(1, 0, (t) => theme.bg("toolErrorBg", t));
				box.addChild(new Text(theme.fg("error", "Advisor unavailable: ") + theme.fg("dim", text), 0, 0));
				return box;
			}

			const container = new Container();
			let header = theme.fg("toolTitle", theme.bold(`Advisor (${config.cliCommand})`));
			if (details?.stage) header += " " + theme.fg("muted", stageLabel(details.stage));
			if (details?.callNumber) header += theme.fg("dim", ` #${details.callNumber}/${config.maxUsesPerRun}`);
			const headerBox = new Box(1, 0, (t) => theme.bg("toolSuccessBg", t));
			headerBox.addChild(new Text(header, 0, 0));
			container.addChild(headerBox);
			container.addChild(new Spacer(1));

			if (options.expanded) {
				container.addChild(new Text(text, 0, 0));
			} else {
				const preview = buildPreview(text, 6);
				container.addChild(new Text(preview.preview, 0, 0));
				if (preview.truncated) {
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", keyHint("app.tools.expand", "to expand")), 0, 0));
				}
			}

			if (details?.usage) {
				container.addChild(new Spacer(1));
				const elapsed = details.usage.elapsedMs;
				const elapsedStr = elapsed >= 1000
					? `${(elapsed / 1000).toFixed(1)}s`
					: `${elapsed}ms`;
				container.addChild(
					new Text(
						theme.fg("dim", `${details.usage.cliCommand} · ${elapsedStr}${details.usage.resumed ? " · resumed" : ""}`),
						0,
						0,
					),
				);
			}

			return container;
		},
	});

	// ---------------------------------------------------------------------
	// Interactive settings menu (/advisor config)
	// ---------------------------------------------------------------------

	type SubmenuComponent = Component & { handleInput?: (data: string) => void };
	type ExtensionTheme = Parameters<Parameters<ExtensionCommandContext["ui"]["custom"]>[0]>[1];

	/** A submenu showing a SelectList, optionally with a "custom…" entry that swaps to a text input. */
	function choiceSubmenu(
		theme: ExtensionTheme,
		title: string,
		options: SelectItem[],
		opts: { current?: string; allowCustom?: boolean },
		done: (value?: string) => void,
	): SubmenuComponent {
		const CUSTOM_VALUE = " custom";
		let view: Container;
		let handler: (data: string) => void;

		const buildContainer = (): Container => {
			const container = new Container();
			container.addChild(new Text(theme.fg("accent", theme.bold(title)), 1, 1));
			return container;
		};

		const showInput = () => {
			const container = buildContainer();
			const input = new Input();
			input.focused = true;
			if (opts.current && opts.current !== CLI_DEFAULT_LABEL) input.setValue(opts.current);
			input.onSubmit = (value) => {
				const trimmed = value.trim();
				done(trimmed === "" ? CLI_DEFAULT_LABEL : trimmed);
			};
			input.onEscape = () => done(undefined);
			container.addChild(input);
			container.addChild(new Text(theme.fg("dim", "Enter to confirm · empty for CLI default · Esc to cancel"), 1, 0));
			view = container;
			handler = (data) => input.handleInput(data);
		};

		const showList = () => {
			const container = buildContainer();
			const items = [...options];
			if (opts.allowCustom) {
				items.push({ value: CUSTOM_VALUE, label: "custom…", description: "Type any value (e.g. a full model ID)" });
			}
			const list = new SelectList(items, 10, getSelectListTheme());
			const currentIndex = items.findIndex((item) => item.value === opts.current);
			if (currentIndex >= 0) list.setSelectedIndex(currentIndex);
			list.onCancel = () => done(undefined);
			list.onSelect = (item) => {
				if (item.value === CUSTOM_VALUE) {
					showInput();
					return;
				}
				done(item.value);
			};
			container.addChild(list);
			view = container;
			handler = (data) => list.handleInput(data);
		};

		showList();
		return {
			render: (width: number) => view.render(width),
			invalidate: () => view.invalidate(),
			handleInput: (data: string) => handler(data),
		};
	}

	/** A submenu with a single text input, validated on submit. */
	function inputSubmenu(
		theme: ExtensionTheme,
		ctx: ExtensionCommandContext,
		title: string,
		current: string,
		validate: (value: string) => string | undefined,
		done: (value?: string) => void,
	): SubmenuComponent {
		const container = new Container();
		container.addChild(new Text(theme.fg("accent", theme.bold(title)), 1, 1));
		const input = new Input();
		input.focused = true;
		input.setValue(current);
		input.onSubmit = (value) => {
			const trimmed = value.trim();
			const error = validate(trimmed);
			if (error) {
				ctx.ui.notify(error, "warning");
				done(undefined);
				return;
			}
			done(trimmed);
		};
		input.onEscape = () => done(undefined);
		container.addChild(input);
		container.addChild(new Text(theme.fg("dim", "Enter to confirm · Esc to cancel"), 1, 0));
		return {
			render: (width: number) => container.render(width),
			invalidate: () => container.invalidate(),
			handleInput: (data: string) => input.handleInput(data),
		};
	}

	function positiveIntValidator(min: number, label: string): (value: string) => string | undefined {
		return (value) => {
			const num = Number.parseInt(value, 10);
			if (Number.isNaN(num) || num < min || String(num) !== value) {
				return `${label} must be an integer ≥ ${min}`;
			}
			return undefined;
		};
	}

	async function openConfigMenu(ctx: ExtensionCommandContext): Promise<void> {
		// Make sure both catalogs are discovered before the menu renders.
		await Promise.all([getCatalog("codex"), getCatalog("claude")]);

		await ctx.ui.custom<undefined>((_tui, theme, _kb, done) => {
			const display = (value?: string) => value ?? CLI_DEFAULT_LABEL;

			const items: SettingItem[] = [
				{
					id: "enabled",
					label: "Enabled",
					currentValue: config.enabled ? "on" : "off",
					values: ["on", "off"],
					description: "Register the advisor tool for the executor",
				},
				{
					id: "cli",
					label: "CLI",
					currentValue: config.cliCommand,
					values: [...SUPPORTED_CLIS],
					description: "External agent CLI. Model and reasoning effort are saved per CLI.",
				},
				{
					id: "model",
					label: "Model",
					currentValue: display(currentSettings().model),
					description: "Model passed via --model (saved per CLI)",
					submenu: (_current, submenuDone) => {
						const catalog = catalogSync(config.cliCommand);
						const options: SelectItem[] = [
							{ value: CLI_DEFAULT_LABEL, label: CLI_DEFAULT_LABEL, description: "Use the CLI's own configured model" },
							...catalog.models.map((m) => ({
								value: m.id,
								label: m.id,
								description: m.efforts?.length ? `efforts: ${m.efforts.join(", ")}` : undefined,
							})),
						];
						return choiceSubmenu(theme, `Model (${config.cliCommand})`, options, {
							current: display(currentSettings().model),
							// When the catalog is exhaustive there is nothing valid outside it.
							allowCustom: !catalog.modelsComplete,
						}, submenuDone);
					},
				},
				{
					id: "reasoningEffort",
					label: "Reasoning effort",
					currentValue: display(currentSettings().reasoningEffort),
					description: "Reasoning effort (saved per CLI; options depend on the selected model)",
					submenu: (_current, submenuDone) => {
						const catalog = catalogSync(config.cliCommand);
						const efforts = effortsForModel(catalog, currentSettings().model);
						const options: SelectItem[] = [
							{ value: CLI_DEFAULT_LABEL, label: CLI_DEFAULT_LABEL, description: "Use the CLI's own default effort" },
							...efforts.map((effort) => ({ value: effort, label: effort })),
						];
						return choiceSubmenu(theme, `Reasoning effort (${config.cliCommand})`, options, {
							current: display(currentSettings().reasoningEffort),
						}, submenuDone);
					},
				},
				{
					id: "timeoutMs",
					label: "Timeout (ms)",
					currentValue: String(config.timeoutMs),
					description: "Max time to wait for the advisor CLI",
					submenu: (current, submenuDone) =>
						inputSubmenu(theme, ctx, "Timeout (ms)", current, positiveIntValidator(5000, "timeoutMs"), submenuDone),
				},
				{
					id: "maxUsesPerRun",
					label: "Max uses per run",
					currentValue: String(config.maxUsesPerRun),
					description: "Advisor consultations allowed per agent run",
					submenu: (current, submenuDone) =>
						inputSubmenu(theme, ctx, "Max uses per run", current, positiveIntValidator(1, "maxUsesPerRun"), submenuDone),
				},
				{
					id: "maxContextMessages",
					label: "Context messages",
					currentValue: String(config.maxContextMessages),
					description: "Transcript messages shared with the advisor",
					submenu: (current, submenuDone) =>
						inputSubmenu(theme, ctx, "Context messages", current, positiveIntValidator(4, "maxContextMessages"), submenuDone),
				},
			];

			const list = new SettingsList(
				items,
				items.length + 2,
				getSettingsListTheme(),
				(id, value) => applyMenuChange(id, value, list, ctx),
				() => done(undefined),
			);

			const container = new Container();
			container.addChild(new Text(theme.fg("accent", theme.bold("Advisor Settings")), 1, 1));
			container.addChild(list);
			return {
				render: (width: number) => container.render(width),
				invalidate: () => container.invalidate(),
				handleInput: (data: string) => list.handleInput(data),
			};
		});
	}

	function applyMenuChange(id: string, value: string, list: SettingsList, ctx: ExtensionCommandContext): void {
		const display = (v?: string) => v ?? CLI_DEFAULT_LABEL;
		switch (id) {
			case "enabled": {
				config.enabled = value === "on";
				updateToolRegistration();
				break;
			}
			case "cli": {
				if (!isCliName(value)) return;
				config.cliCommand = value;
				list.updateValue("model", display(currentSettings().model));
				list.updateValue("reasoningEffort", display(currentSettings().reasoningEffort));
				break;
			}
			case "model": {
				const settings = currentSettings();
				settings.model = value === CLI_DEFAULT_LABEL ? undefined : value;
				list.updateValue("model", display(settings.model));
				// The new model may not support the currently selected effort.
				const { settings: fixed, warnings } = validateCliSettings(settings, catalogSync(config.cliCommand));
				if (warnings.length > 0) {
					config.clis[config.cliCommand] = fixed;
					list.updateValue("reasoningEffort", display(fixed.reasoningEffort));
					ctx.ui.notify(warnings.join("\n"), "warning");
				}
				break;
			}
			case "reasoningEffort": {
				currentSettings().reasoningEffort = value === CLI_DEFAULT_LABEL ? undefined : value;
				list.updateValue("reasoningEffort", display(currentSettings().reasoningEffort));
				break;
			}
			case "timeoutMs": {
				config.timeoutMs = Number.parseInt(value, 10);
				break;
			}
			case "maxUsesPerRun": {
				config.maxUsesPerRun = Number.parseInt(value, 10);
				break;
			}
			case "maxContextMessages": {
				config.maxContextMessages = Number.parseInt(value, 10);
				break;
			}
			default:
				return;
		}
		saveConfig(config);
	}

	function showConfigText(ctx: ExtensionCommandContext): void {
		const status = config.enabled ? ctx.ui.theme.fg("success", "enabled") : ctx.ui.theme.fg("dim", "disabled");
		const settings = currentSettings();
		const lines = [
			"Advisor Configuration",
			"",
			`  Status:          ${status}`,
			`  CLI command:     → ${getCliString(config)}`,
			`  Model:           ${settings.model ?? CLI_DEFAULT_LABEL}`,
			`  Reasoning:       ${settings.reasoningEffort ?? CLI_DEFAULT_LABEL}`,
			`  Timeout:         ${config.timeoutMs}ms`,
			`  Max uses/run:    ${config.maxUsesPerRun}`,
			`  Context msgs:    ${config.maxContextMessages}`,
			"",
			"Usage:",
			"  /advisor on [cli]              Enable advisor (codex|claude)",
			"  /advisor off                   Disable advisor",
			"  /advisor config                Open interactive settings menu",
			"  /advisor config key=value      Set config value directly",
			"  /advisor ask                   Trigger consultation",
			"",
			`Config keys: cliCommand, model, reasoningEffort, timeoutMs, maxUsesPerRun, maxContextMessages`,
			`Valid CLIs: ${SUPPORTED_CLIS.join(", ")}`,
			`Reasoning efforts (${config.cliCommand}): ${effortsForModel(catalogSync(config.cliCommand), settings.model).join(", ")}`,
		];
		ctx.ui.notify(lines.join("\n"), "info");
	}

	pi.registerCommand("advisor", {
		description: "Manage advisor tool: on, off, config, ask",
		getArgumentCompletions: (prefix) => {
			const subcommands = ["on", "off", "config", "ask"];
			const trimmed = prefix.trim();
			if (!trimmed.includes(" ")) {
				const matches = subcommands.filter((s) => s.startsWith(trimmed));
				return matches.length > 0 ? matches.map((s) => ({ value: s, label: s })) : null;
			}

			const parts = trimmed.split(/\s+/);
			if (parts[0] === "on" && parts.length === 2) {
				const matches = SUPPORTED_CLIS.filter((c) => c.startsWith(parts[1]));
				return matches.length > 0 ? matches.map((c) => ({ value: `on ${c}`, label: c })) : null;
			}

			if (parts[0] === "config" && parts.length <= 2) {
				const lastPart = parts[parts.length - 1] ?? "";
				const eqIndex = lastPart.indexOf("=");

				if (eqIndex === -1) {
					// Completing key name
					const keys = ["cliCommand=", "model=", "reasoningEffort=", "timeoutMs=", "maxUsesPerRun=", "maxContextMessages="];
					const matches = keys.filter((k) => k.startsWith(lastPart));
					return matches.length > 0 ? matches.map((k) => ({ value: `config ${k}`, label: k })) : null;
				}

				// Completing value after =
				const key = lastPart.slice(0, eqIndex + 1);
				const val = lastPart.slice(eqIndex + 1);

				if (key === "model=") {
					const suggestions = catalogSync(config.cliCommand).models.map((m) => m.id);
					const matches = suggestions.filter((m) => m.startsWith(val));
					return matches.length > 0 ? matches.map((m) => ({ value: `config model=${m}`, label: m })) : null;
				}

				if (key === "reasoningEffort=") {
					const efforts = effortsForModel(catalogSync(config.cliCommand), currentSettings().model);
					const matches = efforts.filter((r) => r.startsWith(val));
					return matches.length > 0 ? matches.map((r) => ({ value: `config reasoningEffort=${r}`, label: r })) : null;
				}

				if (key === "cliCommand=") {
					const matches = SUPPORTED_CLIS.filter((c) => c.startsWith(val));
					return matches.length > 0 ? matches.map((c) => ({ value: `config cliCommand=${c}`, label: c })) : null;
				}
			}

			return null;
		},
		handler: async (args, ctx) => {
			const parts = args.trim().split(/\s+/);
			const subcommand = parts[0]?.toLowerCase() || "";
			const rest = parts.slice(1).join(" ");

			switch (subcommand) {
				case "on": {
					if (rest) {
						const cli = rest.trim().split(/\s+/)[0];
						if (!isCliName(cli)) {
							ctx.ui.notify(`Unknown CLI "${cli}". Valid CLIs: ${SUPPORTED_CLIS.join(", ")}`, "warning");
							return;
						}
						config.cliCommand = cli;
					}
					config.enabled = true;
					saveConfig(config);
					updateToolRegistration();
					const settings = currentSettings();
					ctx.ui.notify(
						`Advisor enabled: ${config.cliCommand}` +
						(settings.model ? ` (model: ${settings.model})` : "") +
						(settings.reasoningEffort ? ` (reasoning: ${settings.reasoningEffort})` : "") +
						`\nRun "/advisor config" to adjust, or "/advisor ask" to consult.`,
						"info",
					);
					break;
				}

				case "off": {
					config.enabled = false;
					saveConfig(config);
					updateToolRegistration();
					ctx.ui.notify("Advisor disabled", "info");
					break;
				}

				case "config": {
					if (!rest) {
						if (ctx.hasUI) {
							await openConfigMenu(ctx);
						} else {
							showConfigText(ctx);
						}
						return;
					}

					const match = rest.match(/^(\w+)=(.*)$/);
					if (!match) {
						ctx.ui.notify("Invalid format. Use: /advisor config key=value", "warning");
						return;
					}

					const [, key, value] = match;
					switch (key) {
						case "cliCommand": {
							if (!isCliName(value)) {
								ctx.ui.notify(`cliCommand must be one of: ${SUPPORTED_CLIS.join(", ")}`, "warning");
								return;
							}
							config.cliCommand = value;
							break;
						}
						case "timeoutMs": {
							const num = Number.parseInt(value, 10);
							if (Number.isNaN(num) || num < 5000) {
								ctx.ui.notify("timeoutMs must be at least 5000", "warning");
								return;
							}
							config.timeoutMs = num;
							break;
						}
						case "maxUsesPerRun": {
							const num = Number.parseInt(value, 10);
							if (Number.isNaN(num) || num < 1) {
								ctx.ui.notify("maxUsesPerRun must be a positive integer", "warning");
								return;
							}
							config.maxUsesPerRun = num;
							break;
						}
						case "maxContextMessages": {
							const num = Number.parseInt(value, 10);
							if (Number.isNaN(num) || num < 4) {
								ctx.ui.notify("maxContextMessages must be at least 4", "warning");
								return;
							}
							config.maxContextMessages = num;
							break;
						}
						case "model": {
							if (value.length === 0) {
								currentSettings().model = undefined;
								break;
							}
							const catalog = await getCatalog(config.cliCommand);
							if (catalog.modelsComplete && !catalog.models.some((m) => m.id === value)) {
								ctx.ui.notify(`Unknown ${config.cliCommand} model "${value}". Valid models: ${catalog.models.map((m) => m.id).join(", ")}`, "warning");
								return;
							}
							currentSettings().model = value;
							break;
						}
						case "reasoningEffort": {
							if (value.length === 0) {
								currentSettings().reasoningEffort = undefined;
								break;
							}
							const catalog = await getCatalog(config.cliCommand);
							const efforts = effortsForModel(catalog, currentSettings().model);
							if (!efforts.includes(value)) {
								ctx.ui.notify(`reasoningEffort must be one of: ${efforts.join(", ")}`, "warning");
								return;
							}
							currentSettings().reasoningEffort = value;
							break;
						}
						default:
							ctx.ui.notify("Unknown config key. Valid keys: cliCommand, model, reasoningEffort, timeoutMs, maxUsesPerRun, maxContextMessages", "warning");
							return;
					}

					saveConfig(config);
					const scope = key === "model" || key === "reasoningEffort" ? ` (${config.cliCommand})` : "";
					ctx.ui.notify(`Set ${key}=${value}${scope}`, "info");
					break;
				}

				case "ask": {
					if (!config.enabled) {
						ctx.ui.notify("Advisor is disabled. Use /advisor on to enable.", "warning");
						return;
					}
					const prompt = "Consult the advisor now using the current stage and recent evidence before proceeding.";
					if (ctx.isIdle()) {
						pi.sendUserMessage(prompt);
					} else {
						pi.sendUserMessage(prompt, { deliverAs: "steer" });
					}
					break;
				}

				default: {
					const status = config.enabled ? ctx.ui.theme.fg("success", "enabled") : ctx.ui.theme.fg("dim", "disabled");
					const settings = currentSettings();
					const lines = [
						`Advisor:      ${status}`,
						`CLI:          ${config.cliCommand}`,
						`Model:        ${settings.model ?? CLI_DEFAULT_LABEL}`,
						`Reasoning:    ${settings.reasoningEffort ?? CLI_DEFAULT_LABEL}`,
						`Timeout:      ${config.timeoutMs}ms`,
						"",
						"Commands:",
						"  /advisor on [cli]           Enable advisor (codex|claude)",
						"  /advisor off                Disable advisor",
						"  /advisor config             Open settings menu",
						"  /advisor ask                Trigger consultation",
					];
					ctx.ui.notify(lines.join("\n"), "info");
				}
			}
		},
	});
}

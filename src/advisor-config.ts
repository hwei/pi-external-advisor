/**
 * Advisor configuration: types, defaults, normalization and legacy migration.
 *
 * Config shape (advisor.json):
 * {
 *   enabled: boolean,
 *   cliCommand: "codex" | "claude",
 *   clis: { codex: { model?, reasoningEffort? }, claude: { model?, reasoningEffort? } },
 *   timeoutMs, maxUsesPerRun, maxContextMessages
 * }
 *
 * Legacy configs stored a single top-level model/reasoningEffort pair; those
 * are migrated into clis[cliCommand] on load.
 */

export type CliName = "codex" | "claude";

export const SUPPORTED_CLIS: CliName[] = ["codex", "claude"];

export function isCliName(value: unknown): value is CliName {
	return typeof value === "string" && (SUPPORTED_CLIS as string[]).includes(value);
}

export interface CliSettings {
	model?: string;
	reasoningEffort?: string;
}

export interface AdvisorConfig {
	enabled: boolean;
	cliCommand: CliName;
	clis: Record<CliName, CliSettings>;
	timeoutMs: number;
	maxUsesPerRun: number;
	maxContextMessages: number;
}

export const DEFAULT_CONFIG: AdvisorConfig = {
	enabled: false,
	cliCommand: "codex",
	clis: { codex: {}, claude: {} },
	timeoutMs: 300_000,
	maxUsesPerRun: 3,
	maxContextMessages: 18,
};

function cleanString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function buildCliSettings(model: unknown, reasoningEffort: unknown): CliSettings {
	const settings: CliSettings = {};
	const cleanModel = cleanString(model);
	const cleanEffort = cleanString(reasoningEffort);
	if (cleanModel !== undefined) settings.model = cleanModel;
	if (cleanEffort !== undefined) settings.reasoningEffort = cleanEffort;
	return settings;
}

function cleanCliSettings(raw: unknown): CliSettings {
	if (typeof raw !== "object" || raw === null) return {};
	const obj = raw as Record<string, unknown>;
	return buildCliSettings(obj.model, obj.reasoningEffort);
}

export interface NormalizedConfig {
	config: AdvisorConfig;
	/** Human-readable notes about migrations/corrections applied during load. */
	notes: string[];
}

/** Normalize raw JSON (any shape) into a valid AdvisorConfig, migrating legacy fields. */
export function normalizeConfig(raw: unknown): NormalizedConfig {
	const notes: string[] = [];
	if (typeof raw !== "object" || raw === null) {
		return { config: structuredClone(DEFAULT_CONFIG), notes };
	}
	const obj = raw as Record<string, unknown>;

	let cliCommand: CliName;
	if (isCliName(obj.cliCommand)) {
		cliCommand = obj.cliCommand;
	} else {
		cliCommand = DEFAULT_CONFIG.cliCommand;
		if (typeof obj.cliCommand === "string") {
			notes.push(`cliCommand "${obj.cliCommand}" is no longer supported; reset to "${cliCommand}"`);
		}
	}

	const rawClis = (typeof obj.clis === "object" && obj.clis !== null ? obj.clis : {}) as Record<string, unknown>;
	const clis: Record<CliName, CliSettings> = {
		codex: cleanCliSettings(rawClis.codex),
		claude: cleanCliSettings(rawClis.claude),
	};

	// Legacy migration: top-level model/reasoningEffort belonged to the active CLI.
	if (obj.clis === undefined && (obj.model !== undefined || obj.reasoningEffort !== undefined)) {
		if (isCliName(obj.cliCommand)) {
			clis[cliCommand] = buildCliSettings(obj.model, obj.reasoningEffort);
			notes.push(`migrated legacy model/reasoningEffort settings into "${cliCommand}"`);
		} else {
			notes.push("dropped legacy model/reasoningEffort settings from an unsupported CLI");
		}
	}

	return {
		config: {
			enabled: typeof obj.enabled === "boolean" ? obj.enabled : DEFAULT_CONFIG.enabled,
			cliCommand,
			clis,
			timeoutMs: typeof obj.timeoutMs === "number" ? obj.timeoutMs : DEFAULT_CONFIG.timeoutMs,
			maxUsesPerRun: typeof obj.maxUsesPerRun === "number" ? obj.maxUsesPerRun : DEFAULT_CONFIG.maxUsesPerRun,
			maxContextMessages: typeof obj.maxContextMessages === "number" ? obj.maxContextMessages : DEFAULT_CONFIG.maxContextMessages,
		},
		notes,
	};
}

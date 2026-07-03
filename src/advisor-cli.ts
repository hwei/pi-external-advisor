/**
 * CLI catalog discovery and settings validation.
 *
 * - codex: reads ~/.codex/models_cache.json and models_catalog_*.json, which
 *   list every model slug with its supported reasoning efforts. The merged
 *   list is treated as exhaustive (modelsComplete), so unknown models can be
 *   auto-corrected.
 * - claude: no enumeration API exists, so `claude --help` is parsed for the
 *   documented model aliases and the effort value list. Model names stay
 *   free-form (any full model ID is accepted); only efforts are validated.
 *
 * Discovery failures fall back to STATIC_CATALOGS.
 */

import { readdirSync, readFileSync } from "fs";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "path";
import type { CliName, CliSettings } from "./advisor-config.ts";

export interface CliModelInfo {
	id: string;
	/** Reasoning efforts supported by this specific model (codex catalogs only). */
	efforts?: string[];
	defaultEffort?: string;
}

export interface CliCatalog {
	models: CliModelInfo[];
	/** Efforts valid for the CLI overall (used when the model has no per-model list). */
	efforts: string[];
	/** True when `models` is exhaustive, allowing strict validation. */
	modelsComplete: boolean;
	source: "dynamic" | "static";
}

export const STATIC_CATALOGS: Record<CliName, CliCatalog> = {
	codex: {
		models: [{ id: "gpt-5.5", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "medium" }],
		efforts: ["low", "medium", "high", "xhigh"],
		modelsComplete: false,
		source: "static",
	},
	claude: {
		models: [{ id: "fable" }, { id: "opus" }, { id: "sonnet" }, { id: "haiku" }],
		efforts: ["low", "medium", "high", "xhigh", "max"],
		modelsComplete: false,
		source: "static",
	},
};

const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"];

function sortEfforts(efforts: Iterable<string>): string[] {
	return [...new Set(efforts)].sort((a, b) => {
		const ia = EFFORT_ORDER.indexOf(a);
		const ib = EFFORT_ORDER.indexOf(b);
		return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
	});
}

/** Parse one codex models_cache.json / models_catalog_*.json document. */
export function parseCodexCatalogJson(raw: unknown): CliModelInfo[] {
	if (typeof raw !== "object" || raw === null) return [];
	const models = (raw as { models?: unknown }).models;
	if (!Array.isArray(models)) return [];
	const result: CliModelInfo[] = [];
	for (const entry of models) {
		if (typeof entry !== "object" || entry === null) continue;
		const m = entry as Record<string, unknown>;
		if (typeof m.slug !== "string" || m.slug.length === 0) continue;
		const levels = Array.isArray(m.supported_reasoning_levels)
			? m.supported_reasoning_levels
					.map((level) => (typeof level === "object" && level !== null ? (level as { effort?: unknown }).effort : undefined))
					.filter((effort): effort is string => typeof effort === "string")
			: [];
		result.push({
			id: m.slug,
			efforts: levels.length > 0 ? levels : undefined,
			defaultEffort: typeof m.default_reasoning_level === "string" ? m.default_reasoning_level : undefined,
		});
	}
	return result;
}

/** Merge model lists (first occurrence of a slug wins) into a codex catalog. */
export function buildCodexCatalog(modelLists: CliModelInfo[][]): CliCatalog | undefined {
	const seen = new Map<string, CliModelInfo>();
	for (const list of modelLists) {
		for (const model of list) {
			if (!seen.has(model.id)) seen.set(model.id, model);
		}
	}
	if (seen.size === 0) return undefined;
	const models = [...seen.values()];
	const efforts = sortEfforts(models.flatMap((m) => m.efforts ?? []));
	return {
		models,
		efforts: efforts.length > 0 ? efforts : STATIC_CATALOGS.codex.efforts,
		modelsComplete: true,
		source: "dynamic",
	};
}

/** Read codex model catalogs from disk. Falls back to the static catalog. */
export function loadCodexCatalog(codexHome: string = join(homedir(), ".codex")): CliCatalog {
	const modelLists: CliModelInfo[][] = [];
	let files: string[];
	try {
		files = readdirSync(codexHome);
	} catch {
		return STATIC_CATALOGS.codex;
	}
	const catalogFiles = [
		...files.filter((f) => f === "models_cache.json"),
		...files.filter((f) => /^models_catalog_.*\.json$/.test(f)),
	];
	for (const file of catalogFiles) {
		try {
			modelLists.push(parseCodexCatalogJson(JSON.parse(readFileSync(join(codexHome, file), "utf-8"))));
		} catch {
			continue;
		}
	}
	return buildCodexCatalog(modelLists) ?? STATIC_CATALOGS.codex;
}

/** Extract the help text of a single option (from its flag to the next option). */
function optionBlock(helpText: string, flag: string): string {
	const start = helpText.indexOf(flag);
	if (start === -1) return "";
	const rest = helpText.slice(start + flag.length);
	const next = rest.search(/\n\s{1,8}-{1,2}[A-Za-z]/);
	return next === -1 ? rest : rest.slice(0, next);
}

/** Parse `claude --help` output for effort values and model alias suggestions. */
export function parseClaudeHelp(helpText: string): { models: string[]; efforts: string[] } {
	const efforts: string[] = [];
	const effortMatch = optionBlock(helpText, "--effort").match(/\(([a-z][a-z,\s]*)\)/);
	if (effortMatch) {
		efforts.push(...effortMatch[1].split(",").map((s) => s.trim()).filter(Boolean));
	}
	const models: string[] = [];
	for (const match of optionBlock(helpText, "--model").matchAll(/'([A-Za-z0-9._-]+)'/g)) {
		if (!models.includes(match[1])) models.push(match[1]);
	}
	return { models, efforts };
}

/** Run `claude --help` and parse it. Falls back to the static catalog. */
export function loadClaudeCatalog(): Promise<CliCatalog> {
	return new Promise((resolve) => {
		const fallback = STATIC_CATALOGS.claude;
		let settled = false;
		const finish = (catalog: CliCatalog) => {
			if (!settled) {
				settled = true;
				resolve(catalog);
			}
		};
		try {
			const child = spawn("claude", ["--help"], { stdio: ["ignore", "pipe", "ignore"], timeout: 15_000, shell: true });
			let stdout = "";
			child.stdout?.on("data", (chunk) => { stdout += String(chunk); });
			child.on("error", () => finish(fallback));
			child.on("close", (code) => {
				if (code !== 0) return finish(fallback);
				const { models, efforts } = parseClaudeHelp(stdout);
				if (efforts.length === 0) return finish(fallback);
				finish({
					models: models.length > 0 ? models.map((id) => ({ id })) : fallback.models,
					efforts,
					modelsComplete: false,
					source: "dynamic",
				});
			});
		} catch {
			finish(fallback);
		}
	});
}

export interface ValidationResult {
	settings: CliSettings;
	warnings: string[];
}

/**
 * Validate model/reasoningEffort against a catalog, auto-correcting invalid
 * values. Model is only enforced when the catalog is exhaustive.
 */
export function validateCliSettings(settings: CliSettings, catalog: CliCatalog): ValidationResult {
	const out: CliSettings = { ...settings };
	const warnings: string[] = [];

	let modelInfo: CliModelInfo | undefined;
	if (out.model) {
		modelInfo = catalog.models.find((m) => m.id === out.model);
		if (!modelInfo && catalog.modelsComplete) {
			warnings.push(`model "${out.model}" is not available (valid: ${catalog.models.map((m) => m.id).join(", ")}); reset to CLI default`);
			out.model = undefined;
		}
	}

	const validEfforts = modelInfo?.efforts?.length ? modelInfo.efforts : catalog.efforts;
	if (out.reasoningEffort && !validEfforts.includes(out.reasoningEffort)) {
		const fallback = modelInfo?.defaultEffort && validEfforts.includes(modelInfo.defaultEffort)
			? modelInfo.defaultEffort
			: undefined;
		warnings.push(
			`reasoningEffort "${out.reasoningEffort}" is not valid here (valid: ${validEfforts.join(", ")}); ` +
			(fallback ? `reset to "${fallback}"` : "reset to CLI default"),
		);
		out.reasoningEffort = fallback;
	}

	return { settings: out, warnings };
}

/** Efforts applicable to a given model within a catalog. */
export function effortsForModel(catalog: CliCatalog, model: string | undefined): string[] {
	if (model) {
		const info = catalog.models.find((m) => m.id === model);
		if (info?.efforts?.length) return info.efforts;
	}
	return catalog.efforts;
}

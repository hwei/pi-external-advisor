import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildCodexCatalog,
  effortsForModel,
  loadCodexCatalog,
  parseClaudeHelp,
  parseCodexCatalogJson,
  STATIC_CATALOGS,
  validateCliSettings,
} from '../src/advisor-cli.ts';
import { normalizeConfig, DEFAULT_CONFIG } from '../src/advisor-config.ts';

// --- codex catalog parsing ---

const CODEX_CACHE = {
  models: [
    {
      slug: 'gpt-5.5',
      default_reasoning_level: 'medium',
      supported_reasoning_levels: [
        { effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' },
      ],
    },
    { slug: 'o4-mini', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }] },
  ],
};

test('parseCodexCatalogJson extracts slugs and efforts', () => {
  const models = parseCodexCatalogJson(CODEX_CACHE);
  assert.deepEqual(models.map((m) => m.id), ['gpt-5.5', 'o4-mini']);
  assert.deepEqual(models[0].efforts, ['low', 'medium', 'high', 'xhigh']);
  assert.equal(models[0].defaultEffort, 'medium');
});

test('parseCodexCatalogJson tolerates malformed input', () => {
  assert.deepEqual(parseCodexCatalogJson(null), []);
  assert.deepEqual(parseCodexCatalogJson({ models: 'nope' }), []);
  assert.deepEqual(parseCodexCatalogJson({ models: [{ noslug: true }] }), []);
});

test('buildCodexCatalog merges lists, first occurrence wins, efforts sorted', () => {
  const catalog = buildCodexCatalog([
    parseCodexCatalogJson(CODEX_CACHE),
    [{ id: 'gpt-5.5', efforts: ['high'] }, { id: 'deepseek-v4-flash', efforts: ['high', 'xhigh'] }],
  ]);
  assert.ok(catalog);
  assert.deepEqual(catalog.models.map((m) => m.id), ['gpt-5.5', 'o4-mini', 'deepseek-v4-flash']);
  assert.deepEqual(catalog.models[0].efforts, ['low', 'medium', 'high', 'xhigh']);
  assert.equal(catalog.modelsComplete, true);
  assert.equal(catalog.source, 'dynamic');
});

test('buildCodexCatalog returns undefined for empty input', () => {
  assert.equal(buildCodexCatalog([[]]), undefined);
});

test('loadCodexCatalog reads catalog files from disk and falls back when missing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'advisor-codex-'));
  try {
    writeFileSync(join(dir, 'models_cache.json'), JSON.stringify(CODEX_CACHE));
    writeFileSync(join(dir, 'models_catalog_extra.json'), JSON.stringify({
      models: [{ slug: 'deepseek-v4-flash', supported_reasoning_levels: [{ effort: 'high' }, { effort: 'xhigh' }] }],
    }));
    writeFileSync(join(dir, 'models_catalog_broken.json'), '{not json');

    const catalog = loadCodexCatalog(dir);
    assert.deepEqual(catalog.models.map((m) => m.id).sort(), ['deepseek-v4-flash', 'gpt-5.5', 'o4-mini']);
    assert.equal(catalog.modelsComplete, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const fallback = loadCodexCatalog(join(tmpdir(), 'advisor-codex-does-not-exist'));
  assert.equal(fallback, STATIC_CATALOGS.codex);
});

// --- claude help parsing ---

const CLAUDE_HELP = `Usage: claude [options]

  --effort <level>                      Effort level for the current session
                                        (low, medium, high, xhigh, max)
  --fallback-model <model>              Enable automatic fallback
  --model <model>                       Model for the current session. Provide
                                        an alias for the latest model (e.g.
                                        'fable', 'opus', or 'sonnet') or a
                                        model's full name (e.g.
                                        'claude-fable-5').
  -n, --name <name>                     Set a display name for this session
`;

test('parseClaudeHelp extracts efforts and model aliases', () => {
  const { models, efforts } = parseClaudeHelp(CLAUDE_HELP);
  assert.deepEqual(efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(models, ['fable', 'opus', 'sonnet', 'claude-fable-5']);
});

test('parseClaudeHelp returns empty lists on unrecognized text', () => {
  const { models, efforts } = parseClaudeHelp('no options here');
  assert.deepEqual(efforts, []);
  assert.deepEqual(models, []);
});

// --- validation ---

const CODEX_CATALOG = buildCodexCatalog([parseCodexCatalogJson(CODEX_CACHE)]);

test('validateCliSettings keeps valid settings untouched', () => {
  const { settings, warnings } = validateCliSettings({ model: 'gpt-5.5', reasoningEffort: 'xhigh' }, CODEX_CATALOG);
  assert.deepEqual(settings, { model: 'gpt-5.5', reasoningEffort: 'xhigh' });
  assert.deepEqual(warnings, []);
});

test('validateCliSettings clears unknown model when catalog is complete', () => {
  const { settings, warnings } = validateCliSettings({ model: 'bogus' }, CODEX_CATALOG);
  assert.equal(settings.model, undefined);
  assert.equal(warnings.length, 1);
});

test('validateCliSettings resets invalid effort to the model default', () => {
  const { settings, warnings } = validateCliSettings({ model: 'gpt-5.5', reasoningEffort: 'bogus' }, CODEX_CATALOG);
  assert.equal(settings.reasoningEffort, 'medium');
  assert.equal(warnings.length, 1);
});

test('validateCliSettings validates effort against per-model list', () => {
  const { settings, warnings } = validateCliSettings({ model: 'o4-mini', reasoningEffort: 'xhigh' }, CODEX_CATALOG);
  assert.equal(settings.reasoningEffort, undefined);
  assert.equal(warnings.length, 1);
});

test('validateCliSettings keeps unknown model when catalog is incomplete (claude)', () => {
  const { settings, warnings } = validateCliSettings(
    { model: 'claude-opus-4-8', reasoningEffort: 'max' },
    STATIC_CATALOGS.claude,
  );
  assert.deepEqual(settings, { model: 'claude-opus-4-8', reasoningEffort: 'max' });
  assert.deepEqual(warnings, []);
});

test('effortsForModel prefers the per-model list and falls back to CLI efforts', () => {
  assert.deepEqual(effortsForModel(CODEX_CATALOG, 'o4-mini'), ['low', 'medium']);
  assert.deepEqual(effortsForModel(CODEX_CATALOG, 'unknown'), CODEX_CATALOG.efforts);
  assert.deepEqual(effortsForModel(CODEX_CATALOG, undefined), CODEX_CATALOG.efforts);
});

// --- config normalization / migration ---

test('normalizeConfig returns defaults for garbage input', () => {
  assert.deepEqual(normalizeConfig(null).config, DEFAULT_CONFIG);
  assert.deepEqual(normalizeConfig('x').config, DEFAULT_CONFIG);
});

test('normalizeConfig migrates legacy top-level model/reasoningEffort into the active CLI', () => {
  const { config, notes } = normalizeConfig({
    enabled: true,
    cliCommand: 'claude',
    model: 'opus',
    reasoningEffort: 'high',
    timeoutMs: 60000,
  });
  assert.equal(config.cliCommand, 'claude');
  assert.deepEqual(config.clis.claude, { model: 'opus', reasoningEffort: 'high' });
  assert.deepEqual(config.clis.codex, {});
  assert.equal(config.timeoutMs, 60000);
  assert.equal(notes.length, 1);
});

test('normalizeConfig drops unsupported CLIs (e.g. opencode) and their legacy settings', () => {
  const { config, notes } = normalizeConfig({
    enabled: true,
    cliCommand: 'opencode',
    model: 'anthropic/claude-sonnet-4',
  });
  assert.equal(config.cliCommand, 'codex');
  assert.equal(config.clis.codex.model, undefined);
  assert.equal(config.clis.claude.model, undefined);
  assert.equal(notes.length, 2);
});

test('normalizeConfig accepts the new per-CLI shape unchanged', () => {
  const { config, notes } = normalizeConfig({
    enabled: true,
    cliCommand: 'codex',
    clis: {
      codex: { model: 'gpt-5.5', reasoningEffort: 'high' },
      claude: { model: 'fable' },
    },
  });
  assert.deepEqual(config.clis.codex, { model: 'gpt-5.5', reasoningEffort: 'high' });
  assert.deepEqual(config.clis.claude, { model: 'fable' });
  assert.deepEqual(notes, []);
});

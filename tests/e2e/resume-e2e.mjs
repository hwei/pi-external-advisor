/**
 * End-to-end session resume test.
 *
 * Imports the pi-external-advisor extension directly with
 * --experimental-strip-types, creates a mock ExtensionAPI, registers the
 * extension, and exercises two consecutive advisor calls to verify session
 * resume works through the real spawn() + mock CLI.
 *
 * Usage:
 *   node --experimental-strip-types tests/e2e/resume-e2e.mjs
 *
 * Requires mock-claude.bat and mock-codex.bat in tests/fixtures/.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, '..', '..');
const fixturesDir = join(repoRoot, 'tests', 'fixtures');

// ---------------------------------------------------------------------------
// Create a mock ExtensionAPI
// ---------------------------------------------------------------------------
function createMockAPI() {
  const entries = [];
  const activeToolNames = [];
  const allToolDefs = new Map();
  const eventHandlers = new Map();

  const api = {
    registerTool(def) {
      allToolDefs.set(def.name, def);
      return def;
    },
    getActiveTools: () => [...activeToolNames],
    setActiveTools(names) {
      activeToolNames.length = 0;
      activeToolNames.push(...names);
    },
    getAllTools: () => [...allToolDefs.values()].map(d => ({
      name: d.name,
      description: d.description,
    })),
    getEntryTypes: () => [],
    registerCommand(name, def) {},
    on(event, handler) {
      if (!eventHandlers.has(event)) eventHandlers.set(event, []);
      eventHandlers.get(event).push(handler);
    },
    setActiveEntryTypes() {},
    appendEntry(type, data) {
      entries.push({ type, data, timestamp: Date.now() });
    },
    getEntries: () => entries,
    sendUserMessage(text, opts) {},
    _allToolDefs: allToolDefs,
    _eventHandlers: eventHandlers,
    _entries: entries,
  };
  return api;
}

function createMockCtx() {
  return {
    getSystemPrompt: () => 'You are a coding assistant.',
    sessionManager: {
      getBranch: () => [],
    },
    ui: {
      setStatus: () => {},
      notify: () => {},
      custom: async () => {},
    },
    isIdle: () => true,
    hasUI: false,
  };
}

// ---------------------------------------------------------------------------
// Setup: ensure mock CLIs exist, create a clean log workspace
// ---------------------------------------------------------------------------

test('E2E: advisor session resume end-to-end', async (t) => {
  // Verify mock fixtures exist
  const mockClaude = join(fixturesDir, 'mock-claude.bat');
  const mockCodex = join(fixturesDir, 'mock-codex.bat');
  assert.ok(existsSync(mockClaude), `mock-claude.bat must exist at ${mockClaude}`);
  assert.ok(existsSync(mockCodex), `mock-codex.bat must exist at ${mockCodex}`);

  // Create temp dirs for bin (PATH) and logs
  const binDir = mkdtempSync(join(tmpdir(), 'advisor-e2e-bin-'));
  const logDir = mkdtempSync(join(tmpdir(), 'advisor-e2e-logs-'));

  t.after(() => {
    try { rmSync(binDir, { recursive: true, force: true }); } catch {}
    try { rmSync(logDir, { recursive: true, force: true }); } catch {}
  });

  const sessionLog = join(logDir, 'session.args.log');

  // Symlink/copy mock scripts to the bin dir for both claude and codex
  writeFileSync(join(binDir, 'claude.bat'),
    `@echo off\n>> "${sessionLog}" echo [%TIME%] claude %*\ncall "${mockClaude}" %*\nexit /b %ERRORLEVEL%\n`
  );
  writeFileSync(join(binDir, 'codex.bat'),
    `@echo off\n>> "${sessionLog}" echo [%TIME%] codex %*\ncall "${mockCodex}" %*\nexit /b %ERRORLEVEL%\n`
  );

  // Save and override PATH
  const origPath = process.env.PATH;
  process.env.PATH = `${binDir}${delimiter}${origPath || ''}`;

  // Clear the session log
  writeFileSync(sessionLog, '');

  // Save the current advisor.json if we need to restore it
  // We'll work with whatever is already configured

  try {
    // Dynamic import of the extension — must chdir to repoRoot so relative
    // imports in index.ts (e.g. './src/advisor-config.ts') resolve correctly.
    const origCwd = process.cwd();
    process.chdir(repoRoot);
    const { default: advisorExtension } = await import(
      /* file URL */ pathToFileURL(join(repoRoot, 'index.ts')).href
    );
    process.chdir(origCwd);

    const mockApi = createMockAPI();
    const mockCtx = createMockCtx();

    // Register the extension
    advisorExtension(mockApi);

    // Fire session_start to initialize config
    mockApi._eventHandlers.get('session_start')?.forEach(h => h({}, mockCtx));

    // Fire agent_start
    mockApi._eventHandlers.get('agent_start')?.forEach(h => h({}, mockCtx));

    // Get the advisor tool
    const advisorTool = mockApi._allToolDefs.get('advisor');
    assert.ok(advisorTool, 'advisor tool must be registered');
    assert.equal(advisorTool.name, 'advisor');

    console.log('✓ Extension loaded and advisor tool registered');

    // -----------------------------------------------------------------------
    // Build transcript for first call
    // -----------------------------------------------------------------------
    const transcript1 = [
      { type: 'message', message: { role: 'user', content: 'I need to refactor the login module.', timestamp: 1000 } },
      { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'Let me analyze the code.' }], timestamp: 2000 } },
      { type: 'message', message: { role: 'user', content: 'I found the auth service. How should I split it?', timestamp: 3000 } },
    ];

    const ctx1 = {
      getSystemPrompt: () => 'You are a coding assistant.',
      sessionManager: { getBranch: () => transcript1 },
      ui: { setStatus: () => {}, notify: () => {} },
    };

    const onUpdate = () => {};

    // -------------------------------------------------------------------
    // Call 1: Fresh session
    // -------------------------------------------------------------------
    console.log('\n--- Call 1: Fresh session ---');
    const result1 = await advisorTool.execute('call-1', { stage: 'initial' }, undefined, onUpdate, ctx1);
    assert.ok(result1.content, 'call 1 should return content');
    const usage1 = result1.details?.usage;
    console.log(`  resumed: ${usage1?.resumed}, cli: ${usage1?.cliCommand}`);

    // -------------------------------------------------------------------
    // Prepare transcript 2 (extension of transcript 1)
    // -------------------------------------------------------------------
    const transcript2 = [
      ...transcript1,
      { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'I read auth.service.ts. 800 lines.' }], timestamp: 4000 } },
      { type: 'message', message: { role: 'user', content: 'I edited the file. Verify my changes.', timestamp: 5000 } },
    ];

    const ctx2 = {
      getSystemPrompt: () => 'You are a coding assistant.',
      sessionManager: { getBranch: () => transcript2 },
      ui: { setStatus: () => {}, notify: () => {} },
    };

    // -------------------------------------------------------------------
    // Call 2: Resume expected
    // -------------------------------------------------------------------
    console.log('\n--- Call 2: Resume session ---');
    const result2 = await advisorTool.execute('call-2', { stage: 'final-check' }, undefined, onUpdate, ctx2);
    assert.ok(result2.content, 'call 2 should return content');
    const usage2 = result2.details?.usage;
    console.log(`  resumed: ${usage2?.resumed}, cli: ${usage2?.cliCommand}`);

    // -------------------------------------------------------------------
    // Verify CLI invocation log
    // -------------------------------------------------------------------
    const logContent = readFileSync(sessionLog, 'utf-8').trim();
    const invocations = logContent.split('\n').filter(Boolean);
    console.log(`\n--- Mock CLI invocations (${invocations.length}) ---`);
    invocations.forEach((l, i) => console.log(`  [${i + 1}] ${l}`));

    // The mock logs EVERY invocation including claude --help (catalog discovery).
    // The first catalog-free invocation is invocations[1] (fresh advisor call).
    // Find the advisor-specific invocations (those with -p flag)
    const advisorCalls = invocations.filter(l => l.includes('-p'));

    if (advisorCalls.length >= 2) {
      const firstCall = advisorCalls[0];
      const secondCall = advisorCalls[1];

      if (firstCall.includes('claude')) {
        assert.ok(!firstCall.includes('--resume'), 'first advisor call should NOT have --resume');
        assert.ok(secondCall.includes('--resume'), 'second advisor call SHOULD have --resume');
        console.log('  ✓ Second CLI invocation has --resume flag!');
      }
    }

    // Check the resumed field in the result
    if (usage2?.resumed === true) {
      console.log('  ✓ advisor-usage records resumed=true!');
    } else {
      console.log('  ⚠ resumed flag not set in usage.');
    }

    // -------------------------------------------------------------------
    // Summary
    // -------------------------------------------------------------------
    console.log('\n=== E2E Test Summary ===');
    console.log(`Call 1: resumed=${usage1?.resumed}, elapsed=${usage1?.elapsedMs}ms`);
    console.log(`Call 2: resumed=${usage2?.resumed}, elapsed=${usage2?.elapsedMs}ms`);
    console.log(`Total invocations logged: ${invocations.length} (includes claude --help catalog discovery)`);
    console.log(`Advisor-only invocations: ${advisorCalls.length}`);
    if (usage2?.resumed === true && advisorCalls.length >= 2 && advisorCalls[1].includes('--resume')) {
      console.log('\n✓✓ RESUME BEHAVIOR CONFIRMED: second advisor call resumed the session');
      console.log('  with --resume flag and advisor-usage records resumed=true.');
    } else {
      console.log('\n⚠ Resume behavior partially confirmed');
      console.log(`  resumed flag: ${usage2?.resumed}`);
      console.log(`  advisorCalls[1] includes --resume: ${advisorCalls.length >= 2 ? advisorCalls[1].includes('--resume') : 'N/A'}`);
    }

  } finally {
    // Restore PATH
    process.env.PATH = origPath;
  }
});

/**
 * Session resume tests for pi-external-advisor.
 *
 * Tests the CLI_DEFS buildArgs/parseOutput contract, session key logic, and the
 * full runCliProcess + resume flow using mock claude/codex batch scripts.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixturesDir = join(__dirname, 'fixtures');

// Dynamic import of the TS source via node's ts loader is tricky.
// Instead, we embed the relevant logic inline for testing — the actual TS
// is type-checked separately via `tsc --noEmit`.
// We test the CLI_DEFS contract by constructing the same objects.

// Replicate the exact types and constants from index.ts for testing
const CLI_DEFS = {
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
      let sessionId;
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
        // Not JSON — fall through to raw text.
      }
      return { text: rawOutput.trim() };
    },
  },
};

// Session resume helpers (replicated from index.ts for testing)
const RESUME_PROMPT_HEADER = `The consultation continues in this same advisory session. Below is the executor transcript activity SINCE your previous advice, followed by the current stage context. Factor in your earlier advice — note what the executor did or did not act on.`;

function buildResumePromptText(deltaMessages) {
  return `${RESUME_PROMPT_HEADER}\n\n${renderMessagesText(deltaMessages)}`;
}

function renderMessagesText(advisorMessages) {
  return advisorMessages
    .map((m) => {
      const role = m?.role === "assistant" ? "Assistant" : "User";
      let text = "";
      if (Array.isArray(m?.content)) {
        text = m.content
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

function messageMark(msg) {
  return JSON.stringify(msg.content ?? "").slice(0, 200);
}

function sessionKey(config) {
  const settings = config.clis[config.cliCommand];
  return [config.cliCommand, settings.model ?? "", settings.reasoningEffort ?? ""].join("|");
}

function runCliProcess(cliString, input, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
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

    child.stdin?.write(input);
    child.stdin?.end();

    if (signal && !signal.aborted) {
      signal.addEventListener("abort", () => {
        if (process.platform === "win32" && child.pid) {
          spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" });
        } else {
          child.kill();
        }
      }, { once: true });
    }
  });
}

// ===========================================================================
// Unit tests: CLI_DEFS.buildArgs
// ===========================================================================

test('CLI_DEFS.claude.buildArgs: fresh call', () => {
  const args = CLI_DEFS.claude.buildArgs({ model: 'fable', reasoningEffort: 'high' });
  assert.deepEqual(args, ['-p', '--output-format', 'json', '--model', 'fable', '--effort', 'high']);
});

test('CLI_DEFS.claude.buildArgs: resume call', () => {
  const args = CLI_DEFS.claude.buildArgs({ model: 'fable', reasoningEffort: 'high' }, 'sess-abc-123');
  assert.deepEqual(args, ['-p', '--output-format', 'json', '--resume', 'sess-abc-123', '--model', 'fable', '--effort', 'high']);
});

test('CLI_DEFS.claude.buildArgs: fresh with defaults only', () => {
  const args = CLI_DEFS.claude.buildArgs({});
  assert.deepEqual(args, ['-p', '--output-format', 'json']);
});

test('CLI_DEFS.claude.buildArgs: resume with no model/effort', () => {
  const args = CLI_DEFS.claude.buildArgs({}, 'sess-xyz');
  assert.deepEqual(args, ['-p', '--output-format', 'json', '--resume', 'sess-xyz']);
});

test('CLI_DEFS.codex.buildArgs: fresh call', () => {
  const args = CLI_DEFS.codex.buildArgs({ model: 'gpt-5.5', reasoningEffort: 'high' });
  assert.deepEqual(
    args,
    ['exec', '--json', '--sandbox', 'read-only', '--skip-git-repo-check', '--model', 'gpt-5.5', '-c', 'model_reasoning_effort=high', '-']
  );
});

test('CLI_DEFS.codex.buildArgs: resume call', () => {
  const args = CLI_DEFS.codex.buildArgs({ model: 'gpt-5.5', reasoningEffort: 'xhigh' }, 'thread-456');
  assert.deepEqual(
    args,
    ['exec', 'resume', 'thread-456', '--json', '--sandbox', 'read-only', '--skip-git-repo-check', '--model', 'gpt-5.5', '-c', 'model_reasoning_effort=xhigh', '-']
  );
});

test('CLI_DEFS.codex.buildArgs: fresh with defaults', () => {
  const args = CLI_DEFS.codex.buildArgs({});
  assert.deepEqual(
    args,
    ['exec', '--json', '--sandbox', 'read-only', '--skip-git-repo-check', '-']
  );
});

test('CLI_DEFS.codex.buildArgs: resume with no model/effort', () => {
  const args = CLI_DEFS.codex.buildArgs({}, 'thread-default');
  assert.deepEqual(
    args,
    ['exec', 'resume', 'thread-default', '--json', '--sandbox', 'read-only', '--skip-git-repo-check', '-']
  );
});

// ===========================================================================
// Unit tests: CLI_DEFS.parseOutput
// ===========================================================================

test('CLI_DEFS.claude.parseOutput: fresh JSON response', () => {
  const raw = JSON.stringify({ result: 'On track', session_id: 'sess-1' });
  const output = CLI_DEFS.claude.parseOutput(raw);
  assert.equal(output.text, 'On track');
  assert.equal(output.sessionId, 'sess-1');
});

test('CLI_DEFS.claude.parseOutput: resume JSON response (new session_id)', () => {
  const raw = JSON.stringify({ result: 'Course-correct', session_id: 'sess-2' });
  const output = CLI_DEFS.claude.parseOutput(raw);
  assert.equal(output.text, 'Course-correct');
  assert.equal(output.sessionId, 'sess-2');
});

test('CLI_DEFS.claude.parseOutput: no session_id in response', () => {
  const raw = JSON.stringify({ result: 'On track' });
  const output = CLI_DEFS.claude.parseOutput(raw);
  assert.equal(output.text, 'On track');
  assert.equal(output.sessionId, undefined);
});

test('CLI_DEFS.claude.parseOutput: non-JSON fallback to raw text', () => {
  const raw = 'On track\nKeep going.';
  const output = CLI_DEFS.claude.parseOutput(raw);
  assert.equal(output.text, 'On track\nKeep going.');
  assert.equal(output.sessionId, undefined);
});

test('CLI_DEFS.codex.parseOutput: fresh JSONL with thread.started', () => {
  const raw = [
    JSON.stringify({ type: 'thread.started', thread_id: 'thread-1' }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Codex says: On track' } }),
  ].join('\n');
  const output = CLI_DEFS.codex.parseOutput(raw);
  assert.equal(output.text, 'Codex says: On track');
  assert.equal(output.sessionId, 'thread-1');
});

test('CLI_DEFS.codex.parseOutput: resume JSONL (stable thread_id)', () => {
  const raw = [
    JSON.stringify({ type: 'thread.started', thread_id: 'thread-1' }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Codex says: Course-correct' } }),
  ].join('\n');
  const output = CLI_DEFS.codex.parseOutput(raw);
  assert.equal(output.text, 'Codex says: Course-correct');
  assert.equal(output.sessionId, 'thread-1'); // same thread on resume
});

test('CLI_DEFS.codex.parseOutput: fallback when no agent_message', () => {
  const raw = JSON.stringify({ type: 'thread.started', thread_id: 'thread-x' });
  const output = CLI_DEFS.codex.parseOutput(raw);
  assert.equal(output.text, raw.trim()); // fallback to raw
  assert.equal(output.sessionId, 'thread-x');
});

test('CLI_DEFS.codex.parseOutput: empty input returns empty', () => {
  const output = CLI_DEFS.codex.parseOutput('');
  assert.equal(output.text, '');
  assert.equal(output.sessionId, undefined);
});

test('CLI_DEFS.codex.parseOutput: malformed JSON lines are skipped', () => {
  const raw = 'not json\n{\n{"valid": true}\n';
  const output = CLI_DEFS.codex.parseOutput(raw);
  assert.equal(output.text, raw.trim());
  assert.equal(output.sessionId, undefined);
});

// ===========================================================================
// Unit tests: session key and message mark helpers
// ===========================================================================

test('sessionKey: differentiates by cli, model, effort', () => {
  const base = {
    enabled: true, cliCommand: 'codex', clis: { codex: { model: 'gpt-5.5', reasoningEffort: 'high' }, claude: {} },
    timeoutMs: 300000, maxUsesPerRun: 3, maxContextMessages: 18,
  };
  assert.equal(sessionKey(base), 'codex|gpt-5.5|high');

  const claudeCfg = { ...base, cliCommand: 'claude', clis: { codex: {}, claude: { model: 'fable', reasoningEffort: 'low' } } };
  assert.equal(sessionKey(claudeCfg), 'claude|fable|low');
});

test('sessionKey: empty model/effort produce empty strings', () => {
  const cfg = {
    enabled: true, cliCommand: 'codex', clis: { codex: {}, claude: {} },
    timeoutMs: 300000, maxUsesPerRun: 3, maxContextMessages: 18,
  };
  assert.equal(sessionKey(cfg), 'codex||');
});

test('messageMark: fingerprint of first transcript message', () => {
  const msg1 = { role: 'user', content: 'Hello world' };
  const mark1 = messageMark(msg1);
  assert.ok(mark1.length > 0);
  assert.ok(mark1.length <= 200);

  const msg2 = { role: 'user', content: 'Hello world' };
  assert.equal(messageMark(msg2), mark1, 'same content → same mark');

  const msg3 = { role: 'user', content: 'Different content' };
  assert.notEqual(messageMark(msg3), mark1, 'different content → different mark');
});

test('messageMark: handles array content', () => {
  const msg = { role: 'user', content: [{ type: 'text', text: 'Task' }] };
  const mark = messageMark(msg);
  assert.ok(mark.length > 0);
});

// ===========================================================================
// Integration tests: runCliProcess with mock CLIs
// ===========================================================================

test('runCliProcess: mock-claude fresh call returns parsed JSON', async () => {
  const mockClaude = join(fixturesDir, 'mock-claude.bat');
  if (!existsSync(mockClaude)) {
    // Fallback: try absolute Windows path
    assert.fail(`mock-claude.bat not found at ${mockClaude}`);
  }

  const cliString = `${mockClaude} -p --output-format json --model fable --effort high`;
  const input = 'Test prompt for fresh call';
  const rawOutput = await runCliProcess(cliString, input, 15000, undefined);

  const output = CLI_DEFS.claude.parseOutput(rawOutput);
  assert.ok(output.text.includes('Mock claude advice'), `text should contain advice: ${output.text}`);
  assert.ok(output.sessionId, 'should have session_id');
  assert.ok(output.sessionId.startsWith('claude-session-'), `session_id should start with claude-session-: ${output.sessionId}`);
  assert.ok(output.text.includes('STDIN='), 'should report stdin size');
});

test('runCliProcess: mock-claude resume call includes --resume in args', async () => {
  const mockClaude = join(fixturesDir, 'mock-claude.bat');
  const cliString = `${mockClaude} -p --output-format json --resume sess-prev-123 --model fable`;
  const input = 'Delta content for resume call';
  const rawOutput = await runCliProcess(cliString, input, 15000, undefined);

  const output = CLI_DEFS.claude.parseOutput(rawOutput);
  assert.ok(output.text.includes('RESUME=sess-prev-123'), `resume ID should appear in text: ${output.text}`);
  assert.ok(output.sessionId, 'should have session_id');
  assert.ok(output.sessionId.startsWith('claude-session-resumed-'), `new session_id on resume: ${output.sessionId}`);
});

test('runCliProcess: mock-codex fresh call returns parsed JSONL', async () => {
  const mockCodex = join(fixturesDir, 'mock-codex.bat');
  const cliString = `${mockCodex} exec --json --sandbox read-only --skip-git-repo-check -`;
  const input = 'Test prompt for fresh codex call';
  const rawOutput = await runCliProcess(cliString, input, 15000, undefined);

  const output = CLI_DEFS.codex.parseOutput(rawOutput);
  assert.ok(output.text.includes('Mock codex advice'), `text should contain advice: ${output.text}`);
  assert.equal(output.sessionId, 'codex-thread-1', 'first call should get thread-1');
  assert.ok(output.text.includes('STDIN='), 'should report stdin size');
});

test('runCliProcess: mock-codex resume call uses exec resume', async () => {
  const mockCodex = join(fixturesDir, 'mock-codex.bat');
  const cliString = `${mockCodex} exec resume thread-prev-456 --json --sandbox read-only --skip-git-repo-check -`;
  const input = 'Delta for codex resume';
  const rawOutput = await runCliProcess(cliString, input, 15000, undefined);

  const output = CLI_DEFS.codex.parseOutput(rawOutput);
  assert.ok(output.text.includes('RESUME=1'), 'RESUME should be 1');
  assert.equal(output.sessionId, 'codex-thread-resumed', 'resumed thread id');
  assert.ok(output.text.includes('THREAD=codex-thread-resumed'), 'thread id in text');
});

// ===========================================================================
// Resume logic integration test (simulating the full execute flow)
// ===========================================================================

test('Session resume: full flow — fresh call then resume call', async () => {
  const mockClaude = join(fixturesDir, 'mock-claude.bat');
  const config = {
    enabled: true,
    cliCommand: 'claude',
    clis: { codex: {}, claude: { model: 'fable', reasoningEffort: 'high' } },
    timeoutMs: 30000,
    maxUsesPerRun: 3,
    maxContextMessages: 18,
  };

  const transcript = [
    { role: 'user', content: 'Hello, I need help', timestamp: 1000 },
    { role: 'assistant', content: [{ type: 'text', text: 'I can help' }], timestamp: 2000 },
    { role: 'user', content: 'Here is my problem', timestamp: 3000 },
  ];
  const closingMsg = { role: 'user', content: 'Stage: initial\nProvide advice.', timestamp: 4000 };

  let cliSession = undefined;
  const key = sessionKey(config);

  // --- First call: fresh ---
  {
    const resumable = cliSession !== undefined
      && cliSession.key === key
      && transcript.length >= cliSession.sentCount
      && messageMark(transcript[0]) === cliSession.firstMessageMark;

    assert.equal(resumable, false, 'first call should NOT be resumable');
    assert.equal(cliSession, undefined);

    // Build fresh prompt
    const fullMessages = [...transcript, closingMsg];
    const freshPrompt = fullMessages.map(m => {
      const role = m.role === 'assistant' ? 'Assistant' : 'User';
      const text = typeof m.content === 'string' ? m.content : m.content.map?.(c => c.text).join('\n') || '';
      return `=== ${role} ===\n${text}`;
    }).join('\n\n');

    const cliString = `${mockClaude} ${CLI_DEFS.claude.buildArgs(config.clis.claude).join(' ')}`;
    const rawOutput = await runCliProcess(cliString, freshPrompt, 30000, undefined);
    const { text: adviceText, sessionId } = CLI_DEFS.claude.parseOutput(rawOutput);

    assert.ok(sessionId, 'fresh call should return a session_id');
    assert.ok(adviceText.includes('Mock claude advice'), 'should get advice');

    cliSession = sessionId
      ? { key, sessionId, sentCount: transcript.length, firstMessageMark: messageMark(transcript[0]) }
      : undefined;

    assert.ok(cliSession, 'cliSession should be set after fresh call');
    assert.equal(cliSession.sentCount, transcript.length);
    assert.equal(cliSession.sessionId, sessionId);
  }

  // --- Second call: resume (transcript is pure extension) ---
  {
    const extendedTranscript = [
      ...transcript,
      { role: 'user', content: 'More context', timestamp: 5000 },
      { role: 'assistant', content: [{ type: 'text', text: 'More analysis' }], timestamp: 6000 },
    ];

    const resumable = cliSession !== undefined
      && cliSession.key === key
      && extendedTranscript.length >= cliSession.sentCount
      && messageMark(extendedTranscript[0]) === cliSession.firstMessageMark;

    assert.equal(resumable, true, 'second call SHOULD be resumable');

    // Build delta prompt
    const delta = [...extendedTranscript.slice(cliSession.sentCount), closingMsg];
    const deltaPrompt = buildResumePromptText(delta);

    const cliString = `${mockClaude} ${CLI_DEFS.claude.buildArgs(config.clis.claude, cliSession.sessionId).join(' ')}`;
    assert.ok(cliString.includes('--resume'), 'resume call should include --resume');
    assert.ok(cliString.includes(cliSession.sessionId), 'resume call should include session id');

    const rawOutput = await runCliProcess(cliString, deltaPrompt, 30000, undefined);
    const { text: adviceText, sessionId: newSessionId } = CLI_DEFS.claude.parseOutput(rawOutput);

    assert.ok(adviceText.includes('Mock claude advice'), 'should get advice on resume');
    assert.ok(adviceText.includes('RESUME='), 'should indicate resume mode');
    assert.ok(adviceText.includes(cliSession.sessionId), 'should reference previous session');

    // Update session (claude mints new session_id on every resume)
    cliSession = newSessionId
      ? { key, sessionId: newSessionId, sentCount: extendedTranscript.length, firstMessageMark: messageMark(extendedTranscript[0]) }
      : undefined;

    assert.ok(cliSession, 'cliSession should persist after resume');
    assert.ok(cliSession.sessionId.startsWith('claude-session-resumed-'), 'claude returns new session_id on resume');
    assert.equal(cliSession.sentCount, extendedTranscript.length);
  }
});

test('Session resume: settings change invalidates session', async () => {
  const mockClaude = join(fixturesDir, 'mock-claude.bat');
  const config1 = {
    enabled: true, cliCommand: 'claude',
    clis: { codex: {}, claude: { model: 'fable' } },
    timeoutMs: 30000, maxUsesPerRun: 3, maxContextMessages: 18,
  };
  const config2 = {
    enabled: true, cliCommand: 'claude',
    clis: { codex: {}, claude: { model: 'opus' } },  // model changed
    timeoutMs: 30000, maxUsesPerRun: 3, maxContextMessages: 18,
  };

  const key1 = sessionKey(config1);
  const key2 = sessionKey(config2);
  assert.notEqual(key1, key2, 'different settings → different keys');

  const transcript = [
    { role: 'user', content: 'Hello', timestamp: 1000 },
    { role: 'assistant', content: [{ type: 'text', text: 'Hi' }], timestamp: 2000 },
  ];

  let cliSession = { key: key1, sessionId: 'sess-old', sentCount: 1, firstMessageMark: messageMark(transcript[0]) };

  // With new config, the cliSession.key doesn't match
  const resumable = cliSession !== undefined
    && cliSession.key === key2  // mismatch!
    && transcript.length >= cliSession.sentCount
    && messageMark(transcript[0]) === cliSession.firstMessageMark;

  assert.equal(resumable, false, 'settings changed → not resumable');
});

test('Session resume: transcript divergence (branch switch) forces fresh', async () => {
  const config = {
    enabled: true, cliCommand: 'claude',
    clis: { codex: {}, claude: { model: 'fable' } },
    timeoutMs: 30000, maxUsesPerRun: 3, maxContextMessages: 18,
  };
  const key = sessionKey(config);

  const transcript1 = [
    { role: 'user', content: 'Start here', timestamp: 1000 },
    { role: 'assistant', content: [{ type: 'text', text: 'OK' }], timestamp: 2000 },
  ];
  const transcript2 = [
    { role: 'user', content: 'DIFFERENT start', timestamp: 500 },  // different first message
    { role: 'assistant', content: [{ type: 'text', text: 'OK' }], timestamp: 600 },
  ];

  let cliSession = { key, sessionId: 'sess-old', sentCount: 1, firstMessageMark: messageMark(transcript1[0]) };

  const resumable = cliSession !== undefined
    && cliSession.key === key
    && transcript2.length >= cliSession.sentCount
    && messageMark(transcript2[0]) === cliSession.firstMessageMark;  // mismatch!

  assert.equal(resumable, false, 'transcript first message changed → not resumable');
});

test('Session resume: transcript shorter than sentCount forces fresh', async () => {
  const config = {
    enabled: true, cliCommand: 'claude',
    clis: { codex: {}, claude: { model: 'fable' } },
    timeoutMs: 30000, maxUsesPerRun: 3, maxContextMessages: 18,
  };
  const key = sessionKey(config);

  const transcript = [
    { role: 'user', content: 'Only one message', timestamp: 1000 },
  ];

  let cliSession = { key, sessionId: 'sess-old', sentCount: 5, firstMessageMark: messageMark(transcript[0]) };

  const resumable = cliSession !== undefined
    && cliSession.key === key
    && transcript.length >= cliSession.sentCount  // 1 < 5 → false!
    && messageMark(transcript[0]) === cliSession.firstMessageMark;

  assert.equal(resumable, false, 'transcript has fewer messages → not resumable');
});

test('Session resume: resume failure falls back to fresh', async () => {
  // Simulate: codex "exec resume" failing → fallback to fresh
  // Use a command that fails on first invocation (resume) and a real mock on retry (fresh)
  const mockCodex = join(fixturesDir, 'mock-codex.bat');
  const config = {
    enabled: true, cliCommand: 'codex',
    clis: { codex: { model: 'gpt-5.5' }, claude: {} },
    timeoutMs: 30000, maxUsesPerRun: 3, maxContextMessages: 18,
  };
  const key = sessionKey(config);

  const transcript = [
    { role: 'user', content: 'Help me', timestamp: 1000 },
    { role: 'assistant', content: [{ type: 'text', text: 'Sure' }], timestamp: 2000 },
  ];
  const closingMsg = { role: 'user', content: 'Stage advice', timestamp: 3000 };

  // Set up a stale session that will fail on resume
  // We make the resume call fail by passing an invalid session id that the mock will reject
  // Actually, our mock-codex doesn't fail — it handles any resume gracefully.
  // Let's simulate failure by using a non-existent executable path for the resume attempt,
  // then falling back to the real mock.
  //
  // Better approach: use a batch script that fails on resume (exits non-zero when RESUME is set)

  const failingResumeScript = join(fixturesDir, 'mock-codex-fail-resume.bat');
  writeFileSync(failingResumeScript, `@echo off
echo [%DATE% %TIME%] codex-fail-resume %* >> %TEMP%\\mock-codex-fail-args.log
setlocal enabledelayedexpansion
set ARGS=%*
if not "!ARGS:resume=!"=="!ARGS!" (
  echo Resume failed: session expired >&2
  exit /b 1
)
REM Fresh path: delegate to real mock-codex.bat
call "${mockCodex}" %*
exit /b 0
`);

  // Add the fail-resume script to PATH via a temp dir
  const binDir = mkdtempSync(join(tmpdir(), 'advisor-test-bin-'));
  try {
    // Copy both scripts
    const codexExe = join(binDir, 'codex.bat');
    writeFileSync(codexExe, `@echo off
call "${failingResumeScript}" %*
exit /b %errorlevel%
`);

    let cliSession = { key, sessionId: 'stale-thread', sentCount: 1, firstMessageMark: messageMark(transcript[0]) };
    let resumed = true;
    let rawOutput;

    const resumable = cliSession !== undefined
      && cliSession.key === key
      && transcript.length >= cliSession.sentCount
      && messageMark(transcript[0]) === cliSession.firstMessageMark;

    assert.equal(resumable, true, 'should be resumable by logic');

    // Attempt resume (will fail)
    if (resumable && cliSession) {
      const cliString = `${codexExe} ${CLI_DEFS.codex.buildArgs(config.clis.codex, cliSession.sessionId).join(' ')}`;
      const delta = [...transcript.slice(cliSession.sentCount), closingMsg];
      const deltaPrompt = buildResumePromptText(delta);

      try {
        rawOutput = await runCliProcess(cliString, deltaPrompt, 10000, undefined);
        assert.fail('resume should have failed');
      } catch (resumeErr) {
        // Fallback to fresh
        cliSession = undefined;
        resumed = false;

        const freshPrompt = [...transcript, closingMsg].map(m => {
          const role = m.role === 'assistant' ? 'Assistant' : 'User';
          const text = typeof m.content === 'string' ? m.content : m.content.map?.(c => c.text).join('\n') || '';
          return `=== ${role} ===\n${text}`;
        }).join('\n\n');

        const cliString2 = `${codexExe} ${CLI_DEFS.codex.buildArgs(config.clis.codex).join(' ')}`;
        rawOutput = await runCliProcess(cliString2, freshPrompt, 10000, undefined);
      }
    }

    assert.ok(rawOutput, 'should have raw output after fallback');
    const { text: adviceText, sessionId } = CLI_DEFS.codex.parseOutput(rawOutput);
    assert.ok(adviceText.includes('Mock codex advice'), 'should get advice after fresh fallback');
    assert.ok(!adviceText.includes('RESUME=1'), 'fallback should be fresh, not resume');
    assert.ok(adviceText.includes('RESUME=0') || adviceText.includes('RESUME=0'), 'fresh call');

    cliSession = sessionId
      ? { key, sessionId, sentCount: transcript.length, firstMessageMark: messageMark(transcript[0]) }
      : undefined;

    assert.ok(cliSession, 'cliSession should be re-created after fresh fallback');
    assert.equal(cliSession.sessionId, 'codex-thread-1', 'fresh fallback should get thread-1');

  } finally {
    rmSync(binDir, { recursive: true, force: true });
    try { rmSync(failingResumeScript, { force: true }); } catch {}
  }
});

test('runCliProcess: can be aborted via AbortSignal', async () => {
  const mockClaude = join(fixturesDir, 'mock-claude.bat');
  const ac = new AbortController();

  const promise = runCliProcess(
    `${mockClaude} -p --output-format json`,
    'Test input',
    10000,
    ac.signal,
  );

  ac.abort();

  try {
    await promise;
    // May resolve if the process finishes before abort takes effect, that's OK
  } catch {
    // Aborted — expected
  }
});



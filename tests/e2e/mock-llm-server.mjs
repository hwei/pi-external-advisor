/**
 * Mock LLM API server — OpenAI-compatible completion endpoint.
 * Returns canned responses so pi can run without hitting real paid APIs.
 *
 * Usage: node tests/e2e/mock-llm-server.mjs [port]
 *
 * Supported endpoints:
 *  POST /v1/chat/completions  — OpenAI-compatible chat completions
 *  POST /v1/messages           — Anthropic-compatible messages
 *  GET  /health                — Health check
 */

import http from 'node:http';

const PORT = Number(process.argv[2]) || 5555;
const SERVER_ID = process.env.MOCK_SERVER_ID || 'mock-llm';

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  console.error(`[${SERVER_ID}] ${req.method} ${url.pathname}`);

  // CORS headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (url.pathname === '/health' || url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', server: SERVER_ID }));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const parsed = JSON.parse(body);
        const model = parsed.model || 'unknown';
        const messages = parsed.messages || [];
        const lastMsg = messages[messages.length - 1]?.content || '';
        const userMsg = messages[0]?.content?.substring(0, 80) || '';

        console.error(`[${SERVER_ID}] chat completions: model=${model}, messages=${messages.length}, user=${userMsg}...`);

        // Return a minimal valid OpenAI-compatible response
        const response = {
          id: `chatcmpl-${Date.now()}`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: model,
          choices: [{
            index: 0,
            message: {
              role: 'assistant',
              content: `This is a mock response for testing purposes.\n\nUser request: ${lastMsg.substring(0, 100)}`,
            },
            finish_reason: 'stop',
          }],
          usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
        };

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(response));
      } catch (err) {
        console.error(`[${SERVER_ID}] Error parsing body:`, err.message);
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid JSON', type: 'invalid_request_error' } }));
      }
    });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/v1/messages') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const parsed = JSON.parse(body);
        const model = parsed.model || 'unknown';
        console.error(`[${SERVER_ID}] anthropic messages: model=${model}`);

        // Anthropic-compatible response
        const response = {
          id: `msg_${Date.now()}`,
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: 'This is a mock Anthropic response for testing.' }],
          model: model,
          stop_reason: 'end_turn',
          usage: { input_tokens: 10, output_tokens: 20 },
        };

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(response));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid JSON', type: 'invalid_request_error' } }));
      }
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: { message: 'Not found', type: 'not_found' } }));
});

server.listen(PORT, () => {
  console.error(`[${SERVER_ID}] Mock LLM server listening on http://localhost:${PORT}`);
  console.error(`[${SERVER_ID}] Endpoints:`);
  console.error(`[${SERVER_ID}]   POST /v1/chat/completions  — OpenAI completions`);
  console.error(`[${SERVER_ID}]   POST /v1/messages          — Anthropic messages`);
  console.error(`[${SERVER_ID}]   GET  /health               — Health check`);
});

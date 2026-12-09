import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import { LLMError, OpenAICompatibleProvider, createLLMBalancer, createProvider } from '../src';

interface Seen {
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

let server: http.Server;
let base = '';
let seen: Seen[] = [];
let reply: { status: number; body: unknown } = { status: 200, body: {} };

before(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({ url: req.url ?? '', headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString() || '{}') });
      res.writeHead(reply.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.close();
});

beforeEach(() => {
  seen = [];
  reply = {
    status: 200,
    body: {
      choices: [{ message: { content: 'hi there' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    },
  };
});

function provider(overrides: Record<string, unknown> = {}) {
  return createProvider({ name: 'local', type: 'vllm', apiKey: '', model: 'llama', baseUrl: base, ...overrides });
}

describe('OpenAI-compatible provider', () => {
  it('posts to /v1/chat/completions and maps the reply', async () => {
    const res = await provider().makeRequest({ prompt: 'hello', maxTokens: 20, temperature: 0.2 });
    assert.equal(seen[0].url, '/v1/chat/completions');
    assert.equal(seen[0].body.model, 'llama');
    assert.deepEqual(seen[0].body.messages, [{ role: 'user', content: 'hello' }]);
    assert.equal(seen[0].body.max_tokens, 20);
    assert.equal(seen[0].body.stream, false);
    assert.deepEqual(res, {
      content: 'hi there',
      usage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 },
      model: 'llama',
      provider: 'local',
      finishReason: 'stop',
    });
  });

  it('does not double the version segment or trailing slashes', async () => {
    await provider({ baseUrl: `${base}/v1/` }).makeRequest({ prompt: 'x' });
    await provider({ baseUrl: `${base}//` }).makeRequest({ prompt: 'x' });
    assert.deepEqual(seen.map((s) => s.url), ['/v1/chat/completions', '/v1/chat/completions']);
  });

  it('sends a key only when one is set', async () => {
    await provider().makeRequest({ prompt: 'x' });
    await provider({ apiKey: 'secret' }).makeRequest({ prompt: 'x' });
    assert.equal(seen[0].headers.authorization, undefined);
    assert.equal(seen[1].headers.authorization, 'Bearer secret');
  });

  it('estimates usage when the server does not report it', async () => {
    reply = { status: 200, body: { choices: [{ message: { content: 'abcdefgh' } }] } };
    const res = await provider().makeRequest({ prompt: 'x'.repeat(12) });
    assert.deepEqual(res.usage, { promptTokens: 3, completionTokens: 2, totalTokens: 5 });
  });

  it('reports server errors with their status and message', async () => {
    reply = { status: 503, body: { error: { message: 'model is loading' } } };
    await assert.rejects(provider().makeRequest({ prompt: 'x' }), (error: LLMError) => {
      assert.equal(error.statusCode, 503);
      assert.equal(error.message, 'model is loading');
      assert.equal(error.provider, 'local');
      return true;
    });
  });

  it('rejects replies without a message', async () => {
    reply = { status: 200, body: { choices: [] } };
    await assert.rejects(provider().makeRequest({ prompt: 'x' }), /Unexpected response/);
  });

  it('needs a base URL', async () => {
    await assert.rejects(provider({ baseUrl: undefined }).makeRequest({ prompt: 'x' }), /baseUrl is required/);
  });

  it('is available as vllm and openai-compatible, and works in a balancer', async () => {
    assert.ok(createProvider({ name: 'a', type: 'openai-compatible', apiKey: '', model: 'm', baseUrl: base }) instanceof OpenAICompatibleProvider);
    assert.ok(createProvider({ name: 'vllm', apiKey: '', model: 'm', baseUrl: base }) instanceof OpenAICompatibleProvider);
    const llm = createLLMBalancer({
      strategy: 'round-robin',
      providers: [
        { name: 'gpu-1', type: 'vllm', apiKey: '', model: 'llama', baseUrl: base },
        { name: 'gpu-2', type: 'vllm', apiKey: '', model: 'llama', baseUrl: base },
      ],
    });
    const first = await llm.request({ prompt: 'x' });
    const second = await llm.request({ prompt: 'x' });
    assert.deepEqual([first.provider, second.provider], ['gpu-1', 'gpu-2']);
  });
});

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BalancerEvent, ProviderConfig, RateLimitError, createLLMBalancer, escapeLabel } from '../src';

function mock(name: string, mockOptions: ProviderConfig['mock'] = {}, extra: Partial<ProviderConfig> = {}): ProviderConfig {
  return { name, type: 'mock', apiKey: 'k', model: `${name}-model`, mock: mockOptions, ...extra };
}

function recorder() {
  const events: BalancerEvent[] = [];
  return { events, onEvent: (event: BalancerEvent) => void events.push(event) };
}

describe('events', () => {
  it('describes a request that needed a retry', async () => {
    const { events, onEvent } = recorder();
    const llm = createLLMBalancer({
      strategy: 'round-robin',
      retryDelay: 1,
      onEvent,
      providers: [mock('a', { alwaysFail: true, statusCode: 429 }), mock('b', { completionTokens: 4 })],
    });
    await llm.request({ prompt: 'x'.repeat(8), maxTokens: 10, tenantId: 'acme' });
    assert.deepEqual(
      events.map((e) => e.type),
      [
        'request.start',
        'attempt.start',
        'provider.health',
        'attempt.failure',
        'attempt.start',
        'attempt.success',
        'request.success',
      ]
    );
    const [start, , health, failure, , success, done] = events as Array<Record<string, unknown>>;
    assert.equal(start.tenantId, 'acme');
    assert.equal(start.estimatedTokens, 12);
    assert.deepEqual([health.provider, health.healthy], ['a', false]);
    assert.equal(failure.statusCode, 429);
    assert.equal(failure.message, 'mock failure');
    assert.equal(success.provider, 'b');
    assert.equal(success.promptTokens, 2);
    assert.equal(success.completionTokens, 4);
    assert.equal(done.attempts, 2);
    assert.equal(new Set(events.filter((e) => 'requestId' in e).map((e) => (e as { requestId: string }).requestId)).size, 1);
  });

  it('gives every request its own id', async () => {
    const { events, onEvent } = recorder();
    const llm = createLLMBalancer({ strategy: 'round-robin', onEvent, providers: [mock('a')] });
    await llm.request({ prompt: 'x' });
    await llm.request({ prompt: 'x' });
    const ids = events.filter((e) => e.type === 'request.start').map((e) => (e as { requestId: string }).requestId);
    assert.equal(new Set(ids).size, 2);
  });

  it('reports a request that failed everywhere', async () => {
    const { events, onEvent } = recorder();
    const llm = createLLMBalancer({
      strategy: 'round-robin',
      maxRetries: 2,
      retryDelay: 1,
      onEvent,
      providers: [mock('a', { alwaysFail: true })],
    });
    await llm.request({ prompt: 'x' }).catch(() => undefined);
    const last = events[events.length - 1];
    assert.deepEqual([last.type, (last as { attempts: number }).attempts], ['request.failure', 2]);
  });

  it('a listener that throws cannot break a request', async () => {
    const llm = createLLMBalancer({
      strategy: 'round-robin',
      onEvent: () => {
        throw new Error('listener bug');
      },
      providers: [mock('a')],
    });
    assert.ok(await llm.request({ prompt: 'x' }));
  });

  it('reports rate limits', async () => {
    const { events, onEvent } = recorder();
    const llm = createLLMBalancer({
      strategy: 'round-robin',
      onEvent,
      tenantLimits: { requestsPerMinute: 1 },
      providers: [mock('a', {}, { requestsPerMinute: 5 })],
    });
    await llm.request({ prompt: 'x', maxTokens: 5, tenantId: 't' });
    await assert.rejects(llm.request({ prompt: 'x', maxTokens: 5, tenantId: 't' }), RateLimitError);
    const limited = events.find((e) => e.type === 'rate.limited') as { scope: string; tenantId: string };
    assert.deepEqual([limited.scope, limited.tenantId], ['tenant', 't']);

    const second = recorder();
    const single = createLLMBalancer({
      strategy: 'round-robin',
      onEvent: second.onEvent,
      providers: [mock('a', {}, { requestsPerMinute: 1 })],
    });
    await single.request({ prompt: 'x', maxTokens: 5 });
    await single.request({ prompt: 'x', maxTokens: 5 }).catch(() => undefined);
    assert.ok(second.events.some((e) => e.type === 'rate.limited' && e.scope === 'provider'));
    assert.equal(second.events[second.events.length - 1].type, 'request.failure');
  });
});

describe('metrics', () => {
  const line = /^[a-zA-Z_:][a-zA-Z0-9_:]*(\{.*\})? -?[0-9]+(\.[0-9]+)?$/;

  it('renders valid Prometheus text with the counts', async () => {
    const llm = createLLMBalancer({
      strategy: 'round-robin',
      retryDelay: 1,
      providers: [mock('a', { alwaysFail: true }), mock('b', { latencyMs: 5, completionTokens: 6 })],
    });
    await llm.request({ prompt: 'x'.repeat(12), maxTokens: 10 });
    const text = llm.getMetrics();
    for (const row of text.split('\n').filter((l) => l && !l.startsWith('#'))) {
      assert.match(row, line);
    }
    assert.match(text, /llmlb_attempts_total\{provider="a",outcome="failure"\} 1\n/);
    assert.match(text, /llmlb_attempts_total\{provider="b",outcome="success"\} 1\n/);
    assert.match(text, /llmlb_tokens_total\{provider="b",type="prompt"\} 3\n/);
    assert.match(text, /llmlb_tokens_total\{provider="b",type="completion"\} 6\n/);
    assert.match(text, /llmlb_provider_healthy\{provider="a"\} 0\n/);
    assert.match(text, /llmlb_provider_healthy\{provider="b"\} 1\n/);
    assert.match(text, /llmlb_tokens_last_minute\{provider="b"\} 9\n/);
    assert.match(text, /llmlb_requests_total\{outcome="success"\} 1\n/);
    assert.match(text, /llmlb_response_time_ms_count\{provider="b"\} 1\n/);
    assert.ok(text.includes('# TYPE llmlb_attempts_total counter'));
    assert.ok(text.endsWith('\n'));
  });

  it('escapes label values', async () => {
    assert.equal(escapeLabel('a"b\\c\nd'), 'a\\"b\\\\c\\nd');
    const llm = createLLMBalancer({ strategy: 'round-robin', providers: [mock('we"ird\\name')] });
    await llm.request({ prompt: 'x' });
    assert.ok(llm.getMetrics().includes('provider="we\\"ird\\\\name"'));
  });

  it('forgets providers that were removed and counts new ones', async () => {
    const llm = createLLMBalancer({ strategy: 'round-robin', providers: [mock('a')] });
    llm.addProvider(mock('b'));
    assert.ok(llm.getMetrics().includes('provider="b"'));
    llm.removeProvider('a');
    assert.ok(!llm.getMetrics().includes('provider="a"'));
  });

  it('counts rate limited requests', async () => {
    const llm = createLLMBalancer({
      strategy: 'round-robin',
      tenantLimits: { requestsPerMinute: 1 },
      providers: [mock('a')],
    });
    await llm.request({ prompt: 'x', maxTokens: 5 });
    await llm.request({ prompt: 'x', maxTokens: 5 }).catch(() => undefined);
    const text = llm.getMetrics();
    assert.match(text, /llmlb_rate_limited_total\{scope="tenant"\} 1\n/);
    assert.match(text, /llmlb_requests_total\{outcome="failure"\} 1\n/);
  });
});

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ProviderConfig, ResponseCache, cosine, createLLMBalancer } from '../src';

function mock(name: string, mockOptions: ProviderConfig['mock'] = {}, extra: Partial<ProviderConfig> = {}): ProviderConfig {
  return { name, type: 'mock', apiKey: 'k', model: `${name}-model`, mock: mockOptions, ...extra };
}

function counted(options: ProviderConfig['mock'] = {}) {
  const state = { calls: 0 };
  const config = mock('a', { ...options, onCall: () => void state.calls++ });
  return { state, config };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const response = (content: string) => ({ content, model: 'm', provider: 'p', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });

describe('exact cache', () => {
  it('answers a repeated request without calling the provider', async () => {
    const { state, config } = counted();
    const llm = createLLMBalancer({ strategy: 'round-robin', cache: {}, providers: [config] });
    const first = await llm.request({ prompt: 'hello' });
    const second = await llm.request({ prompt: 'hello' });
    assert.equal(state.calls, 1);
    assert.equal(first.cached, undefined);
    assert.equal(second.cached, true);
    assert.equal(second.content, first.content);
    assert.equal(llm.getStats().a.totalRequests, 1);
  });

  it('treats a different prompt or different settings as a different request', async () => {
    const { state, config } = counted();
    const llm = createLLMBalancer({ strategy: 'round-robin', cache: {}, providers: [config] });
    await llm.request({ prompt: 'hello' });
    await llm.request({ prompt: 'hello!' });
    await llm.request({ prompt: 'hello', temperature: 0.5 });
    await llm.request({ prompt: 'hello', maxTokens: 5 });
    await llm.request({ prompt: 'hello', topP: 0.9 });
    assert.equal(state.calls, 5);
  });

  it('never shares answers between tenants unless asked to', async () => {
    const { state, config } = counted();
    const llm = createLLMBalancer({ strategy: 'round-robin', cache: {}, providers: [config] });
    await llm.request({ prompt: 'secret question', tenantId: 'a' });
    await llm.request({ prompt: 'secret question', tenantId: 'b' });
    await llm.request({ prompt: 'secret question', tenantId: 'a' });
    assert.equal(state.calls, 2);

    const shared = counted();
    const llm2 = createLLMBalancer({
      strategy: 'round-robin',
      cache: { shareAcrossTenants: true },
      providers: [shared.config],
    });
    await llm2.request({ prompt: 'q', tenantId: 'a' });
    await llm2.request({ prompt: 'q', tenantId: 'b' });
    assert.equal(shared.state.calls, 1);
  });

  it('can be bypassed and cleared', async () => {
    const { state, config } = counted();
    const llm = createLLMBalancer({ strategy: 'round-robin', cache: {}, providers: [config] });
    await llm.request({ prompt: 'x' });
    await llm.request({ prompt: 'x', bypassCache: true });
    assert.equal(state.calls, 2);
    await llm.request({ prompt: 'x' });
    assert.equal(state.calls, 2);
    llm.clearCache();
    await llm.request({ prompt: 'x' });
    assert.equal(state.calls, 3);
  });

  it('expires entries', async () => {
    const { state, config } = counted();
    const llm = createLLMBalancer({ strategy: 'round-robin', cache: { ttlMs: 30 }, providers: [config] });
    await llm.request({ prompt: 'x' });
    await sleep(60);
    await llm.request({ prompt: 'x' });
    assert.equal(state.calls, 2);
  });

  it('does not cache failures', async () => {
    const { state, config } = counted({ failFirst: 1 });
    const llm = createLLMBalancer({ strategy: 'round-robin', cache: {}, maxRetries: 1, providers: [config] });
    await assert.rejects(llm.request({ prompt: 'x' }));
    const ok = await llm.request({ prompt: 'x' });
    assert.equal(ok.cached, undefined);
    assert.equal(state.calls, 2);
  });

  it('callers cannot change what is stored', async () => {
    const { config } = counted();
    const llm = createLLMBalancer({ strategy: 'round-robin', cache: {}, providers: [config] });
    const first = await llm.request({ prompt: 'x' });
    first.content = 'changed';
    if (first.usage) first.usage.totalTokens = 999;
    const second = await llm.request({ prompt: 'x' });
    assert.equal(second.content, 'echo: x');
    assert.notEqual(second.usage?.totalTokens, 999);
    if (second.usage) second.usage.totalTokens = 5;
    assert.notEqual((await llm.request({ prompt: 'x' })).usage?.totalTokens, 5);
  });

  it('shares one call between identical requests made at the same time', async () => {
    const { state, config } = counted({ latencyMs: 30 });
    const llm = createLLMBalancer({ strategy: 'round-robin', cache: {}, providers: [config] });
    const results = await Promise.all([1, 2, 3].map(() => llm.request({ prompt: 'same' })));
    assert.equal(state.calls, 1);
    assert.deepEqual(results.map((r) => r.cached), [undefined, true, true]);
    assert.ok(results.every((r) => r.content === 'echo: same'));
  });

  it('shares a failure too, then lets the next request try again', async () => {
    const { state, config } = counted({ latencyMs: 20, failFirst: 1 });
    const llm = createLLMBalancer({ strategy: 'round-robin', cache: {}, maxRetries: 1, providers: [config] });
    const outcomes = await Promise.allSettled([llm.request({ prompt: 'x' }), llm.request({ prompt: 'x' })]);
    assert.deepEqual(outcomes.map((o) => o.status), ['rejected', 'rejected']);
    assert.equal(state.calls, 1);
    assert.ok(await llm.request({ prompt: 'x' }));
  });

  it('is off unless configured', async () => {
    const { state, config } = counted();
    const llm = createLLMBalancer({ strategy: 'round-robin', providers: [config] });
    await llm.request({ prompt: 'x' });
    await llm.request({ prompt: 'x' });
    assert.equal(state.calls, 2);
  });
});

describe('cache storage', () => {
  it('drops the least recently used entry when full', () => {
    const cache = new ResponseCache({ maxEntries: 2 });
    const req = (prompt: string) => ({ prompt });
    for (const p of ['a', 'b']) cache.set(req(p), cache.key(req(p)), response(p));
    assert.ok(cache.get(cache.key(req('a'))));
    cache.set(req('c'), cache.key(req('c')), response('c'));
    assert.equal(cache.get(cache.key(req('b'))), undefined);
    assert.ok(cache.get(cache.key(req('a'))));
    assert.equal(cache.size(), 2);
  });

  it('honours the clock for expiry', () => {
    let now = 1000;
    const cache = new ResponseCache({ ttlMs: 100 }, () => now);
    const req = { prompt: 'a' };
    cache.set(req, cache.key(req), response('a'));
    now = 1099;
    assert.ok(cache.get(cache.key(req)));
    now = 1100;
    assert.equal(cache.get(cache.key(req)), undefined);
  });
});

describe('semantic cache', () => {
  const vectors: Record<string, number[]> = {
    'what is the capital of france': [1, 0, 0.1],
    'capital city of france?': [0.98, 0.05, 0.1],
    'how do i bake bread': [0, 1, 0],
  };
  const embed = async (text: string) => {
    const vector = vectors[text];
    if (!vector) throw new Error('no vector');
    return vector;
  };

  it('answers a similar question without calling the provider', async () => {
    const { state, config } = counted();
    const llm = createLLMBalancer({
      strategy: 'round-robin',
      cache: { semantic: { embed, threshold: 0.95 } },
      providers: [config],
    });
    const first = await llm.request({ prompt: 'what is the capital of france' });
    const similar = await llm.request({ prompt: 'capital city of france?' });
    const different = await llm.request({ prompt: 'how do i bake bread' });
    assert.equal(state.calls, 2);
    assert.equal(similar.cached, true);
    assert.equal(similar.content, first.content);
    assert.equal(different.cached, undefined);
  });

  it('respects the threshold', async () => {
    const { state, config } = counted();
    const llm = createLLMBalancer({
      strategy: 'round-robin',
      cache: { semantic: { embed, threshold: 0.9999 } },
      providers: [config],
    });
    await llm.request({ prompt: 'what is the capital of france' });
    await llm.request({ prompt: 'capital city of france?' });
    assert.equal(state.calls, 2);
  });

  it('only matches requests with the same settings and tenant', async () => {
    const { state, config } = counted();
    const llm = createLLMBalancer({ strategy: 'round-robin', cache: { semantic: { embed } }, providers: [config] });
    await llm.request({ prompt: 'what is the capital of france', temperature: 0, tenantId: 'a' });
    await llm.request({ prompt: 'capital city of france?', temperature: 1, tenantId: 'a' });
    await llm.request({ prompt: 'capital city of france?', temperature: 0, tenantId: 'b' });
    assert.equal(state.calls, 3);
    await llm.request({ prompt: 'capital city of france?', temperature: 0, tenantId: 'a' });
    assert.equal(state.calls, 3);
  });

  it('falls back to normal requests when embedding fails or returns junk', async () => {
    for (const bad of [
      async () => {
        throw new Error('down');
      },
      async () => [] as number[],
      async () => [NaN, 1],
      async () => 'nope' as unknown as number[],
    ]) {
      const { state, config } = counted();
      const llm = createLLMBalancer({ strategy: 'round-robin', cache: { semantic: { embed: bad } }, providers: [config] });
      assert.ok(await llm.request({ prompt: 'x' }));
      assert.ok(await llm.request({ prompt: 'x' }));
      assert.equal(state.calls, 1);
    }
  });

  it('limits how many embeddings it keeps', async () => {
    const { state, config } = counted();
    const llm = createLLMBalancer({
      strategy: 'round-robin',
      cache: { semantic: { embed: async (t) => [t.length, 1], maxEntries: 1, threshold: 0.999999 } },
      providers: [config],
    });
    await llm.request({ prompt: 'a' });
    await llm.request({ prompt: 'bbbbbbbbbb' });
    await llm.request({ prompt: 'aa' });
    assert.equal(state.calls, 3);
  });

  it('cosine similarity handles edge cases', () => {
    assert.equal(cosine([1, 0], [1, 0]), 1);
    assert.equal(cosine([1, 0], [0, 1]), 0);
    assert.equal(cosine([0, 0], [1, 1]), 0);
    assert.equal(cosine([1], [1, 2]), 0);
    assert.equal(cosine([], []), 0);
    assert.ok(Math.abs(cosine([1, 1], [-1, -1]) + 1) < 1e-9);
  });
});

describe('cache events and metrics', () => {
  it('counts hits and misses', async () => {
    const events: string[] = [];
    const { config } = counted({ latencyMs: 10 });
    const llm = createLLMBalancer({
      strategy: 'round-robin',
      cache: {},
      onEvent: (e) => {
        if (e.type === 'cache.hit') events.push(e.kind);
        if (e.type === 'cache.miss') events.push('miss');
      },
      providers: [config],
    });
    await llm.request({ prompt: 'x' });
    await llm.request({ prompt: 'x' });
    await Promise.all([llm.request({ prompt: 'y' }), llm.request({ prompt: 'y' })]);
    assert.deepEqual(events, ['miss', 'exact', 'miss', 'coalesced']);
    const text = llm.getMetrics();
    assert.match(text, /llmlb_cache_total\{result="exact_hit"\} 1\n/);
    assert.match(text, /llmlb_cache_total\{result="coalesced"\} 1\n/);
    assert.match(text, /llmlb_cache_total\{result="miss"\} 2\n/);
  });
});

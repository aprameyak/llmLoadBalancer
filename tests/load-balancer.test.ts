import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  LLMLoadBalancer,
  LoadBalancerError,
  MockProvider,
  ProviderConfig,
  createLLMBalancer,
  createProvider,
  createStrategy,
} from '../src';

function mock(name: string, mockOptions: ProviderConfig['mock'] = {}, extra: Partial<ProviderConfig> = {}): ProviderConfig {
  return { name, type: 'mock', apiKey: 'k', model: `${name}-model`, mock: mockOptions, ...extra };
}

function counter() {
  const calls: Record<string, number> = {};
  const track = (name: string) => () => {
    calls[name] = (calls[name] ?? 0) + 1;
  };
  return { calls, track };
}

const realRandom = Math.random;

afterEach(() => {
  Math.random = realRandom;
});

describe('mock provider', () => {
  it('echoes the prompt and reports token usage', async () => {
    const provider = createProvider(mock('a'));
    const res = await provider.makeRequest({ prompt: 'hello world!' });
    assert.equal(res.content, 'echo: hello world!');
    assert.deepEqual(res.usage, { promptTokens: 3, completionTokens: 10, totalTokens: 13 });
    assert.equal(res.provider, 'a');
    assert.ok(provider instanceof MockProvider);
  });

  it('can fail on demand and reports the status code', async () => {
    const provider = createProvider(mock('a', { failFirst: 2, statusCode: 429 }));
    await assert.rejects(provider.makeRequest({ prompt: 'x' }), { statusCode: 429 });
    await assert.rejects(provider.makeRequest({ prompt: 'x' }), /mock failure/);
    assert.ok(await provider.makeRequest({ prompt: 'x' }));
  });

  it('is selected by type so several can coexist', () => {
    assert.ok(createProvider({ name: 'one', type: 'mock', apiKey: '', model: 'm' }) instanceof MockProvider);
    assert.throws(() => createProvider({ name: 'one', type: 'nope', apiKey: '', model: 'm' }), /Unsupported provider: nope/);
    assert.throws(() => createProvider({ name: 'nope', apiKey: '', model: 'm' }), /Unsupported provider: nope/);
  });
});

describe('strategies', () => {
  it('round-robin alternates providers', async () => {
    const { calls, track } = counter();
    const llm = createLLMBalancer({
      strategy: 'round-robin',
      providers: [mock('a', { onCall: track('a') }), mock('b', { onCall: track('b') })],
    });
    for (let i = 0; i < 6; i++) await llm.request({ prompt: 'x' });
    assert.deepEqual(calls, { a: 3, b: 3 });
  });

  it('weighted picks by weight', () => {
    const providers = [mock('a', {}, { weight: 3 }), mock('b', {}, { weight: 1 })];
    const strategy = createStrategy('weighted', providers);
    Math.random = () => 0.5;
    assert.equal(strategy.selectProvider(providers, {}).name, 'a');
    Math.random = () => 0.9;
    assert.equal(strategy.selectProvider(providers, {}).name, 'b');
  });

  it('failover keeps using the first provider until it is unhealthy', async () => {
    const { calls, track } = counter();
    const llm = createLLMBalancer({
      strategy: 'failover',
      maxRetries: 1,
      providers: [mock('a', { onCall: track('a') }), mock('b', { onCall: track('b') })],
    });
    await llm.request({ prompt: 'x' });
    await llm.request({ prompt: 'x' });
    assert.deepEqual(calls, { a: 2 });
  });

  it('custom strategies receive the providers', async () => {
    const llm = createLLMBalancer({
      strategy: 'custom',
      customStrategy: (providers) => providers[providers.length - 1],
      providers: [mock('a'), mock('b')],
    });
    assert.equal((await llm.request({ prompt: 'x' })).provider, 'b');
    assert.throws(() => createStrategy('custom', []), /Custom strategy function is required/);
    assert.throws(() => createStrategy('nope', []), /Unsupported strategy: nope/);
  });

  it('strategies refuse an empty provider list', () => {
    for (const name of ['round-robin', 'failover', 'weighted']) {
      assert.throws(() => createStrategy(name, []).selectProvider([], {}), /No providers available/);
    }
  });
});

describe('retries, timeouts and errors', () => {
  it('retries and succeeds when a later attempt works', async () => {
    const llm = createLLMBalancer({
      strategy: 'round-robin',
      maxRetries: 3,
      retryDelay: 1,
      providers: [mock('a', { alwaysFail: true }), mock('b')],
    });
    const res = await llm.request({ prompt: 'x' });
    assert.equal(res.provider, 'b');
    assert.equal(llm.getStats().a.failedRequests, 1);
  });

  it('throws a LoadBalancerError holding every failure', async () => {
    const llm = createLLMBalancer({
      strategy: 'round-robin',
      maxRetries: 2,
      retryDelay: 1,
      providers: [mock('a', { alwaysFail: true }), mock('b', { alwaysFail: true, statusCode: 503 })],
    });
    const error = await llm.request({ prompt: 'x' }).catch((e) => e);
    assert.ok(error instanceof LoadBalancerError);
    assert.deepEqual(error.errors.map((e: { provider: string }) => e.provider), ['a', 'b']);
    assert.equal(error.errors[1].statusCode, 503);
  });

  it('times out slow providers', async () => {
    const llm = createLLMBalancer({
      strategy: 'round-robin',
      maxRetries: 1,
      globalTimeout: 20,
      providers: [mock('slow', { latencyMs: 200 })],
    });
    const error = await llm.request({ prompt: 'x' }).catch((e) => e);
    assert.ok(error instanceof LoadBalancerError);
    assert.match(error.errors[0].message, /timeout after 20ms/);
  });

  it('a provider timeout overrides the global one', async () => {
    const llm = createLLMBalancer({
      strategy: 'round-robin',
      maxRetries: 1,
      globalTimeout: 5,
      providers: [mock('slow', { latencyMs: 30 }, { timeout: 500 })],
    });
    assert.ok(await llm.request({ prompt: 'x' }));
  });
});

describe('stats and health', () => {
  it('counts requests and averages response time', async () => {
    const llm = createLLMBalancer({
      strategy: 'round-robin',
      maxRetries: 1,
      providers: [mock('a', { latencyMs: 10 })],
    });
    await llm.request({ prompt: 'x' });
    await llm.request({ prompt: 'x' });
    const stats = llm.getStats().a;
    assert.equal(stats.totalRequests, 2);
    assert.equal(stats.successfulRequests, 2);
    assert.equal(stats.failedRequests, 0);
    assert.equal(stats.isHealthy, true);
    assert.ok(stats.averageResponseTime >= 5);
    assert.ok(stats.lastRequestTime instanceof Date);
  });

  it('marks a mostly failing provider unhealthy', async () => {
    const llm = createLLMBalancer({
      strategy: 'failover',
      maxRetries: 2,
      retryDelay: 1,
      providers: [mock('a', { alwaysFail: true }), mock('b')],
    });
    await llm.request({ prompt: 'x' });
    assert.equal(llm.getStats().a.isHealthy, false);
    assert.deepEqual(llm.getHealthyProviders().map((p) => p.name), ['b']);
  });

  it('health checks report each provider', async () => {
    const llm = createLLMBalancer({
      strategy: 'round-robin',
      providers: [mock('a'), mock('b', { alwaysFail: true })],
    });
    assert.deepEqual(await llm.healthCheck(), { a: true, b: false });
    assert.equal(llm.getStats().b.isHealthy, false);
  });

  it('providers can be added and removed', async () => {
    const llm = createLLMBalancer({ strategy: 'round-robin', providers: [mock('a')] });
    llm.addProvider(mock('b'));
    assert.deepEqual(Object.keys(llm.getStats()).sort(), ['a', 'b']);
    llm.removeProvider('a');
    assert.deepEqual(Object.keys(llm.getStats()), ['b']);
    assert.equal((await llm.request({ prompt: 'x' })).provider, 'b');
  });
});

describe('construction', () => {
  it('rejects unknown strategies and providers', () => {
    assert.throws(() => new LLMLoadBalancer({ strategy: 'nope' as never, providers: [mock('a')] }), /Unsupported strategy/);
    assert.throws(() => new LLMLoadBalancer({ strategy: 'round-robin', providers: [{ name: 'zzz', apiKey: '', model: '' }] }), /Unsupported provider/);
  });
});

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { LatencyStrategy, ProviderConfig, createLLMBalancer, createStrategy } from '../src';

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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const realRandom = Math.random;

afterEach(() => {
  Math.random = realRandom;
});

describe('health-aware routing', () => {
  it('round-robin stops sending traffic to a failing provider', async () => {
    const { calls, track } = counter();
    const llm = createLLMBalancer({
      strategy: 'round-robin',
      maxRetries: 2,
      retryDelay: 1,
      providers: [mock('a', { alwaysFail: true, onCall: track('a') }), mock('b', { onCall: track('b') })],
    });
    for (let i = 0; i < 6; i++) await llm.request({ prompt: 'x' });
    assert.equal(calls.a, 1);
    assert.equal(calls.b, 6);
  });

  it('weighted routing also avoids unhealthy providers', async () => {
    const { calls, track } = counter();
    const llm = createLLMBalancer({
      strategy: 'weighted',
      maxRetries: 3,
      retryDelay: 1,
      providers: [
        mock('a', { alwaysFail: true, onCall: track('a') }, { weight: 100 }),
        mock('b', { onCall: track('b') }, { weight: 1 }),
      ],
    });
    Math.random = () => 0;
    for (let i = 0; i < 5; i++) await llm.request({ prompt: 'x' });
    assert.equal(calls.a, 1);
    assert.equal(calls.b, 5);
  });

  it('a recovered provider gets traffic again after the cooldown', async () => {
    const { calls, track } = counter();
    const llm = createLLMBalancer({
      strategy: 'round-robin',
      maxRetries: 2,
      retryDelay: 1,
      healthCooldownMs: 250,
      providers: [mock('a', { failFirst: 1, onCall: track('a') }), mock('b', { onCall: track('b') })],
    });
    await llm.request({ prompt: 'x' });
    assert.equal(llm.getStats().a.isHealthy, false);
    const before = calls.a;
    await llm.request({ prompt: 'x' });
    assert.equal(calls.a, before);
    await sleep(300);
    for (let i = 0; i < 6; i++) await llm.request({ prompt: 'x' });
    assert.ok(calls.a > before);
    assert.equal(llm.getStats().a.isHealthy, true);
  });

  it('uses every provider when all of them are unhealthy', async () => {
    const llm = createLLMBalancer({
      strategy: 'round-robin',
      maxRetries: 5,
      retryDelay: 1,
      healthCooldownMs: 60000,
      providers: [mock('a', { failFirst: 2 }), mock('b', { failFirst: 2 })],
    });
    const res = await llm.request({ prompt: 'x' });
    assert.ok(res.content);
    assert.equal(llm.getStats().a.isHealthy, false);
  });

  it('can be switched off', async () => {
    const { calls, track } = counter();
    const llm = createLLMBalancer({
      strategy: 'round-robin',
      healthAware: false,
      maxRetries: 2,
      retryDelay: 1,
      providers: [mock('a', { alwaysFail: true, onCall: track('a') }), mock('b', { onCall: track('b') })],
    });
    for (let i = 0; i < 6; i++) await llm.request({ prompt: 'x' });
    assert.ok(calls.a >= 3);
  });

  it('retries move to a provider that has not failed yet', async () => {
    const llm = createLLMBalancer({
      strategy: 'weighted',
      healthAware: false,
      maxRetries: 2,
      retryDelay: 1,
      providers: [mock('a', { alwaysFail: true }), mock('b')],
    });
    Math.random = () => 0;
    assert.equal((await llm.request({ prompt: 'x' })).provider, 'b');
  });

  it('health is judged on recent results, not on the whole history', async () => {
    const llm = createLLMBalancer({
      strategy: 'failover',
      healthWindow: 4,
      maxRetries: 1,
      providers: [mock('a', { failFirst: 3 })],
    });
    for (let i = 0; i < 3; i++) await llm.request({ prompt: 'x' }).catch(() => undefined);
    assert.equal(llm.getStats().a.isHealthy, false);
    for (let i = 0; i < 4; i++) await llm.request({ prompt: 'x' });
    assert.equal(llm.getStats().a.isHealthy, true);
  });
});

describe('weighted strategy', () => {
  it('follows the providers it is given, not a cached list', () => {
    const all = [mock('a', {}, { weight: 1 }), mock('b', {}, { weight: 1 }), mock('c', {}, { weight: 1 })];
    const strategy = createStrategy('weighted', all);
    Math.random = () => 0.99;
    assert.equal(strategy.selectProvider(all, {}).name, 'c');
    const filtered = [all[0], all[2]];
    assert.equal(strategy.selectProvider(filtered, {}).name, 'c');
    Math.random = () => 0;
    assert.equal(strategy.selectProvider([all[1], all[2]], {}).name, 'b');
  });

  it('ignores zero and negative weights unless nothing else is left', () => {
    const providers = [mock('a', {}, { weight: 0 }), mock('b', {}, { weight: -5 }), mock('c', {}, { weight: 2 })];
    const strategy = createStrategy('weighted', providers);
    for (const value of [0, 0.5, 0.999]) {
      Math.random = () => value;
      assert.equal(strategy.selectProvider(providers, {}).name, 'c');
    }
    const none = [mock('a', {}, { weight: 0 }), mock('b', {}, { weight: 0 })];
    assert.equal(createStrategy('weighted', none).selectProvider(none, {}).name, 'a');
  });
});

describe('latency strategy', () => {
  it('measures every provider first and then prefers the fastest', async () => {
    const { calls, track } = counter();
    const llm = createLLMBalancer({
      strategy: 'latency',
      latencyExploration: 0,
      providers: [
        mock('slow', { latencyMs: 30, onCall: track('slow') }),
        mock('fast', { latencyMs: 2, onCall: track('fast') }),
      ],
    });
    for (let i = 0; i < 6; i++) await llm.request({ prompt: 'x' });
    assert.deepEqual(calls, { slow: 3, fast: 3 });
    for (let i = 0; i < 5; i++) await llm.request({ prompt: 'x' });
    assert.equal(calls.fast, 8);
    assert.equal(calls.slow, 3);
    assert.ok((llm.getStats().fast.ewmaLatency ?? Infinity) < (llm.getStats().slow.ewmaLatency ?? 0));
  });

  it('keeps exploring now and then so a recovered provider is noticed', () => {
    const providers = [mock('a'), mock('b')];
    const stats = {
      a: { totalRequests: 5, successfulRequests: 5, failedRequests: 0, averageResponseTime: 10, ewmaLatency: 10, isHealthy: true },
      b: { totalRequests: 5, successfulRequests: 5, failedRequests: 0, averageResponseTime: 90, ewmaLatency: 90, isHealthy: true },
    };
    const strategy = new LatencyStrategy(0.5);
    const values = [0.1, 0.9];
    let index = 0;
    Math.random = () => values[index++ % values.length];
    assert.ok(['a', 'b'].includes(strategy.selectProvider(providers, stats).name));
    Math.random = () => 0.9;
    assert.equal(strategy.selectProvider(providers, stats).name, 'a');
  });

  it('refuses an empty list', () => {
    assert.throws(() => new LatencyStrategy().selectProvider([], {}), /No providers available/);
  });
});

describe('stats', () => {
  it('returns copies that callers cannot use to change the balancer', async () => {
    const llm = createLLMBalancer({ strategy: 'round-robin', providers: [mock('a')] });
    await llm.request({ prompt: 'x' });
    const stats = llm.getStats();
    stats.a.totalRequests = 999;
    stats.a.isHealthy = false;
    assert.equal(llm.getStats().a.totalRequests, 1);
    assert.equal(llm.getStats().a.isHealthy, true);
  });
});

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  LoadBalancerError,
  ProviderConfig,
  RateLimitError,
  createLLMBalancer,
  createStrategy,
  estimateTokens,
} from '../src';
import { ProviderLimiter, SlidingWindow, TenantLimiter, WINDOW_MS, headroom, settle } from '../src/limits';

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

describe('token estimates', () => {
  it('adds the expected completion to the prompt size', () => {
    assert.equal(estimateTokens({ prompt: 'x'.repeat(40), maxTokens: 100 }), 110);
    assert.equal(estimateTokens({ prompt: '' }), 256);
  });
});

describe('sliding window', () => {
  it('forgets entries older than a minute', () => {
    const window = new SlidingWindow();
    window.reserve(10, 1000);
    window.reserve(20, 30000);
    assert.equal(window.tokens(30000), 30);
    assert.equal(window.requests(30000), 2);
    assert.equal(window.tokens(1000 + WINDOW_MS), 20);
    assert.equal(window.requests(30000 + WINDOW_MS), 0);
    assert.ok(window.isEmpty(30000 + WINDOW_MS));
  });

  it('reports when the oldest entry expires', () => {
    const window = new SlidingWindow();
    assert.equal(window.retryAfter(0), 0);
    window.reserve(1, 5000);
    assert.equal(window.retryAfter(20000), 45000);
  });

  it('settling replaces the estimate with the real usage', () => {
    const window = new SlidingWindow();
    const reservation = window.reserve(500, 0);
    settle(reservation, 120);
    assert.equal(window.tokens(0), 120);
    settle(reservation);
    assert.equal(window.tokens(0), 0);
    assert.equal(window.requests(0), 1);
  });
});

describe('headroom', () => {
  it('is unlimited without limits', () => {
    assert.deepEqual(headroom(new SlidingWindow(), {}, 1000, 0), { allowed: true, fraction: 1 });
  });

  it('shrinks as tokens or requests are used and blocks at the limit', () => {
    const window = new SlidingWindow();
    window.reserve(400, 0);
    const result = headroom(window, { tokensPerMinute: 1000, requestsPerMinute: 10 }, 100, 0);
    assert.equal(result.allowed, true);
    assert.ok(Math.abs(result.fraction - 0.6) < 1e-9);
    assert.equal(headroom(window, { tokensPerMinute: 1000 }, 700, 0).allowed, false);
    assert.equal(headroom(window, { requestsPerMinute: 1 }, 1, 0).allowed, false);
    assert.equal(headroom(window, { requestsPerMinute: 1 }, 1, WINDOW_MS + 1).allowed, true);
  });
});

describe('provider limiter', () => {
  it('tracks usage per provider and can forget one', () => {
    const limiter = new ProviderLimiter();
    limiter.reserve('a', 50, 0);
    limiter.reserve('a', 25, 0);
    limiter.reserve('b', 5, 0);
    assert.deepEqual(limiter.usage('a', 0), { tokens: 75, requests: 2 });
    assert.deepEqual(limiter.usage('b', 0), { tokens: 5, requests: 1 });
    limiter.remove('a');
    assert.deepEqual(limiter.usage('a', 0), { tokens: 0, requests: 0 });
  });
});

describe('tenant limiter', () => {
  it('admits until the request limit and says when to retry', () => {
    const limiter = new TenantLimiter({ requestsPerMinute: 2 });
    limiter.admit('t1', 10, 0);
    limiter.admit('t1', 10, 1000);
    const error = (() => {
      try {
        limiter.admit('t1', 10, 2000);
      } catch (e) {
        return e as RateLimitError;
      }
    })();
    assert.ok(error instanceof RateLimitError);
    assert.equal(error.tenantId, 't1');
    assert.equal(error.retryAfterMs, WINDOW_MS - 2000);
    limiter.admit('t1', 10, WINDOW_MS);
  });

  it('keeps tenants apart and enforces token limits', () => {
    const limiter = new TenantLimiter({ tokensPerMinute: 100 });
    limiter.admit('a', 80, 0);
    assert.throws(() => limiter.admit('a', 30, 0), RateLimitError);
    limiter.admit('b', 80, 0);
  });

  it('frees tokens when a request ends up using less', () => {
    const limiter = new TenantLimiter({ tokensPerMinute: 100 });
    const reservation = limiter.admit('a', 90, 0);
    settle(reservation, 10);
    limiter.admit('a', 80, 0);
  });

  it('bounds how many tenants it remembers', () => {
    const limiter = new TenantLimiter({ requestsPerMinute: 5 });
    for (let i = 0; i < 10005; i++) limiter.admit(`t${i}`, 1, 0);
    assert.ok(limiter.tenants() <= 10000);
    limiter.admit('t10004', 1, 0);
  });
});

describe('balancer limits', () => {
  it('moves traffic away from a provider at its request limit', async () => {
    const { calls, track } = counter();
    const llm = createLLMBalancer({
      strategy: 'round-robin',
      providers: [
        mock('a', { onCall: track('a') }, { requestsPerMinute: 2 }),
        mock('b', { onCall: track('b') }),
      ],
    });
    for (let i = 0; i < 8; i++) await llm.request({ prompt: 'x', maxTokens: 10 });
    assert.equal(calls.a, 2);
    assert.equal(calls.b, 6);
  });

  it('fails fast with a retry hint when every provider is at its limit', async () => {
    const llm = createLLMBalancer({
      strategy: 'round-robin',
      retryDelay: 1,
      providers: [mock('a', {}, { requestsPerMinute: 1 })],
    });
    await llm.request({ prompt: 'x', maxTokens: 10 });
    const error = await llm.request({ prompt: 'x', maxTokens: 10 }).catch((e) => e);
    assert.ok(error instanceof LoadBalancerError);
    assert.match(error.message, /rate limit/);
    const wait = error.retryAfterMs as number;
    assert.ok(wait > 0 && wait <= WINDOW_MS);
  });

  it('skips providers whose token budget cannot fit the request', async () => {
    const { calls, track } = counter();
    const llm = createLLMBalancer({
      strategy: 'round-robin',
      providers: [
        mock('small', { onCall: track('small') }, { tokensPerMinute: 50 }),
        mock('big', { onCall: track('big') }, { tokensPerMinute: 100000 }),
      ],
    });
    for (let i = 0; i < 4; i++) await llm.request({ prompt: 'x', maxTokens: 500 });
    assert.equal(calls.small, undefined);
    assert.equal(calls.big, 4);
  });

  it('reports real token usage', async () => {
    const llm = createLLMBalancer({
      strategy: 'round-robin',
      providers: [mock('a', { completionTokens: 7 }, { tokensPerMinute: 1000, requestsPerMinute: 5 })],
    });
    await llm.request({ prompt: 'x'.repeat(8), maxTokens: 100 });
    assert.deepEqual(llm.getUsage().a, {
      tokensLastMinute: 9,
      requestsLastMinute: 1,
      tokensPerMinute: 1000,
      requestsPerMinute: 5,
    });
  });

  it('failed attempts do not use up the token budget', async () => {
    const llm = createLLMBalancer({
      strategy: 'round-robin',
      maxRetries: 1,
      providers: [mock('a', { alwaysFail: true }, { tokensPerMinute: 1000 })],
    });
    await llm.request({ prompt: 'x', maxTokens: 100 }).catch(() => undefined);
    assert.equal(llm.getUsage().a.tokensLastMinute, 0);
  });
});

describe('token-aware strategy', () => {
  it('keeps providers with equal limits evenly loaded', async () => {
    const { calls, track } = counter();
    const llm = createLLMBalancer({
      strategy: 'token-aware',
      providers: [
        mock('a', { onCall: track('a') }, { tokensPerMinute: 5000 }),
        mock('b', { onCall: track('b') }, { tokensPerMinute: 5000 }),
      ],
    });
    for (let i = 0; i < 10; i++) await llm.request({ prompt: 'x', maxTokens: 50 });
    assert.ok(Math.abs((calls.a ?? 0) - (calls.b ?? 0)) <= 1);
  });

  it('prefers the provider with more room left', async () => {
    const { calls, track } = counter();
    const llm = createLLMBalancer({
      strategy: 'token-aware',
      providers: [
        mock('limited', { onCall: track('limited') }, { tokensPerMinute: 1000 }),
        mock('open', { onCall: track('open') }),
      ],
    });
    for (let i = 0; i < 10; i++) await llm.request({ prompt: 'x', maxTokens: 50 });
    assert.equal(calls.limited, 1);
    assert.equal(calls.open, 9);
  });

  it('weights scale the score and an empty list is refused', () => {
    const providers = [mock('a', {}, { weight: 1 }), mock('b', {}, { weight: 3 })];
    const strategy = createStrategy('token-aware', providers);
    assert.equal(strategy.selectProvider(providers, {}, { headroom: { a: 1, b: 1 } }).name, 'b');
    assert.equal(strategy.selectProvider(providers, {}, { headroom: { a: 1, b: 0.2 } }).name, 'a');
    assert.throws(() => strategy.selectProvider([], {}), /No providers available/);
  });
});

describe('tenant limits in the balancer', () => {
  it('rejects a tenant that is over its limit without calling a provider', async () => {
    const { calls, track } = counter();
    const llm = createLLMBalancer({
      strategy: 'round-robin',
      tenantLimits: { requestsPerMinute: 2 },
      providers: [mock('a', { onCall: track('a') })],
    });
    await llm.request({ prompt: 'x', maxTokens: 10, tenantId: 'acme' });
    await llm.request({ prompt: 'x', maxTokens: 10, tenantId: 'acme' });
    await assert.rejects(llm.request({ prompt: 'x', maxTokens: 10, tenantId: 'acme' }), RateLimitError);
    assert.equal(calls.a, 2);
    await llm.request({ prompt: 'x', maxTokens: 10, tenantId: 'other' });
    assert.equal(calls.a, 3);
  });

  it('requests without a tenant share one bucket', async () => {
    const llm = createLLMBalancer({
      strategy: 'round-robin',
      tenantLimits: { requestsPerMinute: 1 },
      providers: [mock('a')],
    });
    await llm.request({ prompt: 'x', maxTokens: 10 });
    await assert.rejects(llm.request({ prompt: 'x', maxTokens: 10 }), RateLimitError);
  });

  it('tenant token budgets use the real usage', async () => {
    const llm = createLLMBalancer({
      strategy: 'round-robin',
      tenantLimits: { tokensPerMinute: 300 },
      providers: [mock('a', { completionTokens: 5 })],
    });
    await llm.request({ prompt: 'x', maxTokens: 200, tenantId: 't' });
    await llm.request({ prompt: 'x', maxTokens: 200, tenantId: 't' });
  });

  it('a failed request gives its tokens back', async () => {
    const llm = createLLMBalancer({
      strategy: 'round-robin',
      maxRetries: 1,
      tenantLimits: { tokensPerMinute: 300 },
      providers: [mock('a', { alwaysFail: true })],
    });
    await llm.request({ prompt: 'x', maxTokens: 250, tenantId: 't' }).catch(() => undefined);
    await llm.request({ prompt: 'x', maxTokens: 250, tenantId: 't' }).catch((e) => {
      assert.ok(e instanceof LoadBalancerError);
    });
  });
});

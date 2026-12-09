# Changelog

## 1.7.0

- Health-aware routing: every strategy skips providers whose recent results are mostly failures, tries them again after a cooldown, and retries within a request prefer a provider that has not failed yet. Health is judged on the last 20 results instead of the whole history. `healthAware`, `healthWindow` and `healthCooldownMs` control it.
- New `latency` strategy that prefers the provider with the lowest recent response time.
- Rate limits: `tokensPerMinute` and `requestsPerMinute` per provider, `tenantLimits` with `tenantId` per request, a `token-aware` strategy, and `getUsage()`.
- New `openai-compatible` and `vllm` provider types for any OpenAI-compatible server, and a `type` field so several providers of one kind can have different names.
- `onEvent` hook and `getMetrics()` in Prometheus text format.
- Optional response cache with request coalescing and an opt-in semantic mode.
- A `mock` provider and a test suite that runs in CI.
- Fixes: the weighted strategy no longer uses stale weights when the provider list changes, round-robin no longer fails when the list shrinks, request timeout timers are cleared, and `getStats()` returns copies.

# llmLoadBalancer

A small TypeScript library for Node.js that sends text prompts to one of several LLM provider APIs and picks the provider with a round-robin, weighted, failover, or custom strategy. It is meant for apps that want one `request()` call in front of multiple API keys.

## Features

- Providers: OpenAI, Claude (Anthropic), Gemini, Cohere, Mistral, Perplexity, Groq, Together, a local Ollama server, and any OpenAI-compatible server such as vLLM (`type: 'vllm'` or `'openai-compatible'` with a `baseUrl`; the key is optional). Use `type` to run several providers of the same kind under different `name`s, for example one entry per GPU server
- Strategies: `round-robin`, `weighted` (random pick by `weight`), `failover` (first provider still marked healthy), `token-aware` (the provider with the most per-minute token and request room left), `latency` (lowest recent response time, after a short warm-up and with a little random exploration), and `custom` (your own selection function)
- Health-aware routing: providers whose recent results are mostly failures are skipped by every strategy (set `healthAware: false` to turn this off), tried again after `healthCooldownMs` (default 30 s), and judged on the last `healthWindow` results (default 20). A retry within one request prefers a provider that has not failed yet
- Rate limits: give a provider `tokensPerMinute` and `requestsPerMinute` and it is skipped while the request would not fit. Token use is estimated from the prompt length and `maxTokens` (or 256) and replaced with the provider's reported usage once the call ends. If every provider is at its limit the request fails right away with a `LoadBalancerError` whose `retryAfterMs` says when to try again. `getUsage()` shows the current minute's use
- Per-tenant limits: set `tenantLimits` and pass `tenantId` on each request. A tenant over its limit gets a `RateLimitError` (with `retryAfterMs`) before any provider is called. Limits are kept in memory in one process, so they are not shared between servers
- Response cache (off by default): `cache: { ttlMs, maxEntries }` answers a repeated request from memory, shares one provider call between identical requests made at the same time, and never serves one tenant's answers to another unless `shareAcrossTenants` is set. Add `semantic: { embed, threshold }` with your own embedding function to also match similar prompts (cosine similarity, 0.95 by default, same settings and tenant only). Cached replies have `cached: true`, skip rate limits and stats, and can be bypassed with `bypassCache: true`. The cache lives in one process and is cleared with `clearCache()`. Responses are cached whatever the temperature, so keep `ttlMs` short for creative prompts
- Retries with exponential backoff (default 3 attempts, starting at 1000 ms), with the strategy choosing a provider again on each attempt
- Per-request timeouts (default 30 s) set globally or per provider
- Per-provider stats: request counts, success and failure counts, average response time, and a health flag
- `createAutoBalancer()` builds a balancer from whichever `*_API_KEY` environment variables are set

## Installation

The package is `@aprameyakannan/llm-load-balancer`. The public npm registry currently has version 1.1.0, which is older than the 1.6.0 source in this repo:

```bash
npm install @aprameyakannan/llm-load-balancer
```

To use the current source, install from GitHub. The `prepare` script compiles `src/` to `dist/` with `tsc`:

```bash
npm install github:aprameyak/llmLoadBalancer
```

Requires Node.js 16 or later. The only runtime dependency is `axios`.

## Usage

```ts
import { createLLMBalancer, LoadBalancerError } from '@aprameyakannan/llm-load-balancer';

const llm = createLLMBalancer({
  strategy: 'weighted',
  providers: [
    { name: 'openai', apiKey: process.env.OPENAI_API_KEY!, model: 'gpt-4o-mini', weight: 3 },
    { name: 'groq', apiKey: process.env.GROQ_API_KEY!, model: 'llama-3.1-8b-instant', weight: 1 },
  ],
  maxRetries: 3,
  retryDelay: 1000,
  globalTimeout: 20000,
});

try {
  const res = await llm.request({ prompt: 'Summarize the CAP theorem in two sentences.', maxTokens: 200 });
  console.log(res.provider, res.model, res.content);
} catch (err) {
  if (err instanceof LoadBalancerError) console.error(err.errors);
}

console.log(llm.getStats());
```

Other entry points exported from `src/index.ts`:

- `createAutoBalancer(strategy?, customStrategy?)` reads `VLLM_BASE_URL` with `VLLM_MODEL` (and optionally `VLLM_API_KEY`), `OPENAI_API_KEY`, `CLAUDE_API_KEY`, `GEMINI_API_KEY`, `COHERE_API_KEY`, `MISTRAL_API_KEY`, `PERPLEXITY_API_KEY`, `GROQ_API_KEY`, `TOGETHER_API_KEY`, plus `OLLAMA_MODEL` and `OLLAMA_BASE_URL` for Ollama.
- `singleModelRequest(provider, request, model?)` sends one request to one provider using `<PROVIDER>_API_KEY`.
- On an `LLMLoadBalancer` instance: `request`, `getStats`, `getHealthyProviders`, `healthCheck`, `addProvider`, `removeProvider`.
- The provider and strategy classes (`BaseProvider`, `OpenAIProvider`, `RoundRobinStrategy`, and so on) and the `createProvider` / `createStrategy` factories.

## Events, tracing and metrics

Pass `onEvent` to see what the balancer does. Each request has an id, and events cover the request, every attempt, health changes and rate limits (`request.start`, `attempt.start`, `attempt.success`, `attempt.failure`, `request.success`, `request.failure`, `provider.health`, `rate.limited`). A listener that throws is ignored, so it can never break a request.

```ts
const llm = createLLMBalancer({
  strategy: 'latency',
  providers,
  onEvent: (event) => {
    if (event.type === 'attempt.failure') console.warn(event.provider, event.message);
  },
});
```

The events carry enough to build OpenTelemetry spans without a dependency in this package: start a span on `request.start`, add a child on each `attempt.start`, and end them on `attempt.success`, `attempt.failure`, `request.success` or `request.failure`, using `requestId` to match them.

`llm.getMetrics()` returns Prometheus text (`llmlb_attempts_total`, `llmlb_response_time_ms`, `llmlb_tokens_total`, `llmlb_provider_healthy`, `llmlb_tokens_last_minute`, `llmlb_requests_total`, `llmlb_rate_limited_total`). Serve it from any HTTP endpoint you already have. Counters live in memory and reset when the process restarts.

## How it works

- `src/load-balancer.ts`: `LLMLoadBalancer` asks the strategy for a provider, races the provider call against a timeout, updates stats, and retries on failure. If every attempt fails it throws a `LoadBalancerError` holding each `LLMError`.
- `src/strategies.ts`: the four strategy classes and `createStrategy`.
- `src/providers.ts`: one class per provider. Each one posts a single user prompt to that provider's HTTP API with `axios` and maps the reply to a common `LLMResponse` (`content`, `usage`, `model`, `provider`, `finishReason`).
- `src/types.ts`: request, response, config, and error types.

## Limitations

- Requests are a single text prompt. There is no multi-turn message history, system prompt field, or tool calling, and streaming is not implemented (`stream` is accepted but providers are always called non-streaming).
- A provider is marked unhealthy when 50% or fewer of its last `healthWindow` results succeeded. If every provider is unhealthy, all of them are used.
- The default model names used by `createAutoBalancer` and `singleModelRequest` (for example `gpt-3.5-turbo`, `claude-3-haiku`, `gemini-pro`) are dated and some are no longer valid IDs. Pass model names explicitly.
- `healthCheck()` sends a real one-token request to every provider, which counts against your usage.

## Testing

`npm test` compiles the tests and runs them with Node's built-in test runner. They use a `mock` provider (`type: 'mock'`) that can add latency, fail on demand and report token usage, so no API keys or network are needed.

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md). Before opening a PR, run `npm run lint` and `npm run build`.

## License

MIT. See [LICENSE](LICENSE).

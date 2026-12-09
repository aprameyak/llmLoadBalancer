import {
  LoadBalancerConfig,
  LLMRequest,
  LLMResponse,
  ProviderConfig,
  ProviderStats,
  LoadBalancerStats,
  LLMError,
  LoadBalancerError,
} from './types';
import { BaseProvider, createProvider } from './providers';
import {
  ProviderLimiter,
  Reservation,
  TenantLimiter,
  estimateTokens,
  settle,
} from './limits';
import { LoadBalancingStrategy, createStrategy } from './strategies';
import { BalancerEvent } from './events';
import { Metrics } from './metrics';
import { RateLimitError } from './limits';
import { randomUUID } from 'crypto';
import { ResponseCache, validEmbedding } from './cache';

const DEFAULT_HEALTH_WINDOW = 20;
const DEFAULT_COOLDOWN_MS = 30000;
const EWMA_ALPHA = 0.3;

export class LLMLoadBalancer {
  private providers: Map<string, BaseProvider> = new Map();
  private strategy: LoadBalancingStrategy;
  private stats: LoadBalancerStats = {};
  private history: Map<string, boolean[]> = new Map();
  private limiter = new ProviderLimiter();
  private tenantLimiter?: TenantLimiter;
  private metrics = new Metrics();
  private cache?: ResponseCache;
  private config: LoadBalancerConfig;

  constructor(config: LoadBalancerConfig) {
    this.config = config;
    if (config.tenantLimits) {
      this.tenantLimiter = new TenantLimiter(config.tenantLimits);
    }
    if (config.cache) {
      this.cache = new ResponseCache(config.cache);
    }
    this.initializeProviders();
    this.strategy = this.buildStrategy();
  }

  private emit(event: BalancerEvent) {
    this.metrics.record(event);
    if (!this.config.onEvent) return;
    try {
      this.config.onEvent(event);
    } catch {
      return;
    }
  }

  private buildStrategy(): LoadBalancingStrategy {
    return createStrategy(
      this.config.strategy,
      this.config.providers,
      this.config.customStrategy,
      { latencyExploration: this.config.latencyExploration }
    );
  }

  private initializeProviders() {
    for (const providerConfig of this.config.providers) {
      this.registerProvider(providerConfig);
    }
  }

  private registerProvider(providerConfig: ProviderConfig) {
    this.providers.set(providerConfig.name, createProvider(providerConfig));
    this.stats[providerConfig.name] = {
      totalRequests: 0,
      successfulRequests: 0,
      failedRequests: 0,
      averageResponseTime: 0,
      isHealthy: true,
    };
    this.history.set(providerConfig.name, []);
    this.metrics.register(providerConfig.name);
  }

  private limitsOf(provider: ProviderConfig) {
    return {
      tokensPerMinute: provider.tokensPerMinute,
      requestsPerMinute: provider.requestsPerMinute,
    };
  }

  private candidates(tried: Set<string>, estimate: number): ProviderConfig[] {
    let pool = this.config.providers;
    if (this.config.healthAware !== false) {
      const now = Date.now();
      const cooldown = this.config.healthCooldownMs ?? DEFAULT_COOLDOWN_MS;
      const eligible = pool.filter((provider) => {
        const stats = this.stats[provider.name];
        if (!stats || stats.isHealthy) return true;
        const failedAt = stats.lastFailureTime?.getTime() ?? 0;
        return now - failedAt >= cooldown;
      });
      if (eligible.length > 0) pool = eligible;
    }
    const now = Date.now();
    const within = pool.filter(
      (provider) => this.limiter.check(provider.name, this.limitsOf(provider), estimate, now).allowed
    );
    if (within.length === 0 && pool.length > 0) {
      const waits = pool.map((provider) => this.limiter.retryAfter(provider.name, now));
      throw new LoadBalancerError(
        'Every provider is at its rate limit',
        [],
        Math.min(...waits)
      );
    }
    const untried = within.filter((provider) => !tried.has(provider.name));
    return untried.length > 0 ? untried : within;
  }

  private headroomFor(candidates: ProviderConfig[], estimate: number) {
    const now = Date.now();
    const headroom: { [name: string]: number } = {};
    for (const provider of candidates) {
      headroom[provider.name] = this.limiter.check(
        provider.name,
        this.limitsOf(provider),
        estimate,
        now
      ).fraction;
    }
    return { headroom };
  }

  async request(request: LLMRequest): Promise<LLMResponse> {
    const cache = this.cache;
    if (!cache || request.bypassCache) {
      return this.execute(request);
    }

    const key = cache.key(request);
    const exact = cache.get(key);
    if (exact) {
      this.emit({ type: 'cache.hit', kind: 'exact' });
      return { ...exact, cached: true };
    }

    const pending = cache.joinInflight(key);
    if (pending) {
      this.emit({ type: 'cache.hit', kind: 'coalesced' });
      return { ...(await pending), cached: true };
    }

    let embedding: number[] | undefined;
    if (cache.semantic) {
      embedding = await this.embed(cache.semantic.embed, request.prompt);
      if (embedding) {
        const similar = cache.findSimilar(request, embedding);
        if (similar) {
          this.emit({ type: 'cache.hit', kind: 'semantic' });
          return { ...similar, cached: true };
        }
      }
    }

    this.emit({ type: 'cache.miss' });
    const promise = this.execute(request).then((response) => {
      cache.set(request, key, response, embedding);
      return response;
    });
    cache.trackInflight(key, promise);
    return promise;
  }

  private async embed(
    embed: (text: string) => Promise<number[]>,
    text: string
  ): Promise<number[] | undefined> {
    try {
      const vector = await embed(text);
      return validEmbedding(vector) ? vector : undefined;
    } catch {
      return undefined;
    }
  }

  public clearCache(): void {
    this.cache?.clear();
  }

  private async execute(request: LLMRequest): Promise<LLMResponse> {
    const errors: LLMError[] = [];
    const maxRetries = this.config.maxRetries || 3;
    const retryDelay = this.config.retryDelay || 1000;
    const tried = new Set<string>();
    const estimate = estimateTokens(request);
    const requestId = randomUUID();
    const requestStart = Date.now();
    this.emit({ type: 'request.start', requestId, tenantId: request.tenantId, estimatedTokens: estimate });
    let tenantReservation: Reservation | undefined;
    try {
      tenantReservation = this.tenantLimiter?.admit(
        request.tenantId ?? 'anonymous',
        estimate,
        Date.now()
      );
    } catch (error) {
      if (error instanceof RateLimitError) {
        this.emit({
          type: 'rate.limited',
          scope: 'tenant',
          tenantId: error.tenantId,
          retryAfterMs: error.retryAfterMs,
        });
        this.emit({
          type: 'request.failure',
          requestId,
          attempts: 0,
          durationMs: Date.now() - requestStart,
          reason: 'tenant rate limit',
        });
      }
      throw error;
    }

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      let reservation: Reservation | undefined;
      const attemptStart = Date.now();
      try {
        const candidates = this.candidates(tried, estimate);
        const selectedProvider = this.strategy.selectProvider(
          candidates,
          this.stats,
          this.headroomFor(candidates, estimate)
        );
        tried.add(selectedProvider.name);
        reservation = this.limiter.reserve(selectedProvider.name, estimate, Date.now());
        this.emit({ type: 'attempt.start', requestId, attempt: attempt + 1, provider: selectedProvider.name });

        const provider = this.providers.get(selectedProvider.name);
        if (!provider) {
          throw new Error(`Provider ${selectedProvider.name} not found`);
        }

        const startTime = Date.now();
        const response = await this.makeRequestWithTimeout(provider, request, selectedProvider);
        const endTime = Date.now();

        this.updateStats(selectedProvider.name, true, endTime - startTime);
        const used = response.usage?.totalTokens ?? estimate;
        settle(reservation, used);
        if (tenantReservation) settle(tenantReservation, used);
        this.emit({
          type: 'attempt.success',
          requestId,
          attempt: attempt + 1,
          provider: selectedProvider.name,
          durationMs: endTime - startTime,
          promptTokens: response.usage?.promptTokens,
          completionTokens: response.usage?.completionTokens,
        });
        this.emit({
          type: 'request.success',
          requestId,
          attempts: attempt + 1,
          durationMs: Date.now() - requestStart,
          provider: selectedProvider.name,
        });

        return response;
      } catch (error) {
        if (reservation) settle(reservation, 0);
        if (error instanceof LoadBalancerError) {
          if (tenantReservation) settle(tenantReservation, 0);
          this.emit({
            type: 'rate.limited',
            scope: 'provider',
            retryAfterMs: error.retryAfterMs ?? 0,
          });
          this.emit({
            type: 'request.failure',
            requestId,
            attempts: attempt,
            durationMs: Date.now() - requestStart,
            reason: 'provider rate limit',
          });
          throw error;
        }
        const llmError = error instanceof LLMError ? error : new LLMError(
          error instanceof Error ? error.message : 'Unknown error',
          'unknown'
        );

        errors.push(llmError);

        if (llmError.provider !== 'unknown') {
          this.updateStats(llmError.provider, false, 0);
        }
        this.emit({
          type: 'attempt.failure',
          requestId,
          attempt: attempt + 1,
          provider: llmError.provider,
          durationMs: Date.now() - attemptStart,
          message: llmError.message,
          statusCode: llmError.statusCode,
        });

        if (attempt < maxRetries - 1) {
          await this.delay(retryDelay * Math.pow(2, attempt));
        }
      }
    }

    if (tenantReservation) settle(tenantReservation, 0);
    this.emit({
      type: 'request.failure',
      requestId,
      attempts: maxRetries,
      durationMs: Date.now() - requestStart,
      reason: 'all attempts failed',
    });
    throw new LoadBalancerError(
      `All providers failed after ${maxRetries} attempts`,
      errors
    );
  }

  private async makeRequestWithTimeout(
    provider: BaseProvider,
    request: LLMRequest,
    config: ProviderConfig
  ): Promise<LLMResponse> {
    const timeout = config.timeout || this.config.globalTimeout || 30000;
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      return await Promise.race([
        provider.makeRequest(request),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new LLMError(`Request timeout after ${timeout}ms`, config.name));
          }, timeout);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private updateStats(providerName: string, success: boolean, responseTime: number) {
    const stats = this.stats[providerName];
    if (!stats) return;

    stats.totalRequests++;
    stats.lastRequestTime = new Date();

    if (success) {
      stats.successfulRequests++;
      const totalSuccessful = stats.successfulRequests;
      stats.averageResponseTime =
        (stats.averageResponseTime * (totalSuccessful - 1) + responseTime) / totalSuccessful;
      stats.ewmaLatency =
        stats.ewmaLatency === undefined
          ? responseTime
          : EWMA_ALPHA * responseTime + (1 - EWMA_ALPHA) * stats.ewmaLatency;
    } else {
      stats.failedRequests++;
      stats.lastFailureTime = new Date();
    }

    const window = this.history.get(providerName) ?? [];
    window.push(success);
    const size = this.config.healthWindow ?? DEFAULT_HEALTH_WINDOW;
    while (window.length > size) window.shift();
    this.history.set(providerName, window);

    const recentSuccessRate = window.filter(Boolean).length / window.length;
    const healthy = recentSuccessRate > 0.5;
    if (healthy !== stats.isHealthy) {
      this.emit({ type: 'provider.health', provider: providerName, healthy });
    }
    stats.isHealthy = healthy;
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  public getStats(): LoadBalancerStats {
    const copy: LoadBalancerStats = {};
    for (const [name, stats] of Object.entries(this.stats)) {
      copy[name] = { ...stats } as ProviderStats;
    }
    return copy;
  }

  public getMetrics(): string {
    return this.metrics.render(
      Object.fromEntries(
        Object.entries(this.getUsage()).map(([name, usage]) => [
          name,
          { tokensLastMinute: usage.tokensLastMinute, requestsLastMinute: usage.requestsLastMinute },
        ])
      )
    );
  }

  public getUsage(): {
    [providerName: string]: {
      tokensLastMinute: number;
      requestsLastMinute: number;
      tokensPerMinute?: number;
      requestsPerMinute?: number;
    };
  } {
    const now = Date.now();
    const usage: ReturnType<LLMLoadBalancer['getUsage']> = {};
    for (const provider of this.config.providers) {
      const { tokens, requests } = this.limiter.usage(provider.name, now);
      usage[provider.name] = {
        tokensLastMinute: tokens,
        requestsLastMinute: requests,
        tokensPerMinute: provider.tokensPerMinute,
        requestsPerMinute: provider.requestsPerMinute,
      };
    }
    return usage;
  }

  public getHealthyProviders(): ProviderConfig[] {
    return this.config.providers.filter(
      (provider) => this.stats[provider.name]?.isHealthy !== false
    );
  }

  public async healthCheck(): Promise<{ [providerName: string]: boolean }> {
    const healthStatus: { [providerName: string]: boolean } = {};

    const healthCheckPromises = this.config.providers.map(async (providerConfig) => {
      try {
        const provider = this.providers.get(providerConfig.name);
        if (!provider) {
          healthStatus[providerConfig.name] = false;
          return;
        }

        await this.makeRequestWithTimeout(
          provider,
          { prompt: 'Health check', maxTokens: 1 },
          { ...providerConfig, timeout: 5000 }
        );

        healthStatus[providerConfig.name] = true;
        this.stats[providerConfig.name].isHealthy = true;
        this.history.set(providerConfig.name, []);
      } catch (error) {
        healthStatus[providerConfig.name] = false;
        this.stats[providerConfig.name].isHealthy = false;
        this.stats[providerConfig.name].lastFailureTime = new Date();
      }
    });

    await Promise.allSettled(healthCheckPromises);
    return healthStatus;
  }

  public addProvider(config: ProviderConfig): void {
    this.registerProvider(config);
    this.config.providers.push(config);
    this.strategy = this.buildStrategy();
  }

  public removeProvider(providerName: string): void {
    this.providers.delete(providerName);
    this.history.delete(providerName);
    this.limiter.remove(providerName);
    this.metrics.forget(providerName);
    this.config.providers = this.config.providers.filter(
      (p) => p.name !== providerName
    );
    delete this.stats[providerName];
    this.strategy = this.buildStrategy();
  }
}

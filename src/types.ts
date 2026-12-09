export interface LLMRequest {
  prompt: string;
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  stream?: boolean;
  tenantId?: string;
  bypassCache?: boolean;
}

export interface LLMResponse {
  content: string;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  model: string;
  provider: string;
  finishReason?: string;
  cached?: boolean;
}

import type { CacheOptions } from './cache';
import type { EventListener } from './events';

export interface MockOptions {
  latencyMs?: number;
  failFirst?: number;
  alwaysFail?: boolean;
  statusCode?: number;
  response?: string;
  completionTokens?: number;
  onCall?: (request: LLMRequest) => void;
}

export interface ProviderConfig {
  name: 'openai' | 'claude' | 'gemini' | 'cohere' | 'mistral' | 'perplexity' | 'ollama' | 'together' | 'groq' | string;
  type?: string;
  apiKey: string;
  model: string;
  baseUrl?: string;
  weight?: number;
  timeout?: number;
  maxRetries?: number;
  tokensPerMinute?: number;
  requestsPerMinute?: number;
  mock?: MockOptions;
}

export interface LoadBalancerConfig {
  strategy: 'round-robin' | 'failover' | 'weighted' | 'latency' | 'token-aware' | 'custom';
  providers: ProviderConfig[];
  customStrategy?: (providers: ProviderConfig[]) => ProviderConfig;
  globalTimeout?: number;
  maxRetries?: number;
  retryDelay?: number;
  onEvent?: EventListener;
  cache?: CacheOptions;
  healthAware?: boolean;
  healthWindow?: number;
  healthCooldownMs?: number;
  latencyExploration?: number;
  tenantLimits?: {
    requestsPerMinute?: number;
    tokensPerMinute?: number;
  };
}

export interface ProviderStats {
  totalRequests: number;
  successfulRequests: number;
  failedRequests: number;
  averageResponseTime: number;
  ewmaLatency?: number;
  lastRequestTime?: Date;
  lastFailureTime?: Date;
  isHealthy: boolean;
}

export interface LoadBalancerStats {
  [providerName: string]: ProviderStats;
}

export class LLMError extends Error {
  constructor(
    message: string,
    public provider: string,
    public statusCode?: number,
    public originalError?: Error
  ) {
    super(message);
    this.name = 'LLMError';
  }
}

export class LoadBalancerError extends Error {
  constructor(message: string, public errors: LLMError[] = [], public retryAfterMs?: number) {
    super(message);
    this.name = 'LoadBalancerError';
  }
}

import { BalancerEvent } from './events';

interface ProviderMetrics {
  success: number;
  failure: number;
  durationSum: number;
  durationCount: number;
  promptTokens: number;
  completionTokens: number;
  healthy: boolean;
}

export interface UsageSnapshot {
  [provider: string]: { tokensLastMinute: number; requestsLastMinute: number };
}

export function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

export class Metrics {
  private providers = new Map<string, ProviderMetrics>();
  private requests = { success: 0, failure: 0 };
  private rateLimited = { provider: 0, tenant: 0 };
  private cache = { exact: 0, semantic: 0, coalesced: 0, miss: 0 };

  private provider(name: string): ProviderMetrics {
    let entry = this.providers.get(name);
    if (!entry) {
      entry = {
        success: 0,
        failure: 0,
        durationSum: 0,
        durationCount: 0,
        promptTokens: 0,
        completionTokens: 0,
        healthy: true,
      };
      this.providers.set(name, entry);
    }
    return entry;
  }

  register(name: string) {
    this.provider(name);
  }

  forget(name: string) {
    this.providers.delete(name);
  }

  record(event: BalancerEvent) {
    switch (event.type) {
      case 'attempt.success': {
        const entry = this.provider(event.provider);
        entry.success++;
        entry.durationSum += event.durationMs;
        entry.durationCount++;
        entry.promptTokens += event.promptTokens ?? 0;
        entry.completionTokens += event.completionTokens ?? 0;
        break;
      }
      case 'attempt.failure':
        if (this.providers.has(event.provider)) this.provider(event.provider).failure++;
        break;
      case 'request.success':
        this.requests.success++;
        break;
      case 'request.failure':
        this.requests.failure++;
        break;
      case 'provider.health':
        if (this.providers.has(event.provider)) this.provider(event.provider).healthy = event.healthy;
        break;
      case 'rate.limited':
        this.rateLimited[event.scope]++;
        break;
      case 'cache.hit':
        this.cache[event.kind]++;
        break;
      case 'cache.miss':
        this.cache.miss++;
        break;
      default:
        break;
    }
  }

  render(usage: UsageSnapshot = {}): string {
    const names = [...this.providers.keys()].sort();
    const lines: string[] = [];
    const header = (name: string, help: string, type: string) => {
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    };
    const label = (provider: string, extra = '') => `{provider="${escapeLabel(provider)}"${extra}}`;

    header('llmlb_attempts_total', 'Provider calls by outcome.', 'counter');
    for (const name of names) {
      const m = this.provider(name);
      lines.push(`llmlb_attempts_total${label(name, ',outcome="success"')} ${m.success}`);
      lines.push(`llmlb_attempts_total${label(name, ',outcome="failure"')} ${m.failure}`);
    }
    header('llmlb_response_time_ms', 'Time taken by successful provider calls.', 'summary');
    for (const name of names) {
      const m = this.provider(name);
      lines.push(`llmlb_response_time_ms_sum${label(name)} ${m.durationSum}`);
      lines.push(`llmlb_response_time_ms_count${label(name)} ${m.durationCount}`);
    }
    header('llmlb_tokens_total', 'Tokens reported by providers.', 'counter');
    for (const name of names) {
      const m = this.provider(name);
      lines.push(`llmlb_tokens_total${label(name, ',type="prompt"')} ${m.promptTokens}`);
      lines.push(`llmlb_tokens_total${label(name, ',type="completion"')} ${m.completionTokens}`);
    }
    header('llmlb_provider_healthy', '1 when the provider is considered healthy.', 'gauge');
    for (const name of names) {
      lines.push(`llmlb_provider_healthy${label(name)} ${this.provider(name).healthy ? 1 : 0}`);
    }
    header('llmlb_tokens_last_minute', 'Tokens used by the provider in the last minute.', 'gauge');
    for (const name of names) {
      lines.push(`llmlb_tokens_last_minute${label(name)} ${usage[name]?.tokensLastMinute ?? 0}`);
    }
    header('llmlb_requests_total', 'Requests handled by the balancer.', 'counter');
    lines.push(`llmlb_requests_total{outcome="success"} ${this.requests.success}`);
    lines.push(`llmlb_requests_total{outcome="failure"} ${this.requests.failure}`);
    header('llmlb_rate_limited_total', 'Requests stopped by a rate limit.', 'counter');
    lines.push(`llmlb_rate_limited_total{scope="provider"} ${this.rateLimited.provider}`);
    lines.push(`llmlb_rate_limited_total{scope="tenant"} ${this.rateLimited.tenant}`);
    header('llmlb_cache_total', 'Cache lookups by result.', 'counter');
    lines.push(`llmlb_cache_total{result="exact_hit"} ${this.cache.exact}`);
    lines.push(`llmlb_cache_total{result="semantic_hit"} ${this.cache.semantic}`);
    lines.push(`llmlb_cache_total{result="coalesced"} ${this.cache.coalesced}`);
    lines.push(`llmlb_cache_total{result="miss"} ${this.cache.miss}`);
    return lines.join('\n') + '\n';
  }
}

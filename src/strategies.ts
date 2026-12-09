import { ProviderConfig, ProviderStats } from './types';

export interface SelectionContext {
  headroom: { [providerName: string]: number };
}

export interface LoadBalancingStrategy {
  selectProvider(
    providers: ProviderConfig[],
    stats: { [key: string]: ProviderStats },
    context?: SelectionContext
  ): ProviderConfig;
}

export class RoundRobinStrategy implements LoadBalancingStrategy {
  private currentIndex = 0;

  selectProvider(providers: ProviderConfig[]): ProviderConfig {
    if (providers.length === 0) {
      throw new Error('No providers available');
    }

    const provider = providers[this.currentIndex % providers.length];
    this.currentIndex = (this.currentIndex + 1) % Number.MAX_SAFE_INTEGER;
    return provider;
  }
}

export class FailoverStrategy implements LoadBalancingStrategy {
  selectProvider(providers: ProviderConfig[], stats: { [key: string]: ProviderStats }): ProviderConfig {
    if (providers.length === 0) {
      throw new Error('No providers available');
    }

    for (const provider of providers) {
      const providerStats = stats[provider.name];
      if (!providerStats || providerStats.isHealthy) {
        return provider;
      }
    }

    return providers[0];
  }
}

export class WeightedStrategy implements LoadBalancingStrategy {
  selectProvider(providers: ProviderConfig[]): ProviderConfig {
    if (providers.length === 0) {
      throw new Error('No providers available');
    }

    const weights = providers.map((provider) => Math.max(provider.weight ?? 1, 0));
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    if (total <= 0) {
      return providers[0];
    }

    const random = Math.random() * total;
    let cumulative = 0;
    for (let i = 0; i < providers.length; i++) {
      cumulative += weights[i];
      if (random < cumulative) {
        return providers[i];
      }
    }

    return providers[providers.length - 1];
  }
}

export const LATENCY_WARMUP_SAMPLES = 3;

export class LatencyStrategy implements LoadBalancingStrategy {
  private warmupIndex = 0;

  constructor(private exploration = 0.05) { }

  selectProvider(providers: ProviderConfig[], stats: { [key: string]: ProviderStats }): ProviderConfig {
    if (providers.length === 0) {
      throw new Error('No providers available');
    }

    const cold = providers.filter(
      (provider) => (stats[provider.name]?.successfulRequests ?? 0) < LATENCY_WARMUP_SAMPLES
    );
    if (cold.length > 0) {
      const provider = cold[this.warmupIndex % cold.length];
      this.warmupIndex++;
      return provider;
    }

    if (providers.length > 1 && Math.random() < this.exploration) {
      return providers[Math.floor(Math.random() * providers.length)];
    }

    let best = providers[0];
    let bestLatency = latencyOf(stats[best.name]);
    for (const provider of providers.slice(1)) {
      const latency = latencyOf(stats[provider.name]);
      if (latency < bestLatency) {
        best = provider;
        bestLatency = latency;
      }
    }
    return best;
  }
}

function latencyOf(stats?: ProviderStats): number {
  return stats?.ewmaLatency ?? stats?.averageResponseTime ?? Number.POSITIVE_INFINITY;
}

export class TokenAwareStrategy implements LoadBalancingStrategy {
  private tieBreaker = 0;

  selectProvider(
    providers: ProviderConfig[],
    _stats: { [key: string]: ProviderStats },
    context?: SelectionContext
  ): ProviderConfig {
    if (providers.length === 0) {
      throw new Error('No providers available');
    }

    const score = (provider: ProviderConfig) =>
      (context?.headroom[provider.name] ?? 1) * Math.max(provider.weight ?? 1, 0);
    const best = Math.max(...providers.map(score));
    const leaders = providers.filter((provider) => score(provider) >= best - 1e-9);
    const provider = leaders[this.tieBreaker % leaders.length];
    this.tieBreaker++;
    return provider;
  }
}

export class CustomStrategy implements LoadBalancingStrategy {
  constructor(private strategyFunction: (providers: ProviderConfig[]) => ProviderConfig) { }

  selectProvider(providers: ProviderConfig[]): ProviderConfig {
    return this.strategyFunction(providers);
  }
}

export interface StrategyOptions {
  latencyExploration?: number;
}

const strategyMap: Record<
  string,
  (
    providers: ProviderConfig[],
    customStrategy?: (providers: ProviderConfig[]) => ProviderConfig,
    options?: StrategyOptions
  ) => LoadBalancingStrategy
> = {
  'round-robin': () => new RoundRobinStrategy(),
  'failover': () => new FailoverStrategy(),
  'weighted': () => new WeightedStrategy(),
  'token-aware': () => new TokenAwareStrategy(),
  'latency': (_providers, _custom, options) => new LatencyStrategy(options?.latencyExploration),
  'custom': (providers, customStrategy) => {
    if (!customStrategy) {
      throw new Error('Custom strategy function is required for custom strategy type');
    }
    return new CustomStrategy(customStrategy);
  },
};

export function createStrategy(
  strategyType: string,
  providers: ProviderConfig[],
  customStrategy?: (providers: ProviderConfig[]) => ProviderConfig,
  options?: StrategyOptions
): LoadBalancingStrategy {
  const strategyFactory = strategyMap[strategyType];
  if (!strategyFactory) {
    throw new Error(`Unsupported strategy: ${strategyType}`);
  }
  return strategyFactory(providers, customStrategy, options);
}

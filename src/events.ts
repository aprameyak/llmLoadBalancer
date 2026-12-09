export type BalancerEvent =
  | { type: 'request.start'; requestId: string; tenantId?: string; estimatedTokens: number }
  | { type: 'attempt.start'; requestId: string; attempt: number; provider: string }
  | {
      type: 'attempt.success';
      requestId: string;
      attempt: number;
      provider: string;
      durationMs: number;
      promptTokens?: number;
      completionTokens?: number;
    }
  | {
      type: 'attempt.failure';
      requestId: string;
      attempt: number;
      provider: string;
      durationMs: number;
      message: string;
      statusCode?: number;
    }
  | { type: 'request.success'; requestId: string; attempts: number; durationMs: number; provider: string }
  | { type: 'request.failure'; requestId: string; attempts: number; durationMs: number; reason: string }
  | { type: 'provider.health'; provider: string; healthy: boolean }
  | { type: 'cache.hit'; kind: 'exact' | 'semantic' | 'coalesced' }
  | { type: 'cache.miss' }
  | { type: 'rate.limited'; scope: 'provider' | 'tenant'; tenantId?: string; retryAfterMs: number };

export type EventListener = (event: BalancerEvent) => void;

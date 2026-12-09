import { createHash } from 'crypto';
import { LLMRequest, LLMResponse } from './types';

export interface SemanticOptions {
  embed: (text: string) => Promise<number[]>;
  threshold?: number;
  maxEntries?: number;
}

export interface CacheOptions {
  ttlMs?: number;
  maxEntries?: number;
  shareAcrossTenants?: boolean;
  semantic?: SemanticOptions;
}

export const DEFAULT_TTL_MS = 300000;
export const DEFAULT_MAX_ENTRIES = 1000;
export const DEFAULT_SEMANTIC_THRESHOLD = 0.95;
export const DEFAULT_SEMANTIC_ENTRIES = 500;

interface Entry {
  response: LLMResponse;
  expires: number;
}

interface SemanticEntry extends Entry {
  scope: string;
  params: string;
  embedding: number[];
}

export type CacheKind = 'exact' | 'semantic' | 'coalesced';

export function cosine(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function copyResponse(response: LLMResponse): LLMResponse {
  return { ...response, usage: response.usage ? { ...response.usage } : undefined };
}

export function validEmbedding(value: unknown): value is number[] {
  return Array.isArray(value) && value.length > 0 && value.every((n) => typeof n === 'number' && Number.isFinite(n));
}

export class ResponseCache {
  private exact = new Map<string, Entry>();
  private semanticEntries: SemanticEntry[] = [];
  private inflight = new Map<string, Promise<LLMResponse>>();

  constructor(private options: CacheOptions, private clock: () => number = Date.now) { }

  get semantic(): SemanticOptions | undefined {
    return this.options.semantic;
  }

  scope(request: LLMRequest): string {
    return this.options.shareAcrossTenants ? 'shared' : `tenant:${request.tenantId ?? 'anonymous'}`;
  }

  params(request: LLMRequest): string {
    return JSON.stringify([request.maxTokens ?? null, request.temperature ?? null, request.topP ?? null]);
  }

  key(request: LLMRequest): string {
    return createHash('sha256')
      .update(JSON.stringify([this.scope(request), this.params(request), request.prompt]))
      .digest('hex');
  }

  get(key: string): LLMResponse | undefined {
    const entry = this.exact.get(key);
    if (!entry) return undefined;
    if (entry.expires <= this.clock()) {
      this.exact.delete(key);
      return undefined;
    }
    this.exact.delete(key);
    this.exact.set(key, entry);
    return copyResponse(entry.response);
  }

  set(request: LLMRequest, key: string, response: LLMResponse, embedding?: number[]) {
    const expires = this.clock() + (this.options.ttlMs ?? DEFAULT_TTL_MS);
    this.exact.delete(key);
    const stored = copyResponse(response);
    this.exact.set(key, { response: stored, expires });
    const limit = this.options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    while (this.exact.size > limit) {
      const oldest = this.exact.keys().next().value;
      if (oldest === undefined) break;
      this.exact.delete(oldest);
    }
    if (embedding && this.options.semantic) {
      this.semanticEntries.push({
        response: stored,
        expires,
        scope: this.scope(request),
        params: this.params(request),
        embedding,
      });
      const semanticLimit = this.options.semantic.maxEntries ?? DEFAULT_SEMANTIC_ENTRIES;
      if (this.semanticEntries.length > semanticLimit) {
        this.semanticEntries.splice(0, this.semanticEntries.length - semanticLimit);
      }
    }
  }

  findSimilar(request: LLMRequest, embedding: number[]): LLMResponse | undefined {
    const semantic = this.options.semantic;
    if (!semantic) return undefined;
    const threshold = semantic.threshold ?? DEFAULT_SEMANTIC_THRESHOLD;
    const now = this.clock();
    const scope = this.scope(request);
    const params = this.params(request);
    this.semanticEntries = this.semanticEntries.filter((entry) => entry.expires > now);
    let best: SemanticEntry | undefined;
    let bestScore = threshold;
    for (const entry of this.semanticEntries) {
      if (entry.scope !== scope || entry.params !== params) continue;
      const score = cosine(entry.embedding, embedding);
      if (score >= bestScore) {
        best = entry;
        bestScore = score;
      }
    }
    return best ? copyResponse(best.response) : undefined;
  }

  joinInflight(key: string): Promise<LLMResponse> | undefined {
    return this.inflight.get(key);
  }

  trackInflight(key: string, promise: Promise<LLMResponse>) {
    this.inflight.set(key, promise);
    const clear = () => {
      if (this.inflight.get(key) === promise) this.inflight.delete(key);
    };
    promise.then(clear, clear);
  }

  size(): number {
    return this.exact.size;
  }

  clear() {
    this.exact.clear();
    this.semanticEntries = [];
  }
}

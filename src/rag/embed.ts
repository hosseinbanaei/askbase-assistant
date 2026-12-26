import { createHash } from 'node:crypto';
import { config } from '../config.ts';
import { terms } from './text.ts';

export interface EmbedResult {
  vectors: Float32Array[];
  tokens: number;
}

export interface Embedder {
  provider: string;
  model: string;
  embed(texts: string[]): Promise<EmbedResult>;
}

const DIM = 512;

function bucket(feature: string): { idx: number; sign: number } {
  const h = createHash('md5').update(feature).digest();
  return { idx: h.readUInt16LE(0) % DIM, sign: h[2]! & 1 ? 1 : -1 };
}

/**
 * Deterministic feature-hashing embedder: stemmed unigrams, bigrams and character trigrams hashed into
 * a fixed-size signed vector. It needs no network, key or GPU, so the demo works offline. It captures
 * lexical similarity only (no synonyms); production deployments should configure a neural embedder.
 */
export class LocalHashEmbedder implements Embedder {
  provider = 'local';
  model = `hash-${DIM}-v1`;
  async embed(texts: string[]): Promise<EmbedResult> {
    let tokens = 0;
    const vectors = texts.map((t) => {
      const toks = terms(t);
      tokens += toks.length;
      const v = new Float32Array(DIM);
      const add = (f: string, w: number) => {
        const { idx, sign } = bucket(f);
        v[idx]! += sign * w;
      };
      const counts = new Map<string, number>();
      toks.forEach((w) => counts.set(w, (counts.get(w) ?? 0) + 1));
      for (const [w, c] of counts) {
        add('u:' + w, 1 + Math.log(c));
        if (w.length > 4) for (let i = 0; i <= w.length - 3; i++) add('c:' + w.slice(i, i + 3), 0.25);
      }
      for (let i = 0; i < toks.length - 1; i++) add(`b:${toks[i]} ${toks[i + 1]}`, 0.6);
      return normalize(v);
    });
    return { vectors, tokens };
  }
}

export function normalize(v: Float32Array): Float32Array {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < v.length; i++) v[i]! /= n;
  return v;
}

export function cosine(a: Float32Array, b: Float32Array): number {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) s += a[i]! * b[i]!;
  return s;
}

/** OpenAI-compatible /embeddings endpoint (OpenAI, Azure, Ollama, vLLM, OpenRouter...). */
export class OpenAiEmbedder implements Embedder {
  provider = 'openai';
  model: string;
  fetchImpl: typeof fetch;
  constructor(model = config.openai.embedModel, fetchImpl: typeof fetch = fetch) {
    this.model = model;
    this.fetchImpl = fetchImpl;
  }
  async embed(texts: string[]): Promise<EmbedResult> {
    if (!config.openai.key) throw new Error('OPENAI_API_KEY is not set');
    const vectors: Float32Array[] = [];
    let tokens = 0;
    for (let i = 0; i < texts.length; i += 64) {
      const res = await this.fetchImpl(`${config.openai.baseUrl}/embeddings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${config.openai.key}` },
        body: JSON.stringify({ model: this.model, input: texts.slice(i, i + 64) }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`Embedding provider returned HTTP ${res.status}`);
      const json = (await res.json()) as { data: { embedding: number[] }[]; usage?: { total_tokens?: number } };
      for (const d of json.data) vectors.push(normalize(Float32Array.from(d.embedding)));
      tokens += json.usage?.total_tokens ?? 0;
    }
    return { vectors, tokens };
  }
}

export function embedderFor(provider: string | undefined): Embedder {
  return provider === 'openai' ? new OpenAiEmbedder() : new LocalHashEmbedder();
}

export const vecToBlob = (v: Float32Array): Uint8Array => new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
export const blobToVec = (b: Uint8Array): Float32Array => new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));

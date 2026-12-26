import { AnthropicProvider } from './anthropic.ts';
import { DemoProvider } from './demo.ts';
import { OpenAiProvider } from './openai.ts';
import type { ChatProvider, ChatRequest, ChatResult } from './types.ts';

export type ProviderRegistry = Record<string, ChatProvider>;

export function defaultProviders(opts: { streamDelayMs?: number; fetchImpl?: typeof fetch } = {}): ProviderRegistry {
  return {
    demo: new DemoProvider(opts.streamDelayMs ?? 0),
    openai: new OpenAiProvider(opts.fetchImpl),
    anthropic: new AnthropicProvider(opts.fetchImpl),
  };
}

export interface ChainResult extends ChatResult {
  provider: string;
  model: string;
  /** Providers that were tried and failed before this one. */
  failures: { provider: string; error: string }[];
}

export class ChainError extends Error {
  failures: { provider: string; error: string }[];
  constructor(message: string, failures: { provider: string; error: string }[]) {
    super(message);
    this.failures = failures;
  }
}

/** Try each configured provider in order. A provider that errors is skipped; partial output is discarded. */
export async function runChain(
  registry: ProviderRegistry,
  order: string[],
  req: ChatRequest,
  hooks: { onToken?: (t: string) => void; onReset?: () => void } = {},
): Promise<ChainResult> {
  const failures: { provider: string; error: string }[] = [];
  for (const name of order) {
    const p = registry[name];
    if (!p) continue;
    if (!p.configured()) {
      failures.push({ provider: name, error: 'not configured' });
      continue;
    }
    let streamed = false;
    try {
      const result = await p.complete(req, (t) => {
        streamed = true;
        hooks.onToken?.(t);
      });
      return { ...result, provider: p.id, model: p.model, failures };
    } catch (err) {
      if (streamed) hooks.onReset?.();
      failures.push({ provider: name, error: (err as Error).message.slice(0, 200) });
    }
  }
  throw new ChainError('No language model provider could answer', failures);
}

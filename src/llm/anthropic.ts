import { config } from '../config.ts';
import { sseData } from './openai.ts';
import type { ChatProvider, ChatRequest, ChatResult } from './types.ts';

export class AnthropicProvider implements ChatProvider {
  id = 'anthropic';
  model = config.anthropic.model;
  fetchImpl: typeof fetch;
  constructor(fetchImpl: typeof fetch = fetch) {
    this.fetchImpl = fetchImpl;
  }
  configured(): boolean {
    return Boolean(config.anthropic.key);
  }
  async complete(req: ChatRequest, onToken?: (t: string) => void): Promise<ChatResult> {
    const res = await this.fetchImpl('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': config.anthropic.key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: this.model, stream: true, max_tokens: req.maxTokens, temperature: req.temperature, system: req.system, messages: req.messages }),
      signal: AbortSignal.timeout(45_000),
    });
    if (!res.ok || !res.body) throw new Error(`Anthropic returned HTTP ${res.status}`);
    let text = '';
    let promptTokens = 0;
    let completionTokens = 0;
    for await (const data of sseData(res.body)) {
      const json = JSON.parse(data);
      if (json.type === 'content_block_delta' && json.delta?.text) {
        text += json.delta.text;
        onToken?.(json.delta.text);
      } else if (json.type === 'message_start') promptTokens = json.message?.usage?.input_tokens ?? 0;
      else if (json.type === 'message_delta') completionTokens = json.usage?.output_tokens ?? completionTokens;
    }
    return { text, promptTokens, completionTokens };
  }
}

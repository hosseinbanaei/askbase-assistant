import { config } from '../config.ts';
import type { ChatProvider, ChatRequest, ChatResult } from './types.ts';

/** Reads an SSE response body and yields each `data:` payload. */
export async function* sseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    buf += decoder.decode(chunk, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const event = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      for (const line of event.split('\n')) if (line.startsWith('data:')) yield line.slice(5).trim();
    }
  }
}

/** OpenAI-compatible chat completions (OpenAI, Azure, OpenRouter, Ollama, vLLM...). */
export class OpenAiProvider implements ChatProvider {
  id = 'openai';
  model = config.openai.chatModel;
  fetchImpl: typeof fetch;
  constructor(fetchImpl: typeof fetch = fetch) {
    this.fetchImpl = fetchImpl;
  }
  configured(): boolean {
    return Boolean(config.openai.key);
  }
  async complete(req: ChatRequest, onToken?: (t: string) => void): Promise<ChatResult> {
    const res = await this.fetchImpl(`${config.openai.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${config.openai.key}` },
      body: JSON.stringify({
        model: this.model,
        stream: true,
        stream_options: { include_usage: true },
        temperature: req.temperature,
        max_tokens: req.maxTokens,
        messages: [{ role: 'system', content: req.system }, ...req.messages],
      }),
      signal: AbortSignal.timeout(45_000),
    });
    if (!res.ok || !res.body) throw new Error(`OpenAI-compatible provider returned HTTP ${res.status}`);
    let text = '';
    let promptTokens = 0;
    let completionTokens = 0;
    for await (const data of sseData(res.body)) {
      if (data === '[DONE]') break;
      const json = JSON.parse(data);
      const delta: string | undefined = json.choices?.[0]?.delta?.content;
      if (delta) {
        text += delta;
        onToken?.(delta);
      }
      if (json.usage) {
        promptTokens = json.usage.prompt_tokens ?? 0;
        completionTokens = json.usage.completion_tokens ?? 0;
      }
    }
    return { text, promptTokens, completionTokens };
  }
}

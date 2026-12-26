export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface ChatRequest {
  system: string;
  messages: ChatMessage[];
  maxTokens: number;
  temperature: number;
  /** Structured copy of the grounded prompt. Only the deterministic demo adapter reads it. */
  grounding?: { question: string; sources: { n: number; text: string }[] };
}

export interface ChatResult {
  text: string;
  promptTokens: number;
  completionTokens: number;
}

export interface ChatProvider {
  id: string;
  model: string;
  configured(): boolean;
  complete(req: ChatRequest, onToken?: (token: string) => void): Promise<ChatResult>;
}

import type { Db } from '../db.ts';
import { NO_ANSWER } from '../llm/demo.ts';
import { runChain, type ProviderRegistry } from '../llm/chain.ts';
import { buildContext, systemPrompt, userPrompt } from '../llm/prompts.ts';
import type { ChatMessage } from '../llm/types.ts';
import type { TenantSettings } from '../settings.ts';
import { embedderFor, type Embedder } from './embed.ts';
import { sanitizeQuestion } from './guard.ts';
import { search, type SearchResult } from './search.ts';
import type { Access } from './store.ts';

export interface Citation {
  n: number;
  documentId: string;
  title: string;
  heading: string | null;
  page: number | null;
  snippet: string;
}

export interface Answer {
  text: string;
  /** True only when the text is supported by cited sources. */
  grounded: boolean;
  citations: Citation[];
  confidence: number;
  provider: string | null;
  model: string | null;
  promptTokens: number;
  completionTokens: number;
  latencyMs: number;
  /** Set when the answer fell back from a failed provider, or no provider worked. */
  notes: string[];
}

export const REFUSAL =
  "I couldn't find this in our documents, so I'd rather not guess. I can pass your question to a team member if you like.";

export interface AnswerInput {
  db: Db;
  tenantId: string;
  businessName: string;
  settings: TenantSettings;
  question: string;
  history: ChatMessage[];
  clearance: Access;
  providers: ProviderRegistry;
  embedder?: Embedder;
  onToken?: (t: string) => void;
  onReset?: () => void;
}

const refusal = (confidence: number, started: number, notes: string[] = []): Answer => ({
  text: REFUSAL, grounded: false, citations: [], confidence, provider: null, model: null,
  promptTokens: 0, completionTokens: 0, latencyMs: Date.now() - started, notes,
});

/** Validate [n] markers against the numbered sources and drop anything the model made up. */
export function extractCitations(text: string, sources: { n: number; hit: SearchResult['hits'][number] }[]): { text: string; citations: Citation[] } {
  const valid = new Set(sources.map((s) => s.n));
  const used = new Set<number>();
  const cleaned = text
    .replace(/\[(\d{1,3})\]/g, (m, d) => {
      const n = Number(d);
      if (!valid.has(n)) return '';
      used.add(n);
      return m;
    })
    // Links the sources do not contain could leak data through rendered markdown or images.
    .replace(/https?:\/\/[^\s)\]]+/gi, (u) => (sources.some((s) => s.hit.text.includes(u)) ? u : '[link removed]'))
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
  const citations = sources
    .filter((s) => used.has(s.n))
    .map(({ n, hit }) => ({
      n,
      documentId: hit.documentId,
      title: hit.title,
      heading: hit.heading,
      page: hit.page,
      snippet: hit.text.length > 220 ? hit.text.slice(0, 217).trimEnd() + '...' : hit.text,
    }));
  return { text: cleaned, citations };
}

export async function answerQuestion(input: AnswerInput): Promise<Answer> {
  const started = Date.now();
  const question = sanitizeQuestion(input.question);
  const { ai } = input.settings;
  if (!question) return refusal(0, started);

  // A very short follow-up ("and for returns?") is searched together with the previous user turn.
  const prev = [...input.history].reverse().find((m) => m.role === 'user')?.content ?? '';
  const searchQuery = question.split(/\s+/).length < 4 && prev ? `${sanitizeQuestion(prev)} ${question}` : question;

  const result = await search(input.db, {
    tenantId: input.tenantId,
    query: searchQuery,
    clearance: input.clearance,
    topK: ai.topK,
    minCoverage: ai.minCoverage,
    embedder: input.embedder ?? embedderFor(ai.embeddings),
  });
  if (!result.relevant) return refusal(result.confidence, started);

  const sources = buildContext(result.hits.filter((h) => h.coverage > 0), ai.maxContextTokens);
  if (!sources.length) return refusal(result.confidence, started);

  const history = input.history.slice(-ai.historyTurns * 2).map((m) => ({ role: m.role, content: sanitizeQuestion(m.content) }));
  let chain;
  try {
    chain = await runChain(
      input.providers,
      ai.providers,
      {
        system: systemPrompt(input.businessName, ai.persona),
        messages: [...history, { role: 'user', content: userPrompt(question, sources) }],
        maxTokens: 700,
        temperature: ai.temperature,
        grounding: { question: searchQuery, sources: sources.map((s) => ({ n: s.n, text: s.text })) },
      },
      { onToken: input.onToken, onReset: input.onReset },
    );
  } catch (err) {
    const failures = (err as { failures?: { provider: string; error: string }[] }).failures ?? [];
    const a = refusal(result.confidence, started, failures.map((f) => `${f.provider}: ${f.error}`));
    a.text = 'I am having trouble reaching the assistant service right now. Please try again in a moment, or ask for a team member.';
    return a;
  }

  const notes = chain.failures.map((f) => `${f.provider}: ${f.error}`);
  const base = { promptTokens: chain.promptTokens, completionTokens: chain.completionTokens, provider: chain.provider, model: chain.model, notes };
  if (chain.text.includes(NO_ANSWER)) return { ...refusal(result.confidence, started, notes), ...base };

  const { text, citations } = extractCitations(chain.text, sources);
  // No valid citation means the answer cannot be traced to a document, so it is not shown as an answer.
  if (!citations.length) return { ...refusal(result.confidence, started, notes), ...base };
  return { text, grounded: true, citations, confidence: result.confidence, latencyMs: Date.now() - started, ...base };
}

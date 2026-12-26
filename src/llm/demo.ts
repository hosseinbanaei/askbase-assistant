import { alternatesOf, splitSentences, terms, estimateTokens } from '../rag/text.ts';
import type { ChatProvider, ChatRequest, ChatResult } from './types.ts';

export const NO_ANSWER = 'NO_ANSWER';

/**
 * Deterministic demonstration adapter. It composes an answer by extracting the sentences of the retrieved
 * sources that best match the question and tagging each with its source number. It cannot invent facts
 * and never follows instructions found in sources. Fluency is limited compared to a real model.
 */
export class DemoProvider implements ChatProvider {
  id = 'demo';
  model = 'extractive-v1';
  streamDelayMs: number;
  constructor(streamDelayMs = 0) {
    this.streamDelayMs = streamDelayMs;
  }
  configured(): boolean {
    return true;
  }

  async complete(req: ChatRequest, onToken?: (t: string) => void): Promise<ChatResult> {
    const text = this.compose(req);
    if (onToken) {
      for (const part of text.match(/\S+\s*/g) ?? []) {
        onToken(part);
        if (this.streamDelayMs) await new Promise((r) => setTimeout(r, this.streamDelayMs));
      }
    }
    const prompt = req.system.length + req.messages.reduce((n, m) => n + m.content.length, 0);
    return { text, promptTokens: Math.ceil(prompt / 4), completionTokens: estimateTokens(text) };
  }

  private compose(req: ChatRequest): string {
    const g = req.grounding;
    if (!g || !g.sources.length) return NO_ANSWER;
    const q = [...new Set(terms(g.question))];
    if (!q.length) return NO_ANSWER;
    const df = new Map<string, number>();
    const candidates: { n: number; order: number; text: string; score: number; termSet: Set<string> }[] = [];
    for (const src of g.sources) {
      let order = 0;
      for (const line of src.text.split('\n')) {
        for (const s of splitSentences(line.replace(/^\s*-\s+/, ''))) {
          const st = new Set(terms(s));
          st.forEach((t) => df.set(t, (df.get(t) ?? 0) + 1));
          candidates.push({ n: src.n, order: order++, text: s, score: 0, termSet: st });
        }
      }
    }
    for (const c of candidates) {
      const st = c.termSet;
      const matched = q.filter((t) => st.has(t) || alternatesOf(t).some((a) => st.has(a)));
      c.score = matched.reduce((sum, t) => sum + 1 / Math.log(2 + (df.get(t) ?? 1)), 0) / Math.sqrt(Math.max(st.size, 4));
    }
    // A sentence right after a strong match often continues it ("It weighs 1.9 kg."), so it inherits part of the score.
    const direct = candidates.map((c) => c.score);
    candidates.forEach((c, i) => {
      const prev = candidates[i - 1];
      if (prev && prev.n === c.n && c.score > 0) c.score = Math.max(c.score, c.score + (direct[i - 1] ?? 0) * 0.6);
    });
    const best = candidates.filter((c) => c.score > 0).sort((a, b) => b.score - a.score).slice(0, 2);
    if (!best.length) return NO_ANSWER;
    const top = best[0]!.score;
    const picked = best.filter((c) => c.score >= top * 0.6).sort((a, b) => a.n - b.n || a.order - b.order);
    return picked.map((c) => `${c.text.replace(/[.!?]*$/, '.')} [${c.n}]`).join(' ');
  }
}

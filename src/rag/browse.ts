import type { Db } from '../db.ts';
import { embedderFor } from './embed.ts';
import { search } from './search.ts';
import type { Access } from './store.ts';
import { getSettings } from '../settings.ts';

/** Knowledge lookup without a language model: the best matching passages with their sources. */
export async function searchKnowledge(db: Db, tenantId: string, query: string, clearance: Access) {
  if (!query) return [];
  const s = getSettings(db, tenantId);
  const r = await search(db, { tenantId, query, clearance, topK: 5, minCoverage: 0, embedder: embedderFor(s.ai.embeddings) });
  return r.hits
    .filter((h) => h.coverage >= 0.3)
    .map((h) => ({ documentId: h.documentId, title: h.title, heading: h.heading, page: h.page, snippet: h.text.length > 260 ? h.text.slice(0, 257).trimEnd() + '...' : h.text }));
}

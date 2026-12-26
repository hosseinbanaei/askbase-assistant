import { all, type Db } from '../db.ts';
import { cosine, type Embedder } from './embed.ts';
import { accessUpTo, loadIndex, type Access } from './store.ts';
import { alternatesOf, terms, words } from './text.ts';

export interface Hit {
  chunkId: string;
  documentId: string;
  title: string;
  heading: string | null;
  page: number | null;
  text: string;
  tokens: number;
  /** Fused rank score (higher is better). */
  score: number;
  cosine: number;
  /** IDF-weighted share of the question's terms found in this chunk, 0..1. */
  coverage: number;
}

export interface SearchResult {
  hits: Hit[];
  /** True when the best hit covers enough of the question to answer from. */
  relevant: boolean;
  confidence: number;
}

export interface SearchInput {
  tenantId: string;
  query: string;
  clearance: Access;
  topK: number;
  minCoverage: number;
  embedder: Embedder;
}

const RRF_K = 60;

function matches(term: string, termSet: Set<string>): boolean {
  if (termSet.has(term)) return true;
  if (term.length < 6) return false;
  const prefix = term.slice(0, 5);
  for (const t of termSet) if (t.length >= 5 && t.startsWith(prefix)) return true;
  return false;
}

/**
 * Hybrid retrieval: cosine over embeddings + BM25 over FTS5, fused with reciprocal rank fusion.
 * Tenant and access filters are applied before ranking; chunks outside them can never be returned.
 */
export async function search(db: Db, input: SearchInput): Promise<SearchResult> {
  const qTerms = [...new Set(terms(input.query))];
  if (!qTerms.length) return { hits: [], relevant: false, confidence: 0 };

  const { chunks, df } = loadIndex(db, input.tenantId);
  const allowed = new Set<Access>(accessUpTo(input.clearance));
  const pool = chunks.filter((c) => allowed.has(c.access) && c.model === input.embedder.model);
  if (!pool.length) return { hits: [], relevant: false, confidence: 0 };
  const byId = new Map(pool.map((c) => [c.id, c]));

  const { vectors } = await input.embedder.embed([input.query]);
  const qvec = vectors[0]!;
  const cos = new Map<string, number>();
  const vecRank = pool
    .map((c) => ({ id: c.id, s: cosine(qvec, c.embedding) }))
    .sort((a, b) => b.s - a.s)
    .slice(0, 30);
  vecRank.forEach((r) => cos.set(r.id, r.s));

  const ftsTerms = [...words(input.query).filter((w) => qTerms.includes(terms(w)[0] ?? '')), ...qTerms.flatMap(alternatesOf)];
  let bm25: string[] = [];
  if (ftsTerms.length) {
    const match = [...new Set(ftsTerms)].map((w) => `"${w}"`).join(' OR ');
    bm25 = all(
      db,
      `SELECT chunk_id FROM chunks_fts WHERE chunks_fts MATCH ? AND tenant_id = ? ORDER BY bm25(chunks_fts, 1.0, 2.0) LIMIT 30`,
      match, input.tenantId,
    ).map((r) => r.chunk_id as string).filter((cid) => byId.has(cid));
  }

  const fused = new Map<string, number>();
  vecRank.forEach((r, i) => fused.set(r.id, (fused.get(r.id) ?? 0) + 1 / (RRF_K + i + 1)));
  bm25.forEach((cid, i) => fused.set(cid, (fused.get(cid) ?? 0) + 1 / (RRF_K + i + 1)));

  const n = chunks.length;
  const idf = (t: string) => Math.log(1 + (n + 1) / ((df.get(t) ?? 0) + 0.5));
  const total = qTerms.reduce((s, t) => s + idf(t), 0);
  const coverageOf = (termSet: Set<string>) =>
    qTerms.reduce((s, t) => s + (matches(t, termSet) || alternatesOf(t).some((a) => termSet.has(a)) ? idf(t) : 0), 0) / total;

  const maxFused = Math.max(...fused.values());
  const rankValue = (r: { score: number; coverage: number }) => r.coverage * 0.7 + (r.score / maxFused) * 0.3;
  const ranked = [...fused.entries()]
    .map(([cid, score]) => {
      const c = byId.get(cid)!;
      return { cid, score, cosine: cos.get(cid) ?? cosine(qvec, c.embedding), coverage: coverageOf(c.termSet) };
    })
    // Coverage (does the chunk contain what was asked?) leads; the fused rank score breaks ties between similar chunks.
    .sort((a, b) => rankValue(b) - rankValue(a))
    .slice(0, input.topK);
  if (!ranked.length) return { hits: [], relevant: false, confidence: 0 };

  const rows = new Map(
    all(
      db,
      `SELECT c.id, c.document_id, c.heading, c.page, c.text, c.tokens, d.title FROM chunks c JOIN documents d ON d.id = c.document_id
       WHERE c.tenant_id = ? AND c.id IN (${ranked.map(() => '?').join(',')})`,
      input.tenantId, ...ranked.map((r) => r.cid),
    ).map((r) => [r.id as string, r]),
  );
  const hits: Hit[] = ranked.flatMap((r) => {
    const row = rows.get(r.cid);
    return row
      ? [{ chunkId: r.cid, documentId: row.document_id, title: row.title, heading: row.heading, page: row.page, text: row.text, tokens: row.tokens, score: r.score, cosine: r.cosine, coverage: r.coverage }]
      : [];
  });

  const best = Math.max(...hits.map((h) => h.coverage));
  return { hits, relevant: best >= input.minCoverage, confidence: Math.round(best * 100) / 100 };
}

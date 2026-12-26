import { all, get, id, run, tx, type Db, type Row } from '../db.ts';
import { sha256 } from '../security.ts';
import { getSettings } from '../settings.ts';
import { chunkBlocks } from './chunk.ts';
import { blobToVec, embedderFor, vecToBlob, type Embedder } from './embed.ts';
import { looksLikeInjection } from './guard.ts';
import { mimeFor, parseDocument, ParseError } from './parse.ts';
import { terms } from './text.ts';

export type Access = 'public' | 'staff' | 'private';
export const ACCESS_LEVELS: Access[] = ['public', 'staff', 'private'];
export const accessUpTo = (clearance: Access): Access[] => ACCESS_LEVELS.slice(0, ACCESS_LEVELS.indexOf(clearance) + 1);

export interface IngestInput {
  tenantId: string;
  filename: string;
  data: Buffer;
  title?: string;
  access: Access;
  actor?: string;
  /** Replace the content of an existing document (new version). */
  documentId?: string;
}

export interface IngestDeps {
  embedder?: Embedder;
  onUsage?: (kind: 'embed', provider: string, model: string, tokens: number) => void;
}

// Bumped on every index change so the in-memory vector cache can be invalidated.
const indexVersion = new Map<string, number>();
export const touchIndex = (tenantId: string): void => void indexVersion.set(tenantId, (indexVersion.get(tenantId) ?? 0) + 1);
export const indexVersionOf = (tenantId: string): number => indexVersion.get(tenantId) ?? 0;

export class IngestError extends Error {}

/**
 * Parse, chunk, embed and atomically swap a document's chunks. For an update, a failure leaves the
 * previous version fully searchable and reports the error to the caller.
 */
export async function ingestDocument(db: Db, input: IngestInput, deps: IngestDeps = {}): Promise<Row> {
  const settings = getSettings(db, input.tenantId);
  const embedder = deps.embedder ?? embedderFor(settings.ai.embeddings);
  const existing = input.documentId ? get(db, 'SELECT * FROM documents WHERE id = ? AND tenant_id = ?', input.documentId, input.tenantId) : undefined;
  if (input.documentId && !existing) throw new IngestError('Document not found');

  const docId = existing?.id ?? id();
  const title = (input.title?.trim() || existing?.title || input.filename.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ')).slice(0, 160);
  let mime: string;
  try {
    mime = mimeFor(input.filename);
  } catch (err) {
    throw new IngestError((err as Error).message);
  }

  if (!existing) {
    run(
      db,
      `INSERT INTO documents (id, tenant_id, title, filename, mime, size, sha256, access, status, created_by) VALUES (?,?,?,?,?,?,?,?,'processing',?)`,
      docId, input.tenantId, title, input.filename.slice(0, 200), mime, input.data.length, sha256(input.data), input.access, input.actor ?? null,
    );
  } else {
    run(db, `UPDATE documents SET status = 'processing', updated_at = datetime('now') WHERE id = ?`, docId);
  }

  try {
    const blocks = await parseDocument(input.data, input.filename);
    const drafts = chunkBlocks(blocks);
    if (!drafts.length) throw new ParseError('The document produced no indexable text');
    const { vectors, tokens } = await embedder.embed(drafts.map((d) => (d.heading ? `${d.heading}\n${d.text}` : d.text)));
    if (vectors.length !== drafts.length) throw new Error('Embedding provider returned a wrong number of vectors');
    deps.onUsage?.('embed', embedder.provider, embedder.model, tokens);

    tx(db, () => {
      removeChunks(db, docId);
      const insert = db.prepare(
        'INSERT INTO chunks (id, tenant_id, document_id, ord, heading, page, text, tokens, suspicious, embed_model, embedding) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      );
      const fts = db.prepare('INSERT INTO chunks_fts (text, heading, chunk_id, tenant_id) VALUES (?,?,?,?)');
      drafts.forEach((d, i) => {
        const chunkId = id();
        insert.run(chunkId, input.tenantId, docId, i, d.heading, d.page, d.text, d.tokens, looksLikeInjection(d.text) ? 1 : 0, embedder.model, vecToBlob(vectors[i]!));
        fts.run(d.text, d.heading ?? '', chunkId, input.tenantId);
      });
      db.prepare('DELETE FROM document_blobs WHERE document_id = ?').run(docId);
      db.prepare('INSERT INTO document_blobs (document_id, data) VALUES (?, ?)').run(docId, input.data);
      db.prepare(
        `UPDATE documents SET status='indexed', error=NULL, chunk_count=?, size=?, sha256=?, filename=?, mime=?, title=?, access=?,
         version = version + ?, updated_at = datetime('now') WHERE id = ?`,
      ).run(drafts.length, input.data.length, sha256(input.data), input.filename.slice(0, 200), mime, title, input.access, existing ? 1 : 0, docId);
    });
    touchIndex(input.tenantId);
  } catch (err) {
    const message = err instanceof ParseError || err instanceof IngestError ? err.message : `Indexing failed: ${(err as Error).message}`;
    if (existing) {
      run(db, `UPDATE documents SET status='indexed', error=?, updated_at = datetime('now') WHERE id = ?`, `Update rejected, previous version still served: ${message}`, docId);
    } else {
      run(db, `UPDATE documents SET status='failed', error=?, updated_at = datetime('now') WHERE id = ?`, message, docId);
    }
    throw new IngestError(message);
  }
  return get(db, 'SELECT * FROM documents WHERE id = ?', docId)!;
}

function removeChunks(db: Db, docId: string): void {
  db.prepare('DELETE FROM chunks_fts WHERE chunk_id IN (SELECT id FROM chunks WHERE document_id = ?)').run(docId);
  db.prepare('DELETE FROM chunks WHERE document_id = ?').run(docId);
}

/** Hard delete: document, original file, chunks and full-text rows. */
export function deleteDocument(db: Db, tenantId: string, docId: string): boolean {
  const doc = get(db, 'SELECT id FROM documents WHERE id = ? AND tenant_id = ?', docId, tenantId);
  if (!doc) return false;
  tx(db, () => {
    removeChunks(db, docId);
    db.prepare('DELETE FROM documents WHERE id = ?').run(docId);
  });
  touchIndex(tenantId);
  return true;
}

/** Re-embed every document of a tenant with the currently configured embedder (after changing providers). */
export async function reindexTenant(db: Db, tenantId: string, deps: IngestDeps = {}): Promise<{ ok: number; failed: number }> {
  let ok = 0;
  let failed = 0;
  for (const d of all(db, `SELECT d.id, d.filename, d.title, d.access, b.data FROM documents d JOIN document_blobs b ON b.document_id = d.id WHERE d.tenant_id = ?`, tenantId)) {
    try {
      await ingestDocument(db, { tenantId, filename: d.filename, data: Buffer.from(d.data), title: d.title, access: d.access, documentId: d.id }, deps);
      run(db, 'UPDATE documents SET version = version - 1 WHERE id = ?', d.id);
      ok++;
    } catch {
      failed++;
    }
  }
  return { ok, failed };
}

// --- vector cache ---------------------------------------------------------------------------------

export interface CachedChunk {
  id: string;
  documentId: string;
  access: Access;
  embedding: Float32Array;
  model: string;
  termSet: Set<string>;
}
export interface TenantIndex {
  chunks: CachedChunk[];
  /** Number of chunks containing each stemmed term. */
  df: Map<string, number>;
}
const cache = new Map<string, { version: number; index: TenantIndex }>();

export function loadIndex(db: Db, tenantId: string): TenantIndex {
  const version = indexVersionOf(tenantId);
  const hit = cache.get(tenantId);
  if (hit && hit.version === version) return hit.index;
  const chunks = all(
    db,
    `SELECT c.id, c.document_id, c.text, c.heading, c.embedding, c.embed_model, d.access
     FROM chunks c JOIN documents d ON d.id = c.document_id WHERE c.tenant_id = ? AND d.status = 'indexed' AND c.suspicious = 0`,
    tenantId,
  ).map((r) => ({
    id: r.id as string,
    documentId: r.document_id as string,
    access: r.access as Access,
    embedding: blobToVec(r.embedding),
    model: r.embed_model as string,
    termSet: new Set(terms(`${r.heading ?? ''} ${r.text}`)),
  }));
  const df = new Map<string, number>();
  for (const c of chunks) for (const t of c.termSet) df.set(t, (df.get(t) ?? 0) + 1);
  const index = { chunks, df };
  cache.set(tenantId, { version, index });
  return index;
}

export async function loadSampleKnowledgeIfEmpty(db: Db, tenantId: string, actor: string): Promise<number> {
  if (get(db, 'SELECT 1 FROM documents WHERE tenant_id = ? LIMIT 1', tenantId)) throw new IngestError('This workspace already has documents');
  const { loadSampleKnowledge } = await import('../tenants.ts');
  return loadSampleKnowledge(db, tenantId, actor);
}

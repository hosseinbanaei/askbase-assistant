import type { Block } from './parse.ts';
import { estimateTokens, splitSentences } from './text.ts';

export interface ChunkDraft {
  text: string;
  heading: string | null;
  page: number | null;
  tokens: number;
}

export interface ChunkOptions {
  /** Soft target size in characters. */
  target: number;
  /** Hard cap in characters; oversized paragraphs are split on sentences. */
  max: number;
  /** Characters of trailing context repeated at the start of the next chunk (same section only). */
  overlap: number;
}

export const DEFAULT_CHUNKING: ChunkOptions = { target: 700, max: 1100, overlap: 120 };

/**
 * Structure-aware chunking: a heading starts a new chunk, paragraphs are packed up to the target size,
 * and the heading path ("Returns > Exceptions") is kept as metadata for citations.
 */
export function chunkBlocks(blocks: Block[], opts: ChunkOptions = DEFAULT_CHUNKING): ChunkDraft[] {
  const out: ChunkDraft[] = [];
  const path: string[] = [];
  let buf: string[] = [];
  let bufLen = 0;
  let page: number | null = null;
  let heading: string | null = null;

  const flush = () => {
    const text = buf.join('\n').trim();
    if (text) out.push({ text, heading, page, tokens: estimateTokens(text) });
    const tail = text.length > opts.overlap ? text.slice(-opts.overlap).replace(/^\S*\s/, '') : '';
    buf = tail ? [tail] : [];
    bufLen = tail.length;
    page = null;
  };

  const push = (text: string, p: number | undefined) => {
    if (bufLen + text.length > opts.target && bufLen > 0) flush();
    if (page === null && p !== undefined) page = p;
    buf.push(text);
    bufLen += text.length + 1;
  };

  for (const block of blocks) {
    if (block.kind === 'heading') {
      // A new section never inherits overlap from the previous one.
      const text = buf.join('\n').trim();
      if (text) out.push({ text, heading, page, tokens: estimateTokens(text) });
      buf = [];
      bufLen = 0;
      page = null;
      const level = block.level ?? 1;
      path.length = Math.min(path.length, level - 1);
      path[level - 1] = block.text;
      heading = path.filter(Boolean).join(' > ');
      continue;
    }
    if (block.text.length <= opts.max) {
      push(block.text, block.page);
    } else {
      let piece = '';
      for (const s of splitSentences(block.text)) {
        for (const part of s.length > opts.max ? s.match(new RegExp(`.{1,${opts.max}}`, 'gs')) ?? [] : [s]) {
          if (piece && piece.length + part.length > opts.target) { push(piece, block.page); piece = ''; }
          piece += (piece ? ' ' : '') + part;
        }
      }
      if (piece) push(piece, block.page);
    }
  }
  const last = buf.join('\n').trim();
  // Drop a final chunk that is nothing but overlap from the previous one.
  if (last && !(out.length && out[out.length - 1]!.text.endsWith(last))) out.push({ text: last, heading, page, tokens: estimateTokens(last) });
  return out;
}

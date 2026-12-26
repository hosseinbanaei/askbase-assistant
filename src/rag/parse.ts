import { unzipSync } from 'fflate';
import { extractText, getDocumentProxy } from 'unpdf';

export interface Block {
  kind: 'heading' | 'text';
  level?: number;
  text: string;
  page?: number;
}

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_XML_BYTES = 20 * 1024 * 1024;
const MAX_PDF_PAGES = 300;

export class ParseError extends Error {}

const EXTENSIONS: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.csv': 'text/csv',
};

export const SUPPORTED_EXTENSIONS = Object.keys(EXTENSIONS);

export function mimeFor(filename: string): string {
  const ext = filename.toLowerCase().match(/\.[a-z0-9]+$/)?.[0] ?? '';
  const mime = EXTENSIONS[ext];
  if (!mime) throw new ParseError(`Unsupported file type "${ext || 'none'}". Supported: ${SUPPORTED_EXTENSIONS.join(', ')}`);
  return mime;
}

/** Validate size and content signature, then extract structured blocks. The file is never executed or rendered. */
export async function parseDocument(data: Buffer, filename: string): Promise<Block[]> {
  if (!data.length) throw new ParseError('The file is empty');
  if (data.length > MAX_UPLOAD_BYTES) throw new ParseError('The file is larger than 10 MB');
  const mime = mimeFor(filename);
  let blocks: Block[];
  if (mime === 'application/pdf') {
    if (data.subarray(0, 5).toString('latin1') !== '%PDF-') throw new ParseError('The file is not a valid PDF');
    blocks = await parsePdf(data);
  } else if (mime.includes('wordprocessingml')) {
    if (data[0] !== 0x50 || data[1] !== 0x4b) throw new ParseError('The file is not a valid DOCX');
    blocks = parseDocx(data);
  } else {
    if (data.includes(0)) throw new ParseError('The file looks binary, not text');
    const text = data.toString('utf8');
    blocks = mime === 'text/markdown' ? parseMarkdown(text) : mime === 'text/html' ? parseHtml(text) : mime === 'text/csv' ? parseCsv(text) : parsePlain(text);
  }
  blocks = blocks.filter((b) => b.text.trim());
  if (!blocks.some((b) => b.kind === 'text')) throw new ParseError('No extractable text found (scanned or image-only documents are not supported)');
  return blocks;
}

function paragraphs(text: string): string[] {
  return text.replace(/\r\n?/g, '\n').split(/\n{2,}/).map((p) => p.replace(/\s*\n\s*/g, ' ').trim()).filter(Boolean);
}

export function parsePlain(text: string): Block[] {
  return paragraphs(text).map((p) => ({ kind: 'text' as const, text: p }));
}

export function parseMarkdown(text: string): Block[] {
  const blocks: Block[] = [];
  let buf: string[] = [];
  const flush = () => {
    for (const p of paragraphs(buf.join('\n'))) blocks.push({ kind: 'text', text: p.replace(/[*_`]{1,3}/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1') });
    buf = [];
  };
  let inFence = false;
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (/^\s*```/.test(line)) { inFence = !inFence; continue; }
    const h = !inFence && /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
    if (h) {
      flush();
      blocks.push({ kind: 'heading', level: h[1]!.length, text: h[2]! });
    } else {
      buf.push(line.replace(/^\s*[-*+]\s+/, '- '));
      if (!line.trim()) buf.push('');
    }
  }
  flush();
  return blocks;
}

const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' };
const decodeEntities = (s: string) => s.replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (m) => ENTITIES[m] ?? m);

export function parseHtml(html: string): Block[] {
  const stripped = html.replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ');
  const blocks: Block[] = [];
  const re = /<(h[1-6]|p|li|td|th|div|br)\b[^>]*>([\s\S]*?)(?=<(?:h[1-6]|p|li|td|th|div)\b|$)/gi;
  for (const m of stripped.matchAll(re)) {
    const tag = m[1]!.toLowerCase();
    const text = decodeEntities((m[2] ?? '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    if (!text) continue;
    blocks.push(tag[0] === 'h' && tag.length === 2 ? { kind: 'heading', level: Number(tag[1]), text } : { kind: 'text', text });
  }
  return blocks;
}

export function parseCsv(text: string): Block[] {
  const rows = text.replace(/\r\n?/g, '\n').split('\n').filter((r) => r.trim());
  const header = rows[0]?.split(',').map((c) => c.trim()) ?? [];
  return rows.slice(1).map((r) => ({
    kind: 'text' as const,
    text: r.split(',').map((c, i) => `${header[i] ?? `col${i + 1}`}: ${c.trim()}`).join('; '),
  }));
}

export function parseDocx(data: Buffer): Block[] {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(data, { filter: (f) => f.name === 'word/document.xml' && f.originalSize <= MAX_XML_BYTES });
  } catch {
    throw new ParseError('The DOCX archive is corrupt');
  }
  const xml = files['word/document.xml'];
  if (!xml) throw new ParseError('The DOCX has no readable document body');
  const doc = Buffer.from(xml).toString('utf8');
  const blocks: Block[] = [];
  for (const para of doc.matchAll(/<w:p[ >][\s\S]*?<\/w:p>/g)) {
    const p = para[0];
    const text = decodeEntities(
      [...p.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\/>/g)].map((m) => (m[1] === undefined ? '\t' : m[1])).join(''),
    ).trim();
    if (!text) continue;
    const style = /<w:pStyle w:val="([^"]+)"/.exec(p)?.[1] ?? '';
    const level = /^(?:Heading|Title)(\d)?$/i.exec(style);
    blocks.push(level ? { kind: 'heading', level: Number(level[1] ?? 1), text } : { kind: 'text', text });
  }
  return blocks;
}

async function parsePdf(data: Buffer): Promise<Block[]> {
  let pages: string[];
  try {
    const pdf = await getDocumentProxy(new Uint8Array(data));
    if (pdf.numPages > MAX_PDF_PAGES) throw new ParseError(`The PDF has more than ${MAX_PDF_PAGES} pages`);
    pages = (await extractText(pdf, { mergePages: false })).text;
  } catch (err) {
    if (err instanceof ParseError) throw err;
    throw new ParseError('The PDF could not be read (corrupt or encrypted)');
  }
  const blocks: Block[] = [];
  pages.forEach((text, i) => {
    for (const p of paragraphs(text)) blocks.push({ kind: 'text', text: p, page: i + 1 });
  });
  return blocks;
}

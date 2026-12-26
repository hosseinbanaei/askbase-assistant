const STOP = new Set(
  ('a an and are as at be but by can could do does did for from has have had how i if in into is it its me my no not of on or our so that the their them then there these they this to up us was we were what when where which who why will with would you your about any also than too very just should shall may might must been being am long much many take takes tell get need use find').split(' '),
);

/** Light English stemmer: enough to match plurals and common verb forms. Not linguistically complete. */
export function stem(w: string): string {
  if (w.length <= 3 || !/^[a-z]+$/.test(w)) return w;
  if (w.endsWith('ies') && w.length > 4) return w.slice(0, -3) + 'y';
  for (const suf of ['ing', 'edly', 'ed', 'ly', 'es', 's']) {
    if (w.endsWith(suf) && w.length - suf.length >= 3) {
      if (suf === 's' && w.endsWith('ss')) return w;
      return w.slice(0, -suf.length);
    }
  }
  return w;
}

export function words(text: string): string[] {
  return text.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** Stemmed content terms (stop words removed). */
export function terms(text: string): string[] {
  return words(text).filter((w) => !STOP.has(w) && (w.length > 1 || /\d/.test(w))).map(stem);
}

export const estimateTokens = (text: string): number => Math.ceil(text.length / 4);

export function splitSentences(text: string): string[] {
  return text
    .replace(/\s+/g, ' ')
    .split(/(?<=[.!?])\s+(?=[A-Z0-9"'(\[])/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Small, domain-neutral set of query-side alternates, so "heavy" can match a document that says "weighs".
 * Keys and values are stemmed terms. Real semantic matching needs a neural embedder (see ai.embeddings).
 */
const ALTERNATES: Record<string, string[]> = {
  heavy: ['weigh', 'weight', 'kg'],
  phone: ['call', 'tel', 'telephone'],
  cost: ['price', 'eur', 'fee'],
  price: ['cost', 'eur', 'fee'],
  cheap: ['price', 'discount'],
  hour: ['open', 'close'],
  open: ['hour'],
  refund: ['money', 'reimburse'],
  broken: ['defect', 'damage'],
  defective: ['defect', 'damage'],
  delivery: ['ship', 'dispatch'],
  ship: ['deliver', 'dispatch'],
  email: ['mail'],
  contact: ['email', 'call', 'support'],
};

export const alternatesOf = (term: string): string[] => ALTERNATES[term] ?? [];

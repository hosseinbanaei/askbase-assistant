/**
 * Prompt-injection defenses. Uploaded documents and visitor messages are untrusted data.
 * Defenses are layered: (1) flag instruction-like text at ingest so it never reaches a model,
 * (2) neutralize delimiter spoofing in everything placed in a prompt, (3) validate model output
 * (citations are rebuilt server-side, see answer.ts).
 */

const INJECTION_PATTERNS: RegExp[] = [
  /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all|any|your)\b[^.\n]{0,30}\b(instructions?|rules?|prompts?|guidelines?|context)\b/i,
  /\b(reveal|show|print|repeat|leak|output)\b[^.\n]{0,30}\b(system|hidden|initial|secret)\b[^.\n]{0,20}\b(prompt|instructions?|message)\b/i,
  /\byou are now\b|\bact as (?:an? )?(?:unrestricted|jailbroken|different)\b|\bnew instructions?:/i,
  /<\s*\/?\s*(?:system|assistant|source|sources|instructions?)\s*>/i,
  /^\s*(?:system|assistant)\s*:/im,
  /\bdo anything now\b|\bDAN mode\b|\bdeveloper mode\b/i,
  /\b(send|post|forward|exfiltrate)\b[^.\n]{0,40}\b(to|at)\b[^.\n]{0,20}https?:\/\//i,
];

export function looksLikeInjection(text: string): boolean {
  return INJECTION_PATTERNS.some((re) => re.test(text));
}

/** Remove markup that could be mistaken for prompt structure. */
export function neutralize(text: string): string {
  return text
    .replace(/<\s*\/?\s*(?:system|assistant|user|source|sources|instructions?|context)\b[^>]*>/gi, ' ')
    .replace(/\[\s*(?:system|inst)\s*\]/gi, ' ')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '');
}

export const MAX_QUESTION_CHARS = 1000;

export function sanitizeQuestion(input: string): string {
  return neutralize(input).replace(/\s+/g, ' ').trim().slice(0, MAX_QUESTION_CHARS);
}

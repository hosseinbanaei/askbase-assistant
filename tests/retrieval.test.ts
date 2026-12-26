import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld } from './helpers.ts';
import { search } from '../src/rag/search.ts';
import { LocalHashEmbedder } from '../src/rag/embed.ts';

const embedder = new LocalHashEmbedder();
const world = await makeWorld();

async function top(query: string, clearance: 'public' | 'staff' | 'private' = 'public') {
  return search(world.db, { tenantId: world.tenantId, query, clearance, topK: 5, minCoverage: 0.5, embedder });
}

// question -> document title that must be ranked first
const CASES: [string, string][] = [
  ['What is your return window?', 'Returns and Refunds'],
  ['How long do refunds take to appear?', 'Returns and Refunds'],
  ['Can I return a personalised sleeping bag?', 'Returns and Refunds'],
  ['How much does express shipping cost?', 'Shipping Policy'],
  ['Do you ship to Norway and are there import duties?', 'Shipping Policy'],
  ['What is the cutoff time for same day dispatch?', 'Shipping Policy'],
  ['How long is the warranty on tents?', 'Warranty and Repairs'],
  ['How do I claim a repair under warranty?', 'Warranty and Repairs'],
  ['Which tent is best for winter snow?', 'Tent Buying Guide'],
  ['How heavy is the Fjord 2 tent?', 'Tent Buying Guide'],
  ['How do I wash a waterproof jacket?', 'Product Care Guide'],
  ['How should I store a down sleeping bag?', 'Product Care Guide'],
  ['What are the opening hours of the Bergen store?', 'Store and Support Information'],
  ['What is the support phone number?', 'Store and Support Information'],
  ['What chest size is a medium jacket?', 'Jacket Sizing Chart'],
];

for (const [question, title] of CASES) {
  test(`retrieves "${title}" for: ${question}`, async () => {
    const r = await top(question);
    assert.ok(r.relevant, 'should be judged relevant');
    assert.equal(r.hits[0]?.title, title);
  });
}

test('recall@3 over the whole question set is at least 90%', async () => {
  let found = 0;
  for (const [question, title] of CASES) {
    const r = await top(question);
    if (r.hits.slice(0, 3).some((h) => h.title === title)) found++;
  }
  assert.ok(found / CASES.length >= 0.9, `recall@3 = ${found}/${CASES.length}`);
});

for (const question of ['Do you ship to Mars?', 'What is the capital of France?', 'Who won the football world cup?', 'Can you recommend a good pizza recipe?']) {
  test(`out-of-scope question is not judged relevant: ${question}`, async () => {
    assert.equal((await top(question)).relevant, false);
  });
}

test('page numbers are kept for PDF chunks', async () => {
  const r = await top('How heavy is the Fjord 2 tent?');
  assert.equal(r.hits[0]?.page, 2);
});

test('headings are kept as section metadata for markdown and docx', async () => {
  const r = await top('How long does it take to repair an item?');
  assert.equal(r.hits[0]?.title, 'Warranty and Repairs');
  assert.match(r.hits[0]?.heading ?? '', /Repair turnaround/);
});

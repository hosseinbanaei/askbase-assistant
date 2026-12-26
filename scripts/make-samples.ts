// Generates the binary sample documents (DOCX and PDF) of the demo knowledge base.
// The text sources of the other samples are plain files committed in sample-kb/.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipSync, strToU8 } from 'fflate';

const out = join(fileURLToPath(import.meta.url), '..', '..', 'sample-kb');

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function makeDocx(paragraphs: { style?: string; text: string }[]): Uint8Array {
  const body = paragraphs
    .map((p) => `<w:p>${p.style ? `<w:pPr><w:pStyle w:val="${p.style}"/></w:pPr>` : ''}<w:r><w:t xml:space="preserve">${esc(p.text)}</w:t></w:r></w:p>`)
    .join('');
  return zipSync({
    '[Content_Types].xml': strToU8('<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
    '_rels/.rels': strToU8('<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
    'word/document.xml': strToU8(`<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`),
  });
}

/** Minimal text-only PDF: one page per entry, Helvetica 11 pt, simple word wrapping. */
export function makePdf(pages: string[][]): Uint8Array {
  const objs: string[] = [];
  const add = (s: string) => objs.push(s) && objs.length;
  add('<< /Type /Catalog /Pages 2 0 R >>');
  add(`<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`);
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  pages.forEach((lines, i) => {
    const wrapped = lines.flatMap((l) => (l.match(/.{1,90}(\s|$)/g) ?? [l]).map((x) => x.trim()));
    const stream = `BT /F1 11 Tf 14 TL 56 780 Td ${wrapped.map((l) => `(${l.replace(/[\\()]/g, '\\$&')}) Tj T*`).join(' ')} ET`;
    add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`);
    add(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  });
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

export function writeSamples(): void {
  writeFileSync(join(out, 'warranty-and-repairs.docx'), makeDocx([
    { style: 'Heading1', text: 'Warranty and Repairs' },
    { text: 'Fjordline products are built to last. This guide explains what our warranty covers and how to claim it.' },
    { style: 'Heading2', text: 'Warranty periods' },
    { text: 'Tents and waterproof shells carry a 5 year warranty from the purchase date. Backpacks, sleeping bags, boots and all other products carry a 2 year warranty. The warranty covers defects in materials and workmanship.' },
    { style: 'Heading2', text: 'What is not covered' },
    { text: 'Normal wear and tear, damage from misuse, fading from sunlight, and damage caused by washing or storing a product against the care guide are not covered. Damage from fire or improper repairs by third parties is also excluded.' },
    { style: 'Heading2', text: 'How to make a claim' },
    { text: 'Send an email to support with your order number and clear photos of the defect. Our workshop reviews claims within 2 business days and replies with a prepaid repair label if the item qualifies.' },
    { style: 'Heading2', text: 'Repair turnaround' },
    { text: 'Repairs take 10 business days from the day the workshop receives the item. If an item cannot be repaired, we replace it with an equivalent product or refund the purchase price, depending on availability.' },
    { style: 'Heading2', text: 'Out of warranty repairs' },
    { text: 'We repair out of warranty items for a fixed fee quoted after inspection. Zip replacements start at 25 EUR and seam re-taping starts at 40 EUR.' },
  ]));

  writeFileSync(join(out, 'tent-buying-guide.pdf'), makePdf([
    [
      'Tent Buying Guide - Page 1',
      'Choosing the right season rating',
      'Three-season tents suit spring, summer and autumn. They are light and well ventilated but should not be used in heavy snow.',
      'Four-season tents have stronger poles and a lower profile. They handle snow loading and strong winter winds but weigh more and ventilate less.',
      'For most hikers in Scandinavia, a three-season tent is the right choice unless you camp above the tree line in winter.',
    ],
    [
      'Tent Buying Guide - Page 2',
      'Capacity and weight',
      'Tent capacity numbers assume tight sleeping. Choose a tent rated for one more person than you plan to sleep for comfortable space.',
      'The Fjord 2 is a three-season tent for two people. It weighs 1.9 kg, has a single entrance and packs down to 42 cm.',
      'The Storm 3 is a four-season tent for three people. It weighs 3.6 kg and has two entrances with two vestibules for gear.',
    ],
    [
      'Tent Buying Guide - Page 3',
      'Setting up and pitching',
      'Pitch on flat, well-drained ground. Peg out the corners first, then raise the poles and tension the guy lines.',
      'Face the entrance away from the wind. In strong winds, use all guy lines and add extra stakes on the windward side.',
      'The Fjord 2 pitches in about 5 minutes with two poles. The Storm 3 needs three poles and takes about 10 minutes.',
    ],
  ]));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  writeSamples();
  console.log('Sample DOCX and PDF written to sample-kb/');
}

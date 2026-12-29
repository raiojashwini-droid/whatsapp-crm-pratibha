/** A minimal one-page A4 PDF of text lines. Built by hand to avoid a PDF dependency. */

export interface PdfLine {
  text: string;
  bold?: boolean;
  size?: number;
  /** Extra space above, in points. */
  gap?: number;
}

// Helvetica only covers Latin characters; anything else prints as "?".
const clean = (text: string) =>
  text.replace(/\s+/g, ' ').replace(/[^\x20-\x7e\xa0-\xff]/g, '?');
const escape = (text: string) => text.replace(/[\\()]/g, (c) => `\\${c}`);

function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    const next = line ? `${line} ${word}` : word;
    if (next.length > width && line) {
      lines.push(line);
      line = word;
    } else {
      line = next;
    }
  }
  lines.push(line);
  return lines;
}

export function renderPdf(lines: PdfLine[]): Buffer {
  let y = 800;
  const ops: string[] = [];
  for (const { text, bold, size = 10, gap = 0 } of lines) {
    y -= gap;
    for (const part of wrap(clean(text), Math.floor(495 / (size * 0.52)))) {
      y -= size * 1.45;
      ops.push(`BT /${bold ? 'F2' : 'F1'} ${size} Tf 50 ${y.toFixed(1)} Td (${escape(part)}) Tj ET`);
    }
  }
  const stream = ops.join('\n');
  const font = (name: string) =>
    `<< /Type /Font /Subtype /Type1 /BaseFont /${name} /Encoding /WinAnsiEncoding >>`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>',
    font('Helvetica'),
    font('Helvetica-Bold'),
    `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`,
  ];
  let body = '%PDF-1.4\n';
  const offsets = objects.map((object, i) => {
    const at = Buffer.byteLength(body, 'latin1');
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return at;
  });
  const xref = Buffer.byteLength(body, 'latin1');
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  body += offsets.map((at) => `${String(at).padStart(10, '0')} 00000 n \n`).join('');
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

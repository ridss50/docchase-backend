/** Minimal RFC 4180 reader: quotes, escaped quotes, CRLF, and comma or semicolon separators. */
export const parseCsv = (input: string): string[][] => {
  const text = input.replace(/^\uFEFF/, '');
  const firstLine = text.split(/\r?\n/, 1)[0] ?? '';
  const sep = !firstLine.includes(',') && firstLine.includes(';') ? ';' : ',';
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"' && cell === '') quoted = true;
    else if (c === sep) { row.push(cell); cell = ''; } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((v) => v.trim() !== ''));
};

/** A leading =, +, -, @, tab or CR makes spreadsheets evaluate the cell, so text is prefixed with an apostrophe. */
export const neutralizeFormula = (v: string): string => (/^[=+\-@\t\r]/.test(v) ? `'${v}` : v);
export const toCsv = (rows: readonly (readonly (string | number | null | undefined)[])[]): string =>
  '\uFEFF' + rows.map((r) => r.map((v) => {
    if (v === null || v === undefined) return '';
    if (typeof v === 'number') return String(v);
    const s = neutralizeFormula(v);
    return /[",\r\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }).join(',')).join('\r\n');

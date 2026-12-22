import { contentDisposition } from '../../src/common/utils/http';
import { parseCsv, toCsv } from '../../src/common/utils/csv';
import { comparePeriods, detectPeriods, detectType, overallStatus } from '../../src/modules/documents/document-text';
import { detectFormat } from '../../src/storage/file-inspector';

describe('csv', () => {
  it('reads quotes, embedded commas, CRLF and a BOM', () => expect(parseCsv('\uFEFFa,b\r\n"x, ""y""",2\r\n\r\n')).toEqual([['a', 'b'], ['x, "y"', '2']]));
  it('neutralizes spreadsheet formulas', () => expect(toCsv([['=1+1', '@cmd', -5, 'ok']])).toBe("\uFEFF'=1+1,'@cmd,-5,ok"));
});
describe('file signatures', () => {
  it('uses content, not names', () => {
    expect(detectFormat(Buffer.from('%PDF-1.7 ...'))).toBe('pdf');
    expect(detectFormat(Buffer.from('MZ\0\0binary'))).toBeNull();
    expect(detectFormat(Buffer.from('<html><script>alert(1),</script>'))).toBeNull();
    expect(detectFormat(Buffer.from('date,amount\n2026-12-01,5'))).toBe('csv');
    expect(detectFormat(Buffer.from('PK\x03\x04random zip'))).toBeNull();
  });
});
describe('document intelligence', () => {
  it('warns with the expected wording for a wrong month', () => expect(comparePeriods(detectPeriods('Bank Statement\nStatement period: November 2026'), '2026-12-01', '2026-12-31')).toMatchObject({ status: 'warning', message: 'The uploaded document appears to belong to November 2026. December 2026 was requested.' }));
  it('accepts a match and reads several date styles', () => { expect(comparePeriods(detectPeriods('from 31/12/2026'), '2026-12-01', '2026-12-31').status).toBe('passed'); expect(detectPeriods('Dec 5, 2026 and 2026-12-09 and 11/2026')).toEqual(['2026-12', '2026-11']); });
  it('ignores ambiguous dates', () => expect(detectPeriods('01/02/2026')).toEqual([]));
  it('classifies types and ranks statuses', () => { expect(detectType('CREDIT CARD STATEMENT')).toBe('Credit card statement'); expect(overallStatus(['passed', 'manual_review', 'warning'])).toBe('warning'); expect(overallStatus([])).toBe('passed'); });
});
it('builds safe download headers', () => expect(contentDisposition('attachment', 'a"\r\nX: 1é.pdf')).toBe(`attachment; filename="a_X: 1_.pdf"; filename*=UTF-8''a%22X%3A%201%C3%A9.pdf`));

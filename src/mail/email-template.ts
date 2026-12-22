/**
 * Renders DocChase emails: a white, 600px, table-based layout that survives the common email clients, with inline
 * styles only. Every dynamic value is escaped, and organization text (templates, names, signatures) is only ever
 * treated as text, never as HTML. Each message gets an equivalent plain-text version.
 */
export interface MailContent {
  subject: string;
  /** Text from the (possibly customized) template. Paragraphs, "• " checklists and the secure link on its own line. */
  body: string;
  link?: string | undefined;
  linkLabel?: string;
  brandColor: string;
  organizationName: string;
  signature?: string;
  /** Inline logo bytes. Embedded only by the Mailpit provider; otherwise the organization name is shown. */
  logo?: Buffer | null;
  /** Key facts shown as a highlighted block just before the button, such as the due date. */
  facts?: { label: string; value: string }[];
  /** A short note shown after the button, such as when the secure link expires. */
  notice?: string;
  /** How to reach the organization, shown in the footer. */
  contact?: { email?: string | null; phone?: string | null; website?: string | null };
  /** Shown in the footer when configured (MAIL_REPLY_TO). */
  support?: string | null;
}

const DEFAULT_COLOR = '#4F46E5';
const TEXT = '#111827'; const MUTED = '#4B5563'; const BORDER = '#E5E7EB';
const FONT = "-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

export const escapeHtml = (s: string): string => s.replace(/[&<>"'`]/g, (c) => `&#${c.charCodeAt(0)};`);
/** Only absolute http(s) links reach an href; anything else is dropped. */
const safeUrl = (url: string | undefined): string | null => (url && /^https?:\/\/[^\s"'<>]+$/i.test(url) ? url : null);

/** Relative luminance contrast (WCAG). */
const contrast = (hex: string, other = '#FFFFFF'): number => {
  const lum = (h: string): number => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [a, b] = [lum(hex), lum(other)];
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
};
/** The organization's color, unless it is not a plain hex color or white text on it would be hard to read. */
export const accessibleColor = (color: string): string => (/^#[0-9a-f]{6}$/i.test(color) && contrast(color) >= 4.5 ? color : DEFAULT_COLOR);

const paragraph = (html: string): string => `<p style="margin:0 0 16px;font-size:15px;line-height:24px;color:${TEXT}">${html}</p>`;
const textHtml = (s: string): string => escapeHtml(s).replace(/\n/g, '<br>');

const button = (url: string, label: string, color: string): string =>
  `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 24px"><tr><td style="border-radius:8px;background:${color}">`
  + `<a href="${escapeHtml(url)}" target="_blank" rel="noopener" style="display:inline-block;padding:13px 24px;font-family:${FONT};font-size:15px;font-weight:600;line-height:20px;color:#FFFFFF;text-decoration:none;border-radius:8px">${escapeHtml(label)}</a>`
  + '</td></tr></table>';

const checklist = (lines: string[]): string =>
  `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:0 0 20px;border:1px solid ${BORDER};border-radius:8px">${lines.map((l, i) =>
    `<tr><td style="padding:10px 14px;${i ? `border-top:1px solid ${BORDER};` : ''}font-size:14px;line-height:20px;color:${TEXT}">&#9633;&nbsp;&nbsp;${escapeHtml(l)}</td></tr>`).join('')}</table>`;

const factsBlock = (facts: { label: string; value: string }[]): string =>
  `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:0 0 20px;background:#F9FAFB;border-radius:8px">${facts.map((f) =>
    `<tr><td style="padding:10px 16px;font-size:14px;line-height:20px;color:${MUTED};width:40%">${escapeHtml(f.label)}</td><td style="padding:10px 16px;font-size:14px;line-height:20px;color:${TEXT};font-weight:600">${escapeHtml(f.value)}</td></tr>`).join('')}</table>`;

const noticeBlock = (text: string): string =>
  `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:0 0 20px"><tr><td style="padding:12px 14px;background:#FFFBEB;border-left:4px solid #B45309;border-radius:4px;font-size:13px;line-height:20px;color:#78350F">${textHtml(text)}</td></tr></table>`;

const footer = (m: MailContent): string => {
  const contact = [m.contact?.email, m.contact?.phone, m.contact?.website].filter((v): v is string => !!v?.trim()).map((v) => escapeHtml(v.trim()));
  return `<p style="margin:0 0 6px;font-size:13px;line-height:20px;color:${MUTED}"><strong style="color:${TEXT}">${escapeHtml(m.organizationName)}</strong>${contact.length ? `<br>${contact.join(' &middot; ')}` : ''}</p>`
    + (m.support ? `<p style="margin:0 0 6px;font-size:12px;line-height:18px;color:${MUTED}">Questions about DocChase? Contact ${escapeHtml(m.support)}</p>` : '')
    + `<p style="margin:0;font-size:12px;line-height:18px;color:${MUTED}">Powered by DocChase</p>`;
};

/** Paragraphs become text, "• " lines a checklist, and the secure link a button. The facts go before it, the notice after. */
export function renderHtml(m: MailContent): string {
  const color = accessibleColor(m.brandColor);
  const link = safeUrl(m.link);
  let placed = false;
  const extrasBefore = (): string => (m.facts?.length ? factsBlock(m.facts) : '');
  const extrasAfter = (): string => (m.notice ? noticeBlock(m.notice) : '');
  const blocks = m.body.split(/\n{2,}/).map((block) => {
    const b = block.trim();
    if (!b) return '';
    if (m.link && b === m.link) { placed = true; return link ? `${extrasBefore()}${button(link, m.linkLabel ?? 'Open secure portal', color)}${extrasAfter()}` : ''; }
    const lines = b.split('\n');
    if (lines.every((l) => l.startsWith('• '))) return checklist(lines.map((l) => l.slice(2)));
    return paragraph(textHtml(b));
  }).join('');
  const rest = placed ? '' : `${extrasBefore()}${link ? button(link, m.linkLabel ?? 'Open', color) : ''}${extrasAfter()}`;
  const header = m.logo
    ? `<img src="cid:logo" alt="${escapeHtml(m.organizationName)}" height="36" style="display:block;height:36px;max-width:220px;border:0">`
    : `<span style="font-size:18px;line-height:24px;font-weight:700;color:${TEXT}">${escapeHtml(m.organizationName)}</span>`;
  const signature = m.signature ? `<p style="margin:8px 0 0;font-size:14px;line-height:22px;color:${MUTED}">${textHtml(m.signature)}</p>` : '';
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light">'
    + `<title>${escapeHtml(m.subject)}</title></head>`
    + `<body style="margin:0;padding:0;background:#FFFFFF;font-family:${FONT};-webkit-text-size-adjust:100%">`
    + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#FFFFFF"><tr><td align="center" style="padding:24px 12px">`
    + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;font-family:${FONT}">`
    + `<tr><td style="padding:0 4px 20px;border-bottom:3px solid ${color}">${header}</td></tr>`
    + `<tr><td style="padding:28px 4px 8px">${blocks}${rest}${signature}</td></tr>`
    + `<tr><td style="padding:20px 4px 0;border-top:1px solid ${BORDER}">${footer(m)}</td></tr>`
    + '</table></td></tr></table></body></html>';
}

/** The plain-text alternative, with the same content in the same order. */
export function renderText(m: MailContent): string {
  const parts = m.body.split(/\n{2,}/).map((b) => b.trim()).filter(Boolean).flatMap((b) => {
    if (m.link && b === m.link) return [...(m.facts?.length ? [m.facts.map((f) => `${f.label}: ${f.value}`).join('\n')] : []), `${m.linkLabel ?? 'Open'}: ${m.link}`, ...(m.notice ? [m.notice] : [])];
    return [b];
  });
  if (!m.link || !m.body.includes(m.link)) {
    if (m.facts?.length) parts.push(m.facts.map((f) => `${f.label}: ${f.value}`).join('\n'));
    if (m.link) parts.push(`${m.linkLabel ?? 'Open'}: ${m.link}`);
    if (m.notice) parts.push(m.notice);
  }
  if (m.signature) parts.push(m.signature);
  const contact = [m.contact?.email, m.contact?.phone, m.contact?.website].filter((v): v is string => !!v?.trim());
  parts.push(['--', m.organizationName, ...(contact.length ? [contact.join(' | ')] : []), ...(m.support ? [`Questions about DocChase? Contact ${m.support}`] : []), 'Powered by DocChase'].join('\n'));
  return parts.join('\n\n');
}

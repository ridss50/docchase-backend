import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { createTransport, type Transporter } from 'nodemailer';
import { AppConfig } from '../config/app-config';

export interface MailContent { subject: string; body: string; link?: string | undefined; linkLabel?: string; brandColor: string; organizationName: string; signature?: string; logo?: Buffer | null }
const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Paragraphs become HTML, "• " lines become a list, and the secure link becomes a button. All values are escaped. */
export const renderHtml = (m: MailContent): string => {
  const blocks = m.body.split(/\n{2,}/).map((block) => {
    const b = block.trim();
    if (!b) return '';
    if (m.link && b === m.link) return `<p style="margin:24px 0"><a href="${escapeHtml(m.link)}" style="background:${m.brandColor};color:#ffffff;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:600;display:inline-block">${escapeHtml(m.linkLabel ?? 'Open secure portal')}</a></p>`;
    if (b.split('\n').every((l) => l.startsWith('• '))) return `<ul style="margin:0 0 16px;padding-left:20px">${b.split('\n').map((l) => `<li style="margin:4px 0">${escapeHtml(l.slice(2))}</li>`).join('')}</ul>`;
    return `<p style="margin:0 0 16px">${escapeHtml(b).replace(/\n/g, '<br>')}</p>`;
  }).join('');
  const header = m.logo ? '<img src="cid:logo" alt="" height="36" style="display:block;max-width:200px">' : `<strong style="font-size:18px;color:${m.brandColor}">${escapeHtml(m.organizationName)}</strong>`;
  const signature = m.signature ? `<p style="margin:24px 0 0;color:#64748B;font-size:13px">${escapeHtml(m.signature).replace(/\n/g, '<br>')}</p>` : '';
  return `<!doctype html><html><body style="margin:0;background:#F8FAFC;font-family:Inter,Segoe UI,Arial,sans-serif;color:#111827;font-size:15px;line-height:1.55"><div style="max-width:560px;margin:0 auto;padding:32px 16px"><div style="padding:0 0 20px">${header}</div><div style="background:#ffffff;border:1px solid #E5E7EB;border-radius:12px;padding:28px">${blocks}${signature}</div><p style="color:#64748B;font-size:12px;margin:16px 0 0">Sent by ${escapeHtml(m.organizationName)} through DocChase.</p></div></body></html>`;
};

@Injectable()
export class MailerService implements OnModuleDestroy {
  private readonly transport: Transporter;
  constructor(private readonly config: AppConfig) {
    const { SMTP_HOST, SMTP_PORT } = config.env;
    this.transport = createTransport({ host: SMTP_HOST, port: SMTP_PORT, secure: false, ignoreTLS: true, connectionTimeout: 5000, greetingTimeout: 5000, socketTimeout: 10_000 });
  }
  async send(to: { name: string; email: string }, content: MailContent): Promise<void> {
    await this.transport.sendMail({
      from: { name: content.organizationName, address: this.config.env.MAIL_FROM }, to: { name: to.name, address: to.email },
      subject: content.subject.replace(/[\r\n]+/g, ' '), text: content.signature ? `${content.body}\n\n${content.signature}` : content.body, html: renderHtml(content),
      ...(content.logo ? { attachments: [{ filename: 'logo', content: content.logo, cid: 'logo' }] } : {}),
    });
  }
  onModuleDestroy(): void { this.transport.close(); }
}

import 'reflect-metadata';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import PDFDocument from 'pdfkit';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { DatabaseService } from '../src/database/database.service';
import { DeliveryService } from '../src/mail/delivery.service';
import { MailerService, type MailContent } from '../src/mail/mailer.service';
import { FileStorage } from '../src/storage/storage.service';
import { AppConfig, loadEnv, type Env } from '../src/config/app-config';
import { EmailDeliveryError, EmailProvider } from '../src/mail/email-provider';

export const PASSWORD = 'Local-test-2026';
let counter = 0;
export const unique = (prefix: string): string => `${prefix}-${process.pid}-${Date.now().toString(36)}-${++counter}`;
export interface Sent { to: { name: string; email: string }; content: MailContent }

/** A browser-like client: keeps cookies and sends the CSRF token on changes. */
export class Browser {
  private cookies = new Map<string, string>();
  csrf = '';
  constructor(private readonly h: Harness) {}
  call(method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string): request.Test {
    const t = request(this.h.server)[method](`/api/v1${path}`).set('Cookie', [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '));
    if (method !== 'get') t.set('X-CSRF-Token', this.csrf);
    t.on('response', (res: request.Response) => { for (const c of (res.headers['set-cookie'] as unknown as string[] | undefined) ?? []) { const [pair] = c.split(';'); const i = pair!.indexOf('='); this.cookies.set(pair!.slice(0, i), pair!.slice(i + 1)); } });
    return t;
  }
  get(path: string) { return this.call('get', path); }
  post(path: string, body: object = {}) { return this.call('post', path).send(body); }
  put(path: string, body: object) { return this.call('put', path).send(body); }
  patch(path: string, body: object) { return this.call('patch', path).send(body); }
  delete(path: string) { return this.call('delete', path); }
  upload(path: string, name: string, data: Buffer, fields: Record<string, string> = {}) { return this.call('post', path).field(fields).attach('file', data, name); }
  async login(email: string, password = PASSWORD): Promise<this> { await this.post('/auth/login', { email, password }).expect(204); return this.refresh(); }
  async refresh(): Promise<this> { this.csrf = (await this.get('/auth/me').expect(200)).body.csrfToken; return this; }
  async openPortal(link: string): Promise<this> { await this.post('/portal/exchange', { token: tokenFrom(link) }).expect(204); this.csrf = (await this.get('/portal/request').expect(200)).body.csrfToken; return this; }
}
export const tokenFrom = (link: string): string => link.split(/token=|request\//).pop()!;

export class Harness {
  app!: NestExpressApplication;
  sent: Sent[] = [];
  failMail = false;
  /** The error a failing stand-in mailer throws; a transient one by default. */
  failWith: EmailDeliveryError | undefined;
  private messageIds = 0;
  private readonly orgs = new Set<string>();
  get server() { return this.app.getHttpServer(); }
  get db(): DatabaseService { return this.app.get(DatabaseService); }

  /**
   * `storage` replaces the configured file storage, for example with R2 storage backed by an in-memory S3 fake.
   * `realMailer` keeps the real MailerService (rendering included) with the provider from the environment or `provider`;
   * by default a stand-in records the content instead. `env` overrides configuration values.
   */
  static async start(options: { storage?: FileStorage; realMailer?: boolean; provider?: EmailProvider; env?: Partial<Env> } = {}): Promise<Harness> {
    const h = new Harness();
    let builder = Test.createTestingModule({ imports: [AppModule] });
    if (!options.realMailer) {
      builder = builder.overrideProvider(MailerService).useValue({
        providerName: 'mock',
        send: async (to: Sent['to'], content: MailContent) => {
          if (h.failMail) throw h.failWith ?? new EmailDeliveryError('transient', 'test', 'SMTP down');
          h.sent.push({ to, content });
          return { provider: 'mock', messageId: `mock-${process.pid}-${Date.now().toString(36)}-${++h.messageIds}` };
        },
      });
    }
    if (options.provider) builder = builder.overrideProvider(EmailProvider).useValue(options.provider);
    if (options.env) builder = builder.overrideProvider(AppConfig).useValue(new AppConfig({ ...loadEnv(), ...options.env }));
    if (options.storage) builder = builder.overrideProvider(FileStorage).useValue(options.storage);
    const module = await builder.compile();
    h.app = module.createNestApplication<NestExpressApplication>({ bodyParser: false, logger: ['error'] });
    configureApp(h.app);
    await h.app.init();
    return h;
  }
  stop(): Promise<void> { return this.app.close(); }
  browser(): Browser { return new Browser(this); }
  /** Another test file may be delivering the shared outbox at the same moment, so this drives delivery by row. */
  async deliver(organizationId?: string): Promise<void> {
    // Without an organization: this harness's organizations and account emails, never another test file's mail.
    const rows = await this.db.many<{ id: string }>(`SELECT id FROM notification_outbox WHERE status = 'pending' AND (CASE WHEN $1::uuid IS NULL THEN organization_id IS NULL OR organization_id = ANY($2::uuid[]) ELSE organization_id = $1 END) ORDER BY created_at`, [organizationId ?? null, [...this.orgs]]);
    for (const r of rows) await this.app.get(DeliveryService).deliver(r.id);
  }
  mailTo(email: string, subject?: RegExp): Sent[] { return this.sent.filter((s) => s.to.email === email && (!subject || subject.test(s.content.subject))); }

  async owner(name = 'Firm'): Promise<{ b: Browser; org: string; userId: string; email: string }> {
    const email = `${unique('owner')}@test.example`.toLowerCase();
    const b = this.browser();
    await b.post('/auth/register', { fullName: 'Olive Owner', email, password: PASSWORD, organizationName: name }).expect(204);
    await b.refresh();
    const me = (await b.get('/auth/me')).body;
    this.orgs.add(me.organization.id);
    return { b, org: me.organization.id, userId: me.user.id, email };
  }
  async member(owner: Browser, org: string, role: 'admin' | 'accountant', fullName = 'Alex Accountant'): Promise<{ b: Browser; userId: string; email: string }> {
    const email = `${unique(role)}@test.example`.toLowerCase();
    await owner.post('/team/invitations', { email, fullName, role }).expect(201);
    await this.deliver(org);
    const b = this.browser();
    await b.post('/auth/invitations/accept', { token: tokenFrom(this.mailTo(email).at(-1)!.content.link!), password: PASSWORD }).expect(204);
    await b.refresh();
    return { b, userId: (await b.get('/auth/me')).body.user.id, email };
  }
  async client(b: Browser, extra: object = {}): Promise<{ id: string; email: string }> {
    const email = `${unique('client')}@test.example`.toLowerCase();
    const res = await b.post('/clients', { companyName: unique('Company'), contactPerson: 'Casey Client', email, ...extra }).expect(201);
    return { id: res.body.id, email };
  }
}
export const items = (n: number, required = true) => Array.from({ length: n }, (_, i) => ({ name: `Document ${i + 1}`, isRequired: required }));
export const isoIn = (days: number): string => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
export const pdf = (text: string): Promise<Buffer> => new Promise((resolve) => {
  const doc = new PDFDocument(); const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c)).on('end', () => resolve(Buffer.concat(chunks)));
  doc.text(`${text}\nReference ${unique('ref')}`); doc.end();
});

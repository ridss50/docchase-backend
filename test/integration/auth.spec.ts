import request from 'supertest';
import { Harness, PASSWORD, tokenFrom, unique } from '../harness';

let h: Harness;
beforeAll(async () => { h = await Harness.start(); });
afterAll(() => h.stop());

describe('registration and sessions', () => {
  it('registers, provisions the organization and exposes no secrets', async () => {
    const { b, email } = await h.owner('New Firm');
    const me = (await b.get('/auth/me').expect(200)).body;
    expect(me).toMatchObject({ role: 'owner', organization: { name: 'New Firm' }, user: { email, emailVerified: false } });
    expect(JSON.stringify(me)).not.toMatch(/hash|password/i);
    expect((await b.get('/request-templates')).body.meta.total).toBe(10);
  });
  it('rejects duplicate emails, weak passwords and bad credentials', async () => {
    const { email } = await h.owner();
    const body = { fullName: 'X', email, password: PASSWORD, organizationName: 'Y' };
    await h.browser().post('/auth/register', body).expect(409);
    await h.browser().post('/auth/register', { ...body, email: `${unique('a')}@x.example`, password: 'short' }).expect(400);
    await h.browser().post('/auth/login', { email, password: 'wrong-password-1' }).expect(401);
    await h.browser().post('/auth/login', { email: 'nobody@x.example', password: PASSWORD }).expect(401);
  });
  it('sets an HTTP-only cookie, stores only a hash and ends the session on logout', async () => {
    const { email } = await h.owner();
    const res = await request(h.server).post('/api/v1/auth/login').send({ email, password: PASSWORD });
    const cookie = res.headers['set-cookie']![0]!;
    expect(cookie).toMatch(/HttpOnly/i); expect(cookie).toMatch(/SameSite=Lax/i);
    const raw = cookie.split(';')[0]!.split('=')[1]!;
    expect(await h.db.one('SELECT 1 AS x FROM sessions WHERE token_hash = $1', [raw])).toBeNull();
    const b = await h.browser().login(email);
    await b.post('/auth/logout').expect(204);
    await b.get('/auth/me').expect(401);
  });
  it('expires sessions', async () => {
    const { b, userId } = await h.owner();
    await h.db.exec(`UPDATE sessions SET expires_at = now() - interval '1 second' WHERE user_id = $1`, [userId]);
    await b.get('/auth/me').expect(401);
  });
  it('requires the CSRF token and a known origin', async () => {
    const { b } = await h.owner();
    b.csrf = 'wrong';
    expect((await b.post('/clients', {}).expect(403)).body.error.code).toBe('CSRF');
    await request(h.server).post('/api/v1/auth/login').set('Origin', 'https://evil.example').send({ email: 'a@b.co', password: 'x' }).expect(403);
  });
  it('verifies email, resets the password once and ends old sessions', async () => {
    const { b, email, org } = await h.owner();
    await h.deliver(org);
    await b.post('/auth/verify-email', { token: tokenFrom(h.mailTo(email, /Verify/)[0]!.content.link!) }).expect(204);
    expect((await b.get('/auth/me')).body.user.emailVerified).toBe(true);
    await h.browser().post('/auth/forgot-password', { email: 'unknown@x.example' }).expect(202);
    await h.browser().post('/auth/forgot-password', { email }).expect(202);
    await h.deliver();
    const token = tokenFrom(h.mailTo(email, /Reset/)[0]!.content.link!);
    await h.browser().post('/auth/reset-password', { token, password: 'Another-pass-1' }).expect(204);
    await h.browser().post('/auth/reset-password', { token, password: 'Another-pass-2' }).expect(422);
    await b.get('/auth/me').expect(401);
    await h.browser().login(email, 'Another-pass-1');
  });
  it('changes the password only with the current one', async () => {
    const { b, email } = await h.owner();
    await b.post('/auth/change-password', { currentPassword: 'nope', newPassword: 'Another-pass-1' }).expect(400);
    await b.post('/auth/change-password', { currentPassword: PASSWORD, newPassword: 'Another-pass-1' }).expect(204);
    await h.browser().login(email, 'Another-pass-1');
  });
  it('limits login attempts', async () => {
    process.env.AUTH_RATE_LIMIT = '3';
    try {
      const codes = [];
      for (let i = 0; i < 5; i++) codes.push((await h.browser().post('/auth/login', { email: 'a@b.example', password: 'x' })).status);
      expect(codes).toContain(429);
    } finally { process.env.AUTH_RATE_LIMIT = '100000'; }
  });
});

describe('team and permissions', () => {
  it('enforces roles on the server', async () => {
    const { b, org } = await h.owner();
    const admin = await h.member(b, org, 'admin'); const acc = await h.member(b, org, 'accountant');
    await acc.b.post('/clients', { companyName: 'A', contactPerson: 'B', email: 'a@b.example' }).expect(403);
    await acc.b.get('/activity-logs').expect(403);
    await acc.b.get('/reports/metrics?from=2026-01-01&to=2026-12-31').expect(403);
    await admin.b.get('/activity-logs').expect(200);
    await admin.b.patch('/settings', { timezone: 'Asia/Kolkata' }).expect(403);
    await admin.b.post('/team/invitations', { email: 'x@y.example', fullName: 'X', role: 'accountant' }).expect(403);
    await b.patch('/settings', { timezone: 'Asia/Kolkata' }).expect(200);
    await b.patch('/settings', { timezone: 'Mars/Base' }).expect(400);
  });
  it('applies role permission changes at once and audits them', async () => {
    const { b, org } = await h.owner();
    const acc = await h.member(b, org, 'accountant');
    const perms = (await b.get('/settings/role-permissions')).body.accountant;
    await b.put('/settings/role-permissions/accountant', { permissions: [...perms, 'reports.view'] }).expect(204);
    await acc.b.get('/reports/metrics?from=2026-01-01&to=2026-12-31').expect(200);
    await b.put('/settings/role-permissions/owner', { permissions: [] }).expect(409);
    expect((await b.get('/activity-logs?search=permissions')).body.data[0]).toMatchObject({ action: 'team.permissions_changed', changes: { added: ['reports.view'] } });
  });
  it('protects the last owner and cuts access when membership ends', async () => {
    const { b, org, userId } = await h.owner();
    const acc = await h.member(b, org, 'accountant');
    expect((await b.patch(`/team/members/${userId}`, { role: 'admin' }).expect(409)).body.error.code).toBe('LAST_OWNER');
    await b.delete(`/team/members/${userId}`).expect(409);
    const client = await h.client(b, { assignedUserId: acc.userId });
    await acc.b.get(`/clients/${client.id}`).expect(200);
    await b.delete(`/team/members/${acc.userId}`).expect(204);
    await acc.b.get('/clients').expect(401);
    expect((await b.get(`/clients/${client.id}`)).body.assignedUserId).toBeNull();
  });
  it('accepts an invitation once', async () => {
    const { b, org } = await h.owner();
    const email = `${unique('inv')}@x.example`.toLowerCase();
    await b.post('/team/invitations', { email, fullName: 'Ivy', role: 'admin' }).expect(201);
    await b.post('/team/invitations', { email, fullName: 'Ivy', role: 'admin' }).expect(409);
    await h.deliver(org);
    const token = tokenFrom(h.mailTo(email)[0]!.content.link!);
    expect((await h.browser().post('/auth/invitations/preview', { token }).expect(200)).body).toMatchObject({ email, role: 'admin', userExists: false });
    await h.browser().post('/auth/invitations/accept', { token, password: PASSWORD }).expect(204);
    await h.browser().post('/auth/invitations/accept', { token, password: PASSWORD }).expect(422);
  });
});

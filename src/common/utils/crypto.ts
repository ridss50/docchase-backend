import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const newToken = (): string => randomBytes(32).toString('base64url');
/** Tokens are 256-bit random values, so a plain SHA-256 digest is enough to make a leaked table useless. */
export const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex');
export const csrfFor = (secret: string, sessionTokenHash: string): string => createHmac('sha256', secret).update(`csrf:${sessionTokenHash}`).digest('base64url');
export const safeEqual = (a: string, b: string): boolean => {
  const x = Buffer.from(a); const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

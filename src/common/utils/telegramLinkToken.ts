import crypto from 'node:crypto';

/**
 * Signed `/start` parameter that ties a Telegram chat to one contact. Telegram allows 64
 * characters of [A-Za-z0-9_-]; this is 46: prefix, contact id (22), expiry (6), signature (16).
 * The signature covers the chat already linked, so a link stops working once it has been used.
 */
export const TELEGRAM_LINK_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const FORMAT = /^c_([A-Za-z0-9_-]{22})([A-Za-z0-9_-]{6})([A-Za-z0-9_-]{16})$/;

interface LinkClaims {
  customerId: string;
  contactId: string;
  expiresAt: Date;
  linkedChatId: string | null;
}

function sign(secret: string, claims: LinkClaims): string {
  const seconds = Math.floor(claims.expiresAt.getTime() / 1000);
  return crypto
    .createHmac('sha256', secret)
    .update(`telegram-link:${claims.customerId}:${claims.contactId}:${seconds}:${claims.linkedChatId ?? ''}`)
    .digest()
    .subarray(0, 12)
    .toString('base64url');
}

export function createTelegramLinkToken(secret: string, claims: LinkClaims): string {
  const id = Buffer.from(claims.contactId.replace(/-/g, ''), 'hex').toString('base64url');
  const expiry = Buffer.alloc(4);
  expiry.writeUInt32BE(Math.floor(claims.expiresAt.getTime() / 1000));
  return `c_${id}${expiry.toString('base64url')}${sign(secret, claims)}`;
}

/** Reads the unverified contact id and expiry; call `verifyTelegramLinkToken` before trusting. */
export function parseTelegramLinkToken(
  token: string
): { contactId: string; expiresAt: Date; signature: string } | null {
  const match = FORMAT.exec(token);
  if (!match) return null;
  const hex = Buffer.from(match[1]!, 'base64url').toString('hex');
  const expiry = Buffer.from(match[2]!, 'base64url');
  if (hex.length !== 32 || expiry.length !== 4) return null;
  return {
    contactId: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
    expiresAt: new Date(expiry.readUInt32BE() * 1000),
    signature: match[3]!,
  };
}

export function verifyTelegramLinkToken(
  secret: string,
  token: string,
  claims: Omit<LinkClaims, 'expiresAt' | 'contactId'>,
  now: Date = new Date()
): boolean {
  const parsed = parseTelegramLinkToken(token);
  if (!parsed || parsed.expiresAt <= now) return false;
  const expected = Buffer.from(
    sign(secret, { ...claims, contactId: parsed.contactId, expiresAt: parsed.expiresAt })
  );
  const provided = Buffer.from(parsed.signature);
  return expected.length === provided.length && crypto.timingSafeEqual(expected, provided);
}

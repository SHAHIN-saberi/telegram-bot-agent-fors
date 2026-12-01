import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

// AES-256-GCM sealed box for the QR login state that must survive between
// serverless invocations (rotating qr token + the unauthorized auth session).
// The authorized session string never goes through here: the service writes
// it straight into the Vault.
export const OWNER_LOGIN_COOKIE = 'owner_login_state';

export function createOwnerLoginStateCodec({
  secret,
  ttlMs = 10 * 60 * 1000,
  now = () => Date.now(),
} = {}) {
  if (typeof secret !== 'string' || secret.length < 16) {
    throw new TypeError('a rate-limit/encryption secret of at least 16 characters is required');
  }
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 60_000 || ttlMs > 3_600_000) {
    throw new TypeError('ttlMs is outside the allowed range');
  }
  const key = createHash('sha256').update(`owner-login-state-v1:${secret}`).digest();

  function encode(state) {
    if (!state || typeof state !== 'object') throw new TypeError('state is required');
    if (typeof state.token !== 'string' || state.token.length < 1 || state.token.length > 512
        || typeof state.sessionString !== 'string' || state.sessionString.length < 1) {
      throw new TypeError('incomplete owner-login state');
    }
    const payload = JSON.stringify({
      v: 2,
      phase: 'qr',
      token: state.token,
      expiresAt: typeof state.expiresAt === 'number' ? state.expiresAt : now() + 30_000,
      sessionString: state.sessionString,
      exp: now() + ttlMs,
    });
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(payload, 'utf8'), cipher.final()]);
    return [
      iv.toString('base64url'),
      cipher.getAuthTag().toString('base64url'),
      encrypted.toString('base64url'),
    ].join('.');
  }

  function decode(value) {
    if (typeof value !== 'string' || value.length > 8_192) return null;
    const parts = value.split('.');
    if (parts.length !== 3) return null;
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(parts[0], 'base64url'));
      decipher.setAuthTag(Buffer.from(parts[1], 'base64url'));
      const payload = Buffer.concat([
        decipher.update(Buffer.from(parts[2], 'base64url')),
        decipher.final(),
      ]).toString('utf8');
      const state = JSON.parse(payload);
      if (!state || state.v !== 2 || state.phase !== 'qr'
          || typeof state.exp !== 'number' || state.exp <= now()) return null;
      if (typeof state.token !== 'string' || state.token.length < 1 || state.token.length > 512
          || typeof state.sessionString !== 'string' || state.sessionString.length < 1) {
        return null;
      }
      return Object.freeze({
        phase: 'qr',
        token: state.token,
        expiresAt: typeof state.expiresAt === 'number' ? state.expiresAt : 0,
        sessionString: state.sessionString,
      });
    } catch {
      // Tampered, truncated or foreign cookie: treat as absent.
      return null;
    }
  }

  return Object.freeze({ encode, decode, ttlMs });
}

// Starling's V2 webhooks. A webhook is only a signed "something changed": the
// sync it starts reads the real data from Starling's API.
import crypto from 'node:crypto';

// One public key per webhook, separated by commas or spaces. PEM markers and
// line breaks are optional.
export function parseKeys(text = '') {
  return text
    .replace(/-----(BEGIN|END) PUBLIC KEY-----/g, ',')
    .split(',')
    .flatMap((part) => {
      const joined = part.replace(/\s+/g, '');
      // Without PEM markers or commas, spaces separate whole keys.
      const parts = part.trim().split(/\s+/);
      return parts.length > 1 && parts.every((p) => p.length > 300) ? parts : [joined];
    })
    .filter(Boolean)
    .map((base64, i) => {
      try {
        return crypto.createPublicKey({
          key: Buffer.from(base64, 'base64'), format: 'der', type: 'spki',
        });
      } catch {
        throw new Error(`STARLING_WEBHOOK_PUBLIC_KEYS: key ${i + 1} is not a public key`);
      }
    });
}

export function isSigned(body, signature, keys) {
  if (typeof signature !== 'string' || !signature) return false;
  const sig = Buffer.from(signature, 'base64');
  return keys.some((key) => crypto.verify('RSA-SHA512', body, key, sig));
}

// The Starling account it is about, or null when it does not say.
export function accountOf(body) {
  try {
    const uid = JSON.parse(body.toString('utf8'))?.content?.accountUid;
    return /^[0-9a-f-]{36}$/i.test(uid) ? uid : null;
  } catch {
    return null;
  }
}

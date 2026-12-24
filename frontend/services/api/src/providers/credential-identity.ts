import { createHmac, hkdfSync } from 'node:crypto';
import { z } from 'zod';
import { casefold } from '../casefold.ts';
import { policy } from '../config.ts';
import { connectionSecret } from './connection-secret.ts';

const credential = z.object({ login: z.string().min(1), password: z.string().min(1) });
const stripCharacters = new Set(Array.from(policy.dataforseo.strip_characters));
export function connectionPoolIdentity(
  connection: Parameters<typeof connectionSecret>[0],
  encryptionKey: string,
) {
  return dataforseoSecretIdentity(connectionSecret(connection, encryptionKey), encryptionKey);
}
export function dataforseoSecretIdentity(packed: string, encryptionKey: string) {
  let payload: unknown;
  try {
    payload = JSON.parse(packed);
  } catch {
    throw new Error('Stored DataForSEO credential is unreadable');
  }
  const result = credential.safeParse(payload);
  if (!result.success) throw new Error('Stored DataForSEO credential is unreadable');
  const characters = Array.from(result.data.login);
  const kept = (character: string) => !stripCharacters.has(character);
  const start = characters.findIndex(kept);
  const end = characters.findLastIndex(kept) + 1;
  const login = casefold(start < 0 ? '' : characters.slice(start, end).join(''));
  return keyedIdentity(login, { encryptionKey, purpose: 'dataforseo:account-identity:v1' });
}
export function credentialPoolIdentity(
  transport: string,
  credential: { secret: string; encryptionKey: string },
) {
  const { secret, encryptionKey } = credential;
  return transport === 'dataforseo'
    ? dataforseoSecretIdentity(secret, encryptionKey)
    : keyedIdentity(`${transport}:${secret}`, {
        encryptionKey,
        purpose: 'provider:credential-identity:v1',
      });
}
function keyedIdentity(
  value: string,
  { encryptionKey, purpose }: { encryptionKey: string; purpose: string },
) {
  const key = hkdfSync(
    'sha256',
    Buffer.from(encryptionKey, 'utf8'),
    Buffer.alloc(0),
    Buffer.from(`citeladder:${purpose}`),
    32,
  );
  return createHmac('sha256', Buffer.from(key)).update(value, 'utf8').digest('hex');
}

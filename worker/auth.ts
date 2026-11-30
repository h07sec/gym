type FirebaseJwk = JsonWebKey & { kid: string; alg?: string; use?: string; key_ops?: string[] };
type FirebaseJwkSet = { keys: FirebaseJwk[] };

let cachedKeys: FirebaseJwkSet | undefined;
let cacheExpiry = 0;
let inFlightFetch: Promise<FirebaseJwkSet> | undefined;

const GOOGLE_FIREBASE_JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const CLOCK_SKEW_SECONDS = 5;

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

function decodeBase64Url(value: string): Uint8Array {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(normalized + '='.repeat((4 - (normalized.length % 4)) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function decodeJsonPart<T>(value: string): T {
  return JSON.parse(new TextDecoder().decode(decodeBase64Url(value))) as T;
}

async function getFirebasePublicKeys(forceRefresh = false): Promise<FirebaseJwkSet> {
  if (!forceRefresh && cachedKeys && Date.now() < cacheExpiry) return cachedKeys;
  if (!forceRefresh && inFlightFetch) return inFlightFetch;

  const pending = (async () => {
    const response = await fetch(GOOGLE_FIREBASE_JWKS_URL, {
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) throw new Error(`Google JWK endpoint returned HTTP ${response.status}`);

    const body = await response.json() as FirebaseJwkSet;
    if (!body || !Array.isArray(body.keys) || body.keys.length === 0) {
      throw new Error('Google JWK endpoint returned an invalid key set');
    }
    if (body.keys.some((key) =>
      !key || typeof key.kid !== 'string' || !key.kid || key.kty !== 'RSA' ||
      (key.alg !== undefined && key.alg !== 'RS256') ||
      (key.use !== undefined && key.use !== 'sig') ||
      (key.key_ops !== undefined && !key.key_ops.includes('verify'))
    )) {
      throw new Error('Google JWK endpoint returned an invalid signing key');
    }

    const cacheControl = response.headers.get('cache-control') || '';
    const match = cacheControl.match(/(?:^|,)\\s*max-age=(\\d+)/i);
    cachedKeys = body;
    cacheExpiry = Date.now() + Number(match?.[1] || 3600) * 1000;
    return body;
  })();

  if (!forceRefresh) inFlightFetch = pending;
  try {
    return await pending;
  } finally {
    if (inFlightFetch === pending) inFlightFetch = undefined;
  }
}

export async function verifyIdToken(token: string, projectId: string) {
  if (!projectId?.trim()) throw new Error('Firebase project ID is required');
  if (typeof token !== 'string' || !token) throw new Error('Firebase ID token is required');

  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('Malformed Firebase ID token');
  const header = decodeJsonPart<{ alg?: string; kid?: string }>(parts[0]);
  if (header.alg !== 'RS256') throw new Error('Firebase ID token must use RS256');
  if (typeof header.kid !== 'string' || !header.kid) throw new Error('Firebase ID token is missing its key ID');

  let keySet = await getFirebasePublicKeys();
  let keyData = keySet.keys.find((key) => key.kid === header.kid);
  if (!keyData) {
    keySet = await getFirebasePublicKeys(true);
    keyData = keySet.keys.find((key) => key.kid === header.kid);
  }
  if (!keyData) throw new Error('Firebase signing key was not found');

  const publicKey = await crypto.subtle.importKey(
    'jwk',
    keyData,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    publicKey,
    toArrayBuffer(decodeBase64Url(parts[2])),
    toArrayBuffer(new TextEncoder().encode(`${parts[0]}.${parts[1]}`)),
  );
  if (!valid) throw new Error('Firebase ID token signature is invalid');

  const payload = decodeJsonPart<{
    iss?: string; aud?: string | string[]; exp?: number; iat?: number;
    auth_time?: number; sub?: string; email?: string; email_verified?: boolean;
  }>(parts[1]);
  const now = Math.floor(Date.now() / 1000);
  const audienceValid = Array.isArray(payload.aud)
    ? payload.aud.includes(projectId)
    : payload.aud === projectId;

  if (payload.iss !== `https://securetoken.google.com/${projectId}`) throw new Error('Invalid Firebase token issuer');
  if (!audienceValid) throw new Error('Invalid Firebase token audience');
  if (typeof payload.exp !== 'number' || payload.exp <= now - CLOCK_SKEW_SECONDS) throw new Error('Firebase ID token is expired');
  if (typeof payload.iat !== 'number' || payload.iat > now + CLOCK_SKEW_SECONDS) throw new Error('Firebase ID token has an invalid issued-at time');
  if (typeof payload.auth_time !== 'number' || payload.auth_time > now + CLOCK_SKEW_SECONDS || payload.auth_time > payload.iat + CLOCK_SKEW_SECONDS) {
    throw new Error('Firebase ID token has an invalid authentication time');
  }
  if (typeof payload.sub !== 'string' || !payload.sub) throw new Error('Firebase ID token has an invalid subject');
  if (payload.email_verified !== true) throw new Error('Firebase email address is not verified');

  return { uid: payload.sub, email: typeof payload.email === 'string' ? payload.email : undefined, email_verified: true as const };
}

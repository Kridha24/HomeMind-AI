import jwt from 'jsonwebtoken';

const FIREBASE_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

interface CachedCerts {
  certs: Record<string, string>;
  expiresAt: number;
}

let cachedCerts: CachedCerts | null = null;

async function getFirebasePublicCerts(): Promise<Record<string, string>> {
  const now = Date.now();
  if (cachedCerts && now < cachedCerts.expiresAt) {
    return cachedCerts.certs;
  }

  const response = await fetch(FIREBASE_CERTS_URL, {
    signal: AbortSignal.timeout(8000),
  });

  if (!response.ok) {
    throw new Error(`Failed to fetch Firebase public keys (HTTP ${response.status})`);
  }

  const certs = (await response.json()) as Record<string, string>;
  const cacheControl = response.headers.get('cache-control') || '';
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
  const maxAgeSec = maxAgeMatch ? Math.min(parseInt(maxAgeMatch[1], 10), 21600) : 3600;

  cachedCerts = {
    certs,
    expiresAt: now + maxAgeSec * 1000,
  };

  return certs;
}

export interface VerifiedFirebaseToken {
  uid: string;
  phoneNumber?: string;
  email?: string;
  authTime: number;
}

/**
 * Cryptographically verifies a Firebase ID Token using Google's official RS256 X.509 certificates.
 * Fails closed on unsigned tokens, tampered signatures, expired tokens, wrong audience, or wrong issuer.
 */
export async function verifyFirebaseIdToken(
  idToken: string,
  expectedProjectId = process.env.FIREBASE_PROJECT_ID || 'homemind-96a21'
): Promise<VerifiedFirebaseToken> {
  if (!idToken || typeof idToken !== 'string' || idToken.split('.').length !== 3) {
    throw new Error('Malformed Firebase ID token');
  }

  const decodedComplete = jwt.decode(idToken, { complete: true }) as {
    header?: { alg?: string; kid?: string };
    payload?: Record<string, any>;
  } | null;

  if (!decodedComplete?.header || decodedComplete.header.alg !== 'RS256' || !decodedComplete.header.kid) {
    throw new Error('Invalid Firebase token header or algorithm');
  }

  const certs = await getFirebasePublicCerts();
  const cert = certs[decodedComplete.header.kid];
  if (!cert) {
    throw new Error('Unknown Firebase signing key ID');
  }

  const verified = jwt.verify(idToken, cert, {
    algorithms: ['RS256'],
    audience: expectedProjectId,
    issuer: `https://securetoken.google.com/${expectedProjectId}`,
  }) as Record<string, any>;

  const nowSec = Math.floor(Date.now() / 1000);
  if (!verified.sub || typeof verified.sub !== 'string') {
    throw new Error('Firebase token missing subject');
  }
  if (typeof verified.auth_time !== 'number' || verified.auth_time > nowSec + 300) {
    throw new Error('Firebase token has invalid auth_time');
  }

  return {
    uid: verified.sub,
    phoneNumber: typeof verified.phone_number === 'string' ? verified.phone_number : undefined,
    email: typeof verified.email === 'string' ? verified.email : undefined,
    authTime: verified.auth_time,
  };
}

import assert from 'assert';
import jwt from 'jsonwebtoken';
import { verifyFirebaseIdToken } from '../services/firebaseAuthService';
import { isOriginAllowed } from '../utils/cors';
import { metricsHandler } from '../infrastructure/metrics/metricsRoute';
import { LocalStorageProvider } from '../infrastructure/storage/objectStorageService';
import { escapeHtml } from '../controllers/feedbackController';
import { switchHousehold } from '../controllers/familyController';

function createMockRes() {
  const res: any = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    body: undefined as any,
    setHeader(k: string, v: string) {
      this.headers[k.toLowerCase()] = v;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: any) {
      this.body = payload;
      return this;
    },
    send(payload: any) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

async function runSecurityRegressionTests() {
  console.log('🛡️ Starting HomeMind.AI Security Hardening Regression Suite...\n');
  let passed = 0;

  async function test(name: string, fn: () => Promise<void> | void) {
    await fn();
    console.log(`  ✅ PASS: ${name}`);
    passed++;
  }

  // 1. P0-1: Forged / unsigned Firebase JWT must NEVER pass verification
  await test('P0-1: Forged alg:none Firebase JWT is strictly rejected', async () => {
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        aud: 'homemind-96a21',
        iss: 'https://securetoken.google.com/homemind-96a21',
        sub: 'attacker-uid',
        phone_number: '+919999999999',
        auth_time: Math.floor(Date.now() / 1000),
      })
    ).toString('base64url');
    const forgedToken = `${header}.${payload}.fakesig`;

    let rejected = false;
    try {
      await verifyFirebaseIdToken(forgedToken);
    } catch {
      rejected = true;
    }
    assert.strictEqual(rejected, true, 'Unsigned Firebase JWT must be rejected');
  });

  await test('P0-1: HS256-signed forged Firebase JWT is strictly rejected', async () => {
    const forgedHs256 = jwt.sign(
      {
        aud: 'homemind-96a21',
        iss: 'https://securetoken.google.com/homemind-96a21',
        sub: 'attacker-uid',
        phone_number: '+919999999999',
        auth_time: Math.floor(Date.now() / 1000),
      },
      'attacker-secret',
      { algorithm: 'HS256', keyid: 'fake-kid' }
    );

    let rejected = false;
    try {
      await verifyFirebaseIdToken(forgedHs256);
    } catch {
      rejected = true;
    }
    assert.strictEqual(rejected, true, 'HS256 Firebase JWT must be rejected');
  });

  // 2. P0-2: switchHousehold blocks cross-tenant switching with 403
  await test('P0-2: switchHousehold rejects arbitrary targetHouseholdId with 403 Forbidden', async () => {
    const req: any = {
      user: { userId: 'attacker-1', householdId: 'household-attacker', role: 'OWNER' },
      body: { householdId: 'household-victim' },
    };
    const res = createMockRes();
    await switchHousehold(req, res);
    assert.strictEqual(res.statusCode, 403, 'Expected 403 Forbidden on cross-tenant switchHousehold');
  });

  // 3. P1-2: Strict CORS allowlist blocks third-party *.vercel.app and *.onrender.com
  await test('P1-2: CORS rejects attacker-controlled *.vercel.app and *.onrender.com origins', () => {
    assert.strictEqual(isOriginAllowed('https://evil-attacker.vercel.app'), false);
    assert.strictEqual(isOriginAllowed('https://phishing-site.onrender.com'), false);
    assert.strictEqual(isOriginAllowed('https://attacker.com'), false);
    assert.strictEqual(isOriginAllowed('https://home-mind-ai-iota.vercel.app'), true);
  });

  // 4. P1-3: /metrics rejects spoofed X-Forwarded-For: 127.0.0.1 in production
  await test('P1-3: /metrics blocks X-Forwarded-For: 127.0.0.1 spoofing from external peer IP', () => {
    const prevEnv = process.env.NODE_ENV;
    const prevToken = process.env.METRICS_AUTH_TOKEN;
    try {
      process.env.NODE_ENV = 'production';
      process.env.METRICS_AUTH_TOKEN = 'super-secret-metrics-token-123';

      const req: any = {
        headers: { 'x-forwarded-for': '127.0.0.1, 203.0.113.42' },
        query: { token: 'super-secret-metrics-token-123' }, // query token must also be ignored
        socket: { remoteAddress: '203.0.113.42' },
      };
      const res = createMockRes();
      metricsHandler(req, res);
      assert.strictEqual(res.statusCode, 403, 'Spoofed X-Forwarded-For must be blocked with 403');

      // Valid Authorization Bearer token succeeds
      const authReq: any = {
        headers: { authorization: 'Bearer super-secret-metrics-token-123' },
        query: {},
        socket: { remoteAddress: '203.0.113.42' },
      };
      const authRes = createMockRes();
      metricsHandler(authReq, authRes);
      assert.strictEqual(authRes.statusCode, 200, 'Valid Bearer metrics token should return 200');
    } finally {
      process.env.NODE_ENV = prevEnv;
      if (prevToken === undefined) delete process.env.METRICS_AUTH_TOKEN;
      else process.env.METRICS_AUTH_TOKEN = prevToken;
    }
  });

  // 5. P1-1: Object storage blocks ../ tenant traversal and enforces scoped signatures
  await test('P1-1: Storage blocks ../ path traversal and cross-scope upload/download signatures', async () => {
    const provider = new LocalStorageProvider();
    assert.throws(
      () => provider.getFilePath('household/A/../B/receipts/secret.pdf'),
      /Access denied/,
      'Relative .. traversal must throw'
    );
    assert.throws(
      () => provider.getFilePath('household/A/receipts/test\0.pdf'),
      /Access denied/,
      'Null byte in key must throw'
    );

    const uploadDesc = await provider.createUploadUrl('household/A/receipts/item.png', 'image/png', 300);
    const parsed = new URL(uploadDesc.uploadUrl);
    const key = parsed.searchParams.get('key')!;
    const expires = parseInt(parsed.searchParams.get('expires')!, 10);
    const sig = parsed.searchParams.get('sig')!;

    assert.strictEqual(provider.verifySignature(key, expires, sig, 'upload'), true);
    assert.strictEqual(
      provider.verifySignature(key, expires, sig, 'download'),
      false,
      'Upload signature must not be valid for download scope'
    );
  });

  // 6. P1-6: Feedback email HTML escaping neutralizes XSS / HTML injection
  await test('P1-6: Feedback HTML escaper neutralizes script & phishing tags', () => {
    const malicious = `<script>alert("xss")</script><a href='https://evil.com'>Click</a> & "quote"`;
    const escaped = escapeHtml(malicious);
    assert.strictEqual(escaped.includes('<script>'), false);
    assert.strictEqual(escaped.includes('<a '), false);
    assert.strictEqual(
      escaped,
      '&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;&lt;a href=&#39;https://evil.com&#39;&gt;Click&lt;/a&gt; &amp; &quot;quote&quot;'
    );
  });

  console.log(`\n🎉 Security Hardening Regression Suite: ${passed} passed, 0 failed.`);
}

runSecurityRegressionTests().catch((err) => {
  console.error('❌ Security regression test failed:', err);
  process.exit(1);
});

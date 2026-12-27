'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');

// Ensure local in-memory mode (no live MongoDB required for auth middleware test)
delete process.env.MONGODB_URI;
process.env.NODE_ENV = 'test';
process.env.HISAAB_AUTH_SECRET = 'test-secret-for-bearer-token-verification-123456';
process.env.HISAAB_USERNAME = 'admin';
process.env.HISAAB_PASSWORD = 'secret-pass';

const app = require('../server');

function request(server, method, path, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: addr.port,
        path,
        method,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers
        }
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(data); } catch (_) {}
          resolve({ status: res.statusCode, json, text: data });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

(async () => {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    // 1. Legacy shared sync-token + username headers MUST be rejected with 401
    const legacyRes = await request(server, 'GET', '/api/auth/history', {
      'x-hisaab-sync-token': '012345678901234567890123456789',
      'x-hisaab-username': 'admin'
    });
    assert.equal(legacyRes.status, 401, 'Legacy x-hisaab-sync-token header must be rejected');

    // 2. Login issues a per-user expiring Bearer token + explicit isAdmin boolean
    const loginRes = await request(server, 'POST', '/api/auth/login', {}, {
      username: 'admin',
      password: 'secret-pass'
    });
    assert.equal(loginRes.status, 200);
    assert.equal(loginRes.json.isAdmin, true);
    assert.ok(loginRes.json.token && loginRes.json.token.includes('.'), 'Login must return signed token');
    assert.ok(loginRes.json.expiresIn > 0 && loginRes.json.expiresAt > Date.now(), 'Login must return expiry');

    // 3. Valid Bearer token authorizes protected route
    const authOk = await request(server, 'GET', '/api/auth/history', {
      Authorization: `Bearer ${loginRes.json.token}`
    });
    assert.equal(authOk.status, 200);

    // 4. Tampered Bearer token is rejected with 401
    const tampered = await request(server, 'GET', '/api/auth/history', {
      Authorization: `Bearer ${loginRes.json.token}tampered`
    });
    assert.equal(tampered.status, 401);

    // 5. Expired Bearer token is rejected with 401
    const expiredToken = app._testAuth.signSession(
      { _id: 'in-memory-owner', username: 'admin', role: 'admin', key: 'owner', tokenVersion: 1 },
      null,
      -5000
    );
    const expiredRes = await request(server, 'GET', '/api/auth/history', {
      Authorization: `Bearer ${expiredToken}`
    });
    assert.equal(expiredRes.status, 401, 'Expired Bearer token must be rejected');

    // 6. Non-admin Bearer token is rejected on admin route with 403
    const userToken = app._testAuth.signSession(
      { _id: 'user-2', username: 'staff', role: 'user', key: 'user:2', tokenVersion: 1 },
      null,
      60000
    );
    assert.equal(app._testAuth.verifySignedToken(userToken).isAdmin, false);
    const adminBlocked = await request(server, 'GET', '/api/admin/users', {
      Authorization: `Bearer ${userToken}`
    });
    assert.ok(adminBlocked.status === 401 || adminBlocked.status === 403, 'Non-admin must be blocked from admin routes');

    console.log('PASS: all backend Bearer token & route authorization assertions succeeded!');
  } finally {
    server.close();
  }
})().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});

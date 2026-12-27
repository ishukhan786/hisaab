'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');

// Ensure local in-memory mode (no live MongoDB required for auth middleware test)
delete process.env.MONGODB_URI;
process.env.NODE_ENV = 'test';
process.env.HISAAB_AUTH_SECRET = 'test-secret-for-bearer-token-verification-123456';
process.env.HISAAB_USERNAME = 'admin';
process.env.HISAAB_PASSWORD = 'secret-pass';

const app = require('../server');

function requestRaw(server, method, path, headers = {}, rawBuffer = null) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: addr.port,
        path,
        method,
        headers: {
          ...(rawBuffer ? { 'Content-Length': rawBuffer.length } : {}),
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
    if (rawBuffer) req.write(rawBuffer);
    req.end();
  });
}

function request(server, method, path, headers = {}, body = null) {
  const buf = body ? Buffer.from(JSON.stringify(body), 'utf8') : null;
  return requestRaw(
    server,
    method,
    path,
    {
      ...(buf ? { 'Content-Type': 'application/json' } : {}),
      ...headers
    },
    buf
  );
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

    // 7. Production startup env validation refuses missing/default password, PIN, or secret
    const badDefaultPass = app._testAuth.validateProductionEnv({
      NODE_ENV: 'production',
      HISAAB_AUTH_SECRET: 'strong-random-secret-0123456789',
      HISAAB_PASSWORD: 'admin',
      HISAAB_RECOVERY_PIN: '987654'
    });
    assert.equal(badDefaultPass.ok, false, 'Default HISAAB_PASSWORD=admin must be rejected in production');

    const badDefaultPin = app._testAuth.validateProductionEnv({
      NODE_ENV: 'production',
      HISAAB_AUTH_SECRET: 'strong-random-secret-0123456789',
      HISAAB_PASSWORD: 'StrongPassword!2026',
      HISAAB_RECOVERY_PIN: '1234'
    });
    assert.equal(badDefaultPin.ok, false, 'Default HISAAB_RECOVERY_PIN=1234 must be rejected in production');

    const missingBoth = app._testAuth.validateProductionEnv({
      NODE_ENV: 'production',
      HISAAB_AUTH_SECRET: 'strong-random-secret-0123456789'
    });
    assert.equal(missingBoth.ok, false, 'Missing password and PIN must be rejected in production');

    const goodProd = app._testAuth.validateProductionEnv({
      NODE_ENV: 'production',
      HISAAB_AUTH_SECRET: 'strong-random-secret-0123456789',
      HISAAB_PASSWORD: 'StrongPassword!2026',
      HISAAB_RECOVERY_PIN: '849201'
    });
    assert.equal(goodProd.ok, true, 'Strong custom production env must pass validation');

    // 8. requireAuth fails closed (no token-only fallback for unknown user)
    const unknownUserRes = await request(server, 'GET', '/api/auth/history', {
      Authorization: `Bearer ${userToken}`
    });
    assert.equal(unknownUserRes.status, 401, 'Unknown user token must fail closed with 401');

    // 9. Only primary owner may modify owner credentials (password, username, PIN)
    const ownerDoc = { _id: 'owner-1', key: 'owner', role: 'admin' };
    const regularUserDoc = { _id: 'user-9', key: 'user:9', role: 'user' };
    assert.equal(
      app._testAuth.canModifyUserCredentials({ sub: 'admin-2', role: 'admin' }, ownerDoc),
      false,
      'Secondary admin must NOT be allowed to modify owner credentials'
    );
    assert.equal(
      app._testAuth.canModifyUserCredentials({ sub: 'owner-1', role: 'admin' }, ownerDoc),
      true,
      'Owner may modify own credentials'
    );
    assert.equal(
      app._testAuth.canModifyUserCredentials({ sub: 'admin-2', role: 'admin' }, regularUserDoc),
      true,
      'Secondary admin may modify non-owner user credentials'
    );

    // 10. Sliding token refresh preserves maxExpiresAt & rejects past max lifetime
    assert.ok(loginRes.json.maxExpiresAt >= loginRes.json.expiresAt, 'Login must return maxExpiresAt');
    const refreshRes = await request(server, 'POST', '/api/auth/refresh', {
      Authorization: `Bearer ${loginRes.json.token}`
    });
    assert.equal(refreshRes.status, 200, 'Valid session must refresh cleanly');
    assert.ok(refreshRes.json.token && refreshRes.json.token.includes('.'));
    assert.equal(refreshRes.json.maxExpiresAt, loginRes.json.maxExpiresAt, 'Refresh must preserve original maxExpiresAt');

    const pastMaxToken = app._testAuth.signSession(
      { _id: 'in-memory-owner', username: 'admin', role: 'admin', key: 'owner', tokenVersion: 1 },
      null,
      60000,
      Date.now() - 1000
    );
    const pastMaxRes = await request(server, 'POST', '/api/auth/refresh', {
      Authorization: `Bearer ${pastMaxToken}`
    });
    assert.equal(pastMaxRes.status, 401, 'Token past max lifetime must be rejected');

    // 11. Gzip request body support & corrupt gzip rejection
    const gzLoginBody = zlib.gzipSync(Buffer.from(JSON.stringify({ username: 'admin', password: 'secret-pass' }), 'utf8'));
    const gzLoginRes = await requestRaw(
      server,
      'POST',
      '/api/auth/login',
      { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
      gzLoginBody
    );
    assert.equal(gzLoginRes.status, 200, 'Gzip-compressed JSON login body must succeed');
    assert.ok(gzLoginRes.json.token, 'Gzip login must issue a valid token');

    const badGzRes = await requestRaw(
      server,
      'POST',
      '/api/auth/login',
      { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
      Buffer.from('not-valid-gzip-data')
    );
    assert.equal(badGzRes.status, 400, 'Corrupt gzip payload must return 400');

    // 12. Pre-force-save backup preserves existing server state before overwrite
    const createdBackups = [];
    const fakeBackupModel = {
      create: async (doc) => {
        createdBackups.push(doc);
        return { _id: 'bk-1', ...doc };
      }
    };
    await app._testAuth.backupBeforeForceSave({
      stateKey: 'primary',
      existingDoc: { state: { version: 4, title: 'Before Force' } },
      backupModel: fakeBackupModel
    });
    assert.equal(createdBackups.length, 1, 'Force save must create a pre-force-save backup');
    assert.equal(createdBackups[0].tag, 'pre-force-save');
    assert.equal(createdBackups[0].branch, 'primary');
    assert.equal(createdBackups[0].state.title, 'Before Force');

    console.log('PASS: all 12 backend security, refresh, gzip & force-backup assertions succeeded!');
  } finally {
    server.close();
  }
})().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});

'use strict';
require('dotenv').config();

// DNS fix for Windows SRV queries
if (process.platform === 'win32') {
  try {
    const dns = require('node:dns');
    dns.setServers(['8.8.8.8', '1.1.1.1']);
  } catch (_) { }
}

const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const path = require('node:path');
const fs = require('node:fs');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const app = express();
const PORT = process.env.PORT || 3000;
const MONGODB_URI = process.env.MONGODB_URI;
const IS_PRODUCTION = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
const INSECURE_AUTH_SECRETS = new Set(['', 'change-this-hisaab-auth-secret', 'change-this-to-a-long-random-secret']);

function validateProductionEnv(env = process.env) {
  const isProd = env.NODE_ENV === 'production' || Boolean(env.VERCEL);
  if (!isProd) return { ok: true, errors: [] };
  const errors = [];
  const authSecret = String(env.HISAAB_AUTH_SECRET || '').trim();
  if (INSECURE_AUTH_SECRETS.has(authSecret) || authSecret.length < 16) {
    errors.push('HISAAB_AUTH_SECRET must be set to a strong random value (at least 16 characters) in production.');
  }
  const ownerPass = String(env.HISAAB_PASSWORD || '').trim();
  if (!ownerPass || ownerPass === 'admin') {
    errors.push('HISAAB_PASSWORD must be explicitly set and must not be the default "admin" in production.');
  }
  const recoveryPin = String(env.HISAAB_RECOVERY_PIN || '').trim();
  if (!recoveryPin || recoveryPin === '1234') {
    errors.push('HISAAB_RECOVERY_PIN must be explicitly set and must not be the default "1234" in production.');
  }
  return { ok: errors.length === 0, errors };
}

const prodEnvCheck = validateProductionEnv(process.env);
if (!prodEnvCheck.ok) {
  prodEnvCheck.errors.forEach(msg => console.error('FATAL:', msg));
  process.exit(1);
}
const ENV_AUTH_SECRET = String(process.env.HISAAB_AUTH_SECRET || '').trim();
const AUTH_SECRET = ENV_AUTH_SECRET || 'change-this-hisaab-auth-secret';
const OWNER_USERNAME = String(process.env.HISAAB_USERNAME || 'admin').trim();
const OWNER_PASSWORD = String(process.env.HISAAB_PASSWORD || 'admin');
const OWNER_RECOVERY_PIN = String(process.env.HISAAB_RECOVERY_PIN || '1234').trim();

// Middleware
// CORS: same-origin requests are always fine. In production, only origins listed in
// HISAAB_ALLOWED_ORIGINS may call the API cross-origin (localhost stays open for dev/testing).
const ALLOWED_ORIGINS = String(process.env.HISAAB_ALLOWED_ORIGINS || '').split(',').map(v => v.trim()).filter(Boolean);
app.use(cors(IS_PRODUCTION ? { origin: (origin, callback) => callback(null, !origin || ALLOWED_ORIGINS.includes(origin)) } : {}));

// Accept gzip-compressed JSON request bodies (e.g., from Android mobile sync) with a strict 50 MB decompressed cap
const MAX_GZIP_DECOMPRESSED_BYTES = 50 * 1024 * 1024;
app.use((req, res, next) => {
  const encoding = String(req.headers['content-encoding'] || '').trim().toLowerCase();
  if (encoding !== 'gzip') return next();
  const gunzip = zlib.createGunzip();
  const chunks = [];
  let totalBytes = 0;
  let responded = false;

  const fail = (status, message) => {
    if (responded) return;
    responded = true;
    req.unpipe(gunzip);
    gunzip.destroy();
    res.status(status).json({ status: 'error', message });
  };

  gunzip.on('data', (chunk) => {
    totalBytes += chunk.length;
    if (totalBytes > MAX_GZIP_DECOMPRESSED_BYTES) {
      return fail(413, 'Decompressed request payload exceeds 50 MB limit');
    }
    chunks.push(chunk);
  });
  gunzip.on('error', () => fail(400, 'Invalid gzip request body'));
  gunzip.on('end', () => {
    if (responded) return;
    responded = true;
    const raw = Buffer.concat(chunks).toString('utf8');
    if (!raw.trim()) {
      req.body = {};
      req._body = true;
      return next();
    }
    try {
      req.body = JSON.parse(raw);
      req._body = true;
      next();
    } catch (_) {
      res.status(400).json({ status: 'error', message: 'Invalid JSON inside gzip request body' });
    }
  });
  req.on('error', () => fail(400, 'Failed to read compressed request body'));
  req.pipe(gunzip);
});

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Block direct access to sensitive files, hidden dotfiles, and backend source files
app.use((req, res, next) => {
  try {
    const rawNormalized = path.normalize(decodeURIComponent(req.path)).replace(/^(\.\.[\/\\])+/, '');
    const safePath = rawNormalized.replace(/\\/g, '/');
    const lower = safePath.toLowerCase();

    if (
      lower.startsWith('/.') ||
      lower.includes('/.') ||
      /\.(env|json|cjs|sqlite|md|cmd|lock|yml|yaml|log)$/i.test(lower) ||
      /^\/(server|main|database|preload)\.js$/i.test(lower) ||
      /^\/(scratch|tests|scripts|node_modules|dist|\.git)(\/|$)/i.test(lower)
    ) {
      return res.status(404).send('Not Found');
    }
  } catch (_) {
    return res.status(400).send('Bad Request');
  }
  next();
});

// Serve static assets from assets/ directory only
app.use('/assets', express.static(path.join(__dirname, 'assets'), {
  dotfiles: 'deny',
  index: false,
  maxAge: '1d'
}));

// Whitelist of allowed root frontend static files
const ALLOWED_ROOT_FILES = new Set([
  'index.html',
  'guide.html',
  'receipt-image.html',
  'style.css',
  'ui.css',
  'journal.css',
  'khata.css',
  'dashboard.css',
  'receipt-export.css',
  'app.js',
  'ui.js',
  'journal.js',
  'khata.js',
  'dashboard.js',
  'theme-init.js',
  'dialog-fallback.js',
  'excel-export.js',
  'receipt-png.js',
  'thermal-print.js',
  'external-backup-ui.js',
  'auth.js',
  'urdu-amount.js',
  'mobile.css',
  'mobile.js'
]);

// Zero-dependency gzip for the text frontend (CSS/JS/HTML). The gzipped buffer is cached
// in memory and invalidated by mtime, so edits during development are still served fresh.
const COMPRESSIBLE_EXT = new Set(['.css', '.js', '.html', '.json', '.svg']);
const gzipCache = new Map();
function gzippedFile(absPath) {
  const stat = fs.statSync(absPath);
  const cached = gzipCache.get(absPath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.buf;
  const buf = zlib.gzipSync(fs.readFileSync(absPath), { level: 6 });
  gzipCache.set(absPath, { mtimeMs: stat.mtimeMs, size: stat.size, buf });
  return buf;
}
function sendStaticFile(req, res, absPath, cacheControl) {
  res.set('Cache-Control', cacheControl);
  const ext = path.extname(absPath).toLowerCase();
  if (COMPRESSIBLE_EXT.has(ext) && /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''))) {
    try {
      res.set('Content-Encoding', 'gzip');
      res.set('Vary', 'Accept-Encoding');
      res.type(ext);
      return res.send(gzippedFile(absPath));
    } catch (_) { /* fall back to an uncompressed send */ }
  }
  return res.sendFile(absPath);
}

function sendIndex(req, res) {
  return sendStaticFile(req, res, path.join(__dirname, 'index.html'), 'no-cache');
}

app.get('/:filename', (req, res, next) => {
  const filename = req.params.filename;
  if (filename === 'index.html') return sendIndex(req, res);
  if (ALLOWED_ROOT_FILES.has(filename)) {
    // Versioned assets (?v=<release>) are safe to cache forever; HTML must revalidate.
    const cacheControl = filename.endsWith('.html') ? 'no-cache'
      : req.query.v ? 'public, max-age=31536000, immutable'
      : 'public, max-age=3600';
    return sendStaticFile(req, res, path.join(__dirname, filename), cacheControl);
  }
  next();
});

// Serve index.html on root
app.get('/', (req, res) => {
  sendIndex(req, res);
});

// MongoDB connection caching for Serverless (Vercel) & local dev
let cachedDb = null;
async function connectDb() {
  if (cachedDb && mongoose.connection.readyState === 1) {
    return cachedDb;
  }
  const uri = process.env.MONGODB_URI || MONGODB_URI;
  if (!uri) {
    throw new Error('MONGODB_URI environment variable is missing.');
  }
  cachedDb = await mongoose.connect(uri, {
    bufferCommands: false,
    serverSelectionTimeoutMS: 8000
  });

  return cachedDb;
}

// 1. Health check (Public - responds immediately without requiring DB connection)
app.get('/api/health', (req, res) => {
  const isConnected = mongoose.connection.readyState === 1;
  res.json({
    status: 'ok',
    mongodb: isConnected ? 'connected' : 'disconnected',
    platform: process.env.VERCEL ? 'vercel' : 'local',
    timestamp: new Date().toISOString()
  });
});

// 1b. MongoDB Atlas Keep-Alive (Triggered by Vercel Weekly Cron to prevent M0 60-day auto-pause)
app.get('/api/keepalive', async (req, res) => {
  const cronSecret = String(process.env.CRON_SECRET || '').trim();
  if (cronSecret && req.headers.authorization !== `Bearer ${cronSecret}`) {
    return res.status(401).json({ status: 'unauthorized' });
  }
  try {
    await connectDb();
    await mongoose.connection.db.admin().ping();
    await HisaabState.estimatedDocumentCount();
    res.json({
      status: 'ok',
      mongodb: 'alive',
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    console.error('MongoDB keepalive failed:', err.message);
    res.status(500).json({ status: 'error', mongodb: 'unreachable' });
  }
});

// Database auto-connection middleware for state and backup endpoints only
const DB_REQUIRED_ROUTES = new Set(['/api/state', '/api/save', '/api/backup', '/api/backups']);
app.use(async (req, res, next) => {
  const needsDb = DB_REQUIRED_ROUTES.has(req.path) || req.path.startsWith('/api/backup/');
  if (needsDb) {
    // Validate request payloads BEFORE attempting database connection
    if (req.method === 'POST') {
      if (req.path === '/api/backup') {
        let state;
        try {
          state = require('./database').validateState(req.body ? req.body.state : null);
        } catch {
          return res.status(400).json({ status: 'error', message: 'Invalid backup' });
        }
        if (!state) return res.status(400).json({ status: 'error', message: 'Missing state' });
      } else if (req.path === '/api/save') {
        let state;
        try {
          state = require('./database').validateState(req.body ? req.body.state : null);
        } catch {
          return res.status(400).json({ status: 'error', message: 'Invalid state' });
        }
        if (!state) return res.status(400).json({ status: 'error', message: 'Missing state data' });
      }
    }

    try {
      await connectDb();
      next();
    } catch (err) {
      console.error('MongoDB connection error:', err);
      return res.status(500).json({
        status: 'error',
        message: 'MongoDB connection failed: ' + err.message
      });
    }
  } else {
    next();
  }
});

// MongoDB Schema for Hisaab state
const hisaabSchema = new mongoose.Schema(
  {
    key: { type: String, default: 'primary', unique: true },
    revision: { type: Number, default: 0 },
    state: { type: mongoose.Schema.Types.Mixed, required: true },
    updatedAt: { type: Date, default: Date.now }
  },
  { minimize: false }
);

const HisaabState = mongoose.models.HisaabState || mongoose.model('HisaabState', hisaabSchema);

// Backup Schema
const backupSchema = new mongoose.Schema(
  {
    branch: { type: String, default: 'primary' },
    tag: { type: String, default: 'manual' },
    state: { type: mongoose.Schema.Types.Mixed, required: true },
    createdAt: { type: Date, default: Date.now }
  },
  { minimize: false }
);

const HisaabBackup = mongoose.models.HisaabBackup || mongoose.model('HisaabBackup', backupSchema);

const authUserSchema = new mongoose.Schema({
  key: { type: String, default: () => 'user:' + crypto.randomUUID(), unique: true },
  username: { type: String, required: true, unique: true, trim: true },
  displayName: { type: String, default: '', trim: true },
  role: { type: String, enum: ['admin', 'user'], default: 'user' },
  active: { type: Boolean, default: true },
  stateKey: { type: String, default: '' },
  passwordHash: { type: String, required: true },
  passwordSalt: { type: String, required: true },
  recoveryPinHash: { type: String, default: '' },
  recoverySalt: { type: String, default: '' },
  tokenVersion: { type: Number, default: 1 },
  failedLoginAttempts: { type: Number, default: 0 },
  loginLockUntil: { type: Date, default: null },
  failedRecoveryAttempts: { type: Number, default: 0 },
  recoveryLockUntil: { type: Date, default: null },
  loginHistory: { type: Array, default: [] },
  lastSeenAt: { type: Date, default: null },
  typingTo: { type: String, default: '' },
  typingAt: { type: Date, default: null },
  chatPublicKey: { type: String, default: '' },
  fcmToken: { type: String, default: '' },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now }
}, { minimize: false });
const HisaabAuthUser = mongoose.models.HisaabAuthUser || mongoose.model('HisaabAuthUser', authUserSchema);

const chatMessageSchema = new mongoose.Schema({
  fromKey: { type: String, required: true, index: true },
  toKey: { type: String, required: true, index: true },
  fromUsername: { type: String, required: true },
  toUsername: { type: String, required: true },
  text: { type: String, required: true, trim: true, maxlength: 4500 },
  deliveredAt: { type: Date, default: null },
  readAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now, index: true }
}, { minimize: false });
chatMessageSchema.index({ fromKey: 1, toKey: 1, createdAt: -1 });
const HisaabChatMessage = mongoose.models.HisaabChatMessage || mongoose.model('HisaabChatMessage', chatMessageSchema);

const chatMediaRelaySchema = new mongoose.Schema({
  fromKey: { type: String, required: true, index: true },
  toKey: { type: String, required: true, index: true },
  fromUsername: { type: String, required: true },
  toUsername: { type: String, required: true },
  mediaType: { type: String, enum: ['image', 'voice'], required: true },
  durationMs: { type: Number, default: 0 },
  encryptedPayload: { type: String, required: true, maxlength: 2200000 },
  createdAt: { type: Date, default: Date.now, expires: 7 * 24 * 3600 }
}, { minimize: false });
const HisaabChatMediaRelay = mongoose.models.HisaabChatMediaRelay || mongoose.model('HisaabChatMediaRelay', chatMediaRelaySchema);

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
function getUserStateKey(user) {
  if (!user) return 'primary';
  if (user.stateKey) return user.stateKey;
  if (user.key === 'owner') return 'primary';
  return 'user:' + String(user._id);
}

const LOGIN_MAX_ATTEMPTS = 5;
const LOGIN_LOCK_MS = 15 * 60 * 1000;
const RECOVERY_MAX_ATTEMPTS = 3;
const RECOVERY_LOCK_MS = 30 * 60 * 1000;

function getClientMeta(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = (fwd || req.socket?.remoteAddress || 'unknown').replace(/^::ffff:/, '');
  const ua = String(req.headers['user-agent'] || '');
  const os = /Android/i.test(ua) ? 'Android'
    : /iPhone|iPad|iPod/i.test(ua) ? 'iOS'
    : /Windows/i.test(ua) ? 'Windows'
    : /Mac OS X|Macintosh/i.test(ua) ? 'macOS'
    : /Linux/i.test(ua) ? 'Linux'
    : 'Unknown OS';
  const browser = /Edg\//i.test(ua) ? 'Edge'
    : /Chrome\//i.test(ua) ? 'Chrome'
    : /Firefox\//i.test(ua) ? 'Firefox'
    : /Safari\//i.test(ua) ? 'Safari'
    : 'Browser';
  return { ip, device: `${os} · ${browser}` };
}

function appendLoginHistory(user, status, req) {
  const { ip, device } = getClientMeta(req);
  const prev = Array.isArray(user.loginHistory) ? user.loginHistory : [];
  user.loginHistory = [{ at: new Date().toISOString(), status, ip, device }, ...prev].slice(0, 15);
}

/* Atomically count a failed login/recovery attempt so parallel requests
   cannot bypass the lockout. Returns { locked, fails }. */
async function registerFailedAttempt(user, kind, req) {
  const isLogin = kind === 'login';
  const failField = isLogin ? 'failedLoginAttempts' : 'failedRecoveryAttempts';
  const lockField = isLogin ? 'loginLockUntil' : 'recoveryLockUntil';
  const maxAttempts = isLogin ? LOGIN_MAX_ATTEMPTS : RECOVERY_MAX_ATTEMPTS;
  const lockMs = isLogin ? LOGIN_LOCK_MS : RECOVERY_LOCK_MS;
  const historyStatus = isLogin ? 'failed' : 'recovery-failed';
  const lockedStatus = isLogin ? 'locked' : 'recovery-locked';
  if (mongoose.connection.readyState === 1 && mongoose.isValidObjectId(user._id)) {
    const updated = await HisaabAuthUser.findOneAndUpdate(
      { _id: user._id },
      { $inc: { [failField]: 1 } },
      { returnDocument: 'after' }
    ).lean();
    const fails = Number(updated?.[failField] || 0);
    if (fails >= maxAttempts) {
      const lockUntil = new Date(Date.now() + lockMs);
      const lockedDoc = await HisaabAuthUser.findOneAndUpdate(
        { _id: user._id, [failField]: { $gte: maxAttempts } },
        { $set: { [failField]: 0, [lockField]: lockUntil } },
        { returnDocument: 'after' }
      ).lean();
      if (lockedDoc) {
        const { ip, device } = getClientMeta(req);
        await HisaabAuthUser.updateOne({ _id: user._id }, {
          $push: { loginHistory: { $each: [{ at: new Date().toISOString(), status: lockedStatus, ip, device }], $position: 0, $slice: 15 } }
        });
        return { locked: true, fails };
      }
      return { locked: true, fails };
    }
    const { ip, device } = getClientMeta(req);
    await HisaabAuthUser.updateOne({ _id: user._id }, {
      $push: { loginHistory: { $each: [{ at: new Date().toISOString(), status: historyStatus, ip, device }], $position: 0, $slice: 15 } }
    });
    return { locked: false, fails };
  }
  /* In-memory owner fallback (dev only): single process, plain increment. */
  const fails = Number(user[failField] || 0) + 1;
  if (fails >= maxAttempts) {
    user[failField] = 0;
    user[lockField] = new Date(Date.now() + lockMs);
    appendLoginHistory(user, lockedStatus, req);
    return { locked: true, fails };
  }
  user[failField] = fails;
  appendLoginHistory(user, historyStatus, req);
  return { locked: false, fails };
}

function hashPassword(password, salt) {
  return crypto.pbkdf2Sync(String(password).trim(), String(salt), 120000, 32, 'sha256').toString('hex');
}
const SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours sliding window
const SESSION_MAX_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000; // 7 days hard maximum session lifetime

function canModifyUserCredentials(actorAuth, targetUser) {
  if (!actorAuth || !targetUser) return false;
  if (targetUser.key === 'owner') {
    return String(actorAuth.sub || '') === String(targetUser._id || '');
  }
  return true;
}

function signSession(user, viewAs = null, ttlMs = SESSION_TTL_MS, maxExp = null) {
  const tv = Number(user.tokenVersion || 1);
  const role = user.role || (user.key === 'owner' ? 'admin' : 'user');
  const stateKey = getUserStateKey(user);
  const safeViewAs = (role === 'admin' && viewAs && viewAs.stateKey)
    ? { userId: String(viewAs.userId || ''), stateKey: String(viewAs.stateKey), username: String(viewAs.username || ''), displayName: String(viewAs.displayName || viewAs.username || '') }
    : null;
  const now = Date.now();
  const resolvedMaxExp = typeof maxExp === 'number' ? maxExp : (now + SESSION_MAX_LIFETIME_MS);
  const exp = ttlMs > 0 ? Math.min(now + ttlMs, resolvedMaxExp) : (now + ttlMs);
  const payload = Buffer.from(JSON.stringify({
    sub: String(user._id),
    username: user.username,
    displayName: user.displayName || user.username,
    role,
    isAdmin: role === 'admin',
    stateKey,
    viewAs: safeViewAs,
    tv,
    iat: now,
    exp,
    maxExp: resolvedMaxExp
  })).toString('base64url');
  const sig = crypto.createHmac('sha256', AUTH_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}
function verifySignedToken(token) {
  if (!token || typeof token !== 'string') return null;
  const [payload, signature] = token.split('.');
  if (!payload || !signature) return null;
  const expected = crypto.createHmac('sha256', AUTH_SECRET).update(payload).digest('base64url');
  if (signature.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    const now = Date.now();
    if (!(data.exp > now)) return null;
    if (typeof data.maxExp === 'number' && !(data.maxExp > now)) return null;
    return data;
  } catch (_) { return null; }
}
function readBearerToken(req) {
  const authHeader = String(req.headers.authorization || '').trim();
  if (!/^Bearer\s+/i.test(authHeader)) return null;
  const token = authHeader.replace(/^Bearer\s+/i, '').trim();
  return verifySignedToken(token);
}
function readSession(req) {
  const bearer = readBearerToken(req);
  if (bearer) return bearer;
  const raw = String(req.headers.cookie || '').split(';').map(v => v.trim()).find(v => v.startsWith('hisaab_session='));
  if (!raw) return null;
  const token = raw.slice('hisaab_session='.length);
  return verifySignedToken(token);
}
let inMemoryOwner = null;

async function ensureOwnerUser() {
  if (mongoose.connection.readyState === 1) {
    const existing = await HisaabAuthUser.findOne({ key: 'owner' });
    if (existing) {
      let dirty = false;
      if (!existing.recoveryPinHash || !existing.recoverySalt) {
        const recSalt = crypto.randomBytes(16).toString('hex');
        existing.recoverySalt = recSalt;
        existing.recoveryPinHash = hashPassword(OWNER_RECOVERY_PIN, recSalt);
        dirty = true;
      }
      if (!existing.tokenVersion) { existing.tokenVersion = 1; dirty = true; }
      if (existing.role !== 'admin') { existing.role = 'admin'; dirty = true; }
      if (existing.stateKey !== 'primary') { existing.stateKey = 'primary'; dirty = true; }
      if (existing.active === undefined) { existing.active = true; dirty = true; }
      if (dirty) await existing.save();
      return existing;
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const recSalt = crypto.randomBytes(16).toString('hex');
    return HisaabAuthUser.create({
      key: 'owner',
      username: OWNER_USERNAME,
      displayName: 'Admin',
      role: 'admin',
      active: true,
      stateKey: 'primary',
      passwordSalt: salt,
      passwordHash: hashPassword(OWNER_PASSWORD, salt),
      recoverySalt: recSalt,
      recoveryPinHash: hashPassword(OWNER_RECOVERY_PIN, recSalt),
      tokenVersion: 1,
      failedLoginAttempts: 0,
      loginLockUntil: null,
      failedRecoveryAttempts: 0,
      recoveryLockUntil: null,
      loginHistory: []
    });
  }
  if (IS_PRODUCTION) {
    throw new Error('MongoDB connection is required in production (in-memory owner is disabled).');
  }
  if (!inMemoryOwner) {
    const salt = crypto.randomBytes(16).toString('hex');
    const recSalt = crypto.randomBytes(16).toString('hex');
    inMemoryOwner = {
      _id: 'in-memory-owner',
      key: 'owner',
      username: OWNER_USERNAME,
      displayName: 'Admin',
      role: 'admin',
      active: true,
      stateKey: 'primary',
      passwordSalt: salt,
      passwordHash: hashPassword(OWNER_PASSWORD, salt),
      recoverySalt: recSalt,
      recoveryPinHash: hashPassword(OWNER_RECOVERY_PIN, recSalt),
      tokenVersion: 1,
      failedLoginAttempts: 0,
      loginLockUntil: null,
      failedRecoveryAttempts: 0,
      recoveryLockUntil: null,
      loginHistory: []
    };
  }
  return inMemoryOwner;
}
async function findUserByUsername(username) {
  await ensureOwnerUser();
  const clean = String(username || '').trim();
  if (!clean) return null;
  if (mongoose.connection.readyState === 1) {
    return HisaabAuthUser.findOne({ username: new RegExp('^' + escapeRegex(clean) + '$', 'i') });
  }
  if (inMemoryOwner && inMemoryOwner.username.toLowerCase() === clean.toLowerCase()) return inMemoryOwner;
  return null;
}
async function findUserBySession(session) {
  if (!session) return null;
  if (mongoose.connection.readyState === 1) {
    if (mongoose.isValidObjectId(session.sub)) {
      const u = await HisaabAuthUser.findById(session.sub);
      if (u) return u;
    }
    if (session.username) {
      return HisaabAuthUser.findOne({ username: new RegExp('^' + escapeRegex(session.username) + '$', 'i') });
    }
    return null;
  }
  return ensureOwnerUser();
}
function authCookie(res, token) {
  const maxAgeSec = Math.floor(SESSION_TTL_MS / 1000);
  res.setHeader('Set-Cookie', `hisaab_session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAgeSec}${process.env.VERCEL ? '; Secure' : ''}`);
}
function clearAuthCookie(res) {
  res.setHeader('Set-Cookie', `hisaab_session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0${process.env.VERCEL ? '; Secure' : ''}`);
}
async function verifyActiveSession(req) {
  const session = readSession(req);
  if (!session) return null;
  try {
    // Always connect to MongoDB first when configured or in production, and fail closed if unavailable.
    if (IS_PRODUCTION || process.env.MONGODB_URI || MONGODB_URI) {
      await connectDb();
      if (mongoose.connection.readyState !== 1) return { __dbUnavailable: true };
    }
    if (mongoose.connection.readyState === 1) {
      let user = null;
      if (mongoose.isValidObjectId(session.sub)) {
        user = await HisaabAuthUser.findById(session.sub).select('username displayName role active stateKey key tokenVersion').lean();
      } else {
        user = await HisaabAuthUser.findOne({ key: 'owner' }).select('username displayName role active stateKey key tokenVersion').lean();
      }
      if (!user || user.active === false) return null;
      if (Number(user.tokenVersion || 1) !== Number(session.tv || 1)) return null;
      const role = user.role || (user.key === 'owner' ? 'admin' : 'user');
      const activeViewAs = (role === 'admin' && session.viewAs && session.viewAs.stateKey) ? session.viewAs : null;
      return {
        ...session,
        username: user.username,
        displayName: user.displayName || user.username,
        role,
        isAdmin: role === 'admin',
        viewAs: activeViewAs,
        stateKey: activeViewAs ? activeViewAs.stateKey : getUserStateKey(user)
      };
    } else if (!IS_PRODUCTION && inMemoryOwner) {
      if (String(session.sub) !== String(inMemoryOwner._id)) return null;
      if (inMemoryOwner.active === false || Number(inMemoryOwner.tokenVersion || 1) !== Number(session.tv || 1)) return null;
      const role = inMemoryOwner.role || 'admin';
      return { ...session, role, isAdmin: role === 'admin', stateKey: 'primary', displayName: inMemoryOwner.displayName || inMemoryOwner.username };
    }
  } catch (_) {
    return { __dbUnavailable: true };
  }
  // Fail closed: never trust a token-only fallback without backing user verification.
  return null;
}
// Every protected API route requires a valid per-user expiring Bearer token or HttpOnly session cookie.
async function requireAuth(req, res, next) {
  const session = await verifyActiveSession(req);
  if (session && session.__dbUnavailable) {
    return res.status(503).json({ status: 'unavailable', message: 'Database temporarily unavailable, please retry.' });
  }
  if (!session) {
    clearAuthCookie(res);
    return res.status(401).json({ status: 'unauthorized', message: 'Login required' });
  }
  req.auth = session;
  next();
}
function requireAdmin(req, res, next) {
  if (!req.auth || req.auth.role !== 'admin' || req.auth.isAdmin !== true) {
    return res.status(403).json({ status: 'forbidden', message: 'Admin access required' });
  }
  next();
}

app.post('/api/auth/login', async (req, res) => {
  try {
    const username = String(req.body?.username || '').trim();
    const password = String(req.body?.password || '');
    if (!username || !password) {
      return res.status(401).json({ status: 'error', message: 'Invalid username or password' });
    }

    try {
      if (process.env.MONGODB_URI || MONGODB_URI) {
        await connectDb();
      }
    } catch (_) { }

    const user = await findUserByUsername(username);
    if (!user) {
      return res.status(401).json({ status: 'error', message: 'Invalid username or password.' });
    }
    if (user.active === false) {
      return res.status(403).json({ status: 'suspended', message: 'This account has been suspended by the administrator.' });
    }
    const now = Date.now();
    if (user.loginLockUntil && new Date(user.loginLockUntil).getTime() > now) {
      const minsLeft = Math.max(1, Math.ceil((new Date(user.loginLockUntil).getTime() - now) / 60000));
      return res.status(429).json({
        status: 'locked',
        message: `Too many failed attempts. Account locked for ${minsLeft} minute(s).`
      });
    }

    const candidate = hashPassword(password, user.passwordSalt);
    const valid = candidate.length === user.passwordHash.length &&
      crypto.timingSafeEqual(Buffer.from(candidate), Buffer.from(user.passwordHash));

    if (!valid) {
      const attempt = await registerFailedAttempt(user, 'login', req);
      if (attempt.locked) {
        return res.status(429).json({
          status: 'locked',
          message: 'Too many failed attempts. Account locked for 15 minutes.'
        });
      }
      const left = LOGIN_MAX_ATTEMPTS - attempt.fails;
      return res.status(401).json({
        status: 'error',
        message: `Invalid username or password (${left} attempt${left === 1 ? '' : 's'} remaining).`
      });
    }

    user.failedLoginAttempts = 0;
    user.loginLockUntil = null;
    appendLoginHistory(user, 'success', req);
    if (typeof user.save === 'function') await user.save();
    const role = user.role || (user.key === 'owner' ? 'admin' : 'user');
    const maxExpiresAt = Date.now() + SESSION_MAX_LIFETIME_MS;
    const token = signSession(user, null, SESSION_TTL_MS, maxExpiresAt);
    const expiresAt = Math.min(Date.now() + SESSION_TTL_MS, maxExpiresAt);
    authCookie(res, token);
    res.json({
      status: 'ok',
      username: user.username,
      displayName: user.displayName || user.username,
      role,
      isAdmin: role === 'admin',
      token,
      expiresAt,
      maxExpiresAt,
      expiresIn: Math.floor((expiresAt - Date.now()) / 1000),
      ownerKey: getUserStateKey(user)
    });
  } catch (error) { res.status(500).json({ status: 'error', message: 'Authentication service unavailable' }); }
});
app.post('/api/auth/refresh', requireAuth, async (req, res) => {
  try {
    const now = Date.now();
    const maxExp = Number(req.auth?.maxExp || 0);
    if (!maxExp || now >= maxExp) {
      clearAuthCookie(res);
      return res.status(401).json({ status: 'expired', message: 'Maximum session lifetime reached. Please sign in again.' });
    }
    const user = await findUserBySession(req.auth);
    if (!user || user.active === false) {
      clearAuthCookie(res);
      return res.status(401).json({ status: 'unauthorized', message: 'Account is no longer active.' });
    }
    const remainingMs = maxExp - now;
    const nextTtlMs = Math.min(SESSION_TTL_MS, remainingMs);
    const token = signSession(user, req.auth.viewAs || null, nextTtlMs, maxExp);
    const expiresAt = Math.min(now + nextTtlMs, maxExp);
    const role = user.role || (user.key === 'owner' ? 'admin' : 'user');
    authCookie(res, token);
    res.json({
      status: 'ok',
      username: user.username,
      displayName: user.displayName || user.username,
      role,
      isAdmin: role === 'admin',
      token,
      expiresAt,
      maxExpiresAt: maxExp,
      expiresIn: Math.max(0, Math.floor((expiresAt - now) / 1000))
    });
  } catch (error) {
    res.status(500).json({ status: 'error', message: 'Could not refresh session.' });
  }
});
app.post('/api/auth/change-password', requireAuth, async (req, res) => {
  try {
    try {
      if (process.env.MONGODB_URI || MONGODB_URI) {
        await connectDb();
      }
    } catch (_) { }
    const user = await findUserBySession(req.auth);
    const currentPassword = String(req.body?.currentPassword || '').trim();
    const newPassword = String(req.body?.newPassword || '').trim();
    const newUsername = String(req.body?.newUsername || '').trim();
    const newPin = String(req.body?.newPin || '').trim();
    if (!user) return res.status(400).json({ status: 'error', message: 'User account not found.' });
    if (!canModifyUserCredentials(req.auth, user)) {
      return res.status(403).json({ status: 'forbidden', message: 'Only the primary owner can modify owner credentials.' });
    }
    if (newPassword && newPassword.length < 4) {
      return res.status(400).json({ status: 'error', message: 'New password must be at least 4 characters.' });
    }
    if (newPin && !/^\d{4,8}$/.test(newPin)) {
      return res.status(400).json({ status: 'error', message: 'New Recovery PIN must be 4 to 8 digits.' });
    }
    if (!newPassword && !newUsername && !newPin) {
      return res.status(400).json({ status: 'error', message: 'No changes provided.' });
    }
    const currentHash = hashPassword(currentPassword, user.passwordSalt);
    const validCurrent = currentHash.length === user.passwordHash.length &&
      crypto.timingSafeEqual(Buffer.from(currentHash), Buffer.from(user.passwordHash));
    if (!validCurrent) return res.status(401).json({ status: 'error', message: 'Current password is incorrect.' });
    const callerIsAdmin = user.key === 'owner' || user.role === 'admin';
    let previousUsername = '';
    if (newUsername && newUsername.toLowerCase() !== user.username.toLowerCase()) {
      if (!callerIsAdmin) {
        return res.status(403).json({ status: 'error', message: 'Only admin can change username.' });
      }
      const taken = await findUserByUsername(newUsername);
      if (taken && String(taken._id) !== String(user._id)) {
        return res.status(409).json({ status: 'error', message: 'Username is already taken.' });
      }
      previousUsername = user.username;
      user.username = newUsername;
    }
    if (newPassword) {
      const salt = crypto.randomBytes(16).toString('hex');
      user.passwordSalt = salt;
      user.passwordHash = hashPassword(newPassword, salt);
    }
    if (newPin) {
      const recSalt = crypto.randomBytes(16).toString('hex');
      user.recoverySalt = recSalt;
      user.recoveryPinHash = hashPassword(newPin, recSalt);
    }
    if (newPassword || newUsername) {
      user.tokenVersion = Number(user.tokenVersion || 1) + 1;
    }
    user.updatedAt = new Date();
    appendLoginHistory(user, 'password-changed', req);
    if (typeof user.save === 'function') {
      await user.save();
    }
    if (previousUsername) await migrateChatUsername(previousUsername, user.username);
    const role = user.role || (user.key === 'owner' ? 'admin' : 'user');
    const token = signSession(user);
    const expiresAt = Date.now() + SESSION_TTL_MS;
    authCookie(res, token);
    res.json({
      status: 'ok',
      username: user.username,
      role,
      isAdmin: role === 'admin',
      token,
      expiresAt,
      expiresIn: Math.floor(SESSION_TTL_MS / 1000)
    });
  } catch (error) { res.status(500).json({ status: 'error', message: 'Account settings could not be updated.' }); }
});
app.post('/api/auth/recover', async (req, res) => {
  try {
    try {
      if (process.env.MONGODB_URI || MONGODB_URI) {
        await connectDb();
      }
    } catch (_) { }
    const username = String(req.body?.username || '').trim();
    const pin = String(req.body?.pin || '').trim();
    const newPassword = String(req.body?.newPassword || '').trim();
    if (!username || !pin || !newPassword) {
      return res.status(400).json({ status: 'error', message: 'Please provide username, Recovery PIN, and new password.' });
    }
    if (newPassword.length < 4) {
      return res.status(400).json({ status: 'error', message: 'New password must be at least 4 characters.' });
    }
    const user = await findUserByUsername(username);
    if (!user) {
      return res.status(401).json({ status: 'error', message: 'Incorrect username or Recovery PIN.' });
    }
    if (user.active === false) {
      return res.status(403).json({ status: 'suspended', message: 'This account has been suspended by the administrator.' });
    }
    const now = Date.now();
    if (user.recoveryLockUntil && new Date(user.recoveryLockUntil).getTime() > now) {
      const minsLeft = Math.max(1, Math.ceil((new Date(user.recoveryLockUntil).getTime() - now) / 60000));
      return res.status(429).json({
        status: 'locked',
        message: `Too many failed recovery attempts. Try again in ${minsLeft} minute(s).`
      });
    }
    const recSalt = user.recoverySalt || user.passwordSalt;
    const expectedPinHash = user.recoveryPinHash || (user.key === 'owner' ? hashPassword(OWNER_RECOVERY_PIN, recSalt) : '');
    const candidatePinHash = hashPassword(pin, recSalt);
    const validPin = Boolean(expectedPinHash) && candidatePinHash.length === expectedPinHash.length &&
      crypto.timingSafeEqual(Buffer.from(candidatePinHash), Buffer.from(expectedPinHash));
    if (!validPin) {
      const attempt = await registerFailedAttempt(user, 'recovery', req);
      if (attempt.locked) {
        return res.status(429).json({
          status: 'locked',
          message: 'Too many failed recovery attempts. Locked for 30 minutes.'
        });
      }
      return res.status(401).json({ status: 'error', message: 'Incorrect username or Recovery PIN.' });
    }
    const salt = crypto.randomBytes(16).toString('hex');
    user.passwordSalt = salt;
    user.passwordHash = hashPassword(newPassword, salt);
    user.failedRecoveryAttempts = 0;
    user.recoveryLockUntil = null;
    user.failedLoginAttempts = 0;
    user.loginLockUntil = null;
    user.tokenVersion = Number(user.tokenVersion || 1) + 1;
    user.updatedAt = new Date();
    appendLoginHistory(user, 'recovered', req);
    if (typeof user.save === 'function') {
      await user.save();
    }
    const role = user.role || (user.key === 'owner' ? 'admin' : 'user');
    const token = signSession(user);
    const expiresAt = Date.now() + SESSION_TTL_MS;
    authCookie(res, token);
    res.json({
      status: 'ok',
      username: user.username,
      role,
      isAdmin: role === 'admin',
      token,
      expiresAt,
      expiresIn: Math.floor(SESSION_TTL_MS / 1000)
    });
  } catch (error) {
    res.status(500).json({ status: 'error', message: 'Password recovery service unavailable.' });
  }
});
app.get('/api/auth/status', async (req, res) => {
  try {
    if (process.env.MONGODB_URI || MONGODB_URI) {
      await connectDb();
    }
  } catch (_) {}
  const session = await verifyActiveSession(req);
  if (!session) clearAuthCookie(res);
  res.json({
    isAuthenticated: !!session,
    username: session?.username || null,
    displayName: session?.displayName || null,
    role: session?.role || null,
    isAdmin: session?.role === 'admin',
    viewAs: session?.viewAs || null
  });
});
app.post('/api/auth/logout', (req, res) => {
  clearAuthCookie(res);
  res.json({ status: 'ok' });
});
app.post('/api/auth/logout-all', requireAuth, async (req, res) => {
  try {
    try {
      if (process.env.MONGODB_URI || MONGODB_URI) {
        await connectDb();
      }
    } catch (_) {}
    const user = await findUserBySession(req.auth);
    if (user) {
      user.tokenVersion = Number(user.tokenVersion || 1) + 1;
      user.updatedAt = new Date();
      appendLoginHistory(user, 'logout-all', req);
      if (typeof user.save === 'function') await user.save();
    }
    clearAuthCookie(res);
    res.json({ status: 'ok' });
  } catch (error) {
    res.status(500).json({ status: 'error', message: 'Could not revoke sessions.' });
  }
});
app.get('/api/auth/history', requireAuth, async (req, res) => {
  try {
    try {
      if (process.env.MONGODB_URI || MONGODB_URI) {
        await connectDb();
      }
    } catch (_) {}
    const user = await findUserBySession(req.auth);
    res.json({
      status: 'ok',
      history: Array.isArray(user?.loginHistory) ? user.loginHistory : []
    });
  } catch (error) {
    res.status(500).json({ status: 'error', message: 'Could not load login history.' });
  }
});

// ======================== Admin Multi-Tenant Users API ========================
app.get('/api/admin/users', requireAuth, requireAdmin, async (req, res) => {
  try {
    await connectDb();
    await ensureOwnerUser();
    const users = await HisaabAuthUser.find({})
      .select('key username displayName role active stateKey createdAt updatedAt loginHistory')
      .sort({ createdAt: 1 })
      .lean();
    const states = await HisaabState.find({}, { key: 1, revision: 1, state: 1, updatedAt: 1 }).lean();
    const stateMap = new Map(states.map(s => [s.key, s]));
    const list = users.map(u => {
      const sKey = getUserStateKey(u);
      const doc = stateMap.get(sKey);
      const st = doc?.state || {};
      const lastSuccess = Array.isArray(u.loginHistory) ? u.loginHistory.find(h => h.status === 'success') : null;
      const isAdmin = u.key === 'owner' || u.role === 'admin';
      return {
        id: String(u._id),
        isOwner: u.key === 'owner',
        isAdmin,
        username: u.username,
        displayName: u.displayName || u.username,
        role: u.role || (u.key === 'owner' ? 'admin' : 'user'),
        active: u.active !== false,
        createdAt: u.createdAt || u.updatedAt || null,
        updatedAt: doc?.updatedAt || u.updatedAt || null,
        lastLoginAt: lastSuccess?.at || null,
        lastLoginDevice: lastSuccess?.device || null,
        revision: doc?.revision || 0,
        partyCount: Array.isArray(st.branches) ? st.branches.length : 0,
        registerCount: Array.isArray(st.rows) ? st.rows.length : 0,
        journalCount: Array.isArray(st.journal?.rows) ? st.journal.rows.length : 0,
        khataCount: Array.isArray(st.khatas) ? st.khatas.length : 0,
        profilePhotoBase64: typeof st.profilePhotoBase64 === 'string' ? st.profilePhotoBase64.slice(0, 120000) : ''
      };
    });
    res.json({ status: 'ok', users: list });
  } catch (error) {
    res.status(500).json({ status: 'error', message: 'Could not load users.' });
  }
});

app.post('/api/admin/users', requireAuth, requireAdmin, async (req, res) => {
  try {
    await connectDb();
    const username = String(req.body?.username || '').trim();
    const displayName = String(req.body?.displayName || '').trim() || username;
    const password = String(req.body?.password || '').trim();
    const recoveryPin = String(req.body?.recoveryPin || '').trim();
    const role = req.body?.role === 'admin' ? 'admin' : 'user';

    if (!username || username.length < 3 || !/^[a-zA-Z0-9._-]+$/.test(username)) {
      return res.status(400).json({ status: 'error', message: 'Username must be 3+ characters (letters, numbers, . _ -).' });
    }
    if (password.length < 4) {
      return res.status(400).json({ status: 'error', message: 'Password must be at least 4 characters.' });
    }
    if (recoveryPin && !/^\d{4,8}$/.test(recoveryPin)) {
      return res.status(400).json({ status: 'error', message: 'Recovery PIN must be 4 to 8 digits.' });
    }
    const existing = await findUserByUsername(username);
    if (existing) {
      return res.status(409).json({ status: 'error', message: 'Username already exists.' });
    }

    const salt = crypto.randomBytes(16).toString('hex');
    const recSalt = recoveryPin ? crypto.randomBytes(16).toString('hex') : '';
    const uniqueKey = 'user:' + crypto.randomUUID();
    const created = await HisaabAuthUser.create({
      key: uniqueKey,
      username,
      displayName,
      role,
      active: true,
      stateKey: uniqueKey,
      passwordSalt: salt,
      passwordHash: hashPassword(password, salt),
      recoverySalt: recSalt,
      recoveryPinHash: recoveryPin ? hashPassword(recoveryPin, recSalt) : '',
      tokenVersion: 1,
      loginHistory: []
    });
    res.status(201).json({
      status: 'ok',
      username: created.username,
      user: {
        id: String(created._id),
        username: created.username,
        displayName: created.displayName,
        role: created.role,
        active: created.active
      }
    });
  } catch (error) {
    res.status(500).json({ status: 'error', message: 'Could not create user.' });
  }
});

app.patch('/api/admin/users/:id', requireAuth, requireAdmin, async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ status: 'error', message: 'Invalid user ID' });
  try {
    await connectDb();
    const user = await HisaabAuthUser.findById(req.params.id);
    if (!user) return res.status(404).json({ status: 'error', message: 'User not found' });

    if (typeof req.body?.active === 'boolean') {
      if (user.key === 'owner' || String(user._id) === String(req.auth.sub)) {
        return res.status(400).json({ status: 'error', message: 'Cannot suspend the primary admin account.' });
      }
      user.active = req.body.active;
      if (!user.active) user.tokenVersion = Number(user.tokenVersion || 1) + 1;
    }
    if (typeof req.body?.displayName === 'string' && req.body.displayName.trim()) {
      user.displayName = req.body.displayName.trim();
    }
    if (typeof req.body?.password === 'string' && req.body.password.trim()) {
      if (!canModifyUserCredentials(req.auth, user)) {
        return res.status(403).json({ status: 'forbidden', message: 'Only the primary owner can modify owner password, username, or PIN.' });
      }
      const np = req.body.password.trim();
      if (np.length < 4) return res.status(400).json({ status: 'error', message: 'Password must be at least 4 characters.' });
      const salt = crypto.randomBytes(16).toString('hex');
      user.passwordSalt = salt;
      user.passwordHash = hashPassword(np, salt);
      user.failedLoginAttempts = 0;
      user.loginLockUntil = null;
      user.tokenVersion = Number(user.tokenVersion || 1) + 1;
    }
    if (typeof req.body?.recoveryPin === 'string' && req.body.recoveryPin.trim()) {
      if (!canModifyUserCredentials(req.auth, user)) {
        return res.status(403).json({ status: 'forbidden', message: 'Only the primary owner can modify owner password, username, or PIN.' });
      }
      const pin = req.body.recoveryPin.trim();
      if (!/^\d{4,8}$/.test(pin)) return res.status(400).json({ status: 'error', message: 'Recovery PIN must be 4 to 8 digits.' });
      const recSalt = crypto.randomBytes(16).toString('hex');
      user.recoverySalt = recSalt;
      user.recoveryPinHash = hashPassword(pin, recSalt);
    }
    user.updatedAt = new Date();
    await user.save();
    res.json({ status: 'ok' });
  } catch (error) {
    res.status(500).json({ status: 'error', message: 'Could not update user.' });
  }
});

app.get('/api/admin/user-state/:username', requireAuth, requireAdmin, async (req, res) => {
  try {
    const target = String(req.params.username || '').trim();
    if (!target) return res.status(400).json({ status: 'error', message: 'Username required' });
    await connectDb();
    const user = await findUserByUsername(target);
    if (!user) return res.status(404).json({ status: 'error', message: 'User not found' });
    const sKey = getUserStateKey(user);
    const doc = await HisaabState.findOne({ key: sKey }).lean();
    if (!doc || !doc.state) {
      return res.json({ status: 'empty', username: user.username, state: null });
    }
    res.json({ status: 'ok', username: user.username, revision: doc.revision || 0, state: doc.state });
  } catch (error) {
    res.status(500).json({ status: 'error', message: error.message });
  }
});

app.post('/api/admin/view-user', requireAuth, requireAdmin, async (req, res) => {
  try {
    await connectDb();
    const adminUser = await findUserBySession(req.auth);
    if (!adminUser) return res.status(401).json({ status: 'unauthorized' });

    const targetId = req.body?.userId ? String(req.body.userId).trim() : '';
    if (!targetId) {
      authCookie(res, signSession(adminUser, null));
      return res.json({ status: 'ok', viewAs: null });
    }
    if (!mongoose.isValidObjectId(targetId)) {
      return res.status(400).json({ status: 'error', message: 'Invalid user ID' });
    }
    const target = await HisaabAuthUser.findById(targetId).select('username displayName key stateKey').lean();
    if (!target) return res.status(404).json({ status: 'error', message: 'User not found' });

    const viewAs = {
      userId: String(target._id),
      stateKey: getUserStateKey(target),
      username: target.username,
      displayName: target.displayName || target.username
    };
    authCookie(res, signSession(adminUser, viewAs));
    res.json({ status: 'ok', viewAs });
  } catch (error) {
    res.status(500).json({ status: 'error', message: 'Could not switch workspace.' });
  }
});

app.put('/api/admin/users/:id', requireAuth, requireAdmin, async (req, res) => {
  const param = String(req.params.id || '').trim();
  if (!param) return res.status(400).json({ status: 'error', message: 'Invalid user ID' });
  try {
    await connectDb();
    const user = mongoose.isValidObjectId(param)
      ? await HisaabAuthUser.findById(param)
      : await findUserByUsername(param);
    if (!user) return res.status(404).json({ status: 'error', message: 'User not found' });
    if (!canModifyUserCredentials(req.auth, user)) {
      return res.status(403).json({ status: 'forbidden', message: 'Only the primary owner can modify owner password, username, or PIN.' });
    }
    const newUsername = String(req.body?.newUsername || '').trim();
    const newPassword = String(req.body?.newPassword || '').trim();
    let previousUsername = '';
    if (!newUsername && !newPassword) {
      return res.status(400).json({ status: 'error', message: 'Provide a new username or password.' });
    }
    if (newPassword && newPassword.length < 4) {
      return res.status(400).json({ status: 'error', message: 'Password must be at least 4 characters.' });
    }
    if (newUsername && newUsername.toLowerCase() !== user.username.toLowerCase()) {
      if (newUsername.length < 2 || newUsername.length > 40) {
        return res.status(400).json({ status: 'error', message: 'Username must be 2 to 40 characters.' });
      }
      const taken = await findUserByUsername(newUsername);
      if (taken && String(taken._id) !== String(user._id)) {
        return res.status(409).json({ status: 'error', message: 'Username is already taken.' });
      }
      previousUsername = user.username;
      user.username = newUsername;
    }
    if (newPassword) {
      const salt = crypto.randomBytes(16).toString('hex');
      user.passwordSalt = salt;
      user.passwordHash = hashPassword(newPassword, salt);
    }
    user.tokenVersion = Number(user.tokenVersion || 1) + 1;
    user.updatedAt = new Date();
    if (typeof user.save === 'function') {
      await user.save();
    }
    if (previousUsername) await migrateChatUsername(previousUsername, user.username);
    res.json({ status: 'ok', username: user.username });
  } catch (error) {
    res.status(500).json({ status: 'error', message: 'Could not update user credentials.' });
  }
});

app.delete('/api/admin/users/:id', requireAuth, requireAdmin, async (req, res) => {
  const param = String(req.params.id || '').trim();
  if (!param) return res.status(400).json({ status: 'error', message: 'Invalid user ID' });
  try {
    await connectDb();
    const user = mongoose.isValidObjectId(param)
      ? await HisaabAuthUser.findById(param)
      : await findUserByUsername(param);
    if (!user) return res.status(404).json({ status: 'error', message: 'User not found' });
    if (user.key === 'owner' || String(user._id) === String(req.auth.sub)) {
      return res.status(400).json({ status: 'error', message: 'Cannot delete the primary admin account.' });
    }
    const sk = getUserStateKey(user);
    if (sk && sk !== 'primary') {
      await HisaabState.deleteOne({ key: sk });
      await HisaabBackup.deleteMany({ branch: sk });
    }
    await deleteChatForUser(user.username);
    await HisaabAuthUser.deleteOne({ _id: user._id });
    res.json({ status: 'ok' });
  } catch (error) {
    res.status(500).json({ status: 'error', message: 'Could not delete user.' });
  }
});

app.use('/api/state', requireAuth);
app.use('/api/save', requireAuth);
app.use('/api/backup', requireAuth);
app.use('/api/backups', requireAuth);

// ======================== API Endpoints ========================

// 2. Load state (Per-user isolated tenant workspace)
app.get('/api/state', async (req, res) => {
  try {
    const stateKey = req.auth?.stateKey || 'primary';
    const doc = await HisaabState.findOne({ key: stateKey });
    if (!doc || !doc.state) {
      return res.json({ status: 'empty', message: 'No saved state found yet' });
    }
    res.json({
      status: 'ok',
      revision: doc.revision || 0,
      state: doc.state,
      updatedAt: doc.updatedAt
    });
  } catch (error) {
    console.error('Failed to load state from MongoDB:', error);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

async function backupBeforeForceSave({ stateKey, existingDoc, backupModel = HisaabBackup }) {
  if (!existingDoc || !existingDoc.state) return null;
  const backup = await backupModel.create({
    branch: stateKey,
    state: existingDoc.state,
    tag: 'pre-force-save'
  });
  return backup;
}

// 3. Save state (Per-user isolated tenant workspace with Compare-And-Set / OCC)
app.post('/api/save', async (req, res) => {
  try {
    const stateKey = req.auth?.stateKey || 'primary';
    const { revision, force } = req.body;
    let state;
    try {
      state = require('./database').validateState(req.body.state);
    } catch {
      return res.status(400).json({ status: 'error', message: 'Invalid state' });
    }
    if (!state) {
      return res.status(400).json({ status: 'error', message: 'Missing state data' });
    }

    const doc = await HisaabState.findOne({ key: stateKey });

    // Explicit force overwrite: ALWAYS back up the current server state first so no data is lost
    if (force === true) {
      if (doc && doc.state) {
        await backupBeforeForceSave({ stateKey, existingDoc: doc });
      }
      const nextRevision = (doc ? (doc.revision || 0) : 0) + 1;
      const forced = await HisaabState.findOneAndUpdate(
        { key: stateKey },
        {
          key: stateKey,
          revision: nextRevision,
          state,
          updatedAt: new Date()
        },
        { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
      );
      return res.json({
        status: 'saved',
        revision: forced.revision,
        updatedAt: forced.updatedAt
      });
    }

    // Case 1: First-time state creation (no record exists yet)
    if (!doc) {
      try {
        const created = await HisaabState.create({
          key: stateKey,
          revision: 1,
          state,
          updatedAt: new Date()
        });
        return res.json({
          status: 'saved',
          revision: created.revision,
          updatedAt: created.updatedAt
        });
      } catch (err) {
        if (err.code !== 11000) throw err;
      }
    }

    // Case 2: Document exists. Enforce compare-and-set revision semantics.
    const currentDoc = doc || (await HisaabState.findOne({ key: stateKey }));
    const currentRevision = currentDoc ? (currentDoc.revision || 0) : 0;
    const clientRevision = Number.isSafeInteger(revision) ? Number(revision) : (revision !== undefined && !isNaN(Number(revision)) ? Number(revision) : null);

    if (clientRevision === null || clientRevision !== currentRevision) {
      return res.status(409).json({
        status: 'conflict',
        message: 'STALE_STATE: سرور پر موجود ڈیٹا کسی اور سیشن میں تبدیل ہو چکا ہے۔',
        serverRevision: currentRevision,
        clientRevision,
        serverState: currentDoc ? currentDoc.state : null,
        updatedAt: currentDoc ? currentDoc.updatedAt : new Date()
      });
    }

    // Atomic Compare-And-Set: Only update if revision still matches clientRevision
    const updated = await HisaabState.findOneAndUpdate(
      { key: stateKey, revision: currentRevision },
      {
        $set: {
          state,
          updatedAt: new Date()
        },
        $inc: { revision: 1 }
      },
      { returnDocument: 'after' }
    );

    if (!updated) {
      const latest = await HisaabState.findOne({ key: stateKey });
      return res.status(409).json({
        status: 'conflict',
        message: 'STALE_STATE: سرور پر موجود ڈیٹا کسی اور سیشن میں تبدیل ہو چکا ہے۔',
        serverRevision: latest ? (latest.revision || 0) : 0,
        clientRevision,
        serverState: latest ? latest.state : null,
        updatedAt: latest ? latest.updatedAt : new Date()
      });
    }

    res.json({
      status: 'saved',
      revision: updated.revision,
      updatedAt: updated.updatedAt
    });
  } catch (error) {
    console.error('Failed to save state to MongoDB:', error);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 4. Create backup in MongoDB (Isolated per user)
app.post('/api/backup', async (req, res) => {
  try {
    const stateKey = req.auth?.stateKey || 'primary';
    const { tag } = req.body;
    let state;
    try {
      state = require('./database').validateState(req.body.state);
    } catch {
      return res.status(400).json({ status: 'error', message: 'Invalid backup' });
    }
    if (!state) return res.status(400).json({ status: 'error', message: 'Missing state' });
    const backup = await HisaabBackup.create({ branch: stateKey, state, tag: tag || 'auto' });
    const keep = await HisaabBackup.find({ branch: stateKey }, '_id').sort({ _id: -1 }).limit(30);
    if (keep.length === 30) await HisaabBackup.deleteMany({ branch: stateKey, _id: { $lt: keep.at(-1)._id } });
    res.json({ status: 'ok', backupId: backup._id });
  } catch (error) {
    console.error('Failed to create backup:', error);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 5. List backups (Isolated per user)
app.get('/api/backups', async (req, res) => {
  try {
    const stateKey = req.auth?.stateKey || 'primary';
    const backups = await HisaabBackup.find({ branch: stateKey }, 'tag createdAt _id')
      .sort({ createdAt: -1 })
      .limit(30);
    res.json({ status: 'ok', backups });
  } catch (error) {
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 6. Get backup by id (Strictly verifies tenant ownership)
app.get('/api/backup/:id', async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ status: 'error', message: 'Invalid backup' });
  try {
    const stateKey = req.auth?.stateKey || 'primary';
    const backup = await HisaabBackup.findOne({ _id: req.params.id, branch: stateKey });
    if (!backup) return res.status(404).json({ status: 'error', message: 'Backup not found' });
    res.json({ status: 'ok', state: backup.state });
  } catch {
    res.status(500).json({ status: 'error', message: 'Could not read backup' });
  }
});

// ==================== IN-APP TEXT CHAT, PRESENCE & TYPING ====================
const CHAT_ONLINE_WINDOW_MS = 35 * 1000;
const CHAT_TYPING_WINDOW_MS = 5 * 1000;

function chatUserKey(username) {
  return String(username || '').trim().toLowerCase();
}

function pusherChannelKey(username) {
  /* Collision-free encoding: '_' and '.' (and any other character) map to
     distinct escape sequences, so 'a.b' and 'a_b' never share a channel.
     Plain [a-z0-9-] usernames are unchanged. Clients must use the same
     encoding when subscribing (same-deploy change). */
  return String(username || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, ch =>
    ch === '_' ? '_u' : ch === '.' ? '_d' : '_x' + ch.codePointAt(0).toString(16) + '_');
}

/* Move a user's chat history/media to their new username so history
   follows the same person and the old username starts clean. */
async function migrateChatUsername(oldUsername, newUsername) {
  const oldKey = chatUserKey(oldUsername);
  const newKey = chatUserKey(newUsername);
  if (!oldKey || !newKey || oldKey === newKey || mongoose.connection.readyState !== 1) return;
  await Promise.all([
    HisaabChatMessage.updateMany({ fromKey: oldKey }, { $set: { fromKey: newKey, fromUsername: newUsername } }),
    HisaabChatMessage.updateMany({ toKey: oldKey }, { $set: { toKey: newKey, toUsername: newUsername } }),
    HisaabChatMediaRelay.updateMany({ fromKey: oldKey }, { $set: { fromKey: newKey, fromUsername: newUsername } }),
    HisaabChatMediaRelay.updateMany({ toKey: oldKey }, { $set: { toKey: newKey, toUsername: newUsername } }),
    HisaabAuthUser.updateMany({ typingTo: oldUsername }, { $set: { typingTo: newUsername } })
  ]);
}

/* Delete a user's chat messages/media so a recreated username can never
   inherit the previous owner's history. */
async function deleteChatForUser(username) {
  const key = chatUserKey(username);
  if (!key || mongoose.connection.readyState !== 1) return;
  await Promise.all([
    HisaabChatMessage.deleteMany({ $or: [{ fromKey: key }, { toKey: key }] }),
    HisaabChatMediaRelay.deleteMany({ $or: [{ fromKey: key }, { toKey: key }] }),
    HisaabAuthUser.updateMany({ typingTo: username }, { $set: { typingTo: '', typingAt: null } })
  ]);
}

function getPusherConfig() {
  const appId = String(process.env.PUSHER_APP_ID || '').trim();
  const key = String(process.env.PUSHER_KEY || '').trim();
  const secret = String(process.env.PUSHER_SECRET || '').trim();
  const cluster = String(process.env.PUSHER_CLUSTER || '').trim();
  return {
    enabled: Boolean(appId && key && secret && cluster),
    appId,
    key,
    secret,
    cluster
  };
}

let cachedFcmAccessToken = '';
let cachedFcmAccessTokenExpMs = 0;

function getFirebaseServiceAccount() {
  const raw = String(process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    const projectId = String(parsed.project_id || '').trim();
    const clientEmail = String(parsed.client_email || '').trim();
    const privateKey = String(parsed.private_key || '').replace(/\\n/g, '\n').trim();
    if (!projectId || !clientEmail || !privateKey) return null;
    return { projectId, clientEmail, privateKey };
  } catch {
    return null;
  }
}

function base64UrlEncode(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

async function getFcmAccessToken() {
  const sa = getFirebaseServiceAccount();
  if (!sa) return null;
  const nowMs = Date.now();
  if (cachedFcmAccessToken && nowMs < cachedFcmAccessTokenExpMs - 60000) {
    return { token: cachedFcmAccessToken, projectId: sa.projectId };
  }
  const iat = Math.floor(nowMs / 1000);
  const exp = iat + 3600;
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = base64UrlEncode(JSON.stringify({
    iss: sa.clientEmail,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    iat,
    exp
  }));
  const signingInput = `${header}.${claim}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const sig = base64UrlEncode(signer.sign(sa.privateKey));
  const jwt = `${signingInput}.${sig}`;

  const resp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${encodeURIComponent(jwt)}`
  });
  if (!resp.ok) return null;
  const json = await resp.json();
  const accessToken = String(json?.access_token || '').trim();
  const expiresInSec = Number(json?.expires_in || 3600);
  if (!accessToken) return null;
  cachedFcmAccessToken = accessToken;
  cachedFcmAccessTokenExpMs = nowMs + expiresInSec * 1000;
  return { token: accessToken, projectId: sa.projectId };
}

async function sendFcmChatNotification(fcmToken, fromUsername, bodyText = 'New encrypted message') {
  const token = String(fcmToken || '').trim();
  if (!token) return;
  try {
    const auth = await getFcmAccessToken();
    if (!auth) return;
    const url = `https://fcm.googleapis.com/v1/projects/${auth.projectId}/messages:send`;
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.token}`
      },
      body: JSON.stringify({
        message: {
          token,
          data: {
            type: 'chat_message',
            fromUsername: String(fromUsername || ''),
            title: String(fromUsername || 'Hisaab Chat'),
            body: String(bodyText || 'New encrypted message')
          },
          android: {
            priority: 'HIGH'
          }
        }
      })
    });
    if (resp.status === 404 || resp.status === 410) {
      await HisaabAuthUser.updateMany({ fcmToken: token }, { $set: { fcmToken: '' } }).catch(() => {});
    }
  } catch {
    // Best-effort push; message is already persisted in MongoDB.
  }
}

async function triggerPusherEvent(channel, eventName, dataObj) {
  const cfg = getPusherConfig();
  if (!cfg.enabled) return;
  try {
    const bodyStr = JSON.stringify({
      name: eventName,
      channel,
      data: JSON.stringify(dataObj)
    });
    const bodyMd5 = crypto.createHash('md5').update(bodyStr, 'utf8').digest('hex');
    const authTimestamp = Math.floor(Date.now() / 1000).toString();
    const pathUrl = `/apps/${cfg.appId}/events`;
    const queryStr = `auth_key=${cfg.key}&auth_timestamp=${authTimestamp}&auth_version=1.0&body_md5=${bodyMd5}`;
    const stringToSign = `POST\n${pathUrl}\n${queryStr}`;
    const authSignature = crypto.createHmac('sha256', cfg.secret).update(stringToSign).digest('hex');
    const url = `https://api-${cfg.cluster}.pusher.com${pathUrl}?${queryStr}&auth_signature=${authSignature}`;
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: bodyStr
    });
  } catch {
    // Non-blocking: polling fallback remains active if Pusher is unreachable
  }
}

app.get('/api/chat/pusher-config', requireAuth, (req, res) => {
  const cfg = getPusherConfig();
  res.json({
    status: 'ok',
    enabled: cfg.enabled,
    key: cfg.enabled ? cfg.key : '',
    cluster: cfg.enabled ? cfg.cluster : ''
  });
});

app.post('/api/chat/pusher-auth', requireAuth, (req, res) => {
  const cfg = getPusherConfig();
  if (!cfg.enabled) return res.status(503).json({ status: 'error', message: 'Realtime not configured' });
  const socketId = String(req.body?.socket_id || '').trim();
  const channelName = String(req.body?.channel_name || '').trim();
  const meKey = pusherChannelKey(req.auth?.username);
  const expectedChannel = `private-user-${meKey}`;
  if (!socketId || channelName !== expectedChannel) {
    return res.status(403).json({ status: 'error', message: 'Forbidden channel' });
  }
  const sig = crypto.createHmac('sha256', cfg.secret).update(`${socketId}:${channelName}`).digest('hex');
  res.json({ auth: `${cfg.key}:${sig}` });
});

app.post('/api/chat/public-key', requireAuth, async (req, res) => {
  try {
    await connectDb();
    const meUsername = String(req.auth?.username || '').trim();
    const publicKey = String(req.body?.publicKey || '').trim();
    if (!meUsername || !publicKey || publicKey.length > 512) {
      return res.status(400).json({ status: 'error', message: 'Invalid public key' });
    }
    await HisaabAuthUser.updateOne(
      { username: new RegExp('^' + escapeRegex(meUsername) + '$', 'i') },
      { $set: { chatPublicKey: publicKey, lastSeenAt: new Date() } }
    );
    res.json({ status: 'ok' });
  } catch {
    res.status(500).json({ status: 'error', message: 'Could not save public key' });
  }
});

app.post('/api/chat/heartbeat', requireAuth, async (req, res) => {
  try {
    await connectDb();
    const meKey = chatUserKey(req.auth?.username);
    if (!meKey) return res.status(401).json({ status: 'error', message: 'Unauthorized' });
    const now = new Date();
    const update = { lastSeenAt: now };
    if (req.body && Object.prototype.hasOwnProperty.call(req.body, 'typingTo')) {
      const targetKey = chatUserKey(req.body.typingTo);
      update.typingTo = targetKey;
      update.typingAt = targetKey ? now : null;
    }
    await HisaabAuthUser.updateOne(
      { username: new RegExp('^' + escapeRegex(req.auth.username) + '$', 'i') },
      { $set: update }
    );
    if (req.body && Object.prototype.hasOwnProperty.call(req.body, 'typingTo')) {
      const targetKey = chatUserKey(req.body.typingTo);
      if (targetKey) {
        await triggerPusherEvent(`private-user-${pusherChannelKey(targetKey)}`, 'typing', {
          fromUsername: req.auth.username,
          isTyping: true
        });
      }
    }
    const unreadTotal = await HisaabChatMessage.countDocuments({ toKey: meKey, readAt: null });
    res.json({ status: 'ok', unreadTotal });
  } catch (error) {
    res.status(500).json({ status: 'error', message: 'Heartbeat failed' });
  }
});

app.get('/api/chat/threads', requireAuth, async (req, res) => {
  try {
    await connectDb();
    await ensureOwnerUser();
    const meUsername = String(req.auth?.username || '').trim();
    const meKey = chatUserKey(meUsername);
    if (!meKey) return res.status(401).json({ status: 'error', message: 'Unauthorized' });
    const nowMs = Date.now();

    // Mark caller as online
    await HisaabAuthUser.updateOne(
      { username: new RegExp('^' + escapeRegex(meUsername) + '$', 'i') },
      { $set: { lastSeenAt: new Date(nowMs) } }
    );

    const users = await HisaabAuthUser.find({ active: { $ne: false } })
      .select('key username role stateKey lastSeenAt typingTo typingAt chatPublicKey')
      .sort({ username: 1 })
      .lean();
    const states = await HisaabState.find({}, { key: 1, 'state.profilePhotoBase64': 1 }).lean();
    const photoMap = new Map(
      states.map(s => [
        s.key,
        typeof s.state?.profilePhotoBase64 === 'string' ? s.state.profilePhotoBase64.slice(0, 120000) : ''
      ])
    );

    const allMyMsgs = await HisaabChatMessage.find({
      $or: [{ fromKey: meKey }, { toKey: meKey }]
    })
      .sort({ createdAt: -1 })
      .limit(500)
      .lean();

    const lastByPeer = new Map();
    const unreadByPeer = new Map();
    let unreadTotal = 0;

    for (const m of allMyMsgs) {
      const peerKey = m.fromKey === meKey ? m.toKey : m.fromKey;
      if (!lastByPeer.has(peerKey)) {
        lastByPeer.set(peerKey, m);
      }
      if (m.toKey === meKey && !m.readAt) {
        unreadTotal++;
        unreadByPeer.set(peerKey, (unreadByPeer.get(peerKey) || 0) + 1);
      }
    }

    const threads = users
      .filter(u => chatUserKey(u.username) !== meKey)
      .map(u => {
        const pKey = chatUserKey(u.username);
        const sKey = getUserStateKey(u);
        const lastMsg = lastByPeer.get(pKey);
        const lastSeenMs = u.lastSeenAt ? new Date(u.lastSeenAt).getTime() : 0;
        const typingAtMs = u.typingAt ? new Date(u.typingAt).getTime() : 0;
        const isOnline = lastSeenMs > 0 && (nowMs - lastSeenMs) <= CHAT_ONLINE_WINDOW_MS;
        const isTyping = u.typingTo === meKey && typingAtMs > 0 && (nowMs - typingAtMs) <= CHAT_TYPING_WINDOW_MS;
        return {
          username: u.username,
          isAdmin: u.key === 'owner' || u.role === 'admin',
          profilePhotoBase64: photoMap.get(sKey) || '',
          chatPublicKey: u.chatPublicKey || '',
          isOnline,
          lastSeenMs,
          isTyping,
          unreadCount: unreadByPeer.get(pKey) || 0,
          lastMessage: lastMsg ? lastMsg.text : '',
          lastMessageFromMe: lastMsg ? lastMsg.fromKey === meKey : false,
          lastMessageAtMs: lastMsg ? new Date(lastMsg.createdAt).getTime() : 0
        };
      })
      .sort((a, b) => {
        if (b.lastMessageAtMs !== a.lastMessageAtMs) return b.lastMessageAtMs - a.lastMessageAtMs;
        if (a.isOnline !== b.isOnline) return a.isOnline ? -1 : 1;
        return a.username.localeCompare(b.username);
      });

    res.json({ status: 'ok', threads, unreadTotal });
  } catch (error) {
    res.status(500).json({ status: 'error', message: 'Could not load chat threads' });
  }
});

app.get('/api/chat/messages', requireAuth, async (req, res) => {
  try {
    await connectDb();
    const meUsername = String(req.auth?.username || '').trim();
    const meKey = chatUserKey(meUsername);
    const peerUsername = String(req.query?.with || '').trim();
    const peerKey = chatUserKey(peerUsername);
    if (!meKey || !peerKey || peerKey === meKey) {
      return res.status(400).json({ status: 'error', message: 'Invalid chat recipient' });
    }
    const nowMs = Date.now();
    await HisaabAuthUser.updateOne(
      { username: new RegExp('^' + escapeRegex(meUsername) + '$', 'i') },
      { $set: { lastSeenAt: new Date(nowMs) } }
    );

    const peer = await findUserByUsername(peerUsername);
    if (!peer) return res.status(404).json({ status: 'error', message: 'User not found' });

    if (String(req.query?.markRead || '1') !== '0') {
      const nowDate = new Date(nowMs);
      const upd = await HisaabChatMessage.updateMany(
        { fromKey: peerKey, toKey: meKey, readAt: null },
        { $set: { readAt: nowDate, deliveredAt: nowDate } }
      );
      if (upd.modifiedCount > 0) {
        await triggerPusherEvent(`private-user-${pusherChannelKey(peer.username)}`, 'messages-read', {
          byUsername: meUsername
        });
      }
    }

    const docs = await HisaabChatMessage.find({
      $or: [
        { fromKey: meKey, toKey: peerKey },
        { fromKey: peerKey, toKey: meKey }
      ]
    })
      .sort({ createdAt: -1 })
      .limit(120)
      .lean();

    const messages = docs.reverse().map(m => ({
      id: String(m._id),
      fromUsername: m.fromUsername,
      toUsername: m.toUsername,
      text: m.text,
      fromMe: m.fromKey === meKey,
      isDelivered: Boolean(m.deliveredAt || m.readAt),
      isRead: Boolean(m.readAt),
      createdAtMs: new Date(m.createdAt).getTime()
    }));

    const lastSeenMs = peer.lastSeenAt ? new Date(peer.lastSeenAt).getTime() : 0;
    const typingAtMs = peer.typingAt ? new Date(peer.typingAt).getTime() : 0;
    const isOnline = lastSeenMs > 0 && (nowMs - lastSeenMs) <= CHAT_ONLINE_WINDOW_MS;
    const isTyping = peer.typingTo === meKey && typingAtMs > 0 && (nowMs - typingAtMs) <= CHAT_TYPING_WINDOW_MS;

    res.json({
      status: 'ok',
      peer: {
        username: peer.username,
        chatPublicKey: peer.chatPublicKey || '',
        isOnline,
        lastSeenMs,
        isTyping
      },
      messages
    });
  } catch (error) {
    res.status(500).json({ status: 'error', message: 'Could not load messages' });
  }
});

app.post('/api/chat/fcm-token', requireAuth, async (req, res) => {
  try {
    await connectDb();
    const meUsername = String(req.auth?.username || '').trim();
    const fcmToken = String(req.body?.fcmToken || '').trim().slice(0, 512);
    if (!meUsername) {
      return res.status(401).json({ status: 'error', message: 'Unauthorized' });
    }
    if (fcmToken) {
      await HisaabAuthUser.updateMany(
        { fcmToken, username: { $not: new RegExp('^' + escapeRegex(meUsername) + '$', 'i') } },
        { $set: { fcmToken: '' } }
      );
    }
    await HisaabAuthUser.updateOne(
      { username: new RegExp('^' + escapeRegex(meUsername) + '$', 'i') },
      { $set: { fcmToken, updatedAt: new Date() } }
    );
    res.json({ status: 'ok' });
  } catch {
    res.status(500).json({ status: 'error', message: 'Could not update FCM token' });
  }
});

app.post('/api/chat/delivered', requireAuth, async (req, res) => {
  try {
    await connectDb();
    const meUsername = String(req.auth?.username || '').trim();
    const meKey = chatUserKey(meUsername);
    const fromUsernameRaw = String(req.body?.fromUsername || '').trim();
    if (!meKey) return res.status(401).json({ status: 'error', message: 'Unauthorized' });
    const now = new Date();
    const filter = { toKey: meKey, deliveredAt: null };
    if (fromUsernameRaw) {
      filter.fromKey = chatUserKey(fromUsernameRaw);
    }
    const pendingSenders = await HisaabChatMessage.distinct('fromUsername', filter);
    if (pendingSenders.length > 0) {
      await HisaabChatMessage.updateMany(filter, { $set: { deliveredAt: now } });
      for (const senderName of pendingSenders) {
        if (senderName) {
          await triggerPusherEvent(`private-user-${pusherChannelKey(senderName)}`, 'messages-delivered', {
            byUsername: meUsername
          });
        }
      }
    }
    res.json({ status: 'ok', count: pendingSenders.length });
  } catch {
    res.status(500).json({ status: 'error', message: 'Could not acknowledge delivery' });
  }
});

app.post('/api/chat/send', requireAuth, async (req, res) => {
  try {
    await connectDb();
    const meUsername = String(req.auth?.username || '').trim();
    const meKey = chatUserKey(meUsername);
    const toUsernameRaw = String(req.body?.toUsername || '').trim();
    const text = String(req.body?.text || '').trim();
    if (!meKey || !toUsernameRaw) {
      return res.status(400).json({ status: 'error', message: 'Recipient is required' });
    }
    if (!text || text.length > 4500) {
      return res.status(400).json({ status: 'error', message: 'Message must be between 1 and 4500 characters' });
    }
    const peer = await findUserByUsername(toUsernameRaw);
    if (!peer || peer.active === false) {
      return res.status(404).json({ status: 'error', message: 'Recipient not found' });
    }
    const peerKey = chatUserKey(peer.username);
    if (peerKey === meKey) {
      return res.status(400).json({ status: 'error', message: 'Cannot send message to yourself' });
    }

    const now = new Date();
    const created = await HisaabChatMessage.create({
      fromKey: meKey,
      toKey: peerKey,
      fromUsername: meUsername,
      toUsername: peer.username,
      text,
      readAt: null,
      createdAt: now
    });

    await HisaabAuthUser.updateOne(
      { username: new RegExp('^' + escapeRegex(meUsername) + '$', 'i') },
      { $set: { lastSeenAt: now, typingTo: '', typingAt: null } }
    );

    await triggerPusherEvent(`private-user-${pusherChannelKey(peer.username)}`, 'new-message', {
      fromUsername: meUsername,
      message: {
        id: String(created._id),
        fromUsername: created.fromUsername,
        toUsername: created.toUsername,
        text: created.text,
        fromMe: false,
        isRead: false,
        createdAtMs: now.getTime()
      }
    });

    if (peer.fcmToken) {
      await sendFcmChatNotification(peer.fcmToken, meUsername);
    }

    res.json({
      status: 'ok',
      message: {
        id: String(created._id),
        fromUsername: created.fromUsername,
        toUsername: created.toUsername,
        text: created.text,
        fromMe: true,
        isRead: false,
        createdAtMs: now.getTime()
      }
    });
  } catch (error) {
    res.status(500).json({ status: 'error', message: 'Could not send message' });
  }
});

// Temporary encrypted media relay: deleted from MongoDB as soon as receiver saves locally (or TTL 7d).
app.post('/api/chat/send-media', requireAuth, async (req, res) => {
  try {
    await connectDb();
    const meUsername = String(req.auth?.username || '').trim();
    const meKey = chatUserKey(meUsername);
    const toUsernameRaw = String(req.body?.toUsername || '').trim();
    const mediaType = String(req.body?.mediaType || '').trim();
    const durationMs = Math.max(0, Math.min(300000, Number(req.body?.durationMs || 0) || 0));
    const encryptedPayload = String(req.body?.encryptedPayload || '').trim();
    if (!meKey || !toUsernameRaw) {
      return res.status(400).json({ status: 'error', message: 'Recipient is required' });
    }
    if (mediaType !== 'image' && mediaType !== 'voice') {
      return res.status(400).json({ status: 'error', message: 'Invalid mediaType' });
    }
    if (!encryptedPayload.startsWith('E2EE1:') || encryptedPayload.length > 2200000) {
      return res.status(400).json({ status: 'error', message: 'Media payload must be E2EE encrypted and under 1.5MB' });
    }
    const peer = await findUserByUsername(toUsernameRaw);
    if (!peer || peer.active === false) {
      return res.status(404).json({ status: 'error', message: 'Recipient not found' });
    }
    const peerKey = chatUserKey(peer.username);
    if (peerKey === meKey) {
      return res.status(400).json({ status: 'error', message: 'Cannot send media to yourself' });
    }

    const now = new Date();
    const relay = await HisaabChatMediaRelay.create({
      fromKey: meKey,
      toKey: peerKey,
      fromUsername: meUsername,
      toUsername: peer.username,
      mediaType,
      durationMs,
      encryptedPayload,
      createdAt: now
    });

    const markerText = `MEDIA1:${mediaType}:${String(relay._id)}:${durationMs}`;
    const created = await HisaabChatMessage.create({
      fromKey: meKey,
      toKey: peerKey,
      fromUsername: meUsername,
      toUsername: peer.username,
      text: markerText,
      readAt: null,
      createdAt: now
    });

    await HisaabAuthUser.updateOne(
      { username: new RegExp('^' + escapeRegex(meUsername) + '$', 'i') },
      { $set: { lastSeenAt: now, typingTo: '', typingAt: null } }
    );

    await triggerPusherEvent(`private-user-${pusherChannelKey(peer.username)}`, 'new-message', {
      fromUsername: meUsername,
      message: {
        id: String(created._id),
        fromUsername: created.fromUsername,
        toUsername: created.toUsername,
        text: created.text,
        fromMe: false,
        isRead: false,
        createdAtMs: now.getTime()
      }
    });

    if (peer.fcmToken) {
      const fcmBody = mediaType === 'voice' ? 'Sent a voice message' : 'Sent a photo';
      await sendFcmChatNotification(peer.fcmToken, meUsername, fcmBody);
    }

    res.json({
      status: 'ok',
      mediaId: String(relay._id),
      message: {
        id: String(created._id),
        fromUsername: created.fromUsername,
        toUsername: created.toUsername,
        text: created.text,
        fromMe: true,
        isRead: false,
        createdAtMs: now.getTime()
      }
    });
  } catch (error) {
    res.status(500).json({ status: 'error', message: 'Could not send media' });
  }
});

app.get('/api/chat/media/:id', requireAuth, async (req, res) => {
  try {
    await connectDb();
    const meKey = chatUserKey(req.auth?.username);
    const id = String(req.params.id || '').trim();
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ status: 'error', message: 'Invalid media id' });
    }
    const relay = await HisaabChatMediaRelay.findById(id).lean();
    if (!relay) {
      return res.status(404).json({ status: 'expired', message: 'Media already delivered or expired' });
    }
    if (relay.toKey !== meKey && relay.fromKey !== meKey) {
      return res.status(403).json({ status: 'forbidden', message: 'Access denied' });
    }
    res.json({
      status: 'ok',
      id: String(relay._id),
      fromUsername: relay.fromUsername,
      mediaType: relay.mediaType,
      durationMs: relay.durationMs || 0,
      encryptedPayload: relay.encryptedPayload
    });
  } catch {
    res.status(500).json({ status: 'error', message: 'Could not fetch media' });
  }
});

app.delete('/api/chat/media/:id', requireAuth, async (req, res) => {
  try {
    await connectDb();
    const meKey = chatUserKey(req.auth?.username);
    const id = String(req.params.id || '').trim();
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ status: 'error', message: 'Invalid media id' });
    }
    const relay = await HisaabChatMediaRelay.findById(id).select('toKey fromKey').lean();
    if (!relay) {
      return res.json({ status: 'ok', deleted: false });
    }
    if (relay.toKey !== meKey) {
      return res.status(403).json({ status: 'forbidden', message: 'Only recipient can acknowledge deletion' });
    }
    await HisaabChatMediaRelay.deleteOne({ _id: id });
    res.json({ status: 'ok', deleted: true });
  } catch {
    res.status(500).json({ status: 'error', message: 'Could not delete relay media' });
  }
});

app.delete('/api/chat/message/:id', requireAuth, async (req, res) => {
  try {
    await connectDb();
    const meKey = chatUserKey(req.auth?.username);
    const id = String(req.params.id || '').trim();
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ status: 'error', message: 'Invalid message id' });
    }
    const msg = await HisaabChatMessage.findById(id).lean();
    if (!msg) {
      return res.json({ status: 'ok', deleted: false });
    }
    if (msg.fromKey !== meKey) {
      return res.status(403).json({ status: 'forbidden', message: 'Only sender can delete for everyone' });
    }
    await HisaabChatMessage.deleteOne({ _id: id });
    if (typeof msg.text === 'string' && msg.text.startsWith('MEDIA1:')) {
      const parts = msg.text.split(':');
      if (parts.length >= 3 && mongoose.isValidObjectId(parts[2])) {
        await HisaabChatMediaRelay.deleteOne({ _id: parts[2] }).catch(() => {});
      }
    }
    await triggerPusherEvent(`private-user-${pusherChannelKey(msg.toUsername)}`, 'message-deleted', {
      messageId: id,
      fromUsername: msg.fromUsername
    });
    res.json({ status: 'ok', deleted: true });
  } catch {
    res.status(500).json({ status: 'error', message: 'Could not delete message' });
  }
});

// Fallback to index.html for SPA routes (only for HTML GET requests without file extensions)
app.use((req, res) => {
  if (req.path.startsWith('/api')) {
    return res.status(404).json({ status: 'error', message: 'API endpoint not found' });
  }
  if (req.method === 'GET' && !path.extname(req.path) && (req.accepts('html') || req.path === '/')) {
    return sendIndex(req, res);
  }
  res.status(404).send('Not Found');
});

// If running locally (not on Vercel and run directly), start HTTP server
if (!process.env.VERCEL && require.main === module) {
  console.log('Connecting to MongoDB Atlas...');
  connectDb()
    .then(async () => {
      console.log('✓ Successfully connected to MongoDB Atlas!');
      app.listen(PORT, () => {
        console.log(`\n==================================================`);
        console.log(`🚀 Hisaab Web App is running at: http://localhost:${PORT}`);
        console.log(`📦 Database: MongoDB Atlas (Connected)`);
        console.log(`==================================================\n`);
      });
    })
    .catch((err) => {
      console.error('✕ MongoDB Connection Error:', err.message);
    });
}

app._testAuth = {
  signSession,
  verifySignedToken,
  readBearerToken,
  validateProductionEnv,
  canModifyUserCredentials,
  backupBeforeForceSave,
  SESSION_TTL_MS,
  SESSION_MAX_LIFETIME_MS
};
module.exports = app;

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
const ENV_AUTH_SECRET = String(process.env.HISAAB_AUTH_SECRET || '').trim();
const INSECURE_AUTH_SECRETS = new Set(['', 'change-this-hisaab-auth-secret', 'change-this-to-a-long-random-secret']);
// Fail fast: a shared/placeholder session secret would let anyone forge login cookies.
if (IS_PRODUCTION && (INSECURE_AUTH_SECRETS.has(ENV_AUTH_SECRET) || ENV_AUTH_SECRET.length < 16)) {
  console.error('FATAL: Set HISAAB_AUTH_SECRET to a strong random value (at least 16 characters) before running in production.');
  process.exit(1);
}
const AUTH_SECRET = ENV_AUTH_SECRET || 'change-this-hisaab-auth-secret';
const OWNER_USERNAME = String(process.env.HISAAB_USERNAME || 'admin').trim();
const OWNER_PASSWORD = String(process.env.HISAAB_PASSWORD || 'admin');
const OWNER_RECOVERY_PIN = String(process.env.HISAAB_RECOVERY_PIN || '1234').trim();
if (IS_PRODUCTION && OWNER_PASSWORD === 'admin') {
  console.warn('WARNING: HISAAB_PASSWORD is still the default "admin" in production. Change it immediately.');
}

// Middleware
// CORS: same-origin requests are always fine. In production, only origins listed in
// HISAAB_ALLOWED_ORIGINS may call the API cross-origin (localhost stays open for dev/testing).
const ALLOWED_ORIGINS = String(process.env.HISAAB_ALLOWED_ORIGINS || '').split(',').map(v => v.trim()).filter(Boolean);
app.use(cors(IS_PRODUCTION ? { origin: (origin, callback) => callback(null, !origin || ALLOWED_ORIGINS.includes(origin)) } : {}));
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
  'receipt-export.css',
  'app.js',
  'ui.js',
  'journal.js',
  'khata.js',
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
  key: { type: String, default: 'owner', unique: true },
  username: { type: String, required: true, unique: true, trim: true },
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
  updatedAt: { type: Date, default: Date.now }
}, { minimize: false });
const HisaabAuthUser = mongoose.models.HisaabAuthUser || mongoose.model('HisaabAuthUser', authUserSchema);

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

function hashPassword(password, salt) {
  return crypto.pbkdf2Sync(String(password).trim(), String(salt), 120000, 32, 'sha256').toString('hex');
}
function signSession(user) {
  const tv = Number(user.tokenVersion || 1);
  const payload = Buffer.from(JSON.stringify({ sub: String(user._id), username: user.username, tv, exp: Date.now() + 8 * 60 * 60 * 1000 })).toString('base64url');
  const sig = crypto.createHmac('sha256', AUTH_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}
function readSession(req) {
  const raw = String(req.headers.cookie || '').split(';').map(v => v.trim()).find(v => v.startsWith('hisaab_session='));
  if (!raw) return null;
  const token = raw.slice('hisaab_session='.length);
  const [payload, signature] = token.split('.');
  if (!payload || !signature) return null;
  const expected = crypto.createHmac('sha256', AUTH_SECRET).update(payload).digest('base64url');
  if (signature.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return data.exp > Date.now() ? data : null;
  } catch (_) { return null; }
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
      if (!existing.tokenVersion) {
        existing.tokenVersion = 1;
        dirty = true;
      }
      if (dirty) await existing.save();
      return existing;
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const recSalt = crypto.randomBytes(16).toString('hex');
    return HisaabAuthUser.create({
      key: 'owner',
      username: OWNER_USERNAME,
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
  if (!inMemoryOwner) {
    const salt = crypto.randomBytes(16).toString('hex');
    const recSalt = crypto.randomBytes(16).toString('hex');
    inMemoryOwner = {
      _id: 'in-memory-owner',
      username: OWNER_USERNAME,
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
function authCookie(res, token) {
  res.setHeader('Set-Cookie', `hisaab_session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=28800${process.env.VERCEL ? '; Secure' : ''}`);
}
function clearAuthCookie(res) {
  res.setHeader('Set-Cookie', `hisaab_session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0${process.env.VERCEL ? '; Secure' : ''}`);
}
async function verifyActiveSession(req) {
  const session = readSession(req);
  if (!session) return null;
  try {
    if (mongoose.connection.readyState === 1) {
      const owner = await HisaabAuthUser.findOne({ key: 'owner' }).select('tokenVersion').lean();
      if (owner && Number(owner.tokenVersion || 1) !== Number(session.tv || 1)) {
        return null;
      }
    } else if (inMemoryOwner && Number(inMemoryOwner.tokenVersion || 1) !== Number(session.tv || 1)) {
      return null;
    }
  } catch (_) {}
  return session;
}
async function requireAuth(req, res, next) {
  const session = await verifyActiveSession(req);
  if (!session) {
    clearAuthCookie(res);
    return res.status(401).json({ status: 'unauthorized', message: 'Login required' });
  }
  req.auth = session;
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

    const user = await ensureOwnerUser();
    const now = Date.now();
    if (user.loginLockUntil && new Date(user.loginLockUntil).getTime() > now) {
      const minsLeft = Math.max(1, Math.ceil((new Date(user.loginLockUntil).getTime() - now) / 60000));
      return res.status(429).json({
        status: 'locked',
        message: `Too many failed attempts. Account locked for ${minsLeft} minute(s).`
      });
    }

    const candidate = hashPassword(password, user.passwordSalt);
    const valid = username.toLowerCase() === user.username.toLowerCase() &&
      candidate.length === user.passwordHash.length &&
      crypto.timingSafeEqual(Buffer.from(candidate), Buffer.from(user.passwordHash));

    if (!valid) {
      const nextFails = Number(user.failedLoginAttempts || 0) + 1;
      if (nextFails >= LOGIN_MAX_ATTEMPTS) {
        user.failedLoginAttempts = 0;
        user.loginLockUntil = new Date(now + LOGIN_LOCK_MS);
        appendLoginHistory(user, 'locked', req);
        if (typeof user.save === 'function') await user.save();
        return res.status(429).json({
          status: 'locked',
          message: 'Too many failed attempts. Account locked for 15 minutes.'
        });
      }
      user.failedLoginAttempts = nextFails;
      appendLoginHistory(user, 'failed', req);
      if (typeof user.save === 'function') await user.save();
      const left = LOGIN_MAX_ATTEMPTS - nextFails;
      return res.status(401).json({
        status: 'error',
        message: `Invalid username or password (${left} attempt${left === 1 ? '' : 's'} remaining).`
      });
    }

    user.failedLoginAttempts = 0;
    user.loginLockUntil = null;
    appendLoginHistory(user, 'success', req);
    if (typeof user.save === 'function') await user.save();
    authCookie(res, signSession(user));
    res.json({ status: 'ok', username: user.username });
  } catch (error) { res.status(500).json({ status: 'error', message: 'Authentication service unavailable' }); }
});
app.post('/api/auth/change-password', requireAuth, async (req, res) => {
  try {
    try {
      if (process.env.MONGODB_URI || MONGODB_URI) {
        await connectDb();
      }
    } catch (_) { }
    const user = await ensureOwnerUser();
    const currentPassword = String(req.body?.currentPassword || '').trim();
    const newPassword = String(req.body?.newPassword || '').trim();
    const newUsername = String(req.body?.newUsername || '').trim();
    const newPin = String(req.body?.newPin || '').trim();
    if (!user) return res.status(400).json({ status: 'error', message: 'User account not found.' });
    if (newPassword && newPassword.length < 8) {
      return res.status(400).json({ status: 'error', message: 'New password must be at least 8 characters.' });
    }
    if (newPin && !/^\d{6,8}$/.test(newPin)) {
      return res.status(400).json({ status: 'error', message: 'New Recovery PIN must be 6 to 8 digits.' });
    }
    if (!newPassword && !newUsername && !newPin) {
      return res.status(400).json({ status: 'error', message: 'No changes provided.' });
    }
    const currentHash = hashPassword(currentPassword, user.passwordSalt);
    const validCurrent = currentHash.length === user.passwordHash.length &&
      crypto.timingSafeEqual(Buffer.from(currentHash), Buffer.from(user.passwordHash));
    if (!validCurrent) return res.status(401).json({ status: 'error', message: 'Current password is incorrect.' });
    if (newUsername) {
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
    authCookie(res, signSession(user));
    res.json({ status: 'ok', username: user.username });
  } catch (error) { res.status(500).json({ status: 'error', message: 'Account settings could not be updated.' }); }
});
app.post('/api/auth/recover', async (req, res) => {
  try {
    try {
      if (process.env.MONGODB_URI || MONGODB_URI) {
        await connectDb();
      }
    } catch (_) { }
    const user = await ensureOwnerUser();
    const now = Date.now();
    if (user.recoveryLockUntil && new Date(user.recoveryLockUntil).getTime() > now) {
      const minsLeft = Math.max(1, Math.ceil((new Date(user.recoveryLockUntil).getTime() - now) / 60000));
      return res.status(429).json({
        status: 'locked',
        message: `Too many failed recovery attempts. Try again in ${minsLeft} minute(s).`
      });
    }
    const username = String(req.body?.username || '').trim();
    const pin = String(req.body?.pin || '').trim();
    const newPassword = String(req.body?.newPassword || '').trim();
    if (!username || !pin || !newPassword) {
      return res.status(400).json({ status: 'error', message: 'Please provide username, Recovery PIN, and new password.' });
    }
    if (newPassword.length < 8) {
      return res.status(400).json({ status: 'error', message: 'New password must be at least 8 characters.' });
    }
    const recSalt = user.recoverySalt || user.passwordSalt;
    const expectedPinHash = user.recoveryPinHash || hashPassword(OWNER_RECOVERY_PIN, recSalt);
    const candidatePinHash = hashPassword(pin, recSalt);
    const validUser = username.toLowerCase() === user.username.toLowerCase();
    const validPin = candidatePinHash.length === expectedPinHash.length &&
      crypto.timingSafeEqual(Buffer.from(candidatePinHash), Buffer.from(expectedPinHash));
    if (!validUser || !validPin) {
      const nextFails = Number(user.failedRecoveryAttempts || 0) + 1;
      if (nextFails >= RECOVERY_MAX_ATTEMPTS) {
        user.failedRecoveryAttempts = 0;
        user.recoveryLockUntil = new Date(now + RECOVERY_LOCK_MS);
        appendLoginHistory(user, 'recovery-locked', req);
        if (typeof user.save === 'function') await user.save();
        return res.status(429).json({
          status: 'locked',
          message: 'Too many failed recovery attempts. Locked for 30 minutes.'
        });
      }
      user.failedRecoveryAttempts = nextFails;
      appendLoginHistory(user, 'recovery-failed', req);
      if (typeof user.save === 'function') await user.save();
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
    authCookie(res, signSession(user));
    res.json({ status: 'ok', username: user.username });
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
  res.json({ isAuthenticated: !!session, username: session?.username || null });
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
    const user = await ensureOwnerUser();
    user.tokenVersion = Number(user.tokenVersion || 1) + 1;
    user.updatedAt = new Date();
    appendLoginHistory(user, 'logout-all', req);
    if (typeof user.save === 'function') await user.save();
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
    const user = await ensureOwnerUser();
    res.json({
      status: 'ok',
      history: Array.isArray(user.loginHistory) ? user.loginHistory : []
    });
  } catch (error) {
    res.status(500).json({ status: 'error', message: 'Could not load login history.' });
  }
});

app.use('/api/state', requireAuth);
app.use('/api/save', requireAuth);
app.use('/api/backup', requireAuth);
app.use('/api/backups', requireAuth);

// ======================== API Endpoints ========================

// 2. Load state (Unified register)
app.get('/api/state', async (req, res) => {
  try {
    const doc = await HisaabState.findOne({ key: 'primary' });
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

// 3. Save state (Unified register with Compare-And-Set / OCC)
app.post('/api/save', async (req, res) => {
  try {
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

    const doc = await HisaabState.findOne({ key: 'primary' });

    // Explicit force overwrite if user confirmed override
    if (force === true) {
      const nextRevision = (doc ? (doc.revision || 0) : 0) + 1;
      const forced = await HisaabState.findOneAndUpdate(
        { key: 'primary' },
        {
          key: 'primary',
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
          key: 'primary',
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
    const currentDoc = doc || (await HisaabState.findOne({ key: 'primary' }));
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
      { key: 'primary', revision: currentRevision },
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
      const latest = await HisaabState.findOne({ key: 'primary' });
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

// 4. Create backup in MongoDB
app.post('/api/backup', async (req, res) => {
  try {
    const { tag } = req.body;
    let state;
    try {
      state = require('./database').validateState(req.body.state);
    } catch {
      return res.status(400).json({ status: 'error', message: 'Invalid backup' });
    }
    if (!state) return res.status(400).json({ status: 'error', message: 'Missing state' });
    const backup = await HisaabBackup.create({ branch: 'primary', state, tag: tag || 'auto' });
    const keep = await HisaabBackup.find({}, '_id').sort({ _id: -1 }).limit(30);
    if (keep.length === 30) await HisaabBackup.deleteMany({ _id: { $lt: keep.at(-1)._id } });
    res.json({ status: 'ok', backupId: backup._id });
  } catch (error) {
    console.error('Failed to create backup:', error);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 5. List backups
app.get('/api/backups', async (req, res) => {
  try {
    const backups = await HisaabBackup.find({}, 'tag createdAt _id')
      .sort({ createdAt: -1 })
      .limit(30);
    res.json({ status: 'ok', backups });
  } catch (error) {
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 6. Get backup by id
app.get('/api/backup/:id', async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ status: 'error', message: 'Invalid backup' });
  try {
    const backup = await HisaabBackup.findById(req.params.id);
    if (!backup) return res.status(404).json({ status: 'error', message: 'Backup not found' });
    res.json({ status: 'ok', state: backup.state });
  } catch {
    res.status(500).json({ status: 'error', message: 'Could not read backup' });
  }
});

// Fallback to index.html for SPA routes (only for HTML GET requests without file extensions)
app.use((req, res) => {
  if (req.path.startsWith('/api')) {
    return res.status(404).json({ status: 'error', message: 'API endpoint not found' });
  }
  if (req.method === 'GET' && !path.extname(req.path) && (req.accepts('html') || req.path === '/')) {
    return sendIndex(res);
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

module.exports = app;

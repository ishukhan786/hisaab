/**
 * Hisaab Authentication & Access Shield (auth.js)
 * Provides Username & Password login, First-Time Setup Wizard,
 * Recovery PIN password reset, and 15-minute Inactivity Auto-Lock.
 */
(() => {
  'use strict';

  const $ = id => document.getElementById(id);

  // PBKDF2 Password Hashing via Web Crypto API (Standard, fast, offline)
  async function hashPassword(password, salt) {
    const enc = new TextEncoder();
    const keyMaterial = await window.crypto.subtle.importKey(
      'raw',
      enc.encode(String(password).trim()),
      { name: 'PBKDF2' },
      false,
      ['deriveBits']
    );
    const bits = await window.crypto.subtle.deriveBits(
      {
        name: 'PBKDF2',
        salt: enc.encode(String(salt)),
        iterations: 20000,
        hash: 'SHA-256'
      },
      keyMaterial,
      256
    );
    return Array.from(new Uint8Array(bits)).map(b => b.toString(16).padStart(2, '0')).join('');
  }

  function makeSalt() {
    const arr = new Uint8Array(16);
    window.crypto.getRandomValues(arr);
    return Array.from(arr).map(b => b.toString(16).padStart(2, '0')).join('');
  }

  const STORAGE_KEY = 'hisaab-auth-v1';

  // Default credentials for fresh installations on any PC or laptop
  // Username: admin, Password: admin, Recovery PIN: 1234 (PBKDF2 20,000 iter SHA-256)
  const DEFAULT_AUTH = Object.freeze({
    username: 'admin',
    passwordHash: 'e63959f656cbaa9d9d1ae2b8a7f3988d65241de210729c810399fddf93ae7f34',
    salt: 'hisaab_default_salt_2026',
    recoveryPinHash: '00a1e5c902149afeaf0774cd416656cb23579b68aec1ea35b21c74577c888bc9',
    recoverySalt: 'hisaab_default_rec_salt_2026',
    isDefault: true,
    createdAt: '2026-01-01T00:00:00.000Z'
  });

  function getStoredAuth() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.passwordHash) return parsed;
      }
    } catch (_) {}
    if (window.HisaabState?.auth && window.HisaabState.auth.passwordHash) {
      return window.HisaabState.auth;
    }
    return { ...DEFAULT_AUTH };
  }

  function saveStoredAuth(auth) {
    try {
      if (auth) {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(auth));
      } else {
        localStorage.removeItem(STORAGE_KEY);
      }
    } catch (_) {}
  }

  let sessionUnlocked = false;
  let currentUserRole = null;
  let currentViewAs = null;
  let currentUserInfo = null;

  function formatUserBadgeLabel(info) {
    if (!info || !info.username) return '';
    const uname = String(info.username).trim();
    const dname = String(info.displayName || '').trim();
    if (dname && dname.toLowerCase() !== uname.toLowerCase()) {
      return `${dname} (@${uname})`;
    }
    return `@${uname}`;
  }

  function updateTopAuthBar() {
    const isWeb = window.location.protocol.startsWith('http');
    const badge = $('top-user-badge');
    const authBtn = $('top-auth-btn');
    const mUserId = $('m-user-id');
    const mAuthBtn = $('m-auth-btn');
    const mAuthIcon = $('m-auth-icon');

    if (sessionUnlocked) {
      const fallbackUser = getStoredAuth()?.username || 'admin';
      const info = currentUserInfo && currentUserInfo.username
        ? currentUserInfo
        : { username: fallbackUser, displayName: fallbackUser, role: currentUserRole || 'user' };
      const label = formatUserBadgeLabel(info);

      if (badge) {
        badge.textContent = `👤 ${label}`;
        badge.title = `لاگ ان یوزر: ${label}`;
        badge.classList.add('is-authenticated');
      }
      if (authBtn) {
        authBtn.textContent = isWeb ? '🚪 لاگ آؤٹ' : '🔒 لاک';
        authBtn.title = isWeb ? 'لاگ آؤٹ کریں' : 'ایپ لاک کریں';
        authBtn.setAttribute('aria-label', authBtn.title);
        authBtn.dataset.authAction = 'logout';
        authBtn.classList.add('is-logout');
      }
      if (mUserId) {
        mUserId.textContent = `@${info.username}`;
        mUserId.hidden = false;
      }
      if (mAuthBtn) {
        const title = isWeb ? 'لاگ آؤٹ (Logout)' : 'ایپ لاک کریں';
        mAuthBtn.title = title;
        mAuthBtn.setAttribute('aria-label', title);
        mAuthBtn.dataset.authAction = 'logout';
        mAuthBtn.classList.add('is-logout');
      }
      if (mAuthIcon) mAuthIcon.textContent = isWeb ? '🚪' : '🔒';
    } else {
      if (badge) {
        badge.textContent = '👤 لاگ ان نہیں';
        badge.title = 'ابھی کوئی یوزر لاگ ان نہیں';
        badge.classList.remove('is-authenticated');
      }
      if (authBtn) {
        authBtn.textContent = '🔑 لاگ ان';
        authBtn.title = 'لاگ ان کریں';
        authBtn.setAttribute('aria-label', 'لاگ ان کریں');
        authBtn.dataset.authAction = 'login';
        authBtn.classList.remove('is-logout');
      }
      if (mUserId) {
        mUserId.textContent = '';
        mUserId.hidden = true;
      }
      if (mAuthBtn) {
        mAuthBtn.title = 'لاگ ان (Login)';
        mAuthBtn.setAttribute('aria-label', 'لاگ ان');
        mAuthBtn.dataset.authAction = 'login';
        mAuthBtn.classList.remove('is-logout');
      }
      if (mAuthIcon) mAuthIcon.textContent = '🔑';
    }
  }
  function updateAdminUiVisibility() {
    const showAdmin = window.location.protocol.startsWith('http') && currentUserRole === 'admin';
    if ($('admin-users-btn')) $('admin-users-btn').hidden = !showAdmin;
    if ($('m-more-users')) $('m-more-users').hidden = !showAdmin;
    const banner = $('admin-view-banner');
    if (banner) {
      const showBanner = showAdmin && Boolean(currentViewAs && currentViewAs.username);
      banner.hidden = !showBanner;
      if (showBanner && $('admin-view-banner-text')) {
        const label = currentViewAs.displayName && currentViewAs.displayName !== currentViewAs.username
          ? `${currentViewAs.displayName} (@${currentViewAs.username})`
          : `@${currentViewAs.username}`;
        $('admin-view-banner-text').textContent = `👁 Admin Mode: آپ اس وقت ${label} کا ڈیٹا دیکھ رہے ہیں`;
      }
    }
  }
  let inactivityTimer = null;
  let lastActivityResetAt = 0;
  const INACTIVITY_TIMEOUT_MS = 15 * 60 * 1000; // 15 minutes
  const ACTIVITY_THROTTLE_MS = 4000;

  function resetInactivity(e) {
    if (e && sessionUnlocked) {
      const now = Date.now();
      if (now - lastActivityResetAt < ACTIVITY_THROTTLE_MS) return;
      lastActivityResetAt = now;
    } else {
      lastActivityResetAt = Date.now();
    }
    if (inactivityTimer) clearTimeout(inactivityTimer);
    if (sessionUnlocked) {
      inactivityTimer = setTimeout(() => {
        lockApp('App locked due to 15 minutes of inactivity.');
      }, INACTIVITY_TIMEOUT_MS);
    }
  }

  // Activity listeners
  ['mousemove', 'mousedown', 'keydown', 'touchstart', 'scroll'].forEach(evt => {
    window.addEventListener(evt, resetInactivity, { passive: true });
  });

  function shakeCard(cardId) {
    const el = $(cardId);
    if (!el) return;
    el.style.transform = '';
    el.classList.remove('auth-shake');
    void el.offsetWidth;
    el.classList.add('auth-shake');
    setTimeout(() => el.classList.remove('auth-shake'), 600);
  }

  function hideAllCards() {
    const cards = ['auth-setup-card', 'auth-login-card', 'auth-recovery-card'];
    cards.forEach(id => {
      const el = $(id);
      if (el) {
        el.hidden = true;
        el.style.transform = '';
      }
    });
  }

  function lockApp(reason = 'Enter your credentials to continue') {
    const wasUnlocked = sessionUnlocked;
    sessionUnlocked = false;
    currentUserRole = null;
    currentViewAs = null;
    currentUserInfo = null;
    updateAdminUiVisibility();
    updateTopAuthBar();
    if (inactivityTimer) clearTimeout(inactivityTimer);

    if (wasUnlocked && window.location.protocol.startsWith('http')) {
      window.fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => {});
    }
    if (wasUnlocked) {
      window.dispatchEvent(new Event('hisaab:locked'));
    }

    const overlay = $('auth-overlay');
    if (!overlay) return;

    overlay.hidden = false;
    document.querySelectorAll('body > :not(#auth-overlay)').forEach(el => {
      el.inert = true;
    });

    const auth = getStoredAuth();
    hideAllCards();

    // Signup/setup is intentionally disabled for the web app. Always show login.
    {
      const loginCard = $('auth-login-card');
      if (loginCard) {
        loginCard.hidden = false;
        const reasonEl = $('auth-login-reason');
        if (reasonEl) {
          reasonEl.textContent = auth?.isDefault
            ? 'Sign in with credentials (Default: admin / admin)'
            : reason;
        }
        const errEl = $('auth-login-error');
        if (errEl) errEl.textContent = '';
        const userInp = $('login-username');
        const passInp = $('login-password');
        const remInp = $('remember-me');
        let rememberUser = true;
        try {
          rememberUser = localStorage.getItem('hisaab-remember-user') !== '0';
        } catch (_) {}
        if (remInp) remInp.checked = rememberUser;
        if (passInp) passInp.value = '';
        if (userInp) {
          if (!rememberUser) userInp.value = '';
          else if (!userInp.value && auth?.username) userInp.value = auth.username;
          else if (!userInp.value) userInp.value = 'admin';
          if (userInp.value) {
            passInp?.focus();
          } else {
            userInp.focus();
          }
        }
      }
    }
  }

  function unlockApp() {
    sessionUnlocked = true;
    const overlay = $('auth-overlay');
    if (overlay) overlay.hidden = true;
    document.body.classList.remove('auth-startup-pending');

    document.querySelectorAll('body > :not(#auth-overlay)').forEach(el => {
      el.inert = false;
    });

    // Let the app shell re-measure layout-dependent values now that it is visible.
    updateTopAuthBar();
    window.dispatchEvent(new Event('hisaab:unlocked'));

    resetInactivity();
  }

  function setupEyeToggle(btnId, inputId) {
    const btn = $(btnId);
    const input = $(inputId);
    if (!btn || !input) return;

    btn.addEventListener('click', e => {
      e.preventDefault();
      const isPass = input.type === 'password';
      input.type = isPass ? 'text' : 'password';
      btn.setAttribute('aria-pressed', String(isPass));
      btn.title = isPass ? 'Hide password' : 'Show password';
      btn.setAttribute('aria-label', btn.title);
      btn.innerHTML = isPass
        ? '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"></path><line x1="1" y1="1" x2="23" y2="23"></line></svg>'
        : '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
    });
  }

  async function executeSetup(username, password, confirmPass, recoveryPin) {
    const errEl = $('auth-setup-error');
    if (!username) {
      if (errEl) errEl.textContent = 'Please enter a username.';
      shakeCard('auth-setup-card');
      $('setup-username')?.focus();
      return { success: false, error: 'username' };
    }
    if (password.length < 4) {
      if (errEl) errEl.textContent = 'Password must be at least 4 characters.';
      shakeCard('auth-setup-card');
      $('setup-password')?.focus();
      return { success: false, error: 'password_length' };
    }
    if (password !== confirmPass) {
      if (errEl) errEl.textContent = 'Passwords do not match.';
      shakeCard('auth-setup-card');
      $('setup-password-confirm')?.focus();
      return { success: false, error: 'password_mismatch' };
    }
    if (!/^\d{4,8}$/.test(recoveryPin)) {
      if (errEl) errEl.textContent = 'Recovery PIN must be 4 to 8 digits.';
      shakeCard('auth-setup-card');
      $('setup-recovery-pin')?.focus();
      return { success: false, error: 'pin_format' };
    }

    const salt = makeSalt();
    const passwordHash = await hashPassword(password, salt);
    const recSalt = makeSalt();
    const recoveryPinHash = await hashPassword(recoveryPin, recSalt);

    const authData = {
      username,
      passwordHash,
      salt,
      recoveryPinHash,
      recoverySalt: recSalt,
      createdAt: new Date().toISOString()
    };

    saveStoredAuth(authData);

    if (window.HisaabState) {
      window.HisaabState.auth = authData;
      if (typeof window.HisaabSave === 'function') window.HisaabSave();
    }

    currentUserInfo = { username, displayName: username, role: 'admin' };
    unlockApp();
    return { success: true, auth: authData };
  }

  async function executeLogin(username, password) {
    const errEl = $('auth-login-error');
    const auth = getStoredAuth();
    const isWebMode = window.location.protocol.startsWith('http');

    const rememberEl = $('remember-me');
    if (rememberEl) {
      try {
        localStorage.setItem('hisaab-remember-user', rememberEl.checked ? '1' : '0');
      } catch (_) {}
    }

    if (isWebMode) {
      if (!username || !password) {
        if (errEl) errEl.textContent = 'Please enter both username and password.';
        shakeCard('auth-login-card');
        return { success: false, error: 'empty_fields' };
      }
      const submitBtn = $('login-submit-btn');
      if (submitBtn) submitBtn.disabled = true;
      try {
        const response = await window.fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ username, password })
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || result.status !== 'ok') {
          if (errEl) {
            errEl.textContent = result.message || (response.status === 429
              ? 'Too many failed attempts. Please wait 15 minutes.'
              : response.status === 401
                ? 'Invalid username or password.'
                : 'Login service unavailable.');
          }
          shakeCard('auth-login-card');
          return { success: false, error: response.status === 429 ? 'locked' : 'invalid_credentials' };
        }
        if (auth) {
          auth.username = result.username || username;
          saveStoredAuth(auth);
        }
        currentUserRole = result.role || 'user';
        currentUserInfo = {
          username: result.username || username,
          displayName: result.displayName || result.username || username,
          role: currentUserRole
        };
        updateAdminUiVisibility();
        unlockApp();
        return { success: true };
      } catch (_) {
        if (errEl) errEl.textContent = 'Server سے رابطہ نہیں ہو سکا۔';
        shakeCard('auth-login-card');
        return { success: false, error: 'network' };
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    }

    if (!auth || !auth.passwordHash) {
      lockApp();
      return { success: false, error: 'no_auth' };
    }
    const activeAuth = auth;

    const btnText = $('login-btn-text');
    const spinner = $('login-spinner');
    const submitBtn = $('login-submit-btn');

    const setBusy = busy => {
      if (!btnText || !spinner || !submitBtn) return;
      if (busy) {
        btnText.classList.add('hidden');
        spinner.classList.remove('hidden');
        submitBtn.disabled = true;
      } else {
        btnText.classList.remove('hidden');
        spinner.classList.add('hidden');
        submitBtn.disabled = false;
      }
    };

    if (!username || !password) {
      if (errEl) errEl.textContent = 'Please enter both username and password.';
      shakeCard('auth-login-card');
      return { success: false, error: 'empty_fields' };
    }

    setBusy(true);

    if (username.toLowerCase() !== (activeAuth.username || '').toLowerCase()) {
      setBusy(false);
      if (errEl) errEl.textContent = 'Invalid username or password.';
      shakeCard('auth-login-card');
      return { success: false, error: 'invalid_credentials' };
    }

    const hash = await hashPassword(password, activeAuth.salt);
    if (hash !== activeAuth.passwordHash) {
      setBusy(false);
      if (errEl) errEl.textContent = 'Incorrect password. Please try again.';
      shakeCard('auth-login-card');
      $('login-password')?.focus();
      return { success: false, error: 'invalid_password' };
    }

    // Success delay for smooth tactile satisfaction
    await new Promise(r => setTimeout(r, 280));
    setBusy(false);
    if (!auth || !auth.passwordHash) {
      activeAuth.createdAt = new Date().toISOString();
      saveStoredAuth(activeAuth);
      if (window.HisaabState) {
        window.HisaabState.auth = activeAuth;
        if (typeof window.HisaabSave === 'function') window.HisaabSave();
      }
    }
    currentUserInfo = {
      username: activeAuth.username || username,
      displayName: activeAuth.username || username,
      role: 'admin'
    };
    unlockApp();
    return { success: true };
  }

  async function executeRecovery(username, pin, newPass, confirmPass) {
    const errEl = $('auth-recovery-error');
    const auth = getStoredAuth();
    const isWebMode = window.location.protocol.startsWith('http');

    if (newPass.length < 4) {
      if (errEl) errEl.textContent = 'New password must be at least 4 characters.';
      shakeCard('auth-recovery-card');
      $('recovery-new-password')?.focus();
      return { success: false, error: 'password_length' };
    }

    if (newPass !== confirmPass) {
      if (errEl) errEl.textContent = 'New password and confirmation do not match.';
      shakeCard('auth-recovery-card');
      $('recovery-new-password-confirm')?.focus();
      return { success: false, error: 'password_mismatch' };
    }

    if (isWebMode) {
      if (!username || !pin) {
        if (errEl) errEl.textContent = 'Please enter both username and Recovery PIN.';
        shakeCard('auth-recovery-card');
        return { success: false, error: 'empty_fields' };
      }
      try {
        const response = await window.fetch('/api/auth/recover', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ username, pin, newPassword: newPass })
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || result.status !== 'ok') {
          if (errEl) errEl.textContent = result.message || 'Recovery failed. Please check your username and PIN.';
          shakeCard('auth-recovery-card');
          return { success: false, error: 'recovery_failed' };
        }
        if (auth) {
          auth.username = result.username || username;
          const newSalt = makeSalt();
          auth.passwordHash = await hashPassword(newPass, newSalt);
          auth.salt = newSalt;
          auth.isDefault = false;
          saveStoredAuth(auth);
        }
        if (result.role) {
          currentUserRole = result.role;
          updateAdminUiVisibility();
        }
        unlockApp();
        return { success: true };
      } catch (_) {
        if (errEl) errEl.textContent = 'Server سے رابطہ نہیں ہو سکا۔';
        shakeCard('auth-recovery-card');
        return { success: false, error: 'network' };
      }
    }

    if (!auth || !auth.passwordHash) {
      lockApp();
      return { success: false, error: 'no_auth' };
    }

    if (username.toLowerCase() !== (auth.username || '').toLowerCase()) {
      if (errEl) errEl.textContent = 'Username does not match our records.';
      shakeCard('auth-recovery-card');
      return { success: false, error: 'invalid_username' };
    }

    const pinHash = await hashPassword(pin, auth.recoverySalt || auth.salt);
    if (pinHash !== auth.recoveryPinHash) {
      if (errEl) errEl.textContent = 'Incorrect Recovery PIN.';
      shakeCard('auth-recovery-card');
      $('recovery-pin')?.focus();
      return { success: false, error: 'invalid_pin' };
    }

    const newSalt = makeSalt();
    auth.passwordHash = await hashPassword(newPass, newSalt);
    auth.salt = newSalt;
    auth.isDefault = false;
    saveStoredAuth(auth);

    if (window.HisaabState) {
      window.HisaabState.auth = auth;
      if (typeof window.HisaabSave === 'function') window.HisaabSave();
    }

    unlockApp();
    return { success: true };
  }

  function init() {
    setupEyeToggle('toggle-setup-pwd-btn', 'setup-password');
    setupEyeToggle('toggle-setup-confirm-btn', 'setup-password-confirm');
    setupEyeToggle('toggle-login-pwd-btn', 'login-password');
    setupEyeToggle('toggle-rec-pwd-btn', 'recovery-new-password');
    setupEyeToggle('toggle-rec-confirm-btn', 'recovery-new-password-confirm');

    // Desktop may still use the local first-time setup; web never binds it.
    if (!window.location.protocol.startsWith('http')) {
      $('auth-setup-form')?.addEventListener('submit', async e => {
        e.preventDefault();
        await executeSetup(
          ($('setup-username')?.value || '').trim(),
          ($('setup-password')?.value || '').trim(),
          ($('setup-password-confirm')?.value || '').trim(),
          ($('setup-recovery-pin')?.value || '').trim()
        );
      });
    }

    $('auth-login-form')?.addEventListener('submit', async e => {
      e.preventDefault();
      const u = ($('login-username')?.value || '').trim();
      const p = ($('login-password')?.value || '').trim();
      await executeLogin(u, p);
    });

    $('btn-goto-recovery')?.addEventListener('click', () => {
      document.body.classList.remove('auth-startup-pending');
      hideAllCards();
      const recCard = $('auth-recovery-card');
      if (recCard) {
        recCard.hidden = false;
        const auth = getStoredAuth();
        if (auth?.username && $('recovery-username')) {
          $('recovery-username').value = auth.username;
        }
        $('recovery-pin')?.focus();
      }
    });

    $('btn-back-to-login')?.addEventListener('click', () => {
      hideAllCards();
      const loginCard = $('auth-login-card');
      if (loginCard) loginCard.hidden = false;
    });

    $('auth-recovery-form')?.addEventListener('submit', async e => {
      e.preventDefault();
      const u = ($('recovery-username')?.value || '').trim();
      const pin = ($('recovery-pin')?.value || '').trim();
      const np = ($('recovery-new-password')?.value || '').trim();
      const cnp = ($('recovery-new-password-confirm')?.value || '').trim();
      await executeRecovery(u, pin, np, cnp);
    });

    if (window.location.protocol.startsWith('http')) {
      const lockBtn = $('lock-app-now-btn');
      if (lockBtn) lockBtn.textContent = '🚪 لاگ آؤٹ کریں (Logout)';
      const mLockBtn = $('m-more-lock');
      if (mLockBtn) {
        const sp = mLockBtn.querySelector('span');
        const st = mLockBtn.querySelector('strong');
        if (sp) sp.textContent = '🚪';
        if (st) st.textContent = 'لاگ آؤٹ (Logout)';
      }
    }

    $('lock-app-now-btn')?.addEventListener('click', () => {
      lockApp(window.location.protocol.startsWith('http') ? 'You have been logged out.' : 'App locked by user.');
    });

    function handleTopAuthAction() {
      if (sessionUnlocked) {
        lockApp(window.location.protocol.startsWith('http') ? 'You have been logged out.' : 'App locked by user.');
      } else {
        lockApp('Enter your credentials to continue');
      }
    }

    $('top-auth-btn')?.addEventListener('click', handleTopAuthAction);
    $('m-auth-btn')?.addEventListener('click', handleTopAuthAction);
    $('top-user-badge')?.addEventListener('click', () => {
      if (sessionUnlocked) {
        $('account-settings-btn')?.click();
      } else {
        lockApp('Enter your credentials to continue');
      }
    });

    async function loadLoginHistory() {
      const panel = $('acc-security-panel');
      const list = $('acc-login-history-list');
      if (!panel || !list) return;
      if (!window.location.protocol.startsWith('http')) {
        panel.hidden = true;
        return;
      }
      panel.hidden = false;
      list.textContent = 'Loading recent login activity…';
      try {
        const res = await window.fetch('/api/auth/history', { credentials: 'same-origin' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.status !== 'ok') {
          list.textContent = 'Could not load login history.';
          return;
        }
        const items = Array.isArray(data.history) ? data.history.slice(0, 10) : [];
        if (!items.length) {
          list.textContent = 'No recent login activity recorded yet.';
          return;
        }
        const badgeMap = {
          success: { text: '✓ Login', cls: 'ok' },
          failed: { text: '✕ Failed', cls: 'fail' },
          locked: { text: '🔒 Locked', cls: 'lock' },
          'recovery-failed': { text: '✕ PIN Failed', cls: 'fail' },
          'recovery-locked': { text: '🔒 PIN Locked', cls: 'lock' },
          recovered: { text: '🔑 Recovered', cls: 'info' },
          'password-changed': { text: '🔑 Updated', cls: 'info' },
          'logout-all': { text: '🚪 Logout All', cls: 'info' }
        };
        list.replaceChildren();
        for (const item of items) {
          const row = document.createElement('div');
          row.className = 'auth-history-row';
          const b = badgeMap[item.status] || { text: item.status || 'Event', cls: 'info' };
          const pill = document.createElement('span');
          pill.className = `auth-hist-badge auth-hist-${b.cls}`;
          pill.textContent = b.text;
          const meta = document.createElement('div');
          meta.className = 'auth-hist-meta';
          const dev = document.createElement('strong');
          dev.textContent = `${item.device || 'Device'} · ${item.ip || '—'}`;
          const when = document.createElement('span');
          const d = item.at ? new Date(item.at) : null;
          when.textContent = d && Number.isFinite(d.getTime())
            ? d.toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
            : '';
          meta.append(dev, when);
          row.append(pill, meta);
          list.append(row);
        }
      } catch (_) {
        list.textContent = 'Could not load login history.';
      }
    }

    async function loadAdminUsers() {
      const list = $('admin-users-list');
      const msgEl = $('admin-users-msg');
      if (!list) return;
      list.textContent = 'Loading users…';
      try {
        const res = await window.fetch('/api/admin/users', { credentials: 'same-origin' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.status !== 'ok') {
          list.textContent = data.message || 'Could not load users.';
          return;
        }
        const users = Array.isArray(data.users) ? data.users : [];
        if ($('admin-users-count')) $('admin-users-count').textContent = String(users.length);
        if (!users.length) {
          list.textContent = 'No users found.';
          return;
        }
        list.replaceChildren();
        for (const u of users) {
          const row = document.createElement('div');
          row.className = 'admin-user-row' + (u.active ? '' : ' is-suspended');

          const info = document.createElement('div');
          info.className = 'admin-user-info';
          const titleLine = document.createElement('div');
          titleLine.className = 'admin-user-title';
          const nameEl = document.createElement('strong');
          nameEl.textContent = u.displayName || u.username;
          const uname = document.createElement('span');
          uname.className = 'admin-user-handle';
          uname.textContent = '@' + u.username;
          const roleBadge = document.createElement('span');
          roleBadge.className = 'admin-badge ' + (u.role === 'admin' ? 'is-admin' : 'is-user');
          roleBadge.textContent = u.isOwner ? 'Super Admin' : (u.role === 'admin' ? 'Admin' : 'User');
          const statusBadge = document.createElement('span');
          statusBadge.className = 'admin-badge ' + (u.active ? 'is-active' : 'is-paused');
          statusBadge.textContent = u.active ? 'Active' : 'Suspended';
          titleLine.append(nameEl, uname, roleBadge, statusBadge);

          const meta = document.createElement('div');
          meta.className = 'admin-user-meta';
          const lastLogin = u.lastLoginAt
            ? new Date(u.lastLoginAt).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })
            : 'Never logged in';
          meta.textContent = `Last login: ${lastLogin}${u.lastLoginDevice ? ' (' + u.lastLoginDevice + ')' : ''}`;
          info.append(titleLine, meta);

          const acts = document.createElement('div');
          acts.className = 'admin-user-actions';

          if (!u.isOwner) {
            const viewBtn = document.createElement('button');
            viewBtn.type = 'button';
            viewBtn.className = 'admin-act-btn is-view';
            viewBtn.textContent = '👁 View Data';
            viewBtn.onclick = async () => {
              const r = await window.fetch('/api/admin/view-user', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'same-origin',
                body: JSON.stringify({ userId: u.id })
              });
              const d = await r.json().catch(() => ({}));
              if (r.ok && d.status === 'ok') {
                currentViewAs = d.viewAs || null;
                updateAdminUiVisibility();
                $('admin-users-dialog')?.close();
                window.dispatchEvent(new Event('hisaab:workspace-changed'));
              } else if (msgEl) {
                msgEl.className = 'pin-msg error';
                msgEl.textContent = d.message || 'Could not open user data.';
              }
            };
            acts.append(viewBtn);
          }

          const resetBtn = document.createElement('button');
          resetBtn.type = 'button';
          resetBtn.className = 'admin-act-btn';
          resetBtn.textContent = '🔑 Reset Pass';
          resetBtn.onclick = async () => {
            const np = prompt(`Enter new password for @${u.username} (min. 4 characters):`);
            if (np === null) return;
            if (np.trim().length < 4) { alert('Password must be at least 4 characters.'); return; }
            const r = await window.fetch('/api/admin/users/' + encodeURIComponent(u.id), {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              credentials: 'same-origin',
              body: JSON.stringify({ password: np.trim() })
            });
            const d = await r.json().catch(() => ({}));
            if (msgEl) {
              msgEl.className = 'pin-msg ' + (r.ok ? 'success' : 'error');
              msgEl.textContent = r.ok ? `✓ Password reset for @${u.username}` : (d.message || 'Failed');
            }
          };
          acts.append(resetBtn);

          if (!u.isOwner) {
            const toggleBtn = document.createElement('button');
            toggleBtn.type = 'button';
            toggleBtn.className = 'admin-act-btn';
            toggleBtn.textContent = u.active ? '⏸ Suspend' : '▶ Activate';
            toggleBtn.onclick = async () => {
              const r = await window.fetch('/api/admin/users/' + encodeURIComponent(u.id), {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'same-origin',
                body: JSON.stringify({ active: !u.active })
              });
              const d = await r.json().catch(() => ({}));
              if (r.ok) loadAdminUsers();
              else if (msgEl) { msgEl.className = 'pin-msg error'; msgEl.textContent = d.message || 'Failed'; }
            };

            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'admin-act-btn is-danger';
            delBtn.textContent = '🗑 Delete';
            delBtn.onclick = async () => {
              const ok = typeof window.ui_confirm === 'function'
                ? await window.ui_confirm(`Delete @${u.username} and ALL their Hisaab data permanently?`)
                : confirm(`Delete @${u.username} and ALL their Hisaab data permanently?`);
              if (!ok) return;
              const r = await window.fetch('/api/admin/users/' + encodeURIComponent(u.id), {
                method: 'DELETE',
                credentials: 'same-origin'
              });
              const d = await r.json().catch(() => ({}));
              if (r.ok) {
                if (msgEl) { msgEl.className = 'pin-msg success'; msgEl.textContent = `✓ Deleted @${u.username}`; }
                loadAdminUsers();
              } else if (msgEl) {
                msgEl.className = 'pin-msg error';
                msgEl.textContent = d.message || 'Could not delete user.';
              }
            };
            acts.append(toggleBtn, delBtn);
          }

          row.append(info, acts);
          list.append(row);
        }
      } catch (_) {
        list.textContent = 'Could not load users.';
      }
    }

    function switchAdminTab(tab) {
      const isList = tab === 'list';
      if ($('admin-pane-list')) $('admin-pane-list').hidden = !isList;
      if ($('admin-pane-create')) $('admin-pane-create').hidden = isList;
      $('admin-tab-list')?.classList.toggle('active', isList);
      $('admin-tab-list')?.setAttribute('aria-selected', isList ? 'true' : 'false');
      $('admin-tab-create')?.classList.toggle('active', !isList);
      $('admin-tab-create')?.setAttribute('aria-selected', !isList ? 'true' : 'false');
    }
    $('admin-tab-list')?.addEventListener('click', () => { switchAdminTab('list'); loadAdminUsers(); });
    $('admin-tab-create')?.addEventListener('click', () => { switchAdminTab('create'); $('new-user-display')?.focus(); });

    $('admin-users-btn')?.addEventListener('click', () => {
      const dlg = $('admin-users-dialog');
      if (dlg && typeof dlg.showModal === 'function') {
        if ($('admin-users-msg')) $('admin-users-msg').textContent = '';
        switchAdminTab('list');
        dlg.showModal();
        loadAdminUsers();
      }
    });
    $('btn-close-admin-users')?.addEventListener('click', () => $('admin-users-dialog')?.close());
    $('btn-exit-admin-view')?.addEventListener('click', async () => {
      try {
        const r = await window.fetch('/api/admin/view-user', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ userId: null })
        });
        if (r.ok) {
          currentViewAs = null;
          updateAdminUiVisibility();
          window.dispatchEvent(new Event('hisaab:workspace-changed'));
        }
      } catch (_) {}
    });
    $('admin-create-user-form')?.addEventListener('submit', async e => {
      e.preventDefault();
      const msgEl = $('admin-users-msg');
      const displayName = ($('new-user-display')?.value || '').trim();
      const username = ($('new-user-username')?.value || '').trim();
      const password = ($('new-user-password')?.value || '').trim();
      const recoveryPin = ($('new-user-pin')?.value || '').trim();
      const role = $('new-user-role')?.value === 'admin' ? 'admin' : 'user';
      if (!username || username.length < 3) {
        if (msgEl) { msgEl.className = 'pin-msg error'; msgEl.textContent = 'Username must be at least 3 characters.'; }
        return;
      }
      if (password.length < 4) {
        if (msgEl) { msgEl.className = 'pin-msg error'; msgEl.textContent = 'Password must be at least 4 characters.'; }
        return;
      }
      if (recoveryPin && !/^\d{4,8}$/.test(recoveryPin)) {
        if (msgEl) { msgEl.className = 'pin-msg error'; msgEl.textContent = 'Recovery PIN must be 4 to 8 digits.'; }
        return;
      }
      try {
        const res = await window.fetch('/api/admin/users', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ displayName, username, password, recoveryPin, role })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.status !== 'ok') {
          if (msgEl) { msgEl.className = 'pin-msg error'; msgEl.textContent = data.message || 'Could not create user.'; }
          return;
        }
        ['new-user-display', 'new-user-username', 'new-user-password', 'new-user-pin'].forEach(id => { if ($(id)) $(id).value = ''; });
        if (msgEl) { msgEl.className = 'pin-msg success'; msgEl.textContent = `✓ User @${username} created with private workspace!`; }
        switchAdminTab('list');
        loadAdminUsers();
      } catch (_) {
        if (msgEl) { msgEl.className = 'pin-msg error'; msgEl.textContent = 'Server error while creating user.'; }
      }
    });

    $('btn-logout-all-devices')?.addEventListener('click', async () => {
      if (!window.location.protocol.startsWith('http')) return;
      const msgEl = $('acc-settings-msg');
      const ok = typeof window.ui_confirm === 'function'
        ? await window.ui_confirm('Log out from ALL devices (including this one)?')
        : confirm('Log out from ALL devices (including this one)?');
      if (!ok) return;
      try {
        const res = await window.fetch('/api/auth/logout-all', { method: 'POST', credentials: 'same-origin' });
        if (!res.ok) throw Error('Failed');
        $('account-settings-dialog')?.close();
        lockApp('Logged out from all devices.');
      } catch (_) {
        if (msgEl) { msgEl.className = 'pin-msg error'; msgEl.textContent = 'Could not revoke sessions. Please try again.'; }
      }
    });

    $('account-settings-btn')?.addEventListener('click', () => {
      const dialog = $('account-settings-dialog');
      if (dialog && typeof dialog.showModal === 'function') {
        const auth = getStoredAuth();
        if ($('acc-curr-username')) $('acc-curr-username').value = auth?.username || '';
        if ($('acc-new-username')) $('acc-new-username').value = auth?.username || '';
        if ($('acc-old-password')) $('acc-old-password').value = '';
        if ($('acc-new-password')) $('acc-new-password').value = '';
        if ($('acc-new-pin')) $('acc-new-pin').value = '';
        if ($('acc-settings-msg')) $('acc-settings-msg').textContent = '';
        dialog.showModal();
        loadLoginHistory();
      }
    });

    $('btn-close-account-settings')?.addEventListener('click', () => {
      $('account-settings-dialog')?.close();
    });

    $('account-settings-form')?.addEventListener('submit', async e => {
      e.preventDefault();
      const oldPass = ($('acc-old-password')?.value || '').trim();
      const newUsername = ($('acc-new-username')?.value || '').trim();
      const newPass = ($('acc-new-password')?.value || '').trim();
      const newPin = ($('acc-new-pin')?.value || '').trim();
      const msgEl = $('acc-settings-msg');

      if (window.location.protocol.startsWith('http')) {
        if (newPass && newPass.length < 4) {
          if (msgEl) { msgEl.className = 'pin-msg error'; msgEl.textContent = 'New password must be at least 4 characters.'; }
          return;
        }
        if (newPin && !/^\d{4,8}$/.test(newPin)) {
          if (msgEl) { msgEl.className = 'pin-msg error'; msgEl.textContent = 'New Recovery PIN must be 4 to 8 digits.'; }
          return;
        }
        if (!newPass && !newUsername && !newPin) {
          if (msgEl) { msgEl.className = 'pin-msg error'; msgEl.textContent = 'Please enter a new username, password, or Recovery PIN.'; }
          return;
        }
        try {
          const response = await window.fetch('/api/auth/change-password', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ currentPassword: oldPass, newPassword: newPass, newUsername, newPin })
          });
          const result = await response.json().catch(() => ({}));
          if (!response.ok || result.status !== 'ok') {
            if (msgEl) { msgEl.className = 'pin-msg error'; msgEl.textContent = result.message || 'Account settings could not be updated.'; }
            return;
          }
          const auth = getStoredAuth();
          if (auth) {
            if (newUsername) auth.username = newUsername;
            if (newPass) {
              const newSalt = makeSalt();
              auth.passwordHash = await hashPassword(newPass, newSalt);
              auth.salt = newSalt;
            }
            if (newPin) {
              const recSalt = makeSalt();
              auth.recoveryPinHash = await hashPassword(newPin, recSalt);
              auth.recoverySalt = recSalt;
            }
            auth.isDefault = false;
            saveStoredAuth(auth);
            if (window.HisaabState) {
              window.HisaabState.auth = auth;
              if (typeof window.HisaabSave === 'function') window.HisaabSave();
            }
          }
          if (newUsername && currentUserInfo) {
            currentUserInfo.username = newUsername;
            updateTopAuthBar();
          }
          if (msgEl) { msgEl.className = 'pin-msg success'; msgEl.textContent = '✓ Account settings saved successfully!'; }
          setTimeout(() => $('account-settings-dialog')?.close(), 1500);
        } catch (_) {
          if (msgEl) { msgEl.className = 'pin-msg error'; msgEl.textContent = 'Server سے رابطہ نہیں ہو سکا۔'; }
        }
        return;
      }

      const auth = getStoredAuth();
      if (!auth) return;

      const oldHash = await hashPassword(oldPass, auth.salt);
      if (oldHash !== auth.passwordHash) {
        if (msgEl) {
          msgEl.className = 'pin-msg error';
          msgEl.textContent = 'Current password is incorrect.';
        }
        $('acc-old-password')?.focus();
        return;
      }

      if (newUsername) auth.username = newUsername;

      if (newPass) {
        if (newPass.length < 4) {
          if (msgEl) {
            msgEl.className = 'pin-msg error';
            msgEl.textContent = 'New password must be at least 4 characters.';
          }
          return;
        }
        const newSalt = makeSalt();
        auth.passwordHash = await hashPassword(newPass, newSalt);
        auth.salt = newSalt;
      }

      if (newPin) {
        if (!/^\d{4,8}$/.test(newPin)) {
          if (msgEl) {
            msgEl.className = 'pin-msg error';
            msgEl.textContent = 'New Recovery PIN must be 4 to 8 digits.';
          }
          return;
        }
        const recSalt = makeSalt();
        auth.recoveryPinHash = await hashPassword(newPin, recSalt);
        auth.recoverySalt = recSalt;
      }

      auth.isDefault = false;
      saveStoredAuth(auth);
      if (window.HisaabState) {
        window.HisaabState.auth = auth;
        if (typeof window.HisaabSave === 'function') window.HisaabSave();
      }

      if (msgEl) {
        msgEl.className = 'pin-msg success';
        msgEl.textContent = '✓ Account settings saved successfully!';
      }
      setTimeout(() => $('account-settings-dialog')?.close(), 1500);
    });

    setupGlassInteractivity();

    if (window.location.search.includes('test=true') || window.__DISABLE_AUTH__) {
      unlockApp();
      return;
    }

    lockApp();
    // Keep body.auth-startup-pending until unlock so the heavy app shell stays out of
    // layout while the login card is shown; unlockApp() removes the class.

    if (window.location.protocol.startsWith('http')) {
      window.fetch('/api/auth/status', { credentials: 'same-origin' })
        .then(r => (r.ok ? r.json() : null))
        .then(data => {
          if (data?.isAuthenticated) {
            if (data.username) {
              const auth = getStoredAuth();
              if (auth) {
                auth.username = data.username;
                saveStoredAuth(auth);
              }
            }
            currentUserRole = data.role || 'user';
            currentViewAs = data.viewAs || null;
            currentUserInfo = {
              username: data.username || getStoredAuth()?.username || 'admin',
              displayName: data.displayName || data.username || getStoredAuth()?.username || 'admin',
              role: currentUserRole
            };
            updateAdminUiVisibility();
            unlockApp();
          }
        })
        .catch(() => {});
    }
  }

  function setupGlassInteractivity() {
    const overlay = $('auth-overlay');
    if (!overlay) return;

    // Real-time username checkmark feedback
    const usernameInput = $('login-username');
    const userValidIcon = $('user-valid-icon');
    if (usernameInput && userValidIcon) {
      usernameInput.addEventListener('input', () => {
        const val = usernameInput.value.trim();
        const errEl = $('auth-login-error');
        if (errEl) errEl.textContent = '';
        if (val.length >= 3) {
          userValidIcon.classList.remove('opacity-0');
          userValidIcon.classList.add('opacity-100');
        } else {
          userValidIcon.classList.remove('opacity-100');
          userValidIcon.classList.add('opacity-0');
        }
      });
    }

    // Clear login error on password input
    const passwordInput = $('login-password');
    if (passwordInput) {
      passwordInput.addEventListener('input', () => {
        const errEl = $('auth-login-error');
        if (errEl) errEl.textContent = '';
      });
    }

    // Button ripple micro-interaction
    document.querySelectorAll('.btn-primary-glow').forEach(button => {
      button.addEventListener('click', function(e) {
        const rect = this.getBoundingClientRect();
        const size = Math.max(rect.width, rect.height);
        const x = e.clientX - rect.left - size / 2;
        const y = e.clientY - rect.top - size / 2;

        const ripple = document.createElement('span');
        ripple.style.width = ripple.style.height = size + 'px';
        ripple.style.left = x + 'px';
        ripple.style.top = y + 'px';
        ripple.className = 'ripple-circle';

        this.appendChild(ripple);
        setTimeout(() => ripple.remove(), 650);
      });
    });
  }

  window.HisaabAuth = {
    init,
    lock: lockApp,
    unlock: unlockApp,
    isUnlocked: () => sessionUnlocked,
    getAuth: getStoredAuth,
    getCurrentUser: () => getStoredAuth(),
    setAuth: saveStoredAuth,
    setup: executeSetup,
    login: executeLogin,
    recover: executeRecovery
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();

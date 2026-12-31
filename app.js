(() => {
  'use strict';
  const nativeStorage = window.electronAPI?.storage;
  const isWebMode = !nativeStorage && window.location.protocol.startsWith('http');
  const KEY = 'hisaab-register-v1';
  const $ = id => document.getElementById(id);
  /* Global safety net: surface unexpected runtime errors instead of failing silently. */
  let lastGlobalErrorToast = 0;
  function reportGlobalError(kind, detail) {
    try { console.error(`[Hisaab] ${kind}:`, detail); } catch (_) {}
    const now = Date.now();
    if (now - lastGlobalErrorToast < 8000 || typeof window.showToast !== 'function') return;
    lastGlobalErrorToast = now;
    window.showToast('غیر متوقع مسئلہ پیش آیا۔ صفحہ دوبارہ کھولنے پر محفوظ ڈیٹا بحال رہے گا۔', 'error', 6000);
  }
  window.addEventListener('error', event => { if (event && event.message) reportGlobalError('uncaught', event.message); });
  window.addEventListener('unhandledrejection', event => { const reason = event && event.reason; reportGlobalError('promise', reason && reason.message ? reason.message : String(reason || '')); });
  let storageRevision = 0, nativeNeedsInit = false, legacySource = null, storageReadFailed = false, unsavedNative = false;
  let autoBackupTimer = null, autoBackupHandle = null, diskWriteBusy = false, diskWritePending = false, diskSyncTimer = null, pendingDiskHandle = null, unsavedDisk = false;
  const retrySave = document.createElement('button'); retrySave.type = 'button'; retrySave.id = 'retry-save'; retrySave.textContent = 'دوبارہ محفوظ کریں'; retrySave.hidden = true;
  const reconnectDiskBtn = document.createElement('button'); reconnectDiskBtn.type = 'button'; reconnectDiskBtn.id = 'reconnect-disk-file'; reconnectDiskBtn.hidden = true;
  $('save-state').after(retrySave); $('backup-legacy-controls').append(reconnectDiskBtn);
  const rowFields = ['orderType', 'balanceType', 'entryDate', 'sender', 'mobile', 'receiver', 'place', 'branch', 'balance', 'aed', 'pkr'];
  const fields = ['sender', 'mobile', 'receiver', 'place', 'branch', 'balance', 'aed', 'pkr'];
  const labels = ['ارسال کنندہ', 'موبائیل نمبر', 'وصول کنندہ', 'مقام', 'پارٹی', 'بقایا', 'درہم', 'روپیہ'];
  const moneyFields = ['balance', 'aed', 'pkr'];
  /* FIX-14: populated checks transactional fields (branch excluded to prevent draft loops) */
  const populated = r => ['sender', 'mobile', 'receiver', 'place', ...moneyFields].some(f => typeof r[f] === 'string' && r[f].trim());
  const formatAllah = value => String(value).replace(/[۰-۹]/g, c => String(c.charCodeAt(0) - 1776)).replace(/[٠-٩]/g, c => String(c.charCodeAt(0) - 1632)).replace(/(^|[\s\u060C\u06D4()\-]|\u0639\u0628\u062F|\u0621)\u0627\u0644\u0644[\u0651\u0670]*[\u06C1\u0647](?=$|[\s\u060C\u06D4()\-])/g, '$1\uFDF2');
  const cleanName = value => formatAllah(value).trim().replace(/\s+/g, ' ');
  const nameKey = value => cleanName(value).toLocaleLowerCase();
  const uid = () => crypto.randomUUID();
  const nfIN = new Intl.NumberFormat('en-IN');
  const validDateSet = new Set();
  const intAmountCache = new Map();
  function today() { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
  function dateValid(s) {
    if (typeof s !== 'string') return false;
    if (validDateSet.has(s)) return true;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
    const d = new Date(`${s}T12:00:00Z`);
    if (isNaN(d) || d.toISOString().slice(0, 10) !== s) return false;
    if (validDateSet.size > 4096) validDateSet.clear();
    validDateSet.add(s);
    return true;
  }
  function englishDigits(v) { return v.replace(/[۰-۹]/g, c => String(c.charCodeAt(0) - 1776)).replace(/[٠-٩]/g, c => String(c.charCodeAt(0) - 1632)).replace(/٫/g, '.').replace(/٬/g, ','); }
  function normalized(v) { return englishDigits(v).replace(/[,\s]/g, ''); }
  function integerAmount(v) {
    if (!v) return 0n;
    const cached = intAmountCache.get(v);
    if (cached !== undefined) return cached;
    const n = normalized(v);
    const res = !n ? 0n : /^-?\d{1,12}(\.0{1,2})?$/.test(n) ? BigInt(n.split('.')[0]) : null;
    if (intAmountCache.size > 4096) intAmountCache.clear();
    intAmountCache.set(v, res);
    return res;
  }
  function wholeText(v) { const n = integerAmount(v); return v.trim() && n !== null ? formatted(n) : v; }
  function formatted(n) { return nfIN.format(n); }
  function blank(branch = '') { return { ...Object.fromEntries(rowFields.map(f => [f, ''])), id: uid(), entryDate: state.date || today(), branch }; }
  const URDU_MONTHS = ['جنوری', 'فروری', 'مارچ', 'اپریل', 'مئی', 'جون', 'جولائی', 'اگست', 'ستمبر', 'اکتوبر', 'نومبر', 'دسمبر'];
  function fmtDate(iso) {
    if (!iso || typeof iso !== 'string') return '';
    const parts = iso.trim().split('-');
    if (parts.length !== 3) return iso;
    const y = parts[0], m = parseInt(parts[1], 10), d = parseInt(parts[2], 10);
    const monthName = URDU_MONTHS[m - 1] || parts[1];
    return `${d} ${monthName} ${y}ء`;
  }
  let journalController = null;
  let khataController = null;
  /* FIX-9: PIN hash and salt fields added to state; version stays 4 */
  let state = { journal: { date: today(), rows: [] }, version: 4, title: 'Hisaab Register', date: today(), pageNumber: 1, startSerial: 1, partySerials: Object.create(null), partyDateFilters: Object.create(null), fontSize: 16, branches: [], partyCurrencies: Object.create(null), rows: [], trash: [], lastBackupAt: null, lockedDates: [], pinCodeHash: '', pinSalt: '', khatas: [], tempLedger: [] };
  function activePageNumber() { return (Number(state.pageNumber) || 1) + (viewPage || 0); }
  const partyCurrency = name => name && Object.hasOwn(state.partyCurrencies || {}, name) && state.partyCurrencies[name] === 'afn' ? 'afn' : 'pkr';
  function currencyTotals(rows) { const sums = { pkr: 0n, afn: 0n }, invalid = new Set(); for (const r of rows) { const c = partyCurrency(r.branch), v = integerAmount(r.pkr); if (v === null) invalid.add(c); else sums[c] += v; } return { sums, invalid }; }
  function currencyText(rows) { const currencies = [...new Set(rows.map(r => partyCurrency(r.branch)))]; const { sums, invalid } = currencyTotals(rows); return (currencies.length ? currencies : ['pkr']).map(c => (currencies.length > 1 ? c.toUpperCase() + ': ' : '') + (invalid.has(c) ? 'رقم درست کریں' : formatted(sums[c]))).join('\n'); }
  const activeCurrency = () => selectedBranch.startsWith('b:') ? partyCurrency(selectedBranch.slice(2)) : 'pkr';
  let storageBlocked = false, selectedBranch = '', pendingBranchRow = null;
  function activeSerialContext() {
    const branchKey = selectedBranch.startsWith('b:') ? selectedBranch.slice(2) : (selectedBranch === '__unassigned' ? '__unassigned' : '__all');
    const isAllDates = Boolean($('all-dates')?.checked);
    const fromVal = $('date-from')?.value || '';
    const toVal = $('date-to')?.value || '';
    const refDate = (fromVal || toVal)
      ? (dateValid(fromVal) ? fromVal : (dateValid(toVal) ? toVal : (state.date || today())))
      : (dateValid(state.date) ? state.date : today());
    const ym = refDate.slice(0, 7);
    let priorInMonth = 0;
    if (!isAllDates && ym.length === 7) {
      for (let i = 0, len = state.rows.length; i < len; i++) {
        const r = state.rows[i];
        if (!populated(r) || !branchMatch(r)) continue;
        if (r.entryDate && r.entryDate.slice(0, 7) === ym && r.entryDate < refDate) {
          priorInMonth++;
        }
      }
    }
    return { branchKey, refDate, ym, isAllDates, priorInMonth };
  }
  function activeStartSerial() {
    if (!state.partySerials) state.partySerials = Object.create(null);
    const { branchKey, refDate, ym, isAllDates, priorInMonth } = activeSerialContext();
    const dateOverrideKey = `${branchKey}@${refDate}`;
    if (!isAllDates && Number.isInteger(state.partySerials[dateOverrideKey]) && state.partySerials[dateOverrideKey] > 0) {
      return state.partySerials[dateOverrideKey];
    }
    const monthBaseKey = `${branchKey}@${ym}`;
    const monthBase = Number.isInteger(state.partySerials[monthBaseKey]) && state.partySerials[monthBaseKey] > 0
      ? state.partySerials[monthBaseKey]
      : 1;
    return isAllDates ? 1 : (monthBase + priorInMonth);
  }
  function setActiveStartSerial(val) {
    const n = (!isNaN(val) && val > 0) ? Math.floor(val) : 1;
    if (!state.partySerials) state.partySerials = Object.create(null);
    const { branchKey, refDate, ym, isAllDates, priorInMonth } = activeSerialContext();
    const dateOverrideKey = `${branchKey}@${refDate}`;
    const monthBaseKey = `${branchKey}@${ym}`;
    if (isAllDates) {
      state.startSerial = n;
      return n;
    }
    if (n > priorInMonth) {
      delete state.partySerials[dateOverrideKey];
      state.partySerials[monthBaseKey] = n - priorInMonth;
    } else {
      state.partySerials[dateOverrideKey] = n;
    }
    return n;
  }
  const rowNodes = new Map();
  const pageSize = 200;
  let viewPage = 0, viewKey = '', registerPrintActive = false;
  const pageNav = document.createElement('div'); pageNav.className = 'register-pagination no-print'; pageNav.hidden = true;
  const pagePrev = document.createElement('button'), pageNext = document.createElement('button'), pageLabel = document.createElement('span');
  pagePrev.type = pageNext.type = 'button'; pagePrev.textContent = 'پچھلا صفحہ'; pageNext.textContent = 'اگلا صفحہ';
  pagePrev.id = 'register-page-prev'; pageNext.id = 'register-page-next'; pageLabel.id = 'register-page-label';
  pageNav.append(pagePrev, pageLabel, pageNext); document.querySelector('.table-wrap').after(pageNav);
  pagePrev.onclick = () => { viewPage = Math.max(0, viewPage - 1); applyFilter(); };
  pageNext.onclick = () => { viewPage++; applyFilter(); };
  function migrate(source, trustedSQLite = false) {
    if (!source || ![1, 2, 3, 4].includes(source.version) || typeof source.title !== 'string' || source.title.length > 100 || typeof source.date !== 'string' || (source.date && !dateValid(source.date)) || !Array.isArray(source.rows) || source.rows.length > 2000000) throw Error('Invalid backup');
    const titleVal = formatAllah(source.title);
    const registry = [];
    const registryByKey = new Map();
    function register(name) {
      if (typeof name !== 'string' || name.length > 300) throw Error('Invalid party');
      const cleaned = cleanName(name);
      if (!cleaned) return '';
      const key = nameKey(cleaned);
      const existing = registryByKey.get(key);
      if (existing) return existing;
      registry.push(cleaned);
      registryByKey.set(key, cleaned);
      return cleaned;
    }
    if (source.branches !== undefined && (!Array.isArray(source.branches) || source.branches.length > 50000)) throw Error('Invalid parties');
    (source.branches || []).forEach(register);
    let rows;
    if (trustedSQLite && source.version === 4) {
      rows = source.rows;
    } else {
      const ids = new Set();
      function convert(row) {
        if (!row || typeof row !== 'object') throw Error('Invalid row');
        const result = {};
        rowFields.forEach(f => { const v = row[f] === undefined && ['orderType', 'balanceType', 'entryDate', 'branch'].includes(f) ? '' : row[f]; if (typeof v !== 'string' || v.length > 300) throw Error('Invalid field'); result[f] = ['sender', 'receiver', 'place', 'balanceType'].includes(f) ? formatAllah(v) : v; });
        if (!['', 'bank', 'city'].includes(result.orderType)) throw Error('Invalid order type');
        if (result.entryDate && !dateValid(result.entryDate)) throw Error('Invalid date');
        if (!result.entryDate) result.entryDate = source.date || today();
        result.branch = register(result.branch);
        for (const f of [...moneyFields, 'mobile']) result[f] = moneyFields.includes(f) ? wholeText(englishDigits(result[f])) : englishDigits(result[f]);
        result.history = Array.isArray(row.history) ? row.history.slice(-30).map(h => ({ at: String(h.at || ''), field: String(h.field || ''), from: String(h.from || ''), to: String(h.to || '') })) : [];
        result.id = typeof row.id === 'string' && row.id.length < 100 && !ids.has(row.id) ? row.id : uid(); ids.add(result.id); return result;
      }
      rows = source.rows.map(convert);
      if (source.version === 3) rows.reverse();
    }
    const startSerial = Number.isInteger(source.startSerial) && source.startSerial > 0 ? source.startSerial : 1;
    const partySerials = Object.create(null);
    if (source.partySerials && typeof source.partySerials === 'object') {
      const regSet = new Set(registry);
      for (const [k, v] of Object.entries(source.partySerials)) {
        if (!Number.isInteger(v) || v <= 0) continue;
        const atIdx = k.lastIndexOf('@');
        const baseName = atIdx > 0 ? k.slice(0, atIdx) : k;
        if (baseName === '__unassigned' || baseName === '__all' || regSet.has(baseName)) {
          partySerials[k] = v;
        }
      }
    }
    const partyCurrencies = Object.create(null); for (const name of registry) { const raw = source.partyCurrencies; if (raw && Object.hasOwn(raw, name)) { if (!['pkr', 'afn'].includes(raw[name])) throw Error('Invalid currency'); partyCurrencies[name] = raw[name]; } }
    const partyDateFilters = Object.create(null);
    if (source.partyDateFilters && typeof source.partyDateFilters === 'object' && !Array.isArray(source.partyDateFilters)) {
      for (const [key, filter] of Object.entries(source.partyDateFilters)) {
        if (typeof key === 'string' && filter && typeof filter === 'object' && !Array.isArray(filter)) {
          const mode = ['day', 'range', 'all'].includes(filter.mode) ? filter.mode : 'day';
          const date = typeof filter.date === 'string' && dateValid(filter.date) ? filter.date : '';
          const from = typeof filter.from === 'string' && dateValid(filter.from) ? filter.from : '';
          const to = typeof filter.to === 'string' && dateValid(filter.to) ? filter.to : '';
          const allDates = Boolean(filter.allDates);
          partyDateFilters[key] = { mode, date, from, to, allDates };
        }
      }
    }
    /* FIX-30: prune and bound lockedDates to prevent memory growth */
    const lockedDates = Array.isArray(source.lockedDates) ? [...new Set(source.lockedDates.filter(d => typeof d === 'string' && dateValid(d)))].slice(-365) : [];
    /* Plain pinCode from older states/backups is deliberately dropped:
       only the salted hash (pinCodeHash/pinSalt) is carried forward, and
       no default PIN is ever injected. */
    let pinCodeHash = typeof source.pinCodeHash === 'string' ? source.pinCodeHash : '';
    let pinSalt = typeof source.pinSalt === 'string' ? source.pinSalt : '';
    /* Preserve recycle-bin entries through load/save (capped like the
       server validator); only malformed items are dropped. */
    const trash = [];
    if (Array.isArray(source.trash)) {
      for (const item of source.trash.slice(-20)) {
        if (!item || !Number.isInteger(item.index) || item.index < 0 || !item.row || typeof item.row !== 'object') continue;
        const row = { ...item.row };
        for (const f of rowFields) if (typeof row[f] !== 'string' || row[f].length > 300) row[f] = '';
        if (!['', 'bank', 'city'].includes(row.orderType)) row.orderType = '';
        if (!dateValid(row.entryDate)) row.entryDate = source.date || today();
        if (!registry.includes(row.branch)) row.branch = '';
        if (typeof row.id !== 'string' || !row.id || row.id.length >= 100) row.id = uid();
        trash.push({ index: item.index, row });
      }
    }
    return { journal: window.HisaabJournal.normalize(source.journal, source.date || today()), version: 4, title: titleVal, date: source.date || today(), pageNumber: Number.isInteger(source.pageNumber) && source.pageNumber > 0 ? source.pageNumber : 1, startSerial, partySerials, fontSize: Number.isInteger(source.fontSize) ? Math.max(15, Math.min(22, source.fontSize === 13 ? 16 : source.fontSize)) : 16, branches: registry, partyCurrencies, partyDateFilters, rows, trash, lastBackupAt: typeof source.lastBackupAt === 'string' && Number.isFinite(Date.parse(source.lastBackupAt)) ? source.lastBackupAt : null, lockedDates, pinCodeHash, pinSalt, khatas: window.HisaabKhata ? window.HisaabKhata.normalize(source.khatas || []) : (Array.isArray(source.khatas) ? source.khatas : []), tempLedger: window.HisaabKhata && typeof window.HisaabKhata.normalizeTempLedger === 'function' ? window.HisaabKhata.normalizeTempLedger(source.tempLedger || [], today()) : (Array.isArray(source.tempLedger) ? source.tempLedger : []), auth: source.auth && typeof source.auth === 'object' ? source.auth : (window.HisaabAuth ? window.HisaabAuth.getAuth() : null) };
  }
  let cloudReady = !isWebMode;
  let mongoSaveTimer = null, pendingMongoSave = null;

  /* FIX-3: serialize Mongo saves sequentially ensuring latest state snapshot */
  let mongoChain = Promise.resolve();
  function pushToMongo(cleanState, force = false) {
    const task = mongoChain.then(() => writeToMongo(cleanState, force));
    mongoChain = task.catch(() => {});
    return task;
  }
  async function writeToMongo(cleanState, force = false) {
    if (!isWebMode || !cloudReady) return;
    try {
      $('save-state').textContent = 'کلاؤڈ پر محفوظ ہو رہا ہے...';
      const res = await window.fetch('/api/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ state: cleanState, revision: storageRevision, force })
      });
      if (res.status === 409) {
        const conflictData = await res.json();
        console.warn('Concurrent edit conflict detected:', conflictData);
        unsavedNative = true;
        cloudReady = false;
        $('save-state').textContent = '⚠️ تضاد: سرور پر نیا ڈیٹا موجود ہے';
        retrySave.hidden = false;
        retrySave.textContent = 'نیا ڈیٹا لوڈ کریں';
        /* FIX-4: dedicated conflict resolution onclick */
        retrySave.onclick = () => {
          if (confirm('سرور پر نیا ڈیٹا آ چکا ہے۔ کیا آپ نیا ڈیٹا لوڈ کرنا چاہتے ہیں؟ (آپ کی مقامی غیر محفوظ تبدیلیاں تبدیل ہو جائیں گی)')) {
            cloudReady = true;
            unsavedNative = false;
            storageRevision = conflictData.serverRevision || 0;
            if (conflictData.serverState) {
              state = migrate(conflictData.serverState);
              window.HisaabState = state;
              if (!isWebMode) localStorage.setItem(KEY, JSON.stringify(state));
              render();
              if (khataController?.render) khataController.render();
              if (journalController?.reset) journalController.reset();
            }
            savedStatus();
          }
        };
        return false;
      }
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const result = await res.json();
      if (result.status === 'saved') {
        storageRevision = result.revision;
        unsavedNative = false;
        savedStatus(); document.dispatchEvent(new Event("hisaab:saved"));
        return true;
      }
    } catch (err) {
      console.warn('MongoDB save error:', err);
      unsavedNative = true;
      $('save-state').textContent = 'لوکل محفوظ — کلاؤڈ سنک ناکام';
      retrySave.hidden = false;
      retrySave.textContent = 'دوبارہ محفوظ کریں';
      retrySave.onclick = () => { if (storageReadFailed) location.reload(); else save(); };
      return false;
    }
  }

  /* FIX-3: debounce Mongo save with fresh snapshot */
  function scheduleMongoSave(cleanState) {
    if (!isWebMode || !cloudReady) return;
    unsavedNative = true;
    $('save-state').textContent = 'کلاؤڈ پر محفوظ ہو رہا ہے...';
    pendingMongoSave = cleanState;
    clearTimeout(mongoSaveTimer);
    mongoSaveTimer = setTimeout(() => {
      const data = pendingMongoSave;
      pendingMongoSave = null;
      if (data) pushToMongo(data);
    }, 400);
  }

  try {
    if (nativeStorage) {
      const loaded = nativeStorage.load();
      if (loaded?.status !== 'ok') throw Error(loaded?.message || 'Database unavailable');
      storageRevision = loaded.revision; nativeNeedsInit = loaded.state === null;
      $('save-state').title = loaded.filePath;
      if (nativeNeedsInit) { legacySource = localStorage.getItem(KEY); if (legacySource) state = migrate(JSON.parse(legacySource)); }
      else state = migrate(loaded.state, true);
      state.date = today();
      if (state.journal) state.journal.date = today();
      state.partyDateFilters = Object.create(null);
      const help = $('storage-help'); if (help) help.textContent = 'ڈیٹا اسی کمپیوٹر کی SQLite فائل میں محفوظ ہے؛ دوسرے کمپیوٹر کے لیے بیک اَپ لے کر بحال کریں۔';
    } else {
      const raw = !isWebMode && localStorage.getItem(KEY); if (raw) state = migrate(JSON.parse(raw));
      state.date = today();
      if (state.journal) state.journal.date = today();
      state.partyDateFilters = Object.create(null);
      if (isWebMode) {
        const help = $('storage-help'); if (help) help.textContent = 'ڈیٹا کلاؤڈ MongoDB Atlas سے منسلک ہو رہا ہے...';
      }
    }
  } catch { storageBlocked = true; storageReadFailed = true; alert('محفوظ ڈیٹا نہیں کھل سکا۔ اصل ڈیٹا محفوظ رکھا گیا ہے؛ دوبارہ کھولیں یا درست بیک اَپ بحال کریں۔'); }

  /* FIX-1 & FIX-2: writeState returns Promise in web mode and handles async status */
  function writeState(data, restore = false) {
    if (isWebMode && !cloudReady) throw Error('Cloud is not ready');
    if (!nativeStorage) {
      if (!isWebMode) localStorage.setItem(KEY, JSON.stringify(data));
      if (isWebMode) {
        if (restore) return pushToMongo(data).then(ok => { if (!ok) throw Error('Cloud restore failed'); });
        else scheduleMongoSave(data);
      }
      return;
    }
    const result = nativeNeedsInit ? nativeStorage.initialize(data, legacySource, storageRevision) : restore ? nativeStorage.restore(data, storageRevision, state) : nativeStorage.save(data, storageRevision);
    if (result?.status !== 'saved') throw Error(result?.message || 'Database save failed');
    storageRevision = result.revision; nativeNeedsInit = false; unsavedNative = false;
  }
  function updateOfficeUI() {}
  function savedStatus() {
    retrySave.hidden = true;
    retrySave.textContent = 'دوبارہ محفوظ کریں';
    retrySave.onclick = () => { if (storageReadFailed) location.reload(); else save(); };
    $('save-state').textContent = nativeStorage ? '✓ SQLite میں محفوظ ہے' : isWebMode ? '✓ MongoDB Atlas میں محفوظ ہے' : autoBackupHandle ? '✓ پی سی فائل میں محفوظ ہے' : '✓ محفوظ ہے';
    if (!nativeStorage && autoBackupHandle) $('save-state').title = autoBackupHandle.name;
    if (isWebMode) $('save-state').title = 'MongoDB Atlas Cloud Database';
  }

  // Fast delta tracking for O(1) non-blocking SQLite saves even at 1M+ entries
  const dirtyRegisterIds = new Set();
  const deletedRegisterIds = new Set();
  const dirtyJournalIds = new Set();
  const deletedJournalIds = new Set();
  const dirtyKhataAccountIds = new Set();
  const deletedKhataAccountIds = new Set();
  const dirtyKhataEntryKeys = new Set(); // `${khataId}\0${rowId}`
  const deletedKhataEntryIds = new Set(); // `${khataId}:${rowId}`
  let dirtyFullSync = !!nativeNeedsInit;
  let patchInFlight = false;
  let patchQueued = false;

  function markRowDirty(row) {
    if (!row || !row.id) return;
    dirtyRegisterIds.add(row.id);
    deletedRegisterIds.delete(row.id);
    updateRowInIndex(row);
  }
  function markRowDeleted(id) {
    if (!id) return;
    dirtyRegisterIds.delete(id);
    deletedRegisterIds.add(id);
    invalidateRowIndex();
  }
  function markJournalDirty(row) {
    if (!row || !row.id) return;
    dirtyJournalIds.add(row.id);
    deletedJournalIds.delete(row.id);
  }
  function markJournalDeleted(id) {
    if (!id) return;
    dirtyJournalIds.delete(id);
    deletedJournalIds.add(id);
  }
  function markKhataAccountDirty(khata) {
    if (!khata || !khata.id) return;
    dirtyKhataAccountIds.add(khata.id);
    deletedKhataAccountIds.delete(khata.id);
  }
  function markKhataAccountDeleted(khataId) {
    if (!khataId) return;
    dirtyKhataAccountIds.delete(khataId);
    deletedKhataAccountIds.add(khataId);
  }
  function markKhataEntryDirty(khataId, row) {
    if (!khataId || !row || !row.id) return;
    dirtyKhataEntryKeys.add(`${khataId}\0${row.id}`);
    deletedKhataEntryIds.delete(`${khataId}:${row.id}`);
  }
  function markKhataEntryDeleted(khataId, rowId) {
    if (!khataId || !rowId) return;
    dirtyKhataEntryKeys.delete(`${khataId}\0${rowId}`);
    deletedKhataEntryIds.add(`${khataId}:${rowId}`);
  }
  function clearAllDirtyTrackers() {
    dirtyRegisterIds.clear();
    deletedRegisterIds.clear();
    dirtyJournalIds.clear();
    deletedJournalIds.clear();
    dirtyKhataAccountIds.clear();
    deletedKhataAccountIds.clear();
    dirtyKhataEntryKeys.clear();
    deletedKhataEntryIds.clear();
  }
  function hasAnyDirtyDeltas() {
    return dirtyRegisterIds.size > 0 || deletedRegisterIds.size > 0 ||
      dirtyJournalIds.size > 0 || deletedJournalIds.size > 0 ||
      dirtyKhataAccountIds.size > 0 || deletedKhataAccountIds.size > 0 ||
      dirtyKhataEntryKeys.size > 0 || deletedKhataEntryIds.size > 0;
  }
  function markFullDirty() {
    dirtyFullSync = true;
    clearAllDirtyTrackers();
    invalidateRowIndex();
  }

  function buildRegisterDelta() {
    const regUpserts = [];
    const regDeletes = [...deletedRegisterIds];
    const indexMap = getRowIndexMap();
    for (const id of dirtyRegisterIds) {
      const idx = indexMap.get(id);
      const r = idx !== undefined ? state.rows[idx] : null;
      if (r && populated(r)) {
        regUpserts.push({ row: r, position: idx });
      } else {
        regDeletes.push(id);
      }
    }

    const journalUpserts = [];
    const journalDeletes = [...deletedJournalIds];
    if (dirtyJournalIds.size > 0 && Array.isArray(state.journal?.rows)) {
      const jRows = state.journal.rows;
      for (let i = 0; i < jRows.length; i++) {
        const jr = jRows[i];
        if (jr && dirtyJournalIds.has(jr.id)) {
          if ((jr.detail && jr.detail.trim()) || (jr.debit && jr.debit.trim()) || (jr.credit && jr.credit.trim())) {
            journalUpserts.push({ row: jr, position: i });
          } else {
            journalDeletes.push(jr.id);
          }
        }
      }
    }

    const khataAccountUpserts = [];
    const khataAccountDeletes = [...deletedKhataAccountIds];
    const khataEntryUpserts = [];
    const khataEntryDeletes = [...deletedKhataEntryIds];
    if ((dirtyKhataAccountIds.size > 0 || dirtyKhataEntryKeys.size > 0) && Array.isArray(state.khatas)) {
      for (let ki = 0; ki < state.khatas.length; ki++) {
        const k = state.khatas[ki];
        if (!k) continue;
        if (dirtyKhataAccountIds.has(k.id)) {
          khataAccountUpserts.push({ khata: k, position: ki });
        }
        if (dirtyKhataEntryKeys.size > 0 && Array.isArray(k.rows)) {
          for (let ri = 0; ri < k.rows.length; ri++) {
            const kr = k.rows[ri];
            if (kr && dirtyKhataEntryKeys.has(`${k.id}\0${kr.id}`)) {
              if ((kr.detail && kr.detail.trim()) || (kr.debit && kr.debit.trim()) || (kr.credit && kr.credit.trim())) {
                khataEntryUpserts.push({ khataId: k.id, row: kr, position: ri });
              } else {
                khataEntryDeletes.push(`${k.id}:${kr.id}`);
              }
            }
          }
        }
      }
    }

    const meta = {
      ...state,
      rows: undefined,
      trash: undefined,
      journal: { ...state.journal, rows: undefined },
      khatas: state.khatas !== undefined ? [] : undefined
    };
    return {
      metadata: meta,
      branches: state.branches,
      registerUpserts: regUpserts,
      registerDeletes: regDeletes,
      journalUpserts,
      journalDeletes,
      khataAccountUpserts,
      khataAccountDeletes,
      khataEntryUpserts,
      khataEntryDeletes
    };
  }

  function persistDeltaAsync() {
    if (!nativeStorage?.patch || nativeNeedsInit || dirtyFullSync || isWebMode) return false;
    if (patchInFlight) { patchQueued = true; return true; }
    const delta = buildRegisterDelta();
    const sentRegDirty = new Set(dirtyRegisterIds);
    const sentRegDeleted = new Set(deletedRegisterIds);
    const sentJDirty = new Set(dirtyJournalIds);
    const sentJDeleted = new Set(deletedJournalIds);
    const sentKAccDirty = new Set(dirtyKhataAccountIds);
    const sentKAccDeleted = new Set(deletedKhataAccountIds);
    const sentKEntDirty = new Set(dirtyKhataEntryKeys);
    const sentKEntDeleted = new Set(deletedKhataEntryIds);
    clearAllDirtyTrackers();
    patchInFlight = true;
    nativeStorage.patch(delta, storageRevision).then(result => {
      patchInFlight = false;
      if (result?.status === 'saved') {
        storageRevision = result.revision;
        unsavedNative = hasAnyDirtyDeltas() || patchQueued;
        savedStatus();
        document.dispatchEvent(new Event('hisaab:saved'));
        if (patchQueued || hasAnyDirtyDeltas()) {
          patchQueued = false;
          persistDeltaAsync();
        }
      } else {
        sentRegDirty.forEach(id => dirtyRegisterIds.add(id));
        sentRegDeleted.forEach(id => deletedRegisterIds.add(id));
        sentJDirty.forEach(id => dirtyJournalIds.add(id));
        sentJDeleted.forEach(id => deletedJournalIds.add(id));
        sentKAccDirty.forEach(id => dirtyKhataAccountIds.add(id));
        sentKAccDeleted.forEach(id => deletedKhataAccountIds.add(id));
        sentKEntDirty.forEach(k => dirtyKhataEntryKeys.add(k));
        sentKEntDeleted.forEach(id => deletedKhataEntryIds.add(id));
        dirtyFullSync = true;
        persist();
      }
    }).catch(() => {
      patchInFlight = false;
      dirtyFullSync = true;
      persist();
    });
    return true;
  }

  /* FIX-2: persist returns boolean and handles errors cleanly */
  function persist(allowAsyncDelta = false) {
    if (isWebMode && !cloudReady) return false;
    if (storageBlocked) { $('save-state').textContent = 'محفوظ نہیں ہو رہا — دوبارہ کھولیں یا بیک اَپ بحال کریں'; retrySave.hidden = false; return false; }
    if (allowAsyncDelta && !isWebMode && nativeStorage?.patch && !nativeNeedsInit && !dirtyFullSync) {
      return persistDeltaAsync();
    }
    if (!allowAsyncDelta && !isWebMode && nativeStorage?.patchSync && !nativeNeedsInit && !dirtyFullSync) {
      try {
        if (patchInFlight) {
          const head = nativeStorage.load();
          if (head?.status === 'ok' && Number.isSafeInteger(head.revision)) storageRevision = head.revision;
        }
        const delta = buildRegisterDelta();
        const result = nativeStorage.patchSync(delta, storageRevision);
        if (result?.status === 'saved') {
          storageRevision = result.revision;
          unsavedNative = false;
          clearAllDirtyTrackers();
          savedStatus();
          document.dispatchEvent(new Event('hisaab:saved'));
          return true;
        }
      } catch (_) { /* fall through to full writeState */ }
    }
    try {
      if (!isWebMode && nativeStorage && patchInFlight) {
        const head = nativeStorage.load();
        if (head?.status === 'ok' && Number.isSafeInteger(head.revision)) storageRevision = head.revision;
      }
      writeState({ ...state, rows: state.rows.filter(populated) });
      dirtyFullSync = false;
      clearAllDirtyTrackers();
      if (!isWebMode) { savedStatus(); document.dispatchEvent(new Event('hisaab:saved')); }
      return true;
    } catch {
      unsavedNative = !!nativeStorage; retrySave.hidden = false; $('save-state').textContent = 'محفوظ نہیں ہو سکا — دوبارہ کوشش کریں یا بیک اَپ لیں'; return false;
    }
  }
  let saveDebounceTimer = null;
  function flushSave(syncMode = true) {
    if (saveDebounceTimer) {
      clearTimeout(saveDebounceTimer);
      saveDebounceTimer = null;
    }
    const ok = persist(!syncMode);
    if (ok) { scheduleDiskSync(); scheduleAutoBackup(); }
    return ok;
  }
  function save(immediate = false, rowDeltaOnly = false) {
    if (!rowDeltaOnly) dirtyFullSync = true;
    if (immediate) return flushSave(!rowDeltaOnly);
    unsavedNative = !!nativeStorage;
    clearTimeout(saveDebounceTimer);
    saveDebounceTimer = setTimeout(() => {
      saveDebounceTimer = null;
      const ok = persist(true);
      if (ok) { scheduleDiskSync(); scheduleAutoBackup(); }
    }, 350);
    return true;
  }
  retrySave.onclick = () => { if (storageReadFailed) location.reload(); else flushSave(true); };
  window.addEventListener('beforeunload', event => { if (unsavedNative || saveDebounceTimer || hasAnyDirtyDeltas()) flushSave(true); if (unsavedNative || unsavedDisk) { event.preventDefault(); event.returnValue = ''; } });

  // O(1) Lazy + Incremental Row Indexer for 1,000,000+ entries
  let rowIndexVersion = 0;
  let indexedRowsRef = null;
  let indexedRowsLen = -1;
  let indexedVersion = -1;
  let rowsByDate = new Map();
  let rowsByBranch = new Map();
  let branchDateCounts = new Map();
  let branchTotalCounts = new Map();
  let rowByIdMap = new Map();
  let rowIndexPosMap = new Map();
  let lastSelectedCacheKey = '';
  let lastSelectedCacheVer = -1;
  let lastSelectedCacheRows = null;

  function invalidateRowIndex() {
    rowIndexVersion++;
    indexedVersion = -1;
    lastSelectedCacheVer = -1;
  }
  function _incBranchDate(b, d, delta) {
    let m = branchDateCounts.get(b);
    if (!m) { m = new Map(); branchDateCounts.set(b, m); }
    const next = (m.get(d) || 0) + delta;
    if (next <= 0) m.delete(d); else m.set(d, next);
    const tot = (branchTotalCounts.get(b) || 0) + delta;
    if (tot <= 0) branchTotalCounts.delete(b); else branchTotalCounts.set(b, tot);
  }
  function _addRowToBuckets(r) {
    const d = r.entryDate || '';
    const b = r.branch || '';
    let dList = rowsByDate.get(d);
    if (!dList) { dList = []; rowsByDate.set(d, dList); }
    dList.push(r);
    let bList = rowsByBranch.get(b);
    if (!bList) { bList = []; rowsByBranch.set(b, bList); }
    bList.push(r);
    _incBranchDate(b, d, 1);
    r._idxPop = true;
    r._idxDate = d;
    r._idxBranch = b;
  }
  function _removeRowFromBuckets(r) {
    const d = r._idxDate || '';
    const b = r._idxBranch || '';
    const dList = rowsByDate.get(d);
    if (dList) { const idx = dList.indexOf(r); if (idx >= 0) dList.splice(idx, 1); }
    const bList = rowsByBranch.get(b);
    if (bList) { const idx = bList.indexOf(r); if (idx >= 0) bList.splice(idx, 1); }
    _incBranchDate(b, d, -1);
    r._idxPop = false;
  }
  function updateRowInIndex(r) {
    // If index isn't built yet, let next ensureRowIndex() build it lazily
    if (indexedRowsRef !== state.rows || indexedVersion !== rowIndexVersion) {
      lastSelectedCacheVer = -1;
      return;
    }
    const isPop = populated(r);
    const d = r.entryDate || '';
    const b = r.branch || '';
    const wasPop = !!r._idxPop;
    if (!rowByIdMap.has(r.id)) {
      rowByIdMap.set(r.id, r);
      const pos = state.rows.lastIndexOf(r);
      if (pos >= 0) rowIndexPosMap.set(r.id, pos);
      indexedRowsLen = state.rows.length;
    }
    if (wasPop && (!isPop || r._idxDate !== d || r._idxBranch !== b)) {
      _removeRowFromBuckets(r);
    }
    if (isPop && !r._idxPop) {
      _addRowToBuckets(r);
    }
    rowIndexVersion++;
    indexedVersion = rowIndexVersion;
    lastSelectedCacheVer = -1;
  }
  function ensureRowIndex() {
    if (indexedRowsRef === state.rows && indexedRowsLen === state.rows.length && indexedVersion === rowIndexVersion) return;
    rowsByDate = new Map();
    rowsByBranch = new Map();
    branchDateCounts = new Map();
    branchTotalCounts = new Map();
    rowByIdMap = new Map();
    rowIndexPosMap = new Map();
    const rows = state.rows;
    for (let i = 0, len = rows.length; i < len; i++) {
      const r = rows[i];
      rowByIdMap.set(r.id, r);
      rowIndexPosMap.set(r.id, i);
      if (!populated(r)) { r._idxPop = false; continue; }
      _addRowToBuckets(r);
    }
    indexedRowsRef = rows;
    indexedRowsLen = rows.length;
    indexedVersion = rowIndexVersion;
  }
  function getRowById(id) {
    ensureRowIndex();
    return rowByIdMap.get(id) || null;
  }
  function getRowIndexMap() {
    ensureRowIndex();
    return rowIndexPosMap;
  }
  function findDraftForBranch() {
    const rows = state.rows;
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i];
      if (!populated(r)) {
        if (branchMatch(r)) return r;
      } else {
        if (rows.length - i > 8) break;
      }
    }
    return null;
  }

  const rowSearchCache = new WeakMap();
  function getRowSearchData(r) {
    const sig = `${r.sender}\0${r.receiver}\0${r.mobile}\0${r.place}\0${r.branch}`;
    let entry = rowSearchCache.get(r);
    if (!entry || entry.sig !== sig) {
      entry = {
        sig,
        text: formatAllah([r.sender, r.receiver, r.mobile, r.place, r.branch].join(' ')).toLocaleLowerCase(),
        mobileDigits: (r.mobile || '').replace(/[\s()+-]/g, '')
      };
      rowSearchCache.set(r, entry);
    }
    return entry;
  }
  const branchMatch = r => !selectedBranch || (selectedBranch === '__unassigned' ? !r.branch : r.branch === selectedBranch.slice(2));
  function rangeValid() { return !$('date-from').value || !$('date-to').value || $('date-from').value <= $('date-to').value; }
  const rangeActive = () => !!($('date-from').value || $('date-to').value);
  const dayMode = () => !rangeActive() && !$('all-dates').checked;
  function dateMatch(r) {
    if (rangeActive()) { const from = $('date-from').value, to = $('date-to').value; if (!r.entryDate) return false; return !(from && r.entryDate < from || to && r.entryDate > to); }
    return $('all-dates').checked || r.entryDate === state.date;
  }
  function queryMatch(r) {
    const query = formatAllah(englishDigits($('search').value)).trim().toLocaleLowerCase();
    if (!query) return true;
    const { text, mobileDigits } = getRowSearchData(r);
    const phoneQuery = query.replace(/[\s()+-]/g, '');
    return text.includes(query) || (/^\d+$/.test(phoneQuery) && mobileDigits.includes(phoneQuery));
  }
  function matches(r) { return populated(r) && branchMatch(r) && rangeValid() && dateMatch(r) && queryMatch(r); }
  const selectedRows = () => {
    const from = $('date-from').value, to = $('date-to').value;
    if (from && to && from > to) return [];
    const rActive = !!(from || to);
    const allDates = $('all-dates').checked;
    const curDate = state.date;
    const rawSearch = $('search').value;
    ensureRowIndex();
    const cacheKey = `${selectedBranch}\0${curDate}\0${allDates}\0${from}\0${to}\0${rawSearch}`;
    if (lastSelectedCacheVer === rowIndexVersion && lastSelectedCacheKey === cacheKey && lastSelectedCacheRows) {
      return lastSelectedCacheRows;
    }
    const targetBranch = selectedBranch.startsWith('b:') ? selectedBranch.slice(2) : null;
    const isUnassigned = selectedBranch === '__unassigned';
    const query = rawSearch ? formatAllah(englishDigits(rawSearch)).trim().toLocaleLowerCase() : '';
    const phoneQuery = query ? query.replace(/[\s()+-]/g, '') : '';
    const isPhoneQuery = phoneQuery.length > 0 && /^\d+$/.test(phoneQuery);

    let source;
    let dateAlreadyFiltered = false;
    let branchAlreadyFiltered = false;
    if (!rActive && !allDates) {
      source = rowsByDate.get(curDate || '') || [];
      dateAlreadyFiltered = true;
    } else if (selectedBranch) {
      source = rowsByBranch.get(isUnassigned ? '' : targetBranch) || [];
      branchAlreadyFiltered = true;
    } else {
      source = state.rows;
    }

    const result = [];
    for (let i = 0, len = source.length; i < len; i++) {
      const r = source[i];
      if (!dateAlreadyFiltered && !branchAlreadyFiltered && !populated(r)) continue;
      if (!branchAlreadyFiltered && selectedBranch) {
        if (isUnassigned ? r.branch : r.branch !== targetBranch) continue;
      }
      if (!dateAlreadyFiltered) {
        if (rActive) {
          const ed = r.entryDate;
          if (!ed || (from && ed < from) || (to && ed > to)) continue;
        } else if (!allDates && r.entryDate !== curDate) {
          continue;
        }
      }
      if (query) {
        const { text, mobileDigits } = getRowSearchData(r);
        if (!text.includes(query) && !(isPhoneQuery && mobileDigits.includes(phoneQuery))) continue;
      }
      result.push(r);
    }
    lastSelectedCacheKey = cacheKey;
    lastSelectedCacheVer = rowIndexVersion;
    lastSelectedCacheRows = result;
    return result;
  };
  function makeOption(value, label) { const option = document.createElement('option'); option.value = value; option.textContent = label; return option; }
  function branchOptions(select, value, filter = false) { select.replaceChildren(...(filter ? [makeOption('__unassigned', 'بغیر پارٹی')] : [makeOption('', 'بغیر پارٹی')]), ...state.branches.map(n => makeOption(filter ? 'b:' + n : n, n))); if (!filter) select.append(makeOption('__new_party__', '＋ نئی پارٹی')); select.value = value; }
  function ensureActiveParty() {
    const branches = state.branches || [];
    const hasBranch = selectedBranch && selectedBranch.startsWith('b:') && branches.includes(selectedBranch.slice(2));
    if (hasBranch || selectedBranch === '__unassigned') return;
    if (branches.length > 0) {
      selectedBranch = 'b:' + branches[0];
    } else {
      // Keep the register on the unified view when no party exists.
      // "بغیر پارٹی" is a real filter for rows explicitly saved without a party;
      // it must not be auto-selected or auto-created just because the list is empty.
      selectedBranch = '';
    }
  }

  function getCurrentFilterState() {
    const isAll = Boolean($('all-dates')?.checked);
    const fromVal = $('date-from')?.value || '';
    const toVal = $('date-to')?.value || '';
    const hasRange = Boolean(fromVal || toVal);
    const dayVal = $('date')?.value || state.date || today();
    let mode = 'day';
    if (isAll) mode = 'all';
    else if (hasRange) mode = 'range';
    return { mode, date: dayVal, from: fromVal, to: toVal, allDates: isAll };
  }

  function saveCurrentPartyDateFilter(branchKey) {
    if (!state.partyDateFilters) state.partyDateFilters = Object.create(null);
    const key = branchKey !== undefined ? branchKey : selectedBranch;
    state.partyDateFilters[key || ''] = getCurrentFilterState();
    updatePartyDateFilterBtnUI();
  }

  function restorePartyDateFilter(branchKey) {
    if (!state.partyDateFilters) state.partyDateFilters = Object.create(null);
    const key = branchKey !== undefined ? branchKey : selectedBranch;
    const filter = state.partyDateFilters[key || ''];
    if (filter) {
      if (filter.mode === 'all' || filter.allDates) {
        if ($('all-dates')) $('all-dates').checked = true;
        if ($('date-from')) $('date-from').value = '';
        if ($('date-to')) $('date-to').value = '';
        const d = filter.date && dateValid(filter.date) ? filter.date : (state.date || today());
        if ($('date')) $('date').value = d;
        state.date = d;
      } else if (filter.mode === 'range' || (filter.from || filter.to)) {
        if ($('all-dates')) $('all-dates').checked = false;
        if ($('date-from')) $('date-from').value = filter.from || '';
        if ($('date-to')) $('date-to').value = filter.to || '';
        const d = filter.date && dateValid(filter.date) ? filter.date : (state.date || today());
        if ($('date')) $('date').value = d;
        state.date = d;
        const drawer = $('range-drawer');
        if (drawer) drawer.hidden = true;
      } else {
        if ($('all-dates')) $('all-dates').checked = false;
        if ($('date-from')) $('date-from').value = '';
        if ($('date-to')) $('date-to').value = '';
        const d = filter.date && dateValid(filter.date) ? filter.date : today();
        if ($('date')) $('date').value = d;
        state.date = d;
      }
    } else {
      if ($('all-dates')) $('all-dates').checked = false;
      if ($('date-from')) $('date-from').value = '';
      if ($('date-to')) $('date-to').value = '';
      const d = state.date && dateValid(state.date) ? state.date : today();
      if ($('date')) $('date').value = d;
      state.date = d;
    }
    updatePartyDateFilterBtnUI();
  }

  function updatePartyDateFilterBtnUI() {
    const btn = $('party-date-filter-btn');
    if (!btn) return;
    const isFiltered = Boolean($('all-dates')?.checked || $('date-from')?.value || $('date-to')?.value);
    btn.classList.toggle('is-filtered', isFiltered);
    if (isFiltered) {
      const label = $('all-dates')?.checked ? 'تمام تاریخیں' : [$('date-from')?.value ? fmtDate($('date-from').value) : 'شروع', $('date-to')?.value ? fmtDate($('date-to').value) : 'آج'].join(' تا ');
      btn.textContent = `📅 تاریخ فلٹر: ${label}`;
      btn.title = `اس پارٹی کا تاریخ فلٹر فعال ہے (${label}) — تبدیل یا صاف کرنے کے لیے کلک کریں`;
    } else {
      btn.textContent = '📅 تاریخ فلٹر';
      btn.title = 'اس پارٹی کا تاریخ فلٹر و پرنٹ';
    }
  }

  let partyDialogMode = 'day';
  function setPartyDialogMode(mode) {
    partyDialogMode = mode === 'range' || mode === 'all' ? mode : 'day';
    const tabs = [
      ['day', $('pfilter-tab-day'), $('pfilter-sec-day')],
      ['range', $('pfilter-tab-range'), $('pfilter-sec-range')],
      ['all', $('pfilter-tab-all'), $('pfilter-sec-all')]
    ];
    for (const [m, tab, sec] of tabs) {
      const active = m === partyDialogMode;
      if (tab) {
        tab.classList.toggle('active', active);
        tab.setAttribute('aria-selected', String(active));
      }
      if (sec) sec.hidden = !active;
    }
    updatePartyDialogPreview();
  }

  function getPartyDialogMatchedRows() {
    const dayVal = $('party-dialog-day')?.value || state.date || today();
    const fromVal = $('party-dialog-from')?.value || '';
    const toVal = $('party-dialog-to')?.value || '';
    return state.rows.filter(r => {
      if (!populated(r) || !branchMatch(r)) return false;
      if (partyDialogMode === 'all') return true;
      if (partyDialogMode === 'range') {
        if (!fromVal && !toVal) return r.entryDate === dayVal;
        if (!r.entryDate) return false;
        return !((fromVal && r.entryDate < fromVal) || (toVal && r.entryDate > toVal));
      }
      return r.entryDate === dayVal;
    });
  }

  function getPrintPeriodText(rows = selectedRows()) {
    const dates = rows.map(r => r.entryDate || state.date).filter(Boolean).sort();
    if (rangeActive()) {
      const fromVal = $('date-from')?.value || '';
      const toVal = $('date-to')?.value || '';
      const startD = fromVal ? fmtDate(fromVal) : (dates[0] ? fmtDate(dates[0]) : 'شروع');
      const endD = toVal ? fmtDate(toVal) : (dates.length ? fmtDate(dates[dates.length - 1]) : fmtDate(today()));
      return startD === endD ? startD : `${startD} تا ${endD}`;
    }
    if ($('all-dates')?.checked) {
      if (dates.length > 0) {
        const startD = fmtDate(dates[0]);
        const endD = fmtDate(dates[dates.length - 1]);
        return startD === endD ? `تمام تاریخیں (${startD})` : `تمام تاریخیں (${startD} تا ${endD})`;
      }
      return 'تمام تاریخیں';
    }
    return '';
  }

  function updatePartyDialogPreview() {
    const countEl = $('party-dialog-match-count');
    const amountsEl = $('party-dialog-match-amounts');
    if (!countEl || !amountsEl) return;
    const matched = getPartyDialogMatchedRows();
    const dates = matched.map(r => r.entryDate || state.date).filter(Boolean).sort();
    const dayVal = $('party-dialog-day')?.value || state.date || today();
    const fromVal = $('party-dialog-from')?.value || '';
    const toVal = $('party-dialog-to')?.value || '';
    let periodLabel = fmtDate(dayVal);
    if (partyDialogMode === 'range') {
      const startD = fromVal ? fmtDate(fromVal) : (dates[0] ? fmtDate(dates[0]) : 'شروع');
      const endD = toVal ? fmtDate(toVal) : (dates.length ? fmtDate(dates[dates.length - 1]) : fmtDate(today()));
      periodLabel = `${startD} تا ${endD}`;
    } else if (partyDialogMode === 'all') {
      periodLabel = dates.length
        ? (dates[0] === dates[dates.length - 1]
          ? `تمام تاریخیں (${fmtDate(dates[0])})`
          : `تمام تاریخیں (${fmtDate(dates[0])} تا ${fmtDate(dates[dates.length - 1])})`)
        : 'تمام تاریخیں';
    }
    countEl.textContent = `${matched.length} انٹریاں منتخب ہیں — دورانیہ: ${periodLabel}`;
    let totAed = 0n, totBal = 0n;
    for (const r of matched) {
      const a = integerAmount(r.aed);
      const b = integerAmount(r.balance);
      if (a !== null) totAed += a;
      if (b !== null) totBal += b;
    }
    amountsEl.textContent = matched.length
      ? `درہم: ${formatted(totAed)} | بقایا: ${formatted(totBal)} | کل: ${currencyText(matched).replace(/\n/g, ' + ')}`
      : 'کل رقم: 0';
  }

  function openPartyDateDialog() {
    const dialog = $('party-date-dialog');
    if (!dialog) return;
    const partyLabel = selectedBranch.startsWith('b:')
      ? selectedBranch.slice(2)
      : selectedBranch === '__unassigned'
        ? 'بغیر پارٹی'
        : 'تمام پارٹیاں';
    if ($('party-dialog-branch-name')) $('party-dialog-branch-name').textContent = partyLabel;
    const cur = getCurrentFilterState();
    if ($('party-dialog-day')) $('party-dialog-day').value = cur.date || state.date || today();
    if ($('party-dialog-from')) $('party-dialog-from').value = cur.from || '';
    if ($('party-dialog-to')) $('party-dialog-to').value = cur.to || '';
    setPartyDialogMode(cur.mode);
    if (!dialog.open) dialog.showModal();
  }

  function applyPartyDialogFilter() {
    const dayVal = $('party-dialog-day')?.value || state.date || today();
    const fromVal = $('party-dialog-from')?.value || '';
    const toVal = $('party-dialog-to')?.value || '';
    if (partyDialogMode === 'range' && fromVal && toVal && fromVal > toVal) {
      alert('تاریخ سے، تاریخ تک سے آگے نہیں ہو سکتی۔');
      return false;
    }
    if (partyDialogMode === 'all') {
      if ($('all-dates')) $('all-dates').checked = true;
      if ($('date-from')) $('date-from').value = '';
      if ($('date-to')) $('date-to').value = '';
      if ($('range-drawer')) $('range-drawer').hidden = true;
      if ($('toggle-range')) $('toggle-range').classList.remove('active');
    } else if (partyDialogMode === 'range' && (fromVal || toVal)) {
      if ($('all-dates')) $('all-dates').checked = false;
      if ($('date-from')) $('date-from').value = fromVal;
      if ($('date-to')) $('date-to').value = toVal;
      if ($('range-drawer')) $('range-drawer').hidden = true;
      if ($('toggle-range')) $('toggle-range').classList.add('active');
    } else {
      if ($('all-dates')) $('all-dates').checked = false;
      if ($('date-from')) $('date-from').value = '';
      if ($('date-to')) $('date-to').value = '';
      if ($('range-drawer')) $('range-drawer').hidden = true;
      if ($('toggle-range')) $('toggle-range').classList.remove('active');
      if (dateValid(dayVal)) {
        state.date = dayVal;
        if ($('date')) $('date').value = dayVal;
        for (let i = state.rows.length - 1; i >= 0; i--) {
          if (!populated(state.rows[i])) state.rows[i].entryDate = state.date || today();
          else break;
        }
      }
    }
    saveCurrentPartyDateFilter();
    save(false, true);
    applyFilter(true);
    renderPartyTabs();
    return true;
  }

  if ($('party-date-filter-btn')) $('party-date-filter-btn').onclick = openPartyDateDialog;
  if ($('close-party-date-dialog')) $('close-party-date-dialog').onclick = () => $('party-date-dialog')?.close();
  if ($('pfilter-tab-day')) $('pfilter-tab-day').onclick = () => setPartyDialogMode('day');
  if ($('pfilter-tab-range')) $('pfilter-tab-range').onclick = () => setPartyDialogMode('range');
  if ($('pfilter-tab-all')) $('pfilter-tab-all').onclick = () => setPartyDialogMode('all');
  if ($('party-dialog-day')) $('party-dialog-day').addEventListener('input', updatePartyDialogPreview);
  if ($('party-dialog-from')) $('party-dialog-from').addEventListener('input', updatePartyDialogPreview);
  if ($('party-dialog-to')) $('party-dialog-to').addEventListener('input', updatePartyDialogPreview);
  if ($('party-dialog-day-today')) {
    $('party-dialog-day-today').onclick = () => {
      if ($('party-dialog-day')) $('party-dialog-day').value = today();
      updatePartyDialogPreview();
    };
  }
  if ($('pfilter-preset-7d')) {
    $('pfilter-preset-7d').onclick = () => {
      const t = today();
      if ($('party-dialog-from')) $('party-dialog-from').value = shiftDate(t, -6);
      if ($('party-dialog-to')) $('party-dialog-to').value = t;
      updatePartyDialogPreview();
    };
  }
  if ($('pfilter-preset-month')) {
    $('pfilter-preset-month').onclick = () => {
      const t = today();
      if ($('party-dialog-from')) $('party-dialog-from').value = t.slice(0, 8) + '01';
      if ($('party-dialog-to')) $('party-dialog-to').value = t;
      updatePartyDialogPreview();
    };
  }
  if ($('pfilter-preset-prev-month')) {
    $('pfilter-preset-prev-month').onclick = () => {
      const [y, m] = today().split('-').map(Number);
      const firstPrev = new Date(y, m - 2, 1);
      const lastPrev = new Date(y, m - 1, 0);
      const fmt = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      if ($('party-dialog-from')) $('party-dialog-from').value = fmt(firstPrev);
      if ($('party-dialog-to')) $('party-dialog-to').value = fmt(lastPrev);
      updatePartyDialogPreview();
    };
  }
  if ($('party-dialog-apply')) {
    $('party-dialog-apply').onclick = () => {
      if (applyPartyDialogFilter()) $('party-date-dialog')?.close();
    };
  }
  if ($('party-dialog-reset')) {
    $('party-dialog-reset').onclick = () => {
      const t = today();
      if ($('party-dialog-day')) $('party-dialog-day').value = t;
      if ($('party-dialog-from')) $('party-dialog-from').value = '';
      if ($('party-dialog-to')) $('party-dialog-to').value = '';
      setPartyDialogMode('day');
      if (applyPartyDialogFilter()) $('party-date-dialog')?.close();
    };
  }
  if ($('party-dialog-print')) {
    $('party-dialog-print').onclick = () => {
      if (applyPartyDialogFilter()) {
        $('party-date-dialog')?.close();
        $('print')?.click();
      }
    };
  }
  if ($('party-dialog-pdf')) {
    $('party-dialog-pdf').onclick = () => {
      if (applyPartyDialogFilter()) {
        $('party-date-dialog')?.close();
        $('save-pdf')?.click();
      }
    };
  }

  function branchDateMatch(r, branchKey) {
    if (branchKey === selectedBranch) return dateMatch(r);
    const filter = state.partyDateFilters?.[branchKey || ''];
    if (!filter || filter.mode === 'day') {
      const d = filter?.date || state.date || today();
      return r.entryDate === d;
    }
    if (filter.mode === 'all' || filter.allDates) return true;
    if (filter.mode === 'range') {
      const from = filter.from || '', to = filter.to || '';
      if (!r.entryDate) return false;
      return !(from && r.entryDate < from || to && r.entryDate > to);
    }
    return true;
  }

  function partyDateCounts() {
    ensureRowIndex();
    const byBranch = new Map();
    let allCount = 0, unassignedCount = 0;
    const from = $('date-from').value, to = $('date-to').value;
    const rActive = !!(from || to);
    const allDates = $('all-dates').checked;
    const curDate = state.date || today();
    const filters = state.partyDateFilters;

    const countForBranchRange = (b, fFrom, fTo) => {
      const dm = branchDateCounts.get(b);
      if (!dm) return 0;
      let sum = 0;
      for (const [d, c] of dm) {
        if (d && !(fFrom && d < fFrom) && !(fTo && d > fTo)) sum += c;
      }
      return sum;
    };

    // O(parties * uniqueDates) instead of O(1,000,000 rows) — sub-millisecond!
    for (const b of branchTotalCounts.keys()) {
      const bKey = b ? 'b:' + b : '__unassigned';
      let activeBranchCount = 0;
      if (rActive) activeBranchCount = countForBranchRange(b, from, to);
      else if (allDates) activeBranchCount = branchTotalCounts.get(b) || 0;
      else activeBranchCount = branchDateCounts.get(b)?.get(curDate) || 0;
      allCount += activeBranchCount;

      let bCount = 0;
      if (bKey === selectedBranch) {
        bCount = activeBranchCount;
      } else {
        const filter = filters?.[bKey];
        if (!filter || filter.mode === 'day') {
          bCount = branchDateCounts.get(b)?.get(filter?.date || curDate) || 0;
        } else if (filter.mode === 'all' || filter.allDates) {
          bCount = branchTotalCounts.get(b) || 0;
        } else if (filter.mode === 'range') {
          bCount = countForBranchRange(b, filter.from || '', filter.to || '');
        } else {
          bCount = branchTotalCounts.get(b) || 0;
        }
      }
      if (bCount > 0) {
        if (!b) unassignedCount += bCount;
        else byBranch.set(b, bCount);
      }
    }
    return { allCount, unassignedCount, byBranch };
  }

  let draggedPartyName = null;
  function moveParty(name, targetIndex) {
    const from = state.branches.indexOf(name);
    if (from < 0) return;
    const to = Math.max(0, Math.min(state.branches.length - 1, targetIndex));
    if (from === to) return;
    state.branches.splice(from, 1);
    state.branches.splice(to, 0, name);
    save();
    updateBranches();
    if ($('branch-dialog')?.open) renderBranchList();
  }

  /* FIX-37: renderPartyTabs uses textContent DOM nodes without innerHTML */
  function renderPartyTabs() {
    const container = $('party-tabs');
    if (!container) return;
    ensureActiveParty();
    container.replaceChildren();

    const { unassignedCount, byBranch } = partyDateCounts();
    const ordered = state.branches;
    for (const name of ordered) {
      const tab = document.createElement('button'); tab.type = 'button'; const isSel = selectedBranch === 'b:' + name; tab.className = 'party-tab' + (isSel ? ' active' : ''); tab.role = 'tab'; tab.setAttribute('aria-selected', isSel ? 'true' : 'false');
      tab.draggable = true;
      tab.dataset.partyName = name;
      tab.title = 'کلک کر کے کھولیں — ترتیب بدلنے کے لیے ڈریگ کریں';
      const count = byBranch.get(name) || 0;
      const isAfn = partyCurrency(name) === 'afn';
      const title = document.createElement('span'); title.textContent = '🏢 ' + name; tab.append(title); if (isAfn) { const tag = document.createElement('span'); tag.className = 'tab-curr-tag'; tag.textContent = 'افغانی'; tab.append(tag); } const badge = document.createElement('span'); badge.className = 'tab-badge'; badge.textContent = count; tab.append(badge);
      tab.onclick = () => selectPartyTab('b:' + name);
      tab.addEventListener('dragstart', e => {
        draggedPartyName = name;
        tab.classList.add('is-dragging');
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', name);
        }
      });
      tab.addEventListener('dragover', e => {
        if (!draggedPartyName || draggedPartyName === name) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
        tab.classList.add('drag-over');
      });
      tab.addEventListener('dragleave', () => tab.classList.remove('drag-over'));
      tab.addEventListener('drop', e => {
        e.preventDefault();
        tab.classList.remove('drag-over');
        const src = draggedPartyName || e.dataTransfer?.getData('text/plain');
        if (src && src !== name) {
          const targetIdx = state.branches.indexOf(name);
          if (targetIdx >= 0) moveParty(src, targetIdx);
        }
      });
      tab.addEventListener('dragend', () => {
        draggedPartyName = null;
        container.querySelectorAll('.party-tab').forEach(t => t.classList.remove('is-dragging', 'drag-over'));
      });
      container.append(tab);
    }
    if (unassignedCount > 0 || selectedBranch === '__unassigned') {
      const unassignedTab = document.createElement('button'); unassignedTab.type = 'button'; const isSel = selectedBranch === '__unassigned'; unassignedTab.className = 'party-tab' + (isSel ? ' active' : ''); unassignedTab.role = 'tab'; unassignedTab.setAttribute('aria-selected', isSel ? 'true' : 'false');
      const labelSpan = document.createElement('span'); labelSpan.textContent = 'بغیر پارٹی';
      const badgeSpan = document.createElement('span'); badgeSpan.className = 'tab-badge'; badgeSpan.textContent = String(unassignedCount);
      unassignedTab.append(labelSpan, badgeSpan);
      unassignedTab.onclick = () => selectPartyTab('__unassigned');
      container.append(unassignedTab);
    }
  }
  function selectPartyTab(value) {
    if (value !== selectedBranch) {
      if (document.activeElement && document.activeElement.closest?.('#rows')) {
        document.activeElement.blur();
      }
      saveCurrentPartyDateFilter(selectedBranch);
      selectedBranch = value;
      restorePartyDateFilter(value);
    }
    if ($('branch-filter')) $('branch-filter').value = value;
    applyFilter();
    const pages = Math.max(1, Math.ceil(selectedRows().length / pageSize));
    if (viewPage !== pages - 1) { viewPage = pages - 1; applyFilter(); }
    updatePartyTabsActive();
    const draft = findDraftForBranch();
    if (draft) focusRow(draft);
  }
  function updatePartyTabsActive() {
    const container = $('party-tabs');
    if (!container) return;

    const ordered = state.branches;
    const { unassignedCount, byBranch } = partyDateCounts();
    const hasUnassigned = unassignedCount > 0 || selectedBranch === '__unassigned';
    const expectedCount = ordered.length + (hasUnassigned ? 1 : 0);
    if (container.children.length !== expectedCount) { renderPartyTabs(); return; }
    Array.from(container.children).forEach((tab, i) => {
      let tabVal = i < ordered.length ? 'b:' + ordered[i] : '__unassigned';
      const isSel = selectedBranch === tabVal;
      tab.classList.toggle('active', isSel);
      tab.setAttribute('aria-selected', isSel ? 'true' : 'false');
      const badge = tab.querySelector('.tab-badge');
      if (badge) badge.textContent = i < ordered.length ? (byBranch.get(ordered[i]) || 0) : unassignedCount;
    });
    updatePartyDateFilterBtnUI();
  }
  function updateBranches() { ensureActiveParty(); branchOptions($('branch-filter'), selectedBranch, true); for (const [id, tr] of rowNodes) { const row = getRowById(id); const select = tr.querySelector('[data-field="branch"]'); if (select && row) branchOptions(select, row.branch); } renderPartyTabs(); }
  function draftRowsLast(rows) {
    const populatedRows = rows.filter(populated);
    const draftRows = rows.filter(r => !populated(r));
    return [...populatedRows, ...draftRows];
  }
  function ensureDraft() {
    const rows = state.rows;
    const rowsEl = $('rows');
    let hasMatchingDraft = false;
    // Draft rows live at the tail of state.rows; O(1) tail scan instead of O(N) full-array scan
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i];
      if (!populated(r)) {
        if (branchMatch(r)) hasMatchingDraft = true;
        const node = rowNodes.get(r.id);
        if (node && node !== rowsEl.lastElementChild && !node.contains(document.activeElement)) {
          rowsEl.append(node);
        }
      } else {
        break;
      }
    }
    if (hasMatchingDraft) return;
    const activeTr = document.activeElement?.closest('#rows tr');
    const activeRowObj = activeTr?.dataset?.id ? getRowById(activeTr.dataset.id) : null;
    if (activeTr && !activeTr.hidden && activeRowObj && branchMatch(activeRowObj)) return;
    const row = blank(selectedBranch.startsWith('b:') ? selectedBranch.slice(2) : '');
    state.rows.push(row);
    if (indexedRowsRef === state.rows && indexedVersion === rowIndexVersion) {
      row._idxPop = false;
      rowByIdMap.set(row.id, row);
      rowIndexPosMap.set(row.id, state.rows.length - 1);
      indexedRowsLen = state.rows.length;
    }
    appendRow(row);
  }
  function totals(rows = selectedRows()) {
    let totalBalance = 0n, totalAed = 0n, totalPkr = 0n;
    let sumPkr = 0n, sumAfn = 0n;
    let invalidBal = false, invalidAed = false, invalidPkr = false;
    let invalidPkrCurr = false, invalidAfnCurr = false;
    let hasPkr = false, hasAfn = false;
    const byType = new Map();
    for (let i = 0, len = rows.length; i < len; i++) {
      const row = rows[i];
      const bVal = integerAmount(row.balance);
      if (bVal === null) invalidBal = true;
      else {
        totalBalance += bVal;
        if (row.balanceType && row.balanceType.trim() && bVal > 0n) {
          const t = row.balanceType.trim();
          byType.set(t, (byType.get(t) || 0n) + bVal);
        }
      }
      const aVal = integerAmount(row.aed);
      if (aVal === null) invalidAed = true;
      else totalAed += aVal;
      const pVal = integerAmount(row.pkr);
      const curr = partyCurrency(row.branch);
      if (curr === 'afn') hasAfn = true; else hasPkr = true;
      if (pVal === null) {
        invalidPkr = true;
        if (curr === 'afn') invalidAfnCurr = true; else invalidPkrCurr = true;
      } else {
        totalPkr += pVal;
        if (curr === 'afn') sumAfn += pVal; else sumPkr += pVal;
      }
    }
    const invalidAny = invalidBal || invalidAed;
    $('total-balance').textContent = invalidBal ? 'رقم درست کریں' : formatted(totalBalance);
    $('total-aed').textContent = invalidAed ? 'رقم درست کریں' : formatted(totalAed);
    const balEl = $('total-balance');
    if (balEl && !invalidAny) {
      const parts = [];
      for (const [name, sum] of byType) parts.push(`${name}: ${formatted(sum)}`);
      balEl.title = parts.length ? `کل بقایا: ${formatted(totalBalance)} (${parts.slice(0, 4).join(' | ')}${parts.length > 4 ? '...' : ''})` : `کل بقایا: ${formatted(totalBalance)}`;
    }
    const netEl = $('total-net-aed');
    if (netEl) {
      const netAed = totalAed - totalBalance;
      netEl.textContent = invalidAny ? 'موجودہ درہم: رقم درست کریں' : `موجودہ درہم: ${formatted(netAed)}`;
    }
    const ordersEl = $('total-orders-count');
    if (ordersEl) ordersEl.textContent = `آرڈرز تعداد: ${rows.length}`;
    const currLines = [];
    if (hasPkr && hasAfn) {
      currLines.push('PKR: ' + (invalidPkrCurr ? 'رقم درست کریں' : formatted(sumPkr)));
      currLines.push('AFN: ' + (invalidAfnCurr ? 'رقم درست کریں' : formatted(sumAfn)));
    } else if (hasAfn) {
      currLines.push(invalidAfnCurr ? 'رقم درست کریں' : formatted(sumAfn));
    } else {
      currLines.push(invalidPkrCurr ? 'رقم درست کریں' : formatted(sumPkr));
    }
    const currTextJoined = currLines.join('\n');
    $('total-pkr').textContent = currLines.map(s => `(${s})`).join('\n');
    $('count').textContent = `${rows.length} اندراجات`;
    ['total-balance', 'total-aed', 'total-pkr', 'total-orders-count', 'total-net-aed'].forEach(id => { const el = $(id); if (el) el.classList.add('total-bombay-black'); });
    const fractional = invalidBal || invalidAed || invalidPkr;
    const rValid = rangeValid();
    $('filter-message').textContent = !rValid ? 'تاریخ سے، تاریخ تک سے آگے نہیں ہو سکتی۔' : dayMode() ? `${fmtDate(state.date)} کی ${rows.length} انٹریاں۔ پرنٹ اور مجموعہ انہی کا ہے۔` : `${rows.length} انٹریاں منتخب ہیں۔ پرنٹ اور مجموعہ انہی کا ہے۔ نئی انٹری کے لیے روزانہ منظر کھولیں۔`;
    if (fractional) $('filter-message').textContent += ' رقم میں صرف مکمل عدد لکھیں؛ پرانی اعشاری رقم کو خود نہیں بدلا گیا۔';
    $('filter-message').classList.toggle('error', !rValid || fractional);
    updateAuditPanel(rows, { count: rows.length, totalAed, totalPkr, hasAfn, hasPkr, currTextJoined });
    return { hasAfn, hasPkr };
  }

  let auditPanelInitialized = false;
  function updateAuditPanel(rows = selectedRows(), precomputed = null) {
    const rateInput = $('audit-rate-input');
    const feeInput = $('audit-fee-input');
    if (!rateInput || !feeInput) return;

    if (!auditPanelInitialized) {
      initAuditPanel();
    }

    let count = 0, totalAed = 0n, totalPkr = 0n, hasAfn = false, hasPkr = false;
    let currTextJoined = null;
    if (precomputed) {
      count = precomputed.count;
      totalAed = precomputed.totalAed;
      totalPkr = precomputed.totalPkr;
      hasAfn = precomputed.hasAfn;
      hasPkr = precomputed.hasPkr;
      currTextJoined = precomputed.currTextJoined;
    } else {
      for (let i = 0, len = rows.length; i < len; i++) {
        const r = rows[i];
        if (!populated(r)) continue;
        count++;
        const a = integerAmount(r.aed);
        if (a !== null) totalAed += a;
        const p = integerAmount(r.pkr);
        if (p !== null) totalPkr += p;
        if (partyCurrency(r.branch) === 'afn') hasAfn = true;
        else hasPkr = true;
      }
    }
    const entriesCountEl = $('audit-entries-count');
    if (entriesCountEl) entriesCountEl.textContent = count;

    let feePerEntry = parseFloat(feeInput.value);
    if (isNaN(feePerEntry) || feePerEntry < 0) feePerEntry = 10;

    const totalFee = BigInt(Math.max(0, Math.round(count * feePerEntry)));
    const totalFeeEl = $('audit-total-fee');
    if (totalFeeEl) totalFeeEl.textContent = `${formatted(totalFee)} درہم`;

    const totalAedEl = $('audit-total-aed');
    if (totalAedEl) totalAedEl.textContent = formatted(totalAed);

    const netAed = totalAed > totalFee ? totalAed - totalFee : 0n;
    const netAedEl = $('audit-net-aed');
    if (netAedEl) netAedEl.textContent = formatted(netAed);

    const isMixedCurrency = hasAfn && hasPkr;
    const isAfn = (selectedBranch.startsWith('b:') && partyCurrency(selectedBranch.slice(2)) === 'afn') || (hasAfn && !hasPkr);
    const currLabel = isAfn ? 'افغانی' : 'روپیہ';

    const actualPkrEl = $('audit-actual-pkr');
    if (actualPkrEl) {
      actualPkrEl.textContent = isMixedCurrency ? (currTextJoined || currencyText(rows)).replace(/\n/g, ' + ') : `${formatted(totalPkr)} ${currLabel}`;
      const actualLbl = actualPkrEl.previousElementSibling;
      if (actualLbl && actualLbl.classList.contains('metric-label')) {
        actualLbl.textContent = isMixedCurrency ? 'رجسٹر کل رقم' : `رجسٹر کل ${currLabel}`;
      }
    }

    const rateVal = parseFloat(rateInput.value);
    const banner = $('audit-result-banner');
    const icon = $('audit-status-icon');
    const text = $('audit-status-text');
    const badge = $('audit-diff-badge');
    const calcPkrEl = $('audit-calculated-pkr');
    if (calcPkrEl) {
      const calcLbl = calcPkrEl.previousElementSibling;
      if (calcLbl && calcLbl.classList.contains('metric-label')) {
        calcLbl.textContent = isMixedCurrency ? 'حسابی رقم' : `حسابی رقم (${currLabel})`;
      }
    }

    if (!banner || !icon || !text || !badge || !calcPkrEl) return;

    if (isMixedCurrency) {
      calcPkrEl.textContent = '—';
      banner.className = 'audit-status-banner neutral';
      icon.textContent = 'ℹ️';
      text.textContent = 'پارٹی منتخب کریں';
      text.hidden = false;
      badge.hidden = true;
      return;
    }

    if (isNaN(rateVal) || rateVal <= 0) {
      calcPkrEl.textContent = '—';
      banner.className = 'audit-status-banner neutral';
      icon.textContent = 'ℹ️';
      text.textContent = count ? 'ریٹ درج کریں' : 'کوئی انٹری نہیں';
      text.hidden = false;
      badge.hidden = true;
      return;
    }

    const calculatedPkr = BigInt(Math.round(Number(netAed) * rateVal));
    calcPkrEl.textContent = `${formatted(calculatedPkr)} ${currLabel}`;

    const diff = totalPkr - calculatedPkr;
    const absDiff = diff < 0n ? -diff : diff;

    if (count === 0) {
      banner.className = 'audit-status-banner neutral';
      icon.textContent = 'ℹ️';
      text.textContent = 'کوئی انٹری نہیں';
      text.hidden = false;
      badge.hidden = true;
    } else if (absDiff === 0n) {
      banner.className = 'audit-status-banner success';
      icon.textContent = '✅';
      text.textContent = '';
      text.hidden = true;
      badge.hidden = false;
      badge.className = 'diff-badge success';
      badge.textContent = 'فرق: 0';
    } else if (diff > 0n) {
      banner.className = 'audit-status-banner danger';
      icon.textContent = '▲';
      text.textContent = '';
      text.hidden = true;
      badge.hidden = false;
      badge.className = 'diff-badge danger';
      badge.textContent = `فرق: ${formatted(absDiff)} ${currLabel} زیادہ ہے`;
    } else {
      banner.className = 'audit-status-banner warning';
      icon.textContent = '▼';
      text.textContent = '';
      text.hidden = true;
      badge.hidden = false;
      badge.className = 'diff-badge warning';
      badge.textContent = `فرق: ${formatted(absDiff)} ${currLabel} کم ہے`;
    }
  }

  function initAuditPanel() {
    if (auditPanelInitialized) return;
    const rateInput = $('audit-rate-input');
    const feeInput = $('audit-fee-input');
    if (!rateInput || !feeInput) return;
    auditPanelInitialized = true;

    try {
      const savedRate = localStorage.getItem('hisaab-audit-rate');
      if (savedRate && !isNaN(parseFloat(savedRate))) {
        rateInput.value = savedRate;
      }
      const savedFee = localStorage.getItem('hisaab-audit-fee');
      if (savedFee && !isNaN(parseFloat(savedFee))) {
        feeInput.value = savedFee;
      }
    } catch (_) {}

    function sanitizeDecimalField(el) {
      let val = englishDigits(el.value).replace(/[^\d.]/g, '');
      const dotIdx = val.indexOf('.');
      if (dotIdx !== -1) {
        val = val.slice(0, dotIdx + 1) + val.slice(dotIdx + 1).replace(/\./g, '');
      }
      if (val !== el.value) {
        const pos = el.selectionStart;
        const diff = val.length - el.value.length;
        el.value = val;
        if (pos !== null && typeof el.setSelectionRange === 'function') {
          const nextPos = Math.max(0, pos + diff);
          try { el.setSelectionRange(nextPos, nextPos); } catch (_) {}
        }
      }
    }

    rateInput.addEventListener('input', () => {
      sanitizeDecimalField(rateInput);
      try { localStorage.setItem('hisaab-audit-rate', rateInput.value); } catch (_) {}
      updateAuditPanel();
    });

    feeInput.addEventListener('input', () => {
      sanitizeDecimalField(feeInput);
      try { localStorage.setItem('hisaab-audit-fee', feeInput.value); } catch (_) {}
      updateAuditPanel();
    });
  }
  function updateBalTypeSuggestions() { let dl = $('bal-type-suggestions'); if (!dl) { dl = document.createElement('datalist'); dl.id = 'bal-type-suggestions'; document.body.append(dl); } const set = new Set(['کھاتہ', 'عارضی قرضہ']); state.rows.forEach(r => { if (r.balanceType && r.balanceType.trim()) set.add(r.balanceType.trim()); }); dl.replaceChildren(...Array.from(set).map(val => { const opt = document.createElement('option'); opt.value = val; return opt; })); }
  function viewLabel() {
    if (rangeActive()) return [$('date-from').value ? fmtDate($('date-from').value) : 'شروع', $('date-to').value ? fmtDate($('date-to').value) : 'آج تک'].join(' — ');
    return $('all-dates').checked ? 'تمام تاریخیں' : fmtDate(state.date);
  }
  const fieldUrduLabels = { orderType: 'آرڈر کی قسم', balanceType: 'بقایا کی نوعیت', sender: 'ارسال کنندہ', mobile: 'موبائیل نمبر', receiver: 'وصول کنندہ', place: 'مقام', branch: 'پارٹی', balance: 'بقایا', aed: 'درہم', pkr: 'روپیہ / افغانی' };
  const duplicateRecords = new WeakMap(), duplicateAccepted = new Map();
  const duplicateSignature = r => `${r.entryDate || ''}\x1f${r.branch || ''}\x1f${r.orderType || ''}\x1f${r.balanceType || ''}\x1f${r.sender || ''}\x1f${r.mobile || ''}\x1f${r.receiver || ''}\x1f${r.place || ''}\x1f${r.balance || ''}\x1f${r.aed || ''}\x1f${r.pkr || ''}`;
  let duplicatePending = [];
  function reviewDuplicates(rows, lookup) {
    duplicatePending = rows.filter(r => lookup(r) && duplicateAccepted.get(r.id) !== JSON.stringify([duplicateSignature(r), duplicateSignature(lookup(r).row)]));
    const banner = $('duplicate-warning'); banner.hidden = !duplicatePending.length;
    $('duplicate-warning-text').textContent = duplicatePending.length + ' ممکنہ دہرے اندراجات: اسی تاریخ اور پارٹی میں تمام کالمز کا ڈیٹا بالکل ایک جیسا ہے۔ انٹریاں محفوظ ہیں؛ جائزہ لے کر درست کریں یا برقرار رکھیں۔';
  }
  $('duplicate-keep').onclick = () => { const lookup = duplicateLookup(); for (const r of duplicatePending) { const match = lookup(r); if (match) duplicateAccepted.set(r.id, JSON.stringify([duplicateSignature(r), duplicateSignature(match.row)])); } applyFilter(); };
  $('duplicate-review').onclick = () => { const r = duplicatePending[0]; if (!r) return; const rows = selectedRows(); viewPage = Math.floor(rows.findIndex(x => x.id === r.id) / pageSize); applyFilter(); focusRow(r); };
  
  /* FIX-22: memoized duplicate lookup computation — triggers only when ALL columns match */
  function duplicateLookup(precomputedFiltered, precomputedStart) {
    const filteredRows = precomputedFiltered || selectedRows();
    if (filteredRows.length > 5000) return () => null;
    const startVal = precomputedStart !== undefined ? precomputedStart : activeStartSerial();
    const groups = new Map(), keys = new Map(), serials = new Map(filteredRows.map((r, i) => [r.id, startVal + i]));
    const isDay = dayMode() && !rangeActive();
    const curDate = state.date;
    const targetBranch = selectedBranch.startsWith('b:') ? selectedBranch.slice(2) : null;
    const isUnassigned = selectedBranch === '__unassigned';
    const hasSearch = Boolean($('search')?.value?.trim());
    const sourceRows = !hasSearch && precomputedFiltered ? filteredRows : (isDay ? (ensureRowIndex(), rowsByDate.get(curDate || '') || []) : state.rows);
    if (sourceRows.length > 5000) return () => null;
    for (let i = 0, len = sourceRows.length; i < len; i++) {
      const row = sourceRows[i];
      if (!populated(row)) continue;
      if (sourceRows === state.rows) {
        if (isDay && row.entryDate && row.entryDate !== curDate) continue;
        if (targetBranch && row.branch && row.branch !== targetBranch) continue;
        if (isUnassigned && row.branch) continue;
      }
      let record = duplicateRecords.get(row);
      const signature = duplicateSignature(row);
      if (!record || record.signature !== signature) {
        const sender = cleanName(row.sender || '').toLowerCase();
        const mobile = englishDigits(row.mobile || '').trim().replace(/[\s\-()]+/g, '');
        const receiver = cleanName(row.receiver || '').toLowerCase();
        const place = cleanName(row.place || '').toLowerCase();
        const orderType = cleanName(row.orderType || '').toLowerCase();
        const balanceType = cleanName(row.balanceType || '').toLowerCase();
        const values = moneyFields.map(f => integerAmount(row[f]));
        const validMoney = values.every(v => v !== null);
        const hasMoney = validMoney && values.some(v => v !== 0n);
        const key = hasMoney ? JSON.stringify([
          row.entryDate || state.date,
          row.branch || '',
          partyCurrency(row.branch),
          orderType,
          balanceType,
          sender,
          mobile,
          receiver,
          place,
          ...values.map(String)
        ]) : null;
        record = { signature, key }; duplicateRecords.set(row, record);
      }
      if (!record.key) continue;
      keys.set(row.id, record.key);
      const group = groups.get(record.key) || [];
      if (group.length < 2) group.push({ id: row.id, index: serials.get(row.id), row });
      groups.set(record.key, group);
    }
    return row => groups.get(keys.get(row.id))?.find(item => item.id !== row.id) || null;
  }
  const isDayLocked = d => !!(state.lockedDates && state.lockedDates.includes(d || state.date));
  function updateLockBtn() {
    const btn = $('lock-day');
    if (!btn) return;
    const locked = isDayLocked(state.date);
    btn.textContent = locked ? '🔒 دن لاک ہے (محفوظ)' : '🔓 دن کھلا ہے';
    btn.classList.toggle('is-locked', locked);
    btn.title = locked ? 'یہ تاریخ لاک ہے، ترمیم کے لیے کلک کر کے ان لاک کریں' : 'اس تاریخ کا رجسٹر لاک کریں تاکہ غلطی سے ترمیم نہ ہو';
  }
  if ($('lock-app-now-btn')) {
    $('lock-app-now-btn').onclick = () => {
      if (window.HisaabAuth) window.HisaabAuth.lock('App locked by user.');
    };
  }

  if ($('lock-day')) {
    $('lock-day').onclick = () => {
      const d = state.date || today();
      if (!Array.isArray(state.lockedDates)) state.lockedDates = [];
      if (state.lockedDates.includes(d)) {
        state.lockedDates = state.lockedDates.filter(x => x !== d);
      } else {
        state.lockedDates.push(d);
      }
      save();
      applyFilter(true);
    };
  }

  /* FIX-32: recordHistory batches with row update without redundant immediate disk flush */
  function recordHistory(row, field, from, to) {
    if (from === to) return;
    if (!row.history) row.history = [];
    row.history.push({ at: new Date().toISOString(), field, from: String(from || ''), to: String(to || '') });
    if (row.history.length > 30) row.history = row.history.slice(-30);
  }
  $('close-history').onclick = () => $('history-dialog').close();

  /* FIX-23 & FIX-37: openHistory with cross-party serial resolution and pure DOM nodes */
  function openHistory(row) {
    const d = $('history-dialog');
    if (!d) return;
    const filtered = selectedRows();
    const pos = filtered.indexOf(row);
    const rowYm = (row.entryDate || '').slice(0, 7);
    const rowBranchKey = row.branch || '__all';
    const rowMonthBase = (rowYm && state.partySerials?.[`${rowBranchKey}@${rowYm}`]) || (row.branch && state.partySerials?.[row.branch]) || activeStartSerial();
    const idx = pos >= 0 ? activeStartSerial() + pos : rowMonthBase + state.rows.filter(r => r.branch === row.branch && populated(r) && (!rowYm || (r.entryDate || '').slice(0, 7) === rowYm)).indexOf(row);
    $('history-subtitle').textContent = `انٹری #${idx > 0 ? idx : ''} — ${row.sender || 'نامعلوم'} (${fmtDate(row.entryDate)})`;
    const tbody = $('history-rows');
    tbody.replaceChildren();
    if (!row.history || !row.history.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 4;
      td.className = 'history-empty-cell';
      td.textContent = 'اس انٹری میں ابھی کوئی تبدیلی نہیں ہوئی۔';
      tr.append(td);
      tbody.append(tr);
    } else {
      row.history.slice().reverse().forEach(h => {
        const tr = document.createElement('tr');
        const tdTime = document.createElement('td');
        tdTime.textContent = new Date(h.at).toLocaleString('en-GB');
        const tdField = document.createElement('td');
        const strong = document.createElement('strong');
        strong.textContent = fieldUrduLabels[h.field] || h.field;
        tdField.append(strong);
        const tdFrom = document.createElement('td');
        tdFrom.className = 'history-from-val';
        tdFrom.textContent = h.from || '—';
        const tdTo = document.createElement('td');
        tdTo.className = 'history-to-val';
        tdTo.textContent = h.to || '—';
        tr.append(tdTime, tdField, tdFrom, tdTo);
        tbody.append(tr);
      });
    }
    if (!d.open) d.showModal();
  }

  let filterDebounceTimer = null;
  let totalsDebounceTimer = null;
  function debouncedTotals() {
    clearTimeout(totalsDebounceTimer);
    totalsDebounceTimer = setTimeout(() => {
      totalsDebounceTimer = null;
      totals();
    }, 75);
  }
  function debouncedApplyFilter(keepFocus = true) {
    clearTimeout(filterDebounceTimer);
    filterDebounceTimer = setTimeout(() => {
      filterDebounceTimer = null;
      applyFilter(keepFocus);
    }, 220);
  }
  function flushFilterDebounce() {
    if (totalsDebounceTimer) {
      clearTimeout(totalsDebounceTimer);
      totalsDebounceTimer = null;
      totals();
    }
    if (filterDebounceTimer) {
      clearTimeout(filterDebounceTimer);
      filterDebounceTimer = null;
      applyFilter(true);
    }
  }

  const editingRowIds = new Set();
  function isRowEditable(r, rLocked) {
    if (rLocked) return false;
    if (!populated(r)) return true;
    return editingRowIds.has(r.id);
  }
  function setRowFieldsDisabled(tr, disabled) {
    tr.querySelectorAll('input,select,textarea').forEach(el => { el.disabled = disabled; });
  }

  /* FIX-16, FIX-17, FIX-18: decomposed applyFilter with DocumentFragment and debounced search */
  function makeActionSvg(type) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '16');
    svg.setAttribute('height', '16');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', type === 'save' ? '2.4' : '1.85');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const paths = type === 'transfer'
      ? ['M4 7h13', 'M14 4l3 3-3 3', 'M20 17H7', 'M10 14l-3 3 3 3']
      : type === 'edit'
        ? ['M16.862 3.487a2.1 2.1 0 0 1 2.97 2.97L8.25 18.04 4 19.25l1.21-4.25L16.862 3.487z']
        : type === 'save'
          ? ['M5 13l4 4L19 7']
          : ['M3 6h18', 'M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2', 'M6 6l1 14a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-14', 'M10 11v6', 'M14 11v6'];
    for (const d of paths) {
      const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      p.setAttribute('d', d);
      svg.append(p);
    }
    return svg;
  }

  function applyFilter(keepFocus = false, forPrint = false) {
    if (filterDebounceTimer && !keepFocus) {
      clearTimeout(filterDebounceTimer);
      filterDebounceTimer = null;
    }
    ensureDraft();
    const start = activeStartSerial();
    if ($('start-serial') && document.activeElement !== $('start-serial')) $('start-serial').value = start;
    const active = keepFocus ? document.activeElement?.closest('#rows tr') : null;
    const activeId = active?.dataset?.id;
    const day = dayMode();
    forPrint = forPrint || registerPrintActive;
    updateLockBtn();
    const nextKey = JSON.stringify([selectedBranch, state.date, $('all-dates').checked, $('search').value, $('date-from').value, $('date-to').value]);
    if (nextKey !== viewKey) { viewPage = 0; viewKey = nextKey; }
    const filtered = selectedRows(), pages = Math.max(1, Math.ceil(filtered.length / pageSize));
    viewPage = Math.min(viewPage, pages - 1);
    const pageSlice = forPrint ? filtered : filtered.slice(viewPage * pageSize, (viewPage + 1) * pageSize);
    const pageIds = new Set(pageSlice.map(r => r.id));
    pageNav.hidden = forPrint || pages === 1; pagePrev.disabled = viewPage === 0; pageNext.disabled = viewPage === pages - 1;
    pageLabel.textContent = `صفحہ ${viewPage + 1} / ${pages} · ${filtered.length} اندراجات · مجموعہ اور پرنٹ تمام منتخب اندراجات کا ہے`;
    const currPage = activePageNumber();
    if ($('page-no-input') && document.activeElement !== $('page-no-input')) $('page-no-input').value = currPage;
    if ($('page-no-val')) $('page-no-val').textContent = currPage;
    const findDuplicate = duplicateLookup(filtered, start), visibleNodes = [];
    if (filtered.length <= 5000) reviewDuplicates(filtered, findDuplicate);
    else { duplicatePending = []; $('duplicate-warning').hidden = true; }

    const draftRow = day ? findDraftForBranch() : null;

    // Prune stale off-page DOM nodes in O(current_nodes), avoiding O(all_rows) iterations
    for (const [id, tr] of rowNodes) {
      if (!pageIds.has(id) && id !== draftRow?.id && id !== activeId) {
        tr.remove();
        rowNodes.delete(id);
      }
    }

    // Assemble render list: current page rows, plus bottom draft row, plus active row if kept
    const renderItems = [];
    const pageStartIndex = forPrint ? 0 : viewPage * pageSize;
    for (let i = 0; i < pageSlice.length; i++) {
      renderItems.push({ r: pageSlice[i], matched: true, serial: start + pageStartIndex + i, hasData: true, draft: false });
    }
    if (!forPrint && draftRow && !pageIds.has(draftRow.id)) {
      renderItems.push({ r: draftRow, matched: false, serial: null, hasData: false, draft: true });
    }
    if (!forPrint && active && activeId && !pageIds.has(activeId) && activeId !== draftRow?.id) {
      const activeRow = getRowById(activeId);
      if (activeRow) {
        const idx = filtered.indexOf(activeRow);
        const isMatched = idx >= 0;
        renderItems.push({ r: activeRow, matched: isMatched, serial: isMatched ? start + idx : null, hasData: populated(activeRow), draft: false });
      }
    }

    renderItems.forEach(({ r, matched, serial, hasData, draft }) => {
      let tr = rowNodes.get(r.id);
      if (!tr) tr = createRowElement(r);
      visibleNodes.push(tr); tr.hidden = false; tr.classList.toggle('draft-row', !hasData);
      const balInput = tr.querySelector('.bal-type-input');
      if (balInput) { const bAmt = integerAmount(r.balance); balInput.value = r.balanceType || ''; balInput.classList.toggle('visible', bAmt !== null && bAmt !== 0n); balInput.classList.toggle('has-value', !!(r.balanceType && r.balanceType.trim())); }
      const rLocked = isDayLocked(r.entryDate || state.date);
      const isEditing = !rLocked && hasData && editingRowIds.has(r.id);
      const fieldsDisabled = !isRowEditable(r, rLocked);
      if (tr._locked !== rLocked || tr._fieldsDisabled !== fieldsDisabled || tr._isEditing !== isEditing) {
        tr.classList.toggle('row-locked', rLocked);
        tr.classList.toggle('row-readonly', !rLocked && hasData && !isEditing);
        tr.classList.toggle('row-editing', isEditing);
        setRowFieldsDisabled(tr, fieldsDisabled);
        const delBtn = tr.querySelector('.delete'); if (delBtn) delBtn.disabled = rLocked;
        tr._locked = rLocked;
        tr._fieldsDisabled = fieldsDisabled;
        tr._isEditing = isEditing;
      }
      const currency = partyCurrency(r.branch).toUpperCase();
      if (tr._currency !== currency) { const input = tr.querySelector('[data-field="pkr"]'); input.parentElement.dataset.currency = currency; input.setAttribute('aria-label', currency === 'AFN' ? 'افغانی' : 'روپیہ'); tr._currency = currency; }
      const cell = tr.firstElementChild; const val = matched ? serial : !populated(r) ? '＋' : '—';
      const match = matched && hasData ? findDuplicate(r) : null;
      const dup = match && duplicateAccepted.get(r.id) !== JSON.stringify([duplicateSignature(r), duplicateSignature(match.row)]) ? match : null;
      tr.classList.toggle('duplicate-row', !!dup);
      const decoration = `${matched}|${val}|${dup?.index ?? ''}|${r.history?.length || 0}|${r.entryDate}|${day}|${isEditing}|${rLocked}`;
      if (tr._decoration === decoration) return;
      tr._decoration = decoration;
      cell.replaceChildren();
      const wrap = document.createElement('div'); wrap.className = 'serial-cell';
      if (matched && populated(r)) {
        if (dup) {
          const badge = document.createElement('span'); badge.className = 'dup-badge no-print'; badge.textContent = '⚠️';
          badge.title = 'ممکنہ دہرا اندراج (تمام کالمز یکساں): ' + (dup.index === undefined ? 'اسی تاریخ اور پارٹی میں دوسرا آرڈر' : 'نمبر شمار #' + dup.index);
          wrap.append(badge);
        }
      }
      const numSpan = document.createElement('span'); numSpan.className = 'serial-num'; numSpan.textContent = String(val);
      wrap.append(numSpan);
      if (matched && r.history && r.history.length > 0) {
        const hBtn = document.createElement('button'); hBtn.type = 'button'; hBtn.className = 'history-btn no-print';
        hBtn.textContent = '🕒'; hBtn.title = `اس انٹری کی ${r.history.length} تبدیلیاں دیکھیں۔`;
        hBtn.onclick = e => { e.stopPropagation(); openHistory(r); };
        wrap.append(hBtn);
      }
      cell.append(wrap);
      cell.title = matched ? `نمبر شمار: ${val} (تبدیل کرنے کے لیے کلک کریں)` : (r.entryDate ? fmtDate(r.entryDate) : '');
      if (matched && !day) { const small = document.createElement('small'); small.className = 'row-date'; small.textContent = fmtDate(r.entryDate); cell.append(small); }
      const rCell = tr.querySelector('.col-receipt');
      if (rCell) {
        rCell.replaceChildren();
        if (matched && populated(r)) {
          const actWrap = document.createElement('div'); actWrap.className = 'row-action-btns no-print';
          const moveBtn = document.createElement('button');
          moveBtn.type = 'button';
          moveBtn.className = 'move-party-btn reg-icon-btn no-print';
          moveBtn.append(makeActionSvg('transfer'));
          moveBtn.title = 'اس انٹری کو دوسری پارٹی میں منتقل کریں';
          moveBtn.setAttribute('aria-label', 'انٹری ' + val + ' دوسری پارٹی میں منتقل کریں');
          if (rLocked) moveBtn.disabled = true;
          moveBtn.onclick = e => { e.stopPropagation(); openMovePartyDialog(r, val); };

          const editBtn = document.createElement('button');
          editBtn.type = 'button';
          editBtn.className = 'row-edit-btn reg-icon-btn no-print' + (isEditing ? ' is-editing' : '');
          editBtn.append(makeActionSvg(isEditing ? 'save' : 'edit'));
          editBtn.title = isEditing ? 'ترمیم محفوظ کریں اور قطار لاک کریں' : 'اس انٹری میں ترمیم کے لیے کلک کریں';
          editBtn.setAttribute('aria-label', isEditing ? 'ترمیم محفوظ کریں' : 'انٹری ' + val + ' میں ترمیم کریں');
          if (rLocked) editBtn.disabled = true;
          editBtn.onclick = e => {
            e.stopPropagation();
            if (isDayLocked(r.entryDate || state.date)) return;
            if (editingRowIds.has(r.id)) {
              editingRowIds.delete(r.id);
              save(true, true);
              applyFilter(false);
            } else {
              editingRowIds.add(r.id);
              applyFilter(false);
              const targetTr = rowNodes.get(r.id);
              const firstInput = targetTr?.querySelector('[data-field="sender"]');
              if (firstInput) { firstInput.focus(); firstInput.select?.(); }
            }
          };
          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'delete reg-icon-btn no-print';
          delBtn.append(makeActionSvg('delete'));
          delBtn.title = 'انٹری حذف کریں';
          delBtn.setAttribute('aria-label', 'انٹری حذف کریں');
          if (rLocked) delBtn.disabled = true;
          delBtn.onclick = async e => {
            e.stopPropagation();
            e.preventDefault();
            const index = state.rows.findIndex(x => x.id === r.id);
            if (index < 0) return;
            if (populated(r)) {
              const ok = typeof window.ui_confirm === 'function'
                ? await window.ui_confirm('کیا آپ واقعی یہ انٹری حذف کرنا چاہتے ہیں؟')
                : (typeof confirm === 'function' ? confirm('کیا آپ واقعی یہ انٹری حذف کرنا چاہتے ہیں؟') : true);
              if (!ok) return;
            }
            const latestIdx = state.rows.findIndex(x => x.id === r.id);
            if (latestIdx < 0) return;
            editingRowIds.delete(r.id);
            state.rows.splice(latestIdx, 1);
            markRowDeleted(r.id);
            render();
            save(true);
            const nextDraft = findDraftForBranch();
            if (nextDraft) {
              const draftInput = rowNodes.get(nextDraft.id)?.querySelector('[data-field="sender"]');
              if (draftInput && !draftInput.disabled) draftInput.focus({ preventScroll: true });
            }
          };
          actWrap.append(moveBtn, editBtn, delBtn);
          rCell.append(actWrap);
        }
      }
    });

    /* FIX-18: Fast bulk DOM mounting avoiding O(n^2) reflows */
    let cursor = $('rows').firstElementChild;
    for (const node of visibleNodes) {
      if (node === cursor) cursor = cursor.nextElementSibling;
      else $('rows').insertBefore(node, cursor);
    }
    const isParty = selectedBranch.startsWith('b:');
    const paper = document.querySelector('.paper');
    if (paper) paper.classList.toggle('party-page', isParty);
    const branch = selectedBranch === '' ? 'تمام پارٹیاں' : selectedBranch === '__unassigned' ? 'بغیر پارٹی' : selectedBranch.slice(2);
    $('branch-heading').textContent = (isParty ? '🏢 ' : '') + branch + ($('search').value.trim() ? ' | تلاش: ' + $('search').value.trim() : '');
    $('view-note').textContent = day ? '' : 'دکھایا جا رہا ہے: ' + viewLabel();
    if ($('date-screen-badge')) $('date-screen-badge').textContent = day ? fmtDate(state.date || today()) : viewLabel();
    const hasRange = rangeActive();
    if ($('toggle-range')) $('toggle-range').classList.toggle('active', hasRange || !($('range-drawer')?.hidden ?? true));
    const currSummary = totals(filtered) || { hasAfn: false, hasPkr: false };
    const curr = activeCurrency();
    const hasAnyAfn = currSummary.hasAfn;
    const mixed = currSummary.hasAfn && currSummary.hasPkr;
    const isAfn = curr === 'afn' || (selectedBranch === '' && filtered.length > 0 && currSummary.hasAfn && !currSummary.hasPkr);
    paper?.classList.toggle('mixed-currencies', mixed);
    const currLabel = isAfn ? 'افغانی' : (selectedBranch === '' && hasAnyAfn ? 'روپیہ / افغانی' : 'روپیہ');
    if ($('th-currency')) $('th-currency').textContent = currLabel;
    if ($('summary-currency-label')) $('summary-currency-label').textContent = currLabel;
    if ($('total-pkr')) $('total-pkr').title = isAfn ? 'کل افغانی' : 'کل روپیہ';
    const totalWordsLbl = document.querySelector('tfoot.register-totals .totals-row td.col-words .total-words-label');
    if (totalWordsLbl) totalWordsLbl.textContent = isAfn ? 'کل افغانی' : 'کل پاکستانی';
    updatePartyTabsActive();
  }
  function updateBackup() { const at = state.lastBackupAt; document.getElementById("backup-status").dataset.backupState = at && Date.now() - Date.parse(at) <= 7 * 86400000 ? "ready" : "pending"; const overdue = !at || Date.now() - Date.parse(at) > 7 * 86400000; $('backup-status').textContent = at ? `آخری دستی بیک اَپ ڈاؤن لوڈ: ${new Date(at).toLocaleString('en-GB')}${overdue ? ' — نیا بیک اَپ لے لیں۔' : ''}` : 'ابھی دستی بیک اَپ ڈاؤن لوڈ نہیں کیا گیا۔ چاہیں تو الگ کاپی ڈاؤن لوڈ کریں۔'; }
  const placeSuggestMenu = document.createElement('div');
  placeSuggestMenu.className = 'place-suggest-menu no-print';
  placeSuggestMenu.hidden = true;
  document.body.append(placeSuggestMenu);
  let activePlaceInput = null, placeSuggestItems = [], placeSuggestIndex = 0;

  /* FIX-21: memoized suggestions lookup - restricted exclusively to 'place' (مقام) */
  const suggestionCache = new Map();
  function getFieldSuggestions(field, query, row) {
    if (field !== 'place') return [];
    const q = nameKey(query);
    if (!q) return [];
    const cacheKey = `place:${q}:${row?.id || ''}`;
    if (suggestionCache.has(cacheKey)) return suggestionCache.get(cacheKey);

    const map = new Map();
    const minIdx = Math.max(0, state.rows.length - 2500);
    for (let i = state.rows.length - 1; i >= minIdx; i--) {
      const r = state.rows[i];
      if (r.id === row?.id || !populated(r)) continue;
      const p = cleanName(r.place);
      if (!p) continue;
      const k = nameKey(p);
      if (!map.has(k)) map.set(k, { text: p, key: k, count: 1, last: i });
      else {
        const entry = map.get(k);
        entry.count++;
      }
    }
    const matches = [...map.values()].filter(m => m.key.includes(q) && m.key !== q);
    matches.sort((a, b) => {
      const aStarts = a.key.startsWith(q) ? 1 : 0, bStarts = b.key.startsWith(q) ? 1 : 0;
      if (aStarts !== bStarts) return bStarts - aStarts;
      if (b.count !== a.count) return b.count - a.count;
      return b.last - a.last;
    });
    const res = matches.slice(0, 8).map(m => m.text);
    if (suggestionCache.size > 200) suggestionCache.clear();
    suggestionCache.set(cacheKey, res);
    return res;
  }
  function hidePlaceSuggestions() {
    placeSuggestMenu.hidden = true;
    placeSuggestMenu.replaceChildren();
    placeSuggestItems = [];
    placeSuggestIndex = 0;
    activePlaceInput = null;
  }
  function updateActivePlaceItem() {
    Array.from(placeSuggestMenu.children).forEach((el, idx) => el.classList.toggle('active', idx === placeSuggestIndex));
  }
  function showFieldSuggestions(field, input, row, acceptFn) {
    if (field !== 'place') return;
    const items = getFieldSuggestions(field, input.value, row);
    if (!items.length) { hidePlaceSuggestions(); return; }
    activePlaceInput = input;
    placeSuggestItems = items;
    placeSuggestIndex = 0;
    placeSuggestMenu.replaceChildren();
    items.forEach((text, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'place-suggest-item' + (idx === 0 ? ' active' : '');
      btn.textContent = text;
      btn.onmousedown = e => {
        e.preventDefault();
        input.value = text;
        hidePlaceSuggestions();
        acceptFn();
      };
      placeSuggestMenu.append(btn);
    });
    const rect = input.getBoundingClientRect();
    placeSuggestMenu.style.top = (rect.bottom + 2) + 'px';
    placeSuggestMenu.style.left = rect.left + 'px';
    placeSuggestMenu.style.minWidth = Math.max(120, rect.width) + 'px';
    placeSuggestMenu.hidden = false;
  }
  window.addEventListener('scroll', () => { if (!placeSuggestMenu.hidden) hidePlaceSuggestions(); }, true);
  window.addEventListener('resize', () => { if (!placeSuggestMenu.hidden) hidePlaceSuggestions(); });
  function moveEntryFocus(row, input, backward = false) {
    const controls = tr => Array.from(tr?.querySelectorAll('[data-field]') || []).filter(el => !el.disabled && el.getClientRects().length);
    const curTr = rowNodes.get(row.id);
    const current = controls(curTr), index = current.indexOf(input), target = current[index + (backward ? -1 : 1)];
    hidePlaceSuggestions();
    if (target) { target.focus(); return; }
    // Fast O(1) sibling TR lookup instead of scanning all 1,000,000 rows
    const siblingTr = backward ? curTr?.previousElementSibling : curTr?.nextElementSibling;
    if (siblingTr) {
      const nextControls = controls(siblingTr);
      if (nextControls.length) { (backward ? nextControls.at(-1) : nextControls[0])?.focus(); return; }
    }
    if (!backward && populated(row)) add();
  }
  function createRowElement(row) {
    const tr = document.createElement('tr'); tr.dataset.id = row.id; rowNodes.set(row.id, tr);
    const num = document.createElement('td'); num.className = 'number';
    num.onclick = () => {
      if (!populated(row)) return;
      const current = parseInt(englishDigits(num.querySelector('.serial-num')?.textContent || num.textContent), 10) || activeStartSerial();
      const next = prompt('اس قطار کا نیا نمبر شمار لکھیں (یہیں سے آگے خودکار نمبر بنیں گے):', current);
      if (next === null) return;
      const val = parseInt(englishDigits(next.trim()), 10);
      if (!isNaN(val) && val > 0) {
        const visible = state.rows.filter(matches);
        const idx = visible.indexOf(row);
        const newStart = Math.max(1, val - (idx >= 0 ? idx : 0));
        setActiveStartSerial(newStart);
        if ($('start-serial')) $('start-serial').value = newStart;
        save(); applyFilter(true);
      }
    };
    tr.append(num);
    const rLocked = isDayLocked(row.entryDate || state.date);
    if (rLocked) tr.classList.add('row-locked');
    fields.forEach((field, i) => {
      const td = document.createElement('td'); if (field === 'branch') td.className = 'col-branch no-print'; if (field === 'place') td.className = 'col-place'; if (field === 'pkr') td.className = 'col-pkr'; if (field === 'balance') td.className = 'col-balance';
      const isText = ['sender', 'receiver', 'place'].includes(field);
      const input = document.createElement(field === 'branch' ? 'select' : (isText ? 'textarea' : 'input')); input.dataset.field = field; input.setAttribute('aria-label', labels[i]); input.autocomplete = 'off'; input.maxLength = moneyFields.includes(field) ? 20 : 300;
      let updateBalTypeVis = null, balTypeInput = null;
      if (field === 'balance') {
        balTypeInput = document.createElement('input');
        balTypeInput.dataset.field = 'balanceType';
        balTypeInput.className = 'bal-type-input no-print';
        balTypeInput.setAttribute('aria-label', 'بقایا کی نوعیت یا نام');
        balTypeInput.setAttribute('list', 'bal-type-suggestions');
        balTypeInput.placeholder = '＋ نام / نوعیت';
        balTypeInput.value = row.balanceType || '';
        balTypeInput.autocomplete = 'off';
        balTypeInput.maxLength = 100;
        balTypeInput.disabled = rLocked;
        updateBalTypeVis = () => {
          const amt = integerAmount(input.value);
          const hasAmt = amt !== null && amt !== 0n;
          balTypeInput.classList.toggle('visible', hasAmt);
          balTypeInput.classList.toggle('has-value', !!(balTypeInput.value.trim()));
        };
        balTypeInput.addEventListener('focus', () => {
          updateBalTypeSuggestions();
          balTypeInput._prevVal = balTypeInput.value;
        });
        function acceptBalType() {
          const val = formatAllah(balTypeInput.value).trim();
          balTypeInput.value = val;
          if (balTypeInput._prevVal !== val) {
            recordHistory(row, 'balanceType', balTypeInput._prevVal || '', val);
            balTypeInput._prevVal = val;
          }
          if (row.balanceType !== val) {
            row.balanceType = val;
            updateBalTypeVis();
            save();
            totals();
          }
        }
        balTypeInput.addEventListener('paste', e => {
          const pasted = (e.clipboardData || window.clipboardData)?.getData('text');
          if (pasted === undefined || pasted === null) return;
          e.preventDefault();
          const cleaned = formatAllah(pasted.trim().replace(/[\r\n]+/g, ' '));
          const start = balTypeInput.selectionStart ?? balTypeInput.value.length;
          const end = balTypeInput.selectionEnd ?? balTypeInput.value.length;
          balTypeInput.value = balTypeInput.value.slice(0, start) + cleaned + balTypeInput.value.slice(end);
          const nextPos = start + cleaned.length;
          if (typeof balTypeInput.setSelectionRange === 'function') balTypeInput.setSelectionRange(nextPos, nextPos);
          acceptBalType();
        });
        balTypeInput.addEventListener('change', acceptBalType);
        balTypeInput.addEventListener('blur', () => { acceptBalType(); save(true); });
        balTypeInput.addEventListener('keydown', e => {
          if ((e.key === 'Enter' || e.key === 'Tab') && !e.isComposing) { e.preventDefault(); acceptBalType(); moveEntryFocus(row, balTypeInput, e.shiftKey); }
        });
        updateBalTypeVis();
      }
      if (field === 'receiver') {
        input.addEventListener('keydown', e => {
          if (e.key !== ' ' || e.ctrlKey || e.altKey || e.metaKey || e.isComposing) return;
          const pos = input.selectionStart;
          if (pos === null || pos !== input.selectionEnd || pos < 2) return;
          const v = input.value;
          if (v[pos - 1] === ' ' && !/[\s\-]/.test(v[pos - 2])) {
            e.preventDefault();
            input.value = v.slice(0, pos - 1) + ' - ' + v.slice(pos);
            const nextPos = pos + 2;
            input.setSelectionRange(nextPos, nextPos);
            accept();
          }
        });
      }
      if (field === 'place') {
        input.addEventListener('keydown', e => {
          if (placeSuggestMenu.hidden || activePlaceInput !== input || !placeSuggestItems.length) return;
          if (e.key === 'ArrowDown') { e.preventDefault(); placeSuggestIndex = (placeSuggestIndex + 1) % placeSuggestItems.length; updateActivePlaceItem(); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); placeSuggestIndex = (placeSuggestIndex - 1 + placeSuggestItems.length) % placeSuggestItems.length; updateActivePlaceItem(); }
          else if (e.key === 'Escape') { e.preventDefault(); input._dismissedFor = input.value; hidePlaceSuggestions(); }
          else if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault(); e.stopImmediatePropagation();
            const picked = placeSuggestItems[placeSuggestIndex] || placeSuggestItems[0];
            if (picked) { input.value = picked; hidePlaceSuggestions(); accept(); moveEntryFocus(row, input); }
          } else if (e.key === 'Tab' && !e.shiftKey) {
            const picked = placeSuggestItems[placeSuggestIndex] || placeSuggestItems[0];
            if (picked && (placeSuggestIndex > 0 || nameKey(picked).startsWith(nameKey(input.value)))) {
              input.value = picked; hidePlaceSuggestions(); accept();
            } else hidePlaceSuggestions();
          }
        });
      }
      if (isText) input.rows = 1;
      if (field === 'branch') branchOptions(input, row.branch); else input.value = moneyFields.includes(field) ? wholeText(row[field]) : row[field];
      function adjustHeight(el) { if (typeof CSS !== 'undefined' && CSS.supports && CSS.supports('field-sizing', 'content')) return; el.style.height = 'auto'; el.style.height = el.scrollHeight + 'px'; }
      if (isText) adjustHeight(input);
      if (moneyFields.includes(field)) { input.className = 'amount'; input.inputMode = 'numeric'; input.placeholder = '0'; if (field === 'pkr') input.setAttribute('aria-label', partyCurrency(row.branch) === 'afn' ? 'افغانی' : 'روپیہ'); input.setCustomValidity(integerAmount(row[field]) === null ? 'رقم درست کریں' : ''); }
      if (field === 'mobile') {
        input.className = 'phone';
        input.inputMode = 'numeric';
        input.autocomplete = 'new-password';
        input.setAttribute('autocorrect', 'off');
        input.setAttribute('spellcheck', 'false');
        input.setAttribute('data-lpignore', 'true');
        input.setAttribute('data-form-type', 'other');
      }
      if (field === 'place') { input.className = 'place-input'; }
      if (!isRowEditable(row, rLocked)) input.disabled = true;
      input.addEventListener('focus', () => { input._prevVal = input.value; });
      input.addEventListener('blur', () => {
        flushFilterDebounce();
        if (field === 'place') hidePlaceSuggestions();
        let changed = false;
        if (input._prevVal !== undefined && input._prevVal !== input.value) { recordHistory(row, field, input._prevVal, input.value); input._prevVal = input.value; changed = true; }
        if (changed) { markRowDirty(row); save(true, true); }
        else if (unsavedNative && saveDebounceTimer) save(true, true);
      });
      function accept(event) {
        if (event?.isComposing) return;
        if (field === 'branch' && input.value === '__new_party__') { input.value = row.branch; openBranches(row); return; }
        const wasPopulated = populated(row);
        if (moneyFields.includes(field) || field === 'mobile') { const value = englishDigits(input.value); if (value !== input.value) { const start = input.selectionStart, end = input.selectionEnd; input.value = value; if (start !== null) input.setSelectionRange(start, end); } }
        if (isText) { const value = formatAllah(englishDigits(input.value)); if (value !== input.value) { const pos = input.selectionStart, diff = value.length - input.value.length; input.value = value; if (pos !== null) { const nextPos = Math.max(0, pos + diff); input.setSelectionRange(nextPos, nextPos); } } }
        row[field] = input.value;
        if (!wasPopulated && populated(row)) editingRowIds.add(row.id);
        tr._dirty = true;
        markRowDirty(row);
        if (isText) adjustHeight(input);
        if (!row.entryDate) row.entryDate = state.date || today();
        if (field !== 'branch' && !wasPopulated && selectedBranch.startsWith('b:') && !row.branch) row.branch = selectedBranch.slice(2);
        if (moneyFields.includes(field)) input.setCustomValidity(integerAmount(input.value) === null ? 'صرف مکمل عدد لکھیں، اعشاری رقم نہیں' : '');
        if (!wasPopulated && matches(row)) viewPage = Math.floor(selectedRows().findIndex(r => r.id === row.id) / pageSize);
        if (updateBalTypeVis) updateBalTypeVis();
        if (wasPopulated && field !== 'branch') {
          if (moneyFields.includes(field)) debouncedTotals();
          debouncedApplyFilter(true);
        } else {
          flushFilterDebounce();
          applyFilter(true);
        }
        save(false, true);
        if (field === 'place') {
          if (input._dismissedFor !== input.value) { input._dismissedFor = null; showFieldSuggestions(field, input, row, accept); }
        }
      }
      if (moneyFields.includes(field)) {
        input.addEventListener('blur', () => { const value = wholeText(input.value); if (value !== input.value) { input.value = value; row[field] = value; markRowDirty(row); save(true, true); } });
      }
      /* FIX-20: paste handler supports multi-token paste */
      input.addEventListener('paste', e => {
        const pasteData = (e.clipboardData || window.clipboardData)?.getData('text');
        if (pasteData === undefined || pasteData === null) return;
        if (pasteData.includes('\t')) {
          const lines = pasteData.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
          const firstLine = lines.find(l => l.trim().length > 0) || '';
          const tokens = firstLine.split('\t');
          if (tokens.length > 1) {
            e.preventDefault();
            const startIdx = fields.indexOf(field);
            if (startIdx >= 0) {
              const wasPopulated = populated(row);
              tokens.forEach((tok, offset) => {
                const targetIdx = startIdx + offset;
                if (targetIdx < fields.length) {
                  const targetField = fields[targetIdx];
                  const targetInput = tr.querySelector('[data-field="' + targetField + '"]');
                  if (targetInput && !targetInput.disabled) {
                    const prevVal = row[targetField] || '';
                    let cleanVal = tok.trim();
                    if (targetField === 'branch') {
                      if (cleanVal !== '') {
                        const matchedBranch = state.branches.find(b => nameKey(b) === nameKey(cleanVal));
                        if (!matchedBranch) return;
                        cleanVal = matchedBranch;
                      }
                    } else if (['sender', 'receiver', 'place'].includes(targetField)) {
                      cleanVal = formatAllah(englishDigits(cleanVal));
                    } else if (targetField === 'mobile') {
                      cleanVal = englishDigits(cleanVal);
                    } else if (moneyFields.includes(targetField)) {
                      cleanVal = wholeText(englishDigits(cleanVal).replace(/[^\d.-]/g, ''));
                    }
                    targetInput.value = cleanVal;
                    row[targetField] = cleanVal;
                    if (prevVal !== cleanVal) recordHistory(row, targetField, prevVal, cleanVal);
                    if (['sender', 'receiver', 'place'].includes(targetField)) adjustHeight(targetInput);
                  }
                }
              });
              if (!row.entryDate) row.entryDate = state.date || today();
              if (!wasPopulated && selectedBranch.startsWith('b:') && !row.branch) row.branch = selectedBranch.slice(2);
              const balInput = tr.querySelector('[data-field="balance"]');
              const balSelect = tr.querySelector('.bal-type-input');
              if (balSelect && balInput) {
                const hasVal = balInput.value.trim().length > 0 && integerAmount(balInput.value) !== 0n;
                balSelect.style.display = hasVal ? 'inline-block' : 'none';
                if (hasVal && !row.balanceType) { row.balanceType = 'jama'; balSelect.value = 'jama'; }
                else if (!hasVal) { row.balanceType = ''; balSelect.value = ''; }
              }
              applyFilter(true);
              save();
              return;
            }
          }
        }
        e.preventDefault();
        let cleaned = pasteData.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        if (isText) {
          cleaned = formatAllah(englishDigits(cleaned.trim().replace(/\n+/g, ' ')));
        } else if (field === 'mobile') {
          cleaned = englishDigits(cleaned.trim().replace(/\n+/g, ''));
        } else if (moneyFields.includes(field)) {
          cleaned = englishDigits(cleaned.trim()).replace(/[^\d.-]/g, '');
        } else {
          cleaned = cleaned.trim();
        }
        const start = input.selectionStart ?? input.value.length;
        const end = input.selectionEnd ?? input.value.length;
        const curVal = input.value;
        input.value = curVal.slice(0, start) + cleaned + curVal.slice(end);
        const nextPos = start + cleaned.length;
        if (typeof input.setSelectionRange === 'function') input.setSelectionRange(nextPos, nextPos);
        accept();
      });
      input.addEventListener(field === 'branch' ? 'change' : 'input', accept); input.addEventListener('compositionend', () => accept());
      if (field === 'branch') { input.addEventListener('change', () => { if (input._prevVal !== undefined && input._prevVal !== input.value) { recordHistory(row, 'branch', input._prevVal, input.value); input._prevVal = input.value; } }); }
      input.addEventListener('keydown', e => {
        if ((e.ctrlKey || e.metaKey) && (e.code === 'KeyD' || e.key === 'd' || e.key === 'D') && !e.shiftKey && !e.altKey) {
          e.preventDefault();
          const prevTr = tr.previousElementSibling;
          const prevRow = prevTr?.dataset?.id ? getRowById(prevTr.dataset.id) : null;
          if (prevRow && prevRow[field]) {
            hidePlaceSuggestions();
            input.value = moneyFields.includes(field) ? wholeText(prevRow[field]) : prevRow[field];
            if (field === 'balance') {
              row.balanceType = prevRow.balanceType || '';
              const s = td.querySelector('.bal-type-input');
              if (s) { s.value = row.balanceType; if (updateBalTypeVis) updateBalTypeVis(); }
            }
            accept();
          }
          return;
        }
        if (e.isComposing || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
        if (e.key === 'Tab' || (e.key === 'Enter' && !(isText && e.shiftKey))) {
          e.preventDefault();
          if (moneyFields.includes(field) && integerAmount(input.value) === null) { input.reportValidity(); return; }
          moveEntryFocus(row, input, e.shiftKey);
        }
      });
      td.append(input);
      if (balTypeInput) td.append(balTypeInput);
      tr.append(td);
    });
    tr.addEventListener('focusout', () => setTimeout(() => {
      if (!tr.contains(document.activeElement)) {
        const wasEditing = editingRowIds.delete(row.id);
        if (tr._dirty || wasEditing) {
          tr._dirty = false;
          applyFilter(false);
        }
      }
    }, 0));
    const tdWords = document.createElement('td'); tdWords.className = 'col-words print-only'; tr.append(tdWords);
    const tdReceipt = document.createElement('td'); tdReceipt.className = 'col-receipt no-print'; tr.append(tdReceipt);
    return tr;
  }
  function appendRow(row) { $('rows').append(createRowElement(row)); }
  function prependRow(row) { $('rows').prepend(createRowElement(row)); }
  function applyFont() { document.documentElement.style.setProperty('--entry-font', state.fontSize + 'px'); $('font-size').textContent = state.fontSize; $('font-smaller').disabled = state.fontSize <= 10; $('font-larger').disabled = state.fontSize >= 22; }

  /* FIX-33: render preserves title if mid-edit */
  function render() {
    ensureActiveParty();
    state.rows = draftRowsLast(state.rows);
    invalidateRowIndex();
    rowNodes.clear();
    $('rows').replaceChildren();
    if ($('title') && document.activeElement !== $('title')) $('title').value = state.title;
    if ($('title-print')) $('title-print').textContent = (state.title || 'اندراج رجسٹر');
    if ($('date') && document.activeElement !== $('date')) $('date').value = state.date;
    if ($('start-serial')) $('start-serial').value = activeStartSerial();
    const currPage = activePageNumber();
    if ($('page-no-input')) $('page-no-input').value = currPage;
    if ($('page-no-val')) $('page-no-val').textContent = currPage;
    applyFont(); updateBranches(); applyFilter(); updateBackup(); journalController?.reset(); initAuditPanel();
  }
  function focusRow(row) {
    const tr = rowNodes.get(row.id);
    const el = tr?.querySelector('[data-field="sender"]');
    if (el) {
      el.focus({ preventScroll: true });
      tr.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }

  /* FIX-31: check lock on both state.date and target date */
  function add() {
    if (journalController?.isActive()) { journalController.add(); return; }
    const targetDate = state.date || today();
    if (isDayLocked(targetDate)) { alert('یہ تاریخ لاک ہے؛ نئی انٹری کے لیے پہلے اوپر تاریخ کے ساتھ "دن لاک ہے" پر کلک کر کے ان لاک کریں۔'); return; }
    let row = state.rows.find(r => branchMatch(r) && !populated(r));
    if (!row) {
      row = blank(selectedBranch.startsWith('b:') ? selectedBranch.slice(2) : '');
      state.rows.push(row);
      appendRow(row);
      save();
    } else if (state.rows[state.rows.length - 1] !== row) {
      state.rows = state.rows.filter(r => r !== row);
      state.rows.push(row);
      const node = rowNodes.get(row.id);
      if (node) $('rows').append(node);
      save();
    }
    applyFilter();
    focusRow(row);
  }
  const DISK_DB_NAME = 'hisaab-disk-db-v1', DISK_STORE = 'handles', DISK_KEY = 'primary';
  function openHandleDB() {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') return reject(Error('No IndexedDB'));
      const req = indexedDB.open(DISK_DB_NAME, 1);
      req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains(DISK_STORE)) req.result.createObjectStore(DISK_STORE); };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function saveDiskHandle(handle) {
    let db;
    try {
      db = await openHandleDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(DISK_STORE, 'readwrite');
        tx.objectStore(DISK_STORE).put(handle, DISK_KEY);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch (_) {} finally { db?.close(); }
  }
  async function loadDiskHandle() {
    let db;
    try {
      db = await openHandleDB();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(DISK_STORE, 'readonly');
        const req = tx.objectStore(DISK_STORE).get(DISK_KEY);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });
    } catch (_) { return null; } finally { db?.close(); }
  }
  function updateDiskFileStatus() {
    const help = $('storage-help');
    if (!nativeStorage && autoBackupHandle) {
      if ($('auto-backup-status')) $('auto-backup-status').textContent = `پی سی فائل فعال: ${autoBackupHandle.name} ✓`;
      if (help) help.textContent = `ڈیٹا براہِ راست آپ کے کمپیوٹر کی فائل (${autoBackupHandle.name}) میں محفوظ ہو رہا ہے؛ براؤزر ہسٹری صاف ہونے سے ڈیٹا ضائع نہیں ہوگا۔`;
    }
  }

  /* FIX-12 & FIX-13: bounded flush loop with keepExistingData guard */
  async function flushDiskFileNow() {
    if (isWebMode || !autoBackupHandle) return false;
    if (diskWriteBusy) { diskWritePending = true; return true; }
    diskWriteBusy = true;
    unsavedDisk = true;
    let loops = 0;
    try {
      do {
        loops++;
        diskWritePending = false;
        const clean = { ...state, rows: state.rows.filter(populated) };
        const writable = await autoBackupHandle.createWritable({ keepExistingData: false });
        if (typeof writable.truncate === 'function') await writable.truncate(0);
        await writable.write(JSON.stringify(clean, null, 2));
        await writable.close();
      } while (diskWritePending && loops < 3);
      if (diskWritePending) scheduleDiskSync();
      unsavedDisk = false;
      updateDiskFileStatus();
      savedStatus();
      return true;
    } catch (_) {
      unsavedDisk = false;
      if (!nativeStorage) {
        pendingDiskHandle = autoBackupHandle;
        reconnectDiskBtn.textContent = `🔗 پی سی فائل دوبارہ جوڑیں (${autoBackupHandle.name})`;
        reconnectDiskBtn.hidden = false;
        $('save-state').textContent = 'پی سی فائل میں محفوظ نہیں ہو سکا — دوبارہ جوڑیں';
      }
      return false;
    } finally {
      diskWriteBusy = false;
    }
  }
  function scheduleDiskSync() {
    if (isWebMode || !autoBackupHandle) return;
    unsavedDisk = true;
    clearTimeout(diskSyncTimer);
    diskSyncTimer = setTimeout(() => { diskSyncTimer = null; flushDiskFileNow(); }, 120);
  }
  let lastAutoBackupRev = -1;
  async function executeAutoBackup(isSafety = false) {
    if (isWebMode && !cloudReady) return { status: 'error' };
    if (!isSafety && nativeStorage && lastAutoBackupRev === storageRevision) return { status: 'skipped' };
    const clean = { ...state, rows: state.rows.filter(populated) };
    if (!isSafety && nativeStorage) lastAutoBackupRev = storageRevision;
    if (!isWebMode) await window.HisaabExternalBackup?.save(clean);
    if (!isWebMode && autoBackupHandle && !isSafety) {
      await flushDiskFileNow();
    }
    if (window.electronAPI?.saveAutoBackup) {
      try {
        const res = await window.electronAPI.saveAutoBackup(clean, isSafety);
        if (res?.status === 'saved') {
          const time = new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
          if ($('auto-backup-status')) $('auto-backup-status').textContent = `خودکار محفوظ: ${time} ✓`;
          return res;
        }
      } catch (_) {}
    } else if (isWebMode) {
      try {
        const res = await window.fetch('/api/backup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ state: clean, tag: isSafety ? 'safety-pre-restore' : 'auto' }) });
        if (!res.ok) throw Error('Cloud backup failed');
        $('cloud-backup-status').hidden = false; $('cloud-backup-status').textContent = 'کلاؤڈ بیک اَپ محفوظ ہے ✓';
        return { status: 'saved' };
      } catch { $('cloud-backup-status').hidden = false; $('cloud-backup-status').textContent = 'کلاؤڈ بیک اَپ نہیں بن سکا۔ دوبارہ کوشش کریں۔'; return { status: 'error' }; }
    } else {
      try {
        const key = 'hisaab-auto-backups-v1';
        const list = JSON.parse(localStorage.getItem(key) || '[]');
        list.unshift({ time: new Date().toISOString(), isSafety, data: clean });
        if (!isWebMode) localStorage.setItem(key, JSON.stringify(list.slice(0, 30)));
        const time = new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
        if ($('auto-backup-status')) $('auto-backup-status').textContent = autoBackupHandle ? `پی سی فائل فعال: ${autoBackupHandle.name} (${time}) ✓` : `خودکار محفوظ: ${time} ✓`;
      } catch (_) {}
    }
  }
  function scheduleAutoBackup(immediate = false) {
    clearTimeout(autoBackupTimer);
    const totalEntries = state.rows.length + (state.journal?.rows?.length || 0) + (state.khatas?.length || 0);
    const delay = immediate ? 100 : (totalEntries > 2000 ? 45000 : totalEntries > 500 ? 15000 : 4000);
    autoBackupTimer = setTimeout(() => executeAutoBackup(false), delay);
  }
  async function makeSafetyBackup() {
    const backup = await executeAutoBackup(true);
    try {
      const snapshot = storageBlocked ? localStorage.getItem(KEY) : JSON.stringify({ ...state, rows: state.rows.filter(populated) });
      if (isWebMode) return backup?.status === 'saved';
      localStorage.setItem('hisaab-safety-pre-restore', snapshot);
      return true;
    } catch (_) { return !storageBlocked && backup?.status === 'saved'; }
  }
  window.HisaabExternalBackup.init(() => { if (storageReadFailed || (isWebMode && !cloudReady)) throw Error('اصل ڈیٹا نہیں کھل سکا؛ پہلے ڈیٹا بحال کریں'); return { ...state, rows: state.rows.filter(populated) }; });
  let restoreBusy = false;

  /* FIX-7 & FIX-15: restoreBackupData with safe inert restore and storageBlocked reset */
  async function restoreBackupData(rawObj) {
    if (restoreBusy) return false;
    const data = migrate(rawObj);
    const entries = data.rows.filter(populated), journal = data.journal.rows.filter(r => r.detail.trim() || r.debit.trim() || r.credit.trim());
    const dates = [...entries.map(r => r.entryDate), ...journal.map(r => r.date)].sort();
    const preview = ['بیک اَپ بحال کرنے سے پہلے جائزہ',
      'عنوان: ' + data.title,
      'آخری بیک اَپ ڈاؤن لوڈ: ' + (data.lastBackupAt ? new Date(data.lastBackupAt).toLocaleString('en-GB') : 'درج نہیں'),
      'تاریخیں: ' + (dates.length ? dates[0] + ' — ' + dates.at(-1) : 'کوئی اندراج نہیں'),
      'پارٹیاں: ' + data.branches.length + ' | رجسٹر: ' + entries.length + ' | روزنامچہ: ' + journal.length,
      'کیش گنتی والے دن: ' + Object.keys(data.journal.cashCounts || {}).length,
      'موجودہ: رجسٹر ' + state.rows.filter(populated).length + ' | روزنامچہ ' + state.journal.rows.filter(r => r.detail.trim() || r.debit.trim() || r.credit.trim()).length,
      'موجودہ ڈیٹا بدل جائے گا۔ پہلے سیفٹی بیک اَپ محفوظ ہوگا۔ جاری رکھیں؟'].join('\n');
    if (!confirm(preview)) return false;
    restoreBusy = true;
    const mainEl = $('register-page');
    if (mainEl) mainEl.inert = true;
    try {
      if (isWebMode) {
        clearTimeout(mongoSaveTimer); pendingMongoSave = null;
        await mongoChain;
        if (!cloudReady) throw Error('Reload current cloud data before restoring.');
      }
      if (!nativeStorage && !await makeSafetyBackup()) {
        alert('سیفٹی بیک اَپ محفوظ نہیں ہو سکا۔ بحالی روک دی گئی؛ موجودہ ڈیٹا تبدیل نہیں ہوا۔');
        return false;
      }
      try { await writeState({ ...data, rows: data.rows.filter(populated) }, true); }
      catch {
        alert('بیک اَپ بحال نہیں ہو سکا کیونکہ ڈیٹا محفوظ نہیں ہو رہا۔ موجودہ ڈیٹا تبدیل نہیں ہوا۔');
        return false;
      }
      state = data; storageBlocked = false; storageReadFailed = false; selectedBranch = '';
      for (const id of ['search', 'date-from', 'date-to']) $(id).value = '';
      render(); savedStatus(); scheduleDiskSync(); scheduleAutoBackup();
      return true;
    } finally {
      if (mainEl) mainEl.inert = false;
      restoreBusy = false;
    }
  }

  /* FIX-38: renderBackupList uses CSS classes without inline styles */
  async function renderBackupList() {
    const tbody = $('backup-list-rows');
    if (!tbody) return;
    tbody.replaceChildren();
    let items = [];
    if (window.electronAPI?.getAutoBackups) {
      try {
        const res = await window.electronAPI.getAutoBackups();
        if (res?.status === 'ok' && Array.isArray(res.backups)) {
          items = res.backups.map(b => ({
            label: new Date(b.mtime).toLocaleString('en-GB') + ' (' + b.name + ')',
            isSafety: !!b.isSafety,
            sizeKB: Math.max(1, Math.round((b.size || 0) / 1024)) + ' KB',
            load: async () => { const r = await window.electronAPI.readAutoBackup(b.name); return JSON.parse(r.content); }
          }));
        }
      } catch (_) {}
    } else if (isWebMode) {
      try {
        const res = await window.fetch('/api/backups');
        const data = await res.json(); if (!res.ok) throw Error('Could not load cloud backups');
        items = data.backups.map(b => ({
          label: new Date(b.createdAt).toLocaleString('en-GB'), isSafety: b.tag === 'safety-pre-restore', sizeKB: 'Cloud', load: async () => {
            const res = await window.fetch('/api/backup/' + encodeURIComponent(b._id));
            const data = await res.json(); if (!res.ok) throw Error('Could not read backup'); return data.state;
          }
        }));
      } catch (_) { $('cloud-backup-status').hidden = false; $('cloud-backup-status').textContent = 'کلاؤڈ بیک اَپ فہرست نہیں کھل سکی۔ دوبارہ کھول کر کوشش کریں۔'; }
    } else {
      try {
        const list = JSON.parse(localStorage.getItem('hisaab-auto-backups-v1') || '[]');
        items = list.map(b => {
          const raw = JSON.stringify(b.data || {});
          return {
            label: new Date(b.time).toLocaleString('en-GB'),
            isSafety: !!b.isSafety,
            sizeKB: Math.max(1, Math.round(raw.length / 1024)) + ' KB',
            load: async () => b.data
          };
        });
      } catch (_) {}
    }
    if (!items.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 4; td.className = 'backup-empty-cell'; td.textContent = 'ابھی کوئی خودکار بیک اَپ موجود نہیں ہے۔';
      tr.append(td); tbody.append(tr);
      return;
    }
    for (const item of items) {
      const tr = document.createElement('tr');
      const tdTime = document.createElement('td'); tdTime.textContent = item.label;
      const tdType = document.createElement('td');
      const badge = document.createElement('span');
      badge.className = item.isSafety ? 'badge-safety' : 'badge-auto';
      badge.textContent = item.isSafety ? 'سیفٹی بیک اَپ' : 'خودکار بیک اَپ';
      tdType.append(badge);
      const tdSize = document.createElement('td'); tdSize.className = 'backup-size-cell'; tdSize.textContent = item.sizeKB;
      const tdAct = document.createElement('td');
      const btn = document.createElement('button'); btn.type = 'button'; btn.className = 'btn-sm'; btn.textContent = 'بحال کریں';
      btn.onclick = async () => {
        try {
          const rawObj = await item.load();
          if (await restoreBackupData(rawObj)) $('backup-dialog').close();
        } catch { alert('یہ بیک اَپ فائل نہیں کھل سکی۔'); }
      };
      tdAct.append(btn);
      tr.append(tdTime, tdType, tdSize, tdAct);
      tbody.append(tr);
    }
  }
  async function openBackupManager() {
    if ($('open-backup-folder-btn')) $('open-backup-folder-btn').hidden = !window.electronAPI?.openBackupsFolder;
    if (isWebMode && $('backup-legacy-controls')) $('backup-legacy-controls').hidden = true;
    await renderBackupList();
    $('backup-dialog')?.showModal();
  }
  if ($('manage-backups')) $('manage-backups').onclick = () => openBackupManager();
  if ($('close-backups')) $('close-backups').onclick = () => $('backup-dialog').close();
  if ($('open-backup-folder-btn')) $('open-backup-folder-btn').onclick = () => window.electronAPI?.openBackupsFolder?.();
  if ($('create-backup-now-btn')) $('create-backup-now-btn').onclick = async () => { await executeAutoBackup(false); await renderBackupList(); };
  reconnectDiskBtn.onclick = async () => {
    const handle = pendingDiskHandle || autoBackupHandle;
    if (!handle) return;
    try {
      const perm = handle.requestPermission ? await handle.requestPermission({ mode: 'readwrite' }) : 'granted';
      if (perm !== 'granted') return;
      autoBackupHandle = handle;
      pendingDiskHandle = null;
      reconnectDiskBtn.hidden = true;
      const file = await handle.getFile();
      const hasLocalData = state.rows.some(populated) || state.journal?.rows?.some(r => r.detail?.trim() || r.debit?.trim() || r.credit?.trim());
      if (!hasLocalData && file.size > 0 && file.size <= 15000000) {
        state = migrate(JSON.parse(await file.text()));
        persist();
        render();
      } else {
        await flushDiskFileNow();
      }
      updateDiskFileStatus();
      savedStatus();
    } catch (_) {}
  };
  async function initDiskPersistence() {
    if (nativeStorage || isWebMode) return;
    try { navigator.storage?.persist?.().catch(() => {}); } catch (_) {}
    const handle = await loadDiskHandle();
    if (!handle) return;
    try {
      const perm = handle.queryPermission ? await handle.queryPermission({ mode: 'readwrite' }) : 'granted';
      if (perm === 'granted') {
        autoBackupHandle = handle;
        reconnectDiskBtn.hidden = true;
        const file = await handle.getFile();
        const hasLocalData = state.rows.some(populated) || state.journal?.rows?.some(r => r.detail?.trim() || r.debit?.trim() || r.credit?.trim());
        if (!hasLocalData && file.size > 0 && file.size <= 15000000) {
          state = migrate(JSON.parse(await file.text()));
          persist();
          render();
        } else {
          await flushDiskFileNow();
        }
        updateDiskFileStatus();
        savedStatus();
      } else {
        pendingDiskHandle = handle;
        reconnectDiskBtn.textContent = `🔗 پی سی فائل جوڑیں (${handle.name})`;
        reconnectDiskBtn.hidden = false;
        $('save-state').textContent = 'پی سی فائل دوبارہ جوڑیں';
      }
    } catch (_) {}
  }
  if ($('start-serial')) {
    $('start-serial').addEventListener('input', () => {
      const clean = englishDigits($('start-serial').value);
      if (clean !== $('start-serial').value) $('start-serial').value = clean;
      const val = parseInt(clean, 10);
      setActiveStartSerial((!isNaN(val) && val > 0) ? val : 1);
      save(); applyFilter(true);
    });
    $('start-serial').addEventListener('blur', () => {
      $('start-serial').value = activeStartSerial();
    });
  }
  if ($('page-no-input')) {
    $('page-no-input').addEventListener('input', () => {
      const clean = englishDigits($('page-no-input').value);
      if (clean !== $('page-no-input').value) $('page-no-input').value = clean;
      const val = parseInt(clean, 10);
      state.pageNumber = (!isNaN(val) && val > 0) ? Math.max(1, val - (viewPage || 0)) : 1;
      if ($('page-no-val')) $('page-no-val').textContent = activePageNumber();
      save();
    });
    $('page-no-input').addEventListener('blur', () => {
      $('page-no-input').value = activePageNumber();
      if ($('page-no-val')) $('page-no-val').textContent = activePageNumber();
    });
  }
  $('branch-filter').onchange = () => { selectPartyTab($('branch-filter').value); };
  $('all-dates').onchange = () => { saveCurrentPartyDateFilter(); save(); applyFilter(); };

  /* FIX-17: Debounced search filter handler */
  let searchDebounceTimer = null;
  $('search').addEventListener('input', () => {
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(() => applyFilter(), 120);
  });
  for (const id of ['date-from', 'date-to']) $(id).addEventListener('input', () => { saveCurrentPartyDateFilter(); save(); applyFilter(); });
  if ($('toggle-range')) $('toggle-range').onclick = () => { const d = $('range-drawer'); if (!d) return; d.hidden = !d.hidden; $('toggle-range').classList.toggle('active', !d.hidden || rangeActive()); if (!d.hidden) $('date-from').focus(); };
  if ($('clear-range-btn')) $('clear-range-btn').onclick = () => { for (const id of ['date-from', 'date-to']) $(id).value = ''; if ($('range-drawer')) $('range-drawer').hidden = true; if ($('toggle-range')) $('toggle-range').classList.remove('active'); saveCurrentPartyDateFilter(); save(); applyFilter(); };
  function resetFilters() { ensureActiveParty(); if ($('branch-filter')) $('branch-filter').value = selectedBranch; $('all-dates').checked = false; for (const id of ['search', 'date-from', 'date-to']) $(id).value = ''; if ($('range-drawer')) $('range-drawer').hidden = true; if ($('toggle-range')) $('toggle-range').classList.remove('active'); saveCurrentPartyDateFilter(); save(); applyFilter(); renderPartyTabs(); }
  $('reset-filters').onclick = resetFilters;
  $('font-smaller').onclick = () => { state.fontSize = Math.max(10, state.fontSize - 1); applyFont(); save(); }; $('font-larger').onclick = () => { state.fontSize = Math.min(22, state.fontSize + 1); applyFont(); save(); };
  $('title').addEventListener('input', () => { state.title = $('title').value; if ($('title-print')) $('title-print').textContent = ($('title').value || 'اندراج رجسٹر'); save(); });
  function shiftDate(dateStr, days) {
    if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) dateStr = today();
    const [y, m, d] = dateStr.split('-').map(Number);
    const dateObj = new Date(y, m - 1, d);
    dateObj.setDate(dateObj.getDate() + days);
    const nextY = dateObj.getFullYear();
    const nextM = String(dateObj.getMonth() + 1).padStart(2, '0');
    const nextD = String(dateObj.getDate()).padStart(2, '0');
    return `${nextY}-${nextM}-${nextD}`;
  }
  function setWorkingDate(targetDate) {
    state.date = targetDate;
    if ($('date')) $('date').value = targetDate;
    if ($('all-dates') && $('all-dates').checked) $('all-dates').checked = false;
    for (let i = state.rows.length - 1; i >= 0; i--) {
      if (!populated(state.rows[i])) state.rows[i].entryDate = state.date || today();
      else break;
    }
    saveCurrentPartyDateFilter();
    save(false, true);
    applyFilter(true);
    renderPartyTabs();
  }
  window.setWorkingDate = setWorkingDate;
  $('date').addEventListener('input', () => {
    setWorkingDate($('date').value);
  });
  if ($('prev-day-btn')) {
    $('prev-day-btn').onclick = () => {
      const cur = $('date').value || state.date || today();
      setWorkingDate(shiftDate(cur, -1));
    };
  }
  if ($('next-day-btn')) {
    $('next-day-btn').onclick = () => {
      const cur = $('date').value || state.date || today();
      setWorkingDate(shiftDate(cur, 1));
    };
  }
  if ($('today-btn')) {
    $('today-btn').onclick = () => {
      setWorkingDate(today());
    };
  }
  function fmtYearMonth(ym) {
    if (!ym || !/^\d{4}-\d{2}$/.test(ym)) return ym || '';
    const [y, m] = ym.split('-');
    const idx = parseInt(m, 10) - 1;
    const mName = URDU_MONTHS[idx] || m;
    return `${mName} ${y}`;
  }
  function summaryCurrencyText(rows, fallbackCurr = 'pkr') {
    const present = new Set(rows.map(r => partyCurrency(r.branch)));
    const currencies = ['pkr', 'afn'].filter(c => present.has(c));
    const { sums, invalid } = currencyTotals(rows);
    const list = currencies.length ? currencies : [fallbackCurr === 'afn' ? 'afn' : 'pkr'];
    return list.map(c => {
      const unit = c === 'afn' ? 'افغانی' : 'روپیہ';
      const val = invalid.has(c) ? 'رقم درست کریں' : formatted(sums[c]);
      return `${val} ${unit}`;
    }).join('\n');
  }
  function populateSummaryCurrencyCell(cell, rawText) {
    const str = String(rawText || '0 روپیہ');
    cell.dir = 'rtl';
    cell.className = 'summary-curr-cell';
    cell.dataset.rawLines = str;
    cell.replaceChildren();
    const lines = str.split('\n').map(s => s.trim()).filter(Boolean);
    for (const line of (lines.length ? lines : ['0 روپیہ'])) {
      const div = document.createElement('div');
      div.className = 'summary-curr-line';
      div.dir = 'rtl';
      const m = line.match(/^(.+?)\s+(روپیہ|افغانی)$/);
      if (m) {
        const numSpan = document.createElement('span');
        numSpan.className = 'summary-curr-num';
        numSpan.dir = 'ltr';
        numSpan.textContent = m[1];
        const unitSpan = document.createElement('span');
        unitSpan.className = 'summary-curr-unit';
        unitSpan.dir = 'rtl';
        unitSpan.textContent = m[2];
        div.append(numSpan, ' ', unitSpan);
      } else {
        div.textContent = line;
      }
      cell.append(div);
    }
  }
  let summaryMode = 'date';
  let summaryMonthFilter = '';
  function renderSummary(mode = summaryMode) {
    summaryMode = mode;
    const isParty = mode === 'party';
    const isMonthly = mode === 'monthly';
    const isDate = !isParty && !isMonthly;
    if ($('summary-tab-date')) { $('summary-tab-date').classList.toggle('active', isDate); $('summary-tab-date').setAttribute('aria-selected', String(isDate)); }
    if ($('summary-tab-party')) { $('summary-tab-party').classList.toggle('active', isParty); $('summary-tab-party').setAttribute('aria-selected', String(isParty)); }
    if ($('summary-tab-monthly')) { $('summary-tab-monthly').classList.toggle('active', isMonthly); $('summary-tab-monthly').setAttribute('aria-selected', String(isMonthly)); }
    if ($('summary-first-heading')) $('summary-first-heading').textContent = isParty ? 'پارٹی' : isMonthly ? 'مہینہ' : 'تاریخ';
    if ($('summary-fee-heading')) $('summary-fee-heading').hidden = !isMonthly;
    if ($('summary-net-aed-heading')) $('summary-net-aed-heading').hidden = !isMonthly;
    if ($('summary-fee')) $('summary-fee').hidden = !isMonthly;
    if ($('summary-net-aed')) $('summary-net-aed').hidden = !isMonthly;
    if ($('summary-hint')) {
      $('summary-hint').textContent = isParty
        ? 'کسی پارٹی پر کلک کریں تو اس پارٹی کا مکمل کھاتہ کھل جائے گا۔'
        : isMonthly
          ? 'کسی مہینے پر کلک کریں تو اسی مہینے کا مکمل رجسٹر کھل جائے گا۔'
          : 'کسی تاریخ پر کلک کریں تو اسی دن کا رجسٹر کھل جائے گا۔';
    }
    const allPopulated = state.rows.filter(populated);
    const monthSelect = $('summary-month-filter');
    if (monthSelect) {
      const monthSet = new Set();
      for (const r of allPopulated) {
        const d = r.entryDate || state.date || today();
        if (d && d.length >= 7) monthSet.add(d.slice(0, 7));
      }
      const sortedMonths = [...monthSet].sort((a, b) => b.localeCompare(a));
      if (summaryMonthFilter && !monthSet.has(summaryMonthFilter)) summaryMonthFilter = '';
      monthSelect.replaceChildren(
        makeOption('', 'تمام مہینے'),
        ...sortedMonths.map(ym => makeOption(ym, fmtYearMonth(ym)))
      );
      monthSelect.value = summaryMonthFilter;
    }
    const rows = summaryMonthFilter
      ? allPopulated.filter(r => (r.entryDate || state.date || today()).slice(0, 7) === summaryMonthFilter)
      : allPopulated;
    const tbody = $('summary-rows');
    tbody.replaceChildren();
    $('summary-currency-heading').textContent = rows.some(r => partyCurrency(r.branch) === 'afn') ? 'روپیہ / افغانی' : 'روپیہ';
    let feePerEntry = parseFloat($('audit-fee-input')?.value);
    if (isNaN(feePerEntry) || feePerEntry < 0) feePerEntry = 10;
    let totCount = 0, totBal = 0n, totAed = 0n, totFee = 0n;
    const colSpanCount = isMonthly ? 7 : 5;
    if (isDate) {
      const groups = new Map();
      for (const r of rows) {
        const d = r.entryDate || state.date || today();
        if (!groups.has(d)) groups.set(d, { count: 0, balance: 0n, aed: 0n, pkr: 0n, rows: [] });
        const g = groups.get(d);
        g.count++;
        g.rows.push(r);
        for (const f of moneyFields) {
          const v = integerAmount(r[f]);
          if (v !== null) g[f] += v;
        }
      }
      const dates = [...groups.keys()].sort((a, b) => b.localeCompare(a));
      if (!dates.length) {
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.colSpan = colSpanCount; td.className = 'summary-empty-cell'; td.textContent = 'ابھی کوئی انٹری موجود نہیں ہے۔';
        tr.append(td); tbody.append(tr);
      }
      for (const d of dates) {
        const g = groups.get(d);
        totCount += g.count; totBal += g.balance; totAed += g.aed;
        const tr = document.createElement('tr');
        tr.title = `${fmtDate(d)} کا رجسٹر کھولیں`;
        tr.onclick = () => {
          const curParty = selectedBranch.startsWith('b:') ? selectedBranch.slice(2) : (selectedBranch === '__unassigned' ? '' : null);
          const hasInCur = curParty !== null && g.rows.some(r => (r.branch || '') === curParty);
          if (!hasInCur && g.rows.length) {
            const firstBranch = g.rows[0].branch || '';
            selectedBranch = firstBranch ? ('b:' + firstBranch) : '__unassigned';
          }
          state.date = d;
          $('date').value = d;
          $('all-dates').checked = false;
          $('date-from').value = '';
          $('date-to').value = '';
          if ($('search')) $('search').value = '';
          if ($('range-drawer')) $('range-drawer').hidden = true;
          if ($('toggle-range')) $('toggle-range').classList.remove('active');
          saveCurrentPartyDateFilter();
          save();
          renderPartyTabs();
          applyFilter();
          $('summary-dialog').close();
        };
        const tdDate = document.createElement('td'); tdDate.dir = 'rtl'; tdDate.textContent = fmtDate(d);
        const tdCount = document.createElement('td'); tdCount.dir = 'ltr'; tdCount.textContent = g.count;
        const tdBal = document.createElement('td'); tdBal.dir = 'ltr'; tdBal.textContent = formatted(g.balance);
        const tdAed = document.createElement('td'); tdAed.dir = 'ltr'; tdAed.textContent = formatted(g.aed);
        const tdPkr = document.createElement('td'); populateSummaryCurrencyCell(tdPkr, summaryCurrencyText(g.rows));
        tr.append(tdDate, tdCount, tdBal, tdAed, tdPkr);
        tbody.append(tr);
      }
      $('summary-scope').textContent = `کل ${dates.length} دن، ${totCount} آرڈرز تعداد۔`;
    } else if (isParty) {
      const partyKeys = [...state.branches];
      if (rows.some(r => !r.branch)) partyKeys.push('');
      if (!partyKeys.length) {
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.colSpan = colSpanCount; td.className = 'summary-empty-cell'; td.textContent = 'ابھی کوئی پارٹی یا انٹری موجود نہیں ہے۔';
        tr.append(td); tbody.append(tr);
      }
      for (const pName of partyKeys) {
        const pRows = rows.filter(r => (r.branch || '') === pName);
        let bal = 0n, aed = 0n;
        for (const r of pRows) {
          const b = integerAmount(r.balance), a = integerAmount(r.aed);
          if (b !== null) bal += b;
          if (a !== null) aed += a;
        }
        totCount += pRows.length; totBal += bal; totAed += aed;
        const tr = document.createElement('tr');
        const label = pName ? ('🏢 ' + pName) : 'بغیر پارٹی';
        tr.title = `${pName || 'بغیر پارٹی'} کا کھاتہ کھولیں`;
        tr.onclick = () => {
          const targetKey = pName ? ('b:' + pName) : '__unassigned';
          selectedBranch = targetKey;
          $('all-dates').checked = true;
          $('date-from').value = '';
          $('date-to').value = '';
          if ($('search')) $('search').value = '';
          if ($('range-drawer')) $('range-drawer').hidden = true;
          if ($('toggle-range')) $('toggle-range').classList.remove('active');
          saveCurrentPartyDateFilter();
          save();
          renderPartyTabs();
          applyFilter();
          $('summary-dialog').close();
        };
        const tdParty = document.createElement('td'); tdParty.dir = 'rtl'; tdParty.className = 'summary-party-cell'; tdParty.textContent = label;
        const tdCount = document.createElement('td'); tdCount.dir = 'ltr'; tdCount.textContent = String(pRows.length);
        const tdBal = document.createElement('td'); tdBal.dir = 'ltr'; tdBal.textContent = formatted(bal);
        const tdAed = document.createElement('td'); tdAed.dir = 'ltr'; tdAed.textContent = formatted(aed);
        const tdPkr = document.createElement('td');
        populateSummaryCurrencyCell(tdPkr, summaryCurrencyText(pRows, partyCurrency(pName)));
        tr.append(tdParty, tdCount, tdBal, tdAed, tdPkr);
        tbody.append(tr);
      }
      $('summary-scope').textContent = `کل ${partyKeys.length} پارٹیاں، ${totCount} آرڈرز تعداد۔`;
    } else {
      const groups = new Map();
      for (const r of rows) {
        const d = r.entryDate || state.date || today();
        const ym = d.slice(0, 7);
        if (!groups.has(ym)) groups.set(ym, { count: 0, balance: 0n, aed: 0n, rows: [] });
        const g = groups.get(ym);
        g.count++;
        g.rows.push(r);
        const b = integerAmount(r.balance), a = integerAmount(r.aed);
        if (b !== null) g.balance += b;
        if (a !== null) g.aed += a;
      }
      const months = [...groups.keys()].sort((a, b) => b.localeCompare(a));
      if (!months.length) {
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.colSpan = colSpanCount; td.className = 'summary-empty-cell'; td.textContent = 'ابھی کوئی انٹری موجود نہیں ہے۔';
        tr.append(td); tbody.append(tr);
      }
      for (const ym of months) {
        const g = groups.get(ym);
        const mFee = BigInt(Math.max(0, Math.round(g.count * feePerEntry)));
        const netAed = g.aed - mFee;
        totCount += g.count; totBal += g.balance; totAed += g.aed; totFee += mFee;
        const tr = document.createElement('tr');
        tr.title = `${fmtYearMonth(ym)} کی انٹریاں کھولیں`;
        tr.onclick = () => {
          const curParty = selectedBranch.startsWith('b:') ? selectedBranch.slice(2) : (selectedBranch === '__unassigned' ? '' : null);
          const hasInCur = curParty !== null && g.rows.some(r => (r.branch || '') === curParty);
          if (!hasInCur && g.rows.length) {
            const firstBranch = g.rows[0].branch || '';
            selectedBranch = firstBranch ? ('b:' + firstBranch) : '__unassigned';
          }
          const [y, m] = ym.split('-').map(Number);
          const lastDay = new Date(y, m, 0).getDate();
          const fromD = `${ym}-01`;
          const toD = `${ym}-${String(lastDay).padStart(2, '0')}`;
          $('all-dates').checked = false;
          $('date-from').value = fromD;
          $('date-to').value = toD;
          if ($('search')) $('search').value = '';
          if ($('range-drawer')) $('range-drawer').hidden = true;
          if ($('toggle-range')) $('toggle-range').classList.add('active');
          saveCurrentPartyDateFilter();
          save();
          renderPartyTabs();
          applyFilter();
          $('summary-dialog').close();
        };
        const tdMonth = document.createElement('td'); tdMonth.dir = 'rtl'; tdMonth.className = 'summary-party-cell'; tdMonth.textContent = fmtYearMonth(ym);
        const tdCount = document.createElement('td'); tdCount.dir = 'ltr'; tdCount.textContent = String(g.count);
        const tdBal = document.createElement('td'); tdBal.dir = 'ltr'; tdBal.textContent = formatted(g.balance);
        const tdAed = document.createElement('td'); tdAed.dir = 'ltr'; tdAed.textContent = formatted(g.aed);
        const tdFee = document.createElement('td'); tdFee.dir = 'ltr'; tdFee.textContent = formatted(mFee);
        const tdNetAed = document.createElement('td'); tdNetAed.dir = 'ltr'; tdNetAed.textContent = formatted(netAed);
        const tdPkr = document.createElement('td'); populateSummaryCurrencyCell(tdPkr, summaryCurrencyText(g.rows));
        tr.append(tdMonth, tdCount, tdBal, tdAed, tdFee, tdNetAed, tdPkr);
        tbody.append(tr);
      }
      $('summary-scope').textContent = `کل ${months.length} مہینے، ${totCount} آرڈرز — کل کمیشن: ${formatted(totFee)} درہم۔`;
    }
    $('summary-count').textContent = String(totCount);
    $('summary-balance').textContent = formatted(totBal);
    $('summary-aed').textContent = formatted(totAed);
    if ($('summary-fee')) $('summary-fee').textContent = formatted(totFee);
    if ($('summary-net-aed')) $('summary-net-aed').textContent = formatted(totAed - totFee);
    if ($('summary-pkr')) populateSummaryCurrencyCell($('summary-pkr'), summaryCurrencyText(rows));
    if ($('summary-status')) $('summary-status').textContent = '';
  }
  function prepareSummaryOutput() {
    const sheet = document.createElement('article');
    sheet.className = 'summary-print-sheet';
    sheet.dir = 'rtl';
    const head = document.createElement('header');
    head.className = 'summary-print-head';
    const titleEl = document.createElement('h3');
    const modeTitle = summaryMode === 'party' ? 'پارٹی وار خلاصہ' : summaryMode === 'monthly' ? 'ماہانہ اور کمیشن رپورٹ' : 'تاریخ وار خلاصہ';
    titleEl.textContent = (state.title || 'اندراج رجسٹر') + ' — ' + modeTitle;
    const metaWrap = document.createElement('div');
    metaWrap.className = 'summary-print-meta-wrap';
    const scopeEl = document.createElement('span');
    scopeEl.className = 'summary-print-meta';
    scopeEl.textContent = $('summary-scope')?.textContent || '';
    const dateEl = document.createElement('span');
    dateEl.className = 'summary-print-date-pill';
    dateEl.dir = 'ltr';
    dateEl.textContent = fmtDate(today());
    metaWrap.append(scopeEl, dateEl);
    head.append(titleEl, metaWrap);
    const tbl = $('summary-table').cloneNode(true);
    tbl.removeAttribute('id');
    tbl.className = 'summary-print-table';
    tbl.querySelectorAll('[hidden]').forEach(el => el.remove());
    tbl.querySelectorAll('td').forEach(td => {
      if (!td.classList.contains('summary-curr-cell') && td.textContent) {
        td.textContent = td.textContent.replace(/^🏢\s*/, '');
      }
    });
    sheet.append(head, tbl);
    $('receipt-print').replaceChildren(sheet);
    document.body.classList.add('summary-output');
  }
  function prepareForPrintTheme() {
    const current = document.documentElement.getAttribute('data-theme');
    if (current === 'dark') {
      document.documentElement.setAttribute('data-theme', 'light');
      return () => {
        document.documentElement.setAttribute('data-theme', 'dark');
      };
    }
    return () => {};
  }
  window.prepareForPrintTheme = prepareForPrintTheme;
  async function outputSummaryPDF() {
    if (document.body.inert) return;
    if ($('summary-status')) $('summary-status').textContent = '';
    await document.fonts.ready;
    prepareSummaryOutput();
    const restoreTheme = prepareForPrintTheme();
    if (!window.electronAPI?.savePDF) {
      try { window.print(); } finally { restoreTheme(); clearReceiptOutput(); }
      return;
    }
    document.body.inert = true;
    const modeLabel = summaryMode === 'party' ? 'پارٹی_وار' : summaryMode === 'monthly' ? 'ماہانہ_کمیشن' : 'تاریخ_وار';
    try {
      const result = await window.electronAPI.savePDF('خلاصہ_' + modeLabel + '_' + today() + '.pdf');
      if (result?.status === 'saved' && result.filePath) recordSavedPdf(result.filePath);
      if ($('summary-status')) $('summary-status').textContent = result?.status === 'saved' ? '✓ خلاصہ PDF رپورٹ محفوظ ہو گئی' : result?.status === 'busy' ? 'پہلی PDF مکمل ہونے دیں۔' : result?.status === 'error' ? 'PDF محفوظ نہیں ہو سکی؛ دوبارہ کوشش کریں۔' : '';
    } catch {
      if ($('summary-status')) $('summary-status').textContent = 'PDF محفوظ نہیں ہو سکی؛ دوبارہ کوشش کریں۔';
    } finally {
      restoreTheme();
      document.body.inert = false;
      clearReceiptOutput();
    }
  }

  /* FIX-35: exportSummaryPNG with multi-line currency stacking & executive RTL/LTR typography */
  async function exportSummaryPNG() {
    if (document.body.inert) return;
    if ($('summary-status')) $('summary-status').textContent = 'تصویر تیار ہو رہی ہے…';
    await document.fonts.ready;
    try {
      const extractCellText = el => {
        if (el.dataset && el.dataset.rawLines) return el.dataset.rawLines.trim();
        return el.textContent.replace(/^🏢\s*/, '').trim();
      };
      const headers = Array.from($('summary-table').querySelectorAll('thead th:not([hidden])')).map(th => th.textContent.trim());
      const bodyRows = Array.from($('summary-rows').querySelectorAll('tr')).map(tr => Array.from(tr.children).filter(td => !td.hidden).map(extractCellText));
      const footCells = Array.from($('summary-table').querySelectorAll('tfoot tr > *:not([hidden])')).map(extractCellText);
      const hasMultiLine = bodyRows.some(r => r.some(c => c.includes('\n'))) || footCells.some(c => c.includes('\n'));
      const maxCanvasHeight = 16000;
      const scale = 2;
      const W = summaryMode === 'monthly' ? 1180 : 980;
      const pad = 36, headH = 88, thH = 52;
      const rowH = hasMultiLine ? 62 : 48;
      const footH = hasMultiLine ? 64 : 52;
      const tableW = W - pad * 2;
      const estimatedH = pad + headH + thH + Math.max(1, bodyRows.length) * rowH + footH + pad;
      const totalH = Math.min(estimatedH, Math.floor(maxCanvasHeight / scale));
      const canvas = document.createElement('canvas');
      canvas.width = W * scale; canvas.height = totalH * scale;
      const ctx = canvas.getContext('2d');
      ctx.scale(scale, scale);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, W, totalH);

      const modeTitle = summaryMode === 'party' ? 'پارٹی وار خلاصہ' : summaryMode === 'monthly' ? 'ماہانہ اور کمیشن رپورٹ' : 'تاریخ وار خلاصہ';
      const reportTitle = (state.title || 'اندراج رجسٹر') + ' — ' + modeTitle;
      const scopeRaw = ($('summary-scope')?.textContent || '').replace(/۔$/, '');
      const dateStr = fmtDate(today());

      // Right side: Executive Urdu Title
      ctx.save();
      ctx.direction = 'rtl';
      ctx.fillStyle = '#114b36';
      ctx.font = "700 22px Calibri,'Segoe UI',Arial,sans-serif";
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillText(reportTitle, W - pad, pad + 28);
      ctx.restore();

      // Left side: Clean Date Badge + Scope Subtitle (no bidi punctuation collision)
      ctx.save();
      ctx.direction = 'ltr';
      ctx.font = "700 13px 'Segoe UI',Calibri,Arial,sans-serif";
      const dateText = dateStr;
      const dateW = Math.ceil(ctx.measureText(dateText).width) + 24;
      const pillH = 28, pillY = pad + 14;
      ctx.fillStyle = '#eaf3ee';
      ctx.strokeStyle = '#b7d4c3';
      ctx.lineWidth = 1;
      ctx.beginPath();
      if (typeof ctx.roundRect === 'function') ctx.roundRect(pad, pillY, dateW, pillH, 14);
      else ctx.rect(pad, pillY, dateW, pillH);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#144d39';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(dateText, pad + dateW / 2, pillY + pillH / 2 + 1);
      ctx.restore();

      if (scopeRaw) {
        ctx.save();
        ctx.direction = 'rtl';
        ctx.fillStyle = '#436454';
        ctx.font = "600 13px Calibri,'Segoe UI',Arial,sans-serif";
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(scopeRaw, pad + dateW + 14, pad + 28);
        ctx.restore();
      }

      ctx.strokeStyle = '#17634c';
      ctx.lineWidth = 2.2;
      ctx.beginPath(); ctx.moveTo(pad, pad + headH - 14); ctx.lineTo(W - pad, pad + headH - 14); ctx.stroke();

      const colRatios = summaryMode === 'monthly'
        ? [0.16, 0.10, 0.13, 0.14, 0.12, 0.15, 0.20]
        : [0.22, 0.13, 0.19, 0.20, 0.26];
      const colBounds = [];
      let curRight = W - pad;
      for (const r of colRatios) {
        const cw = Math.round(tableW * r);
        colBounds.push({ left: curRight - cw, right: curRight, center: curRight - cw / 2, width: cw });
        curRight -= cw;
      }
      colBounds[colBounds.length - 1].left = pad;
      colBounds[colBounds.length - 1].width = colBounds[colBounds.length - 1].right - pad;
      colBounds[colBounds.length - 1].center = pad + colBounds[colBounds.length - 1].width / 2;

      const drawSingleLine = (ln, b, centerY, isHeaderOrFoot, isUrduCol) => {
        const currMatch = ln.match(/^(.+?)\s+(روپیہ|افغانی)$/);
        if (currMatch) {
          const numPart = currMatch[1];
          const unitPart = currMatch[2];
          const numFont = isHeaderOrFoot
            ? "700 13.5px 'Segoe UI',Calibri,Arial,sans-serif"
            : "700 13.5px 'Segoe UI',Calibri,Arial,sans-serif";
          const unitFont = isHeaderOrFoot
            ? "700 13px Calibri,'Segoe UI',Arial,sans-serif"
            : "700 12.5px Calibri,'Segoe UI',Arial,sans-serif";
          ctx.save();
          ctx.textBaseline = 'middle';
          ctx.textAlign = 'center';
          ctx.font = numFont;
          const numW = ctx.measureText(numPart).width;
          ctx.font = unitFont;
          const unitW = ctx.measureText(unitPart).width;
          const gap = 7;
          const totalW = unitW + gap + numW;
          const leftEdge = b.center - totalW / 2;
          ctx.direction = 'rtl';
          ctx.font = unitFont;
          ctx.fillText(unitPart, leftEdge + unitW / 2, centerY + 1);
          ctx.direction = 'ltr';
          ctx.font = numFont;
          ctx.fillText(numPart, leftEdge + unitW + gap + numW / 2, centerY + 1);
          ctx.restore();
          return;
        }
        ctx.save();
        ctx.direction = isUrduCol ? 'rtl' : 'ltr';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.font = isUrduCol
          ? (isHeaderOrFoot ? "700 14.5px Calibri,'Segoe UI',Arial,sans-serif" : "700 13.5px Calibri,'Segoe UI',Arial,sans-serif")
          : (isHeaderOrFoot ? "700 14.5px 'Segoe UI',Calibri,Arial,sans-serif" : "700 14px 'Segoe UI',Calibri,Arial,sans-serif");
        ctx.fillText(ln, b.center, centerY + 1);
        ctx.restore();
      };

      const drawCellLines = (rawVal, b, rowTop, cellH, isHeaderOrFoot, colIdx) => {
        const lines = String(rawVal || '').split('\n').map(s => s.trim()).filter(Boolean);
        if (!lines.length) return;
        const isUrduCol = colIdx === 0 && (isHeaderOrFoot || summaryMode === 'party' || summaryMode === 'monthly');
        if (lines.length === 1) {
          drawSingleLine(lines[0], b, rowTop + cellH / 2, isHeaderOrFoot, isUrduCol);
        } else {
          const lineGap = 21;
          const startY = rowTop + cellH / 2 - ((lines.length - 1) * lineGap) / 2;
          lines.forEach((ln, idx) => {
            drawSingleLine(ln, b, startY + idx * lineGap, isHeaderOrFoot, isUrduCol);
          });
        }
      };

      let y = pad + headH;
      ctx.fillStyle = '#e6f0ea';
      ctx.fillRect(pad, y, tableW, thH);
      ctx.strokeStyle = '#99b0a1'; ctx.lineWidth = 1;
      for (let c = 0; c < colBounds.length; c++) {
        const b = colBounds[c];
        ctx.strokeRect(b.left, y, b.width, thH);
        ctx.save();
        ctx.direction = 'rtl';
        ctx.fillStyle = '#12402f';
        ctx.font = "700 14px Calibri,'Segoe UI',Arial,sans-serif";
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(headers[c] || '', b.center, y + thH / 2 + 2);
        ctx.restore();
      }
      y += thH;
      for (let r = 0; r < bodyRows.length; r++) {
        if (y + rowH > totalH - footH - pad) break;
        const cells = bodyRows[r];
        ctx.fillStyle = r % 2 === 1 ? '#f7fbf8' : '#ffffff';
        ctx.fillRect(pad, y, tableW, rowH);
        if (cells.length === 1) {
          ctx.strokeStyle = '#c5d6cb';
          ctx.strokeRect(pad, y, tableW, rowH);
          ctx.save();
          ctx.direction = 'rtl';
          ctx.fillStyle = '#557062';
          ctx.font = "600 13px Calibri,'Segoe UI',Arial,sans-serif";
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(cells[0], W / 2, y + rowH / 2 + 2);
          ctx.restore();
        } else {
          for (let c = 0; c < colBounds.length; c++) {
            const b = colBounds[c];
            ctx.strokeStyle = '#c5d6cb';
            ctx.strokeRect(b.left, y, b.width, rowH);
            ctx.fillStyle = '#163529';
            drawCellLines(cells[c] || '', b, y, rowH, false, c);
          }
        }
        y += rowH;
      }
      ctx.fillStyle = '#dfeee5';
      ctx.fillRect(pad, y, tableW, footH);
      for (let c = 0; c < colBounds.length; c++) {
        const b = colBounds[c];
        ctx.strokeStyle = '#8aa393';
        ctx.strokeRect(b.left, y, b.width, footH);
        ctx.fillStyle = '#0e4531';
        drawCellLines(footCells[c] || '', b, y, footH, true, c);
      }
      const modeLabel = summaryMode === 'party' ? 'پارٹی_وار' : summaryMode === 'monthly' ? 'ماہانہ_کمیشن' : 'تاریخ_وار';
      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
      if (!blob) throw Error('PNG failed');
      download(blob, 'خلاصہ_' + modeLabel + '_' + today() + '.png');
      if ($('summary-status')) $('summary-status').textContent = '✓ خلاصہ PNG تصویر محفوظ ہو گئی';
    } catch {
      if ($('summary-status')) $('summary-status').textContent = 'تصویر محفوظ نہیں ہو سکی؛ دوبارہ کوشش کریں۔';
    }
  }
  function openSummary() {
    renderSummary('date');
    const d = $('summary-dialog');
    if (d && !d.open) d.showModal();
  }
  if ($('summary-tab-date')) $('summary-tab-date').onclick = () => renderSummary('date');
  if ($('summary-tab-party')) $('summary-tab-party').onclick = () => renderSummary('party');
  if ($('summary-tab-monthly')) $('summary-tab-monthly').onclick = () => renderSummary('monthly');
  if ($('summary-month-filter')) {
    $('summary-month-filter').onchange = () => {
      summaryMonthFilter = $('summary-month-filter').value || '';
      renderSummary(summaryMode);
    };
  }
  if ($('summary-pdf')) $('summary-pdf').onclick = () => outputSummaryPDF();
  if ($('summary-png')) $('summary-png').onclick = () => exportSummaryPNG();
  $('summary-open').onclick = () => openSummary();
  $('close-summary').onclick = () => $('summary-dialog').close();
  $('summary-dialog')?.addEventListener('close', () => clearReceiptOutput());
  function openBranches(row = null) {
    pendingBranchRow = row;
    $('branch-error').textContent = '';
    $('branch-name').value = '';
    renderBranchList();
    const d = $('branch-dialog');
    if (d && !d.open) d.showModal();
    $('branch-name').focus();
  }
  $('manage-branches').onclick = () => openBranches(); $('close-branches').onclick = () => $('branch-dialog').close();
  if ($('add-party-tab')) $('add-party-tab').onclick = () => openBranches();
  if ($('manage-parties-tab')) $('manage-parties-tab').onclick = () => openBranches();
  $('branch-dialog').addEventListener('close', () => { pendingBranchRow = null; });
  async function deleteParty(name) {
    if (!name || !state.branches.includes(name)) return;
    const populatedCount = state.rows.filter(r => r.branch === name && populated(r)).length;
    let confirmMsg = '';
    if (populatedCount > 0) {
      confirmMsg = `کیا آپ واقعی پارٹی "${name}" کو حذف کرنا چاہتے ہیں؟\n\nاس پارٹی کے ${populatedCount} اندراجات موجود ہیں۔ پارٹی حذف کرنے سے تمام اندراجات محفوظ رہیں گے اور "بغیر پارٹی" میں منتقل ہو جائیں گے۔`;
    } else {
      confirmMsg = `کیا آپ واقعی پارٹی "${name}" کو حذف کرنا چاہتے ہیں؟`;
    }
    const ok = typeof window.ui_confirm === 'function' ? await window.ui_confirm(confirmMsg) : confirm(confirmMsg);
    if (!ok) return;

    state.rows = state.rows.filter(r => populated(r) || r.branch !== name);
    state.rows.forEach(r => {
      if (r.branch === name) r.branch = '';
    });
    state.branches = state.branches.filter(n => n !== name);
    if (state.partyCurrencies && Object.hasOwn(state.partyCurrencies, name)) {
      delete state.partyCurrencies[name];
    }
    if (state.partySerials) {
      const plainPrefix = name + '@';
      const bPrefix = 'b:' + name + '@';
      for (const k of Object.keys(state.partySerials)) {
        if (k === name || k === 'b:' + name || k.startsWith(plainPrefix) || k.startsWith(bPrefix)) {
          delete state.partySerials[k];
        }
      }
    }
    if (state.partyDateFilters && Object.hasOwn(state.partyDateFilters, 'b:' + name)) {
      delete state.partyDateFilters['b:' + name];
    }
    if (selectedBranch === 'b:' + name) {
      selectedBranch = '';
      ensureActiveParty();
    }
    save();
    updateBranches();
    applyFilter();
    renderBranchList();
    if ($('branch-error')) {
      $('branch-error').textContent = `پارٹی "${name}" کامیابی سے حذف کر دی گئی۔`;
      $('branch-error').style.color = '#17634c';
    }
  }
  function renderBranchList() {
    $('branch-list').replaceChildren();
    if (!state.branches.length) { const p = document.createElement('p'); p.textContent = 'ابھی کوئی پارٹی نہیں بنی۔'; $('branch-list').append(p); }
    state.branches.forEach((name, idx) => {
      const div = document.createElement('div'); div.className = 'party-item';
      const reorder = document.createElement('div'); reorder.className = 'party-reorder-btns';
      const posBadge = document.createElement('span'); posBadge.className = 'party-pos-badge'; posBadge.textContent = '#' + (idx + 1);
      const btnTop = document.createElement('button'); btnTop.type = 'button'; btnTop.className = 'party-move-btn party-move-top'; btnTop.textContent = '⭐ اول'; btnTop.title = 'سب سے پہلے (نمبر 1) پر لائیں'; btnTop.disabled = idx === 0; btnTop.onclick = () => { moveParty(name, 0); if ($('branch-error')) { $('branch-error').textContent = `"${name}" اب سب سے پہلے (نمبر 1) پر ہے۔`; $('branch-error').style.color = '#17634c'; } };
      const btnUp = document.createElement('button'); btnUp.type = 'button'; btnUp.className = 'party-move-btn'; btnUp.textContent = '▲'; btnUp.title = 'ایک درجہ اوپر (دائیں) لائیں'; btnUp.disabled = idx === 0; btnUp.onclick = () => moveParty(name, idx - 1);
      const btnDown = document.createElement('button'); btnDown.type = 'button'; btnDown.className = 'party-move-btn'; btnDown.textContent = '▼'; btnDown.title = 'ایک درجہ نیچے (بائیں) بھیجیں'; btnDown.disabled = idx === state.branches.length - 1; btnDown.onclick = () => moveParty(name, idx + 1);
      reorder.append(posBadge, btnTop, btnUp, btnDown);
      const input = document.createElement('input'); input.value = name; input.maxLength = 300; input.setAttribute('aria-label', 'پارٹی کا نام تبدیل کریں'); const count = document.createElement('small'); count.textContent = state.rows.filter(r => r.branch === name && populated(r)).length + ' اندراجات';
      const currSelect = document.createElement('select'); currSelect.className = 'party-currency-select'; currSelect.append(makeOption('pkr', 'روپیہ (PKR)'), makeOption('afn', 'افغانی (AFN)')); currSelect.value = partyCurrency(name);
      currSelect.onchange = () => { if (state.rows.some(r => r.branch === name && populated(r))) { currSelect.value = partyCurrency(name); $('branch-error').textContent = 'اس پارٹی کی انٹریاں موجود ہیں؛ نئی کرنسی کے لیے الگ پارٹی بنائیں۔'; return; } if (!state.partyCurrencies) state.partyCurrencies = {}; state.partyCurrencies[name] = currSelect.value; save(); updateBranches(); applyFilter(); $('branch-error').textContent = name + ' کی کرنسی اب ' + (currSelect.value === 'afn' ? 'افغانی' : 'روپیہ') + ' ہے۔'; };
      const rename = document.createElement('button'); rename.textContent = 'نام محفوظ کریں'; rename.onclick = () => { const next = cleanName(input.value); if (!next) { $('branch-error').textContent = 'پارٹی کا نام لکھیں۔'; return; } if (state.branches.some(n => n !== name && nameKey(n) === nameKey(next))) { $('branch-error').textContent = 'یہ نام پہلے سے موجود ہے۔'; return; } state.branches[state.branches.indexOf(name)] = next; if (next !== name && state.partyCurrencies && Object.hasOwn(state.partyCurrencies, name)) { state.partyCurrencies[next] = state.partyCurrencies[name]; delete state.partyCurrencies[name]; } if (next !== name && state.partySerials) { const oldPlain = name + '@'; const newPlain = next + '@'; const oldB = 'b:' + name + '@'; const newB = 'b:' + next + '@'; for (const k of Object.keys(state.partySerials)) { if (k === name) { state.partySerials[next] = state.partySerials[k]; delete state.partySerials[k]; } else if (k === 'b:' + name) { state.partySerials['b:' + next] = state.partySerials[k]; delete state.partySerials[k]; } else if (k.startsWith(oldPlain)) { state.partySerials[newPlain + k.slice(oldPlain.length)] = state.partySerials[k]; delete state.partySerials[k]; } else if (k.startsWith(oldB)) { state.partySerials[newB + k.slice(oldB.length)] = state.partySerials[k]; delete state.partySerials[k]; } } } if (next !== name && state.partyDateFilters && Object.hasOwn(state.partyDateFilters, 'b:' + name)) { state.partyDateFilters['b:' + next] = state.partyDateFilters['b:' + name]; delete state.partyDateFilters['b:' + name]; } for (const row of state.rows) if (row.branch === name) row.branch = next; if (selectedBranch === 'b:' + name) selectedBranch = 'b:' + next; save(); updateBranches(); applyFilter(); renderBranchList(); $('branch-error').textContent = 'نام اور متعلقہ انٹریاں اپ ڈیٹ ہو گئیں۔'; };
      const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'delete-party-btn'; remove.textContent = '🗑 حذف کریں'; remove.title = `پارٹی "${name}" حذف کریں`; remove.onclick = () => deleteParty(name); div.append(reorder, input, currSelect, count, rename, remove); $('branch-list').append(div);
    });
  }
  $('branch-form').onsubmit = e => { e.preventDefault(); const name = cleanName($('branch-name').value); if (!name) return; const existing = state.branches.find(n => nameKey(n) === nameKey(name)); if (existing) { $('branch-error').textContent = 'یہ پارٹی پہلے سے موجود ہے؛ فہرست سے منتخب کریں۔'; return; } const curr = $('branch-currency')?.value || 'pkr'; state.branches.push(name); if (!state.partyCurrencies) state.partyCurrencies = {}; state.partyCurrencies[name] = curr; if (pendingBranchRow) pendingBranchRow.branch = name; else selectedBranch = 'b:' + name; save(); updateBranches(); applyFilter(true); renderBranchList(); $('branch-name').value = ''; $('branch-error').textContent = 'پارٹی شامل ہو گئی (' + (curr === 'afn' ? 'افغانی' : 'روپیہ') + ')۔'; if (pendingBranchRow) { const target = pendingBranchRow; $('branch-dialog').close(); focusRow(target); } else { $('branch-dialog').close(); } };

  /* Move Entry to Another Party Dialog */
  let pendingMoveRow = null;
  function updateMoveCurrencyWarn() {
    const warn = $('move-party-currency-warn');
    const sel = $('move-party-select');
    if (!warn || !sel || !pendingMoveRow) return;
    const fromCurr = partyCurrency(pendingMoveRow.branch);
    const toCurr = partyCurrency(sel.value);
    if (fromCurr !== toCurr) {
      warn.hidden = false;
      warn.textContent = `⚠️ توجہ: موجودہ پارٹی (${fromCurr === 'afn' ? 'افغانی' : 'روپیہ'}) اور نئی پارٹی (${toCurr === 'afn' ? 'افغانی' : 'روپیہ'}) کی کرنسی مختلف ہے۔`;
    } else {
      warn.hidden = true;
      warn.textContent = '';
    }
  }
  function openMovePartyDialog(row, serial) {
    if (!row) return;
    if (isDayLocked(row.entryDate || state.date)) {
      if (typeof window.showToast === 'function') window.showToast('یہ دن لاک ہے؛ انٹری منتقل کرنے کے لیے پہلے دن ان لاک کریں۔', 'warning', 3500);
      return;
    }
    const dlg = $('move-party-dialog');
    const sel = $('move-party-select');
    const preview = $('move-party-preview');
    if (!dlg || !sel || !preview) return;
    pendingMoveRow = row;
    const curParty = row.branch || 'بغیر پارٹی';
    const currLbl = partyCurrency(row.branch) === 'afn' ? 'افغانی' : 'روپیہ';
    preview.replaceChildren();
    const lines = [
      `نمبر شمار: #${serial}  |  موجودہ پارٹی: ${curParty}`,
      `ارسال کنندہ: ${row.sender || '—'}  |  وصول کنندہ: ${row.receiver || '—'}`,
      `درہم: ${row.aed || '0'}  |  ${currLbl}: ${row.pkr || '0'}  |  بقایا: ${row.balance || '0'}`
    ];
    for (const line of lines) {
      const p = document.createElement('div'); p.textContent = line; preview.append(p);
    }
    sel.replaceChildren();
    const others = state.branches.filter(b => b !== (row.branch || ''));
    for (const b of others) {
      const tag = partyCurrency(b) === 'afn' ? ' (افغانی)' : ' (روپیہ)';
      sel.append(makeOption(b, '🏢 ' + b + tag));
    }
    if (row.branch) sel.append(makeOption('', 'بغیر پارٹی'));
    if (!sel.options.length) {
      if (typeof window.showToast === 'function') window.showToast('منتقل کرنے کے لیے کم از کم ایک اور پارٹی بنائیں۔', 'info', 3000);
      pendingMoveRow = null;
      return;
    }
    updateMoveCurrencyWarn();
    if (!dlg.open) dlg.showModal();
    sel.focus();
  }
  $('move-party-select')?.addEventListener('change', updateMoveCurrencyWarn);
  $('close-move-party')?.addEventListener('click', () => { pendingMoveRow = null; $('move-party-dialog')?.close(); });
  $('cancel-move-party')?.addEventListener('click', () => { pendingMoveRow = null; $('move-party-dialog')?.close(); });
  $('move-party-dialog')?.addEventListener('close', () => { pendingMoveRow = null; });
  $('move-party-form')?.addEventListener('submit', e => {
    e.preventDefault();
    if (!pendingMoveRow) return;
    const targetBranch = $('move-party-select')?.value ?? '';
    const oldBranch = pendingMoveRow.branch || '';
    if (targetBranch === oldBranch) { $('move-party-dialog')?.close(); return; }
    pendingMoveRow.branch = targetBranch;
    const tr = rowNodes.get(pendingMoveRow.id);
    const branchSel = tr?.querySelector('[data-field="branch"]');
    if (branchSel) branchSel.value = targetBranch;
    recordHistory(pendingMoveRow, 'branch', oldBranch || 'بغیر پارٹی', targetBranch || 'بغیر پارٹی');
    pendingMoveRow = null;
    $('move-party-dialog')?.close();
    save(true);
    updateBranches();
    applyFilter(true);
    if (typeof window.showToast === 'function') {
      window.showToast(`✓ انٹری "${targetBranch || 'بغیر پارٹی'}" میں منتقل ہو گئی`, 'success', 3000);
    }
  });
  let receiptSelection = null, lastSavedPdfPath = '';
  function recordSavedPdf(filePath) {
    if (!filePath || !window.electronAPI?.openFile) return;
    lastSavedPdfPath = filePath;
    if ($('open-pdf')) $('open-pdf').hidden = false;
    if ($('open-pdf-folder')) $('open-pdf-folder').hidden = false;
  }
  window.recordSavedPdf = recordSavedPdf;
  if ($('open-pdf')) $('open-pdf').onclick = () => { if (lastSavedPdfPath) window.electronAPI?.openFile?.(lastSavedPdfPath); };
  if ($('open-pdf-folder')) $('open-pdf-folder').onclick = () => { if (lastSavedPdfPath) window.electronAPI?.showInFolder?.(lastSavedPdfPath); };

  /* FIX-24: openReceipt safely formats numbers without null crashes */
  function openReceipt(row, serial) {
    try {
      if (!canOutput([row], false)) return;
      receiptSelection = { serial: String(serial), date: row.entryDate || state.date || today(), branch: row.branch || 'بغیر پارٹی', mobile: row.mobile || '' };
      const safeFmt = v => { const n = integerAmount(v); return n !== null ? formatted(n) : (v || '0'); };
      const isAfn = partyCurrency(row.branch) === 'afn';
      const formattedPkr = safeFmt(row.pkr);
      const toUrdu = window.amountToUrduShort || (typeof amountToUrduShort !== 'undefined' ? amountToUrduShort : null);
      const urduShort = toUrdu && formattedPkr && formattedPkr !== '0' && formattedPkr !== '—' ? toUrdu(formattedPkr) : '';
      const unitWord = isAfn ? 'افغانی' : 'روپے';
      const values = {
        title: state.title || 'اندراج رجسٹر',
        kicker: 'حساب · کمپیوٹرائزڈ واؤچر',
        badge: 'انٹری رسید',
        serial: '#' + String(serial).padStart(4, '0'),
        date: fmtDate(receiptSelection.date),
        branch: receiptSelection.branch,
        sender: row.sender || '—',
        mobile: row.mobile || '—',
        receiver: row.receiver || '—',
        place: row.place || '—',
        balance: safeFmt(row.balance),
        aed: safeFmt(row.aed),
        pkr: formattedPkr,
        'pkr-words': urduShort ? `(${urduShort} ${unitWord})` : '',
        currency: isAfn ? 'افغانی (AFN)' : 'پاکستانی روپے (PKR)'
      };
      const paper = $('receipt-paper');
      if (paper) {
        paper.classList.remove('is-khata-receipt');
        for (const [field, value] of Object.entries(values)) {
          const el = paper.querySelector('[data-receipt="' + field + '"]');
          if (el) el.textContent = value;
        }
      }
      try {
        if (window.HisaabThermal?.populateSlip) {
          window.HisaabThermal.populateSlip(values);
        }
      } catch (thmErr) {
        console.warn('Thermal slip notice:', thmErr);
      }
      try {
        switchReceiptTab('standard');
      } catch (_) {}
      if ($('receipt-status')) $('receipt-status').textContent = '';
      if ($('receipt-save')) $('receipt-save').hidden = false;
      if ($('receipt-png')) $('receipt-png').hidden = false;
      if ($('receipt-copy')) {
        $('receipt-copy').hidden = false;
        $('receipt-copy').disabled = !window.electronAPI?.copyReceiptPNG && !(window.ClipboardItem && navigator.clipboard?.write);
        $('receipt-copy').title = $('receipt-copy').disabled ? 'اس براؤزر میں تصویر کاپی دستیاب نہیں؛ PNG ڈاؤن لوڈ کریں' : 'تصویر کاپی کریں';
      }
      if ($('receipt-whatsapp')) $('receipt-whatsapp').hidden = false;
      const d = $('receipt-dialog');
      if (d) {
        try { if (d.open) d.close(); } catch (_) {}
        d.showModal();
      }
    } catch (err) {
      console.error('Failed to open receipt dialog:', err);
      const d = $('receipt-dialog');
      if (d) {
        try { if (d.open) d.close(); } catch (_) {}
        d.showModal();
      }
    }
  }

  /* Single Entry Cash Receipt Voucher for Customer Khata (Currency-Free: Pure Amount Numbers) */
  function openKhataReceipt(row, khata, serial, baqayaDisplay) {
    try {
      if (!row || !khata) return;
      const isCredit = Boolean(row.credit && row.credit.trim());
      const rawAmt = isCredit ? row.credit : (row.debit || '');
      const numAmt = integerAmount(rawAmt);
      const safeAmt = numAmt !== null ? formatted(numAmt) : (rawAmt || '0');

      const toUrdu = window.amountToUrduShort || (typeof amountToUrduShort !== 'undefined' ? amountToUrduShort : null);
      const urduShort = toUrdu && safeAmt && safeAmt !== '0' && safeAmt !== '—' ? toUrdu(safeAmt) : '';

      const serialStr = typeof serial === 'number' || typeof serial === 'string'
        ? String(serial).padStart(3, '0')
        : '001';

      receiptSelection = {
        serial: `${khata.code}-${serialStr}`,
        date: row.date || state.date || today(),
        branch: `${khata.name} (${khata.code})`,
        mobile: khata.mobile || '',
        isKhata: true,
        khataName: khata.name,
        khataCode: khata.code,
        isCredit
      };

      const voucherBadge = isCredit ? 'رقم وصولی رسید' : 'ادائیگی واؤچر';
      const values = {
        title: (state.title || 'حساب') + (isCredit ? ' — رقم وصولی رسید' : ' — ادائیگی واؤچر'),
        kicker: 'کسٹمر کھاتہ · باضابطہ کمپیوٹرائزڈ واؤچر',
        badge: voucherBadge,
        serial: '#' + receiptSelection.serial,
        date: fmtDate(receiptSelection.date),
        branch: `${khata.name} (${khata.code})`,
        sender: isCredit ? (khata.name || 'گاہک') : (state.title || 'ادارہ / کیشیئر'),
        mobile: khata.mobile || '—',
        receiver: isCredit ? (state.title || 'ادارہ / کیشیئر') : (khata.name || 'گاہک'),
        place: row.detail || (isCredit ? 'نقد وصولی' : 'ادائیگی / مال ادھار'),
        balance: baqayaDisplay || '—',
        aed: '—',
        pkr: safeAmt,
        'pkr-words': urduShort ? `(${urduShort})` : '',
        currency: 'رقم',
        noCurrency: true
      };

      const paper = $('receipt-paper');
      if (paper) {
        paper.classList.add('is-khata-receipt');
        for (const [field, value] of Object.entries(values)) {
          const el = paper.querySelector('[data-receipt="' + field + '"]');
          if (el) el.textContent = value;
        }
      }
      try {
        if (window.HisaabThermal?.populateSlip) {
          window.HisaabThermal.populateSlip(values);
        }
      } catch (thmErr) {
        console.warn('Thermal slip notice:', thmErr);
      }
      try {
        switchReceiptTab('standard');
      } catch (_) {}
      if ($('receipt-status')) $('receipt-status').textContent = '';
      if ($('receipt-save')) $('receipt-save').hidden = false;
      if ($('receipt-png')) $('receipt-png').hidden = false;
      if ($('receipt-copy')) {
        $('receipt-copy').hidden = false;
        $('receipt-copy').disabled = !window.electronAPI?.copyReceiptPNG && !(window.ClipboardItem && navigator.clipboard?.write);
        $('receipt-copy').title = $('receipt-copy').disabled ? 'اس براؤزر میں تصویر کاپی دستیاب نہیں؛ PNG ڈاؤن لوڈ کریں' : 'تصویر کاپی کریں';
      }
      if ($('receipt-whatsapp')) $('receipt-whatsapp').hidden = false;
      const d = $('receipt-dialog');
      if (d) {
        try { if (d.open) d.close(); } catch (_) {}
        d.showModal();
      }
    } catch (err) {
      console.error('Failed to open khata receipt dialog:', err);
    }
  }
  window.openKhataReceipt = openKhataReceipt;

  function switchReceiptTab(tab) {
    const isThermal = tab === 'thermal';
    const tabStd = $('tab-receipt-standard');
    const tabThm = $('tab-receipt-thermal');
    const paperStd = $('receipt-paper');
    const paperThm = $('thermal-slip-paper');
    const btnPreview = $('receipt-preview');
    const btnThermal = $('receipt-thermal-btn');
    const btnSave = $('receipt-save');

    if (tabStd) { tabStd.classList.toggle('active', !isThermal); tabStd.setAttribute('aria-selected', !isThermal); }
    if (tabThm) { tabThm.classList.toggle('active', isThermal); tabThm.setAttribute('aria-selected', isThermal); }
    if (paperStd) paperStd.hidden = isThermal;
    if (paperThm) paperThm.hidden = !isThermal;
    if (btnPreview) btnPreview.hidden = isThermal;
    if (btnThermal) btnThermal.hidden = !isThermal;
    if (btnSave) btnSave.hidden = false;
    if ($('receipt-status')) $('receipt-status').textContent = '';
  }

  if ($('tab-receipt-standard')) $('tab-receipt-standard').onclick = () => switchReceiptTab('standard');
  if ($('tab-receipt-thermal')) $('tab-receipt-thermal').onclick = () => switchReceiptTab('thermal');

  $('receipt-png').onclick = async () => {
    if (!receiptSelection || document.body.inert) return;
    const selection = { ...receiptSelection }; const values = {};
    $('receipt-paper').querySelectorAll('[data-receipt]').forEach(el => { values[el.dataset.receipt] = el.textContent; });
    const isThermal = $('tab-receipt-thermal')?.classList.contains('active');
    document.body.inert = true; $('receipt-status').textContent = 'تصویر تیار ہو رہی ہے…';
    try {
      const suffix = isThermal ? '_تھرمل-سلپ-' : '_رسید-';
      const filename = selection.branch + '_' + selection.date + suffix + selection.serial + '.png';
      let result;
      if (!isThermal && window.electronAPI?.saveReceiptPNG) {
        result = await window.electronAPI.saveReceiptPNG(values, filename);
      } else {
        const blob = await window.createReceiptPNG(values, { isThermal });
        download(blob, filename.replace(/[<>:"/\\|?*\x00-\x1f]/g, '-'));
        result = { status: 'saved' };
      }
      $('receipt-status').textContent = result.status === 'saved' ? '✓ PNG رسید محفوظ ہو گئی' : result.status === 'cancelled' ? '' : result.status === 'busy' ? 'پہلی تصویر مکمل ہونے دیں۔' : 'تصویر محفوظ نہیں ہو سکی؛ دوبارہ کوشش کریں۔';
    } catch { $('receipt-status').textContent = 'تصویر محفوظ نہیں ہو سکی؛ دوبارہ کوشش کریں۔'; }
    finally { document.body.inert = false; }
  };

  if ($('receipt-copy')) $('receipt-copy').onclick = async () => {
    if (!receiptSelection || document.body.inert) return;
    const values = {};
    $('receipt-paper').querySelectorAll('[data-receipt]').forEach(el => { values[el.dataset.receipt] = el.textContent; });
    const isThermal = $('tab-receipt-thermal')?.classList.contains('active');
    document.body.inert = true; $('receipt-status').textContent = 'تصویر کاپی ہو رہی ہے…';
    try {
      let result;
      if (!isThermal && window.electronAPI?.copyReceiptPNG) {
        result = await window.electronAPI.copyReceiptPNG(values);
      } else {
        const image = await window.createReceiptPNG(values, { isThermal });
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': image })]);
        result = { status: 'copied' };
      }
      $('receipt-status').textContent = result.status === 'copied' ? '✓ رسید کی تصویر کاپی ہو گئی (WhatsApp میں Ctrl+V کریں)' : result.status === 'busy' ? 'پہلی تصویر مکمل ہونے دیں۔' : 'تصویر کاپی نہیں ہو سکی؛ دوبارہ کوشش کریں۔';
    } catch { $('receipt-status').textContent = 'تصویر کاپی نہیں ہو سکی؛ دوبارہ کوشش کریں۔'; }
    finally { document.body.inert = false; }
  };

  if ($('receipt-whatsapp')) $('receipt-whatsapp').onclick = async () => {
    if (!receiptSelection || document.body.inert) return;
    const values = {};
    $('receipt-paper').querySelectorAll('[data-receipt]').forEach(el => { values[el.dataset.receipt] = el.textContent; });
    const isThermal = $('tab-receipt-thermal')?.classList.contains('active');
    const normalizeWaPhone = raw => {
      let d = englishDigits(String(raw || '')).replace(/\D/g, '');
      if (!d) return '';
      if (d.startsWith('00')) d = d.slice(2);
      else if (d.startsWith('03') && d.length === 11) d = '92' + d.slice(1);
      else if (d.startsWith('05') && d.length === 10) d = '971' + d.slice(1);
      return d;
    };
    const phone = normalizeWaPhone(receiptSelection.mobile || values.mobile);
    const lines = receiptSelection.isKhata
      ? [
          `*${values.title || 'کسٹمر کھاتہ رسید'}*`,
          `رسید نمبر: ${values.serial || ''}`,
          `تاریخ: ${values.date || ''}`,
          `گاہک: ${receiptSelection.khataName || ''} (${receiptSelection.khataCode || ''})`,
          values.place && values.place !== '—' ? `تفصیل: ${values.place}` : '',
          `رقم: ${values.pkr || '0'} ${values['pkr-words'] || ''}`.trim(),
          values.balance && values.balance !== '—' ? `کھاتے کا بقایا: ${values.balance}` : '',
          'آپ کے تعاون کا شکریہ!'
        ].filter(Boolean).join('\n')
      : [
          `*${values.title || 'حساب رسید'}*`,
          `رسید نمبر: ${values.serial || ''}`,
          `تاریخ: ${values.date || ''}`,
          `پارٹی: ${values.branch || ''}`,
          values.sender && values.sender !== '—' ? `ارسال کنندہ: ${values.sender}` : '',
          values.receiver && values.receiver !== '—' ? `وصول کنندہ: ${values.receiver}` : '',
          values.place && values.place !== '—' ? `مقام: ${values.place}` : '',
          `درہم (AED): ${values.aed || '0'}`,
          `${values.currency || 'روپیہ'}: ${values.pkr || '0'} ${values['pkr-words'] || ''}`.trim()
        ].filter(Boolean).join('\n');
    document.body.inert = true;
    $('receipt-status').textContent = 'WhatsApp کے لیے رسید تیار ہو رہی ہے…';
    let copied = false;
    try {
      if (!isThermal && window.electronAPI?.copyReceiptPNG) {
        const res = await window.electronAPI.copyReceiptPNG(values);
        copied = res?.status === 'copied';
      } else if (window.ClipboardItem && navigator.clipboard?.write && window.createReceiptPNG) {
        const image = await window.createReceiptPNG(values, { isThermal });
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': image })]);
        copied = true;
      }
    } catch (_) {}
    try {
      if (window.electronAPI?.openWhatsApp) {
        await window.electronAPI.openWhatsApp(phone, lines);
      } else {
        const url = phone ? `https://wa.me/${phone}?text=${encodeURIComponent(lines)}` : `https://wa.me/?text=${encodeURIComponent(lines)}`;
        window.open(url, '_blank', 'noopener,noreferrer');
      }
      $('receipt-status').textContent = copied
        ? '✓ رسید کاپی ہو گئی — WhatsApp چیٹ میں Ctrl+V کر کے تصویر بھیجیں'
        : '✓ WhatsApp چیٹ کھل گئی ہے';
    } catch (_) {
      $('receipt-status').textContent = 'WhatsApp نہیں کھل سکا؛ تصویر کاپی کر کے دستی طور پر بھیجیں۔';
    } finally {
      document.body.inert = false;
    }
  };

  function prepareReceiptOutput() {
    const sheet = $('receipt-paper').cloneNode(true); sheet.removeAttribute('id'); sheet.classList.add('receipt-export'); $('receipt-print').replaceChildren(sheet); document.body.classList.add('receipt-output');
  }
  function clearReceiptOutput() { document.body.classList.remove('receipt-output', 'summary-output', 'thermal-output'); $('receipt-print').replaceChildren(); }
  $('close-receipt').onclick = () => $('receipt-dialog').close();
  $('receipt-dialog').addEventListener('close', () => { receiptSelection = null; clearReceiptOutput(); });

  async function outputReceipt(savePDF = false) {
    if (!receiptSelection || document.body.inert) return;
    const selection = { ...receiptSelection };
    $('receipt-status').textContent = '';
    await document.fonts.ready;
    prepareReceiptOutput();
    const restoreTheme = prepareForPrintTheme();
    if (!window.electronAPI?.previewPDF) {
      try { window.print(); } finally { restoreTheme(); clearReceiptOutput(); }
      return;
    }
    document.body.inert = true;
    try {
      const result = savePDF ? await window.electronAPI.savePDF(selection.branch + '_' + selection.date + '_رسید-' + selection.serial + '.pdf', { landscape: false }) : await window.electronAPI.previewPDF({ landscape: false });
      if (result?.status === 'saved' && result.filePath) recordSavedPdf(result.filePath);
      $('receipt-status').textContent = result.status === 'saved' ? '✓ رسید محفوظ ہو گئی' : result.status === 'busy' ? 'پہلی PDF مکمل ہونے دیں۔' : result.status === 'error' ? 'رسید نہیں بن سکی؛ دوبارہ کوشش کریں۔' : '';
    } catch { $('receipt-status').textContent = 'رسید نہیں بن سکی؛ دوبارہ کوشش کریں۔'; }
    finally { restoreTheme(); document.body.inert = false; clearReceiptOutput(); }
  }

  async function outputThermalSlip(savePDF = false) {
    if (!receiptSelection || document.body.inert) return;
    const selection = { ...receiptSelection };
    $('receipt-status').textContent = '';
    await document.fonts.ready;
    if (window.HisaabThermal) window.HisaabThermal.prepareThermalOutput();
    const restoreTheme = prepareForPrintTheme();
    if (!window.electronAPI?.previewPDF) {
      try { window.print(); } finally { restoreTheme(); clearReceiptOutput(); }
      return;
    }
    document.body.inert = true;
    try {
      const cleanBranch = (selection.branch || 'بغیر-پارٹی').replace(/[<>:"/\\|?*\x00-\x1f]/g, '-');
      const filename = cleanBranch + '_' + selection.date + '_تھرمل-سلپ-' + selection.serial + '.pdf';
      const result = savePDF
        ? await window.electronAPI.savePDF(filename, { landscape: false })
        : await window.electronAPI.previewPDF({ landscape: false });
      if (result?.status === 'saved' && result.filePath) recordSavedPdf(result.filePath);
      $('receipt-status').textContent = result?.status === 'saved' ? '✓ تھرمل سلپ PDF محفوظ ہو گئی' : result?.status === 'busy' ? 'پہلی PDF مکمل ہونے دیں۔' : result?.status === 'error' ? 'تھرمل سلپ نہیں بن سکی؛ دوبارہ کوشش کریں۔' : '';
    } catch {
      $('receipt-status').textContent = 'تھرمل سلپ نہیں بن سکی؛ دوبارہ کوشش کریں۔';
    } finally {
      restoreTheme();
      document.body.inert = false;
      clearReceiptOutput();
    }
  }

  $('receipt-preview').onclick = () => outputReceipt();
  $('receipt-save').onclick = () => {
    const isThermal = $('tab-receipt-thermal')?.classList.contains('active');
    if (isThermal) outputThermalSlip(true);
    else outputReceipt(true);
  };
  if ($('receipt-thermal-btn')) $('receipt-thermal-btn').onclick = () => outputThermalSlip();

  /* FIX-25 & FIX-26: preparePrint ensures clean span removal and caps printed rows */
  function preparePrint() {
    if (journalController?.isActive()) { journalController.preparePrint(); return; }
    if (document.body.classList.contains('receipt-output') || document.body.classList.contains('summary-output')) return;
    registerPrintActive = true;
    applyFilter(false, true);
    const printRows = selectedRows();
    const datePrint = $('date-print-val');
    if (datePrint) datePrint.textContent = fmtDate($('date').value || state.date || today());
    const periodWrap = $('period-print-wrap');
    const periodVal = $('period-print-val');
    const periodText = getPrintPeriodText(printRows);
    if (periodWrap && periodVal) {
      if (periodText) {
        periodVal.textContent = periodText;
        periodWrap.hidden = false;
      } else {
        periodVal.textContent = '';
        periodWrap.hidden = true;
      }
    }
    const titlePrint = $('title-print');
    if (titlePrint) titlePrint.textContent = ($('title').value || state.title || 'اندراج رجسٹر');
    const currPage = activePageNumber();
    if ($('page-no-val')) $('page-no-val').textContent = currPage;
    const resetVal = Math.max(0, currPage - 1);
    document.documentElement.style.setProperty('--print-start-page', String(resetVal));
    document.querySelectorAll('.print-value').forEach(e => e.remove());
    document.querySelectorAll('#rows .col-words').forEach(e => e.replaceChildren());
    const thWords = document.querySelector('th.col-words');
    if (thWords) thWords.textContent = 'لفظوں';
    const isPrintAfn = activeCurrency() === 'afn' || (selectedBranch === '' && printRows.length > 0 && printRows.every(r => partyCurrency(r.branch) === 'afn'));
    const totalWordsText = isPrintAfn ? 'کل افغانی' : 'کل پاکستانی';
    const tfootWords = document.querySelector('tfoot.register-totals .totals-row td.col-words');
    if (tfootWords) {
      let lbl = tfootWords.querySelector('.total-words-label');
      if (!lbl) {
        lbl = document.createElement('span');
        lbl.className = 'total-words-label';
        tfootWords.replaceChildren(lbl);
      }
      lbl.textContent = totalWordsText;
    }
    ['total-balance', 'total-aed', 'total-pkr', 'total-orders-count', 'total-net-aed'].forEach(id => {
      const el = $(id);
      if (el) el.classList.add('total-bombay-black');
    });
    
    const maxPrintRows = 1500;
    const targetRows = printRows.length > maxPrintRows ? printRows.slice(0, maxPrintRows) : printRows;

    document.querySelectorAll('#rows > tr.draft-row').forEach(tr => tr.classList.add('empty-row'));
    targetRows.forEach(row => {
      const tr = rowNodes.get(row.id);
      if (!tr) return;
      tr.classList.toggle('empty-row', !populated(row) || !matches(row));
      tr.querySelectorAll('input,select,textarea').forEach(input => {
        if (input.classList.contains('no-print') || input.closest('.no-print') || input.dataset.field === 'balanceType') return;
        const span = document.createElement('span');
        span.className = 'print-value';
        const isAmt = input.classList.contains('amount');
        const valText = isAmt ? wholeText(input.value) : input.value;
        const bAmt = integerAmount(row.balance);
        if (input.dataset.field === 'balance' && row.balanceType && row.balanceType.trim() && (bAmt !== null && bAmt !== 0n)) {
          const small = document.createElement('small');
          small.className = 'print-bal-tag';
          small.textContent = `(${row.balanceType.trim()})`;
          const numSpan = document.createElement('span');
          numSpan.className = 'print-bal-num';
          numSpan.textContent = valText;
          span.replaceChildren(small, numSpan);
        } else {
          span.textContent = valText;
        }
        if (['amount', 'phone'].some(c => input.classList.contains(c))) {
          span.dir = 'ltr';
          span.style.textAlign = input.dataset.field === 'pkr' ? 'left' : 'center';
        }
        if (input.dataset.field === 'place') {
          span.style.textAlign = 'center';
        }
        input.after(span);
      });
      const tdWords = tr.querySelector('.col-words');
      if (tdWords) {
        tdWords.replaceChildren();
        const toUrdu = window.amountToUrduShort || (typeof amountToUrduShort !== 'undefined' ? amountToUrduShort : null);
        const pkrInput = tr.querySelector('[data-field="pkr"]');
        const pkrVal = pkrInput ? pkrInput.value.trim() : (row.pkr ? String(row.pkr).trim() : '');
        const urduLabel = toUrdu && pkrVal !== '' ? toUrdu(pkrVal) : '';
        if (urduLabel) {
          const urduSpan = document.createElement('span');
          urduSpan.className = 'print-words-text';
          urduSpan.dir = 'rtl';
          urduSpan.textContent = urduLabel;
          tdWords.append(urduSpan);
        }
      }
    });
  }
  let printThemeRestore = null;
  window.addEventListener('beforeprint', () => {
    if (document.documentElement.getAttribute('data-theme') === 'dark') {
      printThemeRestore = 'dark';
      document.documentElement.setAttribute('data-theme', 'light');
    }
    if ($('receipt-dialog').open) prepareReceiptOutput();
    else if ($('summary-dialog').open) prepareSummaryOutput();
    else preparePrint();
  });
  window.addEventListener('afterprint', () => {
    if (printThemeRestore) {
      document.documentElement.setAttribute('data-theme', printThemeRestore);
      printThemeRestore = null;
    }
    registerPrintActive = false;
    document.documentElement.style.removeProperty('--print-start-page');
    clearReceiptOutput();
    applyFilter();
  });
  function canOutput(rows, filtered = true) { if (filtered && !rangeValid()) { alert('تاریخ کا دورانیہ درست کریں۔'); return false; } if (!rows.length) { alert('کوئی انٹری منتخب نہیں ہے۔'); return false; } if (rows.some(r => moneyFields.some(f => integerAmount(r[f]) === null))) { alert('رقم کے خانے درست کریں۔ صرف مکمل عدد لکھیں؛ پرانی اعشاری رقم خود تبدیل نہیں کی گئی۔'); return false; } return true; }
  if (!window.electronAPI?.savePDF) {
    $('save-pdf').hidden = false; $('save-pdf').title = 'براؤزر پرنٹ میں Save as PDF منتخب کریں';
    $('save-pdf').onclick = () => { if (journalController?.isActive()) journalController.output(true); else if (khataController?.isActive()) khataController.print(); else $('print').click(); };
    $('receipt-save').title = 'براؤزر پرنٹ میں Save as PDF منتخب کریں';
    $('summary-pdf').title = 'براؤزر پرنٹ میں Save as PDF منتخب کریں';
  }
  if (window.electronAPI?.savePDF) {
    const button = $('save-pdf'); button.hidden = false;
    button.onclick = async () => {
      if (journalController?.isActive()) { const res = await journalController.output(true); if (res?.status === 'saved' && res.filePath) recordSavedPdf(res.filePath); return; }
      if (khataController?.isActive()) { const res = await khataController.print({ savePDF: true }); if (res?.status === 'saved' && res.filePath) recordSavedPdf(res.filePath); return; }
      const rows = selectedRows(); if (!canOutput(rows)) return;
      const party = selectedBranch.startsWith('b:') ? selectedBranch.slice(2) : selectedBranch === '__unassigned' ? 'بغیر پارٹی' : 'تمام پارٹیاں';
      const dates = rows.map(r => r.entryDate || state.date).filter(Boolean).sort();
      const date = dayMode() ? state.date : dates[0] === dates[dates.length - 1] ? dates[0] : dates[0] + '_' + dates[dates.length - 1];
      const label = Array.from(button.childNodes, node => node.cloneNode(true)); button.disabled = true; document.body.inert = true;
      const restoreTheme = prepareForPrintTheme();
      try {
        await document.fonts.ready; preparePrint();
        const result = await window.electronAPI.savePDF(party + '_' + date + '.pdf');
        if (result.status === 'saved') { button.textContent = '✓ PDF محفوظ ہو گئی'; if (result.filePath) recordSavedPdf(result.filePath); }
        else if (result.status === 'error') alert('PDF محفوظ نہیں ہو سکی۔ دوسری جگہ منتخب کریں یا کھلی ہوئی فائل بند کریں۔');
      } catch { alert('PDF محفوظ نہیں ہو سکی۔ دوبارہ کوشش کریں۔'); }
      finally { restoreTheme(); registerPrintActive = false; document.documentElement.style.removeProperty('--print-start-page'); document.body.inert = false; button.disabled = false; applyFilter(); setTimeout(() => { button.replaceChildren(...label); }, 2500); }
    };
  }
  $('print').onclick = async () => {
    if (journalController?.isActive()) { await journalController.output(); return; }
    if (khataController?.isActive()) { khataController.print(); return; }
    if (!canOutput(selectedRows())) return;
    await document.fonts.ready;
    preparePrint();
    const restoreTheme = prepareForPrintTheme();
    if (!window.electronAPI?.previewPDF) {
      try { window.print(); } finally { restoreTheme(); }
      return;
    }
    document.body.inert = true;
    try { const result = await window.electronAPI.previewPDF(); if (result.status === 'error') alert('پرنٹ پیش منظر نہیں کھل سکا۔ دوبارہ کوشش کریں۔'); }
    catch { alert('پرنٹ پیش منظر نہیں کھل سکا۔ دوبارہ کوشش کریں۔'); }
    finally { restoreTheme(); registerPrintActive = false; document.documentElement.style.removeProperty('--print-start-page'); document.body.inert = false; applyFilter(); }
  };

  function normalizeWaPhoneNumber(raw) {
    let d = englishDigits(String(raw || '')).replace(/\D/g, '');
    if (!d) return '';
    if (d.startsWith('00')) d = d.slice(2);
    else if (d.startsWith('03') && d.length === 11) d = '92' + d.slice(1);
    else if (d.startsWith('05') && d.length === 10) d = '971' + d.slice(1);
    return d;
  }

  let waShareMode = 'register';
  function buildRegisterShareText(rows) {
    const party = selectedBranch.startsWith('b:') ? selectedBranch.slice(2) : selectedBranch === '__unassigned' ? 'بغیر پارٹی' : 'تمام پارٹیاں';
    const dates = rows.map(r => r.entryDate || state.date).filter(Boolean).sort();
    const period = dayMode() ? state.date : dates[0] === dates[dates.length - 1] ? dates[0] : `${dates[0]} تا ${dates[dates.length - 1]}`;
    let totAed = 0n, totPkr = 0n, totBal = 0n;
    for (const r of rows) {
      const a = integerAmount(r.aed), p = integerAmount(r.pkr), b = integerAmount(r.balance);
      if (a !== null) totAed += a;
      if (p !== null) totPkr += p;
      if (b !== null) totBal += b;
    }
    const currLabel = selectedBranch.startsWith('b:') && partyCurrency(party) === 'afn' ? 'افغانی' : 'روپیہ';
    return [
      `*${state.title || 'اندراج رجسٹر'} — رپورٹ*`,
      `پارٹی: ${party}`,
      `تاریخ: ${period}`,
      `کل آرڈرز: ${rows.length}`,
      `کل درہم (AED): ${formatted(totAed)}`,
      `کل ${currLabel}: ${formatted(totPkr)}`,
      totBal !== 0n ? `کل بیلنس: ${formatted(totBal)}` : ''
    ].filter(Boolean).join('\n');
  }

  function buildSummaryShareText() {
    const modeTitle = summaryMode === 'party' ? 'پارٹی وار خلاصہ' : summaryMode === 'monthly' ? 'ماہانہ اور کمیشن رپورٹ' : 'تاریخ وار خلاصہ';
    const scope = $('summary-scope')?.textContent?.trim() || '';
    const cnt = $('summary-count')?.textContent?.trim() || '0';
    const aed = $('summary-aed')?.textContent?.trim() || '0';
    const pkr = $('summary-pkr')?.innerText?.replace(/\s+/g, ' ').trim() || '0';
    const bal = $('summary-balance')?.textContent?.trim() || '0';
    return [
      `*${state.title || 'اندراج رجسٹر'} — ${modeTitle}*`,
      `تاریخ: ${today()}`,
      scope,
      `کل آرڈرز: ${cnt}`,
      `کل درہم (AED): ${aed}`,
      `کل روپیہ/افغانی: ${pkr}`,
      bal !== '0' ? `کل بیلنس: ${bal}` : ''
    ].filter(Boolean).join('\n');
  }

  function openWhatsAppShareDialog(mode = 'active', targetChannel = 'whatsapp') {
    let resolvedMode = mode;
    if (mode === 'active') {
      if ($('summary-dialog')?.open) resolvedMode = 'summary';
      else if (journalController?.isActive()) resolvedMode = 'journal';
      else if (khataController?.isActive()) resolvedMode = 'khata';
      else resolvedMode = 'register';
    }
    waShareMode = resolvedMode;

    let phone = '';
    let text = '';
    if (resolvedMode === 'journal') {
      const info = journalController?.getShareData?.();
      if (!info?.valid) { alert('پہلے روزنامچے میں درست اندراجات درج کریں۔'); return; }
      text = info.summaryText;
    } else if (resolvedMode === 'khata') {
      const info = khataController?.getShareData?.();
      if (!info?.valid) { alert('شیئر کرنے کے لیے کوئی کھاتہ یا اندراج موجود نہیں ہے۔'); return; }
      phone = normalizeWaPhoneNumber(info.phone || '');
      text = info.summaryText;
    } else if (resolvedMode === 'summary') {
      text = buildSummaryShareText();
    } else {
      const rows = selectedRows();
      if (!canOutput(rows)) return;
      text = buildRegisterShareText(rows);
    }

    executeDirectWhatsAppShare(phone, text, targetChannel);
  }
  window.HisaabShareReport = openWhatsAppShareDialog;

  let waShareBusy = false;
  async function executeDirectWhatsAppShare(phone = '', text = '', targetChannel = 'whatsapp') {
    if (waShareBusy || document.body.inert) return;
    const isAny = targetChannel === 'anywhere';
    const electronFn = isAny ? window.electronAPI?.sharePDFAnywhere : window.electronAPI?.sharePDFWhatsApp;
    if (electronFn) {
      waShareBusy = true;
      const navBtn = $('share-pdf-whatsapp');
      const anyBtn = $('share-pdf-any');
      const sumBtn = $('summary-whatsapp');
      const sumAnyBtn = $('summary-share-any');
      if (navBtn) navBtn.disabled = true;
      if (anyBtn) anyBtn.disabled = true;
      if (sumBtn) sumBtn.disabled = true;
      if (sumAnyBtn) sumAnyBtn.disabled = true;
      if ($('save-state')) $('save-state').textContent = 'PDF رپورٹ تیار ہو رہی ہے…';
      if (waShareMode === 'summary' && $('summary-status')) $('summary-status').textContent = 'PDF رپورٹ تیار ہو رہی ہے…';

      let result = null;
      const shareOpts = isAny ? { shareAnywhere: true } : { shareWhatsApp: true, phone, text };
      try {
        if (waShareMode === 'journal') {
          result = await journalController.output(true, shareOpts);
        } else if (waShareMode === 'khata') {
          result = await khataController.print(shareOpts);
        } else if (waShareMode === 'summary') {
          document.body.inert = true;
          await document.fonts.ready;
          prepareSummaryOutput();
          const restoreTheme = prepareForPrintTheme();
          const modeLabel = summaryMode === 'party' ? 'پارٹی_وار' : summaryMode === 'monthly' ? 'ماہانہ_کمیشن' : 'تاریخ_وار';
          try {
            result = await electronFn(`خلاصہ_${modeLabel}_${today()}.pdf`, isAny ? {} : { phone, text });
          } finally {
            restoreTheme();
            document.body.inert = false;
            clearReceiptOutput();
          }
        } else {
          const rows = selectedRows();
          if (canOutput(rows)) {
            const party = selectedBranch.startsWith('b:') ? selectedBranch.slice(2) : selectedBranch === '__unassigned' ? 'بغیر پارٹی' : 'تمام پارٹیاں';
            const dates = rows.map(r => r.entryDate || state.date).filter(Boolean).sort();
            const date = dayMode() ? state.date : dates[0] === dates[dates.length - 1] ? dates[0] : `${dates[0]}_${dates[dates.length - 1]}`;
            document.body.inert = true;
            await document.fonts.ready;
            preparePrint();
            const restoreTheme = prepareForPrintTheme();
            try {
              result = await electronFn(`${party}_${date}.pdf`, isAny ? {} : { phone, text });
            } finally {
              restoreTheme();
              registerPrintActive = false;
              document.documentElement.style.removeProperty('--print-start-page');
              document.body.inert = false;
              applyFilter();
            }
          }
        }
        if (result?.status === 'shared') {
          if (result.filePath) recordSavedPdf(result.filePath);
          const msg = isAny
            ? (result.fileCopied
              ? '✓ PDF کاپی ہو گئی اور فولڈر کھل گیا — کسی بھی ایپ میں Ctrl+V یا ڈریگ کر کے بھیجیں'
              : '✓ PDF محفوظ ہو گئی اور فولڈر کھل گیا — کسی بھی ایپ میں شیئر کریں')
            : (result.fileCopied
              ? '✓ PDF کاپی ہو گئی — WhatsApp میں Ctrl+V کر کے بھیجیں'
              : '✓ PDF محفوظ ہو گئی اور WhatsApp کھل گیا — فائل اٹیچ کریں');
          if ($('save-state')) $('save-state').textContent = msg;
          if (waShareMode === 'summary' && $('summary-status')) $('summary-status').textContent = msg;
        } else if (result?.status === 'busy') {
          alert('پہلی PDF مکمل ہونے دیں۔');
        } else if (result?.status === 'error') {
          alert('PDF شیئر نہیں ہو سکی؛ دوبارہ کوشش کریں۔');
        }
      } catch (_) {
        alert('رپورٹ شیئر کرنے میں مسئلہ پیش آیا۔ دوبارہ کوشش کریں۔');
      } finally {
        waShareBusy = false;
        if (navBtn) navBtn.disabled = false;
        if (anyBtn) anyBtn.disabled = false;
        if (sumBtn) sumBtn.disabled = false;
        if (sumAnyBtn) sumAnyBtn.disabled = false;
      }
      return;
    }

    // Web / Mobile: Native OS Share Sheet for "anywhere" or when no phone given
    if ((isAny || !phone) && navigator.share) {
      try {
        await navigator.share({ title: state.title || 'حساب رپورٹ', text });
        return;
      } catch (err) {
        if (err && err.name === 'AbortError') return;
      }
    }
    if (isAny) {
      try {
        await navigator.clipboard?.writeText(text);
        if ($('save-state')) $('save-state').textContent = '✓ رپورٹ کا خلاصہ کاپی ہو گیا — کسی بھی ایپ میں پیسٹ کریں';
        if (waShareMode === 'summary' && $('summary-status')) $('summary-status').textContent = '✓ خلاصہ کاپی ہو گیا — کسی بھی ایپ میں پیسٹ کریں';
        return;
      } catch (_) {}
    }
    const url = phone
      ? `https://wa.me/${phone}?text=${encodeURIComponent(text)}`
      : `https://wa.me/?text=${encodeURIComponent(text)}`;
    window.open(url, '_blank', 'noopener,noreferrer');
  }

  $('share-pdf-whatsapp')?.addEventListener('click', () => openWhatsAppShareDialog('active', 'whatsapp'));
  $('share-pdf-any')?.addEventListener('click', () => openWhatsAppShareDialog('active', 'anywhere'));
  $('summary-whatsapp')?.addEventListener('click', () => openWhatsAppShareDialog('summary', 'whatsapp'));
  $('summary-share-any')?.addEventListener('click', () => openWhatsAppShareDialog('summary', 'anywhere'));
  const topNavEl = document.querySelector('.top-nav');
  if (topNavEl && typeof ResizeObserver !== 'undefined') {
    const syncTopNavH = () => document.documentElement.style.setProperty('--top-nav-h', topNavEl.offsetHeight + 'px');
    syncTopNavH();
    new ResizeObserver(syncTopNavH).observe(topNavEl);
    // The app shell is hidden until login, so re-measure once it becomes visible.
    window.addEventListener('hisaab:unlocked', syncTopNavH);
  }
  const isAuthLockedScreen = () => {
    const ov = $('auth-overlay');
    return Boolean(document.body.inert || document.body.classList.contains('auth-startup-pending') || (ov && !ov.hidden));
  };
  window.addEventListener('keydown', e => {
    if (isAuthLockedScreen()) return;
    const ctrl = e.ctrlKey || e.metaKey;
    const code = e.code || '';
    const keyLower = (e.key || '').toLowerCase();

    if (ctrl && !e.altKey && !e.shiftKey) {
      if (code === 'KeyP' || keyLower === 'p') { e.preventDefault(); $('print').click(); return; }
      if (code === 'KeyL' || keyLower === 'l') {
        e.preventDefault();
        if (window.HisaabAuth) {
          window.HisaabAuth.lock('App locked by user.');
          return;
        }
      }
      // Web-app parity for desktop shortcuts (safe on both Urdu & English keyboard layouts)
      if (!window.electronAPI?.onMenuAction) {
        if (code === 'KeyS' || keyLower === 's') { e.preventDefault(); if (!journalController?.isActive()) openSummary(); return; }
        if (code === 'KeyE' || keyLower === 'e') {
          e.preventDefault();
          if (journalController?.isActive()) journalController.exportExcel();
          else if (khataController?.isActive()) khataController.exportExcel();
          else $('export-open').click();
          return;
        }
        if (code === 'KeyM' || keyLower === 'm') { e.preventDefault(); openBranches(); return; }
      }
    }
    if (e.altKey && !ctrl && !journalController?.isActive() && !khataController?.isActive()) {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || code === 'ArrowLeft' || code === 'ArrowRight') {
        const tabs = Array.from($('party-tabs')?.querySelectorAll('.party-tab') || []);
        if (tabs.length > 1) {
          e.preventDefault();
          const curIdx = tabs.findIndex(t => t.classList.contains('active'));
          const step = (e.key === 'ArrowLeft' || code === 'ArrowLeft') ? 1 : -1;
          const nextTab = tabs[(curIdx + step + tabs.length) % tabs.length];
          if (nextTab) { nextTab.click(); nextTab.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }
        }
      } else {
        const digitMatch = code.match(/^(?:Digit|Numpad)([0-9])$/) || (e.key || '').match(/^([0-9])$/);
        if (digitMatch) {
          const tabs = Array.from($('party-tabs')?.querySelectorAll('.party-tab') || []);
          const target = tabs[Number(digitMatch[1])];
          if (target) {
            e.preventDefault();
            target.focus();
            target.click();
            target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          }
        }
      }
    }
  });
  if (window.electronAPI?.onMenuAction) {
    window.electronAPI.onMenuAction(action => {
      if (isAuthLockedScreen()) return;
      if (action === 'add-row') add();
      else if (action === 'print') $('print').click();
      else if (action === 'export') { if (journalController?.isActive()) journalController.exportExcel(); else if (khataController?.isActive()) khataController.exportExcel(); else $('export-open').click(); }
      else if (action === 'summary') { if (!journalController?.isActive()) openSummary(); }
      else if (action === 'branches') openBranches();
      else if (action === 'reset-filters') resetFilters();
    });
  }
  function download(blob, name) { const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = name; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000); }
  function uint8ToBase64(bytes) {
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }
  function base64ToUint8(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  async function deriveAesKey(password, salt, iterations = 100000) {
    const enc = new TextEncoder();
    const keyMaterial = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
      keyMaterial,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }
  async function encryptBackupPayload(payloadObj, password) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveAesKey(password, salt, 100000);
    const plainBytes = new TextEncoder().encode(JSON.stringify(payloadObj));
    const cipherBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plainBytes);
    return {
      hisaabEncryptedBackup: true,
      version: 1,
      alg: 'AES-256-GCM',
      kdf: 'PBKDF2-SHA256',
      iterations: 100000,
      createdAt: new Date().toISOString(),
      salt: uint8ToBase64(salt),
      iv: uint8ToBase64(iv),
      ciphertext: uint8ToBase64(new Uint8Array(cipherBuf))
    };
  }
  async function decryptBackupPayload(envelope, password) {
    if (!envelope || envelope.hisaabEncryptedBackup !== true) throw Error('Not encrypted');
    const salt = base64ToUint8(envelope.salt);
    const iv = base64ToUint8(envelope.iv);
    const cipherBytes = base64ToUint8(envelope.ciphertext);
    const iterations = Number(envelope.iterations) || 100000;
    const key = await deriveAesKey(password, salt, iterations);
    const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipherBytes);
    return JSON.parse(new TextDecoder().decode(plainBuf));
  }
  window.HisaabCryptoBackup = { encrypt: encryptBackupPayload, decrypt: decryptBackupPayload };
  function backup() { const time = new Date().toISOString(); const snapshot = { ...state, rows: state.rows.filter(populated), lastBackupAt: time }; download(new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' }), `hisaab-backup-${today()}.json`); state.lastBackupAt = time; save(); updateBackup(); }
  async function encryptedBackup() {
    const pwd = typeof prompt === 'function' ? prompt('پاس ورڈ والا محفوظ بیک اَپ بنانے کے لیے پاس ورڈ درج کریں (کم از کم 4 حروف):') : '';
    if (pwd === null) return;
    if (!pwd || pwd.trim().length < 4) {
      alert('براہ کرم کم از کم 4 حروف کا پاس ورڈ درج کریں۔');
      return;
    }
    try {
      const time = new Date().toISOString();
      const snapshot = { ...state, rows: state.rows.filter(populated), lastBackupAt: time };
      const encrypted = await encryptBackupPayload(snapshot, pwd);
      download(new Blob([JSON.stringify(encrypted, null, 2)], { type: 'application/json' }), `hisaab-encrypted-backup-${today()}.json`);
      state.lastBackupAt = time;
      save();
      updateBackup();
      if ($('backup-status')) $('backup-status').textContent = '✓ پاس ورڈ سے محفوظ انکرپٹڈ بیک اَپ ڈاؤن لوڈ ہو گیا۔';
    } catch {
      alert('انکرپٹڈ بیک اَپ تیار نہیں ہو سکا۔ دوبارہ کوشش کریں۔');
    }
  }
  $('backup').onclick = backup; setInterval(updateBackup, 60000);
  if ($('encrypted-backup-btn')) $('encrypted-backup-btn').onclick = encryptedBackup;
  $('restore').onclick = () => $('file').click();
  $('file').onchange = async e => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      if (file.size > 15000000) throw Error('Large file');
      let parsed = JSON.parse(await file.text());
      if (parsed && parsed.hisaabEncryptedBackup === true) {
        const pwd = typeof prompt === 'function' ? prompt('🔒 یہ پاس ورڈ سے محفوظ بیک اَپ فائل ہے۔ کھولنے کے لیے پاس ورڈ درج کریں:') : '';
        if (pwd === null) return;
        try {
          parsed = await decryptBackupPayload(parsed, pwd);
        } catch {
          alert('پاس ورڈ غلط ہے یا فائل خراب ہے۔ موجودہ ڈیٹا تبدیل نہیں ہوا۔');
          return;
        }
      }
      await restoreBackupData(parsed);
    } catch {
      alert('یہ درست حساب بیک اَپ نہیں ہے۔ موجودہ ڈیٹا تبدیل نہیں ہوا۔');
    } finally {
      e.target.value = '';
    }
  };
  $('export-open').onclick = () => { if (journalController?.isActive()) journalController.exportExcel(); else if (khataController?.isActive()) khataController.exportExcel(); else $('export-dialog').showModal(); }; $('close-export').onclick = () => $('export-dialog').close();

  /* FIX-34: exportExcel corrects currency labels for all-AFN case */
  function exportExcel(all) {
    const rows = all ? state.rows.filter(populated) : selectedRows(); if (!canOutput(rows, !all)) return;
    const start = all ? (Number(state.startSerial) || 1) : activeStartSerial();
    const mixed = new Set(rows.map(r => partyCurrency(r.branch))).size > 1;
    const onlyAfn = rows.length > 0 && rows.every(r => partyCurrency(r.branch) === 'afn');
    const headers = ['نمبر شمار', 'تاریخ', 'ارسال کنندہ', 'موبائیل نمبر', 'وصول کنندہ', 'مقام', 'پارٹی', 'بقایا', 'درہم', mixed ? 'روپیہ (PKR)' : onlyAfn ? 'افغانی (AFN)' : 'روپیہ (PKR)']; if (mixed) headers.push('افغانی (AFN)');
    const num = v => ({ number: String(v) });
    const data = rows.map((r, i) => { const values = [start + i, r.entryDate || state.date, ...fields.map(f => moneyFields.includes(f) ? num(f === 'pkr' && mixed && partyCurrency(r.branch) === 'afn' ? 0n : integerAmount(r[f])) : r[f])]; if (mixed) values.push(num(partyCurrency(r.branch) === 'afn' ? integerAmount(r.pkr) : 0n)); return values; });
    const { sums } = currencyTotals(rows); const tail = ['کل مجموعہ حساب', '', `آرڈرز تعداد: ${rows.length}`, '', '', '', '', ...['balance', 'aed'].map(f => num(rows.reduce((n, r) => n + integerAmount(r[f]), 0n))), num(mixed ? sums.pkr : onlyAfn ? sums.afn : sums.pkr)]; if (mixed) tail.push(num(sums.afn));
    download(window.HisaabExcel.create([headers, ...data, tail]), `hisaab-${all ? 'all' : 'filtered'}-${today()}.xlsx`); $('export-dialog').close();
  }
  $('export-filtered').onclick = () => exportExcel(false); $('export-all').onclick = () => exportExcel(true);

  /* FIX-5 & FIX-6: initMongoWebState properly sets cloudReady and triggers initial save if empty */
  let mongoInitInFlight = false;
  async function initMongoWebState() {
    if (!isWebMode || mongoInitInFlight) return;
    mongoInitInFlight = true;
    try {
      const res = await window.fetch('/api/state', { credentials: 'same-origin' });
      if (res.status === 401) {
        cloudReady = false;
        return;
      }
      if (!res.ok) throw Error('Cloud load failed');
      const data = await res.json();
      if (data.status === 'ok' && data.state) {
        storageRevision = data.revision || 0;
        state = migrate(data.state);
        state.date = today();
        if (state.journal) state.journal.date = today();
        state.partyDateFilters = Object.create(null);
        if ($('all-dates')) $('all-dates').checked = false;
        if ($('date-from')) $('date-from').value = '';
        if ($('date-to')) $('date-to').value = '';
        if ($('date')) $('date').value = state.date;
        window.HisaabState = state;
        cloudReady = true;
        render();
        if (khataController?.render) khataController.render();
        savedStatus();
        document.dispatchEvent(new Event('hisaab:saved'));
      } else if (data.status === 'empty') {
        state = migrate(createEmptyOfficeState());
        state.date = today();
        if (state.journal) state.journal.date = today();
        state.partyDateFilters = Object.create(null);
        if ($('date')) $('date').value = state.date;
        window.HisaabState = state;
        cloudReady = true;
        render();
        if (khataController?.render) khataController.render();
        savedStatus();
        document.dispatchEvent(new Event('hisaab:saved'));
        /* FIX-6: save initial state document to cloud DB */
        pushToMongo({ ...state, rows: [] }, true);
      } else throw Error('Invalid cloud response');
      const help = $('storage-help');
      if (help) help.textContent = 'ڈیٹا براہِ راست کلاؤڈ MongoDB Atlas میں محفوظ ہو رہا ہے۔';
    } catch (e) {
      cloudReady = false;
      const help = $('storage-help');
      if (help) help.textContent = 'کلاؤڈ سے رابطہ نہیں ہو سکا۔ لوکل میموری میں کام جاری ہے۔';
      console.warn('Could not sync MongoDB on startup:', e);
    } finally {
      mongoInitInFlight = false;
    }
  }
  window.addEventListener('hisaab:unlocked', () => {
    if (isWebMode && !cloudReady) initMongoWebState();
  });
  window.addEventListener('hisaab:locked', () => {
    if (!isWebMode) return;
    clearTimeout(mongoSaveTimer);
    pendingMongoSave = null;
    cloudReady = false;
    storageRevision = 0;
    state = migrate(createEmptyOfficeState());
    window.HisaabState = state;
    render();
    if (khataController?.render) khataController.render();
  });
  window.addEventListener('hisaab:workspace-changed', () => {
    if (!isWebMode) return;
    clearTimeout(mongoSaveTimer);
    pendingMongoSave = null;
    cloudReady = false;
    storageRevision = 0;
    state = migrate(createEmptyOfficeState());
    window.HisaabState = state;
    render();
    if (khataController?.render) khataController.render();
    initMongoWebState();
  });

  /* FIX-40: createEmptyOfficeState dynamically computes today's date */
  function createEmptyOfficeState() {
    return { version: 4, title: 'Hisaab Register', date: today(), rows: [], branches: [], journal: { date: today(), rows: [] }, khatas: [], tempLedger: [] };
  }

  render();
  journalController = window.HisaabJournal.mount({ getState: () => state, save, today, exportSheet: (rows, name) => download(window.HisaabExcel.create(rows), name), markDirty: markJournalDirty, markDeleted: markJournalDeleted });
  if (window.HisaabKhata) {
    khataController = window.HisaabKhata.mount({ getState: () => state, save, today, exportSheet: (rows, name) => download(window.HisaabExcel.create(rows), name), download, markAccountDirty: markKhataAccountDirty, markAccountDeleted: markKhataAccountDeleted, markEntryDirty: markKhataEntryDirty, markEntryDeleted: markKhataEntryDeleted });
  }
  if (window.HisaabDashboard) {
    window.HisaabDashboardController = window.HisaabDashboard.mount({
      getState: () => state,
      today,
      openPartyTab: (bVal) => { $('view-register')?.click(); selectPartyTab(bVal); },
      openKhataLedger: (id) => { if (khataController?.setPage) khataController.setPage(true, { screen: 'ledger', id }); else $('view-khata')?.click(); },
      openRegister: () => $('view-register')?.click(),
      openJournal: () => $('view-journal')?.click(),
      openKhata: () => $('view-khata')?.click(),
      openSummary: () => $('summary-open')?.click()
    });
  }
  /* FIX-39: Avoid save() before initMongoWebState in web mode */
  if (!isWebMode) {
    save();
  }
  window.HisaabState = state;
  window.HisaabSave = save;
  if (state.auth && window.HisaabAuth) {
    const currAuth = window.HisaabAuth.getAuth();
    if (!currAuth || currAuth.isDefault) {
      window.HisaabAuth.setAuth(state.auth);
    }
  }
  initDiskPersistence();
  initMongoWebState();
})();

/**
 * CHANGELOG - Refactoring & Bug Fixes:
 * A1: Support decimal money via minor units (BigInt paisa/fils), parseAmount, formatAmount, minorToDecimalString.
 * A2: Capture wasDraft before input mutation in detail, debit, and credit so transition to filled creates next draft.
 * A3: Prevent XSS in directory modal and throughout by replacing innerHTML with safe DOM construction.
 * B1: Removed redundant ensureDraft() call in delete row click handler.
 * B2: Enhanced ensureDraft(khata, { appendNode }) to create and immediately mount draft DOM node when requested.
 * B3: Hardened code uniqueness loop (base-1, base-2) and sanitized codes to [A-Z0-9\-_ ] max 40 chars.
 * B4: Passed fallbackDate to normalizeRow and used when row date is invalid.
 * B5: Highlighted malformed debit/credit values with is-invalid CSS class and injected style tag at mount.
 * B6: Enforced 12 integer digits and 2 decimal digits maximum cap in parseAmount.
 * B7: Added null guard at the beginning of hasData(r).
 * B8: Added uuid() helper with Date.now/Math.random fallback and replaced all crypto.randomUUID() calls.
 * B9: Implemented groupIN fallback for Indian numeral grouping in formatAmount and formatCount.
 * B10: Updated formatAllah regex with \u0648 (waw) boundary to match "واللہ" -> "وﷲ".
 * C1: Enter key in detail textarea jumps focus to next draft row when row is complete, otherwise blurs.
 * C2: Tab key from credit field focuses next draft row and scrolls it into view using scrollIntoView({ block: 'nearest' }).
 * C3: Validated date input in onchange with validDate; reverts to original r.date if invalid.
 * C4: Disabled edit, print, excel, and delete action buttons when no active khata exists.
 * C5: Guarded today() calls with local getToday() helper falling back to current ISO date.
 * C6: Extracted syncNavButtons helper and cleared stale journal-view class when switching views.
 * C7: Added concise JSDoc comments to all core functions.
 * C8: Preserved public API contracts and data shapes across normalize and mount.
 * C9: Maintained Persian/Arabic digit normalization in digits() helper.
 * C10: Pure vanilla JS implementation with zero external dependencies.
 */
(() => {
  'use strict';

  /**
   * Generates a unique identifier with standard fallback.
   * @returns {string}
   */
  const uuid = () => (typeof crypto !== 'undefined' && crypto.randomUUID)
    ? crypto.randomUUID()
    : 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);

  /**
   * Normalizes Persian/Arabic numerals to ASCII 0-9 and separator ٬ to ,.
   * @param {string|number} v
   * @returns {string}
   */
  const digits = v => String(v)
    .replace(/[۰-۹]/g, c => String(c.charCodeAt(0) - 1776))
    .replace(/[٠-٩]/g, c => String(c.charCodeAt(0) - 1632))
    .replace(/٬/g, ',');

  /**
   * Replaces occurrences of Allah with the Arabic ligature U+FDF2 with prefix preservation.
   * @param {string} v
   * @returns {string}
   */
  const formatAllah = v => String(v)
    .replace(/[۰-۹]/g, c => String(c.charCodeAt(0) - 1776))
    .replace(/[٠-٩]/g, c => String(c.charCodeAt(0) - 1632))
    .replace(
      /(^|[\s\u060C\u06D4()\-]|عبد|ء|و|ب)الل[\u0651\u0670]*[ہه](?=$|[\s\u060C\u06D4()\-])/g,
      '$1\uFDF2'
    );

  /**
   * Formats numbers according to the Indian numeral grouping system.
   * @param {string|number} str
   * @returns {string}
   */
  function groupIN(str) {
    const s = String(str);
    if (s.length <= 3) return s;
    const last3 = s.slice(-3);
    const rest = s.slice(0, -3);
    return rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',') + ',' + last3;
  }

  const nfIN = typeof Intl !== 'undefined' && Intl.NumberFormat ? new Intl.NumberFormat('en-IN') : null;
  const parseAmountCache = new Map();

  /**
   * Parses user input string into BigInt minor units (paisa/fils).
   * Enforces up to 12 integer digits and up to 2 decimal digits in minor units.
   * @param {string|number|bigint} v
   * @returns {bigint|null}
   */
  function parseAmount(v) {
    if (v === null || v === undefined || v === '') return null;
    if (typeof v === 'string') {
      const cached = parseAmountCache.get(v);
      if (cached !== undefined) return cached;
    }
    const s = digits(v).trim().replace(/[,\s٬]/g, '');
    if (!s || s.startsWith('-')) {
      if (typeof v === 'string') {
        if (parseAmountCache.size > 4096) parseAmountCache.clear();
        parseAmountCache.set(v, null);
      }
      return null;
    }
    const clean = s.startsWith('+') ? s.slice(1) : s;
    if (!clean) {
      if (typeof v === 'string') parseAmountCache.set(v, null);
      return null;
    }
    const match = clean.match(/^(\d{1,12})(?:\.(\d{0,2}))?$/);
    if (!match) {
      if (typeof v === 'string') {
        if (parseAmountCache.size > 4096) parseAmountCache.clear();
        parseAmountCache.set(v, null);
      }
      return null;
    }
    const intPart = match[1];
    let fracPart = match[2] || '';
    if (fracPart.length === 1) fracPart += '0';
    else if (fracPart.length === 0) fracPart = '00';
    try {
      const res = BigInt(intPart) * 100n + BigInt(fracPart);
      if (typeof v === 'string') {
        if (parseAmountCache.size > 4096) parseAmountCache.clear();
        parseAmountCache.set(v, res);
      }
      return res;
    } catch {
      return null;
    }
  }

  /**
   * Converts BigInt minor units to standard decimal string representation (e.g. "1234.50").
   * @param {bigint|number} bigintMinor
   * @returns {string}
   */
  function minorToDecimalString(bigintMinor) {
    if (bigintMinor === null || bigintMinor === undefined) return '0.00';
    let n;
    try {
      n = typeof bigintMinor === 'bigint' ? bigintMinor : BigInt(bigintMinor);
    } catch {
      return '0.00';
    }
    const isNeg = n < 0n;
    const absN = isNeg ? -n : n;
    const intVal = absN / 100n;
    const fracVal = absN % 100n;
    const fracStr = fracVal < 10n ? '0' + fracVal.toString() : fracVal.toString();
    return (isNeg ? '-' : '') + intVal.toString() + '.' + fracStr;
  }

  /**
   * Formats BigInt minor units to Indian grouping formatted display string.
   * @param {bigint|number} bigintMinor
   * @param {{ withDecimals?: boolean }} [options]
   * @returns {string}
   */
  function formatAmount(bigintMinor, { withDecimals = false } = {}) {
    if (bigintMinor === null || bigintMinor === undefined) return '0';
    let n;
    try {
      n = typeof bigintMinor === 'bigint' ? bigintMinor : BigInt(bigintMinor);
    } catch {
      return '0';
    }
    const isNeg = n < 0n;
    const absN = isNeg ? -n : n;
    const intVal = absN / 100n;
    const fracVal = absN % 100n;
    let intStr;
    try {
      intStr = nfIN ? nfIN.format(intVal) : intVal.toLocaleString('en-IN');
    } catch {
      intStr = groupIN(intVal.toString());
    }
    if (fracVal === 0n && !withDecimals) {
      return (isNeg ? '-' : '') + intStr;
    }
    const fracStr = fracVal < 10n ? '0' + fracVal.toString() : fracVal.toString();
    return (isNeg ? '-' : '') + intStr + '.' + fracStr;
  }

  /**
   * Formats non-money counts and serial numbers.
   * @param {number|string} n
   * @returns {string}
   */
  function formatCount(n) {
    if (n === null || n === undefined) return '0';
    try {
      return nfIN ? nfIN.format(Number(n)) : Number(n).toLocaleString('en-IN');
    } catch {
      return groupIN(String(n));
    }
  }

  /**
   * Checks whether a row contains user data.
   * @param {object} r
   * @returns {boolean}
   */
  const hasData = r => {
    if (!r) return false;
    return [r.detail, r.debit, r.credit].some(v => typeof v === 'string' && v.trim());
  };

  /**
   * Validates ISO date format YYYY-MM-DD.
   * @param {string} s
   * @returns {boolean}
   */
  const validDate = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;

  /**
   * Normalizes an individual ledger row with fallback date and minor unit formatting.
   * @param {object} r
   * @param {string} [fallbackDate]
   * @returns {object|null}
   */
  function normalizeRow(r, fallbackDate) {
    if (!r) return null;
    const id = typeof r.id === 'string' && r.id.length < 100 ? r.id : uuid();
    const date = validDate(r.date) ? r.date
      : (validDate(fallbackDate) ? fallbackDate
      : new Date().toISOString().slice(0, 10));
    const detail = formatAllah(typeof r.detail === 'string' ? r.detail.slice(0, 2000) : '');
    const debit = digits(typeof r.debit === 'string' ? r.debit.slice(0, 40) : '');
    const credit = digits(typeof r.credit === 'string' ? r.credit.slice(0, 40) : '');
    const numD = parseAmount(debit), numC = parseAmount(credit);
    let finalDebit = debit.trim() && numD !== null ? formatAmount(numD) : debit;
    let finalCredit = credit.trim() && numC !== null ? formatAmount(numC) : credit;
    if (finalDebit.trim() && finalCredit.trim()) {
      // Single-sided accounting rule: one row can only hold either debit or credit
      finalCredit = '';
    }
    return {
      id,
      date,
      detail,
      debit: finalDebit,
      credit: finalCredit
    };
  }

  /**
   * Normalizes customer ledger records and ensures unique codes.
   * @param {Array} khatas
   * @param {string} [fallbackDate]
   * @returns {Array}
   */
  function normalize(khatas, fallbackDate) {
    if (!Array.isArray(khatas)) return [];
    const usedIds = new Set();
    const usedCodes = new Set();
    return khatas.map((k, i) => {
      if (!k || typeof k !== 'object') return null;
      let id = typeof k.id === 'string' && k.id.trim() && k.id.length < 100 ? k.id.trim() : uuid();
      if (usedIds.has(id)) {
        id = uuid();
      }
      usedIds.add(id);

      const codeYear = (typeof fallbackDate === 'string' && /^\d{4}/.test(fallbackDate))
        ? fallbackDate.slice(0, 4)
        : String(new Date().getFullYear());
      let rawCode = typeof k.code === 'string' ? k.code.trim().toUpperCase() : '';
      rawCode = rawCode.replace(/[^A-Z0-9\-_ ]/g, '').slice(0, 40);
      let code = rawCode;
      if (!code || (code === 'KH-1001' && k.name === 'پہلا گاہک')) {
        code = `${codeYear}-${String(i + 1).padStart(3, '0')}`;
      } else if (/^\d{1,4}$/.test(code)) {
        code = `${codeYear}-${String(parseInt(code, 10)).padStart(3, '0')}`;
      }
      const base = code;
      let n = 1;
      while (usedCodes.has(code.toUpperCase())) {
        code = `${base}-${n++}`;
      }
      usedCodes.add(code.toUpperCase());
      const name = typeof k.name === 'string' ? k.name.trim().slice(0, 300) : 'نامعلوم گاہک';
      const mobile = typeof k.mobile === 'string' ? digits(k.mobile.trim().slice(0, 40)) : '';
      const address = typeof k.address === 'string' ? k.address.trim().slice(0, 300) : '';
      const currency = k.currency === 'aed' ? 'aed' : 'pkr';
      const creditLimit = typeof k.creditLimit === 'string' ? digits(k.creditLimit.trim()).slice(0, 40) : '';
      const openingBalance = typeof k.openingBalance === 'string' ? digits(k.openingBalance.trim()).slice(0, 40) : '';
      const openingType = k.openingType === 'credit' ? 'credit' : 'debit';
      const openingDate = typeof k.openingDate === 'string' && validDate(k.openingDate) ? k.openingDate : '';
      const rows = Array.isArray(k.rows)
        ? k.rows.map(r => normalizeRow(r, fallbackDate)).filter(Boolean).filter(hasData)
        : [];
      const out = { id, code, name, mobile, address, currency, rows };
      if (creditLimit) out.creditLimit = creditLimit;
      if (openingBalance) {
        out.openingBalance = openingBalance;
        out.openingType = openingType;
        if (openingDate) out.openingDate = openingDate;
      }
      return out;
    }).filter(Boolean);
  }

  /**
   * Mounts the Khata controller and binds DOM interactions.
   * @param {object} options
   * @returns {object}
   */
  function mount({ getState, save, today, exportSheet, download, markAccountDirty, markAccountDeleted, markEntryDirty, markEntryDeleted }) {
    const $ = id => document.getElementById(id);
    const getToday = () => (typeof today === 'function' ? today() : new Date().toISOString().slice(0, 10));

    function formatDisplayDate(dateStr) {
      if (!dateStr || typeof dateStr !== 'string') return '';
      const parts = dateStr.trim().split(/[-/]/);
      if (parts.length === 3) {
        if (parts[0].length === 4) {
          return `${parts[2].padStart(2, '0')}-${parts[1].padStart(2, '0')}-${parts[0]}`;
        }
        if (parts[2].length === 4) {
          return `${parts[0].padStart(2, '0')}-${parts[1].padStart(2, '0')}-${parts[2]}`;
        }
      }
      return dateStr;
    }

    // Invalid input styling is defined in khata.css (CSP-compliant, zero inline <style>)

    let activeKhataId = (() => {
      try { return localStorage.getItem('hisaab-active-khata-id') || null; } catch (_) { return null; }
    })();
    const rowNodes = new Map();

    let dateFilterFrom = '';
    let dateFilterTo = '';

    function isRowInDateRange(rowDate, fromDate, toDate) {
      if (!fromDate && !toDate) return true;
      if (!rowDate) return false;
      const f = fromDate || toDate;
      const t = toDate || fromDate;
      const min = f <= t ? f : t;
      const max = f <= t ? t : f;
      return rowDate >= min && rowDate <= max;
    }

    function getFilterPeriodText() {
      const f = dateFilterFrom;
      const t = dateFilterTo;
      if (!f && !t) return 'مکمل کھاتہ ریکارڈ';
      const min = (f && t) ? (f <= t ? f : t) : (f || t);
      const max = (f && t) ? (f <= t ? t : f) : (f || t);
      if (min === max) {
        return `تاریخ: ${formatDisplayDate(min)}`;
      }
      return `دورانیہ: ${formatDisplayDate(min)} تا ${formatDisplayDate(max)}`;
    }

    function setDateFilter(from, to) {
      dateFilterFrom = from ? from.trim() : '';
      dateFilterTo = to ? to.trim() : '';
      const fEl = $('khata-filter-from');
      const tEl = $('khata-filter-to');
      if (fEl && fEl.value !== dateFilterFrom) fEl.value = dateFilterFrom;
      if (tEl && tEl.value !== dateFilterTo) tEl.value = dateFilterTo;
      recalculate(getActiveKhata());
    }

    let directoryFilter = 'all'; // 'all' | 'receivables' | 'payables' | 'overdue' | 'temp'
    let tempStatusFilter = 'pending'; // 'pending' | 'settled' | 'all'
    let tempTypeFilter = 'all'; // 'all' | 'receivable' | 'payable'
    let editingTempPaymentId = null;
    const editingKhataRowIds = new Set();
    let entryTypeFilter = 'all'; // 'all' | 'banam' | 'jama'
    let entrySearchQuery = '';
    let lastFocusedDetailInput = null;
    let khataFontSize = (() => {
      try {
        const saved = Number.parseInt(localStorage.getItem('hisaab-khata-font') || '', 10);
        return Number.isInteger(saved) ? Math.max(10, Math.min(22, saved)) : 15;
      } catch { return 15; }
    })();
    function applyKhataFont() {
      document.documentElement.style.setProperty('--khata-font', khataFontSize + 'px');
      const out = $('khata-font-size');
      if (out) out.textContent = String(khataFontSize);
      const dec = $('khata-font-smaller');
      const inc = $('khata-font-larger');
      if (dec) dec.disabled = khataFontSize <= 10;
      if (inc) inc.disabled = khataFontSize >= 22;
    }
    function makeKhataIconSvg(type) {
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
      const paths = type === 'edit'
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
    function syncKhataRowLock(tr, r) {
      const populated = hasData(r);
      const isEditing = !populated || editingKhataRowIds.has(r.id);
      tr.classList.toggle('is-row-locked', !isEditing);
      tr.classList.toggle('is-row-editing', populated && isEditing);
      const els = tr._els;
      if (els) {
        if (els.dateInput) els.dateInput.disabled = !isEditing;
        if (els.detailInput) els.detailInput.readOnly = !isEditing;
        if (els.banamInput) els.banamInput.readOnly = !isEditing;
        if (els.jamaInput) els.jamaInput.readOnly = !isEditing;
        if (els.editBtn) {
          els.editBtn.hidden = !populated;
          els.editBtn.replaceChildren(makeKhataIconSvg(isEditing ? 'save' : 'edit'));
          els.editBtn.classList.toggle('is-editing', isEditing);
          els.editBtn.title = isEditing ? 'تبدیلیاں محفوظ کر کے قطار لاک کریں' : 'اس انٹری میں ترمیم کریں';
        }
        if (els.delBtn) els.delBtn.hidden = !populated;
      }
    }
    function sendWhatsAppReminder(khata, evalOverride = null) {
      if (!khata) return;
      const ev = evalOverride || evaluateKhataCached(khata);
      let totD = 0n, totC = 0n;
      for (const r of (khata.rows || [])) {
        if (!hasData(r)) continue;
        totD += parseAmount(r.debit) || 0n;
        totC += parseAmount(r.credit) || 0n;
      }
      const bal = ev.running;
      const absBal = bal < 0n ? -bal : bal;
      const side = bal > 0n ? 'بنام (قابلِ وصول)' : bal < 0n ? 'جمع (واجب الادا)' : 'حساب برابر ✓';
      const msg = [
        `السلام علیکم ${khata.name}،`,
        `تاریخ: ${formatDisplayDate(getToday())}`,
        `آپ کے کھاتے (${khata.code}) کا تازہ حساب:`,
        `کل بنام: ${formatAmount(totD, { withDecimals: ev.hasDec })}`,
        `کل جمع: ${formatAmount(totC, { withDecimals: ev.hasDec })}`,
        `موجودہ بقایا: ${formatAmount(absBal, { withDecimals: ev.hasDec })} — ${side}`,
        bal > 0n ? 'برائے مہربانی جلد تصفیہ فرمائیں۔ شکریہ!' : 'شکریہ!'
      ].join('\n');

      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          navigator.clipboard.writeText(msg).catch(() => {});
        }
      } catch (_) {}

      const rawPhone = digits(khata.mobile || '').replace(/[^\d]/g, '');
      if (rawPhone.length >= 9) {
        const waPhone = rawPhone.startsWith('0') && rawPhone.length === 11 ? '92' + rawPhone.slice(1) : rawPhone;
        if (window.electronAPI && typeof window.electronAPI.openWhatsApp === 'function') {
          window.electronAPI.openWhatsApp(waPhone, msg);
        } else {
          const url = `https://wa.me/${waPhone}?text=${encodeURIComponent(msg)}`;
          window.open(url, '_blank', 'noopener,noreferrer');
        }
      } else {
        alert('بقایا یاددہانی پیغام کاپی ہو گیا ہے (اس گاہک کا موبائیل نمبر درج نہیں، آپ WhatsApp میں پیسٹ کر سکتے ہیں)۔');
      }
    }
    let directorySort = (() => {
      try { return localStorage.getItem('hisaab-khata-sort') || 'default'; } catch (_) { return 'default'; }
    })();

    function computeDaysOld(lastDateStr, todayStr) {
      if (!lastDateStr || !todayStr || !validDate(lastDateStr) || !validDate(todayStr)) return 0;
      const diffMs = Date.parse(todayStr + 'T00:00:00Z') - Date.parse(lastDateStr + 'T00:00:00Z');
      const days = Math.floor(diffMs / 86400000);
      return days > 0 ? days : 0;
    }

    function setDirectoryFilter(filter) {
      directoryFilter = filter || 'all';
      const tabs = [
        { id: 'tab-khata-all', val: 'all' },
        { id: 'tab-khata-receivables', val: 'receivables' },
        { id: 'tab-khata-payables', val: 'payables' },
        { id: 'tab-khata-overdue', val: 'overdue' },
        { id: 'tab-khata-temp', val: 'temp' }
      ];
      tabs.forEach(t => {
        const el = $(t.id);
        if (el) {
          const isActive = t.val === directoryFilter;
          el.classList.toggle('active', isActive);
          el.setAttribute('aria-selected', String(isActive));
        }
      });
      renderDirectory();
    }

    const getKhatas = () => {
      const state = getState();
      if (!Array.isArray(state.khatas)) state.khatas = [];
      return state.khatas;
    };

    function selectKhata(id) {
      if (activeKhataId !== id) {
        dateFilterFrom = '';
        dateFilterTo = '';
        const fEl = $('khata-filter-from');
        const tEl = $('khata-filter-to');
        if (fEl) fEl.value = '';
        if (tEl) tEl.value = '';
      }
      activeKhataId = id || null;
      try {
        if (activeKhataId) localStorage.setItem('hisaab-active-khata-id', activeKhataId);
        else localStorage.removeItem('hisaab-active-khata-id');
      } catch (_) {}
    }

    function getActiveKhata() {
      const list = getKhatas();
      let found = list.find(k => k.id === activeKhataId);
      if (!found) {
        found = list[0] || null;
        selectKhata(found?.id);
      }
      return found;
    }

    function nextKhataCode() {
      const year = getToday().slice(0, 4) || String(new Date().getFullYear());
      const list = getKhatas();
      let maxNum = 0;
      const yearRe = new RegExp(`^${year}-(\\d+)$`);
      for (const k of list) {
        if (!k) continue;
        const raw = String(k.code || '').trim();
        const ym = raw.match(yearRe);
        if (ym) {
          const num = parseInt(ym[1], 10);
          if (num > maxNum) maxNum = num;
        } else if (/^\d{1,4}$/.test(raw)) {
          const num = parseInt(raw, 10);
          if (num > maxNum) maxNum = num;
        }
      }
      return `${year}-${String(maxNum + 1).padStart(3, '0')}`;
    }

    function ensureDraft(khata, { appendNode = false } = {}) {
      if (!khata || !Array.isArray(khata.rows)) return null;
      let draft = khata.rows.find(r => !hasData(r));
      let isNew = false;
      if (!draft) {
        draft = { id: uuid(), date: getToday(), detail: '', debit: '', credit: '' };
        khata.rows.push(draft);
        isNew = true;
      }
      if (appendNode && (!rowNodes.has(draft.id) || isNew)) {
        addRowNode(draft, khata);
      }
      return draft;
    }

    function getOpeningInfo(k) {
      if (!k || !k.openingBalance) return { signed: 0n, abs: 0n, hasDec: false, date: '' };
      const ob = parseAmount(k.openingBalance);
      if (ob === null || ob === 0n) return { signed: 0n, abs: 0n, hasDec: false, date: k.openingDate || '' };
      const abs = ob < 0n ? -ob : ob;
      const signed = k.openingType === 'credit' ? -abs : abs;
      return { signed, abs, hasDec: abs % 100n !== 0n, date: k.openingDate || '' };
    }

    /**
     * Recalculates ledger totals, running balances, and input validations.
     * @param {object} khata
     */
    function recalculate(khata) {
      if (!khata) return;
      const openInfo = getOpeningInfo(khata);
      let running = openInfo.signed;
      let totDebit = 0n;
      let totCredit = 0n;
      let serial = 1;

      const f = dateFilterFrom;
      const t = dateFilterTo;
      const hasFilter = Boolean(f || t);
      const minDate = (f && t) ? (f <= t ? f : t) : (f || t);
      const maxDate = (f && t) ? (f <= t ? t : f) : (f || t);

      // Base opening balance (+ prior rows when date filter is active)
      let sabqaAmount = openInfo.signed;
      let sabqaHasDec = openInfo.hasDec;
      if (hasFilter) {
        for (const r of khata.rows) {
          if (hasData(r) && r.date && r.date < minDate) {
            const nd = parseAmount(r.debit);
            const nc = parseAmount(r.credit);
            if (nd !== null) {
              sabqaAmount += nd;
              if (nd % 100n !== 0n) sabqaHasDec = true;
            }
            if (nc !== null) {
              sabqaAmount -= nc;
              if (nc % 100n !== 0n) sabqaHasDec = true;
            }
          }
        }
        running = sabqaAmount;
      }

      const hasDecimals = khata.rows.some(r => {
        const nd = parseAmount(r.debit);
        const nc = parseAmount(r.credit);
        return (nd !== null && nd % 100n !== 0n) || (nc !== null && nc % 100n !== 0n);
      });

      for (const r of khata.rows) {
        const tr = rowNodes.get(r.id);
        const isDraft = !hasData(r);
        const dStr = typeof r.debit === 'string' ? r.debit.trim() : '';
        const cStr = typeof r.credit === 'string' ? r.credit.trim() : '';
        const numD = parseAmount(dStr);
        const numC = parseAmount(cStr);

        // Check if row falls in date filter, type filter, and entry search query
        const inFilter = !hasFilter || (hasData(r) && r.date && r.date >= minDate && r.date <= maxDate);
        const matchesType = isDraft || entryTypeFilter === 'all'
          || (entryTypeFilter === 'banam' && numD !== null && numD > 0n)
          || (entryTypeFilter === 'jama' && numC !== null && numC > 0n);
        const matchesSearch = isDraft || !entrySearchQuery
          || (r.detail || '').toLowerCase().includes(entrySearchQuery)
          || dStr.toLowerCase().includes(entrySearchQuery)
          || cStr.toLowerCase().includes(entrySearchQuery)
          || (r.date || '').includes(entrySearchQuery);
        const isRowVisible = isDraft ? true : (inFilter && matchesType && matchesSearch);

        if (tr) {
          const els = tr._els;
          tr.hidden = !isRowVisible;
          tr.classList.toggle('khata-draft', isDraft);
          const sCell = els ? els.sCell : tr.querySelector('.td-serial');
          if (sCell) sCell.textContent = isDraft ? '＋' : (isRowVisible ? formatCount(serial++) : '—');

          const banamInput = els ? els.banamInput : tr.querySelector('td:nth-child(4) input');
          const jamaInput = els ? els.jamaInput : tr.querySelector('td:nth-child(5) input');

          if (dStr) {
            if (numD === null) banamInput?.classList.add('is-invalid');
            else banamInput?.classList.remove('is-invalid');
          } else {
            banamInput?.classList.remove('is-invalid');
          }

          if (cStr) {
            if (numC === null) jamaInput?.classList.add('is-invalid');
            else jamaInput?.classList.remove('is-invalid');
          } else {
            jamaInput?.classList.remove('is-invalid');
          }
        }

        if (!isDraft) {
          const dVal = numD !== null ? numD : 0n;
          const cVal = numC !== null ? numC : 0n;

          if (inFilter) {
            totDebit += dVal;
            totCredit += cVal;
            running += (dVal - cVal);
          } else if (!hasFilter) {
            totDebit += dVal;
            totCredit += cVal;
            running += (dVal - cVal);
          }

          if (tr) {
            const els = tr._els;
            const bCell = els ? els.bCell : tr.querySelector('.td-baqaya');
            if (bCell) {
              const absVal = running < 0n ? -running : running;
              const formattedAbs = formatAmount(absVal, { withDecimals: hasDecimals });
              const isBanam = running > 0n;
              const isJama = running < 0n;
              const tagText = isBanam ? 'بنام (لینا ہے)' : isJama ? 'جمع (دینا ہے)' : 'برابر ✓';
              const sideText = isBanam ? 'بنام' : isJama ? 'جمع' : 'برابر';

              bCell.classList.toggle('is-banam', isBanam);
              bCell.classList.toggle('is-jama', isJama);

              let numSpan = bCell._numSpan || bCell.querySelector('.khata-screen-bal');
              let tag = bCell._tag || bCell.querySelector('.khata-screen-bal-tag');
              let amtSpan = bCell._amtSpan || bCell.querySelector('.khata-bal-amount');
              let sideSpan = bCell._sideSpan || bCell.querySelector('.khata-bal-side');

              if (!numSpan || !tag || !amtSpan || !sideSpan) {
                bCell.replaceChildren();
                numSpan = document.createElement('span');
                numSpan.className = 'khata-screen-bal eng-num';
                tag = document.createElement('span');
                tag.className = 'bal-tag khata-screen-bal-tag';
                const printBal = document.createElement('span');
                printBal.className = 'khata-print-val khata-print-bal';
                amtSpan = document.createElement('span');
                amtSpan.className = 'khata-bal-amount eng-num';
                sideSpan = document.createElement('span');
                sideSpan.className = 'khata-bal-side';
                printBal.append(amtSpan, sideSpan);
                bCell.append(numSpan, tag, printBal);
                bCell._numSpan = numSpan;
                bCell._tag = tag;
                bCell._amtSpan = amtSpan;
                bCell._sideSpan = sideSpan;
              }

              if (numSpan.textContent !== formattedAbs) numSpan.textContent = formattedAbs;
              if (tag.textContent !== tagText) tag.textContent = tagText;
              if (amtSpan.textContent !== formattedAbs) amtSpan.textContent = formattedAbs;
              if (sideSpan.textContent !== sideText) sideSpan.textContent = sideText;
              tr._baqayaDisplay = formattedAbs + ' ' + tagText;
            }

            // Sync static print text for other cells
            const pvDate = els ? els.pvDate : tr.querySelector('.td-date .khata-print-val');
            const pvDetail = els ? els.pvDetail : tr.querySelector('.td-detail .khata-print-val');
            const pvBanam = els ? els.pvBanam : tr.querySelector('.td-banam .khata-print-val');
            const pvJama = els ? els.pvJama : tr.querySelector('.td-jama .khata-print-val');
            if (pvDate) pvDate.textContent = r.date || '';
            if (pvDetail) pvDetail.textContent = r.detail || '';
            if (pvBanam) pvBanam.textContent = r.debit || '';
            if (pvJama) pvJama.textContent = r.credit || '';
          }
        } else if (tr) {
          const bCell = tr._els ? tr._els.bCell : tr.querySelector('.td-baqaya');
          if (bCell) {
            bCell.classList.remove('is-jama', 'is-banam');
            bCell.replaceChildren();
            bCell._numSpan = bCell._tag = bCell._amtSpan = bCell._sideSpan = null;
          }
        }
      }

      // Update Filter Badge
      const filterBadge = $('khata-filter-badge');
      if (filterBadge) {
        if (hasFilter) {
          filterBadge.hidden = false;
          filterBadge.textContent = `${serial - 1} اندراجات (فلٹر لاگو)`;
        } else {
          filterBadge.hidden = true;
        }
      }

      // Update Header Stats
      const statBanam = $('khata-total-banam');
      const statJama = $('khata-total-jama');
      const statBal = $('khata-net-balance');
      const statBalBox = $('khata-stat-balance-box');
      const statBalStatus = $('khata-balance-status');

      if (statBanam) statBanam.textContent = formatAmount(totDebit, { withDecimals: hasDecimals });
      if (statJama) statJama.textContent = formatAmount(totCredit, { withDecimals: hasDecimals });

      const netAbs = running < 0n ? -running : running;
      if (statBal) statBal.textContent = formatAmount(netAbs, { withDecimals: hasDecimals });

      if (statBalBox && statBalStatus) {
        statBalBox.classList.remove('is-jama', 'is-banam');
        if (running > 0n) {
          statBalBox.classList.add('is-banam');
          statBalStatus.textContent = 'بنام (لینا ہے)';
        } else if (running < 0n) {
          statBalBox.classList.add('is-jama');
          statBalStatus.textContent = 'جمع (دینا ہے / پیشگی)';
        } else {
          statBalStatus.textContent = 'حساب برابر ✓';
        }
      }

      // Update Credit Limit Alert Badge
      const limitBadge = $('khata-credit-limit-badge');
      if (limitBadge) {
        const limitVal = parseAmount(khata.creditLimit || '');
        if (limitVal !== null && limitVal > 0n && running > limitVal) {
          limitBadge.hidden = false;
          limitBadge.textContent = `⚠️ ادھار حد سے زائد (حد: ${formatAmount(limitVal)})`;
        } else {
          limitBadge.hidden = true;
          limitBadge.textContent = '';
        }
      }

      // Update Table Footer
      const tfootBanam = $('khata-foot-banam');
      const tfootJama = $('khata-foot-jama');
      const tfootBaqaya = $('khata-foot-baqaya');
      if (tfootBanam) tfootBanam.textContent = formatAmount(totDebit, { withDecimals: hasDecimals });
      if (tfootJama) tfootJama.textContent = formatAmount(totCredit, { withDecimals: hasDecimals });
      if (tfootBaqaya) {
        tfootBaqaya.replaceChildren();
        tfootBaqaya.classList.toggle('is-banam', running > 0n);
        tfootBaqaya.classList.toggle('is-jama', running < 0n);
        const wrapSpan = document.createElement('span');
        wrapSpan.className = 'khata-bal-wrap';

        const footAmtSpan = document.createElement('span');
        footAmtSpan.className = 'khata-bal-amount eng-num';
        footAmtSpan.textContent = formatAmount(netAbs, { withDecimals: hasDecimals });

        const footSideSpan = document.createElement('span');
        footSideSpan.className = 'khata-bal-side';
        footSideSpan.textContent = running > 0n ? 'بنام' : running < 0n ? 'جمع' : 'برابر';

        wrapSpan.append(footAmtSpan, footSideSpan);
        tfootBaqaya.append(wrapSpan);
      }

      // Update print dossier period & summary snapshots
      const periodEl = $('khata-print-period');
      if (periodEl) periodEl.textContent = getFilterPeriodText();

      const sumSabqaEl = $('khata-print-sum-sabqa');
      const sumBanamEl = $('khata-print-sum-banam');
      const sumJamaEl = $('khata-print-sum-jama');
      const sumBalEl = $('khata-print-sum-balance');
      const sumStatEl = $('khata-print-sum-status');

      let openingSigned = hasFilter ? sabqaAmount : openInfo.signed;
      let openingDateText = hasFilter && minDate
        ? formatDisplayDate(minDate)
        : (openInfo.date ? formatDisplayDate(openInfo.date) : '—');

      if (!hasFilter && khata) {
        if (openingSigned === 0n && Array.isArray(khata.rows)) {
          const firstRow = khata.rows.find(r => r && hasData(r) && r.detail && (/سابقہ|ابتدائی|opening/i.test(r.detail)));
          if (firstRow) {
            if (firstRow.date) openingDateText = formatDisplayDate(firstRow.date);
            const nd = parseAmount(firstRow.debit);
            const nc = parseAmount(firstRow.credit);
            if (nd !== null && nd > 0n) {
              openingSigned = nd;
              sabqaAmount = nd;
              if (nd % 100n !== 0n) sabqaHasDec = true;
            } else if (nc !== null && nc > 0n) {
              openingSigned = -nc;
              sabqaAmount = nc;
              if (nc % 100n !== 0n) sabqaHasDec = true;
            }
          }
        }
      }

      // Update non-editable Opening Balance first row in Khata table
      const openDateEl = $('khata-opening-date');
      const openBalEl = $('khata-opening-baqaya');
      if (openDateEl) openDateEl.textContent = '';
      if (openBalEl) {
        const openAbs = openingSigned < 0n ? -openingSigned : openingSigned;
        const openFmt = formatAmount(openAbs, { withDecimals: sabqaHasDec || hasDecimals });
        const openIsBanam = openingSigned > 0n;
        const openIsJama = openingSigned < 0n;
        const openTagText = openIsBanam ? 'بنام (لینا ہے)' : openIsJama ? 'جمع (دینا ہے)' : 'برابر ✓';
        const openSideText = openIsBanam ? 'بنام' : openIsJama ? 'جمع' : 'برابر';

        openBalEl.classList.toggle('is-banam', openIsBanam);
        openBalEl.classList.toggle('is-jama', openIsJama);
        openBalEl.replaceChildren();

        const numSpan = document.createElement('span');
        numSpan.className = 'khata-screen-bal eng-num';
        numSpan.textContent = openFmt;

        const tagSpan = document.createElement('span');
        tagSpan.className = 'bal-tag khata-screen-bal-tag';
        tagSpan.textContent = openTagText;

        const printBal = document.createElement('span');
        printBal.className = 'khata-print-val khata-print-bal';
        const amtSpan = document.createElement('span');
        amtSpan.className = 'khata-bal-amount eng-num';
        amtSpan.textContent = openFmt;
        const sideSpan = document.createElement('span');
        sideSpan.className = 'khata-bal-side';
        sideSpan.textContent = openSideText;
        printBal.append(amtSpan, sideSpan);

        openBalEl.append(numSpan, tagSpan, printBal);
      }

      if (sumSabqaEl) {
        const absSabqa = sabqaAmount < 0n ? -sabqaAmount : sabqaAmount;
        const sideSuffix = hasFilter && sabqaAmount !== 0n ? (sabqaAmount > 0n ? ' (بنام)' : ' (جمع)') : '';
        sumSabqaEl.textContent = `${formatAmount(absSabqa, { withDecimals: sabqaHasDec || hasDecimals })}${sideSuffix}`;
      }
      if (sumBanamEl) sumBanamEl.textContent = formatAmount(totDebit, { withDecimals: hasDecimals });
      if (sumJamaEl) sumJamaEl.textContent = formatAmount(totCredit, { withDecimals: hasDecimals });
      if (sumBalEl) sumBalEl.textContent = formatAmount(netAbs, { withDecimals: hasDecimals });
      if (sumStatEl) {
        if (running > 0n) {
          sumStatEl.textContent = 'خالص بقایا (بنام - قابلِ وصول / لینا ہے)';
        } else if (running < 0n) {
          sumStatEl.textContent = 'خالص بقایا (جمع - واجب الادا / دینا ہے)';
        } else {
          sumStatEl.textContent = 'خالص بقایا (حساب برابر ✓)';
        }
      }
    }

    /**
     * Constructs and appends a single row element into the ledger table.
     * @param {object} r
     * @param {object} khata
     * @param {HTMLElement|DocumentFragment} [container]
     */
    function addRowNode(r, khata, container = null) {
      if (rowNodes.has(r.id)) return;
      const tr = document.createElement('tr');
      tr.dataset.id = r.id;
      tr.classList.toggle('khata-draft', !hasData(r));
      rowNodes.set(r.id, tr);

      // 1. Serial
      const tdSerial = document.createElement('td');
      tdSerial.className = 'td-serial';
      if (!hasData(r)) tdSerial.textContent = '＋';
      tr.append(tdSerial);

      // 2. Date
      const tdDate = document.createElement('td');
      tdDate.className = 'td-date';
      const inDate = document.createElement('input');
      inDate.type = 'date';
      inDate.className = 'date-input';
      inDate.value = r.date || getToday();
      const printDate = document.createElement('span');
      printDate.className = 'khata-print-val eng-num';
      printDate.textContent = formatDisplayDate(inDate.value);
      inDate.onchange = () => {
        if (validDate(inDate.value)) {
          r.date = inDate.value;
        } else {
          inDate.value = r.date || getToday();
        }
        printDate.textContent = formatDisplayDate(inDate.value);
        markEntryDirty?.(khata.id, r);
        save(true, true);
      };
      tdDate.append(inDate, printDate);
      tr.append(tdDate);

      // 3. Detail
      const tdDetail = document.createElement('td');
      tdDetail.className = 'td-detail';
      const inDetail = document.createElement('textarea');
      inDetail.value = r.detail || '';
      inDetail.placeholder = 'تفصیل / سامان / ادائیگی...';
      inDetail.rows = 1;
      const printDetail = document.createElement('span');
      printDetail.className = 'khata-print-val khata-print-detail';
      printDetail.textContent = inDetail.value;
      inDetail.onfocus = () => {
        if (!inDetail.readOnly) lastFocusedDetailInput = inDetail;
      };
      inDetail.oninput = () => {
        if (inDetail.readOnly) return;
        const formattedVal = formatAllah(inDetail.value);
        if (formattedVal !== inDetail.value) inDetail.value = formattedVal;
        printDetail.textContent = inDetail.value;
        const wasDraft = !hasData(r);
        r.detail = inDetail.value;
        const nowDraft = !hasData(r);
        if (wasDraft && !nowDraft) {
          editingKhataRowIds.add(r.id);
          syncKhataRowLock(tr, r);
          ensureDraft(khata, { appendNode: true });
        }
        if (wasDraft !== nowDraft || /سابقہ|opening/i.test(r.detail)) {
          recalculate(khata);
        }
        markEntryDirty?.(khata.id, r);
        save(false, true);
      };
      inDetail.onblur = () => {
        markEntryDirty?.(khata.id, r);
        save(true, true);
      };
      const finishAndJumpNext = () => {
        if (inBanam.value.trim()) {
          const val = parseAmount(inBanam.value.trim());
          if (val !== null) {
            inBanam.value = formatAmount(val);
            r.debit = inBanam.value;
            printBanam.textContent = r.debit;
          }
        }
        if (inJama.value.trim()) {
          const val = parseAmount(inJama.value.trim());
          if (val !== null) {
            inJama.value = formatAmount(val);
            r.credit = inJama.value;
            printJama.textContent = r.credit;
          }
        }
        if (hasData(r)) {
          editingKhataRowIds.delete(r.id);
          syncKhataRowLock(tr, r);
          recalculate(khata);
          markEntryDirty?.(khata.id, r);
          save(true, true);
        }
        const next = ensureDraft(khata, { appendNode: true });
        if (next) {
          const nextNode = rowNodes.get(next.id);
          if (nextNode) {
            nextNode.scrollIntoView({ block: 'nearest' });
            const nextDetail = nextNode._els?.detailInput || nextNode.querySelector('textarea');
            nextDetail?.focus();
          }
        }
      };

      inDate.onkeydown = e => {
        if (e.key === 'Enter' && !inDate.disabled) {
          e.preventDefault();
          inDetail.focus();
        }
      };

      inDetail.onkeydown = e => {
        if (e.isComposing || inDetail.readOnly) return;
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          const hasAmt = Boolean((r.debit && r.debit.trim()) || (r.credit && r.credit.trim()));
          if (hasAmt && r.detail.trim()) {
            finishAndJumpNext();
          } else {
            inBanam.focus();
            inBanam.select?.();
          }
        }
      };
      tdDetail.append(inDetail, printDetail);
      tr.append(tdDetail);

      // 4. Banam (Debit)
      const tdBanam = document.createElement('td');
      tdBanam.className = 'td-banam';
      const inBanam = document.createElement('input');
      inBanam.type = 'text';
      inBanam.inputMode = 'numeric';
      inBanam.className = 'amount eng-num';
      inBanam.value = r.debit || '';
      inBanam.placeholder = '0.00';
      const printBanam = document.createElement('span');
      printBanam.className = 'khata-print-val eng-num';
      printBanam.textContent = r.debit || '';
      inBanam.oninput = () => {
        if (inBanam.readOnly) return;
        inBanam.value = digits(inBanam.value);
        const wasDraft = !hasData(r);
        r.debit = inBanam.value;
        printBanam.textContent = r.debit || '';
        if (r.debit.trim() && r.credit.trim()) {
          r.credit = '';
          inJama.value = '';
          printJama.textContent = '';
        }
        if (wasDraft && hasData(r)) {
          editingKhataRowIds.add(r.id);
          syncKhataRowLock(tr, r);
          ensureDraft(khata, { appendNode: true });
        }
        recalculate(khata);
        markEntryDirty?.(khata.id, r);
        save(false, true);
      };
      inBanam.onblur = () => {
        const raw = inBanam.value.trim();
        if (!raw) {
          r.debit = '';
          inBanam.value = '';
          printBanam.textContent = '';
          inBanam.classList.remove('is-invalid');
          recalculate(khata);
          markEntryDirty?.(khata.id, r);
          save(true, true);
          return;
        }
        const val = parseAmount(raw);
        if (val !== null) {
          inBanam.value = formatAmount(val);
          r.debit = inBanam.value;
          r.credit = '';
          inJama.value = '';
          printBanam.textContent = r.debit;
          printJama.textContent = '';
          inBanam.classList.remove('is-invalid');
          recalculate(khata);
          markEntryDirty?.(khata.id, r);
          save(true, true);
        } else {
          inBanam.classList.remove('is-invalid');
          inBanam.value = '';
          printBanam.textContent = '';
          r.debit = '';
          recalculate(khata);
          markEntryDirty?.(khata.id, r);
          save(true, true);
        }
      };
      inBanam.onkeydown = e => {
        if (e.isComposing || inBanam.readOnly) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          if (inBanam.value.trim()) {
            finishAndJumpNext();
          } else {
            inJama.focus();
            inJama.select?.();
          }
        }
      };
      tdBanam.append(inBanam, printBanam);
      tr.append(tdBanam);

      // 5. Jama (Credit)
      const tdJama = document.createElement('td');
      tdJama.className = 'td-jama';
      const inJama = document.createElement('input');
      inJama.type = 'text';
      inJama.inputMode = 'numeric';
      inJama.className = 'amount eng-num';
      inJama.value = r.credit || '';
      inJama.placeholder = '0.00';
      const printJama = document.createElement('span');
      printJama.className = 'khata-print-val eng-num';
      printJama.textContent = r.credit || '';
      inJama.oninput = () => {
        if (inJama.readOnly) return;
        inJama.value = digits(inJama.value);
        const wasDraft = !hasData(r);
        r.credit = inJama.value;
        printJama.textContent = r.credit || '';
        if (r.credit.trim() && r.debit.trim()) {
          r.debit = '';
          inBanam.value = '';
          printBanam.textContent = '';
        }
        if (wasDraft && hasData(r)) {
          editingKhataRowIds.add(r.id);
          syncKhataRowLock(tr, r);
          ensureDraft(khata, { appendNode: true });
        }
        recalculate(khata);
        markEntryDirty?.(khata.id, r);
        save(false, true);
      };
      inJama.onblur = () => {
        const raw = inJama.value.trim();
        if (!raw) {
          r.credit = '';
          inJama.value = '';
          printJama.textContent = '';
          inJama.classList.remove('is-invalid');
          recalculate(khata);
          markEntryDirty?.(khata.id, r);
          save(true, true);
          return;
        }
        const val = parseAmount(raw);
        if (val !== null) {
          inJama.value = formatAmount(val);
          r.credit = inJama.value;
          r.debit = '';
          inBanam.value = '';
          printJama.textContent = r.credit;
          printBanam.textContent = '';
          inJama.classList.remove('is-invalid');
          recalculate(khata);
          markEntryDirty?.(khata.id, r);
          save(true, true);
        } else {
          inJama.classList.remove('is-invalid');
          inJama.value = '';
          printJama.textContent = '';
          r.credit = '';
          recalculate(khata);
          markEntryDirty?.(khata.id, r);
          save(true, true);
        }
      };
      inJama.onkeydown = e => {
        if (e.isComposing || inJama.readOnly) return;
        if (e.key === 'Enter' || (e.key === 'Tab' && !e.shiftKey)) {
          e.preventDefault();
          finishAndJumpNext();
        }
      };
      tdJama.append(inJama, printJama);
      tr.append(tdJama);

      // 6. Baqaya (Balance)
      const tdBaqaya = document.createElement('td');
      tdBaqaya.className = 'td-baqaya';
      tr.append(tdBaqaya);

      // 7. Actions (Edit/Save Lock, Receipt Voucher & Delete)
      const tdDelete = document.createElement('td');
      tdDelete.className = 'td-delete no-print';

      const btnEdit = document.createElement('button');
      btnEdit.type = 'button';
      btnEdit.className = 'btn-khata-row-edit no-print';
      btnEdit.hidden = !hasData(r);
      btnEdit.onclick = e => {
        e.stopPropagation();
        if (!hasData(r)) return;
        if (editingKhataRowIds.has(r.id)) {
          editingKhataRowIds.delete(r.id);
          if (inBanam.value.trim() && parseAmount(inBanam.value) !== null) {
            inBanam.value = formatAmount(parseAmount(inBanam.value));
            r.debit = inBanam.value;
            printBanam.textContent = r.debit;
          }
          if (inJama.value.trim() && parseAmount(inJama.value) !== null) {
            inJama.value = formatAmount(parseAmount(inJama.value));
            r.credit = inJama.value;
            printJama.textContent = r.credit;
          }
          syncKhataRowLock(tr, r);
          recalculate(khata);
          markEntryDirty?.(khata.id, r);
          save(true, true);
        } else {
          editingKhataRowIds.add(r.id);
          syncKhataRowLock(tr, r);
          inDetail.focus();
        }
      };

      const btnDel = document.createElement('button');
      btnDel.type = 'button';
      btnDel.className = 'btn-delete-row no-print';
      btnDel.append(makeKhataIconSvg('delete'));
      btnDel.title = 'سطر حذف کریں';
      btnDel.setAttribute('aria-label', 'سطر حذف کریں');
      btnDel.onclick = async () => {
        if (hasData(r)) {
          const ok = typeof window.ui_confirm === 'function'
            ? await window.ui_confirm('کیا آپ واقعی یہ انٹری حذف کرنا چاہتے ہیں؟')
            : (typeof confirm === 'function' ? confirm('کیا آپ واقعی یہ انٹری حذف کرنا چاہتے ہیں؟') : true);
          if (!ok) return;
        }
        editingKhataRowIds.delete(r.id);
        khata.rows = khata.rows.filter(x => x.id !== r.id);
        markEntryDeleted?.(khata.id, r.id);
        rowNodes.delete(r.id);
        tr.remove();
        ensureDraft(khata, { appendNode: true });
        recalculate(khata);
        save(true, true);
      };
      const actWrap = document.createElement('div');
      actWrap.className = 'khata-row-actions';
      actWrap.append(btnEdit, btnDel);
      tdDelete.append(actWrap);
      tr.append(tdDelete);

      tr._els = {
        sCell: tdSerial,
        dateInput: inDate,
        detailInput: inDetail,
        banamInput: inBanam,
        jamaInput: inJama,
        bCell: tdBaqaya,
        editBtn: btnEdit,
        delBtn: btnDel,
        pvDate: printDate,
        pvDetail: printDetail,
        pvBanam: printBanam,
        pvJama: printJama
      };

      syncKhataRowLock(tr, r);
      (container || $('khata-rows')).append(tr);
    }

    function renderActiveKhata() {
      const khata = getActiveKhata();
      const hasKhata = Boolean(khata);

      $('khata-profile-section').hidden = !hasKhata;
      $('khata-table-section').hidden = !hasKhata;
      $('khata-empty-placeholder').hidden = hasKhata;

      const actionBtnIds = ['btn-khata-edit', 'btn-khata-print', 'btn-khata-excel', 'btn-khata-delete'];
      actionBtnIds.forEach(btnId => {
        const btn = $(btnId);
        if (btn) btn.disabled = !hasKhata;
      });

      if (!hasKhata) {
        rowNodes.clear();
        $('khata-rows').replaceChildren();
        return;
      }

      // Populate Header Info
      $('khata-view-code').textContent = khata.code;
      $('khata-view-name').textContent = khata.name;
      $('khata-view-mobile').textContent = khata.mobile || '—';
      $('khata-view-address').textContent = khata.address || '—';

      const currBadge = $('khata-view-currency');
      if (currBadge) currBadge.remove();

      // Column headers (clean بنام and جمع without currency text)
      $('khata-th-currency-label-1').textContent = 'بنام';
      $('khata-th-currency-label-2').textContent = 'جمع';

      // Render Rows
      editingKhataRowIds.clear();
      entryTypeFilter = 'all';
      entrySearchQuery = '';
      lastFocusedDetailInput = null;
      const esInput = $('khata-entry-search');
      if (esInput) esInput.value = '';
      document.querySelectorAll('.khata-type-pill').forEach(b => b.classList.toggle('active', b.dataset.entryType === 'all'));

      ensureDraft(khata);
      rowNodes.clear();
      $('khata-rows').replaceChildren();

      const fragment = document.createDocumentFragment();
      for (const r of khata.rows) {
        addRowNode(r, khata, fragment);
      }
      $('khata-rows').append(fragment);

      recalculate(khata);
    }

    function openNewKhataModal() {
      const codeInput = $('new-khata-code');
      const nameInput = $('new-khata-name');
      const mobileInput = $('new-khata-mobile');
      const addressInput = $('new-khata-address');
      const balanceInput = $('new-khata-opening-balance');
      const balanceType = $('new-khata-opening-type');

      if (codeInput) {
        codeInput.value = nextKhataCode();
        codeInput.readOnly = true;
      }
      if (nameInput) nameInput.value = '';
      if (mobileInput) mobileInput.value = '';
      if (addressInput) addressInput.value = '';
      if (balanceInput) balanceInput.value = '';
      if (balanceType) balanceType.value = 'debit';
      const limitInput = $('new-khata-credit-limit');
      if (limitInput) limitInput.value = '';

      const d = $('new-khata-dialog');
      if (d && !d.open) d.showModal();
      nameInput?.focus();
    }

    function openEditKhataModal() {
      const khata = getActiveKhata();
      if (!khata) return;

      const editCode = $('edit-khata-code');
      if (editCode) {
        editCode.value = khata.code;
        editCode.readOnly = true;
      }
      $('edit-khata-name').value = khata.name;
      $('edit-khata-mobile').value = khata.mobile || '';
      $('edit-khata-address').value = khata.address || '';
      const editLimit = $('edit-khata-credit-limit');
      if (editLimit) editLimit.value = khata.creditLimit || '';

      const d = $('edit-khata-dialog');
      if (d && !d.open) d.showModal();
    }

    const khataEvalCache = new WeakMap();
    function evaluateKhataCached(k) {
      const rows = k.rows || [];
      const len = rows.length;
      const last = len ? rows[len - 1] : null;
      const prev = len > 1 ? rows[len - 2] : null;
      const openInfo = getOpeningInfo(k);
      const sig = `${len}|${k.openingBalance || ''}|${k.openingType || ''}|${last?.id || ''}|${last?.debit || ''}|${last?.credit || ''}|${last?.date || ''}|${prev?.id || ''}|${prev?.debit || ''}|${prev?.credit || ''}`;
      const cached = khataEvalCache.get(k);
      if (cached && cached.sig === sig && cached.rowsRef === rows) return cached.val;
      let running = openInfo.signed;
      let hasDec = openInfo.hasDec;
      let lastDate = openInfo.date || '';
      for (let i = 0; i < len; i++) {
        const r = rows[i];
        if (hasData(r)) {
          const nd = parseAmount(r.debit) || 0n;
          const nc = parseAmount(r.credit) || 0n;
          if (nd % 100n !== 0n || nc % 100n !== 0n) hasDec = true;
          running += (nd - nc);
          if (r.date && r.date > lastDate) lastDate = r.date;
        }
      }
      const val = { running, hasDec, lastDate };
      khataEvalCache.set(k, { sig, rowsRef: rows, val });
      return val;
    }

    function renderDirectory() {
      const list = getKhatas();
      const tbody = $('khata-dir-rows');
      if (!tbody) return;
      tbody.replaceChildren();

      // 1. Calculate running balance, decimal flag, and receivables aging for each customer
      let totReceivables = 0n; // sum of positive balances (بنام - لینا ہے)
      let totPayables = 0n;    // sum of negative balances as positive amount (جمع - دینا ہے)
      let recCount = 0;
      let payCount = 0;
      let overdueCount = 0;
      let hasAnyDec = false;
      const todayStr = getToday();

      const evaluatedList = list.map(k => {
        const { running, hasDec, lastDate } = evaluateKhataCached(k);
        if (hasDec) hasAnyDec = true;
        const daysOld = running > 0n && lastDate ? computeDaysOld(lastDate, todayStr) : 0;
        const isOverdue = running > 0n && daysOld >= 30;
        if (running > 0n) {
          totReceivables += running;
          recCount++;
          if (isOverdue) overdueCount++;
        } else if (running < 0n) {
          totPayables += (-running);
          payCount++;
        }
        return { khata: k, running, hasDec, lastDate, daysOld, isOverdue };
      });

      // Update Badges on Category Tabs
      const badgeAll = $('badge-khata-all-count');
      const badgeRec = $('badge-khata-receivables-count');
      const badgePay = $('badge-khata-payables-count');
      const badgeOverdue = $('badge-khata-overdue-count');
      if (badgeAll) badgeAll.textContent = formatCount(list.length);
      if (badgeRec) badgeRec.textContent = formatCount(recCount);
      if (badgePay) badgePay.textContent = formatCount(payCount);
      if (badgeOverdue) badgeOverdue.textContent = formatCount(overdueCount);

      // Update Overview Stats Grid
      const statCount = $('khata-dir-total-count');
      const statReceivables = $('khata-dir-total-banam');
      const statPayables = $('khata-dir-total-jama');
      const statNet = $('khata-dir-net-balance');
      const statBox = $('khata-dir-stat-balance-box');
      const statStatus = $('khata-dir-balance-status');

      if (statCount) statCount.textContent = formatCount(list.length);
      if (statReceivables) statReceivables.textContent = formatAmount(totReceivables, { withDecimals: hasAnyDec });
      if (statPayables) statPayables.textContent = formatAmount(totPayables, { withDecimals: hasAnyDec });

      const netTotal = totReceivables - totPayables;
      const absNet = netTotal < 0n ? -netTotal : netTotal;
      if (statNet) statNet.textContent = formatAmount(absNet, { withDecimals: hasAnyDec });

      if (statBox && statStatus) {
        statBox.classList.remove('is-jama', 'is-banam');
        if (netTotal > 0n) {
          statBox.classList.add('is-banam');
          statStatus.textContent = 'خالص لینا ہے (بنام)';
        } else if (netTotal < 0n) {
          statBox.classList.add('is-jama');
          statStatus.textContent = 'خالص دینا ہے (جمع)';
        } else {
          statStatus.textContent = 'حساب برابر ✓';
        }
      }

      // Update Temporary Ledger pending badge & toggle temp panel vs permanent directory table
      const tempListAll = getTempLedger();
      let tempPendingCount = 0;
      for (const ti of tempListAll) {
        if (computeTempSummary(ti).remaining > 0n) tempPendingCount++;
      }
      if ($('badge-khata-temp-count')) $('badge-khata-temp-count').textContent = formatCount(tempPendingCount);

      const isTempMode = directoryFilter === 'temp';
      const dirTableWrap = document.querySelector('#khata-directory-view .khata-dir-table-wrap');
      const dirFooterBar = document.querySelector('#khata-directory-view .khata-dir-footer-bar');
      const dirDossier = $('khata-dir-print-dossier');
      const dirSortWrap = document.querySelector('#khata-directory-view .khata-sort-wrap');
      const tempSection = $('khata-temp-section');
      if (dirTableWrap) dirTableWrap.hidden = isTempMode;
      if (dirFooterBar) dirFooterBar.hidden = isTempMode;
      if (dirDossier) dirDossier.hidden = isTempMode;
      if (dirSortWrap) dirSortWrap.hidden = isTempMode;
      if (tempSection) tempSection.hidden = !isTempMode;

      // Update Filter Description Info
      const filterDesc = $('khata-dir-filter-desc');
      if (filterDesc) {
        if (isTempMode) {
          filterDesc.textContent = `کھاتے کے علاوہ عارضی وصولی اور ادائیگی (پینڈنگ: ${formatCount(tempPendingCount)})`;
        } else if (directoryFilter === 'receivables') {
          filterDesc.textContent = `صرف قابلِ وصول (لینا ہے) کھاتے دکھائے جا رہے ہیں (${formatCount(recCount)})`;
        } else if (directoryFilter === 'payables') {
          filterDesc.textContent = `صرف واجب الادا (دینا ہے) کھاتے دکھائے جا رہے ہیں (${formatCount(payCount)})`;
        } else if (directoryFilter === 'overdue') {
          filterDesc.textContent = `30 دن یا اس سے پرانی بقایا وصولیاں دکھائی جا رہی ہیں (${formatCount(overdueCount)})`;
        } else {
          filterDesc.textContent = `تمام کسٹمرز کھاتہ داروں کی فہرست دکھائی جا رہی ہے (${formatCount(list.length)})`;
        }
      }

      if (isTempMode) {
        renderTempLedger();
        return;
      }

      // Filter based on directoryFilter
      let filtered = evaluatedList;
      if (directoryFilter === 'receivables') {
        filtered = evaluatedList.filter(item => item.running > 0n);
      } else if (directoryFilter === 'payables') {
        filtered = evaluatedList.filter(item => item.running < 0n);
      } else if (directoryFilter === 'overdue') {
        filtered = evaluatedList.filter(item => item.isOverdue);
      }

      // Filter based on search query
      const searchInput = $('khata-dir-search');
      const query = searchInput ? digits(searchInput.value.toLowerCase().trim()) : '';
      if (query) {
        filtered = filtered.filter(item => {
          const k = item.khata;
          return (
            k.code.toLowerCase().includes(query) ||
            k.name.toLowerCase().includes(query) ||
            (k.mobile && k.mobile.includes(query)) ||
            (k.address && k.address.toLowerCase().includes(query))
          );
        });
      }

      // Smart Sorting (Highest Debt, Highest Payable, Recently Active, Alphabetical)
      const sortEl = $('khata-dir-sort');
      if (sortEl && sortEl.value !== directorySort) sortEl.value = directorySort;
      if (directorySort !== 'default' && filtered.length > 1) {
        filtered = [...filtered].sort((a, b) => {
          if (directorySort === 'highest-debt') {
            return b.running > a.running ? 1 : b.running < a.running ? -1 : 0;
          }
          if (directorySort === 'highest-payable') {
            return a.running > b.running ? 1 : a.running < b.running ? -1 : 0;
          }
          if (directorySort === 'recent') {
            return (b.lastDate || '').localeCompare(a.lastDate || '');
          }
          if (directorySort === 'name') {
            return (a.khata.name || '').localeCompare(b.khata.name || '', 'ur');
          }
          return 0;
        });
      }

      // Update count indicator
      const countEl = $('khata-dir-count');
      if (countEl) {
        if (query || directoryFilter !== 'all') {
          countEl.textContent = `نتائج: ${formatCount(filtered.length)} / ${formatCount(list.length)}`;
        } else {
          countEl.textContent = `کل کھاتے: ${formatCount(list.length)}`;
        }
      }
      const clearSearch = $('khata-dir-search-clear');
      if (clearSearch) clearSearch.hidden = !query;
      const searchSummary = $('khata-dir-search-summary');
      if (searchSummary) {
        searchSummary.textContent = query
          ? `${formatCount(filtered.length)} نتائج`
          : `${formatCount(list.length)} کھاتے`;
      }

      // Render Table Rows
      if (!list.length) {
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.colSpan = 6;
        td.className = 'summary-empty-cell khata-empty-dir-cell';

        const wrap = document.createElement('div');
        wrap.className = 'khata-empty-content';

        const icon = document.createElement('div');
        icon.className = 'khata-empty-icon-wrap';
        icon.setAttribute('aria-hidden', 'true');
        icon.innerHTML = `<svg viewBox="0 0 24 24" width="34" height="34" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path>
          <circle cx="9" cy="7" r="4"></circle>
          <path d="M23 21v-2a4 4 0 0 0-3-3.87"></path>
          <path d="M16 3.13a4 4 0 0 1 0 7.75"></path>
        </svg>`;

        const title = document.createElement('h3');
        title.className = 'khata-empty-title';
        title.textContent = 'ابھی کوئی کسٹمر کھاتہ موجود نہیں ہے';

        const sub = document.createElement('p');
        sub.className = 'khata-empty-sub';
        sub.textContent = 'کاروبار کے کسٹمرز یا پارٹیوں کا لیجر کھاتہ بنانے کے لیے نیا کسٹمر کھاتہ بنائیں۔';

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn-khata-new btn-khata-empty-action';
        btn.innerHTML = '<span>＋ نیا کسٹمر کھاتہ بنائیں</span>';
        btn.onclick = openNewKhataModal;

        wrap.append(icon, title, sub, btn);
        td.append(wrap);
        tr.append(td);
        tbody.append(tr);

        const footBal = $('khata-dir-foot-bal');
        if (footBal) footBal.textContent = '0 برابر';
      } else if (!filtered.length) {
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.colSpan = 6;
        td.className = 'summary-empty-cell khata-empty-dir-cell';

        const wrap = document.createElement('div');
        wrap.className = 'khata-empty-content';

        const icon = document.createElement('div');
        icon.className = 'khata-empty-icon-wrap';
        icon.setAttribute('aria-hidden', 'true');
        icon.innerHTML = `<svg viewBox="0 0 24 24" width="32" height="32" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="11" cy="11" r="8"></circle>
          <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
        </svg>`;

        const title = document.createElement('h3');
        title.className = 'khata-empty-title';

        const sub = document.createElement('p');
        sub.className = 'khata-empty-sub';

        if (query) {
          title.textContent = 'تلاش کے مطابق کوئی کھاتہ نہیں ملا';
          sub.textContent = `"${query}" سے ملتا جلتا کوئی نام، کوڈ، موبائل یا پتہ موجود نہیں ہے۔`;
        } else if (directoryFilter === 'receivables') {
          title.textContent = 'کوئی قابلِ وصول کھاتہ نہیں ملا';
          sub.textContent = 'اس وقت تمام کسٹمرز کے واجبات صفر یا ادا شدہ ہیں۔';
        } else if (directoryFilter === 'payables') {
          title.textContent = 'کوئی واجب الادا کھاتہ نہیں ملا';
          sub.textContent = 'اس وقت تمام کسٹمرز کی ادائیگیاں صفر یا مکمل ہیں۔';
        } else if (directoryFilter === 'overdue') {
          title.textContent = 'کوئی 30+ دن پرانی وصولی موجود نہیں ہے';
          sub.textContent = 'تمام قابلِ وصول کھاتوں میں حالیہ دنوں میں لین دین ہوا ہے۔';
        } else {
          title.textContent = 'کوئی ریکارڈ موجود نہیں ہے';
          sub.textContent = 'فہرست دوبارہ دیکھنے کے لیے فلٹر ری سیٹ کریں۔';
        }

        const resetBtn = document.createElement('button');
        resetBtn.type = 'button';
        resetBtn.className = 'btn-khata-action';
        resetBtn.innerHTML = '<span>تمام کھاتے دیکھیں</span>';
        resetBtn.onclick = () => {
          if (searchInput) searchInput.value = '';
          setDirectoryFilter('all');
        };

        wrap.append(icon, title, sub, resetBtn);
        td.append(wrap);
        tr.append(td);
        tbody.append(tr);

        const footBal = $('khata-dir-foot-bal');
        if (footBal) {
          footBal.className = 'dir-tfoot-val is-zero';
          footBal.innerHTML = '<div class="dir-bal-split"><span class="dir-bal-amt eng-num">0</span><span class="dir-bal-tag">برابر</span></div>';
        }
      } else {
        const fragment = document.createDocumentFragment();
        let displayedNet = 0n;

        filtered.forEach((item, idx) => {
          const k = item.khata;
          const running = item.running;
          const hasDec = item.hasDec;
          displayedNet += running;
          const absVal = running < 0n ? -running : running;

          const tr = document.createElement('tr');
          if (item.isOverdue) tr.classList.add('is-overdue-row');
          tr.onclick = e => {
            if (e.target?.closest?.('.btn-open-khata')) return; // Handled by button
            showLedgerView(k.id);
          };

          const tdIdx = document.createElement('td');
          tdIdx.className = 'eng-num';
          tdIdx.textContent = formatCount(idx + 1);

          const tdCode = document.createElement('td');
          const strong = document.createElement('strong');
          strong.className = 'khata-code-badge eng-num';
          strong.textContent = k.code;
          tdCode.append(strong);

          const tdName = document.createElement('td');
          tdName.className = 'dir-td-name';
          tdName.style.fontWeight = '700';
          const nameWrap = document.createElement('div');
          nameWrap.className = 'khata-dir-name-wrap';

          const nameSpan = document.createElement('span');
          nameSpan.className = 'khata-dir-name-text';
          nameSpan.textContent = k.name;

          nameWrap.append(nameSpan);
          if (running > 0n && item.daysOld >= 15) {
            const ageBadge = document.createElement('span');
            const ageCls = item.daysOld >= 90
              ? 'is-overdue-90'
              : item.daysOld >= 60
                ? 'is-overdue-60'
                : item.daysOld >= 30
                  ? 'is-overdue-30'
                  : 'is-aging-15';
            ageBadge.className = 'khata-aging-badge ' + ageCls;
            ageBadge.title = `آخری اندراج: ${formatDisplayDate(item.lastDate)} (${item.daysOld} دن پہلے)`;
            ageBadge.textContent = item.daysOld >= 90
              ? `🔥 ${formatCount(item.daysOld)} دن پرانا`
              : item.daysOld >= 60
                ? `⚠️ ${formatCount(item.daysOld)} دن پرانا`
                : item.daysOld >= 30
                  ? `⏰ ${formatCount(item.daysOld)} دن پرانا`
                  : `⏳ ${formatCount(item.daysOld)} دن`;
            nameWrap.append(ageBadge);
          } else if (item.lastDate) {
            const lastBadge = document.createElement('span');
            lastBadge.className = 'khata-last-activity-badge';
            lastBadge.title = `آخری لین دین: ${formatDisplayDate(item.lastDate)}`;
            lastBadge.textContent = item.daysOld === 0 ? 'آج' : `${formatCount(item.daysOld)} دن پہلے`;
            nameWrap.append(lastBadge);
          }
          const kLimit = parseAmount(k.creditLimit || '');
          if (kLimit !== null && kLimit > 0n && running > kLimit) {
            const limBadge = document.createElement('span');
            limBadge.className = 'khata-dir-limit-badge';
            limBadge.title = `ادھار کی مقررہ حد: ${formatAmount(kLimit)}`;
            limBadge.textContent = '🛡️ حد سے زائد';
            nameWrap.append(limBadge);
          }
          tdName.append(nameWrap);

          const tdMobile = document.createElement('td');
          tdMobile.className = 'eng-num';
          tdMobile.textContent = k.mobile || '—';

          const tdBal = document.createElement('td');
          tdBal.className = 'dir-td-bal ' + (running > 0n ? 'is-banam' : running < 0n ? 'is-jama' : 'is-zero');

          const splitWrap = document.createElement('div');
          splitWrap.className = 'dir-bal-split';

          const amtSpan = document.createElement('span');
          amtSpan.className = 'dir-bal-amt eng-num';
          amtSpan.textContent = formatAmount(absVal, { withDecimals: hasDec });

          const tagSpan = document.createElement('span');
          tagSpan.className = 'dir-bal-tag';
          tagSpan.textContent = running > 0n ? 'بنام' : running < 0n ? 'جمع' : 'برابر';

          splitWrap.append(amtSpan, tagSpan);
          tdBal.append(splitWrap);

          const tdAction = document.createElement('td');
          tdAction.className = 'dir-td-action';
          tdAction.style.textAlign = 'center';
          const actBtns = document.createElement('div');
          actBtns.className = 'dir-action-btns';
          if (running > 0n) {
            const btnWa = document.createElement('button');
            btnWa.type = 'button';
            btnWa.className = 'btn-dir-wa no-print';
            btnWa.textContent = '💬';
            btnWa.title = 'WhatsApp بقایا یاددہانی بھیجیں';
            btnWa.setAttribute('aria-label', 'WhatsApp بقایا یاددہانی');
            btnWa.onclick = e => {
              e.stopPropagation();
              sendWhatsAppReminder(k, item);
            };
            actBtns.append(btnWa);
          }
          const btnOpen = document.createElement('button');
          btnOpen.type = 'button';
          btnOpen.className = 'btn-open-khata btn-open-khata-icon';
          btnOpen.title = 'کھاتہ کھولیں';
          btnOpen.setAttribute('aria-label', `${k.name} کا کھاتہ کھولیں`);
          btnOpen.innerHTML = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z"/><circle cx="12" cy="12" r="3"/></svg>';
          btnOpen.onclick = e => {
            e.stopPropagation();
            showLedgerView(k.id);
          };
          actBtns.append(btnOpen);
          tdAction.append(actBtns);

          tr.append(tdIdx, tdCode, tdName, tdMobile, tdBal, tdAction);
          fragment.append(tr);
        });
        tbody.append(fragment);

        // Update Table Headers and Footer based on filter
        const thBal = $('khata-dir-th-bal');
        if (thBal) {
          if (directoryFilter === 'receivables' || directoryFilter === 'overdue') {
            thBal.textContent = 'قابلِ وصول رقم (لینا ہے)';
          } else if (directoryFilter === 'payables') {
            thBal.textContent = 'واجب الادا رقم (دینا ہے)';
          } else {
            thBal.textContent = 'بقایا بیلنس';
          }
        }

        const tfootLabel = $('khata-dir-tfoot-label');
        if (tfootLabel) {
          if (directoryFilter === 'receivables') {
            tfootLabel.textContent = 'کل قابلِ وصول میزان:';
          } else if (directoryFilter === 'overdue') {
            tfootLabel.textContent = 'کل پرانی وصولیوں کا میزان:';
          } else if (directoryFilter === 'payables') {
            tfootLabel.textContent = 'کل واجب الادا میزان:';
          } else {
            tfootLabel.textContent = 'کل میزان:';
          }
        }

        // Update Table Footer Total Balance
        const footBal = $('khata-dir-foot-bal');
        if (footBal) {
          const absDisplayed = displayedNet < 0n ? -displayedNet : displayedNet;
          const typeText = displayedNet > 0n ? 'بنام' : displayedNet < 0n ? 'جمع' : 'برابر';
          footBal.className = 'dir-tfoot-val ' + (displayedNet > 0n ? 'is-banam' : displayedNet < 0n ? 'is-jama' : 'is-zero');
          footBal.replaceChildren();

          const footSplit = document.createElement('div');
          footSplit.className = 'dir-bal-split';

          const footAmt = document.createElement('span');
          footAmt.className = 'dir-bal-amt eng-num';
          footAmt.textContent = formatAmount(absDisplayed, { withDecimals: hasAnyDec });

          const footTag = document.createElement('span');
          footTag.className = 'dir-bal-tag';
          footTag.textContent = typeText;

          footSplit.append(footAmt, footTag);
          footBal.append(footSplit);
        }
      }
    }

    function showDirectoryView() {
      const dirView = $('khata-directory-view');
      const ledView = $('khata-ledger-view');
      if (dirView) dirView.hidden = false;
      if (ledView) ledView.hidden = true;

      const dirSearch = $('khata-dir-search');
      if (dirSearch) {
        dirSearch.value = '';
        setTimeout(() => dirSearch.focus(), 60);
      }

      renderDirectory();
    }

    function showLedgerView(id) {
      if (id) selectKhata(id);
      const dirView = $('khata-directory-view');
      const ledView = $('khata-ledger-view');
      if (dirView) dirView.hidden = true;
      if (ledView) ledView.hidden = false;

      renderActiveKhata();

      setTimeout(() => {
        if (document.activeElement && document.activeElement.id === 'khata-search') return;
        const khata = getActiveKhata();
        if (khata) {
          const draft = khata.rows.find(r => !hasData(r));
          if (draft) {
            const node = rowNodes.get(draft.id);
            node?.querySelector('textarea')?.focus();
          }
        }
      }, 60);
    }

    function openDirectoryModal() {
      showDirectoryView();
    }

    function canOutputKhata(khata) {
      if (!khata) return false;
      const invalid = khata.rows.find(r => {
        if (!hasData(r)) return false;
        const debit = typeof r.debit === 'string' ? r.debit.trim() : '';
        const credit = typeof r.credit === 'string' ? r.credit.trim() : '';
        return (debit && credit) || (debit && parseAmount(debit) === null) || (credit && parseAmount(credit) === null);
      });
      if (invalid) {
        alert('پرنٹ یا Excel سے پہلے بنام یا جمع کی غلط رقم درست کریں۔ ایک سطر میں صرف ایک طرف رقم درج کی جا سکتی ہے۔');
        return false;
      }
      return true;
    }

    // Bank Statement Print Dossier with Electron Print Preview
    async function printKhata(options = {}) {
      const khata = getActiveKhata();
      if (!canOutputKhata(khata)) return;

      // Recalculate will apply the active date filter, hide/show rows, update running balances and dossier summary
      recalculate(khata);

      // Legacy test hooks
      const titleEl = $('khata-print-customer');
      const metaEl = $('khata-print-meta');
      if (titleEl) titleEl.textContent = `${khata.name} (${khata.code})`;
      if (metaEl) {
        metaEl.textContent = `موبائیل: ${khata.mobile || '—'} | مقام: ${khata.address || '—'} | تاریخ پرنٹ: ${getToday()} | دورانیہ: ${getFilterPeriodText()}`;
      }

      // Populate Official Bank Statement Dossier
      const now = new Date();
      const timeStr = now.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });
      const dateStr = formatDisplayDate(getToday());

      const periodEl = $('khata-print-period');
      if (periodEl) periodEl.textContent = getFilterPeriodText();

      const printDateEl = $('khata-print-date');
      const printTimeEl = $('khata-print-time');
      const printRefEl = $('khata-print-ref');
      const custNameEl = $('khata-print-cust-name');
      const custCodeEl = $('khata-print-cust-code');
      const custMobileEl = $('khata-print-cust-mobile');
      const custAddrEl = $('khata-print-cust-address');

      if (printDateEl) printDateEl.textContent = dateStr;
      if (printTimeEl) printTimeEl.textContent = timeStr;
      if (printRefEl) printRefEl.textContent = `${khata.code || '1'}`;

      if (custNameEl) custNameEl.textContent = khata.name;
      if (custCodeEl) custCodeEl.textContent = khata.code;
      if (custMobileEl) custMobileEl.textContent = khata.mobile || 'درج نہیں (—)';
      if (custAddrEl) custAddrEl.textContent = khata.address || 'درج نہیں (—)';

      // Refresh all cell print spans
      for (const r of khata.rows) {
        const tr = rowNodes.get(r.id);
        if (tr) {
          const pvDate = tr.querySelector('.td-date .khata-print-val');
          const pvDetail = tr.querySelector('.td-detail .khata-print-val');
          const pvBanam = tr.querySelector('.td-banam .khata-print-val');
          const pvJama = tr.querySelector('.td-jama .khata-print-val');
          if (pvDate) pvDate.textContent = formatDisplayDate(r.date) || '';
          if (pvDetail) pvDetail.textContent = r.detail || '';
          if (pvBanam) pvBanam.textContent = r.debit || '';
          if (pvJama) pvJama.textContent = r.credit || '';
        }
      }

      await document.fonts?.ready;

      const restoreTheme = window.prepareForPrintTheme
        ? window.prepareForPrintTheme() : null;

      const f = dateFilterFrom;
      const t = dateFilterTo;
      const hasFilter = Boolean(f || t);
      const minDate = (f && t) ? (f <= t ? f : t) : (f || t);
      const maxDate = (f && t) ? (f <= t ? t : f) : (f || t);
      const dateSuffix = hasFilter ? (minDate === maxDate ? minDate : `${minDate}_تا_${maxDate}`) : getToday();

      // In Electron desktop environment, use previewPDF for flawless native preview
      if (window.electronAPI?.previewPDF) {
        if (document.body.inert) { restoreTheme?.(); return; }
        document.body.inert = true;
        try {
          const safeName = (khata.name || 'کھاتہ').replace(/[<>:"/\\|?*]/g, '_');
          const fileName = `لیجر_${safeName}_${dateSuffix}.pdf`;
          const result = (options?.shareAnywhere && window.electronAPI?.sharePDFAnywhere)
            ? await window.electronAPI.sharePDFAnywhere(fileName, { landscape: false })
            : (options?.shareWhatsApp && window.electronAPI?.sharePDFWhatsApp)
              ? await window.electronAPI.sharePDFWhatsApp(fileName, { landscape: false, phone: options.phone, text: options.text })
              : options?.savePDF && window.electronAPI?.savePDF
                ? await window.electronAPI.savePDF(fileName, { landscape: false })
                : await window.electronAPI.previewPDF({ landscape: false });
          if (result?.status === 'error') {
            alert('پرنٹ پیش منظر نہیں کھل سکا۔ دوبارہ کوشش کریں۔');
          }
          return result;
        } catch (_) {
          alert('پرنٹ پیش منظر نہیں کھل سکا۔ دوبارہ کوشش کریں۔');
        } finally {
          document.body.inert = false;
          restoreTheme?.();
        }
      }

      // Browser fallback (Web version): window.print()
      try {
        window.print();
      } finally {
        restoreTheme?.();
      }
    }

    function exportKhataExcel() {
      const khata = getActiveKhata();
      if (!canOutputKhata(khata) || !exportSheet) return;

      const f = dateFilterFrom;
      const t = dateFilterTo;
      const hasFilter = Boolean(f || t);
      const minDate = (f && t) ? (f <= t ? f : t) : (f || t);
      const maxDate = (f && t) ? (f <= t ? t : f) : (f || t);

      const openInfo = getOpeningInfo(khata);
      let bal = openInfo.signed;
      let totD = 0n;
      let totC = 0n;
      let sabqaAmount = openInfo.signed;

      if (hasFilter) {
        for (const r of khata.rows) {
          if (hasData(r) && r.date && r.date < minDate) {
            const nd = parseAmount(r.debit);
            const nc = parseAmount(r.credit);
            if (nd !== null) sabqaAmount += nd;
            if (nc !== null) sabqaAmount -= nc;
          }
        }
        bal = sabqaAmount;
      }

      const allValidRows = khata.rows.filter(hasData);
      const filteredRows = hasFilter
        ? allValidRows.filter(r => r.date && r.date >= minDate && r.date <= maxDate)
        : allValidRows;

      const hasDec = filteredRows.some(r => {
        const nd = parseAmount(r.debit) || 0n;
        const nc = parseAmount(r.credit) || 0n;
        return nd % 100n !== 0n || nc % 100n !== 0n;
      }) || (sabqaAmount % 100n !== 0n);

      const dataRows = [];

      if (sabqaAmount !== 0n) {
        const absSabqa = sabqaAmount < 0n ? -sabqaAmount : sabqaAmount;
        const sabqaSide = sabqaAmount > 0n ? 'بنام' : 'جمع';
        dataRows.push([
          '—',
          '',
          hasFilter ? 'سابقہ بقایا (Brought Forward)' : 'ابتدائی بیلنس',
          '',
          '',
          `${formatAmount(absSabqa, { withDecimals: hasDec })} ${sabqaSide}`
        ]);
      }

      filteredRows.forEach((r, i) => {
        const d = parseAmount(r.debit);
        const c = parseAmount(r.credit);
        const dMinor = d !== null ? d : 0n;
        const cMinor = c !== null ? c : 0n;
        totD += dMinor;
        totC += cMinor;
        bal += (dMinor - cMinor);
        const absBal = bal < 0n ? -bal : bal;
        const balLabel = `${formatAmount(absBal, { withDecimals: hasDec })} ${bal > 0n ? 'بنام' : bal < 0n ? 'جمع' : 'برابر'}`;
        const debitCell = d !== null && d > 0n ? { number: minorToDecimalString(d) } : (d === 0n ? { number: '0.00' } : '');
        const creditCell = c !== null && c > 0n ? { number: minorToDecimalString(c) } : (c === 0n ? { number: '0.00' } : '');
        dataRows.push([i + 1, r.date, r.detail, debitCell, creditCell, balLabel]);
      });

      const netBalAbs = bal < 0n ? -bal : bal;
      const dateSuffix = hasFilter ? (minDate === maxDate ? minDate : `${minDate}_تا_${maxDate}`) : getToday();

      const rows = [
        ['کسٹمرز کھاتے لیجر — Hisaab App'],
        ['کسٹمر کا نام', khata.name, 'کھاتہ کوڈ', khata.code],
        ['موبائیل نمبر', khata.mobile || '—', 'پتہ / مقام', khata.address || '—'],
        ['اسٹیٹمنٹ دورانیہ', getFilterPeriodText(), 'تاریخ رپورٹ', getToday()],
        [],
        ['نمبر شمار', 'تاریخ', 'تفصیل', 'بنام', 'جمع', 'بقایا'],
        ...dataRows,
        [],
        ['', 'کل میزان', '', { number: minorToDecimalString(totD) }, { number: minorToDecimalString(totC) }, `${formatAmount(netBalAbs, { withDecimals: hasDec })} ${bal > 0n ? 'بنام' : bal < 0n ? 'جمع' : 'برابر'}`]
      ];

      exportSheet(rows, `کھاتہ_${khata.code}_${khata.name}_${dateSuffix}.xlsx`);
    }

    // Official Bank Statement Dossier for Customer Directory / Receivables / Payables Print
    async function printDirectoryReport(options = {}) {
      const list = getKhatas();
      if (!list.length) {
        alert('پرنٹ کرنے کے لیے کوئی کسٹمر کھاتہ موجود نہیں ہے۔');
        return;
      }

      // Ensure latest render is in sync
      renderDirectory();

      // Populate Print Dossier
      const now = new Date();
      const timeStr = now.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });
      const dateStr = formatDisplayDate(getToday());

      let totReceivables = 0n;
      let totPayables = 0n;
      let hasAnyDec = false;

      list.forEach(k => {
        const openInfo = getOpeningInfo(k);
        let running = openInfo.signed;
        if (openInfo.hasDec) hasAnyDec = true;
        for (const r of k.rows) {
          if (hasData(r)) {
            const nd = parseAmount(r.debit) || 0n;
            const nc = parseAmount(r.credit) || 0n;
            if (nd % 100n !== 0n || nc % 100n !== 0n) hasAnyDec = true;
            running += (nd - nc);
          }
        }
        if (running > 0n) totReceivables += running;
        else if (running < 0n) totPayables += (-running);
      });

      const netTotal = totReceivables - totPayables;
      const absNet = netTotal < 0n ? -netTotal : netTotal;

      let mainTitle = 'کسٹمرز کھاتے — جامع گوشوارہ بیلنس';
      let typeTitle = '';
      let subTitle = 'تمام کسٹمرز کے واجبات و وصولیوں کی تفصیلی بیلنس پوزیشن';
      let fileType = 'تمام_کھاتے';

      if (directoryFilter === 'receivables') {
        mainTitle = 'کسٹمرز کھاتے — قابلِ وصول رپورٹ';
        typeTitle = '';
        subTitle = 'جن گاہکوں سے رقم وصول کرنی ہے (بنام بیلنس پوزیشن)';
        fileType = 'قابل_وصول';
      } else if (directoryFilter === 'overdue') {
        mainTitle = 'کسٹمرز کھاتے — پرانی وصولیاں (30+ دن)';
        typeTitle = '';
        subTitle = 'جن گاہکوں کی بقایا وصولی کو 30 دن یا اس سے زیادہ عرصہ گزر چکا ہے';
        fileType = 'پرانی_وصولیاں_30دن';
      } else if (directoryFilter === 'payables') {
        mainTitle = 'کسٹمرز کھاتے — واجب الادا رپورٹ';
        typeTitle = '';
        subTitle = 'جن گاہکوں کو رقم ادا کرنی ہے (جمع بیلنس پوزیشن)';
        fileType = 'واجب_الادا';
      }

      const printTypeEl = $('khata-dir-print-type');
      const printMainTitleEl = $('khata-dir-print-main-title');
      const printSubTitleEl = $('khata-dir-print-subtitle');
      const printDateEl = $('khata-dir-print-date');
      const printTimeEl = $('khata-dir-print-time');
      const printCountEl = $('khata-dir-print-count');

      const sumCountEl = $('khata-dir-print-sum-count');
      const sumRecEl = $('khata-dir-print-sum-receivable');
      const sumPayEl = $('khata-dir-print-sum-payable');
      const sumBalEl = $('khata-dir-print-sum-balance');
      const sumStatusEl = $('khata-dir-print-sum-status');

      if (printTypeEl) printTypeEl.textContent = typeTitle;
      if (printMainTitleEl) printMainTitleEl.textContent = mainTitle;
      if (printSubTitleEl) printSubTitleEl.textContent = subTitle;
      if (printDateEl) printDateEl.textContent = dateStr;
      if (printTimeEl) printTimeEl.textContent = timeStr;

      const rowsCount = $('khata-dir-rows')?.querySelectorAll('tr:not(.summary-empty-cell)')?.length || $('khata-dir-rows')?.children?.length || 0;
      if (printCountEl) printCountEl.textContent = `${formatCount(rowsCount)} کھاتے`;

      if (sumCountEl) sumCountEl.textContent = formatCount(rowsCount);
      if (sumRecEl) sumRecEl.textContent = formatAmount(totReceivables, { withDecimals: hasAnyDec });
      if (sumPayEl) sumPayEl.textContent = formatAmount(totPayables, { withDecimals: hasAnyDec });
      if (sumBalEl) {
        const netSide = netTotal > 0n ? 'بنام' : netTotal < 0n ? 'جمع' : 'برابر';
        sumBalEl.textContent = `${formatAmount(absNet, { withDecimals: hasAnyDec })} ${netSide}`;
      }
      if (sumStatusEl) {
        sumStatusEl.textContent = netTotal > 0n ? 'خالص لینا ہے (بنام)' : netTotal < 0n ? 'خالص دینا ہے (جمع)' : 'حساب برابر';
      }

      // Filter Print Dossier Summary Strip & Top Right text
      const cardRec = $('khata-dir-print-card-receivable');
      const cardPay = $('khata-dir-print-card-payable');
      const cardBal = $('khata-dir-print-card-balance');
      const periodBlock = document.querySelector('#khata-dir-print-dossier .khata-print-period-block');
      if (periodBlock) periodBlock.style.visibility = 'hidden';

      if (directoryFilter === 'receivables' || directoryFilter === 'overdue') {
        if (cardRec) cardRec.style.display = '';
        if (cardPay) cardPay.style.display = 'none';
        if (cardBal) cardBal.style.display = 'none';
      } else if (directoryFilter === 'payables') {
        if (cardRec) cardRec.style.display = 'none';
        if (cardPay) cardPay.style.display = '';
        if (cardBal) cardBal.style.display = 'none';
      } else {
        if (cardRec) cardRec.style.display = '';
        if (cardPay) cardPay.style.display = '';
        if (cardBal) cardBal.style.display = '';
      }

      document.body.classList.add('khata-dir-printing');
      if (directoryFilter === 'receivables' || directoryFilter === 'overdue') {
        document.body.classList.add('print-filter-receivables');
      } else if (directoryFilter === 'payables') {
        document.body.classList.add('print-filter-payables');
      }

      await document.fonts?.ready;

      const restoreTheme = window.prepareForPrintTheme
        ? window.prepareForPrintTheme() : null;

      function cleanupPrint() {
        document.body.classList.remove('khata-dir-printing', 'print-filter-receivables', 'print-filter-payables');
        if (cardRec) cardRec.style.display = '';
        if (cardPay) cardPay.style.display = '';
        if (cardBal) cardBal.style.display = '';
        if (periodBlock) periodBlock.style.visibility = 'hidden';
        restoreTheme?.();
      }

      const fileName = `کسٹمرز_رپورٹ_${fileType}_${getToday()}.pdf`;

      if (window.electronAPI?.previewPDF) {
        if (document.body.inert) {
          cleanupPrint();
          return;
        }
        document.body.inert = true;
        try {
          const result = (options?.shareAnywhere && window.electronAPI?.sharePDFAnywhere)
            ? await window.electronAPI.sharePDFAnywhere(fileName, { landscape: false })
            : (options?.shareWhatsApp && window.electronAPI?.sharePDFWhatsApp)
              ? await window.electronAPI.sharePDFWhatsApp(fileName, { landscape: false, phone: options.phone, text: options.text })
              : options?.savePDF && window.electronAPI?.savePDF
                ? await window.electronAPI.savePDF(fileName, { landscape: false })
                : await window.electronAPI.previewPDF({ landscape: false });
          if (result?.status === 'error') {
            alert('پرنٹ پیش منظر نہیں کھل سکا۔ دوبارہ کوشش کریں۔');
          }
          return result;
        } catch (_) {
          alert('پرنٹ پیش منظر نہیں کھل سکا۔ دوبارہ کوشش کریں۔');
        } finally {
          document.body.inert = false;
          cleanupPrint();
        }
      }

      // Browser fallback (Web version): window.print()
      try {
        window.print();
      } finally {
        cleanupPrint();
      }
    }

    function exportDirectoryExcel() {
      if (!exportSheet) return;
      const list = getKhatas();
      if (!list.length) {
        alert('ایکسپورٹ کرنے کے لیے کوئی کسٹمر کھاتہ موجود نہیں ہے۔');
        return;
      }

      let totReceivables = 0n;
      let totPayables = 0n;
      const todayStr = getToday();

      const evaluated = list.map(k => {
        const openInfo = getOpeningInfo(k);
        let running = openInfo.signed;
        let lastDate = openInfo.date || '';
        for (const r of k.rows) {
          if (hasData(r)) {
            const nd = parseAmount(r.debit) || 0n;
            const nc = parseAmount(r.credit) || 0n;
            running += (nd - nc);
            if (r.date && r.date > lastDate) lastDate = r.date;
          }
        }
        const daysOld = running > 0n && lastDate ? computeDaysOld(lastDate, todayStr) : 0;
        const isOverdue = running > 0n && daysOld >= 30;
        if (running > 0n) totReceivables += running;
        else if (running < 0n) totPayables += (-running);
        return { khata: k, running, lastDate, daysOld, isOverdue };
      });

      let filtered = evaluated;
      let reportType = 'جامع فہرست تمام کسٹمرز کھاتے';
      let filterSlug = 'تمام_کھاتے';

      if (directoryFilter === 'receivables') {
        filtered = evaluated.filter(item => item.running > 0n);
        reportType = 'فہرست قابلِ وصول کسٹمرز کھاتے (لینا ہے)';
        filterSlug = 'قابل_وصول';
      } else if (directoryFilter === 'overdue') {
        filtered = evaluated.filter(item => item.isOverdue);
        reportType = 'فہرست پرانی بقایا وصولیاں (30+ دن)';
        filterSlug = 'پرانی_وصولیاں_30دن';
      } else if (directoryFilter === 'payables') {
        filtered = evaluated.filter(item => item.running < 0n);
        reportType = 'فہرست واجب الادا کسٹمرز کھاتے (دینا ہے)';
        filterSlug = 'واجب_الادا';
      }

      const query = $('khata-dir-search') ? digits($('khata-dir-search').value.toLowerCase().trim()) : '';
      if (query) {
        filtered = filtered.filter(item => {
          const k = item.khata;
          return (
            k.code.toLowerCase().includes(query) ||
            k.name.toLowerCase().includes(query) ||
            (k.mobile && k.mobile.includes(query)) ||
            (k.address && k.address.toLowerCase().includes(query))
          );
        });
      }

      let displayedNet = 0n;
      const dataRows = filtered.map((item, idx) => {
        const k = item.khata;
        const running = item.running;
        displayedNet += running;
        const absVal = running < 0n ? -running : running;
        const side = running > 0n
          ? (item.daysOld >= 30 ? `بنام (${item.daysOld} دن پرانا)` : 'بنام (لینا ہے)')
          : running < 0n ? 'جمع (دینا ہے)' : 'برابر';

        return [
          idx + 1,
          k.code,
          k.name,
          k.mobile || '—',
          k.address || '—',
          { number: minorToDecimalString(absVal) },
          side
        ];
      });

      const absDisplayed = displayedNet < 0n ? -displayedNet : displayedNet;
      const netSide = displayedNet > 0n ? 'بنام (خالص لینا ہے)' : displayedNet < 0n ? 'جمع (خالص دینا ہے)' : 'برابر';

      const rows = [
        ['کسٹمرز کھاتے رپورٹ — Hisaab App'],
        ['رپورٹ کی نوعیت', reportType],
        ['تاریخ رپورٹ', getToday(), 'وقت', new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })],
        ['کل ریکارڈز', filtered.length],
        [],
        ['نمبر شمار', 'کھاتہ کوڈ', 'گاہک یا پارٹی کا نام', 'موبائیل نمبر', 'پتہ / مقام', 'بقایا بیلنس', 'نوعیت'],
        ...dataRows,
        [],
        ['', '', 'کل میزان (Total)', '', '', { number: minorToDecimalString(absDisplayed) }, netSide]
      ];

      exportSheet(rows, `کسٹمرز_کھاتے_${filterSlug}_${getToday()}.xlsx`);
    }

    async function print(options = {}) {
      const isDirectory = $('khata-directory-view') && !$('khata-directory-view').hidden;
      if (isDirectory) {
        return printDirectoryReport(options);
      }
      return printKhata(options);
    }

    function exportExcel() {
      const isDirectory = $('khata-directory-view') && !$('khata-directory-view').hidden;
      if (isDirectory) {
        return exportDirectoryExcel();
      }
      return exportKhataExcel();
    }

    function syncNavButtons(khataView) {
      const btnReg = $('view-register');
      const btnJrn = $('view-journal');
      const btnKht = $('view-khata');

      const isJournal = !khataView && document.body.classList.contains('journal-view');
      const isRegister = !khataView && !isJournal;

      if (btnReg) {
        btnReg.classList.toggle('active', isRegister);
        btnReg.setAttribute('aria-pressed', String(isRegister));
        btnReg.setAttribute('aria-selected', String(isRegister));
      }
      if (btnJrn) {
        btnJrn.classList.toggle('active', isJournal);
        btnJrn.setAttribute('aria-pressed', String(isJournal));
        btnJrn.setAttribute('aria-selected', String(isJournal));
      }
      if (btnKht) {
        btnKht.classList.toggle('active', khataView);
        btnKht.setAttribute('aria-pressed', String(khataView));
        btnKht.setAttribute('aria-selected', String(khataView));
      }
    }

    function setPage(khataView, options = {}) {
      document.body.classList.toggle('khata-view', khataView);
      if (khataView) {
        document.body.classList.remove('journal-view', 'dashboard-view');
      }

      const reg = $('register-page');
      const jrn = $('journal-page');
      const kht = $('khata-page');
      const dsh = $('dashboard-page');

      if (reg) reg.hidden = khataView ? true : document.body.classList.contains('journal-view');
      if (jrn) jrn.hidden = khataView ? true : !document.body.classList.contains('journal-view');
      if (kht) kht.hidden = !khataView;
      if (dsh && khataView) dsh.hidden = true;
      const viewDash = $('view-dashboard');
      if (viewDash && khataView) {
        viewDash.classList.remove('active');
        viewDash.setAttribute('aria-selected', 'false');
        viewDash.setAttribute('aria-pressed', 'false');
      }

      syncNavButtons(khataView);

      if (khataView) {
        if (options?.screen === 'ledger' && (options?.id || activeKhataId)) {
          showLedgerView(options.id || activeKhataId);
        } else {
          showDirectoryView();
        }
      } else {
        closeDialog($('khata-directory-dialog'));
        closeDialog($('new-khata-dialog'));
        closeDialog($('edit-khata-dialog'));
      }

      try {
        if (khataView) localStorage.setItem('hisaab-workspace', 'khata');
      } catch {}
    }

    // Event Bindings
    $('view-khata')?.addEventListener('click', () => setPage(true));
    $('view-register')?.addEventListener('click', () => setPage(false));
    $('view-journal')?.addEventListener('click', () => setPage(false));

    // Dialog Close and Dismiss Handlers
    const closeDialog = d => {
      if (d && typeof d.close === 'function' && d.open) {
        d.close();
      }
    };

    $('btn-close-new-khata')?.addEventListener('click', () => closeDialog($('new-khata-dialog')));
    $('btn-cancel-new-khata')?.addEventListener('click', () => closeDialog($('new-khata-dialog')));

    $('btn-close-edit-khata')?.addEventListener('click', () => closeDialog($('edit-khata-dialog')));
    $('btn-cancel-edit-khata')?.addEventListener('click', () => closeDialog($('edit-khata-dialog')));

    $('btn-close-dir-khata')?.addEventListener('click', () => closeDialog($('khata-directory-dialog')));
    $('btn-footer-close-dir-khata')?.addEventListener('click', () => closeDialog($('khata-directory-dialog')));

    // Delegated data-close-dialog click
    document.addEventListener('click', e => {
      const btn = e.target?.closest?.('[data-close-dialog]');
      if (btn) {
        e.preventDefault();
        closeDialog(btn.closest('dialog'));
      }
    });

    // Backdrop click dismiss for all khata dialogs
    ['new-khata-dialog', 'edit-khata-dialog', 'khata-directory-dialog'].forEach(id => {
      const d = $(id);
      if (!d) return;
      d.addEventListener('click', e => {
        const rect = d.getBoundingClientRect();
        const isInDialog = (
          rect.top <= e.clientY && e.clientY <= rect.top + rect.height &&
          rect.left <= e.clientX && e.clientX <= rect.left + rect.width
        );
        if (!isInDialog) {
          closeDialog(d);
        }
      });
    });

    // English Number Sanitizers on typing/pasting
    ['new-khata-mobile', 'edit-khata-mobile', 'new-khata-opening-balance', 'new-khata-credit-limit', 'edit-khata-credit-limit'].forEach(id => {
      const el = $(id);
      if (el) {
        el.addEventListener('input', () => {
          const clean = digits(el.value);
          if (el.value !== clean) el.value = clean;
        });
      }
    });

    $('btn-new-khata-top')?.addEventListener('click', openNewKhataModal);
    $('btn-new-khata-ledger')?.addEventListener('click', openNewKhataModal);
    $('btn-new-khata-empty')?.addEventListener('click', openNewKhataModal);
    $('btn-khata-directory')?.addEventListener('click', () => showDirectoryView());
    $('btn-new-khata-dir')?.addEventListener('click', () => {
      $('khata-directory-dialog')?.close();
      openNewKhataModal();
    });
    $('btn-khata-edit')?.addEventListener('click', openEditKhataModal);
    $('btn-khata-print')?.addEventListener('click', printKhata);
    $('btn-khata-excel')?.addEventListener('click', exportKhataExcel);
    $('btn-khata-whatsapp')?.addEventListener('click', () => {
      const k = getActiveKhata();
      if (k) sendWhatsAppReminder(k);
    });
    $('khata-font-smaller')?.addEventListener('click', () => {
      khataFontSize = Math.max(10, khataFontSize - 1);
      try { localStorage.setItem('hisaab-khata-font', String(khataFontSize)); } catch {}
      applyKhataFont();
    });
    $('khata-font-larger')?.addEventListener('click', () => {
      khataFontSize = Math.min(22, khataFontSize + 1);
      try { localStorage.setItem('hisaab-khata-font', String(khataFontSize)); } catch {}
      applyKhataFont();
    });
    applyKhataFont();

    // In-Khata Entry Search, Type Filter & Quick Tag Chips
    let entrySearchTimer = null;
    $('khata-entry-search')?.addEventListener('input', e => {
      entrySearchQuery = digits((e.target.value || '').toLowerCase().trim());
      if (entrySearchTimer) clearTimeout(entrySearchTimer);
      entrySearchTimer = setTimeout(() => {
        const k = getActiveKhata();
        if (k) recalculate(k);
      }, 90);
    });
    document.querySelectorAll('.khata-type-pill').forEach(btn => {
      btn.addEventListener('click', () => {
        entryTypeFilter = btn.dataset.entryType || 'all';
        document.querySelectorAll('.khata-type-pill').forEach(b => b.classList.toggle('active', b === btn));
        const k = getActiveKhata();
        if (k) recalculate(k);
      });
    });
    document.querySelectorAll('.khata-quick-tag').forEach(btn => {
      btn.addEventListener('click', () => {
        const tag = btn.dataset.tag || '';
        const khata = getActiveKhata();
        if (!tag || !khata) return;
        let target = (lastFocusedDetailInput && document.body.contains(lastFocusedDetailInput) && !lastFocusedDetailInput.readOnly)
          ? lastFocusedDetailInput
          : null;
        if (!target) {
          const draft = ensureDraft(khata, { appendNode: true });
          const draftNode = draft ? rowNodes.get(draft.id) : null;
          target = draftNode?._els?.detailInput || draftNode?.querySelector('textarea') || null;
        }
        if (!target || target.readOnly) return;
        const cur = target.value.trim();
        target.value = cur ? `${cur} (${tag})` : `${tag} — `;
        target.focus();
        target.dispatchEvent(new Event('input', { bubbles: true }));
      });
    });

    // Customer Directory Action Buttons
    $('btn-khata-dir-print')?.addEventListener('click', () => printDirectoryReport());
    $('btn-khata-dir-excel')?.addEventListener('click', () => exportDirectoryExcel());

    // Receivables, Payables, Overdue & Temporary Category Filter Tabs
    $('tab-khata-all')?.addEventListener('click', () => setDirectoryFilter('all'));
    $('tab-khata-receivables')?.addEventListener('click', () => setDirectoryFilter('receivables'));
    $('tab-khata-payables')?.addEventListener('click', () => setDirectoryFilter('payables'));
    $('tab-khata-overdue')?.addEventListener('click', () => setDirectoryFilter('overdue'));
    $('tab-khata-temp')?.addEventListener('click', () => setDirectoryFilter('temp'));

    // =========================================================================
    // TEMPORARY RECEIVABLES & PAYABLES (عارضی لین دین) — WITH PARTIAL PAYMENTS
    // =========================================================================
    function getTempLedger() {
      const state = getState();
      if (!Array.isArray(state.tempLedger)) state.tempLedger = [];
      return state.tempLedger;
    }

    function computeTempSummary(item) {
      const total = parseAmount(item?.amount) || 0n;
      let paid = 0n;
      let hasDec = total % 100n !== 0n;
      const payments = Array.isArray(item?.payments) ? item.payments : [];
      for (const p of payments) {
        const pa = parseAmount(p?.amount) || 0n;
        paid += pa;
        if (pa % 100n !== 0n) hasDec = true;
      }
      const remaining = total > paid ? total - paid : 0n;
      const status = remaining === 0n ? 'settled' : (paid > 0n ? 'partial' : 'pending');
      return { total, paid, remaining, status, hasDec, paymentCount: payments.length };
    }

    function renderTempLedger() {
      const allItems = getTempLedger();
      const query = ($('khata-dir-search')?.value || '').toLowerCase().trim();
      let totalRecRem = 0n;
      let totalPayRem = 0n;
      let pendingCount = 0;
      let anyRecDec = false;
      let anyPayDec = false;

      const evaluated = allItems.map(item => {
        const sum = computeTempSummary(item);
        if (sum.remaining > 0n) {
          pendingCount++;
          if (item.type === 'receivable') {
            totalRecRem += sum.remaining;
            if (sum.hasDec) anyRecDec = true;
          } else {
            totalPayRem += sum.remaining;
            if (sum.hasDec) anyPayDec = true;
          }
        }
        return { item, sum };
      });

      if ($('temp-stat-receivable')) $('temp-stat-receivable').textContent = formatAmount(totalRecRem, { withDecimals: anyRecDec });
      if ($('temp-stat-payable')) $('temp-stat-payable').textContent = formatAmount(totalPayRem, { withDecimals: anyPayDec });
      if ($('temp-stat-pending-count')) $('temp-stat-pending-count').textContent = formatCount(pendingCount);
      if ($('badge-khata-temp-count')) $('badge-khata-temp-count').textContent = formatCount(pendingCount);

      let filtered = evaluated.filter(({ item, sum }) => {
        if (tempStatusFilter === 'pending' && sum.remaining === 0n) return false;
        if (tempStatusFilter === 'settled' && sum.remaining > 0n) return false;
        if (tempTypeFilter !== 'all' && item.type !== tempTypeFilter) return false;
        if (query) {
          const hay = `${item.name || ''} ${item.mobile || ''} ${item.note || ''}`.toLowerCase();
          if (!hay.includes(query)) return false;
        }
        return true;
      });

      // Newest first, with pending entries prioritized in 'all' view
      filtered.sort((a, b) => {
        if (tempStatusFilter === 'all') {
          const aPend = a.sum.remaining > 0n ? 0 : 1;
          const bPend = b.sum.remaining > 0n ? 0 : 1;
          if (aPend !== bPend) return aPend - bPend;
        }
        return String(b.item.date || '').localeCompare(String(a.item.date || ''));
      });

      const tbody = $('khata-temp-rows');
      const emptyEl = $('khata-temp-empty');
      if (!tbody) return;
      tbody.replaceChildren();

      let footTotal = 0n, footPaid = 0n, footRem = 0n, footDec = false;

      if (filtered.length === 0) {
        if (emptyEl) emptyEl.hidden = false;
      } else {
        if (emptyEl) emptyEl.hidden = true;
        const frag = document.createDocumentFragment();
        filtered.forEach(({ item, sum }, idx) => {
          footTotal += sum.total;
          footPaid += sum.paid;
          footRem += sum.remaining;
          if (sum.hasDec) footDec = true;

          const tr = document.createElement('tr');
          tr.className = `temp-row is-${item.type} is-${sum.status}`;

          const tdIdx = document.createElement('td');
          tdIdx.className = 'eng-num temp-td-idx';
          tdIdx.textContent = String(idx + 1);

          const tdDate = document.createElement('td');
          tdDate.className = 'temp-td-date';
          tdDate.textContent = formatDisplayDate(item.date);

          const tdName = document.createElement('td');
          tdName.className = 'temp-td-name';
          const strongName = document.createElement('strong');
          strongName.textContent = item.name;
          tdName.append(strongName);
          if (item.mobile) {
            const mob = document.createElement('span');
            mob.className = 'temp-sub-mobile eng-num';
            mob.textContent = item.mobile;
            tdName.append(mob);
          }

          const tdType = document.createElement('td');
          const typeBadge = document.createElement('span');
          typeBadge.className = `temp-type-badge is-${item.type}`;
          typeBadge.textContent = item.type === 'receivable' ? 'لینا ہے (وصولی)' : 'دینا ہے (ادائیگی)';
          tdType.append(typeBadge);

          const tdNote = document.createElement('td');
          tdNote.className = 'temp-td-note';
          tdNote.textContent = item.note || '—';

          const tdTotal = document.createElement('td');
          tdTotal.className = 'eng-num temp-td-num';
          tdTotal.textContent = formatAmount(sum.total, { withDecimals: sum.hasDec });

          const tdPaid = document.createElement('td');
          tdPaid.className = 'eng-num temp-td-num temp-td-paid';
          tdPaid.textContent = formatAmount(sum.paid, { withDecimals: sum.hasDec });
          if (sum.paymentCount > 0) {
            const pCount = document.createElement('span');
            pCount.className = 'temp-pay-count';
            pCount.textContent = `${formatCount(sum.paymentCount)} قسط`;
            tdPaid.append(pCount);
          }

          const tdRem = document.createElement('td');
          tdRem.className = `eng-num temp-td-num temp-td-rem is-${item.type}`;
          tdRem.textContent = formatAmount(sum.remaining, { withDecimals: sum.hasDec });

          const tdStatus = document.createElement('td');
          const stBadge = document.createElement('span');
          stBadge.className = `temp-status-badge is-${sum.status}`;
          stBadge.textContent = sum.status === 'settled' ? '✓ مکمل' : sum.status === 'partial' ? 'آدھی وصول/ادا' : 'باقی';
          tdStatus.append(stBadge);

          const tdAct = document.createElement('td');
          tdAct.className = 'temp-td-actions no-print';
          const actWrap = document.createElement('div');
          actWrap.className = 'temp-act-btns';

          const btnPay = document.createElement('button');
          btnPay.type = 'button';
          btnPay.className = 'btn-temp-pay';
          btnPay.textContent = sum.remaining > 0n ? '＋ قسط' : '📋 ریکارڈ';
          btnPay.title = sum.remaining > 0n ? 'آدھی رقم / قسط درج کریں یا قسطوں کا ریکارڈ دیکھیں' : 'قسطوں کا ریکارڈ دیکھیں یا دوبارہ کھولیں';
          btnPay.addEventListener('click', () => openTempPaymentDialog(item.id));
          actWrap.append(btnPay);

          if (sum.remaining > 0n) {
            const btnSettle = document.createElement('button');
            btnSettle.type = 'button';
            btnSettle.className = 'btn-temp-clear';
            btnSettle.textContent = '✓ کلیئر';
            btnSettle.title = 'پوری باقی رقم ایک کلک میں کلیئر کریں';
            btnSettle.addEventListener('click', () => quickSettleTempEntry(item.id));
            actWrap.append(btnSettle);
          }

          const btnEdit = document.createElement('button');
          btnEdit.type = 'button';
          btnEdit.className = 'btn-temp-edit';
          btnEdit.textContent = '✎';
          btnEdit.title = 'ترمیم کریں';
          btnEdit.addEventListener('click', () => openTempEntryDialog(item));
          actWrap.append(btnEdit);

          const btnDel = document.createElement('button');
          btnDel.type = 'button';
          btnDel.className = 'btn-temp-del';
          btnDel.textContent = '×';
          btnDel.title = 'حذف کریں';
          btnDel.addEventListener('click', () => deleteTempEntry(item.id));
          actWrap.append(btnDel);

          tdAct.append(actWrap);
          tr.append(tdIdx, tdDate, tdName, tdType, tdNote, tdTotal, tdPaid, tdRem, tdStatus, tdAct);
          frag.append(tr);
        });
        tbody.append(frag);
      }

      if ($('temp-foot-total')) $('temp-foot-total').textContent = formatAmount(footTotal, { withDecimals: footDec });
      if ($('temp-foot-paid')) $('temp-foot-paid').textContent = formatAmount(footPaid, { withDecimals: footDec });
      if ($('temp-foot-rem')) $('temp-foot-rem').textContent = formatAmount(footRem, { withDecimals: footDec });
    }

    function openTempEntryDialog(entry = null) {
      const dlg = $('temp-entry-dialog');
      if (!dlg) return;
      $('temp-entry-error').textContent = '';
      $('temp-entry-dialog-title').textContent = entry ? 'عارضی اندراج میں ترمیم' : 'نیا عارضی اندراج';
      $('temp-entry-id').value = entry ? entry.id : '';
      $('temp-entry-name').value = entry ? entry.name : '';
      $('temp-entry-mobile').value = entry ? (entry.mobile || '') : '';
      $('temp-entry-type').value = entry ? entry.type : 'receivable';
      $('temp-entry-amount').value = entry ? entry.amount : '';
      $('temp-entry-date').value = entry ? entry.date : getToday();
      $('temp-entry-note').value = entry ? (entry.note || '') : '';
      if (typeof dlg.showModal === 'function') dlg.showModal();
      else dlg.setAttribute('open', '');
      $('temp-entry-name')?.focus();
    }

    async function quickSettleTempEntry(entryId) {
      const list = getTempLedger();
      const entry = list.find(e => e.id === entryId);
      if (!entry) return;
      const sum = computeTempSummary(entry);
      if (sum.remaining <= 0n) return;
      const remStr = minorToDecimalString(sum.remaining);
      const label = entry.type === 'receivable' ? 'وصول' : 'ادا';
      const msg = `کیا "${entry.name}" کی پوری باقی رقم (${formatAmount(sum.remaining, { withDecimals: sum.hasDec })}) ${label} ہو چکی ہے؟`;
      const ok = typeof window.ui_confirm === 'function' ? await window.ui_confirm(msg) : window.confirm(msg);
      if (!ok) return;
      if (!Array.isArray(entry.payments)) entry.payments = [];
      entry.payments.push({
        id: uuid(),
        date: getToday(),
        amount: remStr,
        note: 'مکمل کلیئر'
      });
      save();
      renderTempLedger();
    }

    async function deleteTempEntry(entryId) {
      const list = getTempLedger();
      const idx = list.findIndex(e => e.id === entryId);
      if (idx === -1) return;
      const msg = `کیا آپ واقعی "${list[idx].name}" کا یہ عارضی اندراج حذف کرنا چاہتے ہیں؟`;
      const ok = typeof window.ui_confirm === 'function' ? await window.ui_confirm(msg) : window.confirm(msg);
      if (!ok) return;
      list.splice(idx, 1);
      save();
      renderTempLedger();
    }

    function openTempPaymentDialog(entryId) {
      const dlg = $('temp-payment-dialog');
      const entry = getTempLedger().find(e => e.id === entryId);
      if (!dlg || !entry) return;
      editingTempPaymentId = null;
      renderTempPaymentDialogContent(entry);
      if (!dlg.open) {
        if (typeof dlg.showModal === 'function') dlg.showModal();
        else dlg.setAttribute('open', '');
      }
      if (computeTempSummary(entry).remaining > 0n) $('temp-pay-amount')?.focus();
    }

    function renderTempPaymentDialogContent(entry) {
      const sum = computeTempSummary(entry);
      const payments = Array.isArray(entry.payments) ? entry.payments : [];
      const editingPayment = editingTempPaymentId
        ? payments.find(p => p.id === editingTempPaymentId) || null
        : null;
      if (editingTempPaymentId && !editingPayment) editingTempPaymentId = null;

      const typeLabel = entry.type === 'receivable' ? 'لینا ہے (وصولی)' : 'دینا ہے (ادائیگی)';
      $('temp-payment-subtitle').textContent = `${entry.name} — ${typeLabel}`;
      $('temp-pay-entry-id').value = entry.id;
      $('temp-pay-total').textContent = formatAmount(sum.total, { withDecimals: sum.hasDec });
      $('temp-pay-paid').textContent = formatAmount(sum.paid, { withDecimals: sum.hasDec });
      $('temp-pay-rem').textContent = formatAmount(sum.remaining, { withDecimals: sum.hasDec });
      $('temp-pay-error').textContent = '';

      if (editingPayment) {
        const editAmt = parseAmount(editingPayment.amount) || 0n;
        const rawEditAmt = minorToDecimalString(editAmt);
        $('temp-pay-amount').value = editAmt % 100n === 0n ? rawEditAmt.replace(/\.00$/, '') : rawEditAmt;
        $('temp-pay-date').value = editingPayment.date || getToday();
        $('temp-pay-note').value = editingPayment.note || '';
      } else {
        $('temp-pay-amount').value = '';
        $('temp-pay-date').value = getToday();
        $('temp-pay-note').value = '';
      }

      const form = $('temp-payment-form');
      if (form) {
        form.hidden = !editingPayment && sum.remaining === 0n;
        form.classList.toggle('is-editing-payment', !!editingPayment);
      }
      const fullBtn = $('btn-temp-pay-full');
      if (fullBtn) fullBtn.hidden = !!editingPayment || sum.remaining === 0n;
      const cancelBtn = $('btn-temp-pay-cancel');
      if (cancelBtn) cancelBtn.hidden = !editingPayment;
      const submitBtn = $('btn-temp-pay-submit');
      if (submitBtn) submitBtn.textContent = editingPayment ? '✓ قسط اپڈیٹ کریں' : '＋ قسط محفوظ کریں';

      const histList = $('temp-pay-history-list');
      if (!histList) return;
      histList.replaceChildren();
      if (payments.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'temp-pay-empty';
        empty.textContent = 'ابھی کوئی قسط یا ادائیگی درج نہیں ہوئی۔';
        histList.append(empty);
      } else {
        payments.forEach(p => {
          const row = document.createElement('div');
          row.className = 'temp-pay-hist-item' + (p.id === editingTempPaymentId ? ' is-editing' : '');
          const info = document.createElement('div');
          info.className = 'temp-pay-hist-info';
          const amt = parseAmount(p.amount) || 0n;
          const strong = document.createElement('strong');
          strong.className = 'eng-num';
          strong.textContent = formatAmount(amt, { withDecimals: amt % 100n !== 0n });
          const meta = document.createElement('span');
          meta.textContent = `${formatDisplayDate(p.date)}${p.note ? ' • ' + p.note : ''}`;
          info.append(strong, meta);

          const actions = document.createElement('div');
          actions.className = 'temp-pay-hist-actions';

          const editBtn = document.createElement('button');
          editBtn.type = 'button';
          editBtn.className = 'btn-temp-hist-edit';
          editBtn.textContent = p.id === editingTempPaymentId ? '✎ زیرِ ترمیم' : '✏️ ترمیم';
          editBtn.title = 'اس وصول/ادا شدہ قسط میں ترمیم کریں';
          editBtn.addEventListener('click', () => {
            editingTempPaymentId = p.id;
            renderTempPaymentDialogContent(entry);
            const amtInput = $('temp-pay-amount');
            amtInput?.focus();
            amtInput?.select?.();
          });

          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'btn-temp-hist-del';
          delBtn.textContent = '× حذف';
          delBtn.title = 'یہ قسط حذف کریں (باقی رقم خودکار اپڈیٹ ہوگی)';
          delBtn.addEventListener('click', async () => {
            const msg = 'کیا یہ قسط حذف کرنی ہے؟ باقی رقم خودکار واپس آجائے گی۔';
            const ok = typeof window.ui_confirm === 'function'
              ? await window.ui_confirm(msg)
              : window.confirm(msg);
            if (!ok) return;
            if (editingTempPaymentId === p.id) editingTempPaymentId = null;
            const idx = entry.payments.findIndex(x => x.id === p.id);
            if (idx !== -1) entry.payments.splice(idx, 1);
            save();
            renderTempPaymentDialogContent(entry);
            renderTempLedger();
          });

          actions.append(editBtn, delBtn);
          row.append(info, actions);
          histList.append(row);
        });
      }
    }

    async function printTempLedger(options = {}) {
      const list = getTempLedger();
      if (!list.length) {
        alert('پرنٹ کرنے کے لیے کوئی عارضی اندراج موجود نہیں ہے۔');
        return;
      }
      renderTempLedger();
      const titleEl = $('khata-temp-print-title');
      const metaEl = $('khata-temp-print-meta');
      const statusText = tempStatusFilter === 'pending' ? 'پینڈنگ (باقی)' : tempStatusFilter === 'settled' ? 'مکمل (کلیئر)' : 'تمام انٹریاں';
      const typeText = tempTypeFilter === 'receivable' ? 'صرف لینا ہے' : tempTypeFilter === 'payable' ? 'صرف دینا ہے' : 'وصولی و ادائیگی';
      if (titleEl) titleEl.textContent = `عارضی لین دین رپورٹ — ${typeText} (${statusText})`;
      if (metaEl) metaEl.textContent = `تاریخ پرنٹ: ${formatDisplayDate(getToday())}`;

      await document.fonts.ready;
      const restoreTheme = typeof window.prepareForPrintTheme === 'function' ? window.prepareForPrintTheme() : null;
      document.body.classList.add('khata-temp-print-mode');
      const cleanup = () => {
        document.body.classList.remove('khata-temp-print-mode');
        restoreTheme?.();
      };

      if (window.electronAPI?.previewPDF) {
        if (document.body.inert) {
          cleanup();
          return;
        }
        document.body.inert = true;
        try {
          const fileName = `عارضی_کھاتہ_${getToday()}.pdf`;
          const result = (options?.shareAnywhere && window.electronAPI?.sharePDFAnywhere)
            ? await window.electronAPI.sharePDFAnywhere(fileName, { landscape: false })
            : (options?.shareWhatsApp && window.electronAPI?.sharePDFWhatsApp)
              ? await window.electronAPI.sharePDFWhatsApp(fileName, { landscape: false, phone: options.phone, text: options.text })
              : options?.savePDF && window.electronAPI?.savePDF
                ? await window.electronAPI.savePDF(fileName, { landscape: false })
                : await window.electronAPI.previewPDF({ landscape: false });
          if (result?.status === 'error') {
            alert('پرنٹ پیش منظر نہیں کھل سکا۔ دوبارہ کوشش کریں۔');
          }
          return result;
        } catch (_) {
          alert('پرنٹ پیش منظر نہیں کھل سکا۔ دوبارہ کوشش کریں۔');
        } finally {
          document.body.inert = false;
          cleanup();
        }
        return;
      }

      try {
        window.print();
      } finally {
        cleanup();
      }
    }

    function exportTempLedgerExcel() {
      if (typeof exportSheet !== 'function') return;
      const list = getTempLedger();
      if (!list.length) {
        alert('ایکسپورٹ کرنے کے لیے کوئی عارضی اندراج موجود نہیں ہے۔');
        return;
      }
      let sumTotal = 0n, sumPaid = 0n, sumRem = 0n;
      const dataRows = list.map((item, idx) => {
        const sum = computeTempSummary(item);
        sumTotal += sum.total;
        sumPaid += sum.paid;
        sumRem += sum.remaining;
        return [
          idx + 1,
          item.date,
          item.name,
          item.mobile || '',
          item.type === 'receivable' ? 'لینا ہے (وصولی)' : 'دینا ہے (ادائیگی)',
          item.note || '',
          { number: minorToDecimalString(sum.total) },
          { number: minorToDecimalString(sum.paid) },
          { number: minorToDecimalString(sum.remaining) },
          sum.status === 'settled' ? 'مکمل' : sum.status === 'partial' ? 'آدھی' : 'باقی'
        ];
      });
      const sheetRows = [
        ['#', 'تاریخ', 'نام', 'موبائیل', 'قسم', 'تفصیل', 'کل رقم', 'وصول / ادا', 'باقی رقم', 'حالت'],
        ...dataRows,
        ['', '', 'کل میزان', '', '', '', { number: minorToDecimalString(sumTotal) }, { number: minorToDecimalString(sumPaid) }, { number: minorToDecimalString(sumRem) }, '']
      ];
      exportSheet(sheetRows, `عارضی_لین_دین_${getToday()}.xlsx`);
    }

    $('btn-temp-add')?.addEventListener('click', () => openTempEntryDialog(null));
    $('btn-close-temp-entry')?.addEventListener('click', () => $('temp-entry-dialog')?.close());
    $('btn-cancel-temp-entry')?.addEventListener('click', () => $('temp-entry-dialog')?.close());
    $('btn-close-temp-payment')?.addEventListener('click', () => $('temp-payment-dialog')?.close());
    $('btn-temp-print')?.addEventListener('click', printTempLedger);
    $('btn-temp-excel')?.addEventListener('click', exportTempLedgerExcel);

    document.querySelectorAll('.temp-filter-pill').forEach(btn => {
      btn.addEventListener('click', () => {
        tempStatusFilter = btn.dataset.tempStatus || 'pending';
        document.querySelectorAll('.temp-filter-pill').forEach(b => b.classList.toggle('active', b === btn));
        renderTempLedger();
      });
    });

    $('temp-type-filter')?.addEventListener('change', e => {
      tempTypeFilter = e.target.value || 'all';
      renderTempLedger();
    });

    $('temp-entry-form')?.addEventListener('submit', e => {
      e.preventDefault();
      const errEl = $('temp-entry-error');
      const id = $('temp-entry-id').value.trim();
      const name = formatAllah($('temp-entry-name').value.trim());
      const mobile = digits($('temp-entry-mobile').value.trim()).slice(0, 40);
      const type = $('temp-entry-type').value === 'payable' ? 'payable' : 'receivable';
      const rawAmt = $('temp-entry-amount').value.trim();
      const amt = parseAmount(rawAmt);
      const date = $('temp-entry-date').value.trim() || getToday();
      const note = formatAllah($('temp-entry-note').value.trim()).slice(0, 500);

      if (!name) { errEl.textContent = 'برائے کرم نام درج کریں۔'; $('temp-entry-name').focus(); return; }
      if (amt === null || amt <= 0n) { errEl.textContent = 'برائے کرم درست رقم درج کریں (صفر سے زیادہ)۔'; $('temp-entry-amount').focus(); return; }
      if (!validDate(date)) { errEl.textContent = 'درست تاریخ منتخب کریں۔'; $('temp-entry-date').focus(); return; }

      const list = getTempLedger();
      const cleanAmt = minorToDecimalString(amt);
      if (id) {
        const existing = list.find(x => x.id === id);
        if (existing) {
          const existingSum = computeTempSummary(existing);
          if (amt < existingSum.paid) {
            errEl.textContent = `کل رقم پہلے سے وصول/ادا شدہ رقم (${formatAmount(existingSum.paid, { withDecimals: existingSum.hasDec })}) سے کم نہیں ہو سکتی۔`;
            $('temp-entry-amount').focus();
            return;
          }
          existing.name = name;
          existing.mobile = mobile;
          existing.type = type;
          existing.amount = cleanAmt;
          existing.date = date;
          existing.note = note;
        }
      } else {
        list.unshift({
          id: uuid(),
          name,
          mobile,
          type,
          amount: cleanAmt,
          date,
          note,
          payments: []
        });
      }
      save();
      $('temp-entry-dialog')?.close();
      renderTempLedger();
    });

    $('temp-payment-form')?.addEventListener('submit', e => {
      e.preventDefault();
      const errEl = $('temp-pay-error');
      const entryId = $('temp-pay-entry-id').value;
      const entry = getTempLedger().find(x => x.id === entryId);
      if (!entry) return;
      const sum = computeTempSummary(entry);
      const amt = parseAmount($('temp-pay-amount').value.trim());
      const date = $('temp-pay-date').value.trim() || getToday();
      const note = formatAllah($('temp-pay-note').value.trim()).slice(0, 300);

      if (amt === null || amt <= 0n) { errEl.textContent = 'برائے کرم درست قسط رقم درج کریں۔'; $('temp-pay-amount').focus(); return; }
      if (!validDate(date)) { errEl.textContent = 'درست تاریخ منتخب کریں۔'; return; }

      if (!Array.isArray(entry.payments)) entry.payments = [];

      if (editingTempPaymentId) {
        const targetPay = entry.payments.find(p => p.id === editingTempPaymentId);
        if (!targetPay) {
          editingTempPaymentId = null;
          renderTempPaymentDialogContent(entry);
          return;
        }
        const oldAmt = parseAmount(targetPay.amount) || 0n;
        const maxAllowed = sum.remaining + oldAmt;
        if (amt > maxAllowed) {
          errEl.textContent = `رقم کل باقی گنجائش (${formatAmount(maxAllowed, { withDecimals: sum.hasDec || maxAllowed % 100n !== 0n })}) سے زیادہ نہیں ہو سکتی۔`;
          $('temp-pay-amount').focus();
          return;
        }
        targetPay.amount = minorToDecimalString(amt);
        targetPay.date = date;
        targetPay.note = note;
        editingTempPaymentId = null;
      } else {
        if (amt > sum.remaining) {
          errEl.textContent = `رقم باقی رقم (${formatAmount(sum.remaining, { withDecimals: sum.hasDec })}) سے زیادہ نہیں ہو سکتی۔`;
          $('temp-pay-amount').focus();
          return;
        }
        entry.payments.push({ id: uuid(), date, amount: minorToDecimalString(amt), note });
      }
      save();
      renderTempPaymentDialogContent(entry);
      renderTempLedger();
    });

    $('btn-temp-pay-cancel')?.addEventListener('click', () => {
      editingTempPaymentId = null;
      const entryId = $('temp-pay-entry-id').value;
      const entry = getTempLedger().find(x => x.id === entryId);
      if (entry) renderTempPaymentDialogContent(entry);
    });

    $('temp-payment-dialog')?.addEventListener('close', () => {
      editingTempPaymentId = null;
    });

    $('btn-temp-pay-full')?.addEventListener('click', () => {
      const entryId = $('temp-pay-entry-id').value;
      const entry = getTempLedger().find(x => x.id === entryId);
      if (!entry) return;
      const sum = computeTempSummary(entry);
      if (sum.remaining <= 0n) return;
      const date = $('temp-pay-date').value.trim() || getToday();
      const note = formatAllah($('temp-pay-note').value.trim()).slice(0, 300) || 'مکمل کلیئر';
      if (!Array.isArray(entry.payments)) entry.payments = [];
      entry.payments.push({ id: uuid(), date, amount: minorToDecimalString(sum.remaining), note });
      save();
      renderTempPaymentDialogContent(entry);
      renderTempLedger();
    });
    $('khata-dir-sort')?.addEventListener('change', e => {
      directorySort = e.target.value || 'default';
      try { localStorage.setItem('hisaab-khata-sort', directorySort); } catch (_) {}
      renderDirectory();
    });

    // Directory Overview Stat Cards are display-only (non-clickable)

    // Customer Ledger Date Filter Events
    const filterFromInput = $('khata-filter-from');
    const filterToInput = $('khata-filter-to');
    const filterTodayBtn = $('btn-khata-filter-today');
    const filterClearBtn = $('btn-khata-filter-clear');

    filterFromInput?.addEventListener('change', () => {
      const fromVal = filterFromInput.value;
      if (fromVal && (!filterToInput.value || filterToInput.value < fromVal)) {
        filterToInput.value = fromVal;
      }
      setDateFilter(filterFromInput.value, filterToInput.value);
    });

    filterToInput?.addEventListener('change', () => {
      const toVal = filterToInput.value;
      if (toVal && (!filterFromInput.value || filterFromInput.value > toVal)) {
        filterFromInput.value = toVal;
      }
      setDateFilter(filterFromInput.value, filterToInput.value);
    });

    filterTodayBtn?.addEventListener('click', () => {
      const today = getToday();
      if (filterFromInput) filterFromInput.value = today;
      if (filterToInput) filterToInput.value = today;
      setDateFilter(today, today);
    });

    filterClearBtn?.addEventListener('click', () => {
      if (filterFromInput) filterFromInput.value = '';
      if (filterToInput) filterToInput.value = '';
      setDateFilter('', '');
    });

    $('btn-khata-delete')?.addEventListener('click', async () => {
      const khata = getActiveKhata();
      if (!khata) return;
      const msg = `کیا آپ واقعی کھاتہ "${khata.name} (${khata.code})" حذف کرنا چاہتے ہیں؟\n\nاس کے تمام اندراجات مستقل طور پر مٹ جائیں گے۔`;
      const ok = typeof window.ui_confirm === 'function' ? await window.ui_confirm(msg) : confirm(msg);
      if (!ok) return;

      const list = getKhatas();
      const idx = list.findIndex(k => k.id === khata.id);
      if (idx !== -1) list.splice(idx, 1);
      selectKhata(null);
      save();
      showDirectoryView();
    });

    // Form Submission: New Khata
    $('new-khata-form')?.addEventListener('submit', e => {
      e.preventDefault();
      const code = ($('new-khata-code')?.value || '').trim() || nextKhataCode();
      const name = ($('new-khata-name')?.value || '').trim();
      const mobile = digits($('new-khata-mobile')?.value || '').trim();
      const address = ($('new-khata-address')?.value || '').trim();
      const currency = 'pkr';
      const openBal = parseAmount($('new-khata-opening-balance')?.value || '');
      const openType = $('new-khata-opening-type')?.value;
      const rawCreditLimit = digits($('new-khata-credit-limit')?.value || '').trim();
      const parsedLimit = rawCreditLimit ? parseAmount(rawCreditLimit) : null;

      if (!name) {
        alert('براہ کرم گاہک کا نام درج کریں۔');
        return;
      }
      if ($('new-khata-opening-balance')?.value.trim() && openBal === null) {
        alert('افتتاحی بقایا درست رقم میں درج کریں۔');
        return;
      }
      if (rawCreditLimit && parsedLimit === null) {
        alert('ادھار کی حد (Credit Limit) درست رقم میں درج کریں۔');
        return;
      }

      const list = getKhatas();
      if (list.some(k => k.code.trim().toUpperCase() === code.toUpperCase())) {
        alert('یہ کھاتہ کوڈ پہلے سے موجود ہے۔ براہ کرم دوسرا کوڈ استعمال کریں۔');
        return;
      }
      const newKhata = {
        id: uuid(),
        code,
        name,
        mobile,
        address,
        currency,
        ...(openBal !== null && openBal > 0n ? {
          openingBalance: formatAmount(openBal),
          openingType: openType === 'credit' ? 'credit' : 'debit',
          openingDate: getToday()
        } : {}),
        ...(parsedLimit !== null && parsedLimit > 0n ? { creditLimit: formatAmount(parsedLimit) } : {}),
        rows: []
      };

      list.push(newKhata);
      save();
      $('new-khata-dialog')?.close();
      showLedgerView(newKhata.id);
    });

    // Form Submission: Edit Khata
    $('edit-khata-form')?.addEventListener('submit', e => {
      e.preventDefault();
      const khata = getActiveKhata();
      if (!khata) return;

      const code = ($('edit-khata-code')?.value || '').trim();
      const name = ($('edit-khata-name')?.value || '').trim();
      const mobile = digits($('edit-khata-mobile')?.value || '').trim();
      const address = ($('edit-khata-address')?.value || '').trim();
      const rawCreditLimit = digits($('edit-khata-credit-limit')?.value || '').trim();
      const parsedLimit = rawCreditLimit ? parseAmount(rawCreditLimit) : null;

      if (!name) {
        alert('براہ کرم گاہک کا نام درج کریں۔');
        return;
      }
      if (rawCreditLimit && parsedLimit === null) {
        alert('ادھار کی حد (Credit Limit) درست رقم میں درج کریں۔');
        return;
      }

      const list = getKhatas();
      if (code && list.some(k => k.id !== khata.id && k.code.trim().toUpperCase() === code.toUpperCase())) {
        alert('یہ کھاتہ کوڈ پہلے سے کسی دوسرے گاہک کے لیے موجود ہے۔');
        return;
      }

      khata.code = code || khata.code;
      khata.name = name;
      khata.mobile = mobile;
      khata.address = address;
      if (parsedLimit !== null && parsedLimit > 0n) {
        khata.creditLimit = formatAmount(parsedLimit);
      } else {
        delete khata.creditLimit;
      }

      save();
      $('edit-khata-dialog')?.close();
      renderActiveKhata();
    });

    // Quick Search in Ledger View
    $('khata-search')?.addEventListener('input', e => {
      const q = digits(e.target.value.toLowerCase().trim());
      if (!q) return;
      const list = getKhatas();
      const match = list.find(k =>
        k.code.toLowerCase().includes(q) ||
        k.name.toLowerCase().includes(q) ||
        (k.mobile && k.mobile.includes(q)) ||
        (k.address && k.address.toLowerCase().includes(q))
      );
      if (match && match.id !== activeKhataId) {
        showLedgerView(match.id);
      }
    });

    // Directory Page Live Filter & Search
    let khataDirSearchTimer = null;
    $('khata-dir-search')?.addEventListener('input', () => {
      clearTimeout(khataDirSearchTimer);
      khataDirSearchTimer = setTimeout(() => {
        khataDirSearchTimer = null;
        renderDirectory();
      }, 90);
    });

    $('khata-dir-search-clear')?.addEventListener('click', () => {
      const search = $('khata-dir-search');
      if (!search) return;
      search.value = '';
      renderDirectory();
      search.focus();
    });

    $('khata-dir-search')?.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const rows = Array.from($('khata-dir-rows')?.children || []).filter(tr => tr.onclick);
        if (rows.length === 1) {
          rows[0].click();
        }
      }
    });

    // App always opens on the Register (اندراج رجسٹر) by default; last workspace is not restored.

    return {
      isActive: () => document.body.classList.contains('khata-view'),
      setPage,
      render: () => {
        if ($('khata-directory-view') && !$('khata-directory-view').hidden) {
          renderDirectory();
        } else {
          renderActiveKhata();
        }
      },
      showDirectory: showDirectoryView,
      showLedger: showLedgerView,
      print,
      printKhata,
      printDirectory: printDirectoryReport,
      exportExcel,
      exportKhataExcel,
      exportDirectoryExcel,
      setDirectoryFilter,
      getDirectoryFilter: () => directoryFilter,
      setDateFilter,
      getDateFilter: () => ({ from: dateFilterFrom, to: dateFilterTo }),
      clearDateFilter: () => setDateFilter('', ''),
      getFilterPeriodText,
      getShareData: () => {
        const isDir = $('khata-directory-view') && !$('khata-directory-view').hidden;
        if (isDir) {
          const isTemp = directoryFilter === 'temp';
          if (isTemp) {
            const list = getTempLedger();
            return {
              valid: list.length > 0,
              fileName: `عارضی_کھاتہ_${getToday()}.pdf`,
              landscape: false,
              phone: '',
              summaryText: `*عارضی کھاتہ رپورٹ*\nتاریخ: ${getToday()}\nکل اندراجات: ${list.length}`
            };
          }
          const rows = getKhatas();
          return {
            valid: rows.length > 0,
            fileName: `کسٹمرز_رپورٹ_${getToday()}.pdf`,
            landscape: false,
            phone: '',
            summaryText: `*کسٹمرز کھاتہ رپورٹ*\nتاریخ: ${getToday()}\nکل کھاتے: ${rows.length}`
          };
        }
        const k = activeKhata();
        if (!k) return { valid: false, fileName: `کھاتہ_${getToday()}.pdf`, landscape: false, phone: '', summaryText: '' };
        const ev = evaluateKhata(k);
        const balStr = ev.running === 0n ? 'برابر (0)' : `${formatBalance(ev.running)} (${ev.running > 0n ? 'وصولی' : 'ادائیگی'})`;
        return {
          valid: true,
          fileName: `لیجر_${(k.name || 'کھاتہ').replace(/[<>:"/\\|?*]/g, '_')}_${getToday()}.pdf`,
          landscape: false,
          phone: k.mobile || '',
          summaryText: [
            `*کسٹمر کھاتہ لیجر*`,
            `نام: ${k.name} (${k.code || ''})`,
            `تاریخ: ${getToday()}`,
            `موجودہ بقایا: ${balStr}`
          ].join('\n')
        };
      }
    };
  }

  function normalizeTempLedger(raw, fallbackDate = new Date().toISOString().slice(0, 10)) {
    if (!Array.isArray(raw)) return [];
    const ids = new Set();
    const out = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const name = typeof item.name === 'string' ? formatAllah(item.name.trim()).slice(0, 200) : '';
      if (!name) continue;
      const amt = parseAmount(item.amount);
      if (amt === null || amt <= 0n) continue;
      const id = typeof item.id === 'string' && item.id.trim() && item.id.length < 100 && !ids.has(item.id) ? item.id.trim() : uuid();
      ids.add(id);
      const payIds = new Set();
      const payments = [];
      if (Array.isArray(item.payments)) {
        for (const p of item.payments) {
          if (!p || typeof p !== 'object') continue;
          const pa = parseAmount(p.amount);
          if (pa === null || pa <= 0n) continue;
          const pid = typeof p.id === 'string' && p.id.trim() && p.id.length < 100 && !payIds.has(p.id) ? p.id.trim() : uuid();
          payIds.add(pid);
          payments.push({
            id: pid,
            date: validDate(p.date) ? p.date : fallbackDate,
            amount: minorToDecimalString(pa),
            note: typeof p.note === 'string' ? formatAllah(p.note.trim()).slice(0, 300) : ''
          });
        }
      }
      out.push({
        id,
        name,
        mobile: typeof item.mobile === 'string' ? digits(item.mobile.trim()).slice(0, 40) : '',
        type: item.type === 'payable' ? 'payable' : 'receivable',
        amount: minorToDecimalString(amt),
        date: validDate(item.date) ? item.date : fallbackDate,
        note: typeof item.note === 'string' ? formatAllah(item.note.trim()).slice(0, 500) : '',
        payments
      });
    }
    return out;
  }

  window.HisaabKhata = { normalize, mount };
  window.HisaabKhata.normalizeTempLedger = normalizeTempLedger;
})();

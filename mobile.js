/* ==========================================================================
   HISAAB — MOBILE-FIRST INTERACTIVE CONTROLLER (<= 768px)
   Dormant on Desktop (> 768px) and Print. Zero duplicate business logic:
   syncs live DOM with existing app.js / journal.js / khata.js engines.
   ========================================================================== */
(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const mq = window.matchMedia('(max-width: 768px)');
  const expandedIds = new Set();
  let editingRowId = null;
  let rafScheduled = false;

  const isMobile = () => mq.matches;

  function formatShortDate(iso) {
    if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return 'آج';
    const now = new Date();
    const todayIso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const [y, m, d] = iso.split('-');
    return iso === todayIso ? `آج (${d}-${m})` : `${d}-${m}-${y}`;
  }

  function syncThemeIcon() {
    const icon = $('m-theme-icon');
    if (!icon) return;
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    icon.textContent = isDark ? '☀️' : '🌙';
  }

  function syncSaveDot() {
    const dot = $('m-save-dot');
    const badge = $('save-state');
    if (!dot || !badge) return;
    const txt = badge.textContent || '';
    dot.title = txt;
    dot.classList.toggle('is-error', badge.classList.contains('error') || /ناکام|مسئلہ|خرابی/.test(txt));
    dot.classList.toggle('is-saving', /محفوظ ہو رہا|سنک/.test(txt));
  }

  function syncDateAndTotals() {
    const dateInput = $('date');
    if (dateInput && $('m-date-pill-text')) {
      $('m-date-pill-text').textContent = formatShortDate(dateInput.value);
    }
    if (dateInput && $('m-filter-date') && document.activeElement !== $('m-filter-date')) {
      $('m-filter-date').value = dateInput.value || '';
    }
    if ($('start-serial') && $('m-start-serial-input') && document.activeElement !== $('m-start-serial-input')) {
      $('m-start-serial-input').value = $('start-serial').value || '1';
    }

    const aed = $('total-aed')?.textContent?.trim() || '0';
    const pkrRaw = ($('total-pkr')?.textContent || '0').replace(/[()]/g, '').trim();
    const bal = $('total-balance')?.textContent?.trim() || '0';
    const ordersRaw = ($('total-orders-count')?.textContent || '0').replace(/[^\d]/g, '') || '0';
    const currLbl = $('th-currency')?.textContent?.trim() || 'روپیہ';

    if ($('m-sum-aed')) $('m-sum-aed').textContent = aed;
    if ($('m-sum-pkr')) $('m-sum-pkr').textContent = pkrRaw.split('\n')[0] || '0';
    if ($('m-sum-bal')) $('m-sum-bal').textContent = bal;
    if ($('m-sum-cnt')) $('m-sum-cnt').textContent = ordersRaw;
    if ($('m-sum-lbl-curr')) $('m-sum-lbl-curr').textContent = currLbl;

    const diffBadge = $('audit-diff-badge');
    const miniBadge = $('m-audit-pill-badge');
    if (miniBadge) {
      if (diffBadge && !diffBadge.hidden && diffBadge.textContent.trim()) {
        miniBadge.textContent = diffBadge.textContent.trim();
      } else {
        miniBadge.textContent = $('audit-status-text')?.textContent?.trim() || 'ریٹ';
      }
    }
  }

  function syncBottomNavActive() {
    const isJournal = document.body.classList.contains('journal-view');
    const isKhata = document.body.classList.contains('khata-view');
    const isDash = document.body.classList.contains('dashboard-view');
    const activeKey = isDash ? 'more' : isJournal ? 'journal' : isKhata ? 'khata' : 'register';
    document.querySelectorAll('#mobile-bottom-nav .m-nav-item').forEach(btn => {
      const isAct = btn.dataset.mNav === activeKey;
      btn.classList.toggle('active', isAct);
      if (isAct) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    });

    const stickySum = $('mobile-sticky-summary');
    if (stickySum) stickySum.hidden = isJournal || isKhata || isDash;

    const searchBtn = $('m-search-toggle');
    if (searchBtn) searchBtn.hidden = isJournal || isKhata || isDash;
    if ((isJournal || isKhata || isDash) && $('mobile-search-bar')) {
      $('mobile-search-bar').hidden = true;
      searchBtn?.setAttribute('aria-expanded', 'false');
    }

    const fab = $('mobile-fab');
    if (fab) {
      fab.setAttribute(
        'aria-label',
        isKhata ? 'نیا کسٹمر یا اندراج شامل کریں' : isJournal ? 'روزنامچہ میں نیا اندراج' : 'نیا اندراج شامل کریں'
      );
    }
  }

  function readRowData(tr) {
    const getVal = field => {
      const el = tr.querySelector(`[data-field="${field}"]`);
      return el ? String(el.value || '').trim() : '';
    };
    const serial = tr.querySelector('.serial-num')?.textContent?.trim() || tr.querySelector('td.number')?.textContent?.trim() || '';
    const rowDate = tr.querySelector('.row-date')?.textContent?.trim() || '';
    const words = tr.querySelector('.col-words')?.textContent?.trim() || '';
    const branchSel = tr.querySelector('[data-field="branch"]');
    const branchLabel = branchSel && branchSel.selectedIndex >= 0
      ? (branchSel.options[branchSel.selectedIndex]?.textContent?.trim() || branchSel.value || '')
      : '';
    return {
      id: tr.dataset.id || '',
      serial,
      rowDate,
      words,
      sender: getVal('sender'),
      mobile: getVal('mobile'),
      receiver: getVal('receiver'),
      place: getVal('place'),
      branch: getVal('branch'),
      branchLabel,
      balance: getVal('balance'),
      balanceType: getVal('balanceType'),
      aed: getVal('aed'),
      pkr: getVal('pkr'),
      isLocked: tr.classList.contains('row-locked'),
      hasDelete: !!tr.querySelector('.delete'),
      hasTransfer: !!tr.querySelector('.move-party-btn'),
      hasEdit: !!tr.querySelector('.row-edit-btn')
    };
  }

  function isPopulatedRow(d) {
    return Boolean(d.hasDelete || d.sender || d.receiver || d.mobile || d.place || d.aed || d.pkr || d.balance);
  }

  function makeSvg(kind) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '17');
    svg.setAttribute('height', '17');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const paths = {
      edit: ['M12 20h9', 'M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4 12.5-12.5z'],
      transfer: ['M17 3l4 4-4 4', 'M3 7h18', 'M7 21l-4-4 4-4', 'M21 17H3'],
      delete: ['M3 6h18', 'M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2', 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6', 'M10 11v6', 'M14 11v6']
    }[kind] || [];
    for (const d of paths) {
      const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      p.setAttribute('d', d);
      svg.append(p);
    }
    return svg;
  }

  function renderRegisterCards() {
    const container = $('mobile-register-cards');
    const tbody = $('rows');
    if (!container || !tbody || !isMobile()) return;

    const currLbl = $('th-currency')?.textContent?.trim() || 'روپیہ';
    const frag = document.createDocumentFragment();
    let count = 0;

    for (const tr of tbody.children) {
      if (tr.hidden) continue;
      const d = readRowData(tr);
      if (!isPopulatedRow(d)) continue;
      count++;

      const card = document.createElement('article');
      card.className = 'm-tx-card' + (expandedIds.has(d.id) ? ' is-expanded' : '');
      card.dataset.rowId = d.id;

      // Top + Middle (tappable to expand accordion)
      const main = document.createElement('div');
      main.className = 'm-tx-main';
      main.setAttribute('role', 'button');
      main.setAttribute('tabindex', '0');
      main.setAttribute('aria-expanded', expandedIds.has(d.id) ? 'true' : 'false');

      const top = document.createElement('div');
      top.className = 'm-tx-top';

      const namesWrap = document.createElement('div');
      namesWrap.className = 'm-tx-names-wrap';

      if (d.serial && d.serial !== '+') {
        const ser = document.createElement('span');
        ser.className = 'm-tx-serial';
        ser.textContent = '#' + d.serial;
        namesWrap.append(ser);
      }

      const names = document.createElement('div');
      names.className = 'm-tx-names';
      const senderTxt = d.sender || '—';
      const receiverTxt = d.receiver || '—';
      names.append(document.createTextNode(senderTxt));
      const arrow = document.createElement('span');
      arrow.className = 'm-tx-arrow';
      arrow.setAttribute('aria-hidden', 'true');
      arrow.textContent = '⬅';
      names.append(arrow, document.createTextNode(receiverTxt));
      namesWrap.append(names);

      const chev = document.createElement('span');
      chev.className = 'm-tx-chevron';
      chev.setAttribute('aria-hidden', 'true');
      chev.textContent = '▾';

      top.append(namesWrap, chev);

      const mid = document.createElement('div');
      mid.className = 'm-tx-middle';

      const aedBox = document.createElement('div');
      aedBox.className = 'm-tx-amt-group m-tx-amt-aed';
      const aedLbl = document.createElement('span'); aedLbl.className = 'm-tx-amt-lbl'; aedLbl.textContent = 'درہم';
      const aedVal = document.createElement('span'); aedVal.className = 'm-tx-amt-val'; aedVal.textContent = d.aed || '0';
      aedBox.append(aedLbl, aedVal);

      const pkrBox = document.createElement('div');
      pkrBox.className = 'm-tx-amt-group m-tx-amt-pkr';
      const pkrLbl = document.createElement('span'); pkrLbl.className = 'm-tx-amt-lbl'; pkrLbl.textContent = currLbl;
      const pkrVal = document.createElement('span'); pkrVal.className = 'm-tx-amt-val'; pkrVal.textContent = d.pkr || '0';
      pkrBox.append(pkrLbl, pkrVal);

      mid.append(aedBox, pkrBox);

      const balNum = parseInt(String(d.balance || '0').replace(/,/g, ''), 10) || 0;
      if (balNum !== 0) {
        const balBadge = document.createElement('span');
        balBadge.className = 'm-tx-bal-badge';
        balBadge.textContent = `بقایا: ${d.balance}`;
        mid.append(balBadge);
      }

      main.append(top, mid);
      const toggleExpand = () => {
        const exp = !card.classList.contains('is-expanded');
        card.classList.toggle('is-expanded', exp);
        main.setAttribute('aria-expanded', exp ? 'true' : 'false');
        if (exp) expandedIds.add(d.id);
        else expandedIds.delete(d.id);
      };
      main.onclick = toggleExpand;
      main.onkeydown = e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleExpand(); }
      };

      // Accordion Expanded Details
      const details = document.createElement('div');
      details.className = 'm-tx-details';

      const addDetail = (lbl, val, isFull = false, isTel = false) => {
        if (!val) return;
        const item = document.createElement('div');
        item.className = 'm-detail-item' + (isFull ? ' full' : '');
        const l = document.createElement('span'); l.className = 'm-detail-lbl'; l.textContent = lbl;
        const v = document.createElement('span'); v.className = 'm-detail-val';
        if (isTel) {
          const a = document.createElement('a');
          a.href = 'tel:' + val.replace(/\s+/g, '');
          a.dir = 'ltr';
          a.textContent = '📞 ' + val;
          v.append(a);
        } else {
          v.textContent = val;
        }
        item.append(l, v);
        details.append(item);
      };

      addDetail('موبائل نمبر', d.mobile, false, true);
      addDetail('مقام / شہر', d.place);
      addDetail('تاریخ', d.rowDate || formatShortDate($('date')?.value));
      addDetail('بقایا تفصیل', d.balanceType);
      addDetail('لفظوں میں رقم', d.words, true);

      // Bottom Actions
      const actions = document.createElement('div');
      actions.className = 'm-tx-actions';

      if (d.branchLabel) {
        const pill = document.createElement('span');
        pill.className = 'm-tx-party-pill';
        pill.textContent = d.branchLabel;
        actions.append(pill);
      }

      const btnGroup = document.createElement('div');
      btnGroup.className = 'm-tx-btn-group';

      if (d.hasEdit && !d.isLocked) {
        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'm-card-btn m-btn-edit';
        editBtn.setAttribute('aria-label', 'انٹری ترمیم کریں');
        editBtn.append(makeSvg('edit'));
        editBtn.onclick = e => { e.stopPropagation(); openEntryModal(d.id); };
        btnGroup.append(editBtn);
      }

      if (d.hasTransfer && !d.isLocked) {
        const trBtn = document.createElement('button');
        trBtn.type = 'button';
        trBtn.className = 'm-card-btn m-btn-transfer';
        trBtn.setAttribute('aria-label', 'دوسری پارٹی میں منتقل کریں');
        trBtn.append(makeSvg('transfer'));
        trBtn.onclick = e => {
          e.stopPropagation();
          tr.querySelector('.move-party-btn')?.click();
        };
        btnGroup.append(trBtn);
      }

      if (d.hasDelete && !d.isLocked) {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'm-card-btn m-btn-delete';
        delBtn.setAttribute('aria-label', 'انٹری حذف کریں');
        delBtn.append(makeSvg('delete'));
        delBtn.onclick = e => {
          e.stopPropagation();
          tr.querySelector('.delete')?.click();
        };
        btnGroup.append(delBtn);
      }

      actions.append(btnGroup);
      card.append(main, details, actions);
      frag.append(card);
    }

    if (count === 0) {
      const empty = document.createElement('div');
      empty.className = 'm-empty-state';
      const ico = document.createElement('span'); ico.className = 'm-empty-ico'; ico.textContent = '📝';
      const h = document.createElement('strong'); h.textContent = 'اس تاریخ یا پارٹی میں ابھی کوئی اندراج نہیں';
      const p = document.createElement('p'); p.textContent = 'نیا اندراج شامل کرنے کے لیے نیچے سبز (+) بٹن دبائیں، یا تمام تاریخوں کا ریکارڈ دیکھیں';
      empty.append(ico, h, p);
      if ($('all-dates') && !$('all-dates').checked) {
        const allBtn = document.createElement('button');
        allBtn.type = 'button';
        allBtn.className = 'm-chip-btn';
        allBtn.style.marginTop = '12px';
        allBtn.textContent = '📅 تمام تاریخوں کا ڈیٹا دیکھیں';
        allBtn.onclick = () => {
          $('all-dates').checked = true;
          $('all-dates').dispatchEvent(new Event('change', { bubbles: true }));
        };
        empty.append(allBtn);
      }
      frag.append(empty);
    }

    container.replaceChildren(frag);
  }

  function scheduleSync() {
    if (!isMobile() || rafScheduled) return;
    rafScheduled = true;
    requestAnimationFrame(() => {
      rafScheduled = false;
      syncThemeIcon();
      syncSaveDot();
      syncDateAndTotals();
      syncBottomNavActive();
      renderRegisterCards();
    });
  }

  /* ------------------------------------------------------------------------
     BOTTOM SHEET (Filters & More)
     ------------------------------------------------------------------------ */
  function openSheet(mode) {
    const dlg = $('mobile-sheet-dialog');
    if (!dlg) return;
    const isFilter = mode === 'filter';
    if ($('mobile-sheet-title')) $('mobile-sheet-title').textContent = isFilter ? 'فلٹرز و تاریخ' : 'مزید اختیارات و ترتیبات';
    if ($('m-sheet-filter-pane')) $('m-sheet-filter-pane').hidden = !isFilter;
    if ($('m-sheet-more-pane')) $('m-sheet-more-pane').hidden = isFilter;
    syncDateAndTotals();
    if (!dlg.open) dlg.showModal();
  }

  function closeSheet() {
    const dlg = $('mobile-sheet-dialog');
    if (dlg?.open) dlg.close();
  }

  function triggerAndClose(id) {
    closeSheet();
    setTimeout(() => $(id)?.click(), 120);
  }

  function triggerActivePrint() {
    closeSheet();
    setTimeout(() => {
      if (document.body.classList.contains('journal-view')) {
        $('journal-print')?.click();
      } else if (document.body.classList.contains('khata-view')) {
        const ledgerView = $('khata-ledger-view');
        if (ledgerView && !ledgerView.hidden) $('btn-khata-print')?.click();
        else $('btn-khata-dir-print')?.click();
      } else {
        $('print')?.click();
      }
    }, 150);
  }

  /* ------------------------------------------------------------------------
     FULL-SCREEN ADD / EDIT ENTRY MODAL
     ------------------------------------------------------------------------ */
  function populateBranchOptions(selectedVal) {
    const sel = $('m-in-branch');
    const src = $('branch-filter');
    if (!sel) return;
    sel.replaceChildren();
    const opts = src ? Array.from(src.options).filter(o => o.value && o.value.startsWith('b:')) : [];
    for (const o of opts) {
      const opt = document.createElement('option');
      opt.value = o.value.slice(2);
      opt.textContent = o.textContent;
      sel.append(opt);
    }
    if (selectedVal && Array.from(sel.options).some(o => o.value === selectedVal)) {
      sel.value = selectedVal;
    } else if (src?.value?.startsWith('b:')) {
      sel.value = src.value.slice(2);
    }
  }

  function openEntryModal(rowId = null) {
    const dlg = $('mobile-entry-dialog');
    if (!dlg) return;
    editingRowId = rowId;
    const title = $('mobile-entry-title');
    const submitBtn = $('m-entry-submit');
    const currLbl = $('th-currency')?.textContent?.trim() || 'روپیہ';
    if ($('m-lbl-pkr')) $('m-lbl-pkr').textContent = currLbl === 'افغانی' ? 'افغانی (AFN)' : 'روپیہ (PKR)';

    if (rowId) {
      const tr = $('rows')?.querySelector(`tr[data-id="${CSS.escape(rowId)}"]`);
      if (!tr) return;
      const d = readRowData(tr);
      if (title) title.textContent = `انٹری #${d.serial || ''} ترمیم`;
      if (submitBtn) submitBtn.textContent = '✓ تبدیلیاں محفوظ کریں';
      populateBranchOptions(d.branch);
      $('m-in-sender').value = d.sender;
      $('m-in-receiver').value = d.receiver;
      $('m-in-mobile').value = d.mobile;
      $('m-in-place').value = d.place;
      $('m-in-aed').value = d.aed;
      $('m-in-pkr').value = d.pkr;
      $('m-in-balance').value = d.balance;
      $('m-in-baltype').value = d.balanceType;
    } else {
      if (title) title.textContent = 'نیا اندراج';
      if (submitBtn) submitBtn.textContent = '✓ اندراج محفوظ کریں';
      populateBranchOptions('');
      ['m-in-sender', 'm-in-receiver', 'm-in-mobile', 'm-in-place', 'm-in-aed', 'm-in-pkr', 'm-in-balance', 'm-in-baltype'].forEach(id => {
        if ($(id)) $(id).value = '';
      });
    }

    if (!dlg.open) dlg.showModal();
    setTimeout(() => $('m-in-sender')?.focus(), 80);
  }

  function setRowField(tr, field, val) {
    const el = tr.querySelector(`[data-field="${field}"]`);
    if (!el) return;
    if (el.disabled) el.disabled = false;
    el.value = val;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new Event('blur', { bubbles: true }));
  }

  function handleEntrySubmit(e) {
    e.preventDefault();
    const tbody = $('rows');
    if (!tbody) return;

    const sender = $('m-in-sender')?.value?.trim() || '';
    const receiver = $('m-in-receiver')?.value?.trim() || '';
    const mobile = $('m-in-mobile')?.value?.trim() || '';
    const place = $('m-in-place')?.value?.trim() || '';
    const aed = $('m-in-aed')?.value?.trim() || '';
    const pkr = $('m-in-pkr')?.value?.trim() || '';
    const balance = $('m-in-balance')?.value?.trim() || '';
    const balType = $('m-in-baltype')?.value?.trim() || '';
    const branch = $('m-in-branch')?.value || '';

    if (!sender && !receiver && !aed && !pkr && !mobile && !place && !balance) {
      $('m-in-sender')?.focus();
      return;
    }

    let targetTr = null;
    let wasExistingEdit = false;

    if (editingRowId) {
      targetTr = tbody.querySelector(`tr[data-id="${CSS.escape(editingRowId)}"]`);
      wasExistingEdit = !!targetTr;
      if (targetTr) {
        const editBtn = targetTr.querySelector('.row-edit-btn');
        if (editBtn && !editBtn.classList.contains('is-editing')) {
          editBtn.click();
          targetTr = tbody.querySelector(`tr[data-id="${CSS.escape(editingRowId)}"]`) || targetTr;
        }
      }
    } else {
      // Find blank draft row in visible register
      for (const tr of tbody.children) {
        if (!tr.hidden && !tr.querySelector('.delete')) {
          targetTr = tr;
          break;
        }
      }
      if (!targetTr) {
        // Fallback: if all-dates or range was active, reset to today's day view so a draft row exists
        $('today-btn')?.click();
        for (const tr of tbody.children) {
          if (!tr.hidden && !tr.querySelector('.delete')) {
            targetTr = tr;
            break;
          }
        }
      }
    }

    if (!targetTr) {
      $('mobile-entry-dialog')?.close();
      return;
    }

    if (branch) setRowField(targetTr, 'branch', branch);
    setRowField(targetTr, 'sender', sender);
    setRowField(targetTr, 'mobile', mobile);
    setRowField(targetTr, 'receiver', receiver);
    setRowField(targetTr, 'place', place);
    setRowField(targetTr, 'balance', balance);
    if (balType || balance) setRowField(targetTr, 'balanceType', balType);
    setRowField(targetTr, 'aed', aed);
    setRowField(targetTr, 'pkr', pkr);

    if (wasExistingEdit) {
      const saveEditBtn = targetTr.querySelector('.row-edit-btn.is-editing');
      if (saveEditBtn) saveEditBtn.click();
    }

    editingRowId = null;
    $('mobile-entry-dialog')?.close();
    scheduleSync();
  }

  /* ------------------------------------------------------------------------
     WIRE ALL MOBILE CONTROLS
     ------------------------------------------------------------------------ */
  function bindEvents() {
    // Header buttons
    $('m-date-pill')?.addEventListener('click', () => openSheet('filter'));
    $('m-filter-open')?.addEventListener('click', () => openSheet('filter'));
    $('m-theme-btn')?.addEventListener('click', () => {
      $('theme-toggle')?.click();
      setTimeout(syncThemeIcon, 30);
    });

    // Collapsible Search Bar
    const searchToggle = $('m-search-toggle');
    const searchBar = $('mobile-search-bar');
    const mSearch = $('m-search-input');
    const mClear = $('m-search-clear');
    searchToggle?.addEventListener('click', () => {
      const willOpen = searchBar.hidden;
      searchBar.hidden = !willOpen;
      searchToggle.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
      if (willOpen) {
        if (mSearch && $('search')) mSearch.value = $('search').value || '';
        if (mClear && mSearch) mClear.hidden = !mSearch.value;
        setTimeout(() => mSearch?.focus(), 40);
      }
    });
    mSearch?.addEventListener('input', () => {
      if (mClear) mClear.hidden = !mSearch.value;
      const deskSearch = $('search');
      if (deskSearch) {
        deskSearch.value = mSearch.value;
        deskSearch.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
    mClear?.addEventListener('click', () => {
      if (mSearch) mSearch.value = '';
      mClear.hidden = true;
      const deskSearch = $('search');
      if (deskSearch) {
        deskSearch.value = '';
        deskSearch.dispatchEvent(new Event('input', { bubbles: true }));
      }
      mSearch?.focus();
    });

    // Audit Panel Toggle
    $('m-audit-toggle')?.addEventListener('click', () => {
      const open = document.body.classList.toggle('m-audit-open');
      $('m-audit-toggle')?.setAttribute('aria-expanded', open ? 'true' : 'false');
    });

    // Bottom Navigation Bar
    document.querySelectorAll('#mobile-bottom-nav .m-nav-item').forEach(btn => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.mNav;
        if (target === 'register') $('view-register')?.click();
        else if (target === 'journal') $('view-journal')?.click();
        else if (target === 'khata') $('view-khata')?.click();
        else if (target === 'summary') $('summary-open')?.click();
        else if (target === 'more') openSheet('more');
        scheduleSync();
      });
    });

    // Floating Action Button (FAB)
    $('mobile-fab')?.addEventListener('click', () => {
      if (document.body.classList.contains('journal-view')) {
        const lastInput = document.querySelector('#journal-rows tr:last-child input, #journal-rows tr:last-child textarea');
        if (lastInput) {
          lastInput.scrollIntoView({ behavior: 'smooth', block: 'center' });
          setTimeout(() => lastInput.focus(), 200);
        }
        return;
      }
      if (document.body.classList.contains('khata-view')) {
        const ledgerView = $('khata-ledger-view');
        if (ledgerView && !ledgerView.hidden) {
          const inp = ledgerView.querySelector('#khata-rows tr:last-child input[type="text"], #khata-rows tr:last-child textarea');
          if (inp) {
            inp.scrollIntoView({ behavior: 'smooth', block: 'center' });
            setTimeout(() => inp.focus(), 200);
          }
        } else {
          const tempSec = $('khata-temp-section');
          if (tempSec && !tempSec.hidden) $('btn-temp-add')?.click();
          else $('btn-new-khata-top')?.click();
        }
        return;
      }
      openEntryModal(null);
    });

    // Bottom Sheet Controls
    $('m-sheet-close')?.addEventListener('click', closeSheet);
    $('m-day-prev')?.addEventListener('click', () => { $('prev-day-btn')?.click(); scheduleSync(); });
    $('m-day-next')?.addEventListener('click', () => { $('next-day-btn')?.click(); scheduleSync(); });
    $('m-day-today')?.addEventListener('click', () => { $('today-btn')?.click(); closeSheet(); });
    $('m-filter-date')?.addEventListener('change', () => {
      const d = $('date');
      if (d && $('m-filter-date').value) {
        d.value = $('m-filter-date').value;
        d.dispatchEvent(new Event('change', { bubbles: true }));
        d.dispatchEvent(new Event('input', { bubbles: true }));
      }
      scheduleSync();
    });
    $('m-start-serial-input')?.addEventListener('input', () => {
      const s = $('start-serial');
      if (s) {
        s.value = $('m-start-serial-input').value;
        s.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
    $('m-party-range-open')?.addEventListener('click', () => triggerAndClose('party-date-filter-btn'));
    $('m-reset-filters-btn')?.addEventListener('click', () => triggerAndClose('reset-filters'));
    $('m-act-print')?.addEventListener('click', triggerActivePrint);
    $('m-act-whatsapp')?.addEventListener('click', () => {
      closeSheet();
      setTimeout(() => window.HisaabShareReport?.('active', 'whatsapp'), 150);
    });
    $('m-act-share-any')?.addEventListener('click', () => {
      closeSheet();
      setTimeout(() => window.HisaabShareReport?.('active', 'anywhere'), 150);
    });
    $('m-act-excel')?.addEventListener('click', () => triggerAndClose('export-open'));
    $('m-act-summary')?.addEventListener('click', () => triggerAndClose('summary-open'));
    $('m-act-parties')?.addEventListener('click', () => triggerAndClose('manage-branches'));

    // More Sheet Controls
    $('m-more-dashboard')?.addEventListener('click', () => triggerAndClose('view-dashboard'));
    $('m-more-print')?.addEventListener('click', triggerActivePrint);
    $('m-more-excel')?.addEventListener('click', () => triggerAndClose('export-open'));
    $('m-more-parties')?.addEventListener('click', () => triggerAndClose('manage-branches'));
    $('m-more-backups')?.addEventListener('click', () => triggerAndClose('manage-backups'));
    $('m-more-download')?.addEventListener('click', () => triggerAndClose('backup'));
    $('m-more-restore')?.addEventListener('click', () => triggerAndClose('restore'));
    $('m-more-users')?.addEventListener('click', () => triggerAndClose('admin-users-btn'));
    $('m-more-account')?.addEventListener('click', () => triggerAndClose('account-settings-btn'));
    $('m-more-lock')?.addEventListener('click', () => triggerAndClose('lock-app-now-btn'));

    // Entry Modal Controls
    $('m-in-receiver')?.addEventListener('keydown', e => {
      if (e.key !== ' ' || e.ctrlKey || e.altKey || e.metaKey || e.isComposing) return;
      const inp = e.target;
      const pos = inp.selectionStart;
      if (pos === null || pos !== inp.selectionEnd || pos < 2) return;
      const v = inp.value;
      if (v[pos - 1] === ' ' && !/[\s\-]/.test(v[pos - 2])) {
        e.preventDefault();
        inp.value = v.slice(0, pos - 1) + ' - ' + v.slice(pos);
        const nextPos = pos + 2;
        inp.setSelectionRange(nextPos, nextPos);
      }
    });
    $('m-entry-back')?.addEventListener('click', () => {
      editingRowId = null;
      $('mobile-entry-dialog')?.close();
    });
    $('mobile-entry-form')?.addEventListener('submit', handleEntrySubmit);

    // Light-dismiss fallback for browsers without <dialog closedby="any"> (Safari)
    if (!('closedBy' in HTMLDialogElement.prototype)) {
      const sheet = $('mobile-sheet-dialog');
      if (sheet) {
        let pressedOutside = false;
        const outside = (ev) => {
          const r = sheet.getBoundingClientRect();
          return ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom;
        };
        sheet.addEventListener('pointerdown', ev => { pressedOutside = outside(ev); });
        sheet.addEventListener('pointerup', ev => { if (pressedOutside && outside(ev)) sheet.close(); });
      }
    }

    // Observe live DOM changes to keep mobile cards & totals 100% in sync
    const observeTargets = [
      $('rows'),
      $('total-aed'),
      $('total-pkr'),
      $('total-balance'),
      $('total-orders-count'),
      $('th-currency'),
      $('save-state'),
      $('audit-diff-badge'),
      $('audit-status-text')
    ].filter(Boolean);

    const mo = new MutationObserver(scheduleSync);
    const bodyMo = new MutationObserver(scheduleSync);
    let observersActive = false;
    function syncObservers() {
      if (isMobile() && !observersActive) {
        observersActive = true;
        for (const el of observeTargets) {
          mo.observe(el, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['hidden', 'class'] });
        }
        bodyMo.observe(document.body, { attributes: true, attributeFilter: ['class'] });
      } else if (!isMobile() && observersActive) {
        observersActive = false;
        mo.disconnect();
        bodyMo.disconnect();
      }
    }
    const htmlMo = new MutationObserver(syncThemeIcon);
    htmlMo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

    document.addEventListener('hisaab:saved', scheduleSync);
    mq.addEventListener?.('change', () => { syncObservers(); scheduleSync(); });
    syncObservers();
    scheduleSync();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bindEvents, { once: true });
  } else {
    bindEvents();
  }
})();

/* ==========================================================================
   HISAAB — EXECUTIVE DASHBOARD ENGINE (dashboard.js)
   Lazy-rendered on tab activation; zero external dependencies; 100% offline.
   ========================================================================== */
(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const digits = v => String(v ?? '')
    .replace(/[۰-۹]/g, c => String(c.charCodeAt(0) - 1776))
    .replace(/[٠-٩]/g, c => String(c.charCodeAt(0) - 1632));

  const parseIntAmt = v => {
    const s = digits(v).replace(/[,\s]/g, '');
    if (!s) return 0n;
    return /^-?\d{1,15}$/.test(s) ? BigInt(s) : 0n;
  };

  const parseKhataMinor = v => {
    const s = digits(v).replace(/[٬,\s]/g, '');
    if (!s) return 0n;
    const m = s.match(/^([+-]?)(\d{1,12})(?:\.(\d{0,2}))?$/);
    if (!m) return 0n;
    const sign = m[1] === '-' ? -1n : 1n;
    const whole = BigInt(m[2]);
    const frac = BigInt((m[3] || '').padEnd(2, '0'));
    return sign * (whole * 100n + frac);
  };

  const fmtBig = n => {
    const neg = n < 0n;
    const s = (neg ? -n : n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return neg ? '-' + s : s;
  };

  const fmtKhata = minor => {
    const neg = minor < 0n;
    const abs = neg ? -minor : minor;
    const whole = (abs / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    const frac = Number(abs % 100n);
    const out = frac ? `${whole}.${String(frac).padStart(2, '0')}` : whole;
    return neg ? '-' + out : out;
  };

  const formatUrduDate = iso => {
    if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso || '';
    const [y, m, d] = iso.split('-');
    const months = ['جنوری', 'فروری', 'مارچ', 'اپریل', 'مئی', 'جون', 'جولائی', 'اگست', 'ستمبر', 'اکتوبر', 'نومبر', 'دسمبر'];
    return `${parseInt(d, 10)} ${months[parseInt(m, 10) - 1] || m} ${y}ء`;
  };

  const isoShift = (baseIso, deltaDays) => {
    const [y, m, d] = baseIso.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
    return dt.toISOString().slice(0, 10);
  };

  const daysBetween = (olderIso, newerIso) => {
    if (!olderIso || !newerIso) return 0;
    const a = Date.parse(olderIso), b = Date.parse(newerIso);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
    return Math.max(0, Math.floor((b - a) / 86400000));
  };

  function mount({ getState, today, openPartyTab, openKhataLedger, openRegister, openJournal, openKhata, openSummary }) {
    let rangeMode = 'today'; // 'today' | '7d' | 'month' | 'all'
    const isActive = () => document.body.classList.contains('dashboard-view');

    function setPage(active) {
      document.body.classList.toggle('dashboard-view', active);
      if (active) {
        document.body.classList.remove('journal-view', 'khata-view');
      }
      const dashPage = $('dashboard-page');
      const regPage = $('register-page');
      const jrnPage = $('journal-page');
      const khtPage = $('khata-page');

      if (dashPage) dashPage.hidden = !active;
      if (active) {
        if (regPage) regPage.hidden = true;
        if (jrnPage) jrnPage.hidden = true;
        if (khtPage) khtPage.hidden = true;
        if ($('range-drawer')) $('range-drawer').hidden = true;
      }

      const tabs = [
        ['view-dashboard', active],
        ['view-register', !active && !document.body.classList.contains('journal-view') && !document.body.classList.contains('khata-view')],
        ['view-journal', !active && document.body.classList.contains('journal-view')],
        ['view-khata', !active && document.body.classList.contains('khata-view')]
      ];
      for (const [id, sel] of tabs) {
        const el = $(id);
        if (!el) continue;
        el.classList.toggle('active', sel);
        el.setAttribute('aria-selected', String(sel));
        el.setAttribute('aria-pressed', String(sel));
      }

      if (active) render();
    }

    function filterRegisterRows(rows, todayIso) {
      const populated = rows.filter(r =>
        r && ((r.sender && r.sender.trim()) || (r.receiver && r.receiver.trim()) ||
          (r.mobile && r.mobile.trim()) || (r.place && r.place.trim()) ||
          (r.aed && r.aed.trim()) || (r.pkr && r.pkr.trim()) || (r.balance && r.balance.trim()))
      );
      if (rangeMode === 'all') return populated;
      if (rangeMode === 'today') return populated.filter(r => (r.entryDate || todayIso) === todayIso);
      if (rangeMode === '7d') {
        const start = isoShift(todayIso, -6);
        return populated.filter(r => (r.entryDate || '') >= start && (r.entryDate || '') <= todayIso);
      }
      if (rangeMode === 'month') {
        const prefix = todayIso.slice(0, 7);
        return populated.filter(r => (r.entryDate || '').startsWith(prefix));
      }
      return populated;
    }

    function computeJournalToday(state, todayIso) {
      const j = state.journal || { date: todayIso, rows: [], cashCounts: {} };
      const counts = j.cashCounts || {};
      const lastCountDate = Object.keys(counts).filter(d => d < todayIso && String(counts[d] || '').trim()).sort().at(-1);
      let opening = lastCountDate ? parseIntAmt(counts[lastCountDate]) : 0n;
      let todayDebit = 0n, todayCredit = 0n, todayRows = 0;

      for (const r of (j.rows || [])) {
        if (!r) continue;
        const has = (r.detail && r.detail.trim()) || (r.debit && r.debit.trim()) || (r.credit && r.credit.trim());
        if (!has) continue;
        const d = parseIntAmt(r.debit), c = parseIntAmt(r.credit);
        if (r.date < todayIso && (!lastCountDate || r.date > lastCountDate)) {
          opening += (c - d);
        } else if (r.date === todayIso) {
          todayDebit += d;
          todayCredit += c;
          todayRows++;
        }
      }
      const expected = opening + todayCredit - todayDebit;
      const rawActual = String(counts[todayIso] || '').trim();
      const actual = rawActual ? parseIntAmt(rawActual) : null;
      return { opening, todayDebit, todayCredit, expected, actual, todayRows };
    }

    function computeKhataStats(state, todayIso) {
      const khatas = Array.isArray(state.khatas) ? state.khatas : [];
      let totRec = 0n, totPay = 0n, recCount = 0, payCount = 0;
      const overdueList = [];

      for (const k of khatas) {
        if (!k) continue;
        let bal = parseKhataMinor(k.openingBalance);
        if (k.openingType === 'credit') bal = -bal;
        let lastDate = k.openingDate || '';
        for (const r of (k.rows || [])) {
          if (!r) continue;
          const has = (r.detail && r.detail.trim()) || (r.debit && r.debit.trim()) || (r.credit && r.credit.trim());
          if (!has) continue;
          bal += parseKhataMinor(r.debit) - parseKhataMinor(r.credit);
          if (r.date && r.date > lastDate) lastDate = r.date;
        }
        if (bal > 0n) {
          totRec += bal;
          recCount++;
          const daysOld = lastDate ? daysBetween(lastDate, todayIso) : 0;
          if (daysOld >= 30) {
            overdueList.push({ khata: k, balance: bal, daysOld, lastDate });
          }
        } else if (bal < 0n) {
          totPay += (-bal);
          payCount++;
        }
      }
      overdueList.sort((a, b) => (b.balance > a.balance ? 1 : b.balance < a.balance ? -1 : 0));
      return { totalCount: khatas.length, totRec, totPay, net: totRec - totPay, recCount, payCount, overdueList };
    }

    function renderSvgChart(allRows, todayIso) {
      const container = $('dash-chart-wrap');
      if (!container) return;
      const daysCount = rangeMode === 'month' ? 14 : 7;
      const buckets = [];
      const byDate = new Map();
      for (let i = daysCount - 1; i >= 0; i--) {
        const d = isoShift(todayIso, -i);
        const item = { date: d, label: d.slice(5).split('-').reverse().join('/'), aed: 0n, count: 0 };
        buckets.push(item);
        byDate.set(d, item);
      }
      for (const r of allRows) {
        const b = byDate.get(r.entryDate);
        if (!b) continue;
        b.aed += parseIntAmt(r.aed);
        b.count++;
      }
      let maxAed = 1n;
      for (const b of buckets) if (b.aed > maxAed) maxAed = b.aed;

      const W = 560, H = 195, padT = 24, padB = 28, padX = 12;
      const plotH = H - padT - padB;
      const step = (W - padX * 2) / buckets.length;
      const barW = Math.max(14, Math.min(36, step * 0.56));
      const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
      const gridColor = isDark ? '#1b3830' : '#e6f0ea';
      const labelColor = isDark ? '#94a3b8' : '#64748b';
      const valColor = isDark ? '#a7f3d0' : '#065f46';

      const svgNS = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(svgNS, 'svg');
      svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
      svg.setAttribute('class', 'dash-chart-svg');

      const defs = document.createElementNS(svgNS, 'defs');
      const grad = document.createElementNS(svgNS, 'linearGradient');
      grad.setAttribute('id', 'dashBarGrad');
      grad.setAttribute('x1', '0'); grad.setAttribute('y1', '0');
      grad.setAttribute('x2', '0'); grad.setAttribute('y2', '1');
      const s1 = document.createElementNS(svgNS, 'stop');
      s1.setAttribute('offset', '0%'); s1.setAttribute('stop-color', '#10b981');
      const s2 = document.createElementNS(svgNS, 'stop');
      s2.setAttribute('offset', '100%'); s2.setAttribute('stop-color', '#0f766e');
      grad.append(s1, s2);
      defs.append(grad);
      svg.append(defs);

      // Horizontal reference lines
      for (let g = 0; g <= 3; g++) {
        const y = padT + (plotH / 3) * g;
        const line = document.createElementNS(svgNS, 'line');
        line.setAttribute('x1', String(padX));
        line.setAttribute('x2', String(W - padX));
        line.setAttribute('y1', String(y));
        line.setAttribute('y2', String(y));
        line.setAttribute('stroke', gridColor);
        line.setAttribute('stroke-dasharray', g === 3 ? 'none' : '3 3');
        svg.append(line);
      }

      buckets.forEach((b, idx) => {
        const cx = padX + step * idx + step / 2;
        const ratio = Number((b.aed * 1000n) / maxAed) / 1000;
        const h = b.aed > 0n ? Math.max(6, Math.round(ratio * plotH)) : 3;
        const y = padT + plotH - h;

        const rect = document.createElementNS(svgNS, 'rect');
        rect.setAttribute('x', String(cx - barW / 2));
        rect.setAttribute('y', String(y));
        rect.setAttribute('width', String(barW));
        rect.setAttribute('height', String(h));
        rect.setAttribute('rx', '6');
        rect.setAttribute('fill', b.aed > 0n ? 'url(#dashBarGrad)' : gridColor);
        rect.setAttribute('class', 'dash-chart-bar');

        const title = document.createElementNS(svgNS, 'title');
        title.textContent = `${b.date} — ${fmtBig(b.aed)} AED (${b.count} آرڈرز)`;
        rect.append(title);
        svg.append(rect);

        if (b.aed > 0n && (daysCount <= 7 || idx % 2 === 0)) {
          const valTxt = document.createElementNS(svgNS, 'text');
          valTxt.setAttribute('x', String(cx));
          valTxt.setAttribute('y', String(y - 6));
          valTxt.setAttribute('text-anchor', 'middle');
          valTxt.setAttribute('font-size', '10');
          valTxt.setAttribute('font-weight', '700');
          valTxt.setAttribute('fill', valColor);
          valTxt.textContent = b.aed >= 1000n ? (Number(b.aed / 100n) / 10) + 'k' : String(b.aed);
          svg.append(valTxt);
        }

        if (daysCount <= 7 || idx % 2 === 0 || idx === buckets.length - 1) {
          const lbl = document.createElementNS(svgNS, 'text');
          lbl.setAttribute('x', String(cx));
          lbl.setAttribute('y', String(H - 8));
          lbl.setAttribute('text-anchor', 'middle');
          lbl.setAttribute('font-size', '10.5');
          lbl.setAttribute('font-weight', '700');
          lbl.setAttribute('fill', labelColor);
          lbl.textContent = b.label;
          svg.append(lbl);
        }
      });

      container.replaceChildren(svg);
    }

    function render() {
      if (!isActive()) return;
      const state = getState();
      if (!state) return;
      const todayIso = today();

      if ($('dash-today-date')) $('dash-today-date').textContent = `آج: ${formatUrduDate(todayIso)}`;
      if ($('dash-health-pill')) {
        const badge = $('save-state')?.textContent?.trim() || '✓ محفوظ ہے';
        $('dash-health-pill').textContent = badge;
      }

      const allPopulated = (state.rows || []).filter(r =>
        r && ((r.sender && r.sender.trim()) || (r.receiver && r.receiver.trim()) ||
          (r.aed && r.aed.trim()) || (r.pkr && r.pkr.trim()) || (r.balance && r.balance.trim()))
      );
      const regRows = filterRegisterRows(allPopulated, todayIso);

      let totAed = 0n, totPkr = 0n, totAfn = 0n, totBal = 0n;
      const partyCur = state.partyCurrencies || {};
      const byParty = new Map();

      for (const r of regRows) {
        const a = parseIntAmt(r.aed), p = parseIntAmt(r.pkr), b = parseIntAmt(r.balance);
        const br = r.branch || 'بغیر پارٹی';
        const isAfn = partyCur[r.branch] === 'afn';
        totAed += a;
        totBal += b;
        if (isAfn) totAfn += p; else totPkr += p;

        let ps = byParty.get(br);
        if (!ps) { ps = { name: br, rawBranch: r.branch || '', aed: 0n, pkr: 0n, count: 0, isAfn }; byParty.set(br, ps); }
        ps.aed += a; ps.pkr += p; ps.count++;
      }

      const commissionAed = BigInt(regRows.length) * 10n;
      const jStats = computeJournalToday(state, todayIso);
      const kStats = computeKhataStats(state, todayIso);

      // KPI 1: AED
      if ($('dash-kpi-aed')) $('dash-kpi-aed').textContent = fmtBig(totAed) + ' AED';
      if ($('dash-kpi-orders')) $('dash-kpi-orders').textContent = `${regRows.length} آرڈرز`;
      if ($('dash-kpi-net-aed')) $('dash-kpi-net-aed').textContent = `موجودہ: ${fmtBig(totAed - totBal)}`;

      // KPI 2: PKR / AFN & Commission
      if ($('dash-kpi-pkr')) {
        $('dash-kpi-pkr').textContent = totAfn > 0n && totPkr > 0n
          ? `${fmtBig(totPkr)} PKR`
          : totAfn > 0n ? `${fmtBig(totAfn)} AFN` : `${fmtBig(totPkr)} PKR`;
      }
      if ($('dash-kpi-comm')) $('dash-kpi-comm').textContent = `کمیشن: ${fmtBig(commissionAed)} درہم`;
      if ($('dash-kpi-afn')) $('dash-kpi-afn').textContent = totAfn > 0n && totPkr > 0n ? `افغانی: ${fmtBig(totAfn)}` : `بقایا: ${fmtBig(totBal)}`;

      // KPI 3: Roznamcha Cash
      if ($('dash-kpi-cash')) {
        const signTag = jStats.expected > 0n ? ' جمع' : jStats.expected < 0n ? ' بنام' : '';
        $('dash-kpi-cash').textContent = fmtBig(jStats.expected < 0n ? -jStats.expected : jStats.expected) + signTag;
      }
      if ($('dash-kpi-cash-rows')) $('dash-kpi-cash-rows').textContent = `آج ${jStats.todayRows} انٹریاں`;
      if ($('dash-kpi-cash-status')) {
        const el = $('dash-kpi-cash-status');
        el.className = 'dash-badge';
        if (jStats.actual === null) {
          el.textContent = 'نقدی درج کریں';
          el.classList.add('is-warn');
        } else if (jStats.actual === jStats.expected) {
          el.textContent = 'حساب برابر ✓';
        } else {
          const diff = jStats.actual - jStats.expected;
          el.textContent = diff > 0n ? `زیادتی +${fmtBig(diff)}` : `کمی ${fmtBig(diff)}`;
          el.classList.add(diff < 0n ? 'is-danger' : 'is-info');
        }
      }

      // KPI 4: Khata Net
      if ($('dash-kpi-khata')) {
        const kAbs = kStats.net < 0n ? -kStats.net : kStats.net;
        const kLbl = kStats.net > 0n ? ' لینا ہے' : kStats.net < 0n ? ' دینا ہے' : '';
        $('dash-kpi-khata').textContent = fmtKhata(kAbs) + kLbl;
      }
      if ($('dash-kpi-khata-cnt')) $('dash-kpi-khata-cnt').textContent = `${kStats.totalCount} کھاتے`;
      if ($('dash-kpi-overdue')) {
        const ovEl = $('dash-kpi-overdue');
        ovEl.className = 'dash-badge' + (kStats.overdueList.length > 0 ? ' is-danger' : '');
        ovEl.textContent = kStats.overdueList.length > 0 ? `${kStats.overdueList.length} اوورڈیو (30d+)` : 'سب کلئیر ✓';
      }

      // SVG Chart
      renderSvgChart(allPopulated, todayIso);

      // Party Leaderboard
      const partyBox = $('dash-party-list');
      if (partyBox) {
        const sorted = [...byParty.values()].sort((a, b) => (b.aed > a.aed ? 1 : b.aed < a.aed ? -1 : b.count - a.count)).slice(0, 6);
        if (!sorted.length) {
          partyBox.innerHTML = '<div class="dash-empty">اس دورانیے میں کوئی پارٹی اندراج نہیں ملا۔</div>';
        } else {
          const maxP = sorted[0].aed > 0n ? sorted[0].aed : 1n;
          const frag = document.createDocumentFragment();
          for (const p of sorted) {
            const pct = Math.max(6, Math.round(Number((p.aed * 100n) / maxP)));
            const card = document.createElement('div');
            card.className = 'dash-party-item';
            card.onclick = () => openPartyTab?.(p.rawBranch ? 'b:' + p.rawBranch : '__unassigned');

            const top = document.createElement('div');
            top.className = 'dash-party-row';
            const nm = document.createElement('span'); nm.textContent = '🏢 ' + p.name;
            const cnt = document.createElement('span'); cnt.className = 'dash-badge is-info'; cnt.textContent = `${p.count} آرڈرز`;
            top.append(nm, cnt);

            const nums = document.createElement('div');
            nums.className = 'dash-party-nums';
            const sA = document.createElement('span'); sA.textContent = `${fmtBig(p.aed)} AED`;
            const sP = document.createElement('span'); sP.textContent = `${fmtBig(p.pkr)} ${p.isAfn ? 'AFN' : 'PKR'}`;
            nums.append(sA, sP);

            const track = document.createElement('div'); track.className = 'dash-progress-track';
            const fill = document.createElement('div'); fill.className = 'dash-progress-fill'; fill.style.width = pct + '%';
            track.append(fill);

            card.append(top, nums, track);
            frag.append(card);
          }
          partyBox.replaceChildren(frag);
        }
      }

      // Khata Split Bar & Overdue List
      const totalFlow = kStats.totRec + kStats.totPay;
      const recPct = totalFlow > 0n ? Number((kStats.totRec * 100n) / totalFlow) : 50;
      if ($('dash-split-rec')) $('dash-split-rec').style.width = recPct + '%';
      if ($('dash-split-pay')) $('dash-split-pay').style.width = (100 - recPct) + '%';
      if ($('dash-rec-val')) $('dash-rec-val').textContent = `وصولی: ${fmtKhata(kStats.totRec)} (${kStats.recCount})`;
      if ($('dash-pay-val')) $('dash-pay-val').textContent = `ادائیگی: ${fmtKhata(kStats.totPay)} (${kStats.payCount})`;

      const ovBox = $('dash-overdue-list');
      if (ovBox) {
        if (!kStats.overdueList.length) {
          ovBox.innerHTML = '<div class="dash-empty">کوئی 30+ دن پرانی بقایا وصولی نہیں ہے ✓</div>';
        } else {
          const frag = document.createDocumentFragment();
          for (const item of kStats.overdueList.slice(0, 5)) {
            const row = document.createElement('div');
            row.className = 'dash-overdue-row';
            const info = document.createElement('div'); info.className = 'dash-row-info';
            const t = document.createElement('span'); t.className = 'dash-row-title'; t.textContent = `${item.khata.name} (${item.khata.code || ''})`;
            const sub = document.createElement('span'); sub.className = 'dash-row-sub'; sub.textContent = `بقایا: ${fmtKhata(item.balance)} · ${item.daysOld} دن پرانا`;
            info.append(t, sub);

            const acts = document.createElement('div'); acts.className = 'dash-row-actions';
            const openBtn = document.createElement('button');
            openBtn.type = 'button'; openBtn.className = 'dash-mini-open'; openBtn.textContent = 'کھولیں';
            openBtn.onclick = () => openKhataLedger?.(item.khata.id);
            acts.append(openBtn);

            if (item.khata.mobile) {
              const waBtn = document.createElement('button');
              waBtn.type = 'button'; waBtn.className = 'dash-mini-wa'; waBtn.textContent = '💬';
              waBtn.title = 'WhatsApp یاددہانی بھیجیں';
              waBtn.onclick = () => {
                let d = digits(item.khata.mobile).replace(/\D/g, '');
                if (d.startsWith('00')) d = d.slice(2);
                else if (d.startsWith('03') && d.length === 11) d = '92' + d.slice(1);
                else if (d.startsWith('05') && d.length === 10) d = '971' + d.slice(1);
                const msg = `السلام علیکم ${item.khata.name} صاحب،\nآپ کے کھاتے میں *${fmtKhata(item.balance)}* بقایا ہیں۔ براہِ کرم ادائیگی کی تصدیق فرمائیں۔ شکریہ!`;
                if (window.electronAPI?.openWhatsApp) window.electronAPI.openWhatsApp(d, msg);
                else window.open(`https://wa.me/${d}?text=${encodeURIComponent(msg)}`, '_blank', 'noopener,noreferrer');
              };
              acts.append(waBtn);
            }
            row.append(info, acts);
            frag.append(row);
          }
          ovBox.replaceChildren(frag);
        }
      }

      // Roznamcha Cash Snapshot
      if ($('dash-cash-open')) $('dash-cash-open').textContent = fmtBig(jStats.opening);
      if ($('dash-cash-in')) $('dash-cash-in').textContent = fmtBig(jStats.todayCredit);
      if ($('dash-cash-out')) $('dash-cash-out').textContent = fmtBig(jStats.todayDebit);
      if ($('dash-cash-exp')) $('dash-cash-exp').textContent = fmtBig(jStats.expected);

      // Recent Activity
      const recBox = $('dash-recent-list');
      if (recBox) {
        const recent = allPopulated.slice(-5).reverse();
        if (!recent.length) {
          recBox.innerHTML = '<div class="dash-empty">ابھی کوئی اندراج موجود نہیں ہے۔</div>';
        } else {
          const frag = document.createDocumentFragment();
          for (const r of recent) {
            const row = document.createElement('div');
            row.className = 'dash-recent-row';
            const info = document.createElement('div'); info.className = 'dash-row-info';
            const t = document.createElement('span'); t.className = 'dash-row-title';
            t.textContent = `${r.sender || '—'} ← ${r.receiver || '—'}`;
            const sub = document.createElement('span'); sub.className = 'dash-row-sub';
            sub.textContent = `${r.branch || 'بغیر پارٹی'} · ${r.entryDate || todayIso}`;
            info.append(t, sub);

            const amt = document.createElement('strong');
            amt.dir = 'ltr';
            amt.style.fontSize = '13px';
            amt.textContent = `${fmtBig(parseIntAmt(r.aed))} AED`;
            row.append(info, amt);
            frag.append(row);
          }
          recBox.replaceChildren(frag);
        }
      }
    }

    // Bind Controls
    $('view-dashboard')?.addEventListener('click', () => setPage(true));
    document.querySelector('.dash-range-tabs')?.addEventListener('click', e => {
      const btn = e.target?.closest?.('.dash-range-btn');
      if (!btn || !btn.dataset.range) return;
      rangeMode = btn.dataset.range;
      document.querySelectorAll('.dash-range-btn').forEach(b => b.classList.toggle('active', b === btn));
      render();
    });

    $('dash-kpi-card-aed')?.addEventListener('click', () => openRegister?.());
    $('dash-kpi-card-pkr')?.addEventListener('click', () => openSummary?.());
    $('dash-kpi-card-cash')?.addEventListener('click', () => openJournal?.());
    $('dash-kpi-card-khata')?.addEventListener('click', () => openKhata?.());

    $('dash-act-new-reg')?.addEventListener('click', () => { openRegister?.(); setTimeout(() => $('add')?.click(), 60); });
    $('dash-act-journal')?.addEventListener('click', () => openJournal?.());
    $('dash-act-khata')?.addEventListener('click', () => openKhata?.());
    $('dash-act-summary')?.addEventListener('click', () => openSummary?.());

    document.addEventListener('hisaab:saved', () => { if (isActive()) render(); });

    return { isActive, setPage, render };
  }

  window.HisaabDashboard = { mount };
})();

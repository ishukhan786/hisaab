(() => {
  'use strict';
  const nfIN=new Intl.NumberFormat('en-IN');
  const validDateSet=new Set();
  const digits=v=>String(v).replace(/[۰-۹]/g,c=>String(c.charCodeAt(0)-1776)).replace(/[٠-٩]/g,c=>String(c.charCodeAt(0)-1632)).replace(/٬/g,',');
  const formatAllah=v=>String(v).replace(/[۰-۹]/g,c=>String(c.charCodeAt(0)-1776)).replace(/[٠-٩]/g,c=>String(c.charCodeAt(0)-1632)).replace(/(^|[\s\u060C\u06D4()\-]|\u0639\u0628\u062F|\u0621)\u0627\u0644\u0644[\u0651\u0670]*[\u06C1\u0647](?=$|[\s\u060C\u06D4()\-])/g,'$1\uFDF2');
  const amount=v=>{const s=digits(v).replace(/[,\s]/g,'');return !s?0n:/^\d{1,12}$/.test(s)?BigInt(s):null;};
  const format=n=>nfIN.format(n);
  const hasData=r=>[r.detail,r.debit,r.credit].some(v=>v.trim());
  const validDate=s=>{if(typeof s!=='string')return false;if(validDateSet.has(s))return true;if(!/^\d{4}-\d{2}-\d{2}$/.test(s))return false;const t=Date.parse(s);if(isNaN(t)||new Date(t).toISOString().slice(0,10)!==s)return false;if(validDateSet.size>4096)validDateSet.clear();validDateSet.add(s);return true;};
  function normalize(raw,fallback){
    if(raw===undefined)return {date:fallback,rows:[]};
    if(!raw||!validDate(raw.date)||!Array.isArray(raw.rows)||raw.rows.length>1000000)throw Error('Invalid journal');
    const cashCounts={};
    if(raw.cashCounts!==undefined){
      if(!raw.cashCounts||typeof raw.cashCounts!=='object'||Array.isArray(raw.cashCounts)||Object.keys(raw.cashCounts).length>50000)throw Error('Invalid cash counts');
      for(const [date,value] of Object.entries(raw.cashCounts)){
        if(!validDate(date)||typeof value!=='string'||value.length>40)throw Error('Invalid cash count');
        const v=digits(value),n=amount(v);
        if(v.trim())cashCounts[date]=n===null?v:format(n);
      }
    }
    const ids=new Set();
    return {date:raw.date,cashCounts,rows:raw.rows.map(r=>{
      if(!r||!validDate(r.date)||typeof r.detail!=='string'||r.detail.length>2000||['debit','credit'].some(k=>typeof r[k]!=='string'||r[k].length>40))throw Error('Invalid journal entry');
      const id=typeof r.id==='string'&&r.id.length<100&&!ids.has(r.id)?r.id:crypto.randomUUID();ids.add(id);
      const result={id,date:r.date,detail:formatAllah(r.detail)};
      for(const k of ['debit','credit']){const v=digits(r[k]),n=amount(v);result[k]=v.trim()&&n!==null?format(n):v;}
      return result;
    }).filter(hasData)};
  }
  function mount({getState,save,today,exportSheet,markDirty,markDeleted}){
    const $=id=>document.getElementById(id),nodes=new Map();let undo=null;
    const data=()=>getState().journal;
    const active=()=>document.body.classList.contains('journal-view');
    let jIndexRef=null,jIndexLen=-1,jByDate=new Map();
    function ensureDateIndex(){
      const rows=data().rows;
      if(jIndexRef===rows&&jIndexLen===rows.length)return;
      jByDate=new Map();
      for(let i=0,len=rows.length;i<len;i++){
        const r=rows[i];
        let list=jByDate.get(r.date);
        if(!list){list=[];jByDate.set(r.date,list);}
        list.push(r);
      }
      jIndexRef=rows;jIndexLen=rows.length;
    }
    const rowsForDate=d=>{ensureDateIndex();return jByDate.get(d)||[];};
    const selected=()=>rowsForDate(data().date).filter(hasData);
    const dateLabel=s=>s.split('-').reverse().join('/');
    const formatUrduDate = s => {
      if (!s || typeof s !== 'string') return '';
      const parts = s.trim().split('-');
      if (parts.length !== 3) return s;
      const y = parts[0];
      const m = parseInt(parts[1], 10);
      const d = parseInt(parts[2], 10);
      const urduMonths = [
        'جنوری', 'فروری', 'مارچ', 'اپریل', 'مئی', 'جون',
        'جولائی', 'اگست', 'ستمبر', 'اکتوبر', 'نومبر', 'دسمبر'
      ];
      const monthName = urduMonths[m - 1] || parts[1];
      return `تاریخ: ${d} ${monthName} ${y}ء`;
    };
    let cachedOpeningDate=null,cachedOpeningResult=null;
    function ensureDraft(){const activeDate=data().date,dayRows=rowsForDate(activeDate);let draft=dayRows.find(r=>!hasData(r));if(!draft){draft={id:crypto.randomUUID(),date:activeDate,detail:'',debit:'',credit:''};data().rows.push(draft);jIndexLen=-1;}return draft;}
    function renderBalance(el,val,valid,invalidText='—'){
      const bKey=valid?String(val):'inv:'+invalidText;
      if(el._balKey===bKey)return;
      el._balKey=bKey;
      el.classList.remove('is-jama','is-banam');el.replaceChildren();
      if(!valid){el.textContent=invalidText;return;}
      const abs=val<0n?-val:val,numSpan=document.createElement('span');
      numSpan.className='bal-num';numSpan.textContent=format(abs);el.append(numSpan);
      if(val!==0n){
        const isJama=val>0n;el.classList.add(isJama?'is-jama':'is-banam');
        const tag=document.createElement('span');tag.className='bal-tag';tag.textContent=isJama?'جمع':'بنام';
        el.append(' ',tag);
      }
    }
    const fmtBalText=b=>b>0n?`${format(b)} جمع`:b<0n?`${format(-b)} بنام`:'0';
    function openingBalance(){
      const date=data().date;
      if(cachedOpeningDate===date&&cachedOpeningResult)return cachedOpeningResult;
      const counts=data().cashCounts||{};
      const last=Object.keys(counts).filter(d=>d<date&&counts[d].trim()).sort().at(-1);
      let value=last?amount(counts[last]):0n,valid=value!==null;
      if(value===null)value=0n;
      for(const r of data().rows){
        if(!hasData(r)||r.date>=date||(last&&r.date<=last))continue;
        const debit=amount(r.debit),credit=amount(r.credit);
        if(debit===null||credit===null)valid=false;else value+=credit-debit;
      }
      cachedOpeningDate=date;
      cachedOpeningResult={value,valid,source:last};
      return cachedOpeningResult;
    }
    function recalculate(){
      const prior=openingBalance(),opening=prior.value;
      let valid=prior.valid,debit=0n,credit=0n,dayValid=true,serial=1;
      $('journal-opening').title=prior.source?'موجودہ نقد بیلنس ('+dateLabel(prior.source)+') اور اس کے بعد کی انٹریوں سے':'پچھلی انٹریوں کے حساب سے؛ موجودہ نقد بیلنس ابھی درج نہیں ہوئی';
      const openingValid=valid;
      renderBalance($('journal-opening'),opening,valid,'رقم درست کریں');let balance=opening;
      let populatedCount=0;
      const activeDate=data().date;
      const dayRows=rowsForDate(activeDate);
      for(let i=0,len=dayRows.length;i<len;i++){
        const r=dayRows[i];
        const populated=hasData(r);
        if(populated)populatedCount++;
        const d=amount(r.debit),c=amount(r.credit),tr=nodes.get(r.id);if(!tr)continue;
        tr.classList.toggle('journal-draft',!populated);
        tr.dataset.journalPopulated = String(populated);
        const sCell=tr._sTd||tr.querySelector('.journal-serial');
        if(sCell)sCell.textContent=populated?String(serial++):'＋';
        for(const k of ['debit','credit']){const input=tr._inputs?.[k]||tr.querySelector('[data-journal="'+k+'"]');const inv= (k==='debit'?d:c)===null;const prop=k==='debit'?'_invD':'_invC';if(tr[prop]!==inv){tr[prop]=inv;input.setCustomValidity(inv?'صرف مثبت مکمل رقم لکھیں':'');input.setAttribute('aria-invalid',String(inv));}}
        if(d===null||c===null){valid=false;dayValid=false;}else{balance+=c-d;debit+=d;credit+=c;}
        const balCell=tr._balTd||tr.querySelector('.journal-balance');
        if(!populated){if(balCell._balKey!=='empty'){balCell._balKey='empty';balCell.classList.remove('is-jama','is-banam');balCell.replaceChildren();}}
        else renderBalance(balCell,balance,valid,'—');
      }
      $('journal-total-debit').textContent=dayValid?format(debit):'—';$('journal-total-credit').textContent=dayValid?format(credit):'—';
      renderBalance($('journal-closing'),balance,valid,'—');
      $('journal-message').textContent=valid?'بقایا = پچھلا بقایا + جمع − بنام':'رقم درست کریں؛ غلط رقم کی وجہ سے بقایا کا حساب مکمل نہیں ہے۔';$('journal-message').classList.toggle('error',!valid);
      $('cash-opening').textContent=openingValid?format(opening):'—';
      $('cash-credit').textContent=dayValid?format(credit):'—';
      $('cash-debit').textContent=dayValid?format(debit):'—';
      $('cash-expected').textContent=valid?format(balance):'—';
      const cashInput=$('journal-cash-count'),raw=data().cashCounts?.[activeDate]||'',count=amount(raw),entered=!!raw.trim();
      cashInput.setAttribute('aria-invalid',String(count===null));
      cashInput.setCustomValidity(count===null?'صرف مثبت مکمل رقم لکھیں':'');
      $('cash-count-print').textContent=entered?(count===null?'رقم درست کریں':format(count)):'درج نہیں کیا';
      const difference=$('cash-difference');difference.classList.remove('cash-short','cash-extra','cash-equal');
      if(!valid||count===null)difference.textContent='رقم درست کریں';
      else if(!entered)difference.textContent='موجودہ نقد بیلنس درج کریں';
      else {
        const delta=count-balance;
        difference.classList.add(delta<0n?'cash-short':delta>0n?'cash-extra':'cash-equal');
        difference.textContent=delta===0n?'حساب برابر ✓':format(delta<0n?-delta:delta)+(delta<0n?' کم ہے':' زیادہ ہے');
      }
      $('journal-count').textContent=populatedCount+' اندراجات';
      $('journal-date-print').textContent=dateLabel(activeDate);
      const urduDateEl = $('journal-print-date-urdu');
      if (urduDateEl) urduDateEl.textContent = formatUrduDate(activeDate);
      $('journal-undo').hidden=!undo;
      return valid&&count!==null;
    }
    function makeJournalIconSvg(type) {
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
    const editingJournalIds = new Set();
    function syncJournalRowLock(tr, r) {
      const populated = hasData(r);
      const isEditing = !populated || editingJournalIds.has(r.id);
      tr.classList.toggle('is-row-locked', !isEditing);
      tr.classList.toggle('is-row-editing', populated && isEditing);
      if (tr._inputs) {
        for (const inp of Object.values(tr._inputs)) {
          inp.readOnly = !isEditing;
        }
      }
      if (tr._editBtn) {
        tr._editBtn.hidden = !populated;
        tr._editBtn.replaceChildren(makeJournalIconSvg(isEditing ? 'save' : 'edit'));
        tr._editBtn.classList.toggle('is-editing', isEditing);
        tr._editBtn.title = isEditing ? 'تبدیلیاں محفوظ کر کے قطار لاک کریں' : 'اس قطار میں ترمیم کریں';
      }
      if (tr._delBtn) {
        tr._delBtn.hidden = !populated;
      }
    }
    function addNode(r, container = null){
      const tr=document.createElement('tr');tr.dataset.journalId=r.id;nodes.set(r.id,tr);
      const sTd=document.createElement('td');sTd.className='journal-serial number';tr.append(sTd);
      tr._sTd=sTd;tr._inputs={};
      for(const key of ['detail','debit','credit']){
        const td=document.createElement('td');const input=document.createElement(key==='detail'?'textarea':'input');input.dataset.journal=key;input.value=r[key];input.setAttribute('aria-label',key==='detail'?'تفصیل':key==='debit'?'بنام':'جمع');input.autocomplete='off';
        tr._inputs[key]=input;
        if(key==='detail'){input.rows=1;input.maxLength=2000;input.placeholder='تفصیل لکھیں…';}else{input.inputMode='numeric';input.className='journal-money';input.maxLength=30;input.placeholder='0';}
        input.addEventListener('input',e=>{if(e.isComposing||input.readOnly)return;const wasPopulated=hasData(r);if(key!=='detail')input.value=digits(input.value);else{const v=formatAllah(input.value);if(v!==input.value){const pos=input.selectionStart,diff=v.length-input.value.length;input.value=v;if(pos!==null){const np=Math.max(0,pos+diff);input.setSelectionRange(np,np);}}}r[key]=input.value;if(!wasPopulated&&hasData(r)){editingJournalIds.add(r.id);syncJournalRowLock(tr,r);}const draft=ensureDraft();if(!nodes.has(draft.id))addNode(draft);if(key!=='detail'||wasPopulated!==hasData(r))recalculate();markDirty?.(r);save(false,true);});
        input.addEventListener('paste', e => {
          if (input.readOnly) { e.preventDefault(); return; }
          const pasteData = (e.clipboardData || window.clipboardData)?.getData('text');
          if (pasteData === undefined || pasteData === null) return;
          e.preventDefault();
          const wasPopulated = hasData(r);
          let cleaned = pasteData.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
          if (key === 'detail') {
            cleaned = formatAllah(cleaned.trim().replace(/\n+/g, ' '));
          } else {
            cleaned = digits(cleaned.trim()).replace(/[^\d.-]/g, '');
          }
          const start = input.selectionStart ?? input.value.length;
          const end = input.selectionEnd ?? input.value.length;
          input.value = input.value.slice(0, start) + cleaned + input.value.slice(end);
          const nextPos = start + cleaned.length;
          if (typeof input.setSelectionRange === 'function') input.setSelectionRange(nextPos, nextPos);
          r[key] = input.value;
          if (!wasPopulated && hasData(r)) { editingJournalIds.add(r.id); syncJournalRowLock(tr, r); }
          const draft = ensureDraft();
          if (!nodes.has(draft.id)) addNode(draft);
          recalculate();
          markDirty?.(r);
          save(false,true);
        });
        input.addEventListener('compositionend',()=>input.dispatchEvent(new Event('input')));
        input.addEventListener('blur',()=>{if(input.readOnly)return;if(key!=='detail'&&input.value.trim()&&amount(input.value)!==null){input.value=format(amount(input.value));r[key]=input.value;}markDirty?.(r);save(true,true);});
        input.addEventListener('keydown', e => {
          if (e.isComposing || input.readOnly) return;
          const finishAndJumpNext = () => {
            if (key !== 'detail' && input.value.trim() && amount(input.value) !== null) {
              input.value = format(amount(input.value));
              r[key] = input.value;
            }
            if (hasData(r)) {
              editingJournalIds.delete(r.id);
              syncJournalRowLock(tr, r);
              recalculate();
              markDirty?.(r);
              save(true, true);
            }
            const next = ensureDraft();
            if (!nodes.has(next.id)) addNode(next);
            const nextTr = nodes.get(next.id);
            const nextDetail = nextTr?._inputs?.detail || nextTr?.querySelector('textarea');
            if (nextDetail) {
              nextTr.scrollIntoView({ block: 'nearest' });
              nextDetail.focus();
            }
          };
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            if (key === 'detail') {
              const hasAmt = Boolean((r.debit && r.debit.trim()) || (r.credit && r.credit.trim()));
              if (hasAmt && r.detail.trim()) {
                finishAndJumpNext();
              } else {
                tr._inputs.debit?.focus();
                tr._inputs.debit?.select?.();
              }
            } else if (key === 'debit') {
              if (input.value.trim()) {
                finishAndJumpNext();
              } else {
                tr._inputs.credit?.focus();
                tr._inputs.credit?.select?.();
              }
            } else {
              finishAndJumpNext();
            }
            return;
          }
          if (e.key === 'Tab' && !e.shiftKey && key === 'credit') {
            e.preventDefault();
            finishAndJumpNext();
          }
        });
        td.append(input);
        if(key==='detail') td.className='journal-description';
        tr.append(td);
      }
      const balance=document.createElement('td');balance.className='journal-balance';tr._balTd=balance;tr.append(balance);

      const actTd=document.createElement('td');actTd.className='journal-actions-td no-print';
      const actWrap=document.createElement('div');actWrap.className='journal-row-actions';

      const editBtn=document.createElement('button');
      editBtn.type='button';
      editBtn.className='journal-edit-btn no-print';
      editBtn.setAttribute('aria-label','روزنامچہ انٹری میں ترمیم کریں');
      editBtn.onclick=()=>{
        if(!hasData(r)) return;
        if(editingJournalIds.has(r.id)){
          editingJournalIds.delete(r.id);
          for(const k of ['debit','credit']){
            const inp=tr._inputs[k];
            if(inp&&inp.value.trim()&&amount(inp.value)!==null){inp.value=format(amount(inp.value));r[k]=inp.value;}
          }
          syncJournalRowLock(tr,r);
          recalculate();
          markDirty?.(r);
          save(true,true);
        }else{
          editingJournalIds.add(r.id);
          syncJournalRowLock(tr,r);
          tr._inputs.detail?.focus();
        }
      };

      const remove=document.createElement('button');
      remove.className='journal-delete journal-icon-btn no-print';
      remove.type='button';
      remove.append(makeJournalIconSvg('delete'));
      remove.title='انٹری حذف کریں';
      remove.setAttribute('aria-label','روزنامچہ انٹری حذف کریں');
      remove.onclick=async()=>{
        if(hasData(r)){
          const ok=typeof window.ui_confirm==='function'?await window.ui_confirm('کیا آپ واقعی روزنامچہ کی یہ انٹری حذف کرنا چاہتے ہیں؟'):(typeof confirm==='function'?confirm('کیا آپ واقعی روزنامچہ کی یہ انٹری حذف کرنا چاہتے ہیں؟'):true);
          if(!ok)return;
          undo={row:structuredClone(r),index:data().rows.indexOf(r)};
        }
        editingJournalIds.delete(r.id);
        data().rows=data().rows.filter(x=>x.id!==r.id);
        markDeleted?.(r.id);
        refresh();
        save(true,true);
      };

      tr._editBtn=editBtn;
      tr._delBtn=remove;
      actWrap.append(editBtn, remove);
      actTd.append(actWrap);
      tr.append(actTd);
      syncJournalRowLock(tr, r);
      (container||$('journal-rows')).append(tr);
    }
    let needsRefresh=false;
    function refresh(){needsRefresh=false;cachedOpeningDate=null;cachedOpeningResult=null;jIndexLen=-1;editingJournalIds.clear();if(!data())getState().journal={date:today(),rows:[]};$('journal-date').value=data().date;$('journal-cash-count').value=data().cashCounts?.[data().date]||'';ensureDraft();nodes.clear();$('journal-rows').replaceChildren();const fragment=document.createDocumentFragment();rowsForDate(data().date).forEach(r=>addNode(r,fragment));$('journal-rows').append(fragment);recalculate();}
    function setPage(journal){document.body.classList.toggle('journal-view',journal);document.body.classList.remove('khata-view','dashboard-view');$('register-page').hidden=journal;$('journal-page').hidden=!journal;const khataPage=$('khata-page');if(khataPage)khataPage.hidden=true;const dashPage=$('dashboard-page');if(dashPage)dashPage.hidden=true;const viewKhata=$('view-khata');if(viewKhata){viewKhata.setAttribute('aria-pressed','false');viewKhata.setAttribute('aria-selected','false');viewKhata.classList.remove('active');}const viewDash=$('view-dashboard');if(viewDash){viewDash.setAttribute('aria-pressed','false');viewDash.setAttribute('aria-selected','false');viewDash.classList.remove('active');}$('range-drawer').hidden=true;for(const [id,sel] of [['view-register',!journal],['view-journal',journal]]){$(id).setAttribute('aria-pressed',String(sel));$(id).setAttribute('aria-selected',String(sel));$(id).classList.toggle('active',sel);}if(journal){if(data())data().date=today();refresh();}try{localStorage.setItem('hisaab-workspace',journal?'journal':'register');}catch{}}
    $('journal-cash-count').addEventListener('input',e=>{
      const input=e.target;input.value=digits(input.value);
      data().cashCounts??={};
      if(input.value.trim())data().cashCounts[data().date]=input.value;
      else delete data().cashCounts[data().date];
      recalculate();save();
    });
    $('journal-cash-count').addEventListener('blur',e=>{
      const n=amount(e.target.value);
      if(e.target.value.trim()&&n!==null){e.target.value=format(n);data().cashCounts[data().date]=e.target.value;recalculate();}
      save(true);
    });
    $('view-register').onclick=()=>{setPage(false);};$('view-journal').onclick=()=>setPage(true);
    $('journal-date').onchange=()=>{if(!validDate($('journal-date').value)){$('journal-date').value=data().date;return;}data().date=$('journal-date').value;refresh();save(true);};
    function shiftDate(days){
      const current=data().date,date=new Date(current+'T12:00:00Z');
      date.setUTCDate(date.getUTCDate()+days);
      const next=date.toISOString().slice(0,10),input=$('journal-date');
      if(!validDate(next)||(input.min&&next<input.min)||(input.max&&next>input.max))return;
      input.value=next;input.dispatchEvent(new Event('change'));
    }
    $('journal-date-prev').onclick=()=>shiftDate(-1);
    $('journal-date-next').onclick=()=>shiftDate(1);
    $('journal-print')?.addEventListener('click', () => output(false));
    $('journal-pdf')?.addEventListener('click', async () => {
      const btn = $('journal-pdf');
      const original = btn ? btn.innerHTML : '';
      if (btn) btn.disabled = true;
      try {
        const res = await output(true);
        if (res?.status === 'saved') {
          if (btn) btn.innerHTML = '<span aria-hidden="true">✓</span><span>محفوظ ہو گئی</span>';
          if (res.filePath && window.recordSavedPdf) {
            window.recordSavedPdf(res.filePath);
          }
          setTimeout(() => { if (btn) btn.innerHTML = original; }, 2500);
        }
      } finally {
        if (btn) btn.disabled = false;
      }
    });
    $('journal-excel')?.addEventListener('click', () => exportExcel());
    function add(){const row=ensureDraft();if(!nodes.has(row.id))addNode(row);nodes.get(row.id).querySelector('textarea').focus();}
    $('journal-undo').onclick=()=>{if(!undo)return;data().rows.splice(Math.min(undo.index,data().rows.length),0,undo.row);data().date=undo.row.date;markDirty?.(undo.row);undo=null;refresh();save(true,true);};
    function preparePrint(){
      recalculate();
      const urduDateEl = $('journal-print-date-urdu');
      if (urduDateEl) urduDateEl.textContent = formatUrduDate(data().date);
      document.querySelectorAll('.journal-print-value').forEach(n=>n.remove());
      document.querySelectorAll('.journal-delete').forEach(btn => btn.style.setProperty('display', 'none', 'important'));
      for(const tr of nodes.values())tr.querySelectorAll('input,textarea').forEach(input=>{const span=document.createElement('span');span.className='journal-print-value'+(input.dataset.journal==='detail'?'':' journal-money');span.textContent=input.value;input.after(span);});}
    window.addEventListener('afterprint', () => {
      document.querySelectorAll('.journal-delete').forEach(btn => btn.style.removeProperty('display'));
    });
    async function output(pdf=false, options={}){if(!selected().length&&!data().cashCounts?.[data().date]?.trim()){alert('اس تاریخ پر کوئی انٹری موجود نہیں ہے۔');return;}if(!recalculate()){alert('پرنٹ سے پہلے روزنامچے کی رقم درست کریں۔');return;}await document.fonts.ready;preparePrint();const restoreTheme=window.prepareForPrintTheme?window.prepareForPrintTheme():null;if(!window.electronAPI?.previewPDF){try{window.print();}finally{restoreTheme?.();document.querySelectorAll('.journal-delete').forEach(btn => btn.style.removeProperty('display'));}return;}if(document.body.inert){restoreTheme?.();return;}document.body.inert=true;try{const fileName='روزنامچہ_'+data().date+'.pdf';const result=(options?.shareAnywhere&&window.electronAPI?.sharePDFAnywhere)?await window.electronAPI.sharePDFAnywhere(fileName,{landscape:false}):(options?.shareWhatsApp&&window.electronAPI?.sharePDFWhatsApp)?await window.electronAPI.sharePDFWhatsApp(fileName,{landscape:false,phone:options.phone,text:options.text}):pdf?await window.electronAPI.savePDF(fileName,{landscape:false}):await window.electronAPI.previewPDF({landscape:false});if(result?.status==='error')alert('روزنامچہ محفوظ یا پرنٹ نہیں ہو سکا۔ دوبارہ کوشش کریں۔');return result;}catch{alert('روزنامچہ محفوظ یا پرنٹ نہیں ہو سکا۔ دوبارہ کوشش کریں۔');}finally{document.body.inert=false;restoreTheme?.();document.querySelectorAll('.journal-delete').forEach(btn => btn.style.removeProperty('display'));}}
    function exportExcel(){
      if((!selected().length&&!data().cashCounts?.[data().date]?.trim())||!recalculate()){alert('ایکسپورٹ کے لیے درست انٹریاں منتخب کریں۔');return;}
      let bal=openingBalance().value,totD=0n,totC=0n;
      const openText=fmtBalText(bal);
      const entryRows=selected().map((r,i)=>{const d=amount(r.debit),c=amount(r.credit);bal+=c-d;totD+=d;totC+=c;return [i+1,r.detail,{number:String(d)},{number:String(c)},fmtBalText(bal)];});
      const rows=[['نمبر شمار','تفصیل','بنام','جمع','بقایا'],['—','ابتدائی بیلنس (سابقہ کیش)','','',openText],...entryRows,['','کل حساب / آخری بقایا',{number:String(totD)},{number:String(totC)},fmtBalText(bal)]];
      rows.push([],['','روزانہ کیش خلاصہ'],['','سابقہ کیش','','',openText],['','ٹوٹل جمع','','',{number:String(totC)}],['','ٹوٹل بنام','','',{number:String(totD)}],['','حساب کے مطابق موجود ہونا چاہیے','','',{number:String(bal)}]);
      const raw=data().cashCounts?.[data().date]||'',count=amount(raw);
      rows.push(['','موجودہ نقد بیلنس','','',raw.trim()?{number:String(count)}:'درج نہیں کیا']);
      rows.push(['','فرق — کمی / زیادتی','','',$('cash-difference').textContent]);
      exportSheet(rows,'روزنامچہ_'+data().date+'.xlsx');
    }
    function getShareData(){
      const d = data()?.date || today();
      const rows = selected();
      let bal = openingBalance().value, totD = 0n, totC = 0n;
      const openText = fmtBalText(bal);
      for (const r of rows) {
        const dv = amount(r.debit), cv = amount(r.credit);
        if (dv !== null && cv !== null) { bal += cv - dv; totD += dv; totC += cv; }
      }
      const summaryText = [
        `*روزنامچہ کیش رپورٹ*`,
        `تاریخ: ${d}`,
        `انٹریاں: ${rows.length}`,
        `سابقہ کیش: ${openText}`,
        `ٹوٹل جمع: ${format(totC)}`,
        `ٹوٹل بنام: ${format(totD)}`,
        `موجودہ بقایا: ${fmtBalText(bal)}`
      ].join('\n');
      return { valid: (rows.length > 0 || Boolean(data()?.cashCounts?.[d]?.trim())) && recalculate(), fileName: 'روزنامچہ_' + d + '.pdf', landscape: false, phone: '', summaryText };
    }
    if(data())data().date=today();
    if(active())refresh(); else needsRefresh=true;

    // Roznamcha Top Section Hide / Unhide Toggle
    const J_TOP_KEY = 'hisaab-journal-top-hidden-v1';
    const jTopBtn = $('journal-toggle-top-btn');
    let jTopHidden = false;
    try { jTopHidden = localStorage.getItem(J_TOP_KEY) === '1'; } catch (_) {}
    function syncJournalTopUI() {
      document.body.classList.toggle('journal-top-hidden', jTopHidden);
      if (jTopBtn) {
        jTopBtn.setAttribute('aria-pressed', String(jTopHidden));
        jTopBtn.textContent = jTopHidden ? '▼ اوپر والا حصہ دکھائیں' : '▲ اوپر والا حصہ چھپائیں';
      }
    }
    syncJournalTopUI();
    jTopBtn?.addEventListener('click', () => {
      jTopHidden = !jTopHidden;
      try { localStorage.setItem(J_TOP_KEY, jTopHidden ? '1' : '0'); } catch (_) {}
      syncJournalTopUI();
    });

    // Roznamcha Executive Calculator (+, -, *, /, %, Drag, History, Alt+C)
    const calcBtn = $('journal-calc-btn');
    const calcPanel = $('journal-calc-panel');
    const calcDisplay = $('jcalc-display');
    const calcExprEl = $('jcalc-expr');
    const calcStatusEl = $('jcalc-status');
    const calcHistEl = $('jcalc-history');
    const calcClearHistBtn = $('jcalc-clear-hist');
    const calcGrid = calcPanel?.querySelector('.jcalc-grid');
    const calcDragHandle = $('jcalc-drag-handle');
    let calcExpr = '';
    let calcJustEvaluated = false;
    const calcHistory = [];
    let lastActiveJournalRowId = null;
    let lastFocusedJournalDetail = null;

    $('journal-rows')?.addEventListener('focusin', e => {
      const tr = e.target?.closest?.('tr[data-journal-id]');
      if (tr) lastActiveJournalRowId = tr.dataset.journalId;
      if (e.target?.dataset?.journal === 'detail' && !e.target.readOnly) {
        lastFocusedJournalDetail = e.target;
      }
    });

    // Roznamcha Quick Tags (matches Khata quick tags)
    document.querySelector('.journal-quick-tags')?.addEventListener('click', e => {
      const btn = e.target?.closest?.('.journal-quick-tag');
      if (!btn) return;
      const tag = btn.dataset.jtag || '';
      if (!tag) return;
      let target = (lastFocusedJournalDetail && document.body.contains(lastFocusedJournalDetail) && !lastFocusedJournalDetail.readOnly)
        ? lastFocusedJournalDetail
        : null;
      if (!target) {
        const draft = ensureDraft();
        if (!nodes.has(draft.id)) addNode(draft);
        const draftNode = nodes.get(draft.id);
        target = draftNode?._inputs?.detail || draftNode?.querySelector('textarea[data-journal="detail"]') || null;
      }
      if (!target || target.readOnly) return;
      const cur = target.value.trim();
      target.value = cur ? `${cur} (${tag})` : `${tag} — `;
      target.focus();
      target.scrollIntoView({ block: 'nearest' });
      target.dispatchEvent(new Event('input', { bubbles: true }));
    });

    function safeEvalMath(rawExpr) {
      const cleaned = String(rawExpr || '').replace(/,/g, '').replace(/×/g, '*').replace(/÷/g, '/').replace(/−/g, '-').trim();
      if (!cleaned || !/^[0-9+\-*/%.()\s]+$/.test(cleaned)) return null;
      const tokens = cleaned.match(/\d+(?:\.\d+)?|\.\d+|[+\-*/%()]/g);
      if (!tokens) return null;
      let pos = 0;
      const peek = () => tokens[pos];
      const next = () => tokens[pos++];
      function parseExpr() {
        let val = parseTerm();
        while (peek() === '+' || peek() === '-') {
          const op = next();
          const rhs = parseTerm();
          val = op === '+' ? val + rhs : val - rhs;
        }
        return val;
      }
      function parseTerm() {
        let val = parseFactor();
        while (peek() === '*' || peek() === '/' || peek() === '%') {
          const op = next();
          const rhs = parseFactor();
          if (op === '*') val *= rhs;
          else if (op === '/') { if (rhs === 0) throw new Error('div0'); val /= rhs; }
          else val = val % rhs;
        }
        return val;
      }
      function parseFactor() {
        if (peek() === '+') { next(); return parseFactor(); }
        if (peek() === '-') { next(); return -parseFactor(); }
        if (peek() === '(') {
          next();
          const v = parseExpr();
          if (peek() === ')') next();
          return v;
        }
        const tok = next();
        const num = Number(tok);
        if (!Number.isFinite(num)) throw new Error('nan');
        return num;
      }
      try {
        const res = parseExpr();
        if (pos !== tokens.length || !Number.isFinite(res)) return null;
        return Math.round(res * 1e6) / 1e6;
      } catch (_) {
        return null;
      }
    }

    function formatCalcNumber(num) {
      if (num === null || !Number.isFinite(num)) return 'Error';
      const [intPart, decPart] = String(num).split('.');
      const formattedInt = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
      return decPart !== undefined ? `${formattedInt}.${decPart}` : formattedInt;
    }

    function updateCalcScreen(exprStr, displayStr) {
      if (calcExprEl) calcExprEl.textContent = exprStr;
      if (calcDisplay) calcDisplay.value = displayStr;
    }

    function renderCalcHistory() {
      if (!calcHistEl) return;
      const hasHist = calcHistory.length > 0;
      calcHistEl.hidden = !hasHist;
      if (calcClearHistBtn) calcClearHistBtn.hidden = !hasHist;
      if (!hasHist) { calcHistEl.replaceChildren(); return; }
      const frag = document.createDocumentFragment();
      for (const item of calcHistory) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'jcalc-hist-chip';
        chip.dataset.val = String(item.res);
        chip.textContent = `${item.expr} = ${item.pretty}`;
        chip.title = 'کلک کر کے نتیجہ لوڈ کریں';
        frag.append(chip);
      }
      calcHistEl.replaceChildren(frag);
    }

    calcHistEl?.addEventListener('click', e => {
      const chip = e.target?.closest?.('.jcalc-hist-chip');
      if (!chip) return;
      calcExpr = chip.dataset.val || '';
      calcJustEvaluated = true;
      updateCalcScreen('', formatCalcNumber(Number(calcExpr)));
      calcDisplay?.focus();
    });
    calcClearHistBtn?.addEventListener('click', () => {
      calcHistory.length = 0;
      renderCalcHistory();
      calcDisplay?.focus();
    });

    function handleCalcInput(val) {
      if (calcStatusEl) calcStatusEl.textContent = '';
      if (val === 'clear') {
        calcExpr = '';
        calcJustEvaluated = false;
        updateCalcScreen('', '0');
        return;
      }
      if (val === 'back') {
        if (calcJustEvaluated) {
          calcExpr = '';
          calcJustEvaluated = false;
          updateCalcScreen('', '0');
          return;
        }
        calcExpr = calcExpr.slice(0, -1);
        updateCalcScreen(calcExpr, calcExpr || '0');
        return;
      }
      if (val === '=') {
        if (!calcExpr) return;
        const res = safeEvalMath(calcExpr);
        if (res === null) {
          updateCalcScreen(calcExpr + ' =', 'Error');
          calcJustEvaluated = true;
          return;
        }
        const pretty = formatCalcNumber(res);
        if (/[+\-*/%]/.test(calcExpr)) {
          calcHistory.unshift({ expr: calcExpr, res, pretty });
          if (calcHistory.length > 6) calcHistory.pop();
          renderCalcHistory();
        }
        updateCalcScreen(calcExpr + ' =', pretty);
        calcExpr = String(res);
        calcJustEvaluated = true;
        return;
      }
      const isOp = ['+', '-', '*', '/', '%'].includes(val);
      if (calcJustEvaluated) {
        calcJustEvaluated = false;
        if (!isOp) calcExpr = '';
      }
      if (isOp) {
        if (!calcExpr && val !== '-') return;
        if (/[+\-*/%]$/.test(calcExpr)) calcExpr = calcExpr.slice(0, -1);
      }
      calcExpr += val;
      updateCalcScreen(calcExpr, calcExpr);
    }

    function toggleCalc(open) {
      if (!calcPanel || !calcBtn) return;
      const next = typeof open === 'boolean' ? open : calcPanel.hidden;
      calcPanel.hidden = !next;
      calcBtn.setAttribute('aria-expanded', String(next));
      if (next) calcDisplay?.focus();
    }

    calcBtn?.addEventListener('click', () => toggleCalc());
    $('jcalc-close')?.addEventListener('click', () => toggleCalc(false));
    calcGrid?.addEventListener('click', e => {
      const btn = e.target?.closest?.('[data-calc]');
      if (btn) handleCalcInput(btn.dataset.calc);
    });
    calcDisplay?.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === '=') { e.preventDefault(); handleCalcInput('='); return; }
      if (e.key === 'Escape') { e.preventDefault(); toggleCalc(false); return; }
      if (e.key === 'Backspace') { e.preventDefault(); handleCalcInput('back'); return; }
      if (e.key === 'c' || e.key === 'C' || e.key === 'Delete') { e.preventDefault(); handleCalcInput('clear'); return; }
      if (/^[0-9+\-*/%.]$/.test(e.key)) { e.preventDefault(); handleCalcInput(e.key); }
    });
    calcDisplay?.addEventListener('input', () => {
      calcExpr = digits(calcDisplay.value).replace(/[^0-9+\-*/%.]/g, '');
      calcDisplay.value = calcExpr || '0';
    });

    // Global Alt+C shortcut inside Roznamcha
    document.addEventListener('keydown', e => {
      if (active() && e.altKey && !e.ctrlKey && !e.metaKey && (e.code === 'KeyC' || e.key.toLowerCase() === 'c')) {
        e.preventDefault();
        toggleCalc();
      }
    });

    // 60fps GPU-accelerated drag on header
    if (calcDragHandle && calcPanel) {
      let dragX = 0, dragY = 0, startX = 0, startY = 0, dragging = false, rafDrag = false;
      const applyDrag = () => {
        rafDrag = false;
        calcPanel.style.transform = `translate3d(${dragX}px, ${dragY}px, 0)`;
      };
      calcDragHandle.addEventListener('pointerdown', e => {
        if (e.target?.closest?.('button')) return;
        dragging = true;
        startX = e.clientX - dragX;
        startY = e.clientY - dragY;
        calcDragHandle.setPointerCapture?.(e.pointerId);
      });
      calcDragHandle.addEventListener('pointermove', e => {
        if (!dragging) return;
        dragX = e.clientX - startX;
        dragY = e.clientY - startY;
        if (!rafDrag) { rafDrag = true; requestAnimationFrame(applyDrag); }
      });
      const endDrag = () => { dragging = false; };
      calcDragHandle.addEventListener('pointerup', endDrag);
      calcDragHandle.addEventListener('pointercancel', endDrag);
    }

    function getCalcIntResult() {
      const evaluated = calcExpr ? safeEvalMath(calcExpr) : safeEvalMath(calcDisplay?.value || '0');
      if (evaluated === null) return null;
      return String(Math.round(Math.abs(evaluated)));
    }

    $('jcalc-copy')?.addEventListener('click', async () => {
      const val = calcDisplay?.value?.replace(/,/g, '') || '0';
      try {
        await navigator.clipboard?.writeText(val);
        if (calcStatusEl) calcStatusEl.textContent = '✓ کاپی ہو گیا';
      } catch (_) {}
    });

    function insertCalcToJournal(field) {
      const amt = getCalcIntResult();
      if (!amt || amt === '0') {
        if (calcStatusEl) calcStatusEl.textContent = 'پہلے رقم حساب کریں';
        return;
      }
      let row = lastActiveJournalRowId ? rowsForDate(data().date).find(x => x.id === lastActiveJournalRowId) : null;
      if (row && hasData(row) && !editingJournalIds.has(row.id)) row = null;
      if (!row) row = ensureDraft();
      if (!nodes.has(row.id)) addNode(row);
      const tr = nodes.get(row.id);
      const inp = tr?._inputs?.[field];
      if (inp) {
        row[field] = format(BigInt(amt));
        inp.value = row[field];
        editingJournalIds.add(row.id);
        syncJournalRowLock(tr, row);
        recalculate();
        markDirty?.(row);
        save(true, true);
        if (calcStatusEl) calcStatusEl.textContent = field === 'credit' ? '✓ جمع میں شامل' : '✓ بنام میں شامل';
        tr.scrollIntoView({ block: 'nearest' });
        tr._inputs?.detail?.focus();
      }
    }
    $('jcalc-to-credit')?.addEventListener('click', () => insertCalcToJournal('credit'));
    $('jcalc-to-debit')?.addEventListener('click', () => insertCalcToJournal('debit'));

    return {isActive:active,refresh,reset:()=>{undo=null;if(active())refresh();else{cachedOpeningDate=null;cachedOpeningResult=null;jIndexLen=-1;needsRefresh=true;}},add,preparePrint,output,exportExcel,getShareData};
  }
  window.HisaabJournal={normalize,mount};
})();

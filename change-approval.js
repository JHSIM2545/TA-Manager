/**
 * TA 관리 포털 - 담당자 이관 / 안건 삭제 + 지사장 승인(승인·반려·보류) 모듈
 *
 * 동작 방식
 *  1) 컨설턴트가 이관/삭제를 하면 즉시 DB에 적용하고, 원복용 스냅샷과 함께 ta_change_requests 에 'pending' 으로 기록한다.
 *  2) 지사장(isMasterUser) 화면에는 대기/보류 건이 팝업으로 뜬다.
 *       승인 → 현재 상태 그대로 확정
 *       반려 → 이관은 이전 담당자로, 삭제는 안건(+지도핀/메모/일정/댓글/명함)을 복구
 *       보류 → 보류 상태로 두고, 확정(승인/반려)될 때까지 주기적으로 계속 다시 팝업
 *  3) 지사장 본인이 직접 이관/삭제하는 경우는 승인할 상대가 없으므로 자동 승인(이력만 남김)한다.
 *
 * index.html / admin.html 공용. 전역: db(window.supabase), currentUser, isMasterUser, CONSULTANTS, loadAllFromSupabase, render 등을 사용.
 */
(function () {
  'use strict';
  if (window.TAChange) return;

  const T_REQ = 'ta_change_requests';
  // 삭제 시 함께 지우고(반려 시 복구) 하는 연관 테이블. 연락처(ta_contacts)는 주소록 성격이라 보존한다.
  const DEL_CHILDREN = ['ta_places', 'ta_notes', 'ta_schedules', 'ta_comments', 'ta_cards'];
  // 이관 시 담당자(consultant) 값을 함께 바꿀 테이블
  const MOVE_TABLES = ['ta_contacts', 'ta_places', 'ta_notes', 'ta_schedules', 'ta_comments', 'ta_cards'];
  const POLL_MS = 15000;          // 지사장 화면 대기건 확인 주기
  const HOLD_REPOP_MS = 5 * 60 * 1000;   // 보류건 재팝업 간격

  const sb = () => window.supabase;
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const me = () => { try { return (currentUser && currentUser.name) || '알 수 없음'; } catch (e) { return '알 수 없음'; } };
  const isMgr = () => { try { return typeof isMasterUser === 'function' && !!isMasterUser(); } catch (e) { return false; } };
  const kst = iso => { try { return new Date(iso).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }); } catch (e) { return ''; } };
  const won = n => (Number(n) || 0).toLocaleString('ko-KR') + '원';
  async function q(p) { const r = await p; if (r && r.error) throw r.error; return r ? r.data : null; }
  function audit(action, company, leadId, lines) {
    try { if (typeof logActivity === 'function') logActivity(me(), action, company, leadId, lines || []); } catch (e) {}
  }
  function toast(msg, ms) { try { if (typeof ta3Toast === 'function') return ta3Toast(msg, ms || 3200); } catch (e) {} try { alert(msg); } catch (e) {} }

  async function refreshUi() {
    try { if (typeof loadAllFromSupabase === 'function') await loadAllFromSupabase(); } catch (e) {}
    try { if (typeof render === 'function') render(); } catch (e) {}
    try { if (typeof ta3Refresh === 'function') ta3Refresh(); } catch (e) {}
    try { if (typeof ta4PsAdminRender === 'function') ta4PsAdminRender(); } catch (e) {}
    try { if (typeof refreshActivityLog === 'function') refreshActivityLog(); } catch (e) {}
  }
  function closeDetail() { try { if (typeof ta4Close === 'function') ta4Close('ta2DetailOverlay'); } catch (e) {} }

  async function moveChildren(leadId, to) {
    for (const t of MOVE_TABLES) {
      try { await sb().from(t).update({ consultant: to }).eq('lead_id', String(leadId)); } catch (e) {}
    }
  }

  // ───────────────────────── 이관 ─────────────────────────
  async function transferLead(leadId, to, opts) {
    opts = opts || {};
    const d = sb();
    const lead = await q(d.from('ta_leads').select('*').eq('id', leadId).maybeSingle());
    if (!lead) throw new Error('안건을 찾을 수 없습니다.');
    const from = lead.consultant;
    if (!to || to === from) throw new Error('현재 담당자와 같습니다.');
    const mgr = isMgr(), nowIso = new Date().toISOString();
    const reqId = (await q(d.from(T_REQ).insert([{
      kind: 'transfer', lead_id: String(leadId), company: lead.company, from_consultant: from, to_consultant: to,
      requested_by: me(), reason: opts.reason || null,
      snapshot: { prev: { consultant: from, auto_assigned: lead.auto_assigned === undefined ? null : lead.auto_assigned } },
      status: mgr ? 'approved' : 'pending', auto_approved: mgr, decided_by: mgr ? me() : null, decided_at: mgr ? nowIso : null
    }]).select('id').single())).id;
    try {
      let zc = null;
      try { zc = lead.zone && typeof ZoneAssign !== 'undefined' ? ZoneAssign.consultantOf(lead.zone) : null; } catch (e) {}
      await q(d.from('ta_leads').update({ consultant: to, updated_at: nowIso, auto_assigned: !!zc && zc === to }).eq('id', leadId));
    } catch (e) {
      try { await d.from(T_REQ).delete().eq('id', reqId); } catch (x) {}
      throw e;
    }
    await moveChildren(leadId, to);
    audit('담당자이관', lead.company, leadId, [`${from} → ${to}`, mgr ? '지사장 직접 처리(자동 승인)' : '지사장 승인 대기'].concat(opts.reason ? ['사유: ' + opts.reason] : []));
    return { id: reqId, auto: mgr, from, to, company: lead.company };
  }

  // ───────────────────────── 삭제 ─────────────────────────
  async function deleteLead(leadId, opts) {
    opts = opts || {};
    const d = sb();
    const lead = await q(d.from('ta_leads').select('*').eq('id', leadId).maybeSingle());
    if (!lead) throw new Error('안건을 찾을 수 없습니다. (이미 삭제되었을 수 있습니다)');
    const children = {};
    for (const t of DEL_CHILDREN) {
      try { children[t] = (await q(d.from(t).select('*').eq('lead_id', String(leadId)))) || []; } catch (e) { children[t] = []; }
    }
    const mgr = isMgr(), nowIso = new Date().toISOString();
    const reqId = (await q(d.from(T_REQ).insert([{
      kind: 'delete', lead_id: String(leadId), company: lead.company, from_consultant: lead.consultant, to_consultant: null,
      requested_by: me(), reason: opts.reason || null, snapshot: { lead, children },
      status: mgr ? 'approved' : 'pending', auto_approved: mgr, decided_by: mgr ? me() : null, decided_at: mgr ? nowIso : null
    }]).select('id').single())).id;
    try {
      await q(d.from('ta_leads').delete().eq('id', leadId));
    } catch (e) {
      try { await d.from(T_REQ).delete().eq('id', reqId); } catch (x) {}
      throw e;
    }
    for (const t of DEL_CHILDREN) { try { await d.from(t).delete().eq('lead_id', String(leadId)); } catch (e) {} }
    audit('삭제', lead.company, leadId, [`담당 ${lead.consultant}`, mgr ? '지사장 직접 처리(자동 승인)' : '지사장 승인 대기'].concat(opts.reason ? ['사유: ' + opts.reason] : []));
    return { id: reqId, auto: mgr, company: lead.company };
  }

  function doneMsg(kind, r) {
    return r && r.auto ? `${kind} 처리되었습니다.` : `${kind}했습니다. 지사장 승인 대기 중이며, 반려되면 원래대로 복구됩니다.`;
  }

  // ───────────────────────── 승인 / 반려 / 보류 ─────────────────────────
  async function revertTransfer(r) {
    const d = sb(), prev = (r.snapshot && r.snapshot.prev) || {}, from = r.from_consultant;
    const lead = await q(d.from('ta_leads').select('id').eq('id', r.lead_id).maybeSingle());
    if (lead) {
      await q(d.from('ta_leads').update({ consultant: from, updated_at: new Date().toISOString(), auto_assigned: prev.auto_assigned == null ? false : prev.auto_assigned }).eq('id', r.lead_id));
      await moveChildren(r.lead_id, from);
      return;
    }
    // 이관 후 삭제 대기 중인 안건이면, 삭제 반려 시 복구될 스냅샷의 담당자를 이전 담당자로 정정
    const dels = await q(d.from(T_REQ).select('id,snapshot').eq('lead_id', r.lead_id).eq('kind', 'delete').in('status', ['pending', 'hold']));
    for (const x of (dels || [])) {
      const s = x.snapshot || {};
      if (s.lead) { s.lead.consultant = from; s.lead.auto_assigned = prev.auto_assigned == null ? false : prev.auto_assigned; }
      Object.values(s.children || {}).forEach(rows => (rows || []).forEach(row => { row.consultant = from; }));
      await q(d.from(T_REQ).update({ snapshot: s }).eq('id', x.id));
    }
  }
  async function revertDelete(r) {
    const d = sb(), s = r.snapshot || {};
    if (!s.lead) throw new Error('복구용 원본 데이터가 없습니다.');
    const exist = await q(d.from('ta_leads').select('id').eq('id', r.lead_id).maybeSingle());
    if (!exist) await q(d.from('ta_leads').insert([s.lead]));
    for (const t of DEL_CHILDREN) {
      const rows = (s.children && s.children[t]) || [];
      if (!rows.length) continue;
      try { await q(d.from(t).insert(rows)); }
      catch (e) { for (const row of rows) { try { await d.from(t).insert([row]); } catch (x) {} } }
    }
  }

  async function decide(id, action, note) {
    if (!isMgr()) throw new Error('지사장만 처리할 수 있습니다.');
    const d = sb();
    const r = await q(d.from(T_REQ).select('*').eq('id', id).maybeSingle());
    if (!r || (r.status !== 'pending' && r.status !== 'hold')) throw new Error('이미 처리된 건입니다.');
    const nowIso = new Date().toISOString();
    if (action === 'hold') {
      await q(d.from(T_REQ).update({ status: 'hold', decision_note: note || r.decision_note || null }).eq('id', id));
      audit('변경보류', r.company, r.lead_id, [(r.kind === 'transfer' ? '이관' : '삭제') + ' 보류']);
      return r;
    }
    // 동시 처리 방지: 상태를 먼저 선점한 뒤 후속 처리
    const claim = await q(d.from(T_REQ).update({ status: action === 'approve' ? 'approved' : 'rejected', decided_by: me(), decided_at: nowIso, decision_note: note || null })
      .eq('id', id).in('status', ['pending', 'hold']).select('id'));
    if (!claim || !claim.length) throw new Error('이미 처리된 건입니다.');
    if (action === 'reject') {
      try { if (r.kind === 'transfer') await revertTransfer(r); else await revertDelete(r); }
      catch (e) {
        try { await d.from(T_REQ).update({ status: r.status, decided_by: null, decided_at: null }).eq('id', id); } catch (x) {}
        throw e;
      }
    }
    audit(action === 'approve' ? '변경승인' : '변경반려', r.company, r.lead_id,
      [(r.kind === 'transfer' ? `이관 ${r.from_consultant} → ${r.to_consultant}` : '삭제') + (action === 'approve' ? ' 확정' : ' 원복')]);
    return r;
  }

  // ───────────────────────── 지사장 승인 팝업 ─────────────────────────
  let open = [];                // 서버의 대기/보류 건
  const heldAt = {};            // 이번 접속에서 보류 누른 시각 (재팝업 간격 계산)
  let busy = false;

  function injectCss() {
    if (document.getElementById('taChgCss')) return;
    const st = document.createElement('style'); st.id = 'taChgCss';
    st.textContent = `
#taChgOv,#taTrOv{position:fixed;inset:0;z-index:3100000;background:rgba(15,23,42,.55);display:none;align-items:center;justify-content:center;padding:14px;}
#taChgOv.on,#taTrOv.on{display:flex;}
.tac-box{background:#fff;border-radius:16px;width:100%;max-width:560px;max-height:90vh;display:flex;flex-direction:column;box-shadow:0 20px 50px rgba(0,0,0,.35);color:#1a2333;font-family:inherit;}
.tac-hd{padding:16px 18px 10px;display:flex;align-items:center;gap:8px;border-bottom:1px solid #e5e8ef;}
.tac-hd h3{margin:0;font-size:17px;font-weight:900;}
.tac-hd .n{background:#e11d1d;color:#fff;border-radius:99px;font-size:12px;font-weight:800;padding:2px 9px;}
.tac-hd small{margin-left:auto;color:#64748b;font-size:12px;}
.tac-list{overflow:auto;padding:12px 14px;display:flex;flex-direction:column;gap:12px;}
.tac-item{border:1px solid #dbe1ea;border-radius:12px;padding:12px 13px;background:#fafbfd;}
.tac-top{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}
.tac-top b{font-size:15px;}
.tac-top .t{margin-left:auto;font-size:12px;color:#64748b;}
.tac-bd{display:inline-block;font-size:11.5px;font-weight:800;border-radius:6px;padding:2px 8px;color:#fff;}
.tac-bd.transfer{background:#2563eb;}.tac-bd.delete{background:#dc2626;}.tac-bd.hold{background:#d97706;}
.tac-ln{margin-top:7px;font-size:14px;line-height:1.5;word-break:keep-all;}
.tac-ln .arrow{font-weight:900;color:#2563eb;}
.tac-sub{margin-top:3px;font-size:12.5px;color:#64748b;line-height:1.45;}
.tac-bt{display:flex;gap:8px;margin-top:11px;}
.tac-bt button{flex:1;border:none;border-radius:9px;padding:11px 0;font-size:14px;font-weight:800;cursor:pointer;}
.tac-bt .ok{background:#16a34a;color:#fff;}.tac-bt .no{background:#dc2626;color:#fff;}.tac-bt .hd{background:#e2e8f0;color:#1a2333;}
.tac-bt button:disabled{opacity:.5;cursor:default;}
.tac-ft{padding:10px 16px;border-top:1px solid #e5e8ef;font-size:12px;color:#64748b;line-height:1.5;}
.tr-list{padding:12px 14px;display:grid;grid-template-columns:1fr 1fr;gap:8px;overflow:auto;}
.tr-list button{border:1.5px solid #cbd5e1;background:#fff;border-radius:10px;padding:14px 0;font-size:15px;font-weight:800;cursor:pointer;color:#0f2547;}
.tr-list button.on{background:#0f2547;color:#fff;border-color:#0f2547;}
.tr-rs{margin:0 14px 10px;width:calc(100% - 28px);border:1px solid #cbd5e1;border-radius:9px;padding:10px;font-size:14px;box-sizing:border-box;font-family:inherit;}
.tr-bt{display:flex;gap:8px;padding:0 14px 14px;}
.tr-bt button{flex:1;border:none;border-radius:10px;padding:13px 0;font-size:15px;font-weight:800;cursor:pointer;}
.tr-bt .go{background:#2563eb;color:#fff;}.tr-bt .go:disabled{opacity:.45;}.tr-bt .cx{background:#e2e8f0;color:#1a2333;}
`;
    document.head.appendChild(st);
  }
  function ensureOv() {
    injectCss();
    let ov = document.getElementById('taChgOv');
    if (!ov) { ov = document.createElement('div'); ov.id = 'taChgOv'; document.body.appendChild(ov); }
    return ov;
  }

  function itemHtml(r) {
    const held = r.status === 'hold';
    const badge = `<span class="tac-bd ${r.kind}">${r.kind === 'transfer' ? '담당자 이관' : '안건 삭제'}</span>${held ? '<span class="tac-bd hold">보류 중</span>' : ''}`;
    let body = '', sub = '';
    if (r.kind === 'transfer') {
      body = `<span>${esc(r.from_consultant)}</span> <span class="arrow">→</span> <b>${esc(r.to_consultant)}</b> 컨설턴트로 이관됨`;
    } else {
      const l = (r.snapshot && r.snapshot.lead) || {};
      body = `<b>${esc(r.from_consultant)}</b> 컨설턴트의 안건이 삭제됨`;
      sub = [l.product_type, l.amount != null ? won(l.amount) : '', l.stage, l.confidence ? '확도 ' + l.confidence : '', l.registered_date ? '등록 ' + l.registered_date : '']
        .filter(Boolean).map(esc).join(' · ');
    }
    return `<div class="tac-item" data-id="${esc(r.id)}">
      <div class="tac-top">${badge}<b>${esc(r.company || '(상호 없음)')}</b><span class="t">${esc(kst(r.requested_at))}</span></div>
      <div class="tac-ln">${body}</div>
      ${sub ? `<div class="tac-sub">${sub}</div>` : ''}
      <div class="tac-sub">요청자: ${esc(r.requested_by || '-')}${r.reason ? ' · 사유: ' + esc(r.reason) : ''}</div>
      <div class="tac-bt">
        <button type="button" class="ok" onclick="TAChange.act('${esc(r.id)}','approve')">승인</button>
        <button type="button" class="no" onclick="TAChange.act('${esc(r.id)}','reject')">반려</button>
        <button type="button" class="hd" onclick="TAChange.act('${esc(r.id)}','hold')">보류</button>
      </div></div>`;
  }

  function visibleItems() {
    const now = Date.now();
    return open.filter(r => r.status === 'pending' || !heldAt[r.id] || now - heldAt[r.id] > HOLD_REPOP_MS);
  }
  function renderPopup() {
    const items = visibleItems();
    const ov = ensureOv();
    if (!items.length) { ov.classList.remove('on'); ov.innerHTML = ''; return; }
    ov.innerHTML = `<div class="tac-box">
      <div class="tac-hd"><h3>이관·삭제 승인 요청</h3><span class="n">${items.length}</span><small>지사장 최종 확인</small></div>
      <div class="tac-list">${items.map(itemHtml).join('')}</div>
      <div class="tac-ft">승인: 현재 상태로 확정 · 반려: 원래대로 되돌림(이관은 이전 담당자로, 삭제는 안건 복구) · 보류: 확정될 때까지 이 팝업이 계속 다시 표시됩니다.</div></div>`;
    ov.classList.add('on');
  }

  async function poll() {
    if (busy || !isMgr()) return;
    try {
      const rows = await q(sb().from(T_REQ).select('*').in('status', ['pending', 'hold']).order('requested_at', { ascending: true }));
      open = rows || [];
      const ids = new Set(open.map(r => r.id));
      Object.keys(heldAt).forEach(k => { if (!ids.has(k)) delete heldAt[k]; });
      // 다른 곳에서 이미 처리된 보류 기록 정리 후, 새로 뜰 게 있을 때만 갱신 (처리 중 깜빡임 방지)
      renderPopup();
    } catch (e) { /* 테이블 미존재/네트워크 오류는 조용히 무시 */ }
  }

  async function act(id, action) {
    if (busy) return;
    const r = open.find(x => x.id === id); if (!r) return;
    if (action === 'reject') {
      const msg = r.kind === 'transfer'
        ? `'${r.company}' 이관을 반려하고 ${r.from_consultant} 컨설턴트로 되돌릴까요?`
        : `'${r.company}' 삭제를 반려하고 안건을 복구할까요?`;
      if (!confirm(msg)) return;
    }
    busy = true;
    const btns = document.querySelectorAll(`.tac-item[data-id="${id}"] button`); btns.forEach(b => b.disabled = true);
    try {
      await decide(id, action);
      if (action === 'hold') { heldAt[id] = Date.now(); const x = open.find(o => o.id === id); if (x) x.status = 'hold'; }
      else open = open.filter(o => o.id !== id);
      busy = false;
      renderPopup();
      if (action === 'approve') toast('승인(확정)했습니다.');
      else if (action === 'reject') { toast(r.kind === 'transfer' ? '반려: 이전 담당자로 되돌렸습니다.' : '반려: 안건을 복구했습니다.'); await refreshUi(); }
      else toast('보류했습니다. 확정될 때까지 다시 알려드립니다.');
    } catch (e) {
      busy = false;
      btns.forEach(b => b.disabled = false);
      alert('처리 실패: ' + (e.message || e));
      poll();
    }
  }

  // ───────────────────────── 이관 대상 선택 팝업 ─────────────────────────
  let trState = null;
  function openTransfer(leadId) {
    injectCss();
    let lead = null;
    try { lead = (typeof ta2CurLead === 'function' && ta2CurLead()) || null; if (lead && String(lead.id) !== String(leadId)) lead = null; } catch (e) {}
    if (!lead) { try { Object.values(ALL).forEach(a => ((a && a.leads) || []).forEach(l => { if (String(l.id) === String(leadId)) lead = l; })); } catch (e) {} }
    if (!lead) { toast('안건을 찾을 수 없습니다.'); return; }
    const names = (typeof CONSULTANTS !== 'undefined' ? CONSULTANTS : []).filter(n => n !== lead.consultant);
    trState = { id: leadId, company: lead.company, from: lead.consultant, to: '' };
    let ov = document.getElementById('taTrOv');
    if (!ov) { ov = document.createElement('div'); ov.id = 'taTrOv'; document.body.appendChild(ov); }
    ov.innerHTML = `<div class="tac-box">
      <div class="tac-hd"><h3>담당자 이관</h3><small>${esc(lead.company)} · 현재 ${esc(lead.consultant)}</small></div>
      <div class="tr-list">${names.map(n => `<button type="button" onclick="TAChange.pick('${esc(n)}',this)">${esc(n)}</button>`).join('')}</div>
      <textarea class="tr-rs" id="taTrReason" rows="2" placeholder="이관 사유 (선택)"></textarea>
      <div class="tac-ft" style="border-top:none;padding-top:0;">${isMgr() ? '지사장 권한으로 즉시 확정됩니다.' : '이관은 즉시 적용되며, 지사장이 승인하면 확정되고 반려하면 원래 담당자로 되돌아갑니다.'}</div>
      <div class="tr-bt"><button type="button" class="cx" onclick="TAChange.closeTransfer()">취소</button><button type="button" class="go" id="taTrGo" disabled onclick="TAChange.submitTransfer()">이관하기</button></div></div>`;
    ov.classList.add('on');
  }
  function pick(name, btn) {
    if (!trState) return; trState.to = name;
    document.querySelectorAll('#taTrOv .tr-list button').forEach(b => b.classList.toggle('on', b === btn));
    const go = document.getElementById('taTrGo'); if (go) { go.disabled = false; go.textContent = `${name} 컨설턴트에게 이관`; }
  }
  function closeTransfer() { const ov = document.getElementById('taTrOv'); if (ov) ov.classList.remove('on'); trState = null; }
  async function submitTransfer() {
    if (!trState || !trState.to) return;
    const go = document.getElementById('taTrGo'); if (go) go.disabled = true;
    try {
      const reason = (document.getElementById('taTrReason') || {}).value || '';
      const r = await transferLead(trState.id, trState.to, { reason: reason.trim() });
      closeTransfer(); closeDetail();
      toast(doneMsg(`${r.to} 컨설턴트에게 이관`, r), 4200);
      await refreshUi();
    } catch (e) { if (go) go.disabled = false; alert('이관 실패: ' + (e.message || e)); }
  }

  // ───────────────────────── 시작 ─────────────────────────
  function boot() {
    setInterval(() => { if (!document.hidden) poll(); }, POLL_MS);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
    // 로그인 직후 바로 뜨도록 초기 몇 분간 짧은 주기로도 확인
    let n = 0; const t = setInterval(() => { if (isMgr()) { clearInterval(t); poll(); } else if (++n > 200) clearInterval(t); }, 1500);
    // 보류건 재팝업 타이머
    setInterval(() => { if (isMgr() && open.length && !document.hidden) renderPopup(); }, 30000);
  }

  window.TAChange = { transferLead, deleteLead, doneMsg, openTransfer, pick, closeTransfer, submitTransfer, act, poll, decide, refreshUi };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();

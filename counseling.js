/**
 * =========================================================================
 * BD Dental Lab - 직원 면담 관리 모듈 (counseling.js)
 * [보안 설계]
 * 1. 비밀번호 평문/단순 해시는 소스코드·HTML·DB·스토리지 어디에도 존재하지 않음.
 * 2. Web Crypto API 기반 PBKDF2-HMAC-SHA-512 (1,000,000회 연산) + AES-256-GCM 인증 암호화 사용.
 * 3. 모든 면담 기록은 브라우저 메모리에서 암호화(Ciphertext)된 후에만 localStorage 및 Supabase에 저장됨
 *    -> F12(Sources, Elements, Network, Application, Console)로도 비밀번호 역산이나 면담 내용 열람 불가.
 * 4. 잠금 상태에서는 DOM에 잠금 카드만 렌더링되며, 다른 탭으로 이동하거나 새로고침/일정 시간 미사용 시
 *    복호화된 메모리와 CryptoKey를 즉시 파기하고 자동 잠금 처리.
 * =========================================================================
 */

(function () {
  'use strict';

  const SUPABASE_VAULT_KEY = 'counseling_vault_v1';
  const LOCAL_VAULT_KEY = 'bd_counseling_vault_v1';
  const LOCAL_BACKUP_VAULT_KEY = 'bd_counseling_vault_backup_v1';
  const VAULT_MAGIC = 'BD_COUNSELING_V1';
  const PBKDF2_ITERATIONS = 1000000;
  const MIN_ALLOWED_ITERATIONS = 600000;
  const AUTO_LOCK_IDLE_MS = 15 * 60 * 1000; // 15분 미사용 시 자동 잠금

  // 초기 암호화 볼트 (비밀번호 없이 복호화 불가능한 AES-256-GCM 암호문만 포함)
  const BOOTSTRAP_VAULT = Object.freeze({
    v: 1,
    iter: 1000000,
    s: 'ipguPbpWk6bRf4h/LKhIUQ==',
    iv: 'Ar3mHQYUwf4fMkih',
    ct: 'JU9zZ288Ag8/6Zta427Dip45fQRa8NPh8hln2zqksNb4NnPErqumyi8ertDW6o+I68GMujIkXaYClmlbv/fksJ1W/bMWFmnTsCTKigH91TDva2hDr/IXiQ9poCpLQ81c'
  });

  const CATEGORIES = [
    { id: '정기면담', label: '정기면담' },
    { id: '업무기술', label: '업무·기술 피드백' },
    { id: '고충건의', label: '고충·건의사항' },
    { id: '평가처우', label: '연봉·처우·평가' },
    { id: '수습온보딩', label: '수습·온보딩' },
    { id: '기타', label: '기타' }
  ];

  // 외부(F12 콘솔 window 객체)에서 절대 접근할 수 없는 비공개 클로저 상태
  let sessionKey = null;         // CryptoKey (extractable: false)
  let sessionSaltB64 = '';
  let sessionIter = PBKDF2_ITERATIONS;
  let decryptedRecords = null;   // 잠금 시 null
  let expandedRecordIds = new Set();

  let filterMember = 'ALL';
  let filterCategory = 'ALL';
  let searchKeyword = '';

  let failedAttempts = 0;
  let lockoutUntil = 0;
  let idleTimer = null;
  let initialized = false;
  let latestEncryptedEnvelope = null;

  // =========================================================================
  // Base64 <-> Uint8Array 유틸리티
  // =========================================================================
  function bytesToB64(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) {
      bin += String.fromCharCode(bytes[i]);
    }
    return btoa(bin);
  }

  function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // =========================================================================
  // Web Crypto API (PBKDF2-SHA-512 -> Non-extractable AES-256-GCM)
  // =========================================================================
  async function deriveAesKey(passwordStr, saltBytes, iterations) {
    const enc = new TextEncoder();
    const safeIter = Math.max(MIN_ALLOWED_ITERATIONS, Number(iterations) || PBKDF2_ITERATIONS);
    const keyMaterial = await window.crypto.subtle.importKey(
      'raw',
      enc.encode(passwordStr),
      'PBKDF2',
      false,
      ['deriveKey']
    );
    return window.crypto.subtle.deriveKey(
      {
        name: 'PBKDF2',
        salt: saltBytes,
        iterations: safeIter,
        hash: 'SHA-512'
      },
      keyMaterial,
      { name: 'AES-GCM', length: 256 },
      false, // extractable: false -> 메모리에서도 키 원문 추출 불가
      ['encrypt', 'decrypt']
    );
  }

  async function decryptEnvelopeWithKey(envelope, cryptoKey) {
    const iv = b64ToBytes(envelope.iv);
    const ct = b64ToBytes(envelope.ct);
    const plainBuf = await window.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv },
      cryptoKey,
      ct
    );
    const jsonStr = new TextDecoder().decode(plainBuf);
    const parsed = JSON.parse(jsonStr);
    if (!parsed || parsed.magic !== VAULT_MAGIC || !Array.isArray(parsed.records)) {
      throw new Error('Invalid vault structure');
    }
    return parsed;
  }

  async function encryptRecordsWithKey(recordsArray, cryptoKey, saltB64, iterations) {
    const iv = window.crypto.getRandomValues(new Uint8Array(12));
    const payload = JSON.stringify({
      magic: VAULT_MAGIC,
      records: recordsArray,
      updatedAt: new Date().toISOString()
    });
    const ctBuf = await window.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      cryptoKey,
      new TextEncoder().encode(payload)
    );
    return {
      v: 1,
      iter: iterations,
      s: saltB64,
      iv: bytesToB64(iv),
      ct: bytesToB64(new Uint8Array(ctBuf)),
      updatedAt: new Date().toISOString()
    };
  }

  // =========================================================================
  // 암호화 볼트 저장소 로드 & 실시간 동기화 (항상 암호문 상태로만 이동)
  // =========================================================================
  function isValidEnvelope(env) {
    return !!(
      env &&
      typeof env === 'object' &&
      typeof env.s === 'string' &&
      typeof env.iv === 'string' &&
      typeof env.ct === 'string' &&
      Number(env.iter) >= MIN_ALLOWED_ITERATIONS
    );
  }

  function loadLocalEnvelope() {
    try {
      const raw = localStorage.getItem(LOCAL_VAULT_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        const env = parsed && parsed.vault ? parsed.vault : parsed;
        if (isValidEnvelope(env)) return env;
      }
      const backup = localStorage.getItem(LOCAL_BACKUP_VAULT_KEY);
      if (backup) {
        const parsedB = JSON.parse(backup);
        if (isValidEnvelope(parsedB)) return parsedB;
      }
    } catch (e) {}
    return null;
  }

  function cacheLocalEnvelope(env, alsoBackup = false) {
    if (!isValidEnvelope(env)) return;
    latestEncryptedEnvelope = env;
    try {
      localStorage.setItem(LOCAL_VAULT_KEY, JSON.stringify(env));
      if (alsoBackup) {
        localStorage.setItem(LOCAL_BACKUP_VAULT_KEY, JSON.stringify(env));
      }
    } catch (e) {}
  }

  async function fetchActiveEnvelope() {
    if (window.SupabaseDB && typeof window.SupabaseDB.getDoc === 'function') {
      try {
        const remote = await window.SupabaseDB.getDoc(SUPABASE_VAULT_KEY);
        const env = remote && remote.vault ? remote.vault : remote;
        if (isValidEnvelope(env)) {
          cacheLocalEnvelope(env, false);
          return env;
        }
      } catch (e) {}
    }
    const localEnv = loadLocalEnvelope();
    if (localEnv) return localEnv;
    return latestEncryptedEnvelope || BOOTSTRAP_VAULT;
  }

  async function persistEncryptedVault() {
    if (!sessionKey || !Array.isArray(decryptedRecords) || !sessionSaltB64) return;
    const envelope = await encryptRecordsWithKey(decryptedRecords, sessionKey, sessionSaltB64, sessionIter);
    cacheLocalEnvelope(envelope, true);
    if (window.SupabaseDB && typeof window.SupabaseDB.setDoc === 'function') {
      await window.SupabaseDB.setDoc(SUPABASE_VAULT_KEY, {
        vault: envelope,
        updatedAt: envelope.updatedAt
      });
    }
  }

  function setupCounselingRealtime() {
    if (!window.SupabaseDB || typeof window.SupabaseDB.subscribeKey !== 'function') return;
    window.SupabaseDB.subscribeKey(SUPABASE_VAULT_KEY, async data => {
      const env = data && data.vault ? data.vault : data;
      if (!isValidEnvelope(env)) return;
      cacheLocalEnvelope(env, false);

      // 현재 잠금 해제 상태라면 동일한 세션 키로 즉시 복호화 반영 (비밀번호가 변경된 경우 자동 잠금)
      if (sessionKey && decryptedRecords !== null) {
        try {
          if (env.s !== sessionSaltB64) {
            lockCounselingTab();
            return;
          }
          const parsed = await decryptEnvelopeWithKey(env, sessionKey);
          decryptedRecords = parsed.records;
          renderCounselingTab();
        } catch (e) {
          lockCounselingTab();
        }
      }
    });
  }

  // =========================================================================
  // 자동 잠금 및 세션 보안 관리
  // =========================================================================
  function resetIdleTimer() {
    if (idleTimer) clearTimeout(idleTimer);
    if (!sessionKey) return;
    idleTimer = setTimeout(() => {
      lockCounselingTab();
    }, AUTO_LOCK_IDLE_MS);
  }

  function lockCounselingTab() {
    sessionKey = null;
    sessionSaltB64 = '';
    if (Array.isArray(decryptedRecords)) {
      decryptedRecords.length = 0;
    }
    decryptedRecords = null;
    expandedRecordIds.clear();
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    closeAnyCounselingModal();
    const container = document.getElementById('counseling-root');
    if (container) {
      renderLockScreen(container);
    }
  }

  // =========================================================================
  // 직원 목록 헬퍼 (근무표 설정 직원 자동 연동)
  // =========================================================================
  function getLabMembers() {
    try {
      if (typeof ALL_MEMBERS !== 'undefined' && Array.isArray(ALL_MEMBERS) && ALL_MEMBERS.length > 0) {
        return [...ALL_MEMBERS];
      }
      const saved = localStorage.getItem('duty_allMembers');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch (e) {}
    return ['용희', '세진', '소영', '이슬', '서영', '찬유'];
  }

  function getTodayDateStr() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  // =========================================================================
  // UI 렌더링 1: 잠금 화면 (비밀번호 미인증 시 DOM에는 이 화면만 존재)
  // =========================================================================
  function renderLockScreen(root) {
    root.innerHTML = `
      <div class="counsel-lock-wrap">
        <div class="counsel-lock-card">
          <div class="counsel-lock-icon">🔐</div>
          <div class="counsel-lock-badge">AES-256-GCM 종단간 암호화 보호</div>
          <h2 class="counsel-lock-title">직원 면담 보안 영역</h2>
          <p class="counsel-lock-desc">
            면담 기록은 암호화된 상태로만 저장되며,<br>
            올바른 비밀번호 없이는 개발자 도구(F12)로도 열람할 수 없습니다.
          </p>
          <form id="counsel-unlock-form" autocomplete="off">
            <input
              type="password"
              id="counsel-pw-field"
              class="counsel-pw-input"
              placeholder="비밀번호 입력"
              autocomplete="new-password"
              spellcheck="false"
              required
            />
            <button type="submit" id="counsel-unlock-submit" class="counsel-unlock-btn">
              <span>🔓 잠금 해제 및 들어가기</span>
            </button>
            <div id="counsel-lock-err" class="counsel-lock-error"></div>
          </form>
        </div>
      </div>
    `;

    const form = root.querySelector('#counsel-unlock-form');
    const input = root.querySelector('#counsel-pw-field');
    const btn = root.querySelector('#counsel-unlock-submit');
    const errEl = root.querySelector('#counsel-lock-err');

    setTimeout(() => {
      const tab = document.getElementById('tab-counseling');
      if (tab && tab.classList.contains('active') && input) {
        input.focus();
      }
    }, 60);

    if (form) {
      form.addEventListener('submit', async e => {
        e.preventDefault();
        if (!input || !btn || !errEl) return;

        const now = Date.now();
        if (now < lockoutUntil) {
          const remainSec = Math.ceil((lockoutUntil - now) / 1000);
          errEl.textContent = `⏳ 입력 횟수 초과로 ${remainSec}초 후 다시 시도할 수 있습니다.`;
          return;
        }

        const pw = input.value;
        if (!pw) {
          errEl.textContent = '비밀번호를 입력해 주세요.';
          return;
        }

        btn.disabled = true;
        btn.innerHTML = '<span>🔐 암호키 검증 및 복호화 중...</span>';
        errEl.textContent = '';

        try {
          if (!window.crypto || !window.crypto.subtle) {
            throw new Error('WebCrypto_Unavailable');
          }
          const envelope = await fetchActiveEnvelope();
          const saltBytes = b64ToBytes(envelope.s);
          const derivedKey = await deriveAesKey(pw, saltBytes, envelope.iter);
          const parsed = await decryptEnvelopeWithKey(envelope, derivedKey);

          // 입력값 즉시 제거
          input.value = '';
          failedAttempts = 0;
          lockoutUntil = 0;

          sessionKey = derivedKey;
          sessionSaltB64 = envelope.s;
          sessionIter = envelope.iter;
          decryptedRecords = parsed.records;
          cacheLocalEnvelope(envelope, true);

          resetIdleTimer();
          renderUnlockedDashboard(root);
        } catch (err) {
          input.value = '';
          input.focus();
          if (err && err.message === 'WebCrypto_Unavailable') {
            errEl.textContent = '⚠️ 보안 암호화(HTTPS 또는 localhost) 환경에서만 열람 가능합니다.';
          } else {
            failedAttempts++;
            if (failedAttempts >= 5) {
              lockoutUntil = Date.now() + 30000;
              failedAttempts = 0;
              errEl.textContent = '⚠️ 비밀번호 5회 오류로 30초간 잠금됩니다.';
            } else {
              errEl.textContent = `⚠️ 비밀번호가 일치하지 않습니다. (${failedAttempts}/5)`;
            }
          }
        } finally {
          if (btn.isConnected) {
            btn.disabled = false;
            btn.innerHTML = '<span>🔓 잠금 해제 및 들어가기</span>';
          }
        }
      });
    }
  }

  // =========================================================================
  // UI 렌더링 2: 복호화된 면담 관리 화면
  // =========================================================================
  function renderUnlockedDashboard(root) {
    if (!sessionKey || !Array.isArray(decryptedRecords)) {
      renderLockScreen(root);
      return;
    }

    resetIdleTimer();

    const members = getLabMembers();
    // 기록에 있는 추가 직원명도 포함
    const allKnownMembers = Array.from(
      new Set([...members, ...decryptedRecords.map(r => r.member).filter(Boolean)])
    );

    // 직원별 통계 계산
    const memberStats = new Map();
    allKnownMembers.forEach(m => memberStats.set(m, { count: 0, lastDate: '-' }));
    decryptedRecords.forEach(rec => {
      if (!rec || !rec.member) return;
      if (!memberStats.has(rec.member)) {
        memberStats.set(rec.member, { count: 0, lastDate: '-' });
      }
      const st = memberStats.get(rec.member);
      st.count += 1;
      if (rec.date && (st.lastDate === '-' || rec.date > st.lastDate)) {
        st.lastDate = rec.date;
      }
    });

    // 필터링 및 최신순 정렬
    const kw = searchKeyword.trim().toLowerCase();
    const filtered = decryptedRecords
      .filter(rec => {
        if (filterMember !== 'ALL' && rec.member !== filterMember) return false;
        if (filterCategory !== 'ALL' && rec.category !== filterCategory) return false;
        if (kw) {
          const hay = [rec.member, rec.interviewer, rec.title, rec.content, rec.actionPlan, rec.privateNote]
            .join(' ')
            .toLowerCase();
          if (!hay.includes(kw)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        const dCmp = String(b.date || '').localeCompare(String(a.date || ''));
        if (dCmp !== 0) return dCmp;
        return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
      });

    const memberCardsHtml = [
      `<div class="counsel-member-card ${filterMember === 'ALL' ? 'active' : ''}" data-member-filter="ALL">
        <div style="display:flex; justify-content:space-between; align-items:center;">
          <strong style="font-size:13.5px; color:#0f172a;">전체 직원</strong>
          <span style="font-size:12px; font-weight:800; color:#2563eb;">${decryptedRecords.length}건</span>
        </div>
        <div style="font-size:11.5px; color:#64748b;">전체 면담 모아보기</div>
      </div>`
    ]
      .concat(
        allKnownMembers.map(m => {
          const st = memberStats.get(m) || { count: 0, lastDate: '-' };
          return `
            <div class="counsel-member-card ${filterMember === m ? 'active' : ''}" data-member-filter="${escapeHtml(m)}">
              <div style="display:flex; justify-content:space-between; align-items:center;">
                <strong style="font-size:13.5px; color:#0f172a;">👤 ${escapeHtml(m)}</strong>
                <span style="font-size:12px; font-weight:800; color:${st.count > 0 ? '#2563eb' : '#94a3b8'};">${st.count}건</span>
              </div>
              <div style="font-size:11.5px; color:#64748b;">최근: ${escapeHtml(st.lastDate)}</div>
            </div>
          `;
        })
      )
      .join('');

    const catOptionsHtml =
      `<option value="ALL" ${filterCategory === 'ALL' ? 'selected' : ''}>모든 면담 구분</option>` +
      CATEGORIES.map(
        c => `<option value="${escapeHtml(c.id)}" ${filterCategory === c.id ? 'selected' : ''}>${escapeHtml(c.label)}</option>`
      ).join('');

    const listHtml =
      filtered.length === 0
        ? `<div class="card" style="text-align:center; padding:48px 16px; color:#94a3b8; font-size:14px;">
            📝 등록된 면담 기록이 없습니다.<br>
            <span style="font-size:12.5px; display:inline-block; margin-top:6px;">우측 상단 <strong>[➕ 새 면담 작성]</strong> 버튼으로 암호화된 면담 일지를 기록하세요.</span>
          </div>`
        : filtered
            .map(rec => {
              const isExpanded = expandedRecordIds.has(rec.id);
              const catObj = CATEGORIES.find(c => c.id === rec.category) || CATEGORIES[0];
              return `
                <div class="counsel-record-card" data-record-id="${escapeHtml(rec.id)}">
                  <div class="counsel-record-header" data-toggle-record="${escapeHtml(rec.id)}">
                    <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap; min-width:0;">
                      <span style="font-size:12px; color:#64748b; font-weight:800; width:14px;">${isExpanded ? '▼' : '▶'}</span>
                      <span style="font-size:13px; font-weight:800; color:#0f172a; background:#f1f5f9; padding:3px 9px; border-radius:6px;">📅 ${escapeHtml(rec.date || '-')}</span>
                      <span style="font-size:14px; font-weight:800; color:#1e3a8a;">👤 ${escapeHtml(rec.member)}</span>
                      <span class="counsel-cat-pill counsel-cat-${escapeHtml(catObj.id)}">${escapeHtml(catObj.label)}</span>
                      <strong style="font-size:14.5px; color:#0f172a;">${escapeHtml(rec.title || '(제목 없음)')}</strong>
                    </div>
                    <div style="display:flex; align-items:center; gap:8px;">
                      ${rec.interviewer ? `<span style="font-size:12px; color:#64748b; font-weight:600;">면담자: ${escapeHtml(rec.interviewer)}</span>` : ''}
                      <button type="button" data-edit-record="${escapeHtml(rec.id)}" style="padding:4px 10px; font-size:12px; font-weight:700;">✏️ 수정</button>
                      <button type="button" class="btn-danger" data-delete-record="${escapeHtml(rec.id)}" style="padding:4px 10px; font-size:12px; font-weight:700;">🗑️ 삭제</button>
                    </div>
                  </div>
                  ${
                    isExpanded
                      ? `<div class="counsel-record-body">
                          <div class="counsel-field-block">
                            <div class="counsel-field-label">💬 주요 면담 내용</div>
                            <div class="counsel-field-content">${escapeHtml(rec.content || '-')}</div>
                          </div>
                          ${
                            rec.actionPlan
                              ? `<div class="counsel-field-block" style="border-left: 3.5px solid #2563eb;">
                                  <div class="counsel-field-label" style="color:#1d4ed8;">✅ 합의 사항 및 향후 계획 (Follow-up)</div>
                                  <div class="counsel-field-content">${escapeHtml(rec.actionPlan)}</div>
                                </div>`
                              : ''
                          }
                          ${
                            rec.privateNote
                              ? `<div class="counsel-field-block" style="background:#fffbeb; border-color:#fde68a;">
                                  <div class="counsel-field-label" style="color:#b45309;">🔒 관리자 비공개 메모</div>
                                  <div class="counsel-field-content">${escapeHtml(rec.privateNote)}</div>
                                </div>`
                              : ''
                          }
                        </div>`
                      : ''
                  }
                </div>
              `;
            })
            .join('');

    root.innerHTML = `
      <div class="header">
        <div>
          <div class="title">💬 직원 면담 기록 관리</div>
          <div style="font-size:13px; color:#64748b; margin-top:4px;">직원별 정기·수시 면담 및 피드백 암호화 보관함</div>
        </div>
        <div class="controls">
          <button type="button" class="btn-primary" id="btn-counsel-new" style="background:#2563eb; font-weight:800; padding:9px 16px;">➕ 새 면담 작성</button>
          <button type="button" id="btn-counsel-change-pw" style="font-weight:700;">🔑 비밀번호 변경</button>
          <button type="button" class="btn-danger" id="btn-counsel-lock" style="background:#0f172a; color:#ffffff; border-color:#020617; font-weight:800;">🔒 즉시 잠금</button>
        </div>
      </div>

      <div class="counsel-security-bar">
        <div style="display:flex; align-items:center; gap:8px; font-size:12.5px;">
          <span style="background:#10b981; color:#022c22; font-weight:900; padding:2px 8px; border-radius:999px; font-size:11px;">E2EE 보안 활성</span>
          <span>모든 면담 내용은 <strong>AES-256-GCM 암호화</strong>되어 저장됩니다. 다른 탭으로 이동하거나 새로고침하면 자동으로 잠깁니다.</span>
        </div>
        <span style="font-size:12px; color:#94a3b8;">15분 미사용 시 자동 잠금</span>
      </div>

      <div class="counsel-member-summary-grid">
        ${memberCardsHtml}
      </div>

      <div class="counsel-filter-bar">
        <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap; flex:1; min-width:240px;">
          <select id="counsel-cat-filter" style="padding:7px 10px; border-radius:8px; border:1px solid #cbd5e1; font-size:13px; font-weight:700; background:#ffffff;">
            ${catOptionsHtml}
          </select>
          <input
            type="text"
            id="counsel-search-input"
            value="${escapeHtml(searchKeyword)}"
            placeholder="🔍 제목, 면담 내용, 직원명 검색..."
            style="flex:1; min-width:180px; max-width:360px; padding:7px 12px; border-radius:8px; border:1px solid #cbd5e1; font-size:13px; background:#ffffff;"
          />
        </div>
        <div style="font-size:12.5px; font-weight:700; color:#475569;">
          조회 결과: <strong style="color:#2563eb;">${filtered.length}</strong>건
        </div>
      </div>

      <div class="counsel-list">
        ${listHtml}
      </div>
    `;

    // 비공개 클로저 이벤트 바인딩
    root.querySelector('#btn-counsel-new')?.addEventListener('click', () => openRecordModal(null));
    root.querySelector('#btn-counsel-change-pw')?.addEventListener('click', () => openChangePasswordModal());
    root.querySelector('#btn-counsel-lock')?.addEventListener('click', () => lockCounselingTab());

    root.querySelectorAll('[data-member-filter]').forEach(card => {
      card.addEventListener('click', () => {
        filterMember = card.getAttribute('data-member-filter') || 'ALL';
        renderUnlockedDashboard(root);
      });
    });

    root.querySelector('#counsel-cat-filter')?.addEventListener('change', e => {
      filterCategory = e.target.value || 'ALL';
      renderUnlockedDashboard(root);
    });

    const searchEl = root.querySelector('#counsel-search-input');
    if (searchEl) {
      searchEl.addEventListener('input', e => {
        searchKeyword = e.target.value || '';
        const pos = searchEl.selectionStart;
        renderUnlockedDashboard(root);
        const newSearchEl = root.querySelector('#counsel-search-input');
        if (newSearchEl) {
          newSearchEl.focus();
          try { newSearchEl.setSelectionRange(pos, pos); } catch (err) {}
        }
      });
    }

    root.querySelectorAll('[data-toggle-record]').forEach(hdr => {
      hdr.addEventListener('click', e => {
        if (e.target.closest('button')) return;
        const id = hdr.getAttribute('data-toggle-record');
        if (!id) return;
        if (expandedRecordIds.has(id)) expandedRecordIds.delete(id);
        else expandedRecordIds.add(id);
        renderUnlockedDashboard(root);
      });
    });

    root.querySelectorAll('[data-edit-record]').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        const id = btn.getAttribute('data-edit-record');
        const target = decryptedRecords.find(r => r.id === id);
        if (target) openRecordModal(target);
      });
    });

    root.querySelectorAll('[data-delete-record]').forEach(btn => {
      btn.addEventListener('click', async e => {
        e.stopPropagation();
        const id = btn.getAttribute('data-delete-record');
        const target = decryptedRecords.find(r => r.id === id);
        if (!target) return;
        if (!confirm(`[${target.date}] ${target.member} 직원의 '${target.title}' 면담 기록을 영구 삭제하시겠습니까?`)) return;
        decryptedRecords = decryptedRecords.filter(r => r.id !== id);
        expandedRecordIds.delete(id);
        await persistEncryptedVault();
        renderUnlockedDashboard(root);
      });
    });
  }

  // =========================================================================
  // 모달 1: 새 면담 작성 / 수정 (클로저 전용, 닫을 때 DOM에서 완전 제거)
  // =========================================================================
  function closeAnyCounselingModal() {
    document.querySelectorAll('.counsel-modal-backdrop').forEach(el => el.remove());
  }

  function openRecordModal(existingRecord) {
    if (!sessionKey || !Array.isArray(decryptedRecords)) return;
    resetIdleTimer();
    closeAnyCounselingModal();

    const isEdit = !!existingRecord;
    const members = getLabMembers();
    const defaultMember = isEdit
      ? existingRecord.member
      : (filterMember !== 'ALL' ? filterMember : (members[0] || ''));

    const memberOptions = Array.from(new Set([...members, defaultMember].filter(Boolean)))
      .map(m => `<option value="${escapeHtml(m)}" ${m === defaultMember ? 'selected' : ''}>${escapeHtml(m)}</option>`)
      .join('');

    const curCat = isEdit ? existingRecord.category : '정기면담';
    const catOptions = CATEGORIES.map(
      c => `<option value="${escapeHtml(c.id)}" ${c.id === curCat ? 'selected' : ''}>${escapeHtml(c.label)}</option>`
    ).join('');

    const backdrop = document.createElement('div');
    backdrop.className = 'counsel-modal-backdrop';
    backdrop.innerHTML = `
      <div class="counsel-modal-box">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px;">
          <h3 style="margin:0; font-size:18px; color:#0f172a;">${isEdit ? '✏️ 면담 기록 수정' : '➕ 새 면담 기록 작성'}</h3>
          <button type="button" id="counsel-modal-close-x" style="border:none; background:transparent; font-size:18px; cursor:pointer; color:#64748b;">✕</button>
        </div>
        <form id="counsel-record-form" style="display:flex; flex-direction:column; gap:13px;">
          <div style="display:grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap:10px;">
            <div class="form-group">
              <label>면담 일자 *</label>
              <input type="date" id="c-rec-date" required value="${escapeHtml(isEdit ? existingRecord.date : getTodayDateStr())}" />
            </div>
            <div class="form-group">
              <label>대상 직원 *</label>
              <select id="c-rec-member-sel">
                ${memberOptions}
                <option value="__CUSTOM__">+ 직접 입력...</option>
              </select>
              <input type="text" id="c-rec-member-custom" placeholder="직원 이름 직접 입력" style="display:none; margin-top:6px;" />
            </div>
            <div class="form-group">
              <label>면담 구분</label>
              <select id="c-rec-cat">${catOptions}</select>
            </div>
          </div>

          <div style="display:grid; grid-template-columns: 2fr 1fr; gap:10px;">
            <div class="form-group">
              <label>면담 제목 (핵심 요약) *</label>
              <input type="text" id="c-rec-title" required placeholder="예: 2026년 하반기 정기 업무 및 목표 면담" value="${escapeHtml(isEdit ? existingRecord.title : '')}" />
            </div>
            <div class="form-group">
              <label>면담 진행자</label>
              <input type="text" id="c-rec-interviewer" placeholder="예: 실장" value="${escapeHtml(isEdit ? (existingRecord.interviewer || '') : '')}" />
            </div>
          </div>

          <div class="form-group">
            <label>주요 면담 내용 *</label>
            <textarea id="c-rec-content" rows="6" required placeholder="직원 의견, 업무 현황, 논의된 주요 내용을 자유롭게 기록하세요.">${escapeHtml(isEdit ? existingRecord.content : '')}</textarea>
          </div>

          <div class="form-group">
            <label>합의 사항 및 향후 계획 (Follow-up)</label>
            <textarea id="c-rec-action" rows="3" placeholder="개선하기로 한 사항, 지원 약속, 다음 확인 일정 등">${escapeHtml(isEdit ? (existingRecord.actionPlan || '') : '')}</textarea>
          </div>

          <div class="form-group">
            <label>🔒 관리자 비공개 메모 (선택)</label>
            <textarea id="c-rec-private" rows="2" placeholder="특이사항 및 관리자 참고용 메모">${escapeHtml(isEdit ? (existingRecord.privateNote || '') : '')}</textarea>
          </div>

          <div class="modal-footer" style="margin-top:8px;">
            <button type="button" id="counsel-modal-cancel">취소</button>
            <button type="submit" class="btn-primary" id="counsel-modal-save" style="background:#2563eb; font-weight:800;">🔐 암호화 저장</button>
          </div>
        </form>
      </div>
    `;

    document.body.appendChild(backdrop);

    const sel = backdrop.querySelector('#c-rec-member-sel');
    const customInp = backdrop.querySelector('#c-rec-member-custom');
    sel?.addEventListener('change', () => {
      if (sel.value === '__CUSTOM__') {
        customInp.style.display = 'block';
        customInp.required = true;
        customInp.focus();
      } else {
        customInp.style.display = 'none';
        customInp.required = false;
      }
    });

    backdrop.querySelector('#counsel-modal-close-x')?.addEventListener('click', closeAnyCounselingModal);
    backdrop.querySelector('#counsel-modal-cancel')?.addEventListener('click', closeAnyCounselingModal);

    backdrop.querySelector('#counsel-record-form')?.addEventListener('submit', async e => {
      e.preventDefault();
      if (!sessionKey || !Array.isArray(decryptedRecords)) return;

      const date = backdrop.querySelector('#c-rec-date').value;
      const member = sel.value === '__CUSTOM__' ? customInp.value.trim() : sel.value.trim();
      const category = backdrop.querySelector('#c-rec-cat').value;
      const title = backdrop.querySelector('#c-rec-title').value.trim();
      const interviewer = backdrop.querySelector('#c-rec-interviewer').value.trim();
      const content = backdrop.querySelector('#c-rec-content').value.trim();
      const actionPlan = backdrop.querySelector('#c-rec-action').value.trim();
      const privateNote = backdrop.querySelector('#c-rec-private').value.trim();

      if (!member || !title || !content) {
        alert('대상 직원, 면담 제목, 주요 면담 내용을 입력해 주세요.');
        return;
      }

      const saveBtn = backdrop.querySelector('#counsel-modal-save');
      if (saveBtn) {
        saveBtn.disabled = true;
        saveBtn.textContent = '암호화 저장 중...';
      }

      const nowIso = new Date().toISOString();
      if (isEdit) {
        const idx = decryptedRecords.findIndex(r => r.id === existingRecord.id);
        if (idx !== -1) {
          decryptedRecords[idx] = {
            ...decryptedRecords[idx],
            date,
            member,
            category,
            title,
            interviewer,
            content,
            actionPlan,
            privateNote,
            updatedAt: nowIso
          };
          expandedRecordIds.add(existingRecord.id);
        }
      } else {
        const newId = 'cns_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
        decryptedRecords.unshift({
          id: newId,
          date,
          member,
          category,
          title,
          interviewer,
          content,
          actionPlan,
          privateNote,
          createdAt: nowIso,
          updatedAt: nowIso
        });
        expandedRecordIds.add(newId);
      }

      await persistEncryptedVault();
      closeAnyCounselingModal();
      const root = document.getElementById('counseling-root');
      if (root) renderUnlockedDashboard(root);
    });
  }

  // =========================================================================
  // 모달 2: 비밀번호 변경 (새 솔트 + 새 PBKDF2 키로 전체 볼트 재암호화)
  // =========================================================================
  function openChangePasswordModal() {
    if (!sessionKey || !Array.isArray(decryptedRecords)) return;
    resetIdleTimer();
    closeAnyCounselingModal();

    const backdrop = document.createElement('div');
    backdrop.className = 'counsel-modal-backdrop';
    backdrop.innerHTML = `
      <div class="counsel-modal-box" style="max-width:420px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px;">
          <h3 style="margin:0; font-size:18px; color:#0f172a;">🔑 면담 탭 비밀번호 변경</h3>
          <button type="button" id="pw-modal-close" style="border:none; background:transparent; font-size:18px; cursor:pointer; color:#64748b;">✕</button>
        </div>
        <div style="font-size:12.5px; color:#475569; background:#fffbeb; border:1px solid #fde68a; border-radius:8px; padding:10px 12px; margin-bottom:14px; line-height:1.5;">
          ⚠️ 암호화 특성상 <strong>변경한 비밀번호를 분실하면 누구도(개발자 포함) 데이터를 복구할 수 없습니다.</strong> 꼭 안전한 곳에 기억해 두세요.
        </div>
        <form id="counsel-pw-change-form" autocomplete="off" style="display:flex; flex-direction:column; gap:12px;">
          <div class="form-group">
            <label>현재 비밀번호 확인</label>
            <input type="password" id="cpw-current" required autocomplete="new-password" />
          </div>
          <div class="form-group">
            <label>새 비밀번호 (4자리 이상)</label>
            <input type="password" id="cpw-new" required minlength="4" autocomplete="new-password" />
          </div>
          <div class="form-group">
            <label>새 비밀번호 다시 입력</label>
            <input type="password" id="cpw-confirm" required minlength="4" autocomplete="new-password" />
          </div>
          <div id="cpw-error" style="color:#dc2626; font-size:12.5px; font-weight:700; min-height:18px;"></div>
          <div class="modal-footer" style="margin-top:4px;">
            <button type="button" id="pw-modal-cancel">취소</button>
            <button type="submit" class="btn-primary" id="pw-modal-submit" style="background:#0f172a; border-color:#020617; font-weight:800;">재암호화 및 변경</button>
          </div>
        </form>
      </div>
    `;

    document.body.appendChild(backdrop);
    backdrop.querySelector('#pw-modal-close')?.addEventListener('click', closeAnyCounselingModal);
    backdrop.querySelector('#pw-modal-cancel')?.addEventListener('click', closeAnyCounselingModal);

    backdrop.querySelector('#counsel-pw-change-form')?.addEventListener('submit', async e => {
      e.preventDefault();
      const curPw = backdrop.querySelector('#cpw-current').value;
      const newPw = backdrop.querySelector('#cpw-new').value;
      const confirmPw = backdrop.querySelector('#cpw-confirm').value;
      const errEl = backdrop.querySelector('#cpw-error');
      const submitBtn = backdrop.querySelector('#pw-modal-submit');

      if (newPw.length < 4) {
        errEl.textContent = '새 비밀번호는 최소 4자리 이상 입력해 주세요.';
        return;
      }
      if (newPw !== confirmPw) {
        errEl.textContent = '새 비밀번호 확인이 일치하지 않습니다.';
        return;
      }

      submitBtn.disabled = true;
      submitBtn.textContent = '검증 및 재암호화 중...';
      errEl.textContent = '';

      try {
        // 1. 현재 비밀번호 실제 복호화 검증
        const currentEnv = await fetchActiveEnvelope();
        const checkKey = await deriveAesKey(curPw, b64ToBytes(currentEnv.s), currentEnv.iter);
        await decryptEnvelopeWithKey(currentEnv, checkKey);

        // 2. 새로운 랜덤 16바이트 솔트 & 새 AES-256-GCM 키 생성 후 전체 데이터 재암호화
        const newSalt = window.crypto.getRandomValues(new Uint8Array(16));
        const newSaltB64 = bytesToB64(newSalt);
        const newKey = await deriveAesKey(newPw, newSalt, PBKDF2_ITERATIONS);

        sessionKey = newKey;
        sessionSaltB64 = newSaltB64;
        sessionIter = PBKDF2_ITERATIONS;

        await persistEncryptedVault();
        closeAnyCounselingModal();
        alert('✅ 비밀번호가 변경되었으며, 모든 면담 데이터가 새 암호키로 재암호화되었습니다.');
      } catch (err) {
        errEl.textContent = '⚠️ 현재 비밀번호가 일치하지 않습니다.';
        submitBtn.disabled = false;
        submitBtn.textContent = '재암호화 및 변경';
      }
    });
  }

  // =========================================================================
  // 모듈 진입점 (외부에는 최소한의 탭 라이프사이클 함수만 노출)
  // =========================================================================
  function initCounselingModule() {
    if (!initialized) {
      initialized = true;
      setupCounselingRealtime();
      document.addEventListener('visibilitychange', () => {
        // 화면을 숨기거나 최소화한 상태로 오래 두면 보안 유지
        if (document.hidden && sessionKey) {
          resetIdleTimer();
        }
      });
    }
    renderCounselingTab();
  }

  function renderCounselingTab() {
    const root = document.getElementById('counseling-root');
    if (!root) return;
    if (sessionKey && Array.isArray(decryptedRecords)) {
      renderUnlockedDashboard(root);
    } else {
      renderLockScreen(root);
    }
  }

  Object.defineProperty(window, 'initCounselingModule', { value: initCounselingModule, writable: false, configurable: false });
  Object.defineProperty(window, 'renderCounselingTab', { value: renderCounselingTab, writable: false, configurable: false });
  Object.defineProperty(window, 'lockCounselingTab', { value: lockCounselingTab, writable: false, configurable: false });
})();

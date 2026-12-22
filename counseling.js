/**
 * =========================================================================
 * BD Dental Lab - 직원별 심플 면담 노트 & 통합 보안 인증 모듈 (counseling.js)
 * [보안 설계]
 * 1. 비밀번호 평문/단순 해시는 소스코드·HTML·DB·스토리지 어디에도 존재하지 않음.
 * 2. Web Crypto API 기반 PBKDF2-HMAC-SHA-512 (1,000,000회 연산) + AES-256-GCM 인증 암호화 사용.
 * 3. 면담 탭 및 조 설정(관리자 인증) 모두 동일한 암호화 검증을 사용하며 F12로 역산 불가.
 * 4. 직원(세진, 소영, 이슬, 서영, 찬유)별 면담 내용은 브라우저에서 AES-256-GCM 암호화된 후에만
 *    localStorage 및 Supabase에 저장되며, 탭 이탈/새로고침 시 메모리 즉시 파기 및 자동 잠금.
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
  const AUTO_LOCK_IDLE_MS = 15 * 60 * 1000;

  // 대상 직원 고정 순서
  const COUNSEL_MEMBERS = ['세진', '소영', '이슬', '서영', '찬유'];

  // 초기 암호화 볼트 (비밀번호 없이 복호화 불가능한 AES-256-GCM 암호문만 존재)
  const BOOTSTRAP_VAULT = Object.freeze({
    v: 1,
    iter: 1000000,
    s: 'ipguPbpWk6bRf4h/LKhIUQ==',
    iv: 'Ar3mHQYUwf4fMkih',
    ct: 'JU9zZ288Ag8/6Zta427Dip45fQRa8NPh8hln2zqksNb4NnPErqumyi8ertDW6o+I68GMujIkXaYClmlbv/fksJ1W/bMWFmnTsCTKigH91TDva2hDr/IXiQ9poCpLQ81c'
  });

  // 외부(F12 콘솔 window 객체)에서 접근 불가한 비공개 클로저 상태
  let sessionKey = null;          // CryptoKey (extractable: false)
  let sessionSaltB64 = '';
  let sessionIter = PBKDF2_ITERATIONS;
  let decryptedNotes = null;      // { '세진': '...', '소영': '...', ... } | null
  let selectedMember = COUNSEL_MEMBERS[0];
  let isDirty = false;
  let autoSaveTimer = null;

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
      false, // extractable: false
      ['encrypt', 'decrypt']
    );
  }

  function normalizeNotesObject(parsed) {
    const base = {};
    COUNSEL_MEMBERS.forEach(m => { base[m] = ''; });

    if (parsed && parsed.notes && typeof parsed.notes === 'object') {
      Object.keys(parsed.notes).forEach(k => {
        base[k] = typeof parsed.notes[k] === 'string' ? parsed.notes[k] : '';
      });
    } else if (parsed && Array.isArray(parsed.records) && parsed.records.length > 0) {
      // 이전 레코드 형태가 있을 경우 손실 없이 텍스트로 병합
      parsed.records.forEach(r => {
        if (r && r.member) {
          const line = `[${r.date || ''}] ${r.title || ''}\n${r.content || ''}`.trim();
          base[r.member] = base[r.member] ? `${base[r.member]}\n\n${line}` : line;
        }
      });
    }
    return base;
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
    if (!parsed || parsed.magic !== VAULT_MAGIC) {
      throw new Error('Invalid vault');
    }
    return normalizeNotesObject(parsed);
  }

  async function encryptNotesWithKey(notesObj, cryptoKey, saltB64, iterations) {
    const iv = window.crypto.getRandomValues(new Uint8Array(12));
    const payload = JSON.stringify({
      magic: VAULT_MAGIC,
      notes: notesObj,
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
  // 암호화 볼트 저장소 로드 & 동기화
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
    if (!sessionKey || !decryptedNotes || !sessionSaltB64) return false;
    updateSaveStatusUI('saving', '⏳ 암호화 저장 중...');
    try {
      const envelope = await encryptNotesWithKey(decryptedNotes, sessionKey, sessionSaltB64, sessionIter);
      cacheLocalEnvelope(envelope, true);
      if (window.SupabaseDB && typeof window.SupabaseDB.setDoc === 'function') {
        await window.SupabaseDB.setDoc(SUPABASE_VAULT_KEY, {
          vault: envelope,
          updatedAt: envelope.updatedAt
        });
      }
      isDirty = false;
      const now = new Date();
      const tStr = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
      updateSaveStatusUI('saved', `🔐 암호화 저장됨 (${tStr})`);
      updateMemberTabDots();
      return true;
    } catch (e) {
      updateSaveStatusUI('saving', '⚠️ 저장 재시도 필요');
      return false;
    }
  }

  function setupCounselingRealtime() {
    if (!window.SupabaseDB || typeof window.SupabaseDB.subscribeKey !== 'function') return;
    window.SupabaseDB.subscribeKey(SUPABASE_VAULT_KEY, async data => {
      const env = data && data.vault ? data.vault : data;
      if (!isValidEnvelope(env)) return;
      cacheLocalEnvelope(env, false);

      if (sessionKey && decryptedNotes !== null && !isDirty) {
        try {
          if (env.s !== sessionSaltB64) {
            lockCounselingTab();
            return;
          }
          const notes = await decryptEnvelopeWithKey(env, sessionKey);
          decryptedNotes = notes;
          const ta = document.getElementById('counsel-memo-textarea');
          if (ta && document.activeElement !== ta) {
            ta.value = decryptedNotes[selectedMember] || '';
          }
          updateMemberTabDots();
        } catch (e) {
          lockCounselingTab();
        }
      }
    });
  }

  // =========================================================================
  // 조 설정(관리자 메뉴) 공용 암호화 검증 함수 (평문 노출 0%, boolean만 반환)
  // =========================================================================
  async function verifyAdminPasscode(passwordStr) {
    const now = Date.now();
    if (now < lockoutUntil) {
      const remainSec = Math.ceil((lockoutUntil - now) / 1000);
      return { ok: false, message: `⏳ 입력 횟수 초과로 ${remainSec}초 후 다시 시도해 주세요.` };
    }
    if (!passwordStr) {
      return { ok: false, message: '⚠️ 비밀번호를 입력해 주세요.' };
    }
    try {
      const envelope = await fetchActiveEnvelope();
      const key = await deriveAesKey(passwordStr, b64ToBytes(envelope.s), envelope.iter);
      await decryptEnvelopeWithKey(envelope, key);
      failedAttempts = 0;
      lockoutUntil = 0;
      return { ok: true };
    } catch (e) {
      failedAttempts++;
      if (failedAttempts >= 5) {
        lockoutUntil = Date.now() + 30000;
        failedAttempts = 0;
        return { ok: false, message: '⚠️ 비밀번호 5회 오류로 30초간 잠금됩니다.' };
      }
      return { ok: false, message: `⚠️ 비밀번호가 일치하지 않습니다. (${failedAttempts}/5)` };
    }
  }

  // =========================================================================
  // 자동 잠금 및 메모리 파기
  // =========================================================================
  function resetIdleTimer() {
    if (idleTimer) clearTimeout(idleTimer);
    if (!sessionKey) return;
    idleTimer = setTimeout(() => {
      lockCounselingTab();
    }, AUTO_LOCK_IDLE_MS);
  }

  async function flushPendingSaveIfNeeded() {
    if (autoSaveTimer) {
      clearTimeout(autoSaveTimer);
      autoSaveTimer = null;
    }
    if (isDirty && sessionKey && decryptedNotes) {
      const ta = document.getElementById('counsel-memo-textarea');
      if (ta) {
        decryptedNotes[selectedMember] = ta.value;
      }
      await persistEncryptedVault();
    }
  }

  function lockCounselingTab() {
    if (autoSaveTimer) {
      clearTimeout(autoSaveTimer);
      autoSaveTimer = null;
    }
    // 잠금 직전 작성 중이던 변경사항이 있으면 즉시 암호화 저장 후 메모리 파기
    if (isDirty && sessionKey && decryptedNotes) {
      const ta = document.getElementById('counsel-memo-textarea');
      if (ta) decryptedNotes[selectedMember] = ta.value;
      const keyRef = sessionKey;
      const notesSnapshot = { ...decryptedNotes };
      const saltRef = sessionSaltB64;
      const iterRef = sessionIter;
      encryptNotesWithKey(notesSnapshot, keyRef, saltRef, iterRef).then(envelope => {
        cacheLocalEnvelope(envelope, true);
        if (window.SupabaseDB && typeof window.SupabaseDB.setDoc === 'function') {
          window.SupabaseDB.setDoc(SUPABASE_VAULT_KEY, {
            vault: envelope,
            updatedAt: envelope.updatedAt
          });
        }
      }).catch(() => {});
    }

    isDirty = false;
    sessionKey = null;
    sessionSaltB64 = '';
    if (decryptedNotes) {
      Object.keys(decryptedNotes).forEach(k => { decryptedNotes[k] = ''; });
    }
    decryptedNotes = null;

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

  function getTodayLabel() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `[${y}-${m}-${day}] `;
  }

  // =========================================================================
  // UI 1: 잠금 화면
  // =========================================================================
  function renderLockScreen(root) {
    root.innerHTML = `
      <div class="counsel-lock-wrap">
        <div class="counsel-lock-card">
          <div class="counsel-lock-icon">🔐</div>
          <h2 class="counsel-lock-title">면담 탭 잠금</h2>
          <p class="counsel-lock-desc">
            비밀번호를 입력하면 직원별 면담 노트가 열립니다.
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
              <span>🔓 확인</span>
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

    form?.addEventListener('submit', async e => {
      e.preventDefault();
      if (!input || !btn || !errEl) return;

      const now = Date.now();
      if (now < lockoutUntil) {
        const remainSec = Math.ceil((lockoutUntil - now) / 1000);
        errEl.textContent = `⏳ 입력 횟수 초과로 ${remainSec}초 후 다시 시도해 주세요.`;
        return;
      }

      const pw = input.value;
      if (!pw) {
        errEl.textContent = '비밀번호를 입력해 주세요.';
        return;
      }

      btn.disabled = true;
      btn.innerHTML = '<span>🔐 확인 중...</span>';
      errEl.textContent = '';

      try {
        const envelope = await fetchActiveEnvelope();
        const derivedKey = await deriveAesKey(pw, b64ToBytes(envelope.s), envelope.iter);
        const notes = await decryptEnvelopeWithKey(envelope, derivedKey);

        input.value = '';
        failedAttempts = 0;
        lockoutUntil = 0;

        sessionKey = derivedKey;
        sessionSaltB64 = envelope.s;
        sessionIter = envelope.iter;
        decryptedNotes = notes;
        if (!COUNSEL_MEMBERS.includes(selectedMember)) {
          selectedMember = COUNSEL_MEMBERS[0];
        }
        cacheLocalEnvelope(envelope, true);

        resetIdleTimer();
        renderSimpleNotepad(root);
      } catch (err) {
        input.value = '';
        input.focus();
        failedAttempts++;
        if (failedAttempts >= 5) {
          lockoutUntil = Date.now() + 30000;
          failedAttempts = 0;
          errEl.textContent = '⚠️ 비밀번호 5회 오류로 30초간 잠금됩니다.';
        } else {
          errEl.textContent = `⚠️ 비밀번호가 일치하지 않습니다. (${failedAttempts}/5)`;
        }
      } finally {
        if (btn.isConnected) {
          btn.disabled = false;
          btn.innerHTML = '<span>🔓 확인</span>';
        }
      }
    });
  }

  // =========================================================================
  // UI 2: 심플 직원별 면담 노트 (세진 · 소영 · 이슬 · 서영 · 찬유)
  // =========================================================================
  function updateSaveStatusUI(stateType, text) {
    const badge = document.getElementById('counsel-save-status-badge');
    if (!badge) return;
    badge.classList.toggle('saving', stateType === 'saving');
    badge.textContent = text;
  }

  function updateMemberTabDots() {
    if (!decryptedNotes) return;
    document.querySelectorAll('[data-counsel-member]').forEach(btn => {
      const m = btn.getAttribute('data-counsel-member');
      const hasContent = !!(decryptedNotes[m] && decryptedNotes[m].trim().length > 0);
      const dot = btn.querySelector('.counsel-has-note-dot');
      if (dot) {
        dot.style.display = hasContent ? 'inline-block' : 'none';
      }
    });
  }

  function renderSimpleNotepad(root) {
    if (!sessionKey || !decryptedNotes) {
      renderLockScreen(root);
      return;
    }

    resetIdleTimer();

    const memberTabsHtml = COUNSEL_MEMBERS.map(name => {
      const isActive = name === selectedMember;
      const hasText = !!(decryptedNotes[name] && decryptedNotes[name].trim().length > 0);
      return `
        <button type="button" class="counsel-member-btn ${isActive ? 'active' : ''}" data-counsel-member="${escapeHtml(name)}">
          <span>${escapeHtml(name)}</span>
          <span class="counsel-has-note-dot" style="display:${hasText ? 'inline-block' : 'none'};" title="작성된 내용 있음"></span>
        </button>
      `;
    }).join('');

    const currentMemo = decryptedNotes[selectedMember] || '';

    root.innerHTML = `
      <div class="header" style="margin-bottom: 16px;">
        <div class="title" style="margin: 0;">💬 직원 면담</div>
        <div class="controls">
          <button type="button" id="btn-counsel-change-pw" style="font-weight:700;">🔑 비밀번호 변경</button>
          <button type="button" id="btn-counsel-lock" style="background:#0f172a; color:#ffffff; border-color:#020617; font-weight:800;">🔒 잠금</button>
        </div>
      </div>

      <div class="counsel-member-tabs">
        ${memberTabsHtml}
      </div>

      <div class="counsel-notepad-card">
        <div class="counsel-notepad-toolbar">
          <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
            <strong id="counsel-current-member-label" style="font-size:16px; color:#0f172a;">👤 ${escapeHtml(selectedMember)} 면담 기록</strong>
            <span id="counsel-save-status-badge" class="counsel-save-status">🔐 암호화 보호됨</span>
          </div>
          <div style="display:flex; align-items:center; gap:8px;">
            <button type="button" id="btn-counsel-insert-date" style="padding:6px 11px; font-size:12.5px; font-weight:700;">📅 오늘 날짜 넣기</button>
            <button type="button" class="btn-primary" id="btn-counsel-save-now" style="background:#2563eb; padding:6px 14px; font-size:12.5px; font-weight:800;">💾 저장</button>
          </div>
        </div>
        <textarea
          id="counsel-memo-textarea"
          class="counsel-notepad-textarea"
          placeholder="${escapeHtml(selectedMember)} 직원의 면담 내용을 자유롭게 적어두세요. (입력 시 자동 암호화 저장됩니다)"
        ></textarea>
      </div>
    `;

    const textarea = root.querySelector('#counsel-memo-textarea');
    if (textarea) {
      textarea.value = currentMemo;
    }

    // 직원 이름 클릭 전환 (세진 · 소영 · 이슬 · 서영 · 찬유)
    root.querySelectorAll('[data-counsel-member]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const nextMember = btn.getAttribute('data-counsel-member');
        if (!nextMember || nextMember === selectedMember) return;

        await flushPendingSaveIfNeeded();
        selectedMember = nextMember;
        renderSimpleNotepad(root);
      });
    });

    // 메모 입력 시 자동 암호화 저장 (0.7초 디바운스) + Ctrl+S 즉시 저장
    textarea?.addEventListener('input', () => {
      if (!decryptedNotes) return;
      resetIdleTimer();
      decryptedNotes[selectedMember] = textarea.value;
      isDirty = true;
      updateSaveStatusUI('saving', '✍️ 작성 중 (자동 저장 대기)...');
      if (autoSaveTimer) clearTimeout(autoSaveTimer);
      autoSaveTimer = setTimeout(() => {
        persistEncryptedVault();
      }, 700);
    });

    textarea?.addEventListener('keydown', e => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        flushPendingSaveIfNeeded();
      }
    });

    // 오늘 날짜 줄 삽입 버튼
    root.querySelector('#btn-counsel-insert-date')?.addEventListener('click', () => {
      if (!textarea || !decryptedNotes) return;
      const stamp = getTodayLabel();
      const val = textarea.value;
      const prefix = val.length > 0 && !val.endsWith('\n') ? '\n\n' : '';
      const insertText = prefix + stamp;
      const endPos = val.length;
      textarea.value = val + insertText;
      decryptedNotes[selectedMember] = textarea.value;
      isDirty = true;
      textarea.focus();
      textarea.setSelectionRange(endPos + insertText.length, endPos + insertText.length);
      persistEncryptedVault();
    });

    // 수동 즉시 저장 버튼
    root.querySelector('#btn-counsel-save-now')?.addEventListener('click', () => {
      if (!textarea || !decryptedNotes) return;
      decryptedNotes[selectedMember] = textarea.value;
      isDirty = true;
      flushPendingSaveIfNeeded();
    });

    root.querySelector('#btn-counsel-change-pw')?.addEventListener('click', () => openChangePasswordModal());
    root.querySelector('#btn-counsel-lock')?.addEventListener('click', () => lockCounselingTab());
  }

  // =========================================================================
  // 비밀번호 변경 모달 (면담 탭 & 조 설정 비밀번호 동시 변경)
  // =========================================================================
  function closeAnyCounselingModal() {
    document.querySelectorAll('.counsel-modal-backdrop').forEach(el => el.remove());
  }

  function openChangePasswordModal() {
    if (!sessionKey || !decryptedNotes) return;
    resetIdleTimer();
    closeAnyCounselingModal();

    const backdrop = document.createElement('div');
    backdrop.className = 'counsel-modal-backdrop';
    backdrop.innerHTML = `
      <div class="counsel-modal-box">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px;">
          <h3 style="margin:0; font-size:18px; color:#0f172a;">🔑 보안 비밀번호 변경</h3>
          <button type="button" id="pw-modal-close" style="border:none; background:transparent; font-size:18px; cursor:pointer; color:#64748b;">✕</button>
        </div>
        <div style="font-size:12.5px; color:#475569; background:#fffbeb; border:1px solid #fde68a; border-radius:8px; padding:10px 12px; margin-bottom:14px; line-height:1.5;">
          ⚠️ 면담 탭과 조 설정 비밀번호가 함께 변경됩니다. <strong>분실 시 복구가 불가능</strong>하니 꼭 기억해 주세요.
        </div>
        <form id="counsel-pw-change-form" autocomplete="off" style="display:flex; flex-direction:column; gap:12px;">
          <div class="form-group">
            <label>현재 비밀번호</label>
            <input type="password" id="cpw-current" required autocomplete="new-password" />
          </div>
          <div class="form-group">
            <label>새 비밀번호 (4자리 이상)</label>
            <input type="password" id="cpw-new" required minlength="4" autocomplete="new-password" />
          </div>
          <div class="form-group">
            <label>새 비밀번호 확인</label>
            <input type="password" id="cpw-confirm" required minlength="4" autocomplete="new-password" />
          </div>
          <div id="cpw-error" style="color:#dc2626; font-size:12.5px; font-weight:700; min-height:18px;"></div>
          <div class="modal-footer" style="margin-top:4px;">
            <button type="button" id="pw-modal-cancel">취소</button>
            <button type="submit" class="btn-primary" id="pw-modal-submit" style="background:#0f172a; border-color:#020617; font-weight:800;">변경 완료</button>
          </div>
        </form>
      </div>
    `;

    document.body.appendChild(backdrop);
    backdrop.querySelector('#pw-modal-close')?.addEventListener('click', closeAnyCounselingModal);
    backdrop.querySelector('#pw-modal-cancel')?.addEventListener('click', closeAnyCounselingModal);

    backdrop.querySelector('#counsel-pw-change-form')?.addEventListener('submit', async e => {
      e.preventDefault();
      await flushPendingSaveIfNeeded();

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
      submitBtn.textContent = '재암호화 중...';
      errEl.textContent = '';

      try {
        const currentEnv = await fetchActiveEnvelope();
        const checkKey = await deriveAesKey(curPw, b64ToBytes(currentEnv.s), currentEnv.iter);
        await decryptEnvelopeWithKey(currentEnv, checkKey);

        const newSalt = window.crypto.getRandomValues(new Uint8Array(16));
        const newSaltB64 = bytesToB64(newSalt);
        const newKey = await deriveAesKey(newPw, newSalt, PBKDF2_ITERATIONS);

        sessionKey = newKey;
        sessionSaltB64 = newSaltB64;
        sessionIter = PBKDF2_ITERATIONS;

        await persistEncryptedVault();
        closeAnyCounselingModal();
        alert('✅ 비밀번호가 변경되었으며 모든 면담 노트가 새 암호키로 보호됩니다.');
      } catch (err) {
        errEl.textContent = '⚠️ 현재 비밀번호가 일치하지 않습니다.';
        submitBtn.disabled = false;
        submitBtn.textContent = '변경 완료';
      }
    });
  }

  function initCounselingModule() {
    if (!initialized) {
      initialized = true;
      setupCounselingRealtime();
    }
    renderCounselingTab();
  }

  function renderCounselingTab() {
    const root = document.getElementById('counseling-root');
    if (!root) return;
    if (sessionKey && decryptedNotes) {
      renderSimpleNotepad(root);
    } else {
      renderLockScreen(root);
    }
  }

  Object.defineProperty(window, 'initCounselingModule', { value: initCounselingModule, writable: false, configurable: false });
  Object.defineProperty(window, 'renderCounselingTab', { value: renderCounselingTab, writable: false, configurable: false });
  Object.defineProperty(window, 'lockCounselingTab', { value: lockCounselingTab, writable: false, configurable: false });
  Object.defineProperty(window, 'verifyAdminPasscode', { value: verifyAdminPasscode, writable: false, configurable: false });
})();

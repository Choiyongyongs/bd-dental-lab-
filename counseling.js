/**
 * =========================================================================
 * BD Dental Lab - 직원별 면담 기록 관리 · 암호화 인쇄물 첨부 & 통합 보안 모듈 (counseling.js)
 * [보안 및 프라이버시 설계]
 * 1. 비밀번호 평문/단순 해시는 소스코드·HTML·DB·스토리지 어디에도 존재하지 않음 (0건).
 * 2. Web Crypto API 기반 PBKDF2-HMAC-SHA-512 (1,000,000회 연산) + AES-256-GCM 인증 암호화.
 * 3. 잠금 해제 직후 기본 화면에서는 어떤 직원도 선택되어 있지 않으며(건수/표시점 비노출),
 *    면담 중 옆 직원이 화면을 보더라도 타 직원의 면담 기록이 절대 노출되지 않음.
 * 4. 3단계 서식(제목 / 소제목 / 내용) 및 첨부 인쇄물(파일별 256-bit AES-GCM 암호화) 지원.
 * =========================================================================
 */

(function () {
  'use strict';

  const SUPABASE_VAULT_KEY = 'counseling_vault_v1';
  const STORAGE_BUCKET = 'dental-files';
  const LOCAL_VAULT_KEY = 'bd_counseling_vault_v1';
  const LOCAL_BACKUP_VAULT_KEY = 'bd_counseling_vault_backup_v1';
  const VAULT_MAGIC = 'BD_COUNSELING_V1';
  const PBKDF2_ITERATIONS = 1000000;
  const MIN_ALLOWED_ITERATIONS = 600000;
  const AUTO_LOCK_IDLE_MS = 15 * 60 * 1000;
  const MAX_FILE_SIZE_BYTES = 15 * 1024 * 1024;
  const MAX_SCAN_IMG_DIM = 2200;

  // 대상 직원 고정 목록
  const COUNSEL_MEMBERS = ['세진', '소영', '이슬', '서영', '찬유'];

  // 초기 암호화 볼트 (비밀번호 없이 복호화 불가능한 AES-256-GCM 암호문)
  const BOOTSTRAP_VAULT = Object.freeze({
    v: 1,
    iter: 1000000,
    s: 'ipguPbpWk6bRf4h/LKhIUQ==',
    iv: 'Ar3mHQYUwf4fMkih',
    ct: 'JU9zZ288Ag8/6Zta427Dip45fQRa8NPh8hln2zqksNb4NnPErqumyi8ertDW6o+I68GMujIkXaYClmlbv/fksJ1W/bMWFmnTsCTKigH91TDva2hDr/IXiQ9poCpLQ81c'
  });

  // 비공개 클로저 상태 (F12 콘솔 window 접근 불가)
  let sessionKey = null;          // CryptoKey (extractable: false)
  let sessionSaltB64 = '';
  let sessionIter = PBKDF2_ITERATIONS;
  let recordsByMember = null;     // { '세진': [ { id, date, summaryTitle, html, files, createdAt, updatedAt } ], ... }
  let selectedMember = null;      // 잠금 해제 직후 반드시 null (아무도 선택 안 된 상태)
  let expandedRecordIds = new Set();
  let activeObjectUrls = [];

  let failedAttempts = 0;
  let lockoutUntil = 0;
  let idleTimer = null;
  let initialized = false;
  let latestEncryptedEnvelope = null;

  // =========================================================================
  // 기본 유틸리티 & 안전한 리치 텍스트(제목/소제목/내용) 새니타이저
  // =========================================================================
  function bytesToB64(bytes) {
    let bin = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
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

  function randomHex(byteLen) {
    const arr = window.crypto.getRandomValues(new Uint8Array(byteLen));
    return Array.from(arr, b => b.toString(16).padStart(2, '0')).join('');
  }

  function formatFileSize(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }

  function getTodayDateStr() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // 화이트리스트 기반 HTML 새니타이저 (3단계 서식 클래스 및 기본 강조 태그만 허용, XSS 완전 차단)
  const ALLOWED_TAGS = new Set(['DIV', 'P', 'B', 'STRONG', 'U', 'MARK', 'UL', 'LI', 'BR', 'SPAN']);
  const ALLOWED_CLASSES = new Set(['c-fmt-h1', 'c-fmt-h2', 'c-fmt-body', 'c-fmt-highlight']);

  function sanitizeRichHtml(rawHtml) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(`<div>${rawHtml || ''}</div>`, 'text/html');
    const root = doc.body.firstChild;

    function cleanNode(node) {
      if (node.nodeType === Node.TEXT_NODE) {
        return document.createTextNode(node.textContent || '');
      }
      if (node.nodeType !== Node.ELEMENT_NODE) {
        return null;
      }

      let tag = node.tagName.toUpperCase();
      let forcedClass = '';
      if (tag === 'H1') { tag = 'DIV'; forcedClass = 'c-fmt-h1'; }
      else if (tag === 'H2' || tag === 'H3') { tag = 'DIV'; forcedClass = 'c-fmt-h2'; }

      if (!ALLOWED_TAGS.has(tag)) {
        // 허용되지 않은 태그는 내부 텍스트/허용 자식만 풀어서 보존
        const frag = document.createDocumentFragment();
        Array.from(node.childNodes).forEach(ch => {
          const cleaned = cleanNode(ch);
          if (cleaned) frag.appendChild(cleaned);
        });
        return frag;
      }

      const el = document.createElement(tag.toLowerCase());
      const clsList = [];
      if (forcedClass) clsList.push(forcedClass);
      if (node.classList && node.classList.length > 0) {
        node.classList.forEach(c => {
          if (ALLOWED_CLASSES.has(c) && !clsList.includes(c)) clsList.push(c);
        });
      }
      if (clsList.length > 0) {
        el.className = clsList.join(' ');
      }

      Array.from(node.childNodes).forEach(ch => {
        const cleaned = cleanNode(ch);
        if (cleaned) el.appendChild(cleaned);
      });
      return el;
    }

    const outWrap = document.createElement('div');
    if (root) {
      Array.from(root.childNodes).forEach(ch => {
        const cleaned = cleanNode(ch);
        if (cleaned) outWrap.appendChild(cleaned);
      });
    }
    return outWrap.innerHTML;
  }

  function extractSummaryTitleFromHtml(safeHtml) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(`<div>${safeHtml || ''}</div>`, 'text/html');
    const h1 = doc.querySelector('.c-fmt-h1');
    if (h1 && h1.textContent.trim()) {
      return h1.textContent.trim().slice(0, 60);
    }
    const h2 = doc.querySelector('.c-fmt-h2');
    if (h2 && h2.textContent.trim()) {
      return h2.textContent.trim().slice(0, 60);
    }
    const fullText = (doc.body.textContent || '').trim();
    const firstLine = fullText.split(/\r?\n/).map(s => s.trim()).find(Boolean) || '';
    return firstLine ? firstLine.slice(0, 60) : '면담 기록';
  }

  function plainTextToRichHtml(text) {
    const lines = String(text || '').split(/\r?\n/);
    return lines
      .map((line, idx) => {
        const cls = idx === 0 ? 'c-fmt-h2' : 'c-fmt-body';
        return `<div class="${cls}">${line ? escapeHtml(line) : '<br>'}</div>`;
      })
      .join('');
  }

  function getSupabaseStorageClient() {
    if (window.supabaseClient) return window.supabaseClient;
    if (window.supabase && window.SUPABASE_CONFIG) {
      window.supabaseClient = window.supabase.createClient(
        window.SUPABASE_CONFIG.url,
        window.SUPABASE_CONFIG.anonKey,
        { auth: { persistSession: false, autoRefreshToken: false } }
      );
      return window.supabaseClient;
    }
    return null;
  }

  function revokeAllPreviewUrls() {
    while (activeObjectUrls.length > 0) {
      const u = activeObjectUrls.pop();
      try { URL.revokeObjectURL(u); } catch (e) {}
    }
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
      false,
      ['encrypt', 'decrypt']
    );
  }

  // 이전 데이터 포맷(단일 메모/첨부)도 손실 없이 회차별 기록 배열로 자동 호환 변환
  function normalizeVaultPayload(parsed) {
    const map = {};
    COUNSEL_MEMBERS.forEach(m => { map[m] = []; });

    if (parsed && parsed.recordsByMember && typeof parsed.recordsByMember === 'object') {
      Object.keys(parsed.recordsByMember).forEach(member => {
        if (!Array.isArray(parsed.recordsByMember[member])) return;
        map[member] = parsed.recordsByMember[member]
          .filter(r => r && r.id)
          .map(r => {
            const cleanHtml = sanitizeRichHtml(r.html || '');
            return {
              id: String(r.id),
              date: r.date || getTodayDateStr(),
              summaryTitle: r.summaryTitle || extractSummaryTitleFromHtml(cleanHtml),
              html: cleanHtml,
              files: Array.isArray(r.files) ? r.files.filter(f => f && f.id && f.path && f.fek && f.iv) : [],
              createdAt: r.createdAt || new Date().toISOString(),
              updatedAt: r.updatedAt || new Date().toISOString()
            };
          });
      });
      return map;
    }

    // 구버전(notes / files 객체) 자동 마이그레이션
    if (parsed && (parsed.notes || parsed.files)) {
      const notes = parsed.notes || {};
      const files = parsed.files || {};
      COUNSEL_MEMBERS.forEach(m => {
        const memoTxt = typeof notes[m] === 'string' ? notes[m].trim() : '';
        const attList = Array.isArray(files[m]) ? files[m].filter(f => f && f.id && f.path && f.fek && f.iv) : [];
        if (memoTxt || attList.length > 0) {
          const html = memoTxt ? plainTextToRichHtml(memoTxt) : '<div class="c-fmt-body">첨부 인쇄물 기록</div>';
          map[m].push({
            id: 'rec_mig_' + Date.now() + '_' + randomHex(3),
            date: getTodayDateStr(),
            summaryTitle: extractSummaryTitleFromHtml(html),
            html,
            files: attList,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          });
        }
      });
    }

    return map;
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
    return normalizeVaultPayload(parsed);
  }

  async function encryptVaultWithKey(recordsMap, cryptoKey, saltB64, iterations) {
    const iv = window.crypto.getRandomValues(new Uint8Array(12));
    const payload = JSON.stringify({
      magic: VAULT_MAGIC,
      recordsByMember: recordsMap,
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
    if (!sessionKey || !recordsByMember || !sessionSaltB64) return false;
    const envelope = await encryptVaultWithKey(recordsByMember, sessionKey, sessionSaltB64, sessionIter);
    cacheLocalEnvelope(envelope, true);
    if (window.SupabaseDB && typeof window.SupabaseDB.setDoc === 'function') {
      await window.SupabaseDB.setDoc(SUPABASE_VAULT_KEY, {
        vault: envelope,
        updatedAt: envelope.updatedAt
      });
    }
    return true;
  }

  function setupCounselingRealtime() {
    if (!window.SupabaseDB || typeof window.SupabaseDB.subscribeKey !== 'function') return;
    window.SupabaseDB.subscribeKey(SUPABASE_VAULT_KEY, async data => {
      const env = data && data.vault ? data.vault : data;
      if (!isValidEnvelope(env)) return;
      cacheLocalEnvelope(env, false);

      if (sessionKey && recordsByMember !== null) {
        // 작성 모달이 열려 있을 때는 입력 방해 방지
        if (document.querySelector('.counsel-modal-backdrop')) return;
        try {
          if (env.s !== sessionSaltB64) {
            lockCounselingTab();
            return;
          }
          recordsByMember = await decryptEnvelopeWithKey(env, sessionKey);
          const root = document.getElementById('counseling-root');
          if (root) renderUnlockedView(root);
        } catch (e) {
          lockCounselingTab();
        }
      }
    });
  }

  // =========================================================================
  // 첨부 인쇄물 암호화 업로드 / 복호화 미리보기 / 삭제
  // =========================================================================
  async function optimizeImageHandoutIfNeeded(file) {
    const mime = (file.type || '').toLowerCase();
    if (!['image/jpeg', 'image/jpg', 'image/png', 'image/webp'].includes(mime)) {
      const buf = await file.arrayBuffer();
      return { buffer: buf, mime: file.type || 'application/octet-stream', name: file.name };
    }

    return new Promise(resolve => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        const w = img.naturalWidth;
        const h = img.naturalHeight;
        if (Math.max(w, h) <= MAX_SCAN_IMG_DIM && file.size <= 700 * 1024) {
          file.arrayBuffer().then(buf => resolve({ buffer: buf, mime: file.type, name: file.name }));
          return;
        }
        const scale = Math.min(1, MAX_SCAN_IMG_DIM / Math.max(w, h));
        const nw = Math.max(1, Math.round(w * scale));
        const nh = Math.max(1, Math.round(h * scale));
        const c = document.createElement('canvas');
        c.width = nw;
        c.height = nh;
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, nw, nh);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, nw, nh);
        c.toBlob(async blob => {
          if (!blob) {
            const buf = await file.arrayBuffer();
            resolve({ buffer: buf, mime: file.type, name: file.name });
            return;
          }
          const buf = await blob.arrayBuffer();
          const cleanName = file.name.replace(/\.[^.]+$/, '') + '.jpg';
          resolve({ buffer: buf, mime: 'image/jpeg', name: cleanName });
        }, 'image/jpeg', 0.86);
      };
      img.onerror = async () => {
        URL.revokeObjectURL(url);
        const buf = await file.arrayBuffer();
        resolve({ buffer: buf, mime: file.type || 'application/octet-stream', name: file.name });
      };
      img.src = url;
    });
  }

  async function encryptAndUploadSingleFile(file) {
    if (file.size > MAX_FILE_SIZE_BYTES) {
      throw new Error(`'${file.name}' 파일이 15MB를 초과합니다.`);
    }
    const client = getSupabaseStorageClient();
    if (!client) {
      throw new Error('클라우드 저장소 연결을 확인할 수 없습니다.');
    }

    const prepared = await optimizeImageHandoutIfNeeded(file);
    const rawFek = window.crypto.getRandomValues(new Uint8Array(32));
    const fileIv = window.crypto.getRandomValues(new Uint8Array(12));
    const fileCryptoKey = await window.crypto.subtle.importKey(
      'raw',
      rawFek,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt']
    );

    const encryptedBuf = await window.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: fileIv },
      fileCryptoKey,
      prepared.buffer
    );

    const storagePath = `vault-blobs/f_${Date.now()}_${randomHex(10)}.bin`;
    const encBlob = new Blob([encryptedBuf], { type: 'application/octet-stream' });

    const { error } = await client.storage
      .from(STORAGE_BUCKET)
      .upload(storagePath, encBlob, {
        contentType: 'application/octet-stream',
        upsert: false
      });

    if (error) {
      throw new Error(error.message || '파일 업로드 실패');
    }

    return {
      id: 'att_' + Date.now() + '_' + randomHex(4),
      name: file.name,
      mime: prepared.mime || 'application/octet-stream',
      size: prepared.buffer.byteLength,
      date: getTodayDateStr(),
      path: storagePath,
      fek: bytesToB64(rawFek),
      iv: bytesToB64(fileIv)
    };
  }

  async function removeStoragePathsQuietly(paths) {
    if (!Array.isArray(paths) || paths.length === 0) return;
    const client = getSupabaseStorageClient();
    if (!client) return;
    try {
      await client.storage.from(STORAGE_BUCKET).remove(paths.filter(Boolean));
    } catch (e) {}
  }

  async function openOrDownloadEncryptedFile(fileMeta) {
    if (!sessionKey || !fileMeta) return;
    resetIdleTimer();
    const client = getSupabaseStorageClient();
    if (!client) {
      alert('클라우드 저장소 연결을 확인할 수 없습니다.');
      return;
    }

    try {
      const { data: blobData, error } = await client.storage
        .from(STORAGE_BUCKET)
        .download(fileMeta.path);

      if (error || !blobData) {
        throw new Error((error && error.message) || '파일을 내려받을 수 없습니다.');
      }

      const encBuf = await blobData.arrayBuffer();
      const fileCryptoKey = await window.crypto.subtle.importKey(
        'raw',
        b64ToBytes(fileMeta.fek),
        { name: 'AES-GCM', length: 256 },
        false,
        ['decrypt']
      );

      const plainBuf = await window.crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: b64ToBytes(fileMeta.iv) },
        fileCryptoKey,
        encBuf
      );

      const mime = fileMeta.mime || 'application/octet-stream';
      const plainBlob = new Blob([plainBuf], { type: mime });

      if (mime.startsWith('image/') || mime === 'application/pdf' || /\.pdf$/i.test(fileMeta.name)) {
        const previewBlob = (mime === 'application/pdf' || /\.pdf$/i.test(fileMeta.name))
          ? new Blob([plainBuf], { type: 'application/pdf' })
          : plainBlob;
        openAttachmentPreviewModal(fileMeta, previewBlob);
      } else {
        triggerBlobDownload(plainBlob, fileMeta.name);
      }
    } catch (err) {
      console.error('[Counseling] File decrypt error:', err);
      alert('인쇄물 복호화 중 오류가 발생했습니다: ' + (err.message || err));
    }
  }

  function triggerBlobDownload(blob, fileName) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName || '면담인쇄물';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => {
      try { URL.revokeObjectURL(url); } catch (e) {}
    }, 5000);
  }

  function openAttachmentPreviewModal(fileMeta, blob) {
    const objUrl = URL.createObjectURL(blob);
    activeObjectUrls.push(objUrl);

    const isPdf = blob.type === 'application/pdf';
    const contentHtml = isPdf
      ? `<iframe src="${objUrl}" style="width:100%; height:100%; border:none; border-radius:8px; background:#ffffff;" title="인쇄물 미리보기"></iframe>`
      : `<img src="${objUrl}" alt="${escapeHtml(fileMeta.name)}" style="max-width:100%; height:auto; border-radius:8px; box-shadow:0 8px 25px rgba(0,0,0,0.4); background:#ffffff;" />`;

    const backdrop = document.createElement('div');
    backdrop.className = 'counsel-modal-backdrop counsel-preview-backdrop';
    backdrop.style.zIndex = '1750';
    backdrop.innerHTML = `
      <div class="counsel-preview-box">
        <div class="counsel-preview-header">
          <div style="display:flex; align-items:center; gap:10px; min-width:0;">
            <span style="font-size:16px;">${isPdf ? '📄' : '🖼️'}</span>
            <strong style="font-size:14.5px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(fileMeta.name)}</strong>
            <span style="font-size:12px; color:#94a3b8;">(${formatFileSize(fileMeta.size)})</span>
          </div>
          <div style="display:flex; align-items:center; gap:8px;">
            <button type="button" class="c-prev-dl" style="background:#2563eb; color:#ffffff; border:none; padding:6px 12px; border-radius:7px; font-size:12.5px; font-weight:800; cursor:pointer;">⬇️ 다운로드</button>
            <button type="button" class="c-prev-close" style="background:#334155; color:#ffffff; border:none; padding:6px 12px; border-radius:7px; font-size:12.5px; font-weight:800; cursor:pointer;">닫기 ✕</button>
          </div>
        </div>
        <div class="counsel-preview-body">
          ${contentHtml}
        </div>
      </div>
    `;

    const closePreview = () => {
      backdrop.remove();
      try { URL.revokeObjectURL(objUrl); } catch (e) {}
    };

    document.body.appendChild(backdrop);
    backdrop.querySelector('.c-prev-dl')?.addEventListener('click', () => triggerBlobDownload(blob, fileMeta.name));
    backdrop.querySelector('.c-prev-close')?.addEventListener('click', closePreview);
    backdrop.addEventListener('click', e => {
      if (e.target === backdrop) closePreview();
    });
  }

  // =========================================================================
  // 조 설정(관리자 메뉴) 공용 암호화 검증 함수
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

  function closeAllCounselingModals() {
    revokeAllPreviewUrls();
    document.querySelectorAll('.counsel-modal-backdrop').forEach(el => el.remove());
  }

  function lockCounselingTab() {
    sessionKey = null;
    sessionSaltB64 = '';
    selectedMember = null; // 다시 들어올 때 아무도 선택되어 있지 않도록 초기화
    expandedRecordIds.clear();
    if (recordsByMember) {
      Object.keys(recordsByMember).forEach(k => { recordsByMember[k] = []; });
    }
    recordsByMember = null;

    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    closeAllCounselingModals();
    const container = document.getElementById('counseling-root');
    if (container) {
      renderLockScreen(container);
    }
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
            비밀번호를 입력하면 직원 선택 화면이 열립니다.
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
        const loadedMap = await decryptEnvelopeWithKey(envelope, derivedKey);

        input.value = '';
        failedAttempts = 0;
        lockoutUntil = 0;

        sessionKey = derivedKey;
        sessionSaltB64 = envelope.s;
        sessionIter = envelope.iter;
        recordsByMember = loadedMap;
        selectedMember = null; // 첫 화면은 반드시 미선택 상태!
        expandedRecordIds.clear();
        cacheLocalEnvelope(envelope, true);

        resetIdleTimer();
        renderUnlockedView(root);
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
  // UI 2: 잠금 해제 화면 (초기 미선택 상태 -> 직원 클릭 시 기록 목록 + 새 면담 등록)
  // =========================================================================
  function renderUnlockedView(root) {
    if (!sessionKey || !recordsByMember) {
      renderLockScreen(root);
      return;
    }

    resetIdleTimer();

    // 타 직원 정보 유출 방지를 위해 상단 이름 버튼에는 건수나 표시점을 일절 노출하지 않음
    const memberTabsHtml = COUNSEL_MEMBERS.map(name => {
      const isActive = name === selectedMember;
      return `
        <button type="button" class="counsel-member-btn ${isActive ? 'active' : ''}" data-counsel-member="${escapeHtml(name)}">
          <span>${escapeHtml(name)}</span>
        </button>
      `;
    }).join('');

    let bodySectionHtml = '';

    if (!selectedMember) {
      // 첫 화면: 아무도 선택되지 않은 안전한 상태
      bodySectionHtml = `
        <div class="counsel-unselected-box">
          <div style="font-size: 36px; margin-bottom: 10px;">👤</div>
          <div style="font-size: 16px; font-weight: 800; color: #1e293b; margin-bottom: 6px;">
            위에서 면담할 직원 이름을 선택해 주세요
          </div>
          <div style="font-size: 13px; color: #64748b; line-height: 1.55;">
            면담 도중 다른 직원의 기록이 보이지 않도록 기본적으로 아무도 선택되어 있지 않습니다.<br>
            선택된 직원 이름을 한 번 더 누르면 다시 이 화면으로 가려집니다.
          </div>
        </div>
      `;
    } else {
      const memberRecords = [...(recordsByMember[selectedMember] || [])].sort((a, b) => {
        const dCmp = String(b.date || '').localeCompare(String(a.date || ''));
        if (dCmp !== 0) return dCmp;
        return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
      });

      const recordsListHtml = memberRecords.length === 0
        ? `
          <div class="counsel-unselected-box" style="padding: 48px 20px;">
            <div style="font-size: 15px; font-weight: 700; color: #475569; margin-bottom: 6px;">
              📝 아직 등록된 <strong>${escapeHtml(selectedMember)}</strong> 직원의 면담 기록이 없습니다.
            </div>
            <div style="font-size: 13px; color: #94a3b8;">
              우측의 <strong>[➕ 새 면담 등록]</strong> 버튼을 눌러 첫 면담을 기록해 보세요.
            </div>
          </div>
        `
        : `
          <div class="counsel-records-stack">
            ${memberRecords.map(rec => {
              const isExpanded = expandedRecordIds.has(rec.id);
              const files = Array.isArray(rec.files) ? rec.files : [];
              const filesHtml = files.length > 0
                ? `
                  <div class="counsel-files-bar">
                    <span style="font-size:12px; font-weight:800; color:#475569; margin-right:4px;">📎 면담 인쇄물:</span>
                    ${files.map(f => {
                      const isPdf = f.mime === 'application/pdf' || /\.pdf$/i.test(f.name);
                      const isImg = (f.mime || '').startsWith('image/');
                      const icon = isPdf ? '📄' : (isImg ? '🖼️' : '📎');
                      return `
                        <div class="counsel-file-chip" data-view-rec="${escapeHtml(rec.id)}" data-view-att="${escapeHtml(f.id)}" title="클릭하여 열람 / 다운로드">
                          <span>${icon}</span>
                          <span>${escapeHtml(f.name)}</span>
                          <span style="font-size:11px; color:#64748b;">(${formatFileSize(f.size)})</span>
                        </div>
                      `;
                    }).join('')}
                  </div>
                `
                : '';

              return `
                <div class="counsel-entry-card">
                  <div class="counsel-entry-header" data-toggle-entry="${escapeHtml(rec.id)}">
                    <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap; min-width:0;">
                      <span style="font-size:12px; color:#64748b; font-weight:900; width:14px;">${isExpanded ? '▼' : '▶'}</span>
                      <span style="background:#0f172a; color:#ffffff; font-size:12.5px; font-weight:800; padding:4px 10px; border-radius:7px;">📅 ${escapeHtml(rec.date)}</span>
                      <strong style="font-size:15px; color:#0f172a;">${escapeHtml(rec.summaryTitle || '면담 기록')}</strong>
                      ${files.length > 0 ? `<span style="font-size:12px; font-weight:800; color:#1d4ed8; background:#eff6ff; border:1px solid #bfdbfe; padding:2px 8px; border-radius:999px;">📎 인쇄물 ${files.length}개</span>` : ''}
                    </div>
                    <div style="display:flex; align-items:center; gap:6px;">
                      <button type="button" data-edit-entry="${escapeHtml(rec.id)}" style="padding:5px 11px; font-size:12px; font-weight:700;">✏️ 수정</button>
                      <button type="button" class="btn-danger" data-del-entry="${escapeHtml(rec.id)}" style="padding:5px 11px; font-size:12px; font-weight:700;">🗑️ 삭제</button>
                    </div>
                  </div>
                  ${isExpanded ? `
                    <div class="counsel-entry-body">
                      <div class="counsel-rich-content">${rec.html}</div>
                      ${filesHtml}
                    </div>
                  ` : ''}
                </div>
              `;
            }).join('')}
          </div>
        `;

      bodySectionHtml = `
        <div class="counsel-member-action-bar">
          <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
            <strong style="font-size:17px; color:#0f172a;">👤 ${escapeHtml(selectedMember)} 면담 기록</strong>
            <span style="font-size:12.5px; font-weight:800; color:#2563eb; background:#eff6ff; border:1px solid #bfdbfe; padding:3px 10px; border-radius:999px;">총 ${memberRecords.length}건</span>
            <button type="button" id="btn-counsel-unselect" style="padding:4px 10px; font-size:12px; color:#64748b;">가리기</button>
          </div>
          <button type="button" class="btn-primary" id="btn-counsel-new-entry" style="background:#2563eb; border-color:#1d4ed8; font-size:14px; font-weight:800; padding:9px 18px;">
            ➕ 새 면담 등록
          </button>
        </div>
        ${recordsListHtml}
      `;
    }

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

      ${bodySectionHtml}
    `;

    // 직원 이름 클릭 (같은 직원 다시 클릭 시 선택 해제하여 가리기)
    root.querySelectorAll('[data-counsel-member]').forEach(btn => {
      btn.addEventListener('click', () => {
        const clicked = btn.getAttribute('data-counsel-member');
        if (!clicked) return;
        if (selectedMember === clicked) {
          selectedMember = null;
          expandedRecordIds.clear();
        } else {
          selectedMember = clicked;
          expandedRecordIds.clear();
          // 가장 최근 기록 1건은 바로 읽기 편하도록 기본 펼침
          const list = [...(recordsByMember[clicked] || [])].sort((a, b) =>
            String(b.date || '').localeCompare(String(a.date || ''))
          );
          if (list.length > 0) {
            expandedRecordIds.add(list[0].id);
          }
        }
        renderUnlockedView(root);
      });
    });

    root.querySelector('#btn-counsel-unselect')?.addEventListener('click', () => {
      selectedMember = null;
      expandedRecordIds.clear();
      renderUnlockedView(root);
    });

    root.querySelector('#btn-counsel-new-entry')?.addEventListener('click', () => {
      if (selectedMember) openCounselingEditorModal(selectedMember, null);
    });

    root.querySelectorAll('[data-toggle-entry]').forEach(hdr => {
      hdr.addEventListener('click', e => {
        if (e.target.closest('button')) return;
        const id = hdr.getAttribute('data-toggle-entry');
        if (!id) return;
        if (expandedRecordIds.has(id)) expandedRecordIds.delete(id);
        else expandedRecordIds.add(id);
        renderUnlockedView(root);
      });
    });

    root.querySelectorAll('[data-edit-entry]').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        if (!selectedMember) return;
        const id = btn.getAttribute('data-edit-entry');
        const rec = (recordsByMember[selectedMember] || []).find(r => r.id === id);
        if (rec) openCounselingEditorModal(selectedMember, rec);
      });
    });

    root.querySelectorAll('[data-del-entry]').forEach(btn => {
      btn.addEventListener('click', async e => {
        e.stopPropagation();
        if (!selectedMember) return;
        const id = btn.getAttribute('data-del-entry');
        const list = recordsByMember[selectedMember] || [];
        const rec = list.find(r => r.id === id);
        if (!rec) return;
        if (!confirm(`[${rec.date}] '${rec.summaryTitle}' 면담 기록을 삭제하시겠습니까?`)) return;

        const orphanPaths = (rec.files || []).map(f => f.path).filter(Boolean);
        recordsByMember[selectedMember] = list.filter(r => r.id !== id);
        expandedRecordIds.delete(id);
        await persistEncryptedVault();
        await removeStoragePathsQuietly(orphanPaths);
        renderUnlockedView(root);
      });
    });

    root.querySelectorAll('[data-view-att]').forEach(chip => {
      chip.addEventListener('click', () => {
        if (!selectedMember) return;
        const recId = chip.getAttribute('data-view-rec');
        const attId = chip.getAttribute('data-view-att');
        const rec = (recordsByMember[selectedMember] || []).find(r => r.id === recId);
        const att = rec && Array.isArray(rec.files) ? rec.files.find(f => f.id === attId) : null;
        if (att) openOrDownloadEncryptedFile(att);
      });
    });

    root.querySelector('#btn-counsel-change-pw')?.addEventListener('click', () => openChangePasswordModal());
    root.querySelector('#btn-counsel-lock')?.addEventListener('click', () => lockCounselingTab());
  }

  // =========================================================================
  // UI 3: 새 면담 등록 / 수정 모달 (3단계 글씨 서식: 제목 / 소제목 / 내용 + 인쇄물 첨부)
  // =========================================================================
  function getTopBlocksInSelection(editor) {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return [];
    const range = sel.getRangeAt(0);
    if (!editor.contains(range.commonAncestorContainer)) return [];

    // 에디터 직계 자식이 텍스트 노드일 경우 블록으로 감싸기
    Array.from(editor.childNodes).forEach(node => {
      if (node.nodeType === Node.TEXT_NODE && (node.textContent || '').trim().length > 0) {
        const div = document.createElement('div');
        div.className = 'c-fmt-body';
        editor.insertBefore(div, node);
        div.appendChild(node);
      }
    });

    const blocks = [];
    Array.from(editor.children).forEach(child => {
      if (sel.containsNode(child, true)) {
        blocks.push(child);
      }
    });

    if (blocks.length === 0) {
      let cur = range.startContainer;
      while (cur && cur !== editor && cur.parentNode !== editor) {
        cur = cur.parentNode;
      }
      if (cur && cur !== editor) blocks.push(cur);
    }
    return blocks;
  }

  function applyEditorTier(editor, tierClass) {
    editor.focus();
    if (!editor.innerHTML.trim()) {
      editor.innerHTML = `<div class="${tierClass}"><br></div>`;
      const first = editor.firstElementChild;
      if (first) {
        const r = document.createRange();
        r.setStart(first, 0);
        r.collapse(true);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(r);
      }
      return;
    }

    const blocks = getTopBlocksInSelection(editor);
    if (blocks.length === 0) {
      const div = document.createElement('div');
      div.className = tierClass;
      div.innerHTML = '<br>';
      editor.appendChild(div);
      const r = document.createRange();
      r.setStart(div, 0);
      r.collapse(true);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(r);
      return;
    }

    blocks.forEach(blk => {
      if (blk.tagName === 'UL') {
        // UL 리스트를 일반 블록으로 풀기
        Array.from(blk.querySelectorAll('li')).forEach(li => {
          const d = document.createElement('div');
          d.className = tierClass;
          d.innerHTML = li.innerHTML || '<br>';
          editor.insertBefore(d, blk);
        });
        blk.remove();
      } else {
        blk.className = tierClass;
      }
    });
  }

  function detectActiveEditorTier(editor) {
    const blocks = getTopBlocksInSelection(editor);
    if (blocks.length === 0) return '';
    const cls = blocks[0].className || '';
    if (cls.includes('c-fmt-h1')) return 'c-fmt-h1';
    if (cls.includes('c-fmt-h2')) return 'c-fmt-h2';
    return 'c-fmt-body';
  }

  function openCounselingEditorModal(memberName, existingRecord) {
    if (!sessionKey || !recordsByMember) return;
    resetIdleTimer();

    const isEdit = !!existingRecord;
    const draftFiles = isEdit && Array.isArray(existingRecord.files)
      ? existingRecord.files.map(f => ({ ...f }))
      : [];
    const newlyUploadedPaths = []; // 취소 시 스토리지 정리용
    const removedExistingPaths = []; // 저장 확정 시 스토리지 정리용
    let uploadingNow = false;

    const initialHtml = isEdit
      ? existingRecord.html
      : [
          '<div class="c-fmt-h1"><br></div>'
        ].join('');

    const backdrop = document.createElement('div');
    backdrop.className = 'counsel-modal-backdrop';
    backdrop.innerHTML = `
      <div class="counsel-editor-modal-box" id="counsel-editor-dropzone">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px;">
          <h3 style="margin:0; font-size:19px; color:#0f172a;">
            ${isEdit ? `✏️ ${escapeHtml(memberName)} 면담 수정` : `➕ ${escapeHtml(memberName)} 새 면담 등록`}
          </h3>
          <button type="button" id="c-ed-close-x" style="border:none; background:transparent; font-size:19px; cursor:pointer; color:#64748b;">✕</button>
        </div>

        <div style="display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:10px; margin-bottom:12px;">
          <div style="display:flex; align-items:center; gap:8px;">
            <label for="c-ed-date" style="font-size:13px; font-weight:800; color:#334155;">📅 면담 일자</label>
            <input type="date" id="c-ed-date" value="${escapeHtml(isEdit ? existingRecord.date : getTodayDateStr())}" style="padding:7px 11px; border:1.5px solid #cbd5e1; border-radius:8px; font-size:13.5px; font-weight:700;" />
          </div>
          <div style="display:flex; align-items:center; gap:8px;">
            <input type="file" id="c-ed-file-input" multiple accept=".pdf,.jpg,.jpeg,.png,.webp,.hwp,.hwpx,.doc,.docx,.xls,.xlsx,image/*,application/pdf" style="display:none;" />
            <button type="button" id="c-ed-attach-btn" style="padding:7px 12px; font-size:12.5px; font-weight:800; background:#eff6ff; color:#1d4ed8; border:1px solid #bfdbfe; border-radius:8px; cursor:pointer;">
              📎 면담 인쇄물 첨부
            </button>
            <button type="button" id="c-ed-template-btn" style="padding:7px 12px; font-size:12.5px; font-weight:700; border-radius:8px; cursor:pointer;" title="제목 · 소제목 · 내용 3단계 기본 양식을 추가합니다">
              📋 3단계 기본양식 넣기
            </button>
          </div>
        </div>

        <!-- 3단계 서식 에디터 (제목 / 소제목 / 내용) -->
        <div class="counsel-editor-wrap">
          <div class="counsel-fmt-toolbar">
            <button type="button" class="counsel-fmt-btn fmt-lvl-1 active" data-tier="c-fmt-h1" title="큰 제목 (21px · 아주 굵게)">제목</button>
            <button type="button" class="counsel-fmt-btn fmt-lvl-2" data-tier="c-fmt-h2" title="중간 소제목 (16.5px · 굵게)">소제목</button>
            <button type="button" class="counsel-fmt-btn fmt-lvl-3" data-tier="c-fmt-body" title="일반 본문 내용 (14.5px · 보통)">내용</button>
            <span style="width:1px; height:18px; background:#cbd5e1; margin:0 4px;"></span>
            <button type="button" class="counsel-fmt-btn" id="c-fmt-bold" title="선택한 글자 굵게 (Ctrl+B)"><strong>B</strong> 굵게</button>
            <button type="button" class="counsel-fmt-btn" id="c-fmt-mark" title="선택한 글자 노란 형광펜 강조">🖍️ 강조</button>
            <button type="button" class="counsel-fmt-btn" id="c-fmt-list" title="글머리 기호 목록">• 목록</button>
          </div>
          <div
            id="c-ed-rich"
            class="counsel-rich-editor"
            contenteditable="true"
            spellcheck="false"
            data-placeholder="면담 제목과 내용을 입력하세요. 상단의 [제목] · [소제목] · [내용] 버튼으로 글씨 크기와 굵기를 나눌 수 있습니다."
          ></div>
        </div>

        <!-- 첨부 인쇄물 목록 -->
        <div class="counsel-files-bar" id="c-ed-files-bar"></div>

        <div class="modal-footer" style="margin-top:18px;">
          <button type="button" id="c-ed-cancel">취소</button>
          <button type="button" class="btn-primary" id="c-ed-save" style="background:#2563eb; border-color:#1d4ed8; font-weight:800; padding:9px 20px;">
            🔐 암호화 저장
          </button>
        </div>
      </div>
    `;

    document.body.appendChild(backdrop);

    const editor = backdrop.querySelector('#c-ed-rich');
    const filesBar = backdrop.querySelector('#c-ed-files-bar');
    const fileInput = backdrop.querySelector('#c-ed-file-input');
    const dropzone = backdrop.querySelector('#counsel-editor-dropzone');
    const saveBtn = backdrop.querySelector('#c-ed-save');

    editor.innerHTML = initialHtml;

    const syncToolbarActiveTier = () => {
      const activeTier = detectActiveEditorTier(editor);
      backdrop.querySelectorAll('[data-tier]').forEach(btn => {
        btn.classList.toggle('active', btn.getAttribute('data-tier') === activeTier);
      });
    };

    // 포커스 및 커서 위치 세팅
    setTimeout(() => {
      editor.focus();
      const first = editor.firstElementChild;
      if (first && !isEdit) {
        const r = document.createRange();
        r.setStart(first, 0);
        r.collapse(true);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(r);
      }
      syncToolbarActiveTier();
    }, 40);

    // 툴바 버튼 클릭 시 에디터 선택 영역 유지 (mousedown preventDefault)
    backdrop.querySelectorAll('.counsel-fmt-btn').forEach(btn => {
      btn.addEventListener('mousedown', e => e.preventDefault());
    });

    backdrop.querySelectorAll('[data-tier]').forEach(btn => {
      btn.addEventListener('click', () => {
        const tier = btn.getAttribute('data-tier');
        if (tier) {
          applyEditorTier(editor, tier);
          syncToolbarActiveTier();
        }
      });
    });

    backdrop.querySelector('#c-fmt-bold')?.addEventListener('click', () => {
      editor.focus();
      document.execCommand('bold', false, null);
    });

    backdrop.querySelector('#c-fmt-mark')?.addEventListener('click', () => {
      editor.focus();
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) return;
      const anchorEl = sel.anchorNode && sel.anchorNode.parentElement;
      if (anchorEl && (anchorEl.tagName === 'MARK' || anchorEl.classList.contains('c-fmt-highlight'))) {
        document.execCommand('removeFormat', false, null);
      } else {
        const txt = sel.toString();
        if (txt) {
          document.execCommand('insertHTML', false, `<mark class="c-fmt-highlight">${escapeHtml(txt)}</mark>`);
        }
      }
    });

    backdrop.querySelector('#c-fmt-list')?.addEventListener('click', () => {
      editor.focus();
      document.execCommand('insertUnorderedList', false, null);
    });

    // 3단계 기본 양식 삽입
    backdrop.querySelector('#c-ed-template-btn')?.addEventListener('click', () => {
      const tpl = [
        `<div class="c-fmt-h1">${escapeHtml(memberName)} 정기 면담</div>`,
        '<div class="c-fmt-h2">1. 업무 현황 및 주요 이야기</div>',
        '<div class="c-fmt-body">내용을 입력하세요.</div>',
        '<div class="c-fmt-h2">2. 건의사항 및 향후 계획</div>',
        '<div class="c-fmt-body">내용을 입력하세요.</div>'
      ].join('');
      const currentText = (editor.textContent || '').trim();
      if (!currentText) {
        editor.innerHTML = tpl;
      } else {
        editor.insertAdjacentHTML('beforeend', '<div class="c-fmt-body"><br></div>' + tpl);
      }
      editor.focus();
      syncToolbarActiveTier();
    });

    // 제목/소제목 줄에서 Enter 입력 시 다음 줄은 자연스럽게 [내용] 단계로 전환
    editor.addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.shiftKey) {
        const tier = detectActiveEditorTier(editor);
        if (tier === 'c-fmt-h1' || tier === 'c-fmt-h2') {
          const blocks = getTopBlocksInSelection(editor);
          const curBlock = blocks[0];
          if (curBlock && curBlock.tagName !== 'UL') {
            e.preventDefault();
            const nextDiv = document.createElement('div');
            nextDiv.className = 'c-fmt-body';
            nextDiv.innerHTML = '<br>';
            curBlock.insertAdjacentElement('afterend', nextDiv);
            const r = document.createRange();
            r.setStart(nextDiv, 0);
            r.collapse(true);
            const sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(r);
            syncToolbarActiveTier();
          }
        }
      }
    });

    // 외부 복사 붙여넣기 시 지저분한 외부 스타일 제거 후 깔끔한 [내용] 블록으로 삽입
    editor.addEventListener('paste', e => {
      e.preventDefault();
      const text = (e.clipboardData || window.clipboardData).getData('text/plain') || '';
      if (!text) return;
      const lines = text.split(/\r?\n/);
      if (lines.length === 1) {
        document.execCommand('insertText', false, lines[0]);
      } else {
        const html = lines.map(l => `<div class="c-fmt-body">${l ? escapeHtml(l) : '<br>'}</div>`).join('');
        document.execCommand('insertHTML', false, html);
      }
    });

    ['keyup', 'mouseup', 'focus'].forEach(ev => {
      editor.addEventListener(ev, syncToolbarActiveTier);
    });

    // 모달 내 첨부 파일 렌더링 및 업로드 처리
    function renderDraftFiles() {
      if (!filesBar) return;
      if (draftFiles.length === 0) {
        filesBar.innerHTML = `
          <span style="font-size:12px; color:#64748b;">
            📎 면담 시 함께 본 인쇄물(PDF, 스캔 사진, 문서)이 있다면 상단 <strong>[📎 면담 인쇄물 첨부]</strong>를 누르거나 이 창에 끌어다 놓으세요.
          </span>
        `;
        return;
      }
      filesBar.innerHTML = draftFiles.map(f => {
        const isPdf = f.mime === 'application/pdf' || /\.pdf$/i.test(f.name);
        const isImg = (f.mime || '').startsWith('image/');
        const icon = isPdf ? '📄' : (isImg ? '🖼️' : '📎');
        return `
          <div class="counsel-file-chip" data-draft-open="${escapeHtml(f.id)}" title="클릭하여 미리보기">
            <span>${icon}</span>
            <span>${escapeHtml(f.name)}</span>
            <span style="font-size:11px; color:#64748b;">(${formatFileSize(f.size)})</span>
            <button type="button" class="counsel-file-del" data-draft-del="${escapeHtml(f.id)}" title="첨부 제거">✕</button>
          </div>
        `;
      }).join('');

      filesBar.querySelectorAll('[data-draft-open]').forEach(chip => {
        chip.addEventListener('click', e => {
          if (e.target.closest('[data-draft-del]')) return;
          const id = chip.getAttribute('data-draft-open');
          const att = draftFiles.find(x => x.id === id);
          if (att) openOrDownloadEncryptedFile(att);
        });
      });

      filesBar.querySelectorAll('[data-draft-del]').forEach(del => {
        del.addEventListener('click', e => {
          e.stopPropagation();
          const id = del.getAttribute('data-draft-del');
          const idx = draftFiles.findIndex(x => x.id === id);
          if (idx === -1) return;
          const [removed] = draftFiles.splice(idx, 1);
          if (removed && removed.path) {
            if (newlyUploadedPaths.includes(removed.path)) {
              removeStoragePathsQuietly([removed.path]);
            } else {
              removedExistingPaths.push(removed.path);
            }
          }
          renderDraftFiles();
        });
      });
    }

    async function handleDraftFilesUpload(fileList) {
      const files = Array.from(fileList || []);
      if (files.length === 0 || uploadingNow) return;
      uploadingNow = true;
      const attachBtn = backdrop.querySelector('#c-ed-attach-btn');
      if (attachBtn) {
        attachBtn.disabled = true;
        attachBtn.textContent = '⏳ 암호화 첨부 중...';
      }
      if (saveBtn) saveBtn.disabled = true;

      try {
        for (const f of files) {
          const uploadedMeta = await encryptAndUploadSingleFile(f);
          draftFiles.push(uploadedMeta);
          newlyUploadedPaths.push(uploadedMeta.path);
          renderDraftFiles();
        }
      } catch (err) {
        alert('인쇄물 첨부 오류: ' + (err.message || err));
      } finally {
        uploadingNow = false;
        if (attachBtn) {
          attachBtn.disabled = false;
          attachBtn.textContent = '📎 면담 인쇄물 첨부';
        }
        if (saveBtn) saveBtn.disabled = false;
      }
    }

    renderDraftFiles();

    backdrop.querySelector('#c-ed-attach-btn')?.addEventListener('click', () => {
      if (!uploadingNow) fileInput?.click();
    });

    fileInput?.addEventListener('change', e => {
      handleDraftFilesUpload(e.target.files);
      e.target.value = '';
    });

    if (dropzone && filesBar) {
      ['dragenter', 'dragover'].forEach(ev => {
        dropzone.addEventListener(ev, e => {
          e.preventDefault();
          e.stopPropagation();
          filesBar.classList.add('drag-over');
        });
      });
      ['dragleave', 'drop'].forEach(ev => {
        dropzone.addEventListener(ev, e => {
          e.preventDefault();
          e.stopPropagation();
          filesBar.classList.remove('drag-over');
        });
      });
      dropzone.addEventListener('drop', e => {
        if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
          handleDraftFilesUpload(e.dataTransfer.files);
        }
      });
    }

    const handleCancel = async () => {
      if (uploadingNow) return;
      if (newlyUploadedPaths.length > 0) {
        await removeStoragePathsQuietly(newlyUploadedPaths);
      }
      backdrop.remove();
    };

    backdrop.querySelector('#c-ed-close-x')?.addEventListener('click', handleCancel);
    backdrop.querySelector('#c-ed-cancel')?.addEventListener('click', handleCancel);

    saveBtn?.addEventListener('click', async () => {
      if (uploadingNow || !sessionKey || !recordsByMember) return;

      const dateVal = backdrop.querySelector('#c-ed-date').value || getTodayDateStr();
      const cleanHtml = sanitizeRichHtml(editor.innerHTML);
      const plainTxt = (editor.textContent || '').trim();

      if (!plainTxt && draftFiles.length === 0) {
        alert('면담 내용을 입력하거나 인쇄물을 첨부해 주세요.');
        editor.focus();
        return;
      }

      saveBtn.disabled = true;
      saveBtn.textContent = '암호화 저장 중...';

      const summaryTitle = extractSummaryTitleFromHtml(cleanHtml);
      const nowIso = new Date().toISOString();

      if (!Array.isArray(recordsByMember[memberName])) {
        recordsByMember[memberName] = [];
      }

      let targetId = '';
      if (isEdit) {
        targetId = existingRecord.id;
        const idx = recordsByMember[memberName].findIndex(r => r.id === existingRecord.id);
        if (idx !== -1) {
          recordsByMember[memberName][idx] = {
            ...recordsByMember[memberName][idx],
            date: dateVal,
            summaryTitle,
            html: cleanHtml || '<div class="c-fmt-body"><br></div>',
            files: draftFiles,
            updatedAt: nowIso
          };
        }
      } else {
        targetId = 'rec_' + Date.now() + '_' + randomHex(4);
        recordsByMember[memberName].unshift({
          id: targetId,
          date: dateVal,
          summaryTitle,
          html: cleanHtml || '<div class="c-fmt-body"><br></div>',
          files: draftFiles,
          createdAt: nowIso,
          updatedAt: nowIso
        });
      }

      expandedRecordIds.add(targetId);
      await persistEncryptedVault();
      if (removedExistingPaths.length > 0) {
        await removeStoragePathsQuietly(removedExistingPaths);
      }

      backdrop.remove();
      const root = document.getElementById('counseling-root');
      if (root) renderUnlockedView(root);
    });
  }

  // =========================================================================
  // 비밀번호 변경 모달
  // =========================================================================
  function openChangePasswordModal() {
    if (!sessionKey || !recordsByMember) return;
    resetIdleTimer();
    closeAllCounselingModals();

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
    backdrop.querySelector('#pw-modal-close')?.addEventListener('click', () => backdrop.remove());
    backdrop.querySelector('#pw-modal-cancel')?.addEventListener('click', () => backdrop.remove());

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
        backdrop.remove();
        alert('✅ 비밀번호가 변경되었으며 모든 면담 기록과 첨부 인쇄물 키가 새 암호키로 보호됩니다.');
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
    if (sessionKey && recordsByMember) {
      renderUnlockedView(root);
    } else {
      renderLockScreen(root);
    }
  }

  Object.defineProperty(window, 'initCounselingModule', { value: initCounselingModule, writable: false, configurable: false });
  Object.defineProperty(window, 'renderCounselingTab', { value: renderCounselingTab, writable: false, configurable: false });
  Object.defineProperty(window, 'lockCounselingTab', { value: lockCounselingTab, writable: false, configurable: false });
  Object.defineProperty(window, 'verifyAdminPasscode', { value: verifyAdminPasscode, writable: false, configurable: false });
})();

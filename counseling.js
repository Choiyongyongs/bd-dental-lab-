/**
 * =========================================================================
 * BD Dental Lab - 직원별 면담 기록 관리 · 인라인 이미지 · 펜/도형 드로잉 & 통합 보안 모듈 (counseling.js)
 * [보안 및 프라이버시 설계]
 * 1. 비밀번호 평문/단순 해시는 소스코드·HTML·DB·스토리지 어디에도 존재하지 않음 (0건).
 * 2. Web Crypto API 기반 PBKDF2-HMAC-SHA-512 (1,000,000회 연산) + AES-256-GCM 인증 암호화.
 * 3. 잠금 해제 직후 기본 화면에서는 어떤 직원도 선택되어 있지 않으며(건수/표시점 비노출),
 *    면담 중 옆 직원이 화면을 보더라도 타 직원의 면담 기록이 절대 노출되지 않음.
 * 4. 3단계 서식(제목 / 소제목 / 내용), 입력창 내부 이미지 즉시 표시, 빈 그림판 삽입,
 *    펜·형광펜·직선·화살표·사각형·원·지우개 드로잉 및 파일별 256-bit AES-GCM 암호화 첨부 지원.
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
  let recordsByMember = null;     // { '세진': [ { id, date, summaryTitle, html, files, boards, createdAt, updatedAt } ], ... }
  let selectedMember = null;      // 잠금 해제 직후 반드시 null
  let expandedRecordIds = new Set();
  let activeObjectUrls = [];
  let decryptedImageUrlCache = new Map(); // attId -> objectURL (세션 중에만 유지, 잠금 시 즉시 전체 revoke)

  let failedAttempts = 0;
  let lockoutUntil = 0;
  let idleTimer = null;
  let initialized = false;
  let latestEncryptedEnvelope = null;

  // =========================================================================
  // 유틸리티 & HTML 새니타이저 (3단계 텍스트 서식 + 인라인 이미지/그림판 플레이스홀더 허용)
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

  const ALLOWED_TAGS = new Set(['DIV', 'P', 'B', 'STRONG', 'U', 'MARK', 'UL', 'LI', 'BR', 'SPAN']);
  const ALLOWED_CLASSES = new Set(['c-fmt-h1', 'c-fmt-h2', 'c-fmt-body', 'c-fmt-highlight', 'c-inline-board']);

  // 에디터 DOM에서 저장용 순수 HTML 추출 (인라인 캔버스 UI 내부 요소를 깔끔한 플레이스홀더로 직렬화)
  function serializeEditorHtml(editorEl) {
    const clone = editorEl.cloneNode(true);
    clone.querySelectorAll('.c-inline-board').forEach(boardEl => {
      const bId = boardEl.getAttribute('data-board-id') || '';
      const aId = boardEl.getAttribute('data-att-id') || '';
      const sz = boardEl.getAttribute('data-size') || 'lg';
      const placeholder = document.createElement('div');
      placeholder.className = 'c-inline-board';
      placeholder.setAttribute('data-board-id', bId);
      if (aId) placeholder.setAttribute('data-att-id', aId);
      placeholder.setAttribute('data-size', sz);
      boardEl.replaceWith(placeholder);
    });
    return sanitizeRichHtml(clone.innerHTML);
  }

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
      if (tag === 'DIV' && node.classList.contains('c-inline-board')) {
        const bId = (node.getAttribute('data-board-id') || '').replace(/[^a-zA-Z0-9_-]/g, '');
        const aId = (node.getAttribute('data-att-id') || '').replace(/[^a-zA-Z0-9_-]/g, '');
        const szRaw = node.getAttribute('data-size') || 'lg';
        const sz = ['sm', 'md', 'lg'].includes(szRaw) ? szRaw : 'lg';
        if (!bId) return null;
        const boardPlaceholder = document.createElement('div');
        boardPlaceholder.className = 'c-inline-board';
        boardPlaceholder.setAttribute('data-board-id', bId);
        if (aId) boardPlaceholder.setAttribute('data-att-id', aId);
        boardPlaceholder.setAttribute('data-size', sz);
        return boardPlaceholder;
      }

      let forcedClass = '';
      if (tag === 'H1') { tag = 'DIV'; forcedClass = 'c-fmt-h1'; }
      else if (tag === 'H2' || tag === 'H3') { tag = 'DIV'; forcedClass = 'c-fmt-h2'; }

      if (!ALLOWED_TAGS.has(tag)) {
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
          if (ALLOWED_CLASSES.has(c) && c !== 'c-inline-board' && !clsList.includes(c)) clsList.push(c);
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
    if (firstLine) return firstLine.slice(0, 60);
    if (doc.querySelector('.c-inline-board')) return '이미지 · 드로잉 면담 기록';
    return '면담 기록';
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

  function clearDecryptedImageCache() {
    decryptedImageUrlCache.forEach(url => {
      try { URL.revokeObjectURL(url); } catch (e) {}
    });
    decryptedImageUrlCache.clear();
  }

  // =========================================================================
  // 벡터 펜 · 도형 렌더링 엔진 (정규화 0~1 좌표 -> 어떤 크기/해상도에서도 선명하게 복원)
  // =========================================================================
  function renderStrokesOnCanvas(canvas, strokes, liveStroke) {
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const cssW = Math.max(1, Math.round(rect.width || canvas.clientWidth || 600));
    const cssH = Math.max(1, Math.round(rect.height || canvas.clientHeight || 340));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const targetW = Math.round(cssW * dpr);
    const targetH = Math.round(cssH * dpr);

    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, targetW, targetH);

    const all = Array.isArray(strokes) ? [...strokes] : [];
    if (liveStroke) all.push(liveStroke);
    if (all.length === 0) return;

    // 기준 폭 800px 대비 선 굵기 비례 스케일링
    const scaleFactor = targetW / 800;

    all.forEach(st => {
      if (!st || !Array.isArray(st.pts) || st.pts.length === 0) return;
      drawSingleStroke(ctx, st, targetW, targetH, scaleFactor);
    });
  }

  function drawSingleStroke(ctx, st, w, h, scaleFactor) {
    const pts = st.pts;
    const baseWidth = Math.max(1.5, (Number(st.width) || 3.5) * scaleFactor);
    const tool = st.tool || 'pen';

    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    if (tool === 'eraser') {
      ctx.globalCompositeOperation = 'destination-out';
      ctx.strokeStyle = 'rgba(0,0,0,1)';
      ctx.lineWidth = baseWidth * 5.0;
      traceSmoothFreehand(ctx, pts, w, h);
      ctx.stroke();
      ctx.restore();
      return;
    }

    ctx.globalCompositeOperation = 'source-over';
    ctx.strokeStyle = st.color || '#ef4444';
    ctx.fillStyle = st.color || '#ef4444';

    if (tool === 'highlighter') {
      ctx.globalAlpha = 0.34;
      ctx.lineWidth = baseWidth * 3.8;
      traceSmoothFreehand(ctx, pts, w, h);
      ctx.stroke();
    } else if (tool === 'pen') {
      ctx.lineWidth = baseWidth;
      traceSmoothFreehand(ctx, pts, w, h);
      ctx.stroke();
    } else if (tool === 'line' && pts.length >= 2) {
      const p0 = pts[0];
      const p1 = pts[pts.length - 1];
      ctx.lineWidth = baseWidth;
      ctx.beginPath();
      ctx.moveTo(p0[0] * w, p0[1] * h);
      ctx.lineTo(p1[0] * w, p1[1] * h);
      ctx.stroke();
    } else if (tool === 'arrow' && pts.length >= 2) {
      const p0 = pts[0];
      const p1 = pts[pts.length - 1];
      const x0 = p0[0] * w, y0 = p0[1] * h;
      const x1 = p1[0] * w, y1 = p1[1] * h;
      const angle = Math.atan2(y1 - y0, x1 - x0);
      const headLen = Math.max(12 * scaleFactor, baseWidth * 3.8);

      ctx.lineWidth = baseWidth;
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x1 - headLen * Math.cos(angle - Math.PI / 6), y1 - headLen * Math.sin(angle - Math.PI / 6));
      ctx.lineTo(x1 - headLen * Math.cos(angle + Math.PI / 6), y1 - headLen * Math.sin(angle + Math.PI / 6));
      ctx.closePath();
      ctx.fill();
    } else if (tool === 'rect' && pts.length >= 2) {
      const p0 = pts[0];
      const p1 = pts[pts.length - 1];
      const x = Math.min(p0[0], p1[0]) * w;
      const y = Math.min(p0[1], p1[1]) * h;
      const rw = Math.abs(p1[0] - p0[0]) * w;
      const rh = Math.abs(p1[1] - p0[1]) * h;
      ctx.lineWidth = baseWidth;
      ctx.strokeRect(x, y, rw, rh);
    } else if (tool === 'circle' && pts.length >= 2) {
      const p0 = pts[0];
      const p1 = pts[pts.length - 1];
      const cx = ((p0[0] + p1[0]) / 2) * w;
      const cy = ((p0[1] + p1[1]) / 2) * h;
      const rx = Math.max(1, (Math.abs(p1[0] - p0[0]) / 2) * w);
      const ry = Math.max(1, (Math.abs(p1[1] - p0[1]) / 2) * h);
      ctx.lineWidth = baseWidth;
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      ctx.stroke();
    }

    ctx.restore();
  }

  function traceSmoothFreehand(ctx, pts, w, h) {
    ctx.beginPath();
    if (pts.length === 1) {
      const x = pts[0][0] * w;
      const y = pts[0][1] * h;
      ctx.moveTo(x, y);
      ctx.lineTo(x + 0.1, y + 0.1);
      return;
    }
    ctx.moveTo(pts[0][0] * w, pts[0][1] * h);
    for (let i = 1; i < pts.length - 1; i++) {
      const cx = pts[i][0] * w;
      const cy = pts[i][1] * h;
      const nx = ((pts[i][0] + pts[i + 1][0]) / 2) * w;
      const ny = ((pts[i][1] + pts[i + 1][1]) / 2) * h;
      ctx.quadraticCurveTo(cx, cy, nx, ny);
    }
    const last = pts[pts.length - 1];
    ctx.lineTo(last[0] * w, last[1] * h);
  }

  // 배경 이미지 + 드로잉 스트로크를 하나의 고해상도 이미지 Blob으로 합성 (확대 미리보기/다운로드용)
  async function compositeBoardToBlob(bgImgEl, strokes) {
    const w = bgImgEl ? (bgImgEl.naturalWidth || 1200) : 1200;
    const h = bgImgEl ? (bgImgEl.naturalHeight || 640) : 640;

    const out = document.createElement('canvas');
    out.width = w;
    out.height = h;
    const outCtx = out.getContext('2d');
    outCtx.fillStyle = '#ffffff';
    outCtx.fillRect(0, 0, w, h);
    if (bgImgEl) {
      outCtx.drawImage(bgImgEl, 0, 0, w, h);
    }

    // 지우개가 배경 이미지를 지우지 않도록 별도 투명 레이어에 스트로크를 그린 뒤 합성
    if (Array.isArray(strokes) && strokes.length > 0) {
      const strokeLayer = document.createElement('canvas');
      strokeLayer.width = w;
      strokeLayer.height = h;
      const sCtx = strokeLayer.getContext('2d');
      const scaleFactor = w / 800;
      strokes.forEach(st => drawSingleStroke(sCtx, st, w, h, scaleFactor));
      outCtx.drawImage(strokeLayer, 0, 0);
    }

    return new Promise(resolve => {
      out.toBlob(blob => resolve(blob), 'image/png');
    });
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
              boards: (r.boards && typeof r.boards === 'object') ? r.boards : {},
              createdAt: r.createdAt || new Date().toISOString(),
              updatedAt: r.updatedAt || new Date().toISOString()
            };
          });
      });
      return map;
    }

    if (parsed && (parsed.notes || parsed.files)) {
      const notes = parsed.notes || {};
      const files = parsed.files || {};
      COUNSEL_MEMBERS.forEach(m => {
        const memoTxt = typeof notes[m] === 'string' ? notes[m].trim() : '';
        const attList = Array.isArray(files[m]) ? files[m].filter(f => f && f.id && f.path && f.fek && f.iv) : [];
        if (memoTxt || attList.length > 0) {
          const html = memoTxt ? plainTextToRichHtml(memoTxt) : '<div class="c-fmt-body">첨부 파일 기록</div>';
          map[m].push({
            id: 'rec_mig_' + Date.now() + '_' + randomHex(3),
            date: getTodayDateStr(),
            summaryTitle: extractSummaryTitleFromHtml(html),
            html,
            files: attList,
            boards: {},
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
  // 첨부 파일 암호화 업로드 / 복호화 로더
  // =========================================================================
  async function optimizeImageIfNeeded(file) {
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
          const baseName = (file.name || 'image').replace(/\.[^.]+$/, '');
          resolve({ buffer: buf, mime: 'image/jpeg', name: `${baseName}.jpg` });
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

    const prepared = await optimizeImageIfNeeded(file);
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

    const attId = 'att_' + Date.now() + '_' + randomHex(4);
    // 방금 업로드한 이미지는 재다운로드 없이 즉시 화면에 띄울 수 있도록 세션 캐시에 등록
    if ((prepared.mime || '').startsWith('image/')) {
      const localObjUrl = URL.createObjectURL(new Blob([prepared.buffer], { type: prepared.mime }));
      decryptedImageUrlCache.set(attId, localObjUrl);
    }

    return {
      id: attId,
      name: file.name || prepared.name || '첨부파일',
      mime: prepared.mime || 'application/octet-stream',
      size: prepared.buffer.byteLength,
      date: getTodayDateStr(),
      path: storagePath,
      fek: bytesToB64(rawFek),
      iv: bytesToB64(fileIv)
    };
  }

  async function decryptFileToBlob(fileMeta) {
    const client = getSupabaseStorageClient();
    if (!client) throw new Error('클라우드 저장소 연결을 확인할 수 없습니다.');

    let encBuf = null;
    const { data: blobData, error } = await client.storage
      .from(STORAGE_BUCKET)
      .download(fileMeta.path);

    if (!error && blobData) {
      encBuf = await blobData.arrayBuffer();
    } else {
      const { data: pub } = client.storage.from(STORAGE_BUCKET).getPublicUrl(fileMeta.path);
      if (!pub || !pub.publicUrl) {
        throw new Error((error && error.message) || '파일을 내려받을 수 없습니다.');
      }
      const resp = await fetch(pub.publicUrl);
      if (!resp.ok) throw new Error('파일 다운로드 실패');
      encBuf = await resp.arrayBuffer();
    }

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
    return new Blob([plainBuf], { type: mime });
  }

  async function getDecryptedImageObjectUrl(fileMeta) {
    if (!fileMeta || !fileMeta.id) return '';
    if (decryptedImageUrlCache.has(fileMeta.id)) {
      return decryptedImageUrlCache.get(fileMeta.id);
    }
    const blob = await decryptFileToBlob(fileMeta);
    const url = URL.createObjectURL(blob);
    decryptedImageUrlCache.set(fileMeta.id, url);
    return url;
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

    try {
      const plainBlob = await decryptFileToBlob(fileMeta);
      const mime = fileMeta.mime || 'application/octet-stream';

      if (mime.startsWith('image/') || mime === 'application/pdf' || /\.pdf$/i.test(fileMeta.name)) {
        const previewBlob = (mime === 'application/pdf' || /\.pdf$/i.test(fileMeta.name))
          ? new Blob([await plainBlob.arrayBuffer()], { type: 'application/pdf' })
          : plainBlob;
        openAttachmentPreviewModal(fileMeta.name, fileMeta.size, previewBlob);
      } else {
        triggerBlobDownload(plainBlob, fileMeta.name);
      }
    } catch (err) {
      console.error('[Counseling] File decrypt error:', err);
      alert('첨부 파일 복호화 중 오류가 발생했습니다: ' + (err.message || err));
    }
  }

  function triggerBlobDownload(blob, fileName) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName || '첨부파일';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => {
      try { URL.revokeObjectURL(url); } catch (e) {}
    }, 5000);
  }

  function openAttachmentPreviewModal(titleName, byteSize, blob) {
    const objUrl = URL.createObjectURL(blob);
    activeObjectUrls.push(objUrl);

    const isPdf = blob.type === 'application/pdf';
    const contentHtml = isPdf
      ? `<iframe src="${objUrl}" style="width:100%; height:100%; border:none; border-radius:8px; background:#ffffff;" title="파일 미리보기"></iframe>`
      : `<img src="${objUrl}" alt="${escapeHtml(titleName)}" style="max-width:100%; height:auto; border-radius:8px; box-shadow:0 8px 25px rgba(0,0,0,0.4); background:#ffffff;" />`;

    const backdrop = document.createElement('div');
    backdrop.className = 'counsel-modal-backdrop counsel-preview-backdrop';
    backdrop.style.zIndex = '1750';
    backdrop.innerHTML = `
      <div class="counsel-preview-box">
        <div class="counsel-preview-header">
          <div style="display:flex; align-items:center; gap:10px; min-width:0;">
            <span style="font-size:16px;">${isPdf ? '📄' : '🖼️'}</span>
            <strong style="font-size:14.5px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(titleName)}</strong>
            ${byteSize ? `<span style="font-size:12px; color:#94a3b8;">(${formatFileSize(byteSize)})</span>` : ''}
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
    backdrop.querySelector('.c-prev-dl')?.addEventListener('click', () => triggerBlobDownload(blob, titleName));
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
    selectedMember = null;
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
    clearDecryptedImageCache();
    const container = document.getElementById('counseling-root');
    if (container) {
      renderLockScreen(container);
    }
  }

  // =========================================================================
  // 읽기 전용 뷰의 인라인 이미지 + 드로잉 보드 복원 (저장된 면담 열람용)
  // =========================================================================
  function hydrateReadOnlyBoards(containerEl, rec) {
    const boardsMap = (rec && rec.boards) || {};
    const filesList = (rec && Array.isArray(rec.files)) ? rec.files : [];

    containerEl.querySelectorAll('.c-inline-board').forEach(async boardEl => {
      const bId = boardEl.getAttribute('data-board-id') || '';
      const aId = boardEl.getAttribute('data-att-id') || (boardsMap[bId] && boardsMap[bId].attId) || '';
      const bData = boardsMap[bId] || { strokes: [] };
      const strokes = Array.isArray(bData.strokes) ? bData.strokes : [];

      boardEl.setAttribute('contenteditable', 'false');
      boardEl.innerHTML = '';

      const stage = document.createElement('div');
      stage.className = 'c-board-stage';
      stage.style.cursor = 'zoom-in';
      stage.title = '클릭하여 크게 보기 / 다운로드';

      const canvas = document.createElement('canvas');
      canvas.className = 'c-board-stroke-canvas';
      let bgImgEl = null;

      if (aId) {
        const meta = filesList.find(f => f.id === aId);
        if (meta) {
          const img = document.createElement('img');
          img.className = 'c-board-bg-img';
          img.alt = meta.name || '첨부 이미지';
          bgImgEl = img;
          stage.appendChild(img);
          stage.appendChild(canvas);
          boardEl.appendChild(stage);

          try {
            const url = await getDecryptedImageObjectUrl(meta);
            if (!boardEl.isConnected) return;
            img.onload = () => {
              renderStrokesOnCanvas(canvas, strokes, null);
            };
            img.src = url;
          } catch (e) {
            stage.innerHTML = `<div style="padding:18px; color:#dc2626; font-size:12.5px;">이미지를 불러올 수 없습니다.</div>`;
          }
        } else {
          boardEl.remove();
          return;
        }
      } else {
        const blank = document.createElement('div');
        blank.className = 'c-board-blank-bg';
        stage.appendChild(blank);
        stage.appendChild(canvas);
        boardEl.appendChild(stage);
        requestAnimationFrame(() => renderStrokesOnCanvas(canvas, strokes, null));
      }

      stage.addEventListener('click', async () => {
        const blob = await compositeBoardToBlob(bgImgEl, strokes);
        if (blob) {
          openAttachmentPreviewModal(`${rec.date}_면담드로잉.png`, blob.size, blob);
        }
      });
    });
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
        selectedMember = null; // 첫 화면은 항상 아무도 선택 안 된 상태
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
  // UI 2: 잠금 해제 화면 (초기 미선택 -> 직원 클릭 시 기록 목록 + 새 면담 등록)
  // =========================================================================
  function renderUnlockedView(root) {
    if (!sessionKey || !recordsByMember) {
      renderLockScreen(root);
      return;
    }

    resetIdleTimer();

    const memberTabsHtml = COUNSEL_MEMBERS.map(name => {
      const isActive = name === selectedMember;
      return `
        <button type="button" class="counsel-member-btn ${isActive ? 'active' : ''}" data-counsel-member="${escapeHtml(name)}">
          <span>${escapeHtml(name)}</span>
        </button>
      `;
    }).join('');

    let bodySectionHtml = '';
    let sortedMemberRecords = [];

    if (!selectedMember) {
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
      sortedMemberRecords = [...(recordsByMember[selectedMember] || [])].sort((a, b) => {
        const dCmp = String(b.date || '').localeCompare(String(a.date || ''));
        if (dCmp !== 0) return dCmp;
        return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
      });

      const recordsListHtml = sortedMemberRecords.length === 0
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
            ${sortedMemberRecords.map(rec => {
              const isExpanded = expandedRecordIds.has(rec.id);
              const files = Array.isArray(rec.files) ? rec.files : [];
              const filesHtml = files.length > 0
                ? `
                  <div class="counsel-files-bar">
                    <span style="font-size:12px; font-weight:800; color:#475569; margin-right:4px;">📎 첨부 파일:</span>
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
                <div class="counsel-entry-card" data-entry-card="${escapeHtml(rec.id)}">
                  <div class="counsel-entry-header" data-toggle-entry="${escapeHtml(rec.id)}">
                    <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap; min-width:0;">
                      <span style="font-size:12px; color:#64748b; font-weight:900; width:14px;">${isExpanded ? '▼' : '▶'}</span>
                      <span style="background:#0f172a; color:#ffffff; font-size:12.5px; font-weight:800; padding:4px 10px; border-radius:7px;">📅 ${escapeHtml(rec.date)}</span>
                      <strong style="font-size:15px; color:#0f172a;">${escapeHtml(rec.summaryTitle || '면담 기록')}</strong>
                      ${files.length > 0 ? `<span style="font-size:12px; font-weight:800; color:#1d4ed8; background:#eff6ff; border:1px solid #bfdbfe; padding:2px 8px; border-radius:999px;">📎 파일 ${files.length}개</span>` : ''}
                    </div>
                    <div style="display:flex; align-items:center; gap:6px;">
                      <button type="button" data-edit-entry="${escapeHtml(rec.id)}" style="padding:5px 11px; font-size:12px; font-weight:700;">✏️ 수정</button>
                      <button type="button" class="btn-danger" data-del-entry="${escapeHtml(rec.id)}" style="padding:5px 11px; font-size:12px; font-weight:700;">🗑️ 삭제</button>
                    </div>
                  </div>
                  ${isExpanded ? `
                    <div class="counsel-entry-body">
                      <div class="counsel-rich-content" data-rich-body="${escapeHtml(rec.id)}">${rec.html}</div>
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
            <span style="font-size:12.5px; font-weight:800; color:#2563eb; background:#eff6ff; border:1px solid #bfdbfe; padding:3px 10px; border-radius:999px;">총 ${sortedMemberRecords.length}건</span>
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
          <input type="file" id="counsel-import-json-input" accept=".json,application/json" style="display:none;" />
          <button type="button" id="btn-counsel-import-json" style="font-weight:700; background:#eff6ff; color:#1d4ed8; border-color:#bfdbfe;" title="정리된 노션 면담 JSON 파일을 불러와 AES-256-GCM 암호화 후 일괄 저장">📥 데이터 가져오기</button>
          <button type="button" id="btn-counsel-change-pw" style="font-weight:700;">🔑 비밀번호 변경</button>
          <button type="button" id="btn-counsel-lock" style="background:#0f172a; color:#ffffff; border-color:#020617; font-weight:800;">🔒 잠금</button>
        </div>
      </div>

      <div class="counsel-member-tabs">
        ${memberTabsHtml}
      </div>

      ${bodySectionHtml}
    `;

    // 펼쳐진 기록 내부의 인라인 이미지 + 펜/도형 드로잉 복원
    if (selectedMember && sortedMemberRecords.length > 0) {
      sortedMemberRecords.forEach(rec => {
        if (expandedRecordIds.has(rec.id)) {
          const richBody = root.querySelector(`[data-rich-body="${rec.id}"]`);
          if (richBody) hydrateReadOnlyBoards(richBody, rec);
        }
      });
    }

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

    const importFileInput = root.querySelector('#counsel-import-json-input');
    root.querySelector('#btn-counsel-import-json')?.addEventListener('click', () => {
      importFileInput?.click();
    });
    importFileInput?.addEventListener('change', async e => {
      const file = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!file) return;
      await handleImportCounselingJson(file, root);
    });

    root.querySelector('#btn-counsel-change-pw')?.addEventListener('click', () => openChangePasswordModal());
    root.querySelector('#btn-counsel-lock')?.addEventListener('click', () => lockCounselingTab());
  }

  // dataUrl -> File 변환 헬퍼
  function dataUrlToFile(dataUrl, fileName, fallbackMime) {
    const parts = String(dataUrl || '').split(',');
    if (parts.length < 2) throw new Error('잘못된 이미지 데이터입니다.');
    const mimeMatch = parts[0].match(/data:([^;]+);base64/i);
    const mime = (mimeMatch && mimeMatch[1]) || fallbackMime || 'image/png';
    const bytes = b64ToBytes(parts[1]);
    return new File([bytes], fileName || 'image.png', { type: mime });
  }

  // 기존 HTML에서 노션 이미지 안내 문구 제거
  function stripNotionImagePlaceholderNote(htmlStr) {
    return String(htmlStr || '').replace(
      /<div class="c-fmt-body"><strong>\[참고\]<\/strong>\s*노션 원본에 업무 보고서 이미지 \d+장이 첨부되어 있습니다\.[^<]*<\/div>/g,
      ''
    );
  }

  // 외부 JSON(예: 노션 추출본 + embeddedImages) 일괄 암호화 가져오기 (중복 ID 자동 병합/이미지 상단 삽입)
  async function handleImportCounselingJson(file, root) {
    if (!sessionKey || !recordsByMember) return;
    resetIdleTimer();

    const nameAlias = {
      '박세진': '세진', '세진': '세진',
      '양소영': '소영', '소영': '소영',
      '최이슬': '이슬', '이슬': '이슬',
      '정서영': '서영', '서영': '서영',
      '김찬유': '찬유', '찬유': '찬유'
    };

    const importBtn = root.querySelector('#btn-counsel-import-json');
    const origBtnText = importBtn ? importBtn.textContent : '';

    try {
      const rawText = await file.text();
      const parsed = JSON.parse(rawText);
      const srcMap = parsed && parsed.recordsByMember && typeof parsed.recordsByMember === 'object'
        ? parsed.recordsByMember
        : null;

      if (!srcMap) {
        alert('올바른 면담 가져오기 JSON 형식이 아닙니다.');
        return;
      }

      // 전체 업로드 대상 이미지 수 계산 (진행률 표시용)
      let totalImagesToUpload = 0;
      Object.keys(srcMap).forEach(rawMember => {
        const member = nameAlias[String(rawMember || '').trim()] || String(rawMember || '').trim();
        if (!COUNSEL_MEMBERS.includes(member) || !Array.isArray(srcMap[rawMember])) return;
        const existingList = Array.isArray(recordsByMember[member]) ? recordsByMember[member] : [];
        srcMap[rawMember].forEach(item => {
          if (!item || !Array.isArray(item.embeddedImages) || item.embeddedImages.length === 0) return;
          const existing = existingList.find(r => r.id === item.id);
          if (!existing || !Array.isArray(existing.files) || existing.files.length === 0) {
            totalImagesToUpload += item.embeddedImages.length;
          }
        });
      });

      let uploadedImgCount = 0;
      let addedCount = 0;
      let updatedImgCount = 0;
      let skippedCount = 0;

      if (importBtn) {
        importBtn.disabled = true;
        importBtn.textContent = totalImagesToUpload > 0
          ? `⏳ 이미지 암호화 업로드 (0/${totalImagesToUpload})...`
          : '⏳ 데이터 암호화 중...';
      }

      const uploadEmbeddedList = async (embeddedImages) => {
        const newFiles = [];
        const newBoards = {};
        const boardHtmlParts = [];

        for (const emb of embeddedImages) {
          if (!emb || !emb.dataUrl) continue;
          const imgFile = dataUrlToFile(emb.dataUrl, emb.name || 'image.png', emb.mime || 'image/png');
          const uploadedMeta = await encryptAndUploadSingleFile(imgFile);
          newFiles.push(uploadedMeta);

          const boardId = 'brd_' + Date.now() + '_' + randomHex(3);
          newBoards[boardId] = {
            id: boardId,
            attId: uploadedMeta.id,
            size: 'lg',
            strokes: []
          };
          boardHtmlParts.push(
            `<div class="c-inline-board" data-board-id="${boardId}" data-att-id="${uploadedMeta.id}" data-size="lg"></div>`
          );

          uploadedImgCount++;
          if (importBtn && totalImagesToUpload > 0) {
            importBtn.textContent = `⏳ 이미지 암호화 업로드 (${uploadedImgCount}/${totalImagesToUpload})...`;
          }
        }

        return { newFiles, newBoards, topBoardsHtml: boardHtmlParts.join('') };
      };

      for (const rawMember of Object.keys(srcMap)) {
        const member = nameAlias[String(rawMember || '').trim()] || String(rawMember || '').trim();
        if (!COUNSEL_MEMBERS.includes(member) || !Array.isArray(srcMap[rawMember])) continue;
        if (!Array.isArray(recordsByMember[member])) recordsByMember[member] = [];

        for (const item of srcMap[rawMember]) {
          if (!item || typeof item !== 'object') continue;
          const recId = String(item.id || `imp_${Date.now()}_${randomHex(4)}`);
          const existing = recordsByMember[member].find(r => r.id === recId);
          const embeddedList = Array.isArray(item.embeddedImages) ? item.embeddedImages : [];

          if (existing) {
            // 이미 등록된 기록에 이미지가 아직 없고 JSON에 이미지가 포함되어 있으면 최상단에 이미지 추가 (중복 생성 방지)
            const hasFilesAlready = Array.isArray(existing.files) && existing.files.length > 0;
            if (!hasFilesAlready && embeddedList.length > 0) {
              const { newFiles, newBoards, topBoardsHtml } = await uploadEmbeddedList(embeddedList);
              const cleanedOldHtml = stripNotionImagePlaceholderNote(existing.html || '');
              existing.html = sanitizeRichHtml(topBoardsHtml + cleanedOldHtml);
              existing.files = newFiles;
              existing.boards = { ...(existing.boards || {}), ...newBoards };
              existing.updatedAt = new Date().toISOString();
              updatedImgCount++;
            } else {
              skippedCount++;
            }
            continue;
          }

          let cleanHtml = sanitizeRichHtml(stripNotionImagePlaceholderNote(item.html || ''));
          let recFiles = Array.isArray(item.files) ? item.files.filter(f => f && f.id && f.path && f.fek && f.iv) : [];
          let recBoards = (item.boards && typeof item.boards === 'object') ? { ...item.boards } : {};

          if (embeddedList.length > 0) {
            const { newFiles, newBoards, topBoardsHtml } = await uploadEmbeddedList(embeddedList);
            recFiles = [...newFiles, ...recFiles];
            recBoards = { ...recBoards, ...newBoards };
            cleanHtml = sanitizeRichHtml(topBoardsHtml + cleanHtml);
          }

          recordsByMember[member].push({
            id: recId,
            date: String(item.date || getTodayDateStr()),
            summaryTitle: String(item.summaryTitle || extractSummaryTitleFromHtml(cleanHtml)),
            html: cleanHtml || '<div class="c-fmt-body"><br></div>',
            files: recFiles,
            boards: recBoards,
            createdAt: item.createdAt || new Date().toISOString(),
            updatedAt: item.updatedAt || new Date().toISOString()
          });
          addedCount++;
        }
      }

      if (addedCount === 0 && updatedImgCount === 0) {
        alert(`추가하거나 업데이트할 새로운 면담 기록이 없습니다.\n(이미 등록된 중복 건: ${skippedCount}건)`);
        return;
      }

      if (importBtn) importBtn.textContent = '🔐 최종 암호화 저장 중...';
      await persistEncryptedVault();
      expandedRecordIds.clear();
      renderUnlockedView(root);

      const parts = [];
      if (addedCount > 0) parts.push(`신규 등록 ${addedCount}건`);
      if (updatedImgCount > 0) parts.push(`기존 기록에 상단 이미지 추가 ${updatedImgCount}건`);
      if (uploadedImgCount > 0) parts.push(`암호화 이미지 ${uploadedImgCount}장`);
      if (skippedCount > 0) parts.push(`중복 건너뜀 ${skippedCount}건`);

      alert(
        `✅ 노션 면담 데이터 가져오기 완료!\n(${parts.join(' · ')})\n\n보안을 위해 PC에 남아있는 가져오기 JSON 파일은 삭제해 주세요.`
      );
    } catch (err) {
      console.error('[Counseling] JSON import error:', err);
      alert('가져오기 처리 중 오류가 발생했습니다: ' + (err.message || err));
    } finally {
      if (importBtn && importBtn.isConnected) {
        importBtn.disabled = false;
        importBtn.textContent = origBtnText || '📥 데이터 가져오기';
      }
    }
  }

  // =========================================================================
  // UI 3: 새 면담 등록 / 수정 대형 모달 (3단계 글씨 + 본문 이미지 표시 + 펜/도형 그리기)
  // =========================================================================
  function getTopBlocksInSelection(editor) {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return [];
    const range = sel.getRangeAt(0);
    if (!editor.contains(range.commonAncestorContainer)) return [];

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
      if (child.classList && child.classList.contains('c-inline-board')) return;
      if (sel.containsNode(child, true)) {
        blocks.push(child);
      }
    });

    if (blocks.length === 0) {
      let cur = range.startContainer;
      while (cur && cur !== editor && cur.parentNode !== editor) {
        cur = cur.parentNode;
      }
      if (cur && cur !== editor && !(cur.classList && cur.classList.contains('c-inline-board'))) {
        blocks.push(cur);
      }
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
    const draftBoards = isEdit && existingRecord.boards
      ? JSON.parse(JSON.stringify(existingRecord.boards))
      : {};
    const newlyUploadedPaths = [];
    const removedExistingPaths = [];
    let uploadingNow = false;

    // 현재 펜/도형 그리기 도구 상태
    const drawState = {
      tool: 'pen',       // 'pen' | 'highlighter' | 'arrow' | 'line' | 'rect' | 'circle' | 'eraser'
      color: '#ef4444',
      width: 4
    };

    const initialHtml = isEdit
      ? existingRecord.html
      : '<div class="c-fmt-h1"><br></div>';

    const backdrop = document.createElement('div');
    backdrop.className = 'counsel-modal-backdrop';
    backdrop.innerHTML = `
      <div class="counsel-editor-modal-box" id="counsel-editor-dropzone">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px;">
          <h3 style="margin:0; font-size:20px; color:#0f172a;">
            ${isEdit ? `✏️ ${escapeHtml(memberName)} 면담 수정` : `➕ ${escapeHtml(memberName)} 새 면담 등록`}
          </h3>
          <button type="button" id="c-ed-close-x" style="border:none; background:transparent; font-size:20px; cursor:pointer; color:#64748b;">✕</button>
        </div>

        <div style="display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:10px; margin-bottom:12px;">
          <div style="display:flex; align-items:center; gap:8px;">
            <label for="c-ed-date" style="font-size:13.5px; font-weight:800; color:#334155;">📅 면담 일자</label>
            <input type="date" id="c-ed-date" value="${escapeHtml(isEdit ? existingRecord.date : getTodayDateStr())}" style="padding:7px 11px; border:1.5px solid #cbd5e1; border-radius:8px; font-size:13.5px; font-weight:700;" />
          </div>
          <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
            <input type="file" id="c-ed-file-input" multiple accept=".pdf,.jpg,.jpeg,.png,.webp,.hwp,.hwpx,.doc,.docx,.xls,.xlsx,image/*,application/pdf" style="display:none;" />
            <button type="button" id="c-ed-attach-btn" style="padding:7px 13px; font-size:13px; font-weight:800; background:#eff6ff; color:#1d4ed8; border:1px solid #bfdbfe; border-radius:8px; cursor:pointer;" title="이미지는 입력창 내부에 바로 띄워지며, PDF·문서는 하단에 첨부됩니다">
              📎 파일 첨부
            </button>
            <button type="button" id="c-ed-add-sketch-btn" style="padding:7px 13px; font-size:13px; font-weight:800; background:#f0fdf4; color:#15803d; border:1px solid #86efac; border-radius:8px; cursor:pointer;" title="입력창 내부에 펜과 도형을 자유롭게 그릴 수 있는 빈 그림판을 넣습니다">
              🎨 빈 그림판 넣기
            </button>
            <button type="button" id="c-ed-template-btn" style="padding:7px 12px; font-size:12.5px; font-weight:700; border-radius:8px; cursor:pointer;">
              📋 3단계 기본양식
            </button>
          </div>
        </div>

        <div class="counsel-editor-wrap">
          <!-- 1줄: 텍스트 3단계 서식 바 -->
          <div class="counsel-fmt-toolbar">
            <span style="font-size:11.5px; font-weight:800; color:#64748b; margin-right:2px;">글씨:</span>
            <button type="button" class="counsel-fmt-btn fmt-lvl-1 active" data-tier="c-fmt-h1" title="큰 제목 (21px · 아주 굵게)">제목</button>
            <button type="button" class="counsel-fmt-btn fmt-lvl-2" data-tier="c-fmt-h2" title="중간 소제목 (16.5px · 굵게)">소제목</button>
            <button type="button" class="counsel-fmt-btn fmt-lvl-3" data-tier="c-fmt-body" title="일반 본문 내용 (14.5px · 보통)">내용</button>
            <span style="width:1px; height:18px; background:#cbd5e1; margin:0 4px;"></span>
            <button type="button" class="counsel-fmt-btn" id="c-fmt-bold" title="선택한 글자 굵게 (Ctrl+B)"><strong>B</strong> 굵게</button>
            <button type="button" class="counsel-fmt-btn" id="c-fmt-mark" title="선택한 글자 형광펜 강조">🖍️ 글자강조</button>
            <button type="button" class="counsel-fmt-btn" id="c-fmt-list" title="글머리 기호 목록">• 목록</button>
          </div>

          <!-- 2줄: 이미지 · 그림판 위 펜 & 도형 그리기 도구 바 -->
          <div class="counsel-draw-toolbar">
            <span style="font-size:11.5px; font-weight:800; color:#475569; margin-right:2px;">이미지·그림판 펜/도형:</span>
            <button type="button" class="counsel-fmt-btn active-draw" data-draw-tool="pen">🖊️ 펜</button>
            <button type="button" class="counsel-fmt-btn" data-draw-tool="highlighter">🖍️ 형광펜</button>
            <button type="button" class="counsel-fmt-btn" data-draw-tool="arrow">➡️ 화살표</button>
            <button type="button" class="counsel-fmt-btn" data-draw-tool="line">📏 직선</button>
            <button type="button" class="counsel-fmt-btn" data-draw-tool="rect">⬜ 사각형</button>
            <button type="button" class="counsel-fmt-btn" data-draw-tool="circle">⭕ 원</button>
            <button type="button" class="counsel-fmt-btn" data-draw-tool="eraser" title="그린 선만 지우며 원본 이미지는 지워지지 않습니다">🧽 지우개</button>

            <span style="width:1px; height:18px; background:#cbd5e1; margin:0 4px;"></span>
            <div style="display:inline-flex; align-items:center; gap:6px;">
              <button type="button" class="counsel-color-dot active" data-draw-color="#ef4444" style="background:#ef4444;" title="빨강"></button>
              <button type="button" class="counsel-color-dot" data-draw-color="#2563eb" style="background:#2563eb;" title="파랑"></button>
              <button type="button" class="counsel-color-dot" data-draw-color="#0f172a" style="background:#0f172a;" title="검정"></button>
              <button type="button" class="counsel-color-dot" data-draw-color="#16a34a" style="background:#16a34a;" title="초록"></button>
              <button type="button" class="counsel-color-dot" data-draw-color="#f59e0b" style="background:#f59e0b;" title="주황"></button>
            </div>

            <span style="width:1px; height:18px; background:#cbd5e1; margin:0 4px;"></span>
            <select id="c-draw-width-sel" style="padding:4px 8px; border-radius:6px; border:1px solid #cbd5e1; font-size:12px; font-weight:700; background:#ffffff;">
              <option value="2">얇게</option>
              <option value="4" selected>보통</option>
              <option value="7">굵게</option>
            </select>
          </div>

          <div
            id="c-ed-rich"
            class="counsel-rich-editor"
            contenteditable="true"
            spellcheck="false"
            data-placeholder="면담 내용을 입력하세요. [📎 파일 첨부]나 Ctrl+V로 이미지를 넣으면 이 창 안에 바로 띄워지며, 그 위에 펜과 도형으로 바로 그릴 수 있습니다."
          ></div>
        </div>

        <!-- 첨부 파일 목록 -->
        <div class="counsel-files-bar" id="c-ed-files-bar"></div>

        <div class="modal-footer" style="margin-top:16px;">
          <button type="button" id="c-ed-cancel">취소</button>
          <button type="button" class="btn-primary" id="c-ed-save" style="background:#2563eb; border-color:#1d4ed8; font-weight:800; padding:10px 24px; font-size:14px;">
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

    // -----------------------------------------------------------------------
    // 인라인 이미지 / 빈 그림판 보드 마운트 및 펜·도형 그리기 바인딩
    // -----------------------------------------------------------------------
    function mountEditableBoardElement(boardEl) {
      const boardId = boardEl.getAttribute('data-board-id');
      if (!boardId) return;
      const attId = boardEl.getAttribute('data-att-id') || '';
      const curSize = boardEl.getAttribute('data-size') || 'lg';

      if (!draftBoards[boardId]) {
        draftBoards[boardId] = { id: boardId, attId, size: curSize, strokes: [] };
      }
      const bObj = draftBoards[boardId];
      if (!Array.isArray(bObj.strokes)) bObj.strokes = [];

      boardEl.setAttribute('contenteditable', 'false');
      boardEl.setAttribute('data-size', bObj.size || curSize);
      boardEl.innerHTML = '';

      const topbar = document.createElement('div');
      topbar.className = 'c-board-topbar';
      const titleText = attId
        ? `🖼️ ${(draftFiles.find(f => f.id === attId)?.name) || '본문 이미지'} (위에서 바로 펜·도형 그리기 가능)`
        : '🎨 그림판 (위에서 바로 펜·도형 그리기 가능)';

      topbar.innerHTML = `
        <span style="font-weight:700; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(titleText)}</span>
        <div style="display:flex; align-items:center; gap:5px; flex-wrap:wrap;">
          <button type="button" class="c-board-mini-btn" data-b-size="lg">크게</button>
          <button type="button" class="c-board-mini-btn" data-b-size="md">중간</button>
          <button type="button" class="c-board-mini-btn" data-b-size="sm">작게</button>
          <button type="button" class="c-board-mini-btn" data-b-act="undo">↩ 되돌리기</button>
          <button type="button" class="c-board-mini-btn" data-b-act="clear">🧹 그림지우기</button>
          <button type="button" class="c-board-mini-btn danger" data-b-act="remove">✕ 본문에서 제거</button>
        </div>
      `;

      const stage = document.createElement('div');
      stage.className = 'c-board-stage';

      const canvas = document.createElement('canvas');
      canvas.className = 'c-board-stroke-canvas';

      if (attId) {
        const meta = draftFiles.find(f => f.id === attId);
        const img = document.createElement('img');
        img.className = 'c-board-bg-img';
        img.alt = (meta && meta.name) || '이미지';
        stage.appendChild(img);
        stage.appendChild(canvas);
        if (meta) {
          getDecryptedImageObjectUrl(meta)
            .then(url => {
              if (!boardEl.isConnected) return;
              img.onload = () => renderStrokesOnCanvas(canvas, bObj.strokes, null);
              img.src = url;
            })
            .catch(() => {
              stage.innerHTML = '<div style="padding:20px; color:#dc2626; font-size:13px;">이미지를 복호화할 수 없습니다.</div>';
            });
        }
      } else {
        const blank = document.createElement('div');
        blank.className = 'c-board-blank-bg';
        stage.appendChild(blank);
        stage.appendChild(canvas);
      }

      boardEl.appendChild(topbar);
      boardEl.appendChild(stage);

      requestAnimationFrame(() => renderStrokesOnCanvas(canvas, bObj.strokes, null));

      // 크기 조절 / 되돌리기 / 지우기 / 제거 버튼
      topbar.querySelectorAll('[data-b-size]').forEach(sBtn => {
        sBtn.addEventListener('mousedown', e => e.preventDefault());
        sBtn.addEventListener('click', e => {
          e.stopPropagation();
          const sz = sBtn.getAttribute('data-b-size') || 'lg';
          bObj.size = sz;
          boardEl.setAttribute('data-size', sz);
          requestAnimationFrame(() => renderStrokesOnCanvas(canvas, bObj.strokes, null));
        });
      });

      topbar.querySelector('[data-b-act="undo"]')?.addEventListener('click', e => {
        e.stopPropagation();
        if (bObj.strokes.length > 0) {
          bObj.strokes.pop();
          renderStrokesOnCanvas(canvas, bObj.strokes, null);
        }
      });

      topbar.querySelector('[data-b-act="clear"]')?.addEventListener('click', e => {
        e.stopPropagation();
        if (bObj.strokes.length === 0) return;
        if (!confirm('이 이미지/그림판 위에 그린 선과 도형을 모두 지우시겠습니까? (원본 이미지는 유지됩니다)')) return;
        bObj.strokes = [];
        renderStrokesOnCanvas(canvas, bObj.strokes, null);
      });

      topbar.querySelector('[data-b-act="remove"]')?.addEventListener('click', e => {
        e.stopPropagation();
        delete draftBoards[boardId];
        boardEl.remove();
        renderDraftFiles();
      });

      // 포인터(마우스 / 펜 / 터치) 드로잉 인터랙션
      let drawingStroke = null;

      function getNormalizedPt(ev) {
        const r = canvas.getBoundingClientRect();
        const nx = Math.max(0, Math.min(1, (ev.clientX - r.left) / Math.max(1, r.width)));
        const ny = Math.max(0, Math.min(1, (ev.clientY - r.top) / Math.max(1, r.height)));
        return [Math.round(nx * 10000) / 10000, Math.round(ny * 10000) / 10000];
      }

      canvas.addEventListener('pointerdown', e => {
        if (e.button !== 0 && e.pointerType === 'mouse') return;
        e.preventDefault();
        e.stopPropagation();
        try { canvas.setPointerCapture(e.pointerId); } catch (_) {}

        const p0 = getNormalizedPt(e);
        drawingStroke = {
          tool: drawState.tool,
          color: drawState.color,
          width: drawState.width,
          pts: [p0]
        };
        renderStrokesOnCanvas(canvas, bObj.strokes, drawingStroke);
      });

      canvas.addEventListener('pointermove', e => {
        if (!drawingStroke) return;
        e.preventDefault();
        e.stopPropagation();
        const pt = getNormalizedPt(e);

        if (['line', 'arrow', 'rect', 'circle'].includes(drawingStroke.tool)) {
          drawingStroke.pts = [drawingStroke.pts[0], pt];
        } else {
          const prev = drawingStroke.pts[drawingStroke.pts.length - 1];
          const dx = pt[0] - prev[0];
          const dy = pt[1] - prev[1];
          if (dx * dx + dy * dy >= 0.000004) {
            drawingStroke.pts.push(pt);
          }
        }
        renderStrokesOnCanvas(canvas, bObj.strokes, drawingStroke);
      });

      const finishStroke = e => {
        if (!drawingStroke) return;
        e.preventDefault();
        e.stopPropagation();
        try { canvas.releasePointerCapture(e.pointerId); } catch (_) {}
        bObj.strokes.push(drawingStroke);
        drawingStroke = null;
        renderStrokesOnCanvas(canvas, bObj.strokes, null);
      };

      canvas.addEventListener('pointerup', finishStroke);
      canvas.addEventListener('pointercancel', finishStroke);
    }

    function insertInlineBoardIntoEditor(attId) {
      const boardId = 'brd_' + Date.now() + '_' + randomHex(3);
      draftBoards[boardId] = {
        id: boardId,
        attId: attId || '',
        size: 'lg',
        strokes: []
      };

      const boardEl = document.createElement('div');
      boardEl.className = 'c-inline-board';
      boardEl.setAttribute('data-board-id', boardId);
      if (attId) boardEl.setAttribute('data-att-id', attId);
      boardEl.setAttribute('data-size', 'lg');

      const trailingLine = document.createElement('div');
      trailingLine.className = 'c-fmt-body';
      trailingLine.innerHTML = '<br>';

      // 현재 커서 블록 바로 뒤에 삽입 (커서가 에디터 밖이면 맨 아래에 삽입)
      const blocks = getTopBlocksInSelection(editor);
      const anchorBlk = blocks.length > 0 ? blocks[blocks.length - 1] : null;
      if (anchorBlk && anchorBlk.parentNode === editor) {
        anchorBlk.insertAdjacentElement('afterend', boardEl);
        boardEl.insertAdjacentElement('afterend', trailingLine);
      } else {
        editor.appendChild(boardEl);
        editor.appendChild(trailingLine);
      }

      mountEditableBoardElement(boardEl);
      renderDraftFiles();
      boardEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }

    // 기존 저장된 인라인 보드 복원
    editor.querySelectorAll('.c-inline-board').forEach(el => mountEditableBoardElement(el));

    // -----------------------------------------------------------------------
    // 텍스트 서식 & 펜/도형 그리기 툴바 이벤트
    // -----------------------------------------------------------------------
    const syncToolbarActiveTier = () => {
      const activeTier = detectActiveEditorTier(editor);
      backdrop.querySelectorAll('[data-tier]').forEach(btn => {
        btn.classList.toggle('active', btn.getAttribute('data-tier') === activeTier);
      });
    };

    setTimeout(() => {
      editor.focus();
      const first = editor.firstElementChild;
      if (first && !isEdit && !first.classList.contains('c-inline-board')) {
        const r = document.createRange();
        r.setStart(first, 0);
        r.collapse(true);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(r);
      }
      syncToolbarActiveTier();
    }, 40);

    backdrop.querySelectorAll('.counsel-fmt-btn, .counsel-color-dot').forEach(btn => {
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

    backdrop.querySelectorAll('[data-draw-tool]').forEach(btn => {
      btn.addEventListener('click', () => {
        const t = btn.getAttribute('data-draw-tool') || 'pen';
        drawState.tool = t;
        backdrop.querySelectorAll('[data-draw-tool]').forEach(b => {
          b.classList.toggle('active-draw', b.getAttribute('data-draw-tool') === t);
        });
      });
    });

    backdrop.querySelectorAll('[data-draw-color]').forEach(dot => {
      dot.addEventListener('click', () => {
        const col = dot.getAttribute('data-draw-color') || '#ef4444';
        drawState.color = col;
        // 지우개 상태에서 색상을 고르면 자연스럽게 펜으로 복귀
        if (drawState.tool === 'eraser') {
          drawState.tool = 'pen';
          backdrop.querySelectorAll('[data-draw-tool]').forEach(b => {
            b.classList.toggle('active-draw', b.getAttribute('data-draw-tool') === 'pen');
          });
        }
        backdrop.querySelectorAll('[data-draw-color]').forEach(d => {
          d.classList.toggle('active', d.getAttribute('data-draw-color') === col);
        });
      });
    });

    backdrop.querySelector('#c-draw-width-sel')?.addEventListener('change', e => {
      drawState.width = Number(e.target.value) || 4;
    });

    backdrop.querySelector('#c-ed-add-sketch-btn')?.addEventListener('click', () => {
      insertInlineBoardIntoEditor('');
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

    backdrop.querySelector('#c-ed-template-btn')?.addEventListener('click', () => {
      const tpl = [
        `<div class="c-fmt-h1">${escapeHtml(memberName)} 정기 면담</div>`,
        '<div class="c-fmt-h2">1. 업무 현황 및 주요 이야기</div>',
        '<div class="c-fmt-body">내용을 입력하세요.</div>',
        '<div class="c-fmt-h2">2. 건의사항 및 향후 계획</div>',
        '<div class="c-fmt-body">내용을 입력하세요.</div>',
        '<div class="c-fmt-h2">3. 필요조치</div>',
        '<div class="c-fmt-body">내용을 입력하세요.</div>'
      ].join('');
      const hasAnyBoard = !!editor.querySelector('.c-inline-board');
      const currentText = (editor.textContent || '').trim();
      if (!currentText && !hasAnyBoard) {
        editor.innerHTML = tpl;
      } else {
        editor.insertAdjacentHTML('beforeend', '<div class="c-fmt-body"><br></div>' + tpl);
      }
      editor.focus();
      syncToolbarActiveTier();
    });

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

    // Ctrl+V 클립보드 이미지 붙여넣기 시 즉시 암호화 업로드 & 본문 내부 표시!
    editor.addEventListener('paste', e => {
      const items = Array.from((e.clipboardData && e.clipboardData.items) || []);
      const imgFiles = items
        .filter(it => it.kind === 'file' && (it.type || '').startsWith('image/'))
        .map(it => it.getAsFile())
        .filter(Boolean);

      if (imgFiles.length > 0) {
        e.preventDefault();
        handleDraftFilesUpload(imgFiles);
        return;
      }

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

    // -----------------------------------------------------------------------
    // 첨부 파일 목록 렌더링 & 파일 첨부(이미지 본문 자동 삽입)
    // -----------------------------------------------------------------------
    function renderDraftFiles() {
      if (!filesBar) return;
      if (draftFiles.length === 0) {
        filesBar.innerHTML = `
          <span style="font-size:12px; color:#64748b;">
            📎 상단 <strong>[📎 파일 첨부]</strong>를 누르거나 파일을 이 창에 끌어다 놓으세요. (이미지는 입력창 안에 바로 띄워지며, PDF·문서는 여기에 첨부됩니다)
          </span>
        `;
        return;
      }

      const inlineAttIds = new Set(
        Array.from(editor.querySelectorAll('.c-inline-board'))
          .map(el => el.getAttribute('data-att-id'))
          .filter(Boolean)
      );

      filesBar.innerHTML = draftFiles.map(f => {
        const isPdf = f.mime === 'application/pdf' || /\.pdf$/i.test(f.name);
        const isImg = (f.mime || '').startsWith('image/');
        const icon = isPdf ? '📄' : (isImg ? '🖼️' : '📎');
        const canReinsert = isImg && !inlineAttIds.has(f.id);
        return `
          <div class="counsel-file-chip" data-draft-open="${escapeHtml(f.id)}" title="클릭하여 미리보기">
            <span>${icon}</span>
            <span>${escapeHtml(f.name)}</span>
            <span style="font-size:11px; color:#64748b;">(${formatFileSize(f.size)})</span>
            ${canReinsert ? `<button type="button" class="c-board-mini-btn" data-draft-embed="${escapeHtml(f.id)}" style="margin-left:2px;">+ 본문에 띄우기</button>` : ''}
            <button type="button" class="counsel-file-del" data-draft-del="${escapeHtml(f.id)}" title="첨부 파일 삭제">✕</button>
          </div>
        `;
      }).join('');

      filesBar.querySelectorAll('[data-draft-open]').forEach(chip => {
        chip.addEventListener('click', e => {
          if (e.target.closest('[data-draft-del]') || e.target.closest('[data-draft-embed]')) return;
          const id = chip.getAttribute('data-draft-open');
          const att = draftFiles.find(x => x.id === id);
          if (att) openOrDownloadEncryptedFile(att);
        });
      });

      filesBar.querySelectorAll('[data-draft-embed]').forEach(emBtn => {
        emBtn.addEventListener('click', e => {
          e.stopPropagation();
          const id = emBtn.getAttribute('data-draft-embed');
          if (id) insertInlineBoardIntoEditor(id);
        });
      });

      filesBar.querySelectorAll('[data-draft-del]').forEach(del => {
        del.addEventListener('click', e => {
          e.stopPropagation();
          const id = del.getAttribute('data-draft-del');
          const idx = draftFiles.findIndex(x => x.id === id);
          if (idx === -1) return;
          const [removed] = draftFiles.splice(idx, 1);

          // 본문에 삽입되어 있던 해당 이미지 보드도 함께 정리
          editor.querySelectorAll(`.c-inline-board[data-att-id="${id}"]`).forEach(el => {
            const bId = el.getAttribute('data-board-id');
            if (bId) delete draftBoards[bId];
            el.remove();
          });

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
        attachBtn.textContent = '⏳ 파일 첨부 중...';
      }
      if (saveBtn) saveBtn.disabled = true;

      try {
        for (const f of files) {
          const uploadedMeta = await encryptAndUploadSingleFile(f);
          draftFiles.push(uploadedMeta);
          newlyUploadedPaths.push(uploadedMeta.path);

          // 이미지 파일은 즉시 입력창 본문 내부에 띄워서 바로 보며 펜/도형을 그릴 수 있게 처리!
          if ((uploadedMeta.mime || '').startsWith('image/')) {
            insertInlineBoardIntoEditor(uploadedMeta.id);
          } else {
            renderDraftFiles();
          }
        }
      } catch (err) {
        alert('파일 첨부 오류: ' + (err.message || err));
      } finally {
        uploadingNow = false;
        if (attachBtn) {
          attachBtn.disabled = false;
          attachBtn.textContent = '📎 파일 첨부';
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
      const cleanHtml = serializeEditorHtml(editor);

      // 실제 본문에 남아있는 보드 데이터만 깔끔하게 보존
      const activeBoards = {};
      const tmpDoc = new DOMParser().parseFromString(`<div>${cleanHtml}</div>`, 'text/html');
      const boardNodes = tmpDoc.querySelectorAll('.c-inline-board');
      boardNodes.forEach(node => {
        const bId = node.getAttribute('data-board-id');
        if (bId && draftBoards[bId]) {
          activeBoards[bId] = {
            ...draftBoards[bId],
            size: node.getAttribute('data-size') || draftBoards[bId].size || 'lg'
          };
        }
      });

      const plainTxt = (tmpDoc.body.textContent || '').trim();
      if (!plainTxt && boardNodes.length === 0 && draftFiles.length === 0) {
        alert('면담 내용을 입력하거나 파일을 첨부해 주세요.');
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
            boards: activeBoards,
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
          boards: activeBoards,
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
        alert('✅ 비밀번호가 변경되었으며 모든 면담 기록과 첨부 파일 키가 새 암호키로 보호됩니다.');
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

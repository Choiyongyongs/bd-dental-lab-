/**
 * =========================================================================
 * BD Dental Lab - Supabase 단일 클라우드 DB & 실시간 동기화 모듈 (supabase-db.js)
 * =========================================================================
 * 컨펌 시스템과 동일한 Supabase 프로젝트(uflijnnhbuhhqdqrkcxs)를 공유하며,
 * `public.calendar_store` 테이블에 근무표/연차/연장/맞바꿈/설정/재료/장비 데이터를
 * 저장하고 Realtime으로 모든 접속자와 실시간 공유합니다.
 */

window.SUPABASE_CONFIG = {
  url: 'https://uflijnnhbuhhqdqrkcxs.supabase.co',
  anonKey: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InVmbGlqbm5oYnVoaHFkcXJrY3hzIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODk1MzE0ODAsImV4cCI6MjEwNTEwNzQ4MH0.B3JerfCuGPnqs1HmDeuuUfekz4Gf3Q66xSyXMYzVPUY'
};

window.supabaseClient = null;
window.isSupabaseReady = false;

(function () {
  const TABLE_NAME = 'calendar_store';
  const keyListeners = new Map(); // key -> Set<callback(value, meta)>
  const localWriteTimestamps = new Map(); // key -> last write ts
  let realtimeChannel = null;
  let initialLoadDone = false;

  function ensureClient() {
    if (window.supabaseClient) return window.supabaseClient;
    if (typeof window.supabase === 'undefined' || !window.supabase.createClient) {
      console.warn('[SupabaseDB] Supabase JS SDK not loaded.');
      return null;
    }
    try {
      window.supabaseClient = window.supabase.createClient(
        window.SUPABASE_CONFIG.url,
        window.SUPABASE_CONFIG.anonKey,
        {
          auth: { persistSession: false, autoRefreshToken: false }
        }
      );
      return window.supabaseClient;
    } catch (err) {
      console.error('[SupabaseDB] Failed to create client:', err);
      return null;
    }
  }

  function setStatus(status, text) {
    if (typeof updateCloudStatusBadge === 'function') {
      updateCloudStatusBadge(status, text);
    }
  }

  function notifyKey(key, value, fromRealtime = false) {
    const callbacks = keyListeners.get(key);
    if (!callbacks) return;
    callbacks.forEach(cb => {
      try {
        cb(value, { fromRealtime, key });
      } catch (e) {
        console.error(`[SupabaseDB] Listener error for ${key}:`, e);
      }
    });
  }

  // 특정 키 구독 등록
  function subscribeKey(key, callback) {
    if (!keyListeners.has(key)) {
      keyListeners.set(key, new Set());
    }
    keyListeners.get(key).add(callback);
    return () => {
      const set = keyListeners.get(key);
      if (set) set.delete(callback);
    };
  }

  // 단일 키 저장 (upsert)
  async function setDoc(key, value) {
    const client = ensureClient();
    if (!client) return { ok: false, error: 'Client unavailable' };
    try {
      localWriteTimestamps.set(key, Date.now());
      const cleanVal = JSON.parse(JSON.stringify(value === undefined ? null : value));
      const { error } = await client
        .from(TABLE_NAME)
        .upsert(
          {
            key: String(key),
            value: cleanVal,
            updated_at: new Date().toISOString()
          },
          { onConflict: 'key' }
        );
      if (error) {
        console.error(`[SupabaseDB] setDoc(${key}) error:`, error);
        if (error.code === '42P01' || (error.message && error.message.includes('calendar_store'))) {
          setStatus('error', 'DB 테이블 생성 필요');
        }
        return { ok: false, error };
      }
      window.isSupabaseReady = true;
      setStatus('connected', 'Supabase 연결됨');
      return { ok: true };
    } catch (err) {
      console.error(`[SupabaseDB] setDoc(${key}) exception:`, err);
      return { ok: false, error: err };
    }
  }

  // 단일 키 조회
  async function getDoc(key) {
    const client = ensureClient();
    if (!client) return null;
    try {
      const { data, error } = await client
        .from(TABLE_NAME)
        .select('value, updated_at')
        .eq('key', String(key))
        .maybeSingle();
      if (error) {
        console.warn(`[SupabaseDB] getDoc(${key}) error:`, error);
        return null;
      }
      return data ? data.value : null;
    } catch (err) {
      console.warn(`[SupabaseDB] getDoc(${key}) exception:`, err);
      return null;
    }
  }

  // 전체 키 일괄 로드 + Realtime 구독 시작
  async function initAndSyncAll() {
    const client = ensureClient();
    if (!client) {
      setStatus('error', 'DB 연결 안됨');
      return false;
    }

    setStatus('disconnected', 'Supabase 연결 확인 중...');

    try {
      const { data, error } = await client.from(TABLE_NAME).select('key, value, updated_at');
      if (error) {
        console.error('[SupabaseDB] Initial load error:', error);
        window.isSupabaseReady = false;
        if (error.code === '42P01' || (error.message && error.message.includes('calendar_store'))) {
          setStatus('error', 'SQL 테이블 생성 필요');
        } else {
          setStatus('error', 'DB 연결 안됨');
        }
        return false;
      }

      window.isSupabaseReady = true;
      setStatus('connected', 'Supabase 연결됨');

      const map = new Map();
      (data || []).forEach(row => {
        map.set(row.key, row.value);
      });

      // 등록된 모든 리스너에 초기값 전달 (클라우드에 없으면 null 전달)
      keyListeners.forEach((_, key) => {
        if (map.has(key)) {
          notifyKey(key, map.get(key), false);
        } else {
          notifyKey(key, null, false);
        }
      });

      initialLoadDone = true;
      setupRealtimeSubscription(client);
      return true;
    } catch (err) {
      console.error('[SupabaseDB] initAndSyncAll exception:', err);
      window.isSupabaseReady = false;
      setStatus('error', 'DB 연결 안됨');
      return false;
    }
  }

  function setupRealtimeSubscription(client) {
    if (realtimeChannel) {
      try { client.removeChannel(realtimeChannel); } catch (_) {}
      realtimeChannel = null;
    }

    realtimeChannel = client
      .channel('bd-calendar-store-realtime')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: TABLE_NAME },
        payload => {
          const row = payload.new;
          if (!row || !row.key) return;
          const lastWrite = localWriteTimestamps.get(row.key) || 0;
          // 방금 본인이 쓴 에코 이벤트는 800ms 이내 무시 (입력 중 커서 튐 방지)
          if (Date.now() - lastWrite < 800) return;
          notifyKey(row.key, row.value, true);
        }
      )
      .subscribe(status => {
        if (status === 'SUBSCRIBED') {
          window.isSupabaseReady = true;
          setStatus('connected', 'Supabase 연결됨');
        }
      });
  }

  // 기존 Firebase Firestore 데이터를 전부 읽어 Supabase calendar_store로 안전 복사
  async function migrateFromFirebaseToSupabase() {
    const client = ensureClient();
    if (!client) {
      alert('Supabase 클라이언트가 아직 준비되지 않았습니다.');
      return;
    }

    if (typeof firebase === 'undefined' || !window.FIREBASE_CONFIG) {
      alert('기존 Firebase 설정(firebase-config.js)을 찾을 수 없습니다.');
      return;
    }

    if (!confirm(
      '기존 Firebase에 저장된 모든 데이터(근무표 조설정, 연차, 연장근무, 맞바꿈, 재료 목록/발주/통계, 장비 캘리브레이션)를 Supabase로 복사합니다.\n\n' +
      '※ 기존 컨펌 시스템 데이터는 전혀 건드리지 않습니다.\n계속하시겠습니까?'
    )) {
      return;
    }

    try {
      const fbApp = (firebase.apps && firebase.apps.length)
        ? firebase.app()
        : firebase.initializeApp(window.FIREBASE_CONFIG);
      const fbDb = fbApp.firestore();

      const copied = [];

      // 1. leaves
      const leavesSnap = await fbDb.collection('leaves').get();
      if (!leavesSnap.empty) {
        const list = [];
        leavesSnap.forEach(doc => list.push({ id: doc.id, ...doc.data() }));
        list.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
        const res = await setDoc('leaves', list);
        if (!res.ok) throw new Error('Supabase calendar_store 테이블이 아직 생성되지 않았습니다. 먼저 SQL Editor에서 SQL을 실행해주세요.');
        localStorage.setItem('duty_leaves_list', JSON.stringify(list));
        copied.push(`연차 ${list.length}건`);
      }

      // 2. overtimes
      const otSnap = await fbDb.collection('overtimes').get();
      if (!otSnap.empty) {
        const list = [];
        otSnap.forEach(doc => list.push({ id: doc.id, ...doc.data() }));
        list.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
        await setDoc('overtimes', list);
        localStorage.setItem('duty_overtime_list', JSON.stringify(list));
        copied.push(`연장근무 ${list.length}건`);
      }

      // 3. swaps
      const swapsSnap = await fbDb.collection('swaps').get();
      if (!swapsSnap.empty) {
        const list = [];
        swapsSnap.forEach(doc => list.push({ id: doc.id, ...doc.data() }));
        list.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
        await setDoc('swaps', list);
        localStorage.setItem('duty_swaps_list', JSON.stringify(list));
        copied.push(`근무 맞바꿈 ${list.length}건`);
      }

      // 4. config/group_settings
      const groupDoc = await fbDb.collection('config').doc('group_settings').get();
      if (groupDoc.exists && groupDoc.data()) {
        await setDoc('config_group_settings', groupDoc.data());
        copied.push('조 배정/직원 설정');
      }

      // 5. config/leave_grants
      const grantDoc = await fbDb.collection('config').doc('leave_grants').get();
      if (grantDoc.exists && grantDoc.data()) {
        await setDoc('config_leave_grants', grantDoc.data());
        copied.push('연차 부여/입사일 설정');
      }

      // 6. materials/*
      const matDocs = [
        { fbDoc: 'current_orders', key: 'materials_current_orders', label: '이번 주 재료 발주' },
        { fbDoc: 'custom_master', key: 'materials_custom_master', label: '자주 주문하는 재료' },
        { fbDoc: 'saved_history', key: 'materials_saved_history', label: '입고 확인 체크 내역' },
        { fbDoc: 'order_stats_log', key: 'materials_order_stats_log', label: '재료 누적 통계' }
      ];
      for (const m of matDocs) {
        const snap = await fbDb.collection('materials').doc(m.fbDoc).get();
        if (snap.exists && snap.data()) {
          await setDoc(m.key, snap.data());
          copied.push(m.label);
        }
      }

      // 7. equipment/calibration_data
      const equipDoc = await fbDb.collection('equipment').doc('calibration_data').get();
      if (equipDoc.exists && equipDoc.data()) {
        await setDoc('equipment_calibration_data', equipDoc.data());
        copied.push('장비 캘리브레이션 기록');
      }

      // 최신 Supabase 데이터로 전체 화면 다시 동기화
      await initAndSyncAll();

      if (copied.length === 0) {
        alert('Firebase에서 옮길 데이터가 없거나 이미 비어 있습니다.');
      } else {
        alert(
          '✅ Firebase → Supabase 데이터 이관이 완료되었습니다!\n\n' +
          '복사된 항목:\n• ' + copied.join('\n• ') +
          '\n\n화면을 새로고침하여 모든 탭의 데이터를 확인해주세요.'
        );
        location.reload();
      }
    } catch (err) {
      console.error('[Migration] Firebase -> Supabase error:', err);
      alert('데이터 이관 중 오류가 발생했습니다:\n' + (err.message || err));
    }
  }

  window.SupabaseDB = {
    subscribeKey,
    setDoc,
    getDoc,
    initAndSyncAll,
    migrateFromFirebaseToSupabase,
    isInitialized: () => initialLoadDone
  };
})();

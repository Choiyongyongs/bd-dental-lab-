/**
 * =========================================================================
 * BD Dental Lab - 홈 대시보드 & 좌측 세로 네비게이션 모듈 (home.js)
 * 1. 좌측 세로 사이드바 (홈 / 인사 / 업무 대분류 토글, 접기/펼치기, 모바일 드로어)
 * 2. 홈 상단: 공지사항 (중요 고정, 전체/기공실/치과 태그, 등록/수정/삭제, 실시간 DB 동기화)
 * 3. 홈 중단: 오늘의 근무 현황 (근무표·맞바꿈·승인연차 엔진 100% 연동 -> 출근/연차/휴무 표시)
 * 4. 홈 하단: 기공실 · 치과 이벤트 달력 (기공실/치과/공통 일정 등록·수정·삭제·필터, 실시간 DB 동기화)
 * =========================================================================
 */

const STORAGE_KEY_HOME_NOTICES = 'bd_home_notices_v1';
const STORAGE_KEY_HOME_EVENTS = 'bd_home_lab_events_v1';
const STORAGE_KEY_SIDEBAR_COLLAPSED = 'bd_sidebar_collapsed_v1';
const STORAGE_KEY_NAV_GROUP_STATE = 'bd_nav_groups_open_v1';

let homeNotices = [];
let homeLabEvents = [];
let isSyncingHomeData = false;

// 홈 화면 내 상태 (오늘 근무 현황 기준 날짜 오프셋 & 이벤트 달력 연/월/필터)
let homeStatusDateOffset = 0; // 0 = 오늘, -1 = 어제, +1 = 내일 등
const _homeNow = new Date();
let homeCalYear = _homeNow.getFullYear();
let homeCalMonth = _homeNow.getMonth();
let homeCalCategoryFilter = 'ALL'; // 'ALL' | 'lab' | 'clinic' | 'both'
let expandedNoticeIds = new Set();
let collapsedPinnedNoticeIds = new Set();

function escapeHomeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/* =========================================================================
   1. 좌측 사이드바 네비게이션 제어 (인사 / 업무 대분류, 사이드바 접기, 모바일 드로어)
   ========================================================================= */
const TAB_META_MAP = {
  home: {
    icon: '🏠',
    title: '홈 대시보드',
    subtitle: '공지사항 · 오늘의 근무 현황 · 기공실·치과 일정',
    label: '🏠 홈',
    group: null
  },
  calendar: {
    icon: '📅',
    title: '근무표',
    subtitle: '월별 출근·휴무 일정 및 근무 맞바꿈 관리',
    label: '📅 근무표',
    group: 'hr'
  },
  leave: {
    icon: '🌴',
    title: '연차 관리',
    subtitle: '직원별 연차 신청·승인 및 잔여 현황',
    label: '🌴 연차',
    group: 'hr'
  },
  overtime: {
    icon: '⏰',
    title: '연장근무 관리',
    subtitle: '퇴근후 연장 · 휴무일 알바 · 잔여 기록 관리',
    label: '⏰ 연장',
    group: 'hr'
  },
  stats: {
    icon: '📊',
    title: '근무 통계',
    subtitle: '월별·연간 출근·당직·연차·연장 종합 집계',
    label: '📊 통계',
    group: 'hr'
  },
  counseling: {
    icon: '💬',
    title: '직원 면담',
    subtitle: '종단간 암호화 보호 직원별 면담 기록 관리',
    label: '💬 면담',
    group: 'hr'
  },
  material: {
    icon: '📦',
    title: '재료 발주 · 입고 관리',
    subtitle: '자주 주문하는 재료 발주 · 캡쳐 · 부분 입고 체크',
    label: '📦 재료',
    group: 'work'
  },
  equipment: {
    icon: '⚙️',
    title: '장비 캘리브레이션',
    subtitle: '1·2·3호기 일일 캘리브레이션 측정 및 편차 판정',
    label: '⚙️ 장비',
    group: 'work'
  },
  shade: {
    icon: '🎨',
    title: '쉐이드 포토 보정',
    subtitle: '2th 그레이카드 WB · 노출 · 3D Master 조각 비교',
    label: '🎨 보정',
    group: 'work'
  },
  confirm: {
    icon: '🦷',
    title: '보철 디자인 컨펌 시스템',
    subtitle: '치과보철물 제작 협진시스템',
    label: '🦷 컨펌',
    group: 'work'
  }
};

function initSidebarState() {
  // 1) 데스크톱 사이드바 접힘 상태 복원
  try {
    const collapsed = localStorage.getItem(STORAGE_KEY_SIDEBAR_COLLAPSED) === '1';
    document.body.classList.toggle('sidebar-collapsed', collapsed);
    updateSidebarCollapseBtnText(collapsed);
  } catch (e) {}

  // 2) 인사 / 업무 대분류 펼침 상태 복원 (기본값: 둘 다 펼침)
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY_NAV_GROUP_STATE) || '{}');
    ['hr', 'work'].forEach(groupKey => {
      const isOpen = saved[groupKey] !== false;
      setNavGroupExpanded(groupKey, isOpen, false);
    });
  } catch (e) {}

  // ESC 키로 모바일 메뉴 닫기
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && document.body.classList.contains('mobile-nav-open')) {
      closeMobileSidebar();
    }
  });
}

function updateSidebarCollapseBtnText(collapsed) {
  const btn = document.getElementById('sidebar-collapse-btn');
  if (!btn) return;
  btn.innerHTML = collapsed ? '▶' : '◀';
  btn.title = collapsed ? '사이드바 메뉴 펼치기' : '사이드바 메뉴 아이콘만 보기 (접기)';
}

function toggleDesktopSidebarCollapse() {
  const next = !document.body.classList.contains('sidebar-collapsed');
  document.body.classList.toggle('sidebar-collapsed', next);
  updateSidebarCollapseBtnText(next);
  try {
    localStorage.setItem(STORAGE_KEY_SIDEBAR_COLLAPSED, next ? '1' : '0');
  } catch (e) {}
  setTimeout(() => {
    window.dispatchEvent(new Event('resize'));
  }, 210);
}

function setNavGroupExpanded(groupKey, expanded, persist = true) {
  const trigger = document.getElementById(`nav-trigger-${groupKey}`);
  const panel = document.getElementById(`nav-group-${groupKey}`);
  if (!trigger || !panel) return;
  trigger.setAttribute('aria-expanded', expanded ? 'true' : 'false');
  panel.hidden = !expanded;

  if (persist) {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY_NAV_GROUP_STATE) || '{}');
      saved[groupKey] = !!expanded;
      localStorage.setItem(STORAGE_KEY_NAV_GROUP_STATE, JSON.stringify(saved));
    } catch (e) {}
  }
}

function toggleNavGroup(groupKey) {
  // 아이콘 접힘 상태에서는 먼저 사이드바를 펼쳐줌
  if (document.body.classList.contains('sidebar-collapsed') && window.innerWidth > 960) {
    toggleDesktopSidebarCollapse();
    setNavGroupExpanded(groupKey, true, true);
    return;
  }
  const trigger = document.getElementById(`nav-trigger-${groupKey}`);
  if (!trigger) return;
  const isExpanded = trigger.getAttribute('aria-expanded') !== 'false';
  setNavGroupExpanded(groupKey, !isExpanded, true);
}

function openMobileSidebar() {
  document.body.classList.add('mobile-nav-open');
}

function closeMobileSidebar() {
  document.body.classList.remove('mobile-nav-open');
}

function syncSidebarNavHighlight(tabId) {
  const meta = TAB_META_MAP[tabId] || TAB_META_MAP.home;

  document.querySelectorAll('.tab-btn').forEach(btn => {
    const isMatch = btn.dataset.tab === tabId;
    btn.classList.toggle('active', isMatch);
    if (isMatch) {
      btn.setAttribute('aria-current', 'page');
    } else {
      btn.removeAttribute('aria-current');
    }
  });

  ['hr', 'work'].forEach(gk => {
    const trigger = document.getElementById(`nav-trigger-${gk}`);
    if (trigger) {
      trigger.classList.toggle('has-active', meta.group === gk);
    }
  });

  // 선택한 메뉴가 속한 큰 메뉴가 접혀 있으면 자동으로 펼쳐서 현재 위치가 보이도록 처리
  if (meta.group) {
    setNavGroupExpanded(meta.group, true, true);
  }

  const mobileActiveLabel = document.getElementById('mobile-active-tab-label');
  if (mobileActiveLabel) {
    mobileActiveLabel.textContent = meta.label;
  }

  // 컨펌 스타일 공통 상단 헤더바 아이콘·제목·부제 동기화
  const pageIconEl = document.getElementById('page-header-icon');
  const pageTitleEl = document.getElementById('page-header-title');
  const pageSubEl = document.getElementById('page-header-subtitle');
  if (pageIconEl) pageIconEl.textContent = meta.icon || '🏠';
  if (pageTitleEl) pageTitleEl.textContent = meta.title || meta.label;
  if (pageSubEl) pageSubEl.textContent = meta.subtitle || '';

  closeMobileSidebar();
  updateSidebarPendingLeaveBadge();
}

function updateSidebarPendingLeaveBadge() {
  const pill = document.getElementById('nav-leave-pending-pill');
  if (!pill || typeof getStoredLeaves !== 'function') return;
  const leaves = getStoredLeaves() || [];
  const pendingCnt = leaves.filter(l => l && l.status === 'pending').length;
  if (pendingCnt > 0) {
    pill.style.display = 'inline-block';
    pill.textContent = `대기 ${pendingCnt}`;
  } else {
    pill.style.display = 'none';
  }
}

/* =========================================================================
   2. 로컬스토리지 & Supabase 실시간 동기화 (home_notices / home_lab_events)
   ========================================================================= */
function loadStoredHomeData() {
  try {
    const rawNotices = localStorage.getItem(STORAGE_KEY_HOME_NOTICES);
    if (rawNotices) {
      const parsed = JSON.parse(rawNotices);
      if (Array.isArray(parsed)) homeNotices = parsed;
    }
  } catch (e) {}

  try {
    const rawEvents = localStorage.getItem(STORAGE_KEY_HOME_EVENTS);
    if (rawEvents) {
      const parsed = JSON.parse(rawEvents);
      if (Array.isArray(parsed)) homeLabEvents = parsed;
    }
  } catch (e) {}
}

function saveStoredHomeNotices() {
  try {
    localStorage.setItem(STORAGE_KEY_HOME_NOTICES, JSON.stringify(homeNotices));
  } catch (e) {}
  if (window.SupabaseDB) {
    isSyncingHomeData = true;
    window.SupabaseDB.setDoc('home_notices', homeNotices).finally(() => {
      setTimeout(() => { isSyncingHomeData = false; }, 300);
    });
  }
}

function saveStoredHomeLabEvents() {
  try {
    localStorage.setItem(STORAGE_KEY_HOME_EVENTS, JSON.stringify(homeLabEvents));
  } catch (e) {}
  if (window.SupabaseDB) {
    isSyncingHomeData = true;
    window.SupabaseDB.setDoc('home_lab_events', homeLabEvents).finally(() => {
      setTimeout(() => { isSyncingHomeData = false; }, 300);
    });
  }
}

function setupHomeFirestoreListeners() {
  if (!window.SupabaseDB) return;

  window.SupabaseDB.subscribeKey('home_notices', data => {
    if (isSyncingHomeData) return;
    if (Array.isArray(data)) {
      homeNotices = data;
      try {
        localStorage.setItem(STORAGE_KEY_HOME_NOTICES, JSON.stringify(homeNotices));
      } catch (e) {}
      if (isHomeTabActive()) renderHomeNoticesSection();
    } else if (data === null && homeNotices.length > 0) {
      saveStoredHomeNotices();
    }
  });

  window.SupabaseDB.subscribeKey('home_lab_events', data => {
    if (isSyncingHomeData) return;
    if (Array.isArray(data)) {
      homeLabEvents = data;
      try {
        localStorage.setItem(STORAGE_KEY_HOME_EVENTS, JSON.stringify(homeLabEvents));
      } catch (e) {}
      if (isHomeTabActive()) renderHomeLabCalendar();
    } else if (data === null && homeLabEvents.length > 0) {
      saveStoredHomeLabEvents();
    }
  });
}

function isHomeTabActive() {
  const el = document.getElementById('tab-home');
  return !!(el && el.classList.contains('active'));
}

/* =========================================================================
   3. 홈 탭 전체 렌더링
   ========================================================================= */
function initHomeModule() {
  initSidebarState();
  loadStoredHomeData();
  renderHomeTab(true);
}

function renderHomeTab(resetToToday = false) {
  if (resetToToday) {
    const now = new Date();
    homeStatusDateOffset = 0;
    homeCalYear = now.getFullYear();
    homeCalMonth = now.getMonth();
  }
  updateSidebarPendingLeaveBadge();
  renderHomeNoticesSection();
  renderHomeTodayAttendance();
  renderHomeLabCalendar();
}

/* =========================================================================
   4. [상단] 공지사항 렌더링 & 등록/수정/고정/삭제
   ========================================================================= */
function getSortedHomeNotices() {
  return [...(homeNotices || [])].sort((a, b) => {
    if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
    return String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || ''));
  });
}

function formatNoticeDate(isoStr) {
  if (!isoStr) return '';
  const d = new Date(isoStr);
  if (isNaN(d.getTime())) return String(isoStr).slice(0, 10);
  return `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`;
}

function renderHomeNoticesSection() {
  const listEl = document.getElementById('home-notice-list');
  const countEl = document.getElementById('home-notice-count-badge');
  if (!listEl) return;

  const sorted = getSortedHomeNotices();
  if (countEl) {
    countEl.textContent = `${sorted.length}건`;
  }

  if (sorted.length === 0) {
    listEl.innerHTML = `
      <div class="home-notice-empty">
        📢 등록된 공지사항이 없습니다. 우측 상단의 <strong>[➕ 공지 등록]</strong> 버튼을 눌러 기공실·치과 전달사항을 작성해 보세요.
      </div>
    `;
    return;
  }

  const targetMeta = {
    all: { label: '전체', cls: 'all' },
    lab: { label: '기공실', cls: 'lab' },
    clinic: { label: '치과', cls: 'clinic' }
  };

  listEl.innerHTML = sorted.map(item => {
    const tInfo = targetMeta[item.target] || targetMeta.all;
    const hasContent = !!(item.content && String(item.content).trim());
    const isExpanded = item.pinned
      ? !collapsedPinnedNoticeIds.has(item.id)
      : expandedNoticeIds.has(item.id);
    const dateStr = formatNoticeDate(item.createdAt);
    const authorHtml = item.author
      ? `<span style="font-weight: 700; color: #475569;">${escapeHomeHtml(item.author)}</span><span>·</span>`
      : '';

    return `
      <div class="home-notice-item ${item.pinned ? 'is-pinned' : ''}">
        <div class="home-notice-top">
          <div class="home-notice-title-wrap" onclick="toggleHomeNoticeExpand('${item.id}')" title="${hasContent ? '클릭하여 내용 펼치기/접기' : ''}">
            ${item.pinned ? '<span class="notice-pin-badge">📌 고정</span>' : ''}
            <span class="notice-target-badge ${tInfo.cls}">${tInfo.label}</span>
            <span class="home-notice-title">${escapeHomeHtml(item.title)}</span>
            ${hasContent ? `<span style="font-size: 11.5px; color: #94a3b8; font-weight: 700;">${isExpanded ? '▲' : '▼ 내용보기'}</span>` : ''}
          </div>
          <div class="home-notice-meta">
            ${authorHtml}
            <span>${escapeHomeHtml(dateStr)}</span>
            <button type="button" onclick="toggleHomeNoticePin('${item.id}')" style="padding: 3px 7px; font-size: 11.5px;" title="${item.pinned ? '상단 고정 해제' : '상단에 중요 고정'}">
              ${item.pinned ? '고정해제' : '📌 고정'}
            </button>
            <button type="button" onclick="openHomeNoticeModal('${item.id}')" style="padding: 3px 7px; font-size: 11.5px;">수정</button>
            <button type="button" class="btn-danger" onclick="deleteHomeNotice('${item.id}')" style="padding: 3px 7px; font-size: 11.5px;">삭제</button>
          </div>
        </div>
        ${hasContent && isExpanded ? `<div class="home-notice-body">${escapeHomeHtml(item.content)}</div>` : ''}
      </div>
    `;
  }).join('');
}

function toggleHomeNoticeExpand(noticeId) {
  const target = (homeNotices || []).find(n => n.id === noticeId);
  if (!target || !target.content) return;
  if (target.pinned) {
    if (collapsedPinnedNoticeIds.has(noticeId)) {
      collapsedPinnedNoticeIds.delete(noticeId);
    } else {
      collapsedPinnedNoticeIds.add(noticeId);
    }
  } else {
    if (expandedNoticeIds.has(noticeId)) {
      expandedNoticeIds.delete(noticeId);
    } else {
      expandedNoticeIds.add(noticeId);
    }
  }
  renderHomeNoticesSection();
}

function openHomeNoticeModal(editId = null) {
  const modal = document.getElementById('home-notice-modal');
  if (!modal) return;

  const idInput = document.getElementById('home-notice-id');
  const targetSel = document.getElementById('home-notice-target');
  const pinnedChk = document.getElementById('home-notice-pinned');
  const authorInp = document.getElementById('home-notice-author');
  const titleInp = document.getElementById('home-notice-title-input');
  const contentInp = document.getElementById('home-notice-content-input');
  const modalTitle = document.getElementById('home-notice-modal-title');

  const existing = editId ? (homeNotices || []).find(n => n.id === editId) : null;
  if (existing) {
    if (modalTitle) modalTitle.textContent = '✏️ 공지사항 수정';
    idInput.value = existing.id;
    targetSel.value = existing.target || 'all';
    pinnedChk.checked = !!existing.pinned;
    authorInp.value = existing.author || '';
    titleInp.value = existing.title || '';
    contentInp.value = existing.content || '';
  } else {
    if (modalTitle) modalTitle.textContent = '📢 새 공지사항 등록';
    idInput.value = '';
    targetSel.value = 'all';
    pinnedChk.checked = true;
    authorInp.value = '';
    titleInp.value = '';
    contentInp.value = '';
  }

  modal.classList.add('active');
  setTimeout(() => {
    if (titleInp) titleInp.focus();
  }, 80);
}

function closeHomeNoticeModal() {
  const modal = document.getElementById('home-notice-modal');
  if (modal) modal.classList.remove('active');
}

function handleHomeNoticeSubmit(e) {
  e.preventDefault();
  const editId = document.getElementById('home-notice-id').value;
  const target = document.getElementById('home-notice-target').value || 'all';
  const pinned = document.getElementById('home-notice-pinned').checked;
  const author = (document.getElementById('home-notice-author').value || '').trim();
  const title = (document.getElementById('home-notice-title-input').value || '').trim();
  const content = (document.getElementById('home-notice-content-input').value || '').trim();

  if (!title) {
    alert('공지 제목을 입력해 주세요.');
    return;
  }

  const nowIso = new Date().toISOString();
  if (editId) {
    const idx = homeNotices.findIndex(n => n.id === editId);
    if (idx !== -1) {
      homeNotices[idx] = {
        ...homeNotices[idx],
        target,
        pinned,
        author,
        title,
        content,
        updatedAt: nowIso
      };
      expandedNoticeIds.add(editId);
    }
  } else {
    const newId = 'notice_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
    homeNotices.unshift({
      id: newId,
      target,
      pinned,
      author,
      title,
      content,
      createdAt: nowIso,
      updatedAt: nowIso
    });
    expandedNoticeIds.add(newId);
  }

  saveStoredHomeNotices();
  closeHomeNoticeModal();
  renderHomeNoticesSection();
}

function toggleHomeNoticePin(noticeId) {
  const target = (homeNotices || []).find(n => n.id === noticeId);
  if (!target) return;
  target.pinned = !target.pinned;
  target.updatedAt = new Date().toISOString();
  saveStoredHomeNotices();
  renderHomeNoticesSection();
}

function deleteHomeNotice(noticeId) {
  const target = (homeNotices || []).find(n => n.id === noticeId);
  if (!target) return;
  if (!confirm(`'${target.title}' 공지사항을 삭제하시겠습니까?`)) return;
  homeNotices = homeNotices.filter(n => n.id !== noticeId);
  expandedNoticeIds.delete(noticeId);
  saveStoredHomeNotices();
  renderHomeNoticesSection();
}

/* =========================================================================
   5. [중단] 오늘의 근무 현황 (근무표 / 맞바꿈 / 승인연차 엔진 100% 동일 계산)
   ========================================================================= */
function computeDailyAttendanceSnapshot(targetDate) {
  const dateKey = formatDateKey(targetDate);
  const dayOfWeek = targetDate.getDay();
  const yr = targetDate.getFullYear();

  const holidaysMap = {
    ...getHolidaysForYear(yr - 1),
    ...getHolidaysForYear(yr),
    ...getHolidaysForYear(yr + 1)
  };
  const holidayInfo = holidaysMap[dateKey] || null;
  const isLegalHoliday = !!(holidayInfo && holidayInfo.type === 'holiday');

  let workList = [];

  // 1) 기본 근무자 산출 (근무표 renderCalendar와 완전히 동일)
  if (!isLegalHoliday) {
    if (targetDate < ROTATION_START_DATE && typeof EXCEL_2026_DATA === 'object' && EXCEL_2026_DATA[dateKey]) {
      workList = [...(EXCEL_2026_DATA[dateKey].work || [])];
    } else if (typeof getBaseWorkListForDate === 'function') {
      workList = [...getBaseWorkListForDate(dateKey)];
    }
  }

  // 2) 맞바꿈(Shift Swap) 반영
  const swaps = typeof getStoredSwaps === 'function' ? getStoredSwaps() : [];
  const swapTags = {};
  const swappedOffTags = {};

  swaps.forEach(sw => {
    if (sw.date1 === dateKey && sw.date2 === dateKey) {
      const p1InWork = workList.includes(sw.person1);
      const p2InWork = workList.includes(sw.person2);
      if (p1InWork && !p2InWork) {
        workList = workList.filter(p => p !== sw.person1);
        if (!workList.includes(sw.person2)) workList.push(sw.person2);
        swapTags[sw.person2] = sw.person1;
        swappedOffTags[sw.person1] = sw.person2;
      } else if (p2InWork && !p1InWork) {
        workList = workList.filter(p => p !== sw.person2);
        if (!workList.includes(sw.person1)) workList.push(sw.person1);
        swapTags[sw.person1] = sw.person2;
        swappedOffTags[sw.person2] = sw.person1;
      }
    } else if (sw.date1 === dateKey) {
      if (workList.includes(sw.person1)) {
        workList = workList.filter(p => p !== sw.person1);
        if (!workList.includes(sw.person2)) workList.push(sw.person2);
        swapTags[sw.person2] = sw.person1;
        swappedOffTags[sw.person1] = sw.person2;
      }
    } else if (sw.date2 === dateKey) {
      if (workList.includes(sw.person2)) {
        workList = workList.filter(p => p !== sw.person2);
        if (!workList.includes(sw.person1)) workList.push(sw.person1);
        swapTags[sw.person1] = sw.person2;
        swappedOffTags[sw.person2] = sw.person1;
      }
    }
  });

  // 3) 연차/반차/경조사 반영 (승인된 연차 기준)
  const allLeaves = typeof getStoredLeaves === 'function' ? getStoredLeaves() : [];
  const approvedDayLeaves = allLeaves.filter(l => {
    if (!l || l.status === 'pending') return false;
    const s = l.startDate || l.date;
    const e = l.endDate || l.date;
    return dateKey >= s && dateKey <= e;
  });
  const pendingDayLeaves = allLeaves.filter(l => {
    if (!l || l.status !== 'pending') return false;
    const s = l.startDate || l.date;
    const e = l.endDate || l.date;
    return dateKey >= s && dateKey <= e;
  });

  const leaveEntries = []; // { name, typeLabel }
  const fullLeaveSet = new Set();
  const halfLeaveMap = {}; // name -> '오전반차' | '오후반차'

  approvedDayLeaves.forEach(l => {
    if (!workList.includes(l.person)) return;
    const isFull = (l.type === '전일' || l.type === '경조사,포상' || l.type === '경조사');
    const isCongrat = (l.type === '경조사,포상' || l.type === '경조사');
    const typeLabel = l.type === '전일' ? '연차' : (isCongrat ? '경조사·포상' : l.type);

    leaveEntries.push({ name: l.person, typeLabel });

    if (isFull) {
      fullLeaveSet.add(l.person);
      workList = workList.filter(p => p !== l.person);
    } else {
      halfLeaveMap[l.person] = l.type;
    }
  });

  const isWeekendDutyDay = (yr <= 2026) ? (dayOfWeek === 0) : (dayOfWeek === 0 || dayOfWeek === 6);
  const membersOrder = Array.isArray(ALL_MEMBERS) ? ALL_MEMBERS : [];

  // 직원 정렬 순서 유지
  const orderedWork = [
    ...membersOrder.filter(m => workList.includes(m)),
    ...workList.filter(m => !membersOrder.includes(m))
  ].map(name => {
    const notes = [];
    if (isWeekendDutyDay) notes.push('당직');
    if (swapTags[name]) notes.push(`⇄${swapTags[name]}`);
    if (halfLeaveMap[name]) notes.push(halfLeaveMap[name]);
    return { name, sub: notes.join(' · ') };
  });

  // 휴무자: 전체 직원 중 오늘 출근 명단에도 없고 전일 연차도 아닌 인원 전원
  const orderedOff = membersOrder
    .filter(m => !workList.includes(m) && !fullLeaveSet.has(m))
    .map(name => ({
      name,
      sub: swappedOffTags[name] ? '교환휴무' : ''
    }));

  return {
    dateKey,
    dayOfWeek,
    holidayInfo,
    isLegalHoliday,
    workEntries: orderedWork,
    leaveEntries,
    offEntries: orderedOff,
    pendingLeaveCount: pendingDayLeaves.length
  };
}

function shiftHomeStatusDate(delta) {
  if (delta === 0) {
    homeStatusDateOffset = 0;
  } else {
    homeStatusDateOffset += delta;
  }
  renderHomeTodayAttendance();
}

function renderHomeTodayAttendance() {
  const container = document.getElementById('home-today-status-body');
  const titleDateEl = document.getElementById('home-today-date-title');
  if (!container) return;

  const target = new Date();
  target.setHours(0, 0, 0, 0);
  target.setDate(target.getDate() + homeStatusDateOffset);

  const snap = computeDailyAttendanceSnapshot(target);
  const weekdays = ['일', '월', '화', '수', '목', '금', '토'];
  const dowLabel = weekdays[snap.dayOfWeek];

  let offsetBadge = `<span class="badge-today" style="margin-left: 4px;">오늘</span>`;
  if (homeStatusDateOffset === 1) {
    offsetBadge = `<span class="app-badge" style="background:#dbeafe; color:#1d4ed8;">내일</span>`;
  } else if (homeStatusDateOffset === -1) {
    offsetBadge = `<span class="app-badge" style="background:#f1f5f9; color:#475569;">어제</span>`;
  } else if (homeStatusDateOffset !== 0) {
    const sign = homeStatusDateOffset > 0 ? `+${homeStatusDateOffset}일` : `${homeStatusDateOffset}일`;
    offsetBadge = `<span class="app-badge" style="background:#f1f5f9; color:#475569;">오늘 ${sign}</span>`;
  }

  let holidayPill = '';
  if (snap.holidayInfo) {
    const isRed = snap.holidayInfo.type === 'holiday';
    holidayPill = `<span class="holiday-label ${isRed ? 'red' : 'blue'}" style="font-size: 12px; padding: 2.5px 8px; border-radius: 999px;">🎌 ${escapeHomeHtml(snap.holidayInfo.name)}</span>`;
  }

  if (titleDateEl) {
    titleDateEl.innerHTML = `
      <span>👥 ${target.getFullYear()}년 ${target.getMonth() + 1}월 ${target.getDate()}일 (${dowLabel}) 근무 현황</span>
      ${offsetBadge}
      ${holidayPill}
    `;
  }

  const renderPersonChips = (entries, emptyText) => {
    if (!entries || entries.length === 0) {
      return `<div class="today-empty-text">${emptyText}</div>`;
    }
    return `
      <div class="today-person-chips">
        ${entries.map(e => `
          <span class="today-person-chip">
            <span>${escapeHomeHtml(e.name)}</span>
            ${e.sub ? `<span class="today-person-sub">(${escapeHomeHtml(e.sub)})</span>` : ''}
            ${e.typeLabel ? `<span class="today-person-sub">(${escapeHomeHtml(e.typeLabel)})</span>` : ''}
          </span>
        `).join('')}
      </div>
    `;
  };

  const pendingHintHtml = snap.pendingLeaveCount > 0
    ? `<span style="font-size: 11.5px; font-weight: 700; color: #c2410c; cursor: pointer; text-decoration: underline;" onclick="switchTab('leave')">승인대기 ${snap.pendingLeaveCount}건 →</span>`
    : '';

  container.innerHTML = `
    <div class="today-status-grid">
      <div class="today-status-box work">
        <div class="today-status-box-head">
          <span class="today-status-label">🟢 출근</span>
          <span class="today-status-count">${snap.workEntries.length}명</span>
        </div>
        ${renderPersonChips(snap.workEntries, snap.isLegalHoliday ? '공휴일 휴무' : '출근 인원 없음')}
      </div>

      <div class="today-status-box leave">
        <div class="today-status-box-head">
          <div style="display:flex; align-items:center; gap:6px;">
            <span class="today-status-label">🌴 연차 · 반차</span>
            ${pendingHintHtml}
          </div>
          <span class="today-status-count">${snap.leaveEntries.length}명</span>
        </div>
        ${renderPersonChips(snap.leaveEntries, '연차 사용 인원 없음')}
      </div>

      <div class="today-status-box off">
        <div class="today-status-box-head">
          <span class="today-status-label">🔴 휴무</span>
          <span class="today-status-count">${snap.offEntries.length}명</span>
        </div>
        ${renderPersonChips(snap.offEntries, '휴무 인원 없음')}
      </div>
    </div>
  `;
}

/* =========================================================================
   6. [하단] 기공실 · 치과 이벤트 달력 렌더링 & 등록/수정/삭제
   ========================================================================= */
function setHomeCalCategoryFilter(cat) {
  homeCalCategoryFilter = cat || 'ALL';
  renderHomeLabCalendar();
}

function changeHomeCalMonth(diff) {
  homeCalMonth += diff;
  if (homeCalMonth < 0) {
    homeCalMonth = 11;
    homeCalYear--;
  } else if (homeCalMonth > 11) {
    homeCalMonth = 0;
    homeCalYear++;
  }
  renderHomeLabCalendar();
}

function goTodayHomeCal() {
  const now = new Date();
  homeCalYear = now.getFullYear();
  homeCalMonth = now.getMonth();
  renderHomeLabCalendar();
  setTimeout(() => {
    const todayCell = document.getElementById('home-cal-today-cell');
    if (todayCell) {
      todayCell.classList.remove('cell-today-pulse');
      void todayCell.offsetWidth;
      todayCell.classList.add('cell-today-pulse');
      todayCell.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, 50);
}

function renderHomeLabCalendar() {
  const tbody = document.getElementById('home-lab-calendar-body');
  const titleEl = document.getElementById('home-lab-cal-month-title');
  if (!tbody) return;

  if (titleEl) {
    titleEl.textContent = `${homeCalYear}년 ${homeCalMonth + 1}월`;
  }

  // 필터 칩 활성화 동기화
  document.querySelectorAll('.lab-filter-chip').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.cat === homeCalCategoryFilter);
  });

  const firstDay = new Date(homeCalYear, homeCalMonth, 1);
  const lastDay = new Date(homeCalYear, homeCalMonth + 1, 0);

  const startDate = new Date(firstDay);
  startDate.setDate(startDate.getDate() - startDate.getDay());
  const endDate = new Date(lastDay);
  endDate.setDate(endDate.getDate() + (6 - endDate.getDay()));

  const holidaysMap = {
    ...getHolidaysForYear(homeCalYear - 1),
    ...getHolidaysForYear(homeCalYear),
    ...getHolidaysForYear(homeCalYear + 1)
  };

  const todayKey = formatDateKey(new Date());
  const recurringOverrideKeys = new Set(
    (homeLabEvents || [])
      .filter(ev => ev && ev.recurringKey)
      .map(ev => ev.recurringKey)
  );
  const filteredEvents = (homeLabEvents || []).filter(ev => {
    if (!ev || ev.deleted) return false;
    if (homeCalCategoryFilter !== 'ALL' && ev.category !== homeCalCategoryFilter) return false;
    return true;
  });

  const catMeta = {
    lab: { tag: '기공실', cls: 'cat-lab' },
    clinic: { tag: '치과', cls: 'cat-clinic' },
    both: { tag: '공통', cls: 'cat-both' }
  };

  tbody.innerHTML = '';
  let curr = new Date(startDate);
  let row = document.createElement('tr');

  while (curr <= endDate) {
    const cell = document.createElement('td');
    const dateKey = formatDateKey(curr);
    const dayOfWeek = curr.getDay();
    const holidayInfo = holidaysMap[dateKey];
    const isToday = (dateKey === todayKey);

    if (isToday) {
      cell.classList.add('cell-today');
      cell.id = 'home-cal-today-cell';
    }
    if (dayOfWeek === 0) cell.classList.add('sunday');
    if (dayOfWeek === 6) cell.classList.add('saturday');
    if (holidayInfo) {
      cell.classList.add(holidayInfo.type === 'holiday' ? 'cell-holiday' : 'cell-sub-holiday');
    }
    if (curr.getMonth() !== homeCalMonth) {
      cell.style.opacity = '0.35';
    }

    cell.onclick = () => openHomeEventModal(dateKey, null);

    let holidayTitleHtml = '';
    if (holidayInfo) {
      const colorClass = holidayInfo.type === 'holiday' ? 'red' : 'blue';
      holidayTitleHtml = `<span class="holiday-label ${colorClass}">${escapeHomeHtml(holidayInfo.name)}</span>`;
    }

    // 공휴일 제외 매주 화요일(2): 청소, 매주 목요일(4): 재료주문 기본 기공실 정기일정
    // (클릭 시 일정 수정/삭제 창이 열리며, 해당 날짜만 개별 수정·이동·삭제 가능)
    const isLegalHoliday = !!(holidayInfo && holidayInfo.type === 'holiday');
    const showLabCategory = (homeCalCategoryFilter === 'ALL' || homeCalCategoryFilter === 'lab');
    let defaultRecurringHtml = '';
    if (!isLegalHoliday && showLabCategory) {
      if (dayOfWeek === 2) {
        const recKey = `rec_tue_clean_${dateKey}`;
        if (!recurringOverrideKeys.has(recKey)) {
          defaultRecurringHtml += `
            <div class="lab-event-badge cat-lab" title="[기공실 정기일정] 매주 화요일 청소 (클릭하여 일정 수정/삭제)" onclick="event.stopPropagation(); openHomeRecurringEventModal('${dateKey}', 'tue_clean')">
              <span class="lab-event-tag">기공실</span>
              <span class="lab-event-title-text">청소</span>
            </div>
          `;
        }
      } else if (dayOfWeek === 4) {
        const recKey = `rec_thu_order_${dateKey}`;
        if (!recurringOverrideKeys.has(recKey)) {
          defaultRecurringHtml += `
            <div class="lab-event-badge cat-lab" title="[기공실 정기일정] 매주 목요일 재료주문 (클릭하여 일정 수정/삭제)" onclick="event.stopPropagation(); openHomeRecurringEventModal('${dateKey}', 'thu_order')">
              <span class="lab-event-tag">기공실</span>
              <span class="lab-event-title-text">재료주문</span>
            </div>
          `;
        }
      }
    }

    const dayEvents = filteredEvents
      .filter(ev => {
        const s = ev.startDate || ev.date || '';
        const e = ev.endDate || ev.startDate || ev.date || '';
        return s && dateKey >= s && dateKey <= e;
      })
      .sort((a, b) => String(a.time || '').localeCompare(String(b.time || '')));

    const eventsHtml = defaultRecurringHtml + dayEvents.map(ev => {
      const meta = catMeta[ev.category] || catMeta.lab;
      const timePrefix = ev.time ? `${ev.time} ` : '';
      const tooltip = `[${meta.tag}] ${timePrefix}${ev.title}${ev.memo ? '\n' + ev.memo : ''}`;
      return `
        <div class="lab-event-badge ${meta.cls}" title="${escapeHomeHtml(tooltip)}" onclick="event.stopPropagation(); openHomeEventModal(null, '${ev.id}')">
          <span class="lab-event-tag">${meta.tag}</span>
          <span class="lab-event-title-text">${escapeHomeHtml(timePrefix + ev.title)}</span>
        </div>
      `;
    }).join('');

    cell.innerHTML = `
      <div class="date-header">
        <div style="display:flex; align-items:center; gap:5px;">
          <span class="date-num">${curr.getDate()}</span>
          ${isToday ? '<span class="badge-today">오늘</span>' : ''}
        </div>
        <div style="display:flex; align-items:center; gap:4px;">
          ${holidayTitleHtml}
          <span class="home-cal-add-hint">+ 일정</span>
        </div>
      </div>
      <div class="badge-box" style="min-height: 92px;">
        ${eventsHtml}
      </div>
    `;

    row.appendChild(cell);
    if (dayOfWeek === 6) {
      tbody.appendChild(row);
      row = document.createElement('tr');
    }
    curr.setDate(curr.getDate() + 1);
  }
}

function openHomeRecurringEventModal(dateKey, recType) {
  const modal = document.getElementById('home-event-modal');
  if (!modal || !dateKey) return;

  const isClean = recType === 'tue_clean';
  const recKey = isClean ? `rec_tue_clean_${dateKey}` : `rec_thu_order_${dateKey}`;
  const defaultTitle = isClean ? '청소' : '재료주문';

  const idInput = document.getElementById('home-event-id');
  const recKeyInput = document.getElementById('home-event-recurring-key');
  const catSel = document.getElementById('home-event-category');
  const startInp = document.getElementById('home-event-start-date');
  const endInp = document.getElementById('home-event-end-date');
  const timeInp = document.getElementById('home-event-time');
  const titleInp = document.getElementById('home-event-title');
  const memoInp = document.getElementById('home-event-memo');
  const modalTitle = document.getElementById('home-event-modal-title');
  const deleteBtn = document.getElementById('home-event-delete-btn');

  if (modalTitle) modalTitle.textContent = '🗓️ 기공실 · 치과 일정 상세 / 수정';
  idInput.value = '';
  if (recKeyInput) recKeyInput.value = recKey;
  catSel.value = 'lab';
  startInp.value = dateKey;
  endInp.value = dateKey;
  timeInp.value = '';
  titleInp.value = defaultTitle;
  memoInp.value = '';
  if (deleteBtn) deleteBtn.style.display = 'inline-flex';

  modal.classList.add('active');
  setTimeout(() => {
    if (titleInp) titleInp.focus();
  }, 80);
}

function openHomeEventModal(defaultDateKey = null, editEventId = null) {
  const modal = document.getElementById('home-event-modal');
  if (!modal) return;

  const idInput = document.getElementById('home-event-id');
  const recKeyInput = document.getElementById('home-event-recurring-key');
  const catSel = document.getElementById('home-event-category');
  const startInp = document.getElementById('home-event-start-date');
  const endInp = document.getElementById('home-event-end-date');
  const timeInp = document.getElementById('home-event-time');
  const titleInp = document.getElementById('home-event-title');
  const memoInp = document.getElementById('home-event-memo');
  const modalTitle = document.getElementById('home-event-modal-title');
  const deleteBtn = document.getElementById('home-event-delete-btn');

  const existing = editEventId ? (homeLabEvents || []).find(e => e.id === editEventId && !e.deleted) : null;
  const fallbackDate = defaultDateKey || formatDateKey(new Date());

  if (existing) {
    if (modalTitle) modalTitle.textContent = '🗓️ 기공실 · 치과 일정 상세 / 수정';
    idInput.value = existing.id;
    if (recKeyInput) recKeyInput.value = existing.recurringKey || '';
    catSel.value = existing.category || 'lab';
    startInp.value = existing.startDate || existing.date || fallbackDate;
    endInp.value = existing.endDate || existing.startDate || existing.date || fallbackDate;
    timeInp.value = existing.time || '';
    titleInp.value = existing.title || '';
    memoInp.value = existing.memo || '';
    if (deleteBtn) deleteBtn.style.display = 'inline-flex';
  } else {
    if (modalTitle) modalTitle.textContent = '➕ 기공실 · 치과 새 이벤트 등록';
    idInput.value = '';
    if (recKeyInput) recKeyInput.value = '';
    catSel.value = (homeCalCategoryFilter !== 'ALL') ? homeCalCategoryFilter : 'lab';
    startInp.value = fallbackDate;
    endInp.value = fallbackDate;
    timeInp.value = '';
    titleInp.value = '';
    memoInp.value = '';
    if (deleteBtn) deleteBtn.style.display = 'none';
  }

  modal.classList.add('active');
  setTimeout(() => {
    if (titleInp) titleInp.focus();
  }, 80);
}

function closeHomeEventModal() {
  const modal = document.getElementById('home-event-modal');
  if (modal) modal.classList.remove('active');
}

function onHomeEventStartDateChange() {
  const startInp = document.getElementById('home-event-start-date');
  const endInp = document.getElementById('home-event-end-date');
  if (startInp && endInp && (!endInp.value || endInp.value < startInp.value)) {
    endInp.value = startInp.value;
  }
}

function handleHomeEventSubmit(e) {
  e.preventDefault();
  const editId = document.getElementById('home-event-id').value;
  const recurringKey = (document.getElementById('home-event-recurring-key')?.value || '').trim();
  const category = document.getElementById('home-event-category').value || 'lab';
  const startDate = document.getElementById('home-event-start-date').value;
  const endDate = document.getElementById('home-event-end-date').value || startDate;
  const time = (document.getElementById('home-event-time').value || '').trim();
  const title = (document.getElementById('home-event-title').value || '').trim();
  const memo = (document.getElementById('home-event-memo').value || '').trim();

  if (!startDate) {
    alert('일정 날짜를 선택해 주세요.');
    return;
  }
  if (endDate < startDate) {
    alert('종료일은 시작일보다 빠를 수 없습니다.');
    return;
  }
  if (!title) {
    alert('이벤트 제목을 입력해 주세요.');
    return;
  }

  const nowIso = new Date().toISOString();
  if (editId) {
    const idx = homeLabEvents.findIndex(ev => ev.id === editId);
    if (idx !== -1) {
      homeLabEvents[idx] = {
        ...homeLabEvents[idx],
        category,
        startDate,
        endDate,
        time,
        title,
        memo,
        deleted: false,
        updatedAt: nowIso
      };
    }
  } else {
    const newEv = {
      id: 'lab_ev_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
      category,
      startDate,
      endDate,
      time,
      title,
      memo,
      createdAt: nowIso,
      updatedAt: nowIso
    };
    if (recurringKey) {
      newEv.recurringKey = recurringKey;
      homeLabEvents = homeLabEvents.filter(ev => ev.recurringKey !== recurringKey);
    }
    homeLabEvents.push(newEv);
  }

  // 등록/수정한 일정의 연·월로 달력 자동 이동
  const parts = startDate.split('-').map(Number);
  if (parts.length === 3 && !isNaN(parts[0]) && !isNaN(parts[1])) {
    homeCalYear = parts[0];
    homeCalMonth = parts[1] - 1;
  }

  saveStoredHomeLabEvents();
  closeHomeEventModal();
  renderHomeLabCalendar();
}

function deleteCurrentHomeEvent() {
  const editId = document.getElementById('home-event-id').value;
  const recurringKey = (document.getElementById('home-event-recurring-key')?.value || '').trim();
  const titleVal = (document.getElementById('home-event-title')?.value || '이 일정').trim();

  if (editId) {
    const target = (homeLabEvents || []).find(ev => ev.id === editId);
    if (!target) return;
    if (!confirm(`'${target.title}' 일정을 삭제하시겠습니까?`)) return;

    if (target.recurringKey) {
      // 기본 정기일정에서 수정됐던 항목은 해당 날짜만 숨김 처리
      target.deleted = true;
      target.updatedAt = new Date().toISOString();
    } else {
      homeLabEvents = homeLabEvents.filter(ev => ev.id !== editId);
    }
  } else if (recurringKey) {
    if (!confirm(`이 날짜의 '${titleVal}' 일정을 삭제하시겠습니까? (다른 주의 정기일정은 유지됩니다)`)) return;
    homeLabEvents = homeLabEvents.filter(ev => ev.recurringKey !== recurringKey);
    homeLabEvents.push({
      id: 'lab_rec_del_' + Date.now(),
      recurringKey,
      deleted: true,
      updatedAt: new Date().toISOString()
    });
  } else {
    return;
  }

  saveStoredHomeLabEvents();
  closeHomeEventModal();
  renderHomeLabCalendar();
}

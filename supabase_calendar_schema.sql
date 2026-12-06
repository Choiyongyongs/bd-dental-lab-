-- ==============================================================================
-- 서울비디치과기공실 통합 시스템 (근무표·연차·연장·재료·장비) Supabase 테이블 설정
-- ==============================================================================
-- 기존 컨펌 시스템 테이블(cases, notices, settings, dentists 등)은 전혀 건드리지 않으며,
-- 근무표·연차·연장·재료·장비 실시간 공유를 위한 calendar_store 테이블만 안전하게 추가합니다.
-- Supabase Dashboard > SQL Editor에 붙여넣고 [Run] 버튼을 1번만 눌러주세요.
-- ==============================================================================

CREATE TABLE IF NOT EXISTS public.calendar_store (
    key TEXT PRIMARY KEY,
    value JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- RLS 활성화 및 공용 읽기/쓰기 정책 설정
ALTER TABLE public.calendar_store ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Allow public all access on calendar_store" ON public.calendar_store;
CREATE POLICY "Allow public all access on calendar_store" ON public.calendar_store
    FOR ALL USING (true) WITH CHECK (true);

GRANT ALL ON TABLE public.calendar_store TO anon, authenticated, service_role;

-- 실시간(Realtime) 동기화 활성화 (다른 직원과 즉시 공유)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'calendar_store'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.calendar_store;
  END IF;
END $$;

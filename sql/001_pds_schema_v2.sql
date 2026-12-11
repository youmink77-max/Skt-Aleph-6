-- T06 · Plan-Do-See 다이어리 1 (Skt-Aleph-6)
-- Supabase SQL Editor 1회 실행용 정본 스키마 · 제약 · RPC · 공개 RLS · 본인 실제 초기 데이터(멱등)

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. 계획 정본 테이블 (plans)
CREATE TABLE IF NOT EXISTS public.plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL CHECK (char_length(BTRIM(title)) > 0),
  category text NOT NULL DEFAULT 'ALEPH 진행',
  period_start date NOT NULL,
  period_end date NOT NULL,
  priority text NOT NULL CHECK (priority IN ('high', 'medium', 'low')),
  success_criteria text NOT NULL CHECK (char_length(BTRIM(success_criteria)) > 0),
  estimated_minutes integer NOT NULL CHECK (estimated_minutes >= 0),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  source_plan_id uuid NULL REFERENCES public.plans(id) ON DELETE SET NULL,
  source_review_id uuid NULL,
  applied_improvement text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_plans_period CHECK (period_end >= period_start)
);

-- 2. 계획 수정 이력 누적 테이블 (plan_revisions · T06-C08)
CREATE TABLE IF NOT EXISTS public.plan_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_id uuid NOT NULL REFERENCES public.plans(id) ON DELETE CASCADE,
  revision_no integer NOT NULL CHECK (revision_no >= 1),
  change_type text NOT NULL CHECK (change_type IN ('initial', 'update')),
  before_snapshot jsonb NULL,
  after_snapshot jsonb NOT NULL,
  title text NOT NULL,
  period_start date NOT NULL,
  period_end date NOT NULL,
  priority text NOT NULL CHECK (priority IN ('high', 'medium', 'low')),
  success_criteria text NOT NULL,
  estimated_minutes integer NOT NULL CHECK (estimated_minutes >= 0),
  change_reason text NULL,
  changed_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_plan_revision_no UNIQUE (plan_id, revision_no)
);

-- 3. 할 일 테이블 (todos · T06-C09 ~ C20)
CREATE TABLE IF NOT EXISTS public.todos (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_id uuid NOT NULL REFERENCES public.plans(id) ON DELETE CASCADE,
  title text NOT NULL CHECK (char_length(BTRIM(title)) > 0),
  description text NULL,
  status text NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress', 'completed')),
  due_date date NOT NULL,
  priority text NOT NULL DEFAULT 'medium' CHECK (priority IN ('high', 'medium', 'low')),
  priority_weight integer NOT NULL DEFAULT 2 CHECK (priority_weight IN (1, 2, 3)),
  tags text[] NOT NULL DEFAULT '{}'::text[],
  estimated_minutes integer NOT NULL DEFAULT 0 CHECK (estimated_minutes >= 0),
  completed_at timestamptz NULL,
  is_deleted boolean NOT NULL DEFAULT false,
  deleted_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 4. 중복 완료 방지 테이블 (todo_completions · T06-C21, C22)
CREATE TABLE IF NOT EXISTS public.todo_completions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  todo_id uuid NOT NULL REFERENCES public.todos(id) ON DELETE CASCADE,
  plan_id uuid NOT NULL REFERENCES public.plans(id) ON DELETE CASCADE,
  idempotency_key text NOT NULL UNIQUE,
  is_active boolean NOT NULL DEFAULT true,
  completed_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_todo_active_completion
  ON public.todo_completions (todo_id)
  WHERE is_active = true;

-- 5. 실행 기록 테이블 (execution_logs · T06-C23 ~ C27)
CREATE TABLE IF NOT EXISTS public.execution_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  todo_id uuid NOT NULL REFERENCES public.todos(id) ON DELETE CASCADE,
  plan_id uuid NOT NULL REFERENCES public.plans(id) ON DELETE CASCADE,
  started_at timestamptz NOT NULL,
  ended_at timestamptz NOT NULL,
  actual_minutes integer NOT NULL CHECK (actual_minutes >= 0),
  blocker_reason text NULL,
  note text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_execution_time_order CHECK (ended_at >= started_at)
);

-- 6. 회고 및 다음 계획 개선점 테이블 (reviews · T06-C28 ~ C33)
CREATE TABLE IF NOT EXISTS public.reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_id uuid NOT NULL REFERENCES public.plans(id) ON DELETE CASCADE,
  review_note text NOT NULL,
  next_improvement text NOT NULL,
  snapshot_metrics jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- plans.source_review_id -> reviews.id 외래키 (멱등 추가)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'fk_plans_source_review'
  ) THEN
    ALTER TABLE public.plans
      ADD CONSTRAINT fk_plans_source_review
      FOREIGN KEY (source_review_id) REFERENCES public.reviews(id) ON DELETE SET NULL;
  END IF;
END $$;

-- 조회 성능을 위한 보조 인덱스
CREATE INDEX IF NOT EXISTS idx_todos_plan_active ON public.todos (plan_id, is_deleted, created_at, id);
CREATE INDEX IF NOT EXISTS idx_execution_logs_todo ON public.execution_logs (todo_id, started_at);
CREATE INDEX IF NOT EXISTS idx_plan_revisions_plan ON public.plan_revisions (plan_id, revision_no);

-- =====================================================================
-- 7. 원자적 PostgreSQL RPC 3종
-- =====================================================================

-- RPC 1: 계획 생성 및 수정(이전 계획 스냅샷 영구 보존 · T06-C08)
CREATE OR REPLACE FUNCTION public.rpc_create_or_update_plan(
  p_plan_id uuid,
  p_title text,
  p_category text,
  p_period_start date,
  p_period_end date,
  p_priority text,
  p_success_criteria text,
  p_estimated_minutes integer,
  p_change_reason text DEFAULT NULL,
  p_source_plan_id uuid DEFAULT NULL,
  p_source_review_id uuid DEFAULT NULL,
  p_applied_improvement text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_prev public.plans%ROWTYPE;
  v_next public.plans%ROWTYPE;
  v_rev public.plan_revisions%ROWTYPE;
  v_reason text;
  v_improvement text;
BEGIN
  IF char_length(BTRIM(COALESCE(p_title, ''))) = 0 THEN
    RAISE EXCEPTION '계획 제목은 비워 둘 수 없습니다.';
  END IF;
  IF char_length(BTRIM(COALESCE(p_success_criteria, ''))) = 0 THEN
    RAISE EXCEPTION '성공 기준은 비워 둘 수 없습니다.';
  END IF;
  IF p_period_end < p_period_start THEN
    RAISE EXCEPTION '종료일은 시작일보다 빠를 수 없습니다.';
  END IF;
  IF p_priority NOT IN ('high', 'medium', 'low') THEN
    RAISE EXCEPTION '우선순위는 high, medium, low 중 하나여야 합니다.';
  END IF;
  IF p_estimated_minutes < 0 THEN
    RAISE EXCEPTION '예상 시간은 0분 이상이어야 합니다.';
  END IF;

  v_reason := NULLIF(BTRIM(COALESCE(p_change_reason, '')), '');
  v_improvement := NULLIF(BTRIM(COALESCE(p_applied_improvement, '')), '');

  IF p_plan_id IS NULL THEN
    INSERT INTO public.plans (
      title, category, period_start, period_end, priority,
      success_criteria, estimated_minutes, version,
      source_plan_id, source_review_id, applied_improvement
    ) VALUES (
      BTRIM(p_title),
      COALESCE(NULLIF(BTRIM(COALESCE(p_category, '')), ''), 'ALEPH 진행'),
      p_period_start,
      p_period_end,
      p_priority,
      BTRIM(p_success_criteria),
      p_estimated_minutes,
      1,
      p_source_plan_id,
      p_source_review_id,
      v_improvement
    )
    RETURNING * INTO v_next;

    INSERT INTO public.plan_revisions (
      plan_id, revision_no, change_type, before_snapshot, after_snapshot,
      title, period_start, period_end, priority, success_criteria,
      estimated_minutes, change_reason
    ) VALUES (
      v_next.id, 1, 'initial', NULL, to_jsonb(v_next),
      v_next.title, v_next.period_start, v_next.period_end,
      v_next.priority, v_next.success_criteria, v_next.estimated_minutes,
      COALESCE(v_reason, '최초 계획 등록')
    )
    RETURNING * INTO v_rev;
  ELSE
    SELECT * INTO v_prev
    FROM public.plans
    WHERE id = p_plan_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION '수정할 계획을 찾을 수 없습니다: %', p_plan_id;
    END IF;

    UPDATE public.plans
    SET
      title = BTRIM(p_title),
      category = COALESCE(NULLIF(BTRIM(COALESCE(p_category, '')), ''), v_prev.category),
      period_start = p_period_start,
      period_end = p_period_end,
      priority = p_priority,
      success_criteria = BTRIM(p_success_criteria),
      estimated_minutes = p_estimated_minutes,
      version = v_prev.version + 1,
      source_plan_id = COALESCE(p_source_plan_id, v_prev.source_plan_id),
      source_review_id = COALESCE(p_source_review_id, v_prev.source_review_id),
      applied_improvement = COALESCE(v_improvement, v_prev.applied_improvement),
      updated_at = now()
    WHERE id = p_plan_id
    RETURNING * INTO v_next;

    INSERT INTO public.plan_revisions (
      plan_id, revision_no, change_type, before_snapshot, after_snapshot,
      title, period_start, period_end, priority, success_criteria,
      estimated_minutes, change_reason
    ) VALUES (
      v_next.id, v_next.version, 'update', to_jsonb(v_prev), to_jsonb(v_next),
      v_next.title, v_next.period_start, v_next.period_end,
      v_next.priority, v_next.success_criteria, v_next.estimated_minutes,
      COALESCE(v_reason, '계획 내용 수정')
    )
    RETURNING * INTO v_rev;
  END IF;

  RETURN jsonb_build_object(
    'plan', to_jsonb(v_next),
    'revision', to_jsonb(v_rev)
  );
END;
$$;

-- RPC 2: 할 일 멱등 완료 처리 (연속 중복 클릭 차단 · T06-C21, C22)
CREATE OR REPLACE FUNCTION public.rpc_complete_todo_idempotent(
  p_todo_id uuid,
  p_idempotency_key text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_todo public.todos%ROWTYPE;
  v_comp public.todo_completions%ROWTYPE;
  v_key text;
BEGIN
  v_key := NULLIF(BTRIM(COALESCE(p_idempotency_key, '')), '');
  IF v_key IS NULL THEN
    RAISE EXCEPTION 'idempotency_key는 필수입니다.';
  END IF;

  SELECT * INTO v_todo
  FROM public.todos
  WHERE id = p_todo_id AND is_deleted = false
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION '완료 처리할 활성 할 일을 찾을 수 없습니다: %', p_todo_id;
  END IF;

  -- 동일 idempotency_key 또는 이미 활성 완료 레코드가 있으면 중복 INSERT 차단
  SELECT * INTO v_comp
  FROM public.todo_completions
  WHERE idempotency_key = v_key
     OR (todo_id = p_todo_id AND is_active = true)
  ORDER BY completed_at ASC
  LIMIT 1;

  IF FOUND OR v_todo.status = 'completed' THEN
    RETURN jsonb_build_object(
      'todo', to_jsonb(v_todo),
      'completion', COALESCE(to_jsonb(v_comp), 'null'::jsonb),
      'already_completed', true,
      'duplicate_prevented', true
    );
  END IF;

  UPDATE public.todos
  SET
    status = 'completed',
    completed_at = now(),
    updated_at = now()
  WHERE id = p_todo_id
  RETURNING * INTO v_todo;

  INSERT INTO public.todo_completions (
    todo_id, plan_id, idempotency_key, is_active, completed_at
  ) VALUES (
    v_todo.id, v_todo.plan_id, v_key, true, v_todo.completed_at
  )
  RETURNING * INTO v_comp;

  RETURN jsonb_build_object(
    'todo', to_jsonb(v_todo),
    'completion', to_jsonb(v_comp),
    'already_completed', false,
    'duplicate_prevented', false
  );
END;
$$;

-- RPC 3: 완료된 할 일 되돌리기 (T06-C12, C29)
CREATE OR REPLACE FUNCTION public.rpc_reopen_todo(
  p_todo_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_todo public.todos%ROWTYPE;
BEGIN
  SELECT * INTO v_todo
  FROM public.todos
  WHERE id = p_todo_id AND is_deleted = false
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION '되돌릴 할 일을 찾을 수 없습니다: %', p_todo_id;
  END IF;

  UPDATE public.todos
  SET
    status = 'in_progress',
    completed_at = NULL,
    updated_at = now()
  WHERE id = p_todo_id
  RETURNING * INTO v_todo;

  UPDATE public.todo_completions
  SET
    is_active = false,
    revoked_at = now()
  WHERE todo_id = p_todo_id AND is_active = true;

  RETURN jsonb_build_object(
    'todo', to_jsonb(v_todo),
    'reopened', true
  );
END;
$$;

-- =====================================================================
-- 8. 권한 및 T06 무로그인 공개 RLS 정책 (접근 제어는 T07에서 별도 테이블로 적용)
-- =====================================================================

GRANT USAGE ON SCHEMA public TO anon, authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.plans TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.todos TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.execution_logs TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.reviews TO anon, authenticated;

-- 수정 이력 및 완료 가드 테이블은 직접 UPDATE/DELETE 차단 (RPC로만 변경)
GRANT SELECT ON public.plan_revisions TO anon, authenticated;
GRANT SELECT ON public.todo_completions TO anon, authenticated;

GRANT EXECUTE ON FUNCTION public.rpc_create_or_update_plan(
  uuid, text, text, date, date, text, text, integer, text, uuid, uuid, text
) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_complete_todo_idempotent(uuid, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_reopen_todo(uuid) TO anon, authenticated;

ALTER TABLE public.plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.plan_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.todos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.todo_completions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.execution_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reviews ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS t06_plans_public ON public.plans;
CREATE POLICY t06_plans_public ON public.plans
  FOR ALL TO anon, authenticated USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS t06_plan_revisions_select_public ON public.plan_revisions;
CREATE POLICY t06_plan_revisions_select_public ON public.plan_revisions
  FOR SELECT TO anon, authenticated USING (true);

DROP POLICY IF EXISTS t06_todos_public ON public.todos;
CREATE POLICY t06_todos_public ON public.todos
  FOR ALL TO anon, authenticated USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS t06_todo_completions_select_public ON public.todo_completions;
CREATE POLICY t06_todo_completions_select_public ON public.todo_completions
  FOR SELECT TO anon, authenticated USING (true);

DROP POLICY IF EXISTS t06_execution_logs_public ON public.execution_logs;
CREATE POLICY t06_execution_logs_public ON public.execution_logs
  FOR ALL TO anon, authenticated USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS t06_reviews_public ON public.reviews;
CREATE POLICY t06_reviews_public ON public.reviews
  FOR ALL TO anon, authenticated USING (true) WITH CHECK (true);

-- =====================================================================
-- 9. 본인 실제 초기 데이터 (멱등 시드 · T06-C78 ~ C81, C08, C33)
--    공개되어도 안전한 실제 학습·과제 계획만 수록 (개인정보/비밀값 0건)
-- =====================================================================

-- Plan #1: 수정 이력 v1 -> v2 보존
INSERT INTO public.plans (
  id, title, category, period_start, period_end, priority,
  success_criteria, estimated_minutes, version, created_at, updated_at
) VALUES (
  '11111111-1111-4111-8111-111111111101',
  'ALEPH 과정 6주차 서버 DB 연동 및 웹 보안 정합성 학습',
  'ALEPH 진행',
  '2026-12-08',
  '2026-12-13',
  'high',
  '서버 DB 테이블·멱등성 RPC·XSS 차단·contracts/pds-schema-v2.json 검증을 마치고 새로고침 영속성을 확인한다.',
  360,
  2,
  '2026-12-08T10:00:00+09:00',
  '2026-12-09T11:30:00+09:00'
) ON CONFLICT (id) DO NOTHING;

INSERT INTO public.plan_revisions (
  id, plan_id, revision_no, change_type, before_snapshot, after_snapshot,
  title, period_start, period_end, priority, success_criteria,
  estimated_minutes, change_reason, changed_at
) VALUES
(
  '22222222-2222-4222-8222-222222222201',
  '11111111-1111-4111-8111-111111111101',
  1,
  'initial',
  NULL,
  jsonb_build_object(
    'id', '11111111-1111-4111-8111-111111111101',
    'title', 'ALEPH 과정 6주차 서버 DB 연동 및 웹 보안 정합성 학습',
    'period_start', '2026-12-08',
    'period_end', '2026-12-13',
    'priority', 'high',
    'success_criteria', '서버 DB CRUD 연동과 새로고침 후 데이터 유지를 확인한다.',
    'estimated_minutes', 300,
    'version', 1
  ),
  'ALEPH 과정 6주차 서버 DB 연동 및 웹 보안 정합성 학습',
  '2026-12-08',
  '2026-12-13',
  'high',
  '서버 DB CRUD 연동과 새로고침 후 데이터 유지를 확인한다.',
  300,
  '최초 계획 등록',
  '2026-12-08T10:00:00+09:00'
),
(
  '22222222-2222-4222-8222-222222222202',
  '11111111-1111-4111-8111-111111111101',
  2,
  'update',
  jsonb_build_object(
    'id', '11111111-1111-4111-8111-111111111101',
    'title', 'ALEPH 과정 6주차 서버 DB 연동 및 웹 보안 정합성 학습',
    'period_start', '2026-12-08',
    'period_end', '2026-12-13',
    'priority', 'high',
    'success_criteria', '서버 DB CRUD 연동과 새로고침 후 데이터 유지를 확인한다.',
    'estimated_minutes', 300,
    'version', 1
  ),
  jsonb_build_object(
    'id', '11111111-1111-4111-8111-111111111101',
    'title', 'ALEPH 과정 6주차 서버 DB 연동 및 웹 보안 정합성 학습',
    'period_start', '2026-12-08',
    'period_end', '2026-12-13',
    'priority', 'high',
    'success_criteria', '서버 DB 테이블·멱등성 RPC·XSS 차단·contracts/pds-schema-v2.json 검증을 마치고 새로고침 영속성을 확인한다.',
    'estimated_minutes', 360,
    'version', 2
  ),
  'ALEPH 과정 6주차 서버 DB 연동 및 웹 보안 정합성 학습',
  '2026-12-08',
  '2026-12-13',
  'high',
  '서버 DB 테이블·멱등성 RPC·XSS 차단·contracts/pds-schema-v2.json 검증을 마치고 새로고침 영속성을 확인한다.',
  360,
  '중복 완료 멱등성 RPC와 스키마 계약 검증 공수를 반영해 예상 시간(+60분) 및 성공 기준 보강',
  '2026-12-09T11:30:00+09:00'
)
ON CONFLICT (id) DO NOTHING;

-- Plan #1 소속 실제 할 일 6건
INSERT INTO public.todos (
  id, plan_id, title, description, status, due_date, priority, priority_weight,
  tags, estimated_minutes, completed_at, is_deleted, created_at, updated_at
) VALUES
(
  '33333333-3333-4333-8333-333333333301',
  '11111111-1111-4111-8111-111111111101',
  'PostgreSQL 6개 테이블 및 외래키 관계 설계',
  'plans, plan_revisions, todos, todo_completions, execution_logs, reviews 테이블과 체크 제약을 정의한다.',
  'completed',
  '2026-12-09',
  'high',
  3,
  ARRAY['DB', '스키마'],
  60,
  '2026-12-09T20:20:00+09:00',
  false,
  '2026-12-08T10:15:00+09:00',
  '2026-12-09T20:20:00+09:00'
),
(
  '33333333-3333-4333-8333-333333333302',
  '11111111-1111-4111-8111-111111111101',
  '멱등성 키 기반 중복 완료 방지 RPC 작성',
  '완료 버튼을 연속 두 번 눌러도 todo_completions 1건 및 회고 완료 수 +1만 반영되게 한다.',
  'completed',
  '2026-12-10',
  'high',
  3,
  ARRAY['RPC', '정합성'],
  60,
  '2026-12-10T22:05:00+09:00',
  false,
  '2026-12-08T10:20:00+09:00',
  '2026-12-10T22:05:00+09:00'
),
(
  '33333333-3333-4333-8333-333333333303',
  '11111111-1111-4111-8111-111111111101',
  '서울 시간(Asia/Seoul) 자정 경계 지연 판정 검증',
  '완료된 과거 마감 할 일은 지연으로 중복 집계하지 않도록 KST 기준 비교 로직을 검증한다.',
  'completed',
  '2026-12-10',
  'medium',
  2,
  ARRAY['시간대', '테스트'],
  45,
  '2026-12-10T10:45:00+09:00',
  false,
  '2026-12-08T10:25:00+09:00',
  '2026-12-10T10:45:00+09:00'
),
(
  '33333333-3333-4333-8333-333333333304',
  '11111111-1111-4111-8111-111111111101',
  '스크립트 삽입(XSS) textContent 방어 및 비밀키 스캔 점검',
  'innerHTML을 배제하고 스크립트 문자열 저장·재조회 시 텍스트 그대로 출력되는지 점검한다.',
  'in_progress',
  '2026-12-10',
  'high',
  3,
  ARRAY['보안', 'XSS'],
  60,
  NULL,
  false,
  '2026-12-08T10:30:00+09:00',
  '2026-12-10T15:00:00+09:00'
),
(
  '33333333-3333-4333-8333-333333333305',
  '11111111-1111-4111-8111-111111111101',
  '회고 7대 집계 카드별 근거 기록 드릴다운 연결',
  '계획·완료·지연·막힘·예상·실제·차이 카드를 누르면 해당 근거 목록으로 즉시 이동한다.',
  'in_progress',
  '2026-12-12',
  'medium',
  2,
  ARRAY['회고', 'UI'],
  75,
  NULL,
  false,
  '2026-12-08T10:35:00+09:00',
  '2026-12-10T15:00:00+09:00'
),
(
  '33333333-3333-4333-8333-333333333306',
  '11111111-1111-4111-8111-111111111101',
  '서버 DB 전체 데이터 단일 JSON 내보내기 검증',
  '전체 계획·수정이력·할일·실행기록·회고를 JSON 파일 하나로 내보내고 스키마 계약을 대조한다.',
  'in_progress',
  '2026-12-13',
  'low',
  1,
  ARRAY['내보내기', '영속성'],
  60,
  NULL,
  false,
  '2026-12-08T10:40:00+09:00',
  '2026-12-10T15:00:00+09:00'
)
ON CONFLICT (id) DO NOTHING;

-- 활성 완료 기록 3건 (할 일 1, 2, 3)
INSERT INTO public.todo_completions (
  id, todo_id, plan_id, idempotency_key, is_active, completed_at
) VALUES
(
  '55555555-5555-4555-8555-555555555501',
  '33333333-3333-4333-8333-333333333301',
  '11111111-1111-4111-8111-111111111101',
  'seed-complete-todo-01',
  true,
  '2026-12-09T20:20:00+09:00'
),
(
  '55555555-5555-4555-8555-555555555502',
  '33333333-3333-4333-8333-333333333302',
  '11111111-1111-4111-8111-111111111101',
  'seed-complete-todo-02',
  true,
  '2026-12-10T22:05:00+09:00'
),
(
  '55555555-5555-4555-8555-555555555503',
  '33333333-3333-4333-8333-333333333303',
  '11111111-1111-4111-8111-111111111101',
  'seed-complete-todo-03',
  true,
  '2026-12-10T10:45:00+09:00'
)
ON CONFLICT DO NOTHING;

-- 실행 기록 4건 (막힘 사유 2건 포함, 원래 계획 값 덮어쓰지 않음)
INSERT INTO public.execution_logs (
  id, todo_id, plan_id, started_at, ended_at, actual_minutes, blocker_reason, note, created_at
) VALUES
(
  '66666666-6666-4666-8666-666666666601',
  '33333333-3333-4333-8333-333333333301',
  '11111111-1111-4111-8111-111111111101',
  '2026-12-09T19:00:00+09:00',
  '2026-12-09T20:15:00+09:00',
  75,
  '수정 이력 보존 시 plans와 plan_revisions 트랜잭션 순서 분리 필요',
  'RPC 단일 트랜잭션으로 before_snapshot 캡처 후 업데이트하도록 정리',
  '2026-12-09T20:16:00+09:00'
),
(
  '66666666-6666-4666-8666-666666666602',
  '33333333-3333-4333-8333-333333333302',
  '11111111-1111-4111-8111-111111111101',
  '2026-12-10T20:30:00+09:00',
  '2026-12-10T22:00:00+09:00',
  90,
  '서로 다른 멱등 키의 동시 요청을 막기 위해 부분 유니크 인덱스 추가 필요',
  'uq_todo_active_completion 인덱스 및 FOR UPDATE 행 잠금 적용',
  '2026-12-10T22:02:00+09:00'
),
(
  '66666666-6666-4666-8666-666666666603',
  '33333333-3333-4333-8333-333333333303',
  '11111111-1111-4111-8111-111111111101',
  '2026-12-10T10:00:00+09:00',
  '2026-12-10T10:40:00+09:00',
  40,
  NULL,
  'Asia/Seoul 자정 경계 단위 테스트 작성 및 통과',
  '2026-12-10T10:42:00+09:00'
),
(
  '66666666-6666-4666-8666-666666666604',
  '33333333-3333-4333-8333-333333333304',
  '11111111-1111-4111-8111-111111111101',
  '2026-12-10T14:00:00+09:00',
  '2026-12-10T14:50:00+09:00',
  50,
  NULL,
  'textContent 전용 DOM 렌더러 설계 완료, 최종 스캔 진행 중',
  '2026-12-10T14:52:00+09:00'
)
ON CONFLICT (id) DO NOTHING;

-- Review #1: Plan #1 회고 및 개선점 도출
INSERT INTO public.reviews (
  id, plan_id, review_note, next_improvement, snapshot_metrics, created_at, updated_at
) VALUES (
  '44444444-4444-4444-8444-444444444401',
  '11111111-1111-4111-8111-111111111101',
  'DB 트랜잭션과 동시성 제약 설계는 예상보다 45분 더 소요되었고, 당일 마감인 보안 점검 항목은 미완료 상태로 지연되었다.',
  'DB 제약조건·보안 검증 작업은 초기 예상 시간 대비 +30% 여유를 선반영하고, 당일 마감 항목은 오전 중 선행 착수한다.',
  jsonb_build_object(
    'planned_count', 6,
    'completed_count', 3,
    'delayed_count', 1,
    'blocked_count', 2,
    'estimated_minutes', 360,
    'actual_minutes', 255,
    'diff_minutes', -105
  ),
  '2026-12-11T09:00:00+09:00',
  '2026-12-11T09:00:00+09:00'
) ON CONFLICT (id) DO NOTHING;

-- Plan #2: Review #1의 개선점이 반영된 다음 계획 (T06-C33)
INSERT INTO public.plans (
  id, title, category, period_start, period_end, priority,
  success_criteria, estimated_minutes, version,
  source_plan_id, source_review_id, applied_improvement,
  created_at, updated_at
) VALUES (
  '11111111-1111-4111-8111-111111111102',
  'ALEPH T07 인증(Auth+RLS) 전환 사전 설계 및 5일 기록 준비',
  'ALEPH 진행',
  '2026-12-12',
  '2026-12-17',
  'high',
  'T06 커밋 기준점을 바탕으로 가입·로그인·RLS 타인 차단 검증 및 5일 기록 규칙을 준비한다.',
  260,
  1,
  '11111111-1111-4111-8111-111111111101',
  '44444444-4444-4444-8444-444444444401',
  'DB 제약조건·보안 검증 작업은 초기 예상 시간 대비 +30% 여유를 선반영하고, 당일 마감 항목은 오전 중 선행 착수한다.',
  '2026-12-11T09:10:00+09:00',
  '2026-12-11T09:10:00+09:00'
) ON CONFLICT (id) DO NOTHING;

INSERT INTO public.plan_revisions (
  id, plan_id, revision_no, change_type, before_snapshot, after_snapshot,
  title, period_start, period_end, priority, success_criteria,
  estimated_minutes, change_reason, changed_at
) VALUES (
  '22222222-2222-4222-8222-222222222203',
  '11111111-1111-4111-8111-111111111102',
  1,
  'initial',
  NULL,
  jsonb_build_object(
    'id', '11111111-1111-4111-8111-111111111102',
    'title', 'ALEPH T07 인증(Auth+RLS) 전환 사전 설계 및 5일 기록 준비',
    'period_start', '2026-12-12',
    'period_end', '2026-12-17',
    'priority', 'high',
    'success_criteria', 'T06 커밋 기준점을 바탕으로 가입·로그인·RLS 타인 차단 검증 및 5일 기록 규칙을 준비한다.',
    'estimated_minutes', 260,
    'version', 1,
    'applied_improvement', 'DB 제약조건·보안 검증 작업은 초기 예상 시간 대비 +30% 여유를 선반영하고, 당일 마감 항목은 오전 중 선행 착수한다.'
  ),
  'ALEPH T07 인증(Auth+RLS) 전환 사전 설계 및 5일 기록 준비',
  '2026-12-12',
  '2026-12-17',
  'high',
  'T06 커밋 기준점을 바탕으로 가입·로그인·RLS 타인 차단 검증 및 5일 기록 규칙을 준비한다.',
  260,
  'Plan #1 회고 개선점을 반영해 예상 시간 +30% 버퍼 적용 등록',
  '2026-12-11T09:10:00+09:00'
) ON CONFLICT (id) DO NOTHING;

INSERT INTO public.todos (
  id, plan_id, title, description, status, due_date, priority, priority_weight,
  tags, estimated_minutes, completed_at, is_deleted, created_at, updated_at
) VALUES
(
  '33333333-3333-4333-8333-333333333307',
  '11111111-1111-4111-8111-111111111102',
  'T07 전용 RLS owner_id 정책 설계 (+30% 버퍼 반영)',
  '회고 개선점에 따라 기존 100분 예상에서 +30% 버퍼를 반영해 130분으로 배정한다.',
  'in_progress',
  '2026-12-13',
  'high',
  3,
  ARRAY['RLS', 'T07준비'],
  130,
  NULL,
  false,
  '2026-12-11T09:15:00+09:00',
  '2026-12-11T09:15:00+09:00'
),
(
  '33333333-3333-4333-8333-333333333308',
  '11111111-1111-4111-8111-111111111102',
  '합성 A/B 계정 접근 차단 테스트 시나리오 작성 (+30% 버퍼 반영)',
  '타인 데이터 요청 시 401/403 또는 빈 결과 반환 증빙 문서를 준비한다.',
  'in_progress',
  '2026-12-14',
  'medium',
  2,
  ARRAY['인증', '보안'],
  130,
  NULL,
  false,
  '2026-12-11T09:20:00+09:00',
  '2026-12-11T09:20:00+09:00'
)
ON CONFLICT (id) DO NOTHING;

-- PostgREST 스키마 캐시 즉시 갱신
NOTIFY pgrst, 'reload schema';

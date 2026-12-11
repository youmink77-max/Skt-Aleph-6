/**
 * @fileoverview Supabase PostgREST + 원자적 PostgreSQL RPC 클라이언트.
 * 공개용 Publishable 키는 JWT가 아니므로 apikey 헤더만 사용합니다.
 */

import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from '../config/supabaseConfig.js';

export class PdsApiError extends Error {
  /**
   * @param {string} message
   * @param {{ status?: number, code?: string, details?: string | null }} [meta]
   */
  constructor(message, meta = {}) {
    super(message);
    this.name = 'PdsApiError';
    this.status = meta.status ?? 0;
    this.code = meta.code ?? 'API_ERROR';
    this.details = meta.details ?? null;
  }
}

function buildHeaders(extra = {}) {
  return {
    apikey: SUPABASE_PUBLISHABLE_KEY,
    'Content-Type': 'application/json',
    ...extra
  };
}

async function request(path, options = {}) {
  const url = `${SUPABASE_URL}${path}`;
  let response;
  try {
    response = await fetch(url, {
      ...options,
      headers: buildHeaders(options.headers || {})
    });
  } catch {
    throw new PdsApiError('서버 데이터베이스에 연결하지 못했습니다. 네트워크 상태를 확인해 주세요.', {
      code: 'NETWORK_ERROR'
    });
  }

  const text = await response.text();
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { message: text };
    }
  }

  if (!response.ok) {
    const pgCode = parsed?.code || '';
    const isSchemaMissing =
      pgCode === 'PGRST205' ||
      pgCode === 'PGRST202' ||
      pgCode === '42P01' ||
      response.status === 404;
    if (isSchemaMissing) {
      throw new PdsApiError(
        '서버 DB 테이블 또는 RPC가 아직 초기화되지 않았습니다. Supabase SQL Editor에서 sql/001_pds_schema_v2.sql을 실행해 주세요.',
        { status: response.status, code: 'DB_SCHEMA_MISSING', details: parsed?.message || null }
      );
    }
    throw new PdsApiError(
      parsed?.message || `요청 처리 중 오류가 발생했습니다. (HTTP ${response.status})`,
      { status: response.status, code: pgCode || `HTTP_${response.status}`, details: parsed?.details || null }
    );
  }

  return parsed;
}

/**
 * 서버 DB에서 전체 계획·수정이력·할일·완료기록·실행기록·회고 데이터를 조회합니다.
 */
export async function fetchAllPdsData() {
  const [plans, planRevisions, todos, todoCompletions, executionLogs, reviews] = await Promise.all([
    request('/rest/v1/plans?select=*&order=created_at.asc,id.asc'),
    request('/rest/v1/plan_revisions?select=*&order=revision_no.asc,changed_at.asc'),
    request('/rest/v1/todos?select=*&is_deleted=eq.false&order=created_at.asc,id.asc'),
    request('/rest/v1/todo_completions?select=*&order=completed_at.asc,id.asc'),
    request('/rest/v1/execution_logs?select=*&order=started_at.asc,id.asc'),
    request('/rest/v1/reviews?select=*&order=updated_at.desc,created_at.desc')
  ]);

  return {
    plans: plans || [],
    planRevisions: planRevisions || [],
    todos: todos || [],
    todoCompletions: todoCompletions || [],
    executionLogs: executionLogs || [],
    reviews: reviews || []
  };
}

/**
 * 계획 생성 또는 수정 (원자적 RPC로 이전 스냅샷 보존).
 */
export async function savePlanWithRevision(payload) {
  return request('/rest/v1/rpc/rpc_create_or_update_plan', {
    method: 'POST',
    body: JSON.stringify({
      p_plan_id: payload.id || null,
      p_title: payload.title,
      p_category: payload.category || 'ALEPH 진행',
      p_period_start: payload.period_start,
      p_period_end: payload.period_end,
      p_priority: payload.priority,
      p_success_criteria: payload.success_criteria,
      p_estimated_minutes: Number(payload.estimated_minutes),
      p_change_reason: payload.change_reason || null,
      p_source_plan_id: payload.source_plan_id || null,
      p_source_review_id: payload.source_review_id || null,
      p_applied_improvement: payload.applied_improvement || null
    })
  });
}

/**
 * 할 일 신규 등록.
 */
export async function createTodo(payload) {
  const rows = await request('/rest/v1/todos', {
    method: 'POST',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify(payload)
  });
  return Array.isArray(rows) ? rows[0] : rows;
}

/**
 * 할 일 내용 수정.
 */
export async function updateTodo(todoId, patch) {
  const rows = await request(`/rest/v1/todos?id=eq.${encodeURIComponent(todoId)}`, {
    method: 'PATCH',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify({
      ...patch,
      updated_at: new Date().toISOString()
    })
  });
  return Array.isArray(rows) ? rows[0] : rows;
}

/**
 * 할 일 소프트 삭제 (is_deleted = true).
 */
export async function softDeleteTodo(todoId) {
  const now = new Date().toISOString();
  const rows = await request(`/rest/v1/todos?id=eq.${encodeURIComponent(todoId)}`, {
    method: 'PATCH',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify({
      is_deleted: true,
      deleted_at: now,
      updated_at: now
    })
  });
  return Array.isArray(rows) ? rows[0] : rows;
}

/**
 * 할 일 멱등 완료 처리 RPC.
 */
export async function completeTodoIdempotent(todoId, idempotencyKey) {
  return request('/rest/v1/rpc/rpc_complete_todo_idempotent', {
    method: 'POST',
    body: JSON.stringify({
      p_todo_id: todoId,
      p_idempotency_key: idempotencyKey
    })
  });
}

/**
 * 완료된 할 일을 진행 중으로 되돌리는 RPC.
 */
export async function reopenTodo(todoId) {
  return request('/rest/v1/rpc/rpc_reopen_todo', {
    method: 'POST',
    body: JSON.stringify({
      p_todo_id: todoId
    })
  });
}

/**
 * 실행 기록 추가 (계획·할 일 예상 값을 덮어쓰지 않음).
 */
export async function createExecutionLog(payload) {
  const rows = await request('/rest/v1/execution_logs', {
    method: 'POST',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify(payload)
  });
  return Array.isArray(rows) ? rows[0] : rows;
}

/**
 * 회고 및 다음 계획 개선점 저장 또는 업데이트.
 */
export async function saveReview(payload) {
  if (payload.id) {
    const rows = await request(`/rest/v1/reviews?id=eq.${encodeURIComponent(payload.id)}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({
        review_note: payload.review_note,
        next_improvement: payload.next_improvement,
        snapshot_metrics: payload.snapshot_metrics,
        updated_at: new Date().toISOString()
      })
    });
    return Array.isArray(rows) ? rows[0] : rows;
  }

  const rows = await request('/rest/v1/reviews', {
    method: 'POST',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify({
      plan_id: payload.plan_id,
      review_note: payload.review_note,
      next_improvement: payload.next_improvement,
      snapshot_metrics: payload.snapshot_metrics
    })
  });
  return Array.isArray(rows) ? rows[0] : rows;
}

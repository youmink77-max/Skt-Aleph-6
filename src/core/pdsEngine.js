/**
 * @fileoverview T06 Plan-Do-See 순수 도메인 엔진.
 * - Asia/Seoul 기준 날짜·시각 포맷
 * - 정렬(고정 tie-breaker: created_at ASC, id ASC)·검색·필터링
 * - 회고 7대 집계 지표 계산(T06-C28 ~ C32)
 * - 단일 JSON 파일 내보내기 직렬화(T06-C36)
 */

export const PRIORITY_LABELS = {
  high: '높음',
  medium: '보통',
  low: '낮음'
};

export const PRIORITY_WEIGHTS = {
  high: 3,
  medium: 2,
  low: 1
};

export const SORT_LABELS = {
  due_asc: '마감일 임박순 (보조: 등록순 ASC · ID ASC)',
  priority_desc: '우선순위 높은순 (보조: 등록순 ASC · ID ASC)',
  est_desc: '예상 시간 긴순 (보조: 등록순 ASC · ID ASC)',
  created_asc: '등록순 ASC (보조: ID ASC)'
};

function getKstParts(dateInput = new Date()) {
  const date = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  });
  const map = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') {
      map[part.type] = part.value;
    }
  }
  return map;
}

/**
 * 서울 시간(Asia/Seoul) 기준 YYYY-MM-DD 날짜를 반환합니다.
 * @param {Date | string | number} [dateInput]
 * @returns {string}
 */
export function getTodayKST(dateInput = new Date()) {
  const p = getKstParts(dateInput);
  if (!p) return '';
  return `${p.year}-${p.month}-${p.day}`;
}

/**
 * ISO 타임스탬프를 서울 시간 'YYYY-MM-DD HH:mm (KST)' 형식으로 변환합니다.
 * @param {string | Date} value
 * @returns {string}
 */
export function formatKstDateTime(value) {
  if (!value) return '-';
  const p = getKstParts(value);
  if (!p) return String(value);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} (KST)`;
}

/**
 * ISO 타임스탬프를 datetime-local 입력값('YYYY-MM-DDTHH:mm', KST)으로 변환합니다.
 * @param {string | Date} [value]
 * @returns {string}
 */
export function toKstDatetimeLocalInput(value = new Date()) {
  const p = getKstParts(value);
  if (!p) return '';
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

/**
 * datetime-local 입력값('YYYY-MM-DDTHH:mm')을 KST 오프셋 포함 ISO-8601 문자열로 변환합니다.
 * @param {string} localStr
 * @returns {string}
 */
export function kstInputToIso(localStr) {
  const trimmed = String(localStr || '').trim();
  if (!trimmed) return '';
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(trimmed)) {
    return `${trimmed}:00+09:00`;
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(trimmed)) {
    return `${trimmed}+09:00`;
  }
  return trimmed;
}

/**
 * 막힘 사유 문자열을 정규화합니다. 공백만 있으면 null을 반환합니다.
 * @param {string | null | undefined} value
 * @returns {string | null}
 */
export function normalizeBlockerReason(value) {
  const trimmed = String(value ?? '').trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * 쉼표 구분 태그 문자열 또는 배열을 중복 제거된 문자열 배열로 정규화합니다.
 * @param {string | string[]} input
 * @returns {string[]}
 */
export function normalizeTags(input) {
  const raw = Array.isArray(input) ? input : String(input || '').split(',');
  const seen = new Set();
  const result = [];
  for (const item of raw) {
    const clean = String(item || '').trim().replace(/^#+/, '');
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      result.push(clean);
    }
  }
  return result;
}

/**
 * 우선순위 키에 대응하는 정수 가중치를 반환합니다.
 * @param {string} priority
 * @returns {number}
 */
export function priorityWeight(priority) {
  return PRIORITY_WEIGHTS[priority] ?? 2;
}

/**
 * T06-C30 지연 판정: 삭제되지 않고 미완료이며 마감일이 서울 오늘보다 앞선 경우만 true.
 * 완료된 할 일은 마감일이 과거여도 절대 지연으로 중복 집계하지 않습니다.
 * @param {object} todo
 * @param {string} todayKst
 * @returns {boolean}
 */
export function isTodoDelayed(todo, todayKst) {
  if (!todo || todo.is_deleted) return false;
  if (todo.status === 'completed') return false;
  if (!todo.due_date || !todayKst) return false;
  return String(todo.due_date) < String(todayKst);
}

/**
 * T06-C28 ~ C32 회고 7대 집계 지표를 결정론적으로 계산합니다.
 * @param {string} planId
 * @param {Array<object>} todos
 * @param {Array<object>} executionLogs
 * @param {string} [todayKst]
 */
export function computeReviewMetrics(planId, todos = [], executionLogs = [], todayKst = getTodayKST()) {
  const activeTodos = todos.filter((t) => t.plan_id === planId && !t.is_deleted);
  const activeTodoIds = new Set(activeTodos.map((t) => t.id));
  const activeLogs = executionLogs.filter((l) => activeTodoIds.has(l.todo_id));

  const plannedCount = activeTodos.length;
  const completedTodos = activeTodos.filter((t) => t.status === 'completed');
  const delayedTodos = activeTodos.filter((t) => isTodoDelayed(t, todayKst));

  const blockedTodoIdSet = new Set();
  const blockedLogIds = [];
  for (const log of activeLogs) {
    if (normalizeBlockerReason(log.blocker_reason) !== null) {
      blockedTodoIdSet.add(log.todo_id);
      blockedLogIds.push(log.id);
    }
  }

  const estimatedMinutes = activeTodos.reduce(
    (sum, t) => sum + (Number.isFinite(Number(t.estimated_minutes)) ? Number(t.estimated_minutes) : 0),
    0
  );
  const actualMinutes = activeLogs.reduce(
    (sum, l) => sum + (Number.isFinite(Number(l.actual_minutes)) ? Number(l.actual_minutes) : 0),
    0
  );
  const diffMinutes = activeTodos.length === 0 && activeLogs.length === 0 ? 0 : actualMinutes - estimatedMinutes;

  return {
    plannedCount,
    completedCount: completedTodos.length,
    delayedCount: delayedTodos.length,
    blockedCount: blockedTodoIdSet.size,
    estimatedMinutes,
    actualMinutes,
    diffMinutes,
    evidence: {
      activeTodoIds: activeTodos.map((t) => t.id),
      completedTodoIds: completedTodos.map((t) => t.id),
      delayedTodoIds: delayedTodos.map((t) => t.id),
      blockedTodoIds: [...blockedTodoIdSet],
      blockedLogIds,
      activeLogIds: activeLogs.map((l) => l.id)
    }
  };
}

function compareAsc(a, b) {
  const sa = String(a ?? '');
  const sb = String(b ?? '');
  if (sa < sb) return -1;
  if (sa > sb) return 1;
  return 0;
}

/**
 * T06-C18 ~ C20 검색·조건별 필터·결정론 정렬(tie-breaker: created_at ASC, id ASC).
 * @param {Array<object>} todos
 * @param {Array<object>} executionLogs
 * @param {object} options
 * @param {string} [todayKst]
 */
export function filterAndSortTodos(todos = [], executionLogs = [], options = {}, todayKst = getTodayKST()) {
  const {
    planId,
    search = '',
    status = 'all',
    priority = 'all',
    tag = 'all',
    sortBy = 'due_asc'
  } = options;

  const blockedTodoSet = new Set(
    executionLogs
      .filter((l) => normalizeBlockerReason(l.blocker_reason) !== null)
      .map((l) => l.todo_id)
  );

  const keyword = String(search || '').trim().toLowerCase();

  const filtered = todos.filter((todo) => {
    if (todo.is_deleted) return false;
    if (planId && todo.plan_id !== planId) return false;

    if (status === 'in_progress' && todo.status !== 'in_progress') return false;
    if (status === 'completed' && todo.status !== 'completed') return false;
    if (status === 'delayed' && !isTodoDelayed(todo, todayKst)) return false;
    if (status === 'blocked' && !blockedTodoSet.has(todo.id)) return false;

    if (priority !== 'all' && todo.priority !== priority) return false;

    if (tag !== 'all') {
      const tags = Array.isArray(todo.tags) ? todo.tags : [];
      if (!tags.includes(tag)) return false;
    }

    if (keyword) {
      const hay = [
        todo.title || '',
        todo.description || '',
        ...(Array.isArray(todo.tags) ? todo.tags : [])
      ]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(keyword)) return false;
    }

    return true;
  });

  const sorted = [...filtered].sort((a, b) => {
    let cmp = 0;
    if (sortBy === 'due_asc') {
      cmp = compareAsc(a.due_date, b.due_date);
    } else if (sortBy === 'priority_desc') {
      const wa = Number(a.priority_weight ?? priorityWeight(a.priority));
      const wb = Number(b.priority_weight ?? priorityWeight(b.priority));
      cmp = wb - wa;
    } else if (sortBy === 'est_desc') {
      cmp = Number(b.estimated_minutes || 0) - Number(a.estimated_minutes || 0);
    }

    if (cmp !== 0) return cmp;
    const createdCmp = compareAsc(a.created_at, b.created_at);
    if (createdCmp !== 0) return createdCmp;
    return compareAsc(a.id, b.id);
  });

  return sorted;
}

/**
 * 화면에 표시할 정렬 기준 문구를 반환합니다.
 * @param {string} sortBy
 * @returns {string}
 */
export function getSortDescription(sortBy) {
  return SORT_LABELS[sortBy] || SORT_LABELS.due_asc;
}

/**
 * 시간 분 차이를 '+45분' / '-105분' / '0분' 형태로 포맷합니다.
 * @param {number} minutes
 * @returns {string}
 */
export function formatSignedMinutes(minutes) {
  const n = Number(minutes || 0);
  if (n > 0) return `+${n}분`;
  if (n < 0) return `${n}분`;
  return '0분';
}

/**
 * T06-C36 단일 파일 내보내기 JSON 객체를 생성합니다.
 * contracts/pds-schema-v2.json의 export_contract.top_level_keys와 정확히 일치합니다.
 * @param {object} data
 * @param {string} [todayKst]
 */
export function buildExportPayload(data, todayKst = getTodayKST()) {
  const plans = data.plans || [];
  const todos = data.todos || [];
  const executionLogs = data.executionLogs || [];

  const computedSummaries = plans.map((plan) => ({
    plan_id: plan.id,
    plan_title: plan.title,
    ...computeReviewMetrics(plan.id, todos, executionLogs, todayKst)
  }));

  return {
    contract_version: 'pds-schema-v2',
    exported_at_kst: formatKstDateTime(new Date()),
    timezone: 'Asia/Seoul',
    plans,
    plan_revisions: data.planRevisions || [],
    todos,
    todo_completions: data.todoCompletions || [],
    execution_logs: executionLogs,
    reviews: data.reviews || [],
    computed_summaries: computedSummaries
  };
}

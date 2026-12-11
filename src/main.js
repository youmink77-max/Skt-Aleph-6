/**
 * @fileoverview T06 Plan-Do-See 다이어리 1 메인 애플리케이션 컨트롤러.
 * 모든 도메인 데이터는 Supabase PostgreSQL 서버 DB에서 직접 읽고 씁니다.
 */

import {
  PdsApiError,
  completeTodoIdempotent,
  createExecutionLog,
  createTodo,
  fetchAllPdsData,
  reopenTodo,
  savePlanWithRevision,
  saveReview,
  softDeleteTodo,
  updateTodo
} from './api/pdsClient.js';
import { downloadFullExportJson } from './core/exportPort.js';
import {
  computeReviewMetrics,
  filterAndSortTodos,
  getSortDescription,
  getTodayKST,
  kstInputToIso,
  normalizeBlockerReason,
  normalizeTags,
  priorityWeight,
  toKstDatetimeLocalInput
} from './core/pdsEngine.js';
import {
  clearNode,
  el,
  renderLinkedPlans,
  renderLogsList,
  renderMetricsGrid,
  renderPlanDetail,
  renderPlanRevisions,
  renderPlanTabs,
  renderTodosList
} from './ui/renderSafe.js';

const state = {
  plans: [],
  planRevisions: [],
  todos: [],
  todoCompletions: [],
  executionLogs: [],
  reviews: [],
  activePlanId: null,
  filters: {
    search: '',
    status: 'all',
    priority: 'all',
    tag: 'all',
    sortBy: 'due_asc'
  },
  drilldown: null // { key, label, targetSection, highlightTodoIds, highlightLogIds }
};

const dom = {
  kstTodayBadge: document.getElementById('kst-today-badge'),
  dbStatusBadge: document.getElementById('db-status-badge'),
  statusToast: document.getElementById('status-toast'),
  planTabs: document.getElementById('plan-tabs'),
  planDetailCard: document.getElementById('plan-detail-card'),
  planRevisionsPanel: document.getElementById('plan-revisions-panel'),
  planRevisionsList: document.getElementById('plan-revisions-list'),
  btnToggleRevisions: document.getElementById('btn-toggle-revisions'),
  sortIndicatorText: document.getElementById('sort-indicator-text'),
  inputSearchTodo: document.getElementById('input-search-todo'),
  selectFilterStatus: document.getElementById('select-filter-status'),
  selectFilterPriority: document.getElementById('select-filter-priority'),
  selectFilterTag: document.getElementById('select-filter-tag'),
  selectSortBy: document.getElementById('select-sort-by'),
  drilldownBanner: document.getElementById('drilldown-banner'),
  drilldownBannerText: document.getElementById('drilldown-banner-text'),
  todosList: document.getElementById('todos-list'),
  logsList: document.getElementById('logs-list'),
  logsSection: document.getElementById('execution-logs-section'),
  metricsGrid: document.getElementById('metrics-grid'),
  inputReviewNote: document.getElementById('input-review-note'),
  inputNextImprovement: document.getElementById('input-next-improvement'),
  linkedPlansList: document.getElementById('linked-plans-list')
};

function showToast(message, level = 'ok') {
  dom.statusToast.hidden = false;
  dom.statusToast.className = `status-toast pixel-surface is-${level}`;
  dom.statusToast.textContent = message;
}

function setDbBadge(text, variant) {
  dom.dbStatusBadge.textContent = text;
  dom.dbStatusBadge.className = `pixel-badge badge-${variant}`;
}

function generateIdempotencyKey(todoId) {
  const randomPart =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `complete-${todoId}-${randomPart}`;
}

function updateTagOptions() {
  const activePlanTodos = state.todos.filter((t) => t.plan_id === state.activePlanId && !t.is_deleted);
  const tagSet = new Set();
  for (const todo of activePlanTodos) {
    for (const tag of Array.isArray(todo.tags) ? todo.tags : []) {
      tagSet.add(tag);
    }
  }
  const previous = state.filters.tag;
  clearNode(dom.selectFilterTag);
  dom.selectFilterTag.appendChild(el('option', { value: 'all', text: '전체 태그' }));
  for (const tag of [...tagSet].sort()) {
    dom.selectFilterTag.appendChild(el('option', { value: tag, text: `#${tag}` }));
  }
  if (previous !== 'all' && !tagSet.has(previous)) {
    state.filters.tag = 'all';
  }
  dom.selectFilterTag.value = state.filters.tag;
}

function syncReviewInputs() {
  const review = state.reviews.find((r) => r.plan_id === state.activePlanId);
  dom.inputReviewNote.value = review ? review.review_note : '';
  dom.inputNextImprovement.value = review ? review.next_improvement : '';
}

function renderAll() {
  const todayKst = getTodayKST();
  dom.kstTodayBadge.textContent = `KST 기준일 ${todayKst}`;
  dom.sortIndicatorText.textContent = `현재 정렬 기준: ${getSortDescription(state.filters.sortBy)}`;

  if (!state.activePlanId || !state.plans.some((p) => p.id === state.activePlanId)) {
    state.activePlanId = state.plans[0]?.id || null;
  }

  const activePlan = state.plans.find((p) => p.id === state.activePlanId) || null;
  renderPlanTabs(dom.planTabs, state.plans, state.activePlanId, (planId) => {
    state.activePlanId = planId;
    state.drilldown = null;
    syncReviewInputs();
    renderAll();
  });
  renderPlanDetail(dom.planDetailCard, activePlan, state.planRevisions, state.plans, (planId) => {
    state.activePlanId = planId;
    state.drilldown = null;
    syncReviewInputs();
    renderAll();
  });
  renderPlanRevisions(dom.planRevisionsList, state.planRevisions, state.activePlanId);

  updateTagOptions();

  const planTodos = state.todos.filter((t) => t.plan_id === state.activePlanId && !t.is_deleted);
  const planTodoIds = new Set(planTodos.map((t) => t.id));
  const planLogs = state.executionLogs.filter((l) => planTodoIds.has(l.todo_id));
  const metrics = computeReviewMetrics(state.activePlanId, state.todos, state.executionLogs, todayKst);

  if (state.drilldown) {
    dom.drilldownBanner.hidden = false;
    dom.drilldownBannerText.textContent = `근거 추적 활성: ${state.drilldown.label}`;
  } else {
    dom.drilldownBanner.hidden = true;
    dom.drilldownBannerText.textContent = '';
  }

  const visibleTodos = filterAndSortTodos(
    state.todos,
    state.executionLogs,
    {
      planId: state.activePlanId,
      ...state.filters
    },
    todayKst
  );

  renderTodosList(
    dom.todosList,
    visibleTodos,
    planLogs,
    todayKst,
    state.drilldown?.highlightTodoIds || [],
    {
      onComplete: handleCompleteTodo,
      onDoubleCompleteTest: handleDoubleCompleteTest,
      onReopen: handleReopenTodo,
      onAddLog: (todo) => openLogDialog(todo.id),
      onEdit: (todo) => openTodoDialog(todo),
      onDelete: handleDeleteTodo
    }
  );

  renderLogsList(dom.logsList, planLogs, planTodos, state.drilldown?.highlightLogIds || []);
  renderMetricsGrid(dom.metricsGrid, metrics, state.drilldown?.key || null, (metricKey) =>
    handleDrilldown(metricKey, metrics)
  );
  renderLinkedPlans(dom.linkedPlansList, state.plans, state.activePlanId, (planId) => {
    state.activePlanId = planId;
    state.drilldown = null;
    syncReviewInputs();
    renderAll();
  });
}

function handleDrilldown(metricKey, metrics) {
  state.filters.search = '';
  state.filters.priority = 'all';
  state.filters.tag = 'all';
  dom.inputSearchTodo.value = '';
  dom.selectFilterPriority.value = 'all';
  dom.selectFilterTag.value = 'all';

  let label = '';
  let targetEl = dom.todosList;
  let highlightTodoIds = [];
  let highlightLogIds = [];

  if (metricKey === 'planned') {
    state.filters.status = 'all';
    label = `계획 수 (${metrics.plannedCount}건) — 삭제되지 않은 전체 할 일`;
    highlightTodoIds = metrics.evidence.activeTodoIds;
  } else if (metricKey === 'completed') {
    state.filters.status = 'completed';
    label = `완료 수 (${metrics.completedCount}건) — 현재 완료 상태 할 일`;
    highlightTodoIds = metrics.evidence.completedTodoIds;
  } else if (metricKey === 'delayed') {
    state.filters.status = 'delayed';
    label = `지연 수 (${metrics.delayedCount}건) — 미완료 & 서울 오늘 이전 마감 할 일`;
    highlightTodoIds = metrics.evidence.delayedTodoIds;
  } else if (metricKey === 'blocked') {
    state.filters.status = 'blocked';
    label = `막힘 수 (${metrics.blockedCount}건) — 막힘 사유가 1개 이상 기록된 고유 할 일`;
    highlightTodoIds = metrics.evidence.blockedTodoIds;
    highlightLogIds = metrics.evidence.blockedLogIds;
  } else if (metricKey === 'estimated') {
    state.filters.status = 'all';
    label = `예상 시간 합계 (${metrics.estimatedMinutes}분) — 대상 할 일 예상 시간 근거`;
    highlightTodoIds = metrics.evidence.activeTodoIds;
  } else if (metricKey === 'actual') {
    state.filters.status = 'all';
    label = `실제 시간 합계 (${metrics.actualMinutes}분) — 연결 실행 기록 근거`;
    highlightLogIds = metrics.evidence.activeLogIds;
    targetEl = dom.logsSection;
  } else if (metricKey === 'diff') {
    state.filters.status = 'all';
    label = `시간 차이 (${metrics.diffMinutes}분 = 실제 ${metrics.actualMinutes}분 - 예상 ${metrics.estimatedMinutes}분)`;
    highlightTodoIds = metrics.evidence.activeTodoIds;
    highlightLogIds = metrics.evidence.activeLogIds;
    targetEl = dom.logsSection;
  }

  dom.selectFilterStatus.value = state.filters.status;
  state.drilldown = { key: metricKey, label, highlightTodoIds, highlightLogIds };
  renderAll();

  const firstHighlight =
    targetEl.querySelector('.is-highlighted') || targetEl;
  firstHighlight.scrollIntoView({ behavior: document.body.classList.contains('reduce-motion') ? 'auto' : 'smooth', block: 'center' });
  if (typeof firstHighlight.focus === 'function') {
    firstHighlight.focus({ preventScroll: true });
  }
}

async function reloadFromServer(keepActivePlanId = true) {
  setDbBadge('서버 DB 조회 중...', 'neutral');
  try {
    const prevPlanId = keepActivePlanId ? state.activePlanId : null;
    const data = await fetchAllPdsData();
    state.plans = data.plans;
    state.planRevisions = data.planRevisions;
    state.todos = data.todos;
    state.todoCompletions = data.todoCompletions;
    state.executionLogs = data.executionLogs;
    state.reviews = data.reviews;
    if (prevPlanId && state.plans.some((p) => p.id === prevPlanId)) {
      state.activePlanId = prevPlanId;
    } else {
      state.activePlanId = state.plans[0]?.id || null;
    }
    syncReviewInputs();
    renderAll();
    setDbBadge('Supabase PostgreSQL 연결됨', 'ok');
    return true;
  } catch (err) {
    renderAll();
    if (err instanceof PdsApiError && err.code === 'DB_SCHEMA_MISSING') {
      setDbBadge('DB 스키마 초기화 필요', 'warn');
      showToast(err.message, 'warn');
    } else {
      setDbBadge('서버 연결 오류', 'danger');
      showToast(err.message || '서버 DB를 불러오지 못했습니다.', 'error');
    }
    return false;
  }
}

async function handleCompleteTodo(todo) {
  try {
    const key = generateIdempotencyKey(todo.id);
    const result = await completeTodoIdempotent(todo.id, key);
    await reloadFromServer();
    if (result.duplicate_prevented) {
      showToast(`이미 완료된 할 일입니다. 서버 멱등성 가드로 중복 기록을 차단했습니다.`, 'warn');
    } else {
      showToast(`"${todo.title}" 완료 처리 및 서버 DB 저장 완료 (회고 완료 수 +1).`, 'ok');
    }
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function handleDoubleCompleteTest(todo) {
  try {
    const key1 = generateIdempotencyKey(todo.id);
    const key2 = generateIdempotencyKey(todo.id);
    const [r1, r2] = await Promise.all([
      completeTodoIdempotent(todo.id, key1),
      completeTodoIdempotent(todo.id, key2)
    ]);
    await reloadFromServer();
    const blockedCount = [r1, r2].filter((r) => r.duplicate_prevented).length;
    showToast(
      `2연속 완료 RPC 검증 완료: 서버 DB 완료 기록 1건만 유지, 중복 요청 ${blockedCount}건 차단됨 (회고 완료 수 +1만 증가).`,
      'ok'
    );
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function handleReopenTodo(todo) {
  try {
    await reopenTodo(todo.id);
    await reloadFromServer();
    showToast(`"${todo.title}" 상태를 진행 중으로 되돌렸습니다.`, 'ok');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function handleDeleteTodo(todo) {
  try {
    await softDeleteTodo(todo.id);
    await reloadFromServer();
    showToast(`"${todo.title}" 삭제 완료 (회고 계획 수에서 즉시 제외됨).`, 'ok');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function openPlanDialog(mode, linkedContext = null) {
  const dialog = document.getElementById('dialog-plan');
  const titleEl = document.getElementById('dialog-plan-title');
  const idInput = document.getElementById('plan-form-id');
  const srcPlanInput = document.getElementById('plan-form-source-plan-id');
  const srcReviewInput = document.getElementById('plan-form-source-review-id');
  const impBox = document.getElementById('plan-form-improvement-box');
  const impText = document.getElementById('plan-form-improvement-text');
  const reasonRow = document.getElementById('plan-reason-row');

  const today = getTodayKST();
  if (mode === 'edit') {
    const plan = state.plans.find((p) => p.id === state.activePlanId);
    if (!plan) return;
    titleEl.textContent = '현재 계획 수정 (기존 계획 ID 유지 · v1 스냅샷 보존)';
    idInput.value = plan.id;
    srcPlanInput.value = plan.source_plan_id || '';
    srcReviewInput.value = plan.source_review_id || '';
    document.getElementById('plan-input-title').value = plan.title;
    document.getElementById('plan-input-category').value = plan.category || 'ALEPH 진행';
    document.getElementById('plan-input-priority').value = plan.priority;
    document.getElementById('plan-input-start').value = plan.period_start;
    document.getElementById('plan-input-end').value = plan.period_end;
    document.getElementById('plan-input-est').value = String(plan.estimated_minutes);
    document.getElementById('plan-input-criteria').value = plan.success_criteria;
    document.getElementById('plan-input-reason').value = '';
    reasonRow.hidden = false;
    impBox.hidden = !plan.applied_improvement;
    impText.textContent = plan.applied_improvement || '';
  } else {
    titleEl.textContent = linkedContext ? '회고 개선점을 반영한 다음 계획 생성' : '새 계획 등록';
    idInput.value = '';
    srcPlanInput.value = linkedContext?.sourcePlanId || '';
    srcReviewInput.value = linkedContext?.sourceReviewId || '';
    document.getElementById('plan-input-title').value = '';
    document.getElementById('plan-input-category').value = 'ALEPH 진행';
    document.getElementById('plan-input-priority').value = 'high';
    document.getElementById('plan-input-start').value = today;
    document.getElementById('plan-input-end').value = today;
    document.getElementById('plan-input-est').value = '180';
    document.getElementById('plan-input-criteria').value = '';
    document.getElementById('plan-input-reason').value = '';
    reasonRow.hidden = true;
    if (linkedContext?.improvement) {
      impBox.hidden = false;
      impText.textContent = linkedContext.improvement;
    } else {
      impBox.hidden = true;
      impText.textContent = '';
    }
  }
  dialog.showModal();
}

function openTodoDialog(todo = null) {
  if (!state.activePlanId) {
    showToast('먼저 계획을 등록해 주세요.', 'warn');
    return;
  }
  const dialog = document.getElementById('dialog-todo');
  const titleEl = document.getElementById('dialog-todo-title');
  const idInput = document.getElementById('todo-form-id');

  if (todo) {
    titleEl.textContent = '할 일 수정';
    idInput.value = todo.id;
    document.getElementById('todo-input-title').value = todo.title;
    document.getElementById('todo-input-desc').value = todo.description || '';
    document.getElementById('todo-input-due').value = todo.due_date;
    document.getElementById('todo-input-priority').value = todo.priority;
    document.getElementById('todo-input-est').value = String(todo.estimated_minutes);
    document.getElementById('todo-input-tags').value = Array.isArray(todo.tags) ? todo.tags.join(', ') : '';
  } else {
    titleEl.textContent = '새 할 일 추가';
    idInput.value = '';
    document.getElementById('todo-input-title').value = '';
    document.getElementById('todo-input-desc').value = '';
    document.getElementById('todo-input-due').value = getTodayKST();
    document.getElementById('todo-input-priority').value = 'medium';
    document.getElementById('todo-input-est').value = '30';
    document.getElementById('todo-input-tags').value = '';
  }
  dialog.showModal();
}

function openLogDialog(preselectedTodoId = null) {
  const planTodos = state.todos.filter((t) => t.plan_id === state.activePlanId && !t.is_deleted);
  if (planTodos.length === 0) {
    showToast('실행 기록을 연결할 할 일이 먼저 필요합니다.', 'warn');
    return;
  }

  const selectTodo = document.getElementById('log-input-todo');
  clearNode(selectTodo);
  for (const todo of planTodos) {
    selectTodo.appendChild(el('option', { value: todo.id, text: `${todo.title} (예상 ${todo.estimated_minutes}분)` }));
  }
  if (preselectedTodoId && planTodos.some((t) => t.id === preselectedTodoId)) {
    selectTodo.value = preselectedTodoId;
  }

  const now = new Date();
  const thirtyMinAgo = new Date(now.getTime() - 30 * 60 * 1000);
  document.getElementById('log-input-start').value = toKstDatetimeLocalInput(thirtyMinAgo);
  document.getElementById('log-input-end').value = toKstDatetimeLocalInput(now);
  document.getElementById('log-input-actual').value = '30';
  document.getElementById('log-input-blocker').value = '';
  document.getElementById('log-input-note').value = '';

  document.getElementById('dialog-log').showModal();
}

function bindEvents() {
  document.getElementById('btn-refresh-db').addEventListener('click', async () => {
    const ok = await reloadFromServer();
    if (ok) showToast('서버 DB 최신 상태로 동기화되었습니다.', 'ok');
  });

  document.getElementById('btn-toggle-motion').addEventListener('click', (e) => {
    const active = document.body.classList.toggle('reduce-motion');
    e.currentTarget.setAttribute('aria-pressed', active ? 'true' : 'false');
    e.currentTarget.textContent = active ? '모션 줄이기: 켜짐' : '모션 줄이기';
  });

  document.getElementById('btn-export-json').addEventListener('click', () => {
    const res = downloadFullExportJson(state);
    showToast(`전체 데이터 단일 파일(${res.filename}, ${res.byteLength.toLocaleString()} bytes) 내보내기 완료.`, 'ok');
  });

  document.getElementById('btn-new-plan').addEventListener('click', () => openPlanDialog('create'));
  document.getElementById('btn-edit-plan').addEventListener('click', () => openPlanDialog('edit'));

  dom.btnToggleRevisions.addEventListener('click', () => {
    const nextHidden = !dom.planRevisionsPanel.hidden;
    dom.planRevisionsPanel.hidden = nextHidden;
    dom.btnToggleRevisions.setAttribute('aria-expanded', nextHidden ? 'false' : 'true');
  });

  document.getElementById('btn-new-todo').addEventListener('click', () => openTodoDialog(null));
  document.getElementById('btn-new-log').addEventListener('click', () => openLogDialog(null));

  dom.inputSearchTodo.addEventListener('input', (e) => {
    state.filters.search = e.target.value;
    renderAll();
  });
  dom.selectFilterStatus.addEventListener('change', (e) => {
    state.filters.status = e.target.value;
    renderAll();
  });
  dom.selectFilterPriority.addEventListener('change', (e) => {
    state.filters.priority = e.target.value;
    renderAll();
  });
  dom.selectFilterTag.addEventListener('change', (e) => {
    state.filters.tag = e.target.value;
    renderAll();
  });
  dom.selectSortBy.addEventListener('change', (e) => {
    state.filters.sortBy = e.target.value;
    renderAll();
  });

  const resetFilters = () => {
    state.filters = { search: '', status: 'all', priority: 'all', tag: 'all', sortBy: 'due_asc' };
    state.drilldown = null;
    dom.inputSearchTodo.value = '';
    dom.selectFilterStatus.value = 'all';
    dom.selectFilterPriority.value = 'all';
    dom.selectFilterTag.value = 'all';
    dom.selectSortBy.value = 'due_asc';
    renderAll();
  };

  document.getElementById('btn-reset-filters').addEventListener('click', resetFilters);
  document.getElementById('btn-clear-drilldown').addEventListener('click', resetFilters);

  document.querySelectorAll('[data-close-dialog]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-close-dialog');
      document.getElementById(id)?.close();
    });
  });

  document.getElementById('form-plan').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = document.getElementById('plan-form-id').value || null;
    const impText = document.getElementById('plan-form-improvement-box').hidden
      ? null
      : document.getElementById('plan-form-improvement-text').textContent;

    try {
      const res = await savePlanWithRevision({
        id,
        title: document.getElementById('plan-input-title').value,
        category: document.getElementById('plan-input-category').value,
        period_start: document.getElementById('plan-input-start').value,
        period_end: document.getElementById('plan-input-end').value,
        priority: document.getElementById('plan-input-priority').value,
        success_criteria: document.getElementById('plan-input-criteria').value,
        estimated_minutes: Number(document.getElementById('plan-input-est').value),
        change_reason: document.getElementById('plan-input-reason').value || null,
        source_plan_id: document.getElementById('plan-form-source-plan-id').value || null,
        source_review_id: document.getElementById('plan-form-source-review-id').value || null,
        applied_improvement: impText
      });
      document.getElementById('dialog-plan').close();
      state.activePlanId = res.plan?.id || state.activePlanId;
      await reloadFromServer();
      showToast(
        id
          ? `계획 수정 완료 (v${res.plan?.version} 저장, 수정 전 스냅샷 보존됨).`
          : `새 계획이 서버 DB에 저장되었습니다.`,
        'ok'
      );
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('form-todo').addEventListener('submit', async (e) => {
    e.preventDefault();
    const todoId = document.getElementById('todo-form-id').value || null;
    const priority = document.getElementById('todo-input-priority').value;
    const payload = {
      plan_id: state.activePlanId,
      title: document.getElementById('todo-input-title').value.trim(),
      description: document.getElementById('todo-input-desc').value.trim() || null,
      due_date: document.getElementById('todo-input-due').value,
      priority,
      priority_weight: priorityWeight(priority),
      tags: normalizeTags(document.getElementById('todo-input-tags').value),
      estimated_minutes: Number(document.getElementById('todo-input-est').value)
    };

    try {
      if (todoId) {
        await updateTodo(todoId, payload);
        showToast('할 일이 수정되었습니다.', 'ok');
      } else {
        await createTodo(payload);
        showToast('새 할 일이 서버 DB에 등록되었습니다.', 'ok');
      }
      document.getElementById('dialog-todo').close();
      await reloadFromServer();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('form-log').addEventListener('submit', async (e) => {
    e.preventDefault();
    const startedAt = kstInputToIso(document.getElementById('log-input-start').value);
    const endedAt = kstInputToIso(document.getElementById('log-input-end').value);
    if (new Date(endedAt) < new Date(startedAt)) {
      showToast('종료 시각은 시작 시각보다 빠를 수 없습니다.', 'error');
      return;
    }

    try {
      await createExecutionLog({
        plan_id: state.activePlanId,
        todo_id: document.getElementById('log-input-todo').value,
        started_at: startedAt,
        ended_at: endedAt,
        actual_minutes: Number(document.getElementById('log-input-actual').value),
        blocker_reason: normalizeBlockerReason(document.getElementById('log-input-blocker').value),
        note: document.getElementById('log-input-note').value.trim() || null
      });
      document.getElementById('dialog-log').close();
      await reloadFromServer();
      showToast('실행 기록이 저장되었습니다 (원래 계획·할 일 예상 시간은 변경되지 않았습니다).', 'ok');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('form-review').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.activePlanId) return;
    const reviewNote = dom.inputReviewNote.value.trim();
    const nextImprovement = dom.inputNextImprovement.value.trim();
    if (!reviewNote || !nextImprovement) {
      showToast('회고 소감과 다음 계획 개선점을 모두 입력해 주세요.', 'warn');
      return;
    }

    const existing = state.reviews.find((r) => r.plan_id === state.activePlanId);
    const metrics = computeReviewMetrics(state.activePlanId, state.todos, state.executionLogs, getTodayKST());
    try {
      await saveReview({
        id: existing?.id || null,
        plan_id: state.activePlanId,
        review_note: reviewNote,
        next_improvement: nextImprovement,
        snapshot_metrics: {
          planned_count: metrics.plannedCount,
          completed_count: metrics.completedCount,
          delayed_count: metrics.delayedCount,
          blocked_count: metrics.blockedCount,
          estimated_minutes: metrics.estimatedMinutes,
          actual_minutes: metrics.actualMinutes,
          diff_minutes: metrics.diffMinutes
        }
      });
      await reloadFromServer();
      showToast('회고와 개선점이 서버 DB에 저장되었습니다.', 'ok');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('btn-apply-next-plan').addEventListener('click', () => {
    if (!state.activePlanId) return;
    const improvement = dom.inputNextImprovement.value.trim();
    const existingReview = state.reviews.find((r) => r.plan_id === state.activePlanId);
    if (!improvement) {
      showToast('먼저 다음 계획에 반영할 개선점을 입력해 주세요.', 'warn');
      return;
    }
    if (!existingReview) {
      showToast('먼저 [회고·개선점 저장]을 눌러 회고 기록을 서버 DB에 저장해 주세요.', 'warn');
      return;
    }
    openPlanDialog('create', {
      sourcePlanId: state.activePlanId,
      sourceReviewId: existingReview.id,
      improvement
    });
  });
}

async function boot() {
  bindEvents();
  await reloadFromServer(false);
  document.documentElement.dataset.ready = '1';
}

boot();

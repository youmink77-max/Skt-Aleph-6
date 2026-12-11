/**
 * @fileoverview XSS 차단 전용 안전 DOM 렌더러 (T06-C57).
 * 모든 동적 텍스트는 textContent / createTextNode로만 주입하며
 * HTML 문자열 직접 삽입 API를 일절 사용하지 않습니다.
 */

import {
  PRIORITY_LABELS,
  formatKstDateTime,
  formatSignedMinutes,
  isTodoDelayed,
  normalizeBlockerReason
} from '../core/pdsEngine.js';

/**
 * 안전한 DOM 요소를 생성합니다.
 * @param {string} tag
 * @param {Record<string, any>} [attrs]
 * @param {Array<Node | string | null | undefined>} [children]
 * @returns {HTMLElement}
 */
export function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, val] of Object.entries(attrs || {})) {
    if (val === undefined || val === null || val === false) continue;
    if (key === 'className') {
      node.className = String(val);
    } else if (key === 'text') {
      node.textContent = String(val);
    } else if (key === 'dataset' && typeof val === 'object') {
      for (const [dk, dv] of Object.entries(val)) {
        if (dv !== undefined && dv !== null) {
          node.dataset[dk] = String(dv);
        }
      }
    } else if (key.startsWith('on') && typeof val === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), val);
    } else if (val === true) {
      node.setAttribute(key, '');
    } else {
      node.setAttribute(key, String(val));
    }
  }

  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === null || child === undefined || child === false) continue;
    if (typeof child === 'string' || typeof child === 'number') {
      node.appendChild(document.createTextNode(String(child)));
    } else if (child instanceof Node) {
      node.appendChild(child);
    }
  }
  return node;
}

export function clearNode(container) {
  while (container.firstChild) {
    container.removeChild(container.firstChild);
  }
}

function makeBadge(text, variant = 'neutral') {
  return el('span', { className: `pixel-badge badge-${variant}`, text });
}

export function renderPlanTabs(container, plans, activePlanId, onSelectPlan) {
  clearNode(container);
  if (plans.length === 0) {
    container.appendChild(el('div', { className: 'empty-box', text: '등록된 계획이 없습니다. [+ 새 계획] 버튼으로 시작해 주세요.' }));
    return;
  }

  plans.forEach((plan, index) => {
    const selected = plan.id === activePlanId;
    const label = `계획 #${index + 1} (v${plan.version || 1}) · ${plan.title}`;
    const btn = el('button', {
      type: 'button',
      className: 'plan-tab',
      role: 'tab',
      'aria-selected': selected ? 'true' : 'false',
      text: label,
      onClick: () => onSelectPlan(plan.id)
    });
    container.appendChild(btn);
  });
}

export function renderPlanDetail(container, plan, revisions, allPlans, onSelectPlan) {
  clearNode(container);
  if (!plan) {
    container.appendChild(el('div', { className: 'empty-box', text: '선택된 계획이 없습니다.' }));
    return;
  }

  const planRevs = revisions.filter((r) => r.plan_id === plan.id);
  const metaGrid = el('div', { className: 'plan-meta-grid' }, [
    el('div', { className: 'meta-cell' }, [
      el('span', { className: 'meta-label', text: '계획 ID · 버전' }),
      el('span', { className: 'meta-value', text: `${plan.id.slice(0, 8)}… (v${plan.version} · 이력 ${planRevs.length}건)` })
    ]),
    el('div', { className: 'meta-cell' }, [
      el('span', { className: 'meta-label', text: '기간 (KST)' }),
      el('span', { className: 'meta-value', text: `${plan.period_start} ~ ${plan.period_end}` })
    ]),
    el('div', { className: 'meta-cell' }, [
      el('span', { className: 'meta-label', text: '우선순위 · 분류' }),
      el('span', { className: 'meta-value', text: `${PRIORITY_LABELS[plan.priority] || plan.priority} · ${plan.category || 'ALEPH 진행'}` })
    ]),
    el('div', { className: 'meta-cell' }, [
      el('span', { className: 'meta-label', text: '계획 예상 시간' }),
      el('span', { className: 'meta-value', text: `${plan.estimated_minutes}분` })
    ])
  ]);

  const criteriaBox = el('div', { className: 'plan-criteria-box' }, [
    el('strong', { text: '성공 기준: ' }),
    el('span', { text: plan.success_criteria })
  ]);

  container.appendChild(metaGrid);
  container.appendChild(criteriaBox);

  if (plan.applied_improvement) {
    const sourcePlan = allPlans.find((p) => p.id === plan.source_plan_id);
    const impBanner = el('div', { className: 'improvement-banner' }, [
      makeBadge('회고 개선점 반영됨', 'tint'),
      document.createTextNode(' '),
      el('strong', { text: sourcePlan ? `[출처: ${sourcePlan.title}] ` : '[이전 회고 출처] ' }),
      el('span', { text: plan.applied_improvement }),
      sourcePlan
        ? el('button', {
            type: 'button',
            className: 'btn btn-small btn-outline',
            style: 'margin-left: 8px;',
            text: '원본 계획 보기',
            onClick: () => onSelectPlan(sourcePlan.id)
          })
        : null
    ]);
    container.appendChild(impBanner);
  }
}

export function renderPlanRevisions(container, revisions, planId) {
  clearNode(container);
  const rows = revisions
    .filter((r) => r.plan_id === planId)
    .sort((a, b) => Number(a.revision_no) - Number(b.revision_no));

  if (rows.length === 0) {
    container.appendChild(el('div', { className: 'empty-box', text: '보존된 수정 이력이 없습니다.' }));
    return;
  }

  for (const rev of rows) {
    const before = rev.before_snapshot;
    const item = el('article', { className: 'revision-item' }, [
      el('div', { className: 'log-head' }, [
        el('span', { text: `v${rev.revision_no} · ${rev.change_type === 'initial' ? '최초 원본' : '수정본'}` }),
        el('span', { className: 'log-meta', text: formatKstDateTime(rev.changed_at) })
      ]),
      el('div', { className: 'log-meta', text: `사유: ${rev.change_reason || '-'}` }),
      before
        ? el('div', { className: 'revision-diff-row' }, [
            el('strong', { text: '수정 전(보존됨): ' }),
            el('span', {
              text: `예상 ${before.estimated_minutes}분 | 우선순위 ${PRIORITY_LABELS[before.priority] || before.priority} | 성공기준: ${before.success_criteria}`
            })
          ])
        : null,
      el('div', { className: 'revision-diff-row' }, [
        el('strong', { text: before ? '수정 후: ' : '등록 스냅샷: ' }),
        el('span', {
          text: `예상 ${rev.estimated_minutes}분 | 우선순위 ${PRIORITY_LABELS[rev.priority] || rev.priority} | 성공기준: ${rev.success_criteria}`
        })
      ])
    ]);
    container.appendChild(item);
  }
}

export function renderTodosList(container, todos, executionLogs, todayKst, highlightTodoIds, handlers) {
  clearNode(container);
  if (todos.length === 0) {
    container.appendChild(el('div', { className: 'empty-box', text: '조건에 맞는 할 일이 없습니다.' }));
    return;
  }

  const highlightSet = new Set(highlightTodoIds || []);

  for (const todo of todos) {
    const logsForTodo = executionLogs.filter((l) => l.todo_id === todo.id);
    const actualSum = logsForTodo.reduce((s, l) => s + Number(l.actual_minutes || 0), 0);
    const delayed = isTodoDelayed(todo, todayKst);
    const blockerCount = logsForTodo.filter((l) => normalizeBlockerReason(l.blocker_reason) !== null).length;

    const cardClasses = ['todo-card'];
    if (todo.status === 'completed') cardClasses.push('is-completed');
    if (highlightSet.has(todo.id)) cardClasses.push('is-highlighted');

    const badges = [
      todo.status === 'completed' ? makeBadge('완료', 'ok') : makeBadge('진행 중', 'tint'),
      makeBadge(`우선순위: ${PRIORITY_LABELS[todo.priority] || todo.priority}`, todo.priority === 'high' ? 'warn' : 'neutral'),
      delayed ? makeBadge('지연 (KST 마감 경과)', 'danger') : null,
      blockerCount > 0 ? makeBadge(`막힘 ${blockerCount}건`, 'danger') : null
    ];

    const tagNodes = (Array.isArray(todo.tags) ? todo.tags : []).map((tag) =>
      el('span', { className: 'tag-chip', text: `#${tag}` })
    );

    const actions = [
      todo.status === 'completed'
        ? el('button', {
            type: 'button',
            className: 'btn btn-small btn-outline',
            text: '진행 중으로 되돌리기',
            onClick: () => handlers.onReopen(todo)
          })
        : el('button', {
            type: 'button',
            className: 'btn btn-small btn-ok',
            text: '완료',
            onClick: () => handlers.onComplete(todo)
          }),
      todo.status !== 'completed'
        ? el('button', {
            type: 'button',
            className: 'btn btn-small btn-outline',
            text: '2연속 완료 검증',
            title: '서로 다른 멱등성 키로 2건의 완료 요청을 동시에 전송하여 1건만 저장되는지 검증합니다.',
            onClick: () => handlers.onDoubleCompleteTest(todo)
          })
        : null,
      el('button', {
        type: 'button',
        className: 'btn btn-small btn-outline',
        text: '실행 기록 +',
        onClick: () => handlers.onAddLog(todo)
      }),
      el('button', {
        type: 'button',
        className: 'btn btn-small btn-outline',
        text: '수정',
        onClick: () => handlers.onEdit(todo)
      }),
      el('button', {
        type: 'button',
        className: 'btn btn-small btn-danger',
        text: '삭제',
        onClick: () => handlers.onDelete(todo)
      })
    ];

    const card = el('article', {
      className: cardClasses.join(' '),
      dataset: { todoId: todo.id },
      tabIndex: -1
    }, [
      el('div', { className: 'todo-top' }, [
        el('div', { className: 'todo-title-group' }, [
          ...badges,
          el('span', { className: 'todo-title', text: todo.title })
        ]),
        el('div', { className: 'todo-actions' }, actions)
      ]),
      todo.description ? el('p', { className: 'todo-desc', text: todo.description }) : null,
      el('div', { className: 'todo-meta-row' }, [
        el('span', { text: `마감일: ${todo.due_date}` }),
        el('span', { text: `원래 예상: ${todo.estimated_minutes}분` }),
        el('span', { text: `실행 기록 ${logsForTodo.length}건 (실제 합계: ${actualSum}분)` }),
        todo.completed_at ? el('span', { text: `완료 시각: ${formatKstDateTime(todo.completed_at)}` }) : null
      ]),
      tagNodes.length > 0 ? el('div', { className: 'todo-tags' }, tagNodes) : null
    ]);

    container.appendChild(card);
  }
}

export function renderLogsList(container, logs, todos, highlightLogIds) {
  clearNode(container);
  if (logs.length === 0) {
    container.appendChild(el('div', { className: 'empty-box', text: '이 계획에 연결된 실행 기록이 아직 없습니다.' }));
    return;
  }

  const todoMap = new Map(todos.map((t) => [t.id, t]));
  const highlightSet = new Set(highlightLogIds || []);

  for (const log of logs) {
    const todo = todoMap.get(log.todo_id);
    const blocker = normalizeBlockerReason(log.blocker_reason);
    const classes = ['log-card'];
    if (highlightSet.has(log.id)) classes.push('is-highlighted');

    const card = el('article', {
      className: classes.join(' '),
      dataset: { logId: log.id },
      tabIndex: -1
    }, [
      el('div', { className: 'log-head' }, [
        el('span', { text: todo ? `[할 일] ${todo.title}` : '[삭제되었거나 알 수 없는 할 일]' }),
        el('span', {
          text: `실제 ${log.actual_minutes}분 (원래 할 일 예상: ${todo ? `${todo.estimated_minutes}분` : '-'} · 불변)`
        })
      ]),
      el('div', { className: 'log-meta' }, [
        el('span', { text: `시작: ${formatKstDateTime(log.started_at)}  →  종료: ${formatKstDateTime(log.ended_at)}` })
      ]),
      blocker ? el('div', { className: 'log-blocker', text: `막힘 사유: ${blocker}` }) : null,
      log.note ? el('div', { className: 'log-meta', text: `메모: ${log.note}` }) : null
    ]);

    container.appendChild(card);
  }
}

export function renderMetricsGrid(container, metrics, activeDrilldownKey, onSelectMetric) {
  clearNode(container);

  const items = [
    { key: 'planned', label: '계획 수 (미삭제 할 일)', value: `${metrics.plannedCount}건`, hint: '클릭해 근거 할 일 보기 →' },
    { key: 'completed', label: '완료 수 (현재 완료)', value: `${metrics.completedCount}건`, hint: '클릭해 완료 할 일 보기 →' },
    { key: 'delayed', label: '지연 수 (KST 미완료 마감 경과)', value: `${metrics.delayedCount}건`, hint: '클릭해 지연 할 일 보기 →' },
    { key: 'blocked', label: '막힘 수 (막힘 사유 있는 할 일)', value: `${metrics.blockedCount}건`, hint: '클릭해 막힘 근거 보기 →' },
    { key: 'estimated', label: '예상 시간 합계', value: `${metrics.estimatedMinutes}분`, hint: '클릭해 예상 근거 보기 →' },
    { key: 'actual', label: '실제 시간 합계', value: `${metrics.actualMinutes}분`, hint: '클릭해 실행 기록 보기 →' },
    {
      key: 'diff',
      label: '시간 차이 (실제 시간 - 예상 시간)',
      value: formatSignedMinutes(metrics.diffMinutes),
      hint: '클릭해 예상 vs 실제 근거 기록 비교 →',
      wide: true
    }
  ];

  for (const item of items) {
    const classes = ['metric-btn'];
    if (item.wide) classes.push('is-wide');
    if (activeDrilldownKey === item.key) classes.push('is-active');

    const btn = el('button', {
      type: 'button',
      className: classes.join(' '),
      dataset: { metricKey: item.key },
      onClick: () => onSelectMetric(item.key)
    }, [
      el('span', { className: 'metric-label', text: item.label }),
      el('span', { className: 'metric-value', text: item.value }),
      el('span', { className: 'metric-hint', text: item.hint })
    ]);
    container.appendChild(btn);
  }
}

export function renderLinkedPlans(container, plans, currentPlanId, onSelectPlan) {
  clearNode(container);
  const children = plans.filter((p) => p.source_plan_id === currentPlanId);
  if (children.length === 0) {
    container.appendChild(
      el('div', {
        className: 'empty-box',
        text: '아직 이 계획의 회고 개선점을 연결해 만든 다음 계획이 없습니다.'
      })
    );
    return;
  }

  for (const child of children) {
    const box = el('div', { className: 'linked-plan-item' }, [
      el('div', { className: 'log-head' }, [
        el('span', { text: child.title }),
        el('button', {
          type: 'button',
          className: 'btn btn-small btn-outline',
          text: '이동',
          onClick: () => onSelectPlan(child.id)
        })
      ]),
      el('div', { className: 'log-meta', text: `반영된 개선점: ${child.applied_improvement || '-'}` })
    ]);
    container.appendChild(box);
  }
}

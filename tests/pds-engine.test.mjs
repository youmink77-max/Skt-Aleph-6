/**
 * @fileoverview T06 도메인 엔진 단위 테스트 및 정적 보안/계약 정합성 감사 (node --test).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildExportPayload,
  computeReviewMetrics,
  filterAndSortTodos,
  getTodayKST,
  isTodoDelayed,
  normalizeBlockerReason,
  normalizeTags
} from '../src/core/pdsEngine.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('1. Asia/Seoul 자정 경계 날짜 판정 (UTC 14:59 vs 15:00)', () => {
  assert.equal(getTodayKST('2026-12-10T14:59:59Z'), '2026-12-10');
  assert.equal(getTodayKST('2026-12-10T15:00:00Z'), '2026-12-11');
});

test('2. T06-C30 지연 판정: 완료된 과거 마감 할 일은 지연으로 중복 집계하지 않음', () => {
  const todayKst = '2026-12-11';
  assert.equal(
    isTodoDelayed({ status: 'completed', due_date: '2026-12-09', is_deleted: false }, todayKst),
    false
  );
  assert.equal(
    isTodoDelayed({ status: 'in_progress', due_date: '2026-12-11', is_deleted: false }, todayKst),
    false
  );
  assert.equal(
    isTodoDelayed({ status: 'in_progress', due_date: '2026-12-10', is_deleted: false }, todayKst),
    true
  );
});

test('3. T06-C28~C32 회고 집계: 삭제 제외, 막힘 고유 할 일 수, 단위(분) 차이 계산', () => {
  const planId = 'p1';
  const todos = [
    { id: 't1', plan_id: planId, status: 'completed', due_date: '2026-12-09', estimated_minutes: 60, is_deleted: false },
    { id: 't2', plan_id: planId, status: 'in_progress', due_date: '2026-12-10', estimated_minutes: 45, is_deleted: false },
    { id: 't3', plan_id: planId, status: 'in_progress', due_date: '2026-12-12', estimated_minutes: 30, is_deleted: false },
    { id: 't_del', plan_id: planId, status: 'in_progress', due_date: '2026-12-09', estimated_minutes: 999, is_deleted: true }
  ];
  const logs = [
    { id: 'l1', todo_id: 't1', actual_minutes: 70, blocker_reason: '사유 A' },
    { id: 'l2', todo_id: 't1', actual_minutes: 20, blocker_reason: '사유 B (동일 할 일)' },
    { id: 'l3', todo_id: 't2', actual_minutes: 60, blocker_reason: '   ' },
    { id: 'l4', todo_id: 't_del', actual_minutes: 500, blocker_reason: '삭제된 할 일 로그' }
  ];

  const m = computeReviewMetrics(planId, todos, logs, '2026-12-11');
  assert.equal(m.plannedCount, 3);
  assert.equal(m.completedCount, 1);
  assert.equal(m.delayedCount, 1);
  assert.equal(m.blockedCount, 1); // t1만 막힘 (2개 로그여도 고유 할 일 1개)
  assert.equal(m.estimatedMinutes, 135);
  assert.equal(m.actualMinutes, 150);
  assert.equal(m.diffMinutes, 15); // actual - estimated
});

test('4. T06-C32 빈 데이터일 때 예상/실제/차이 모두 0 반환', () => {
  const m = computeReviewMetrics('empty-plan', [], [], '2026-12-11');
  assert.deepEqual(
    {
      planned: m.plannedCount,
      completed: m.completedCount,
      delayed: m.delayedCount,
      blocked: m.blockedCount,
      est: m.estimatedMinutes,
      act: m.actualMinutes,
      diff: m.diffMinutes
    },
    { planned: 0, completed: 0, delayed: 0, blocked: 0, est: 0, act: 0, diff: 0 }
  );
});

test('5. T06-C20 정렬 결정성: 동일 마감일·우선순위에서 created_at ASC, id ASC tie-breaker 유지', () => {
  const todos = [
    { id: 'b', plan_id: 'p1', status: 'in_progress', due_date: '2026-12-12', priority: 'high', priority_weight: 3, estimated_minutes: 30, created_at: '2026-12-10T10:00:00Z', is_deleted: false },
    { id: 'a', plan_id: 'p1', status: 'in_progress', due_date: '2026-12-12', priority: 'high', priority_weight: 3, estimated_minutes: 30, created_at: '2026-12-10T10:00:00Z', is_deleted: false },
    { id: 'c', plan_id: 'p1', status: 'in_progress', due_date: '2026-12-12', priority: 'high', priority_weight: 3, estimated_minutes: 30, created_at: '2026-12-10T09:00:00Z', is_deleted: false }
  ];
  const sorted = filterAndSortTodos(todos, [], { planId: 'p1', sortBy: 'due_asc' }, '2026-12-11');
  assert.deepEqual(sorted.map((t) => t.id), ['c', 'a', 'b']);
});

test('6. T06-C18~C19 검색 및 복합 필터(상태·우선순위·태그) 검증', () => {
  const todos = [
    { id: '1', plan_id: 'p1', title: 'PostgreSQL 설계', description: '테이블', status: 'completed', due_date: '2026-12-09', priority: 'high', tags: ['DB', '스키마'], created_at: '2026-12-08', is_deleted: false },
    { id: '2', plan_id: 'p1', title: 'XSS 점검', description: '보안', status: 'in_progress', due_date: '2026-12-10', priority: 'high', tags: ['보안'], created_at: '2026-12-08', is_deleted: false }
  ];
  const res = filterAndSortTodos(
    todos,
    [],
    { planId: 'p1', search: 'xss', status: 'delayed', priority: 'high', tag: '보안' },
    '2026-12-11'
  );
  assert.deepEqual(res.map((t) => t.id), ['2']);
});

test('7. 막힘 사유 및 태그 정규화 규칙 검증', () => {
  assert.equal(normalizeBlockerReason('   '), null);
  assert.equal(normalizeBlockerReason(null), null);
  assert.equal(normalizeBlockerReason('  API 지연  '), 'API 지연');
  assert.deepEqual(normalizeTags('#DB, 스키마, DB,  '), ['DB', '스키마']);
});

test('8. T06-C36 단일 파일 내보내기 키가 contracts/pds-schema-v2.json 계약과 일치', () => {
  const contract = JSON.parse(fs.readFileSync(path.join(ROOT, 'contracts', 'pds-schema-v2.json'), 'utf8'));
  const payload = buildExportPayload(
    {
      plans: [{ id: 'p1', title: '계획1' }],
      planRevisions: [],
      todos: [],
      todoCompletions: [],
      executionLogs: [],
      reviews: []
    },
    '2026-12-11'
  );
  assert.deepEqual(Object.keys(payload), contract.export_contract.top_level_keys);
  assert.equal(contract.timezone_policy.canonical_timezone, 'Asia/Seoul');
  assert.equal(contract.duration_policy.canonical_unit, 'minutes');
  assert.equal(Object.keys(contract.tables).length, 6);
});

test('9. T06-C57 정적 코드 감사: innerHTML / insertAdjacentHTML / eval 사용 0건', () => {
  const srcDir = path.join(ROOT, 'src');
  const files = [];
  const walk = (d) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) files.push(full);
    }
  };
  walk(srcDir);

  for (const file of files) {
    const code = fs.readFileSync(file, 'utf8');
    assert.equal(
      /\binnerHTML\b|\binsertAdjacentHTML\b|\bouterHTML\b|\beval\s*\(/i.test(code),
      false,
      `위험 API 발견: ${file}`
    );
  }
});

test('10. contracts/pds-schema-v2.json 테이블·RPC·시간대 계약 완전성 검증', () => {
  const contract = JSON.parse(fs.readFileSync(path.join(ROOT, 'contracts', 'pds-schema-v2.json'), 'utf8'));
  assert.deepEqual(Object.keys(contract.tables).sort(), [
    'execution_logs',
    'plan_revisions',
    'plans',
    'reviews',
    'todo_completions',
    'todos'
  ]);
  assert.deepEqual(contract.rpc_functions.sort(), [
    'rpc_complete_todo_idempotent',
    'rpc_create_or_update_plan',
    'rpc_reopen_todo'
  ]);
});

test('10. T06-C58 정적 보안 감사: 비밀키·개인정보 0건 유지', () => {
  const forbiddenPatterns = [
    /sb_secret_[A-Za-z0-9_-]+/,
    /service_role\s*[:=]\s*['"][A-Za-z0-9._-]{20,}/,
    /postgresql:\/\/[^'"\s]+:[^'"\s]+@/,
    /\b\d{6}-[1-4]\d{6}\b/,
    /\b01[016789]-\d{3,4}-\d{4}\b/
  ];
  const checkDirs = ['index.html', 'styles', 'src', 'contracts', 'sql'];
  for (const rel of checkDirs) {
    const target = path.join(ROOT, rel);
    const list = fs.statSync(target).isDirectory()
      ? fs.readdirSync(target, { recursive: true }).map((f) => path.join(target, f)).filter((p) => fs.statSync(p).isFile())
      : [target];
    for (const file of list) {
      const text = fs.readFileSync(file, 'utf8');
      for (const re of forbiddenPatterns) {
        assert.equal(re.test(text), false, `보안 금지 패턴 발견 (${re}): ${file}`);
      }
    }
  }
});

test('11. T06-C82 첫 화면 필수 공개 안내 문구 원문 일치 확인', () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.equal(
    html.includes('지금은 로그인이 없어 링크를 아는 사람은 누구나 볼 수 있습니다. 남이 봐도 괜찮은 내용만 넣으세요'),
    true
  );
});

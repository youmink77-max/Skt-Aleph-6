/**
 * @fileoverview T06 라이브 Supabase DB 연동 및 헤드리스 Chromium 전수 QA 스크립트.
 * SQL(sql/001_pds_schema_v2.sql) 실행 후 `npm run qa`로 실행합니다.
 */

import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SUPABASE_PUBLISHABLE_KEY, SUPABASE_URL } from '../src/config/supabaseConfig.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'qa', 'out');
const SHOT_DIR = path.join(ROOT, 'docs', 'screenshots');
fs.mkdirSync(OUT_DIR, { recursive: true });
fs.mkdirSync(SHOT_DIR, { recursive: true });

const MIME_MAP = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png'
};

function startStaticServer(port = 4186) {
  const server = http.createServer((req, res) => {
    const reqPath = (req.url || '/').split('?')[0];
    const safeRel = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
    const filePath = path.resolve(ROOT, safeRel);
    if (!filePath.startsWith(ROOT) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_MAP[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

async function loadPlaywright() {
  try {
    return await import('playwright-core');
  } catch {
    const base =
      process.env.PLAYWRIGHT_CORE_DIR ||
      'C:/project/Skt_Aleph/과제/t03-tools/node_modules/playwright-core';
    return import(pathToFileURL(path.join(base, 'index.mjs')).href);
  }
}

function scanSecretsAndPii() {
  const hits = [];
  const skipDirs = new Set(['.git', 'node_modules', 'qa']);
  const exts = new Set(['.html', '.css', '.js', '.mjs', '.json', '.md', '.txt', '.sql']);
  const patterns = [
    { name: 'sb_secret', re: /\bsb_secret_[A-Za-z0-9_-]{10,}/g },
    { name: 'openai_sk', re: /\bsk-[A-Za-z0-9]{20,}\b/g },
    { name: 'github_pat', re: /\b(?:ghp|gho|github_pat)_[A-Za-z0-9_]{20,}\b/g },
    { name: 'private_key', re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g },
    { name: 'kr_rrn', re: /\b\d{6}-[1-4]\d{6}\b/g },
    { name: 'kr_phone', re: /\b01[016789]-\d{3,4}-\d{4}\b/g }
  ];

  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skipDirs.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (exts.has(path.extname(entry.name).toLowerCase())) {
        const text = fs.readFileSync(full, 'utf8');
        for (const p of patterns) {
          if (p.re.test(text)) hits.push({ file: path.relative(ROOT, full), rule: p.name });
        }
      }
    }
  }
  walk(ROOT);

  try {
    const gitLog = execSync('git log -p --all', { cwd: ROOT, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
    for (const p of patterns) {
      if (p.re.test(gitLog)) hits.push({ file: 'git-history', rule: p.name });
    }
  } catch {
    // 커밋 전 실행 시 무시
  }
  return { hits, pass: hits.length === 0 };
}

async function measureContrastAndA11y(page) {
  return page.evaluate(() => {
    const parseColor = (str) => {
      const m = str.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
      if (!m) return null;
      return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
    };
    const blend = (fg, bg) => {
      const a = fg.a ?? 1;
      return {
        r: Math.round(fg.r * a + bg.r * (1 - a)),
        g: Math.round(fg.g * a + bg.g * (1 - a)),
        b: Math.round(fg.b * a + bg.b * (1 - a)),
        a: 1
      };
    };
    const luminance = (c) => {
      const f = (v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
    };
    const ratio = (c1, c2) => {
      const l1 = luminance(c1);
      const l2 = luminance(c2);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const effectiveBg = (el) => {
      const chain = [];
      let cur = el;
      while (cur) {
        chain.unshift(cur);
        cur = cur.parentElement;
      }
      let bg = { r: 244, g: 247, b: 251, a: 1 };
      for (const node of chain) {
        const c = parseColor(getComputedStyle(node).backgroundColor);
        if (c && c.a > 0) bg = blend(c, bg);
      }
      return bg;
    };

    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    let checked = 0;
    let minRatio = 99;
    let lowestItem = null;
    while ((node = walker.nextNode())) {
      if (!node.nodeValue || !node.nodeValue.trim()) continue;
      const el = node.parentElement;
      if (!el) continue;
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      if (el.classList.contains('skip-link')) continue;
      const fg = parseColor(style.color);
      if (!fg) continue;
      const bg = effectiveBg(el);
      const r = ratio(blend(fg, bg), bg);
      checked += 1;
      if (r < minRatio) {
        minRatio = r;
        lowestItem = { text: node.nodeValue.trim().slice(0, 40), ratio: Number(r.toFixed(2)) };
      }
    }

    const headings = [...document.querySelectorAll('h1,h2,h3,h4,h5,h6')].map((h) => Number(h.tagName[1]));
    let skippedHeadings = 0;
    for (let i = 1; i < headings.length; i++) {
      if (headings[i] - headings[i - 1] > 1) skippedHeadings += 1;
    }

    return {
      checkedTextNodes: checked,
      minRatio: Number(minRatio.toFixed(2)),
      lowestItem,
      skippedHeadings
    };
  });
}

async function sbRest(pathSuffix, options = {}) {
  const res = await fetch(`${SUPABASE_URL}${pathSuffix}`, {
    ...options,
    headers: {
      apikey: SUPABASE_PUBLISHABLE_KEY,
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
  const text = await res.text();
  return { status: res.status, ok: res.ok, body: text ? JSON.parse(text) : null };
}

async function main() {
  const securityCheck = scanSecretsAndPii();
  assert.equal(securityCheck.pass, true, `보안 스캔 실패: ${JSON.stringify(securityCheck.hits)}`);

  const pw = await loadPlaywright();
  const chromium = pw.chromium || pw.default?.chromium;
  const server = await startStaticServer(4186);
  const exe =
    process.env.CHROMIUM_PATH ||
    `${process.env.LOCALAPPDATA}/ms-playwright/chromium-1228/chrome-win64/chrome.exe`;
  const browser = await chromium.launch({
    headless: true,
    executablePath: fs.existsSync(exe) ? exe : undefined
  });

  const consoleErrors = [];
  const pageErrors = [];
  const failedRequests = [];

  try {
    const ctx = await browser.newContext({
      viewport: { width: 1366, height: 768 },
      deviceScaleFactor: 1,
      acceptDownloads: true
    });
    const page = await ctx.newPage();
    page.on('console', (m) => {
      if (m.type() === 'error') consoleErrors.push(m.text());
    });
    page.on('pageerror', (e) => pageErrors.push(String(e)));
    page.on('requestfailed', (r) => failedRequests.push(`${r.url()} (${r.failure()?.errorText})`));
    page.on('response', (res) => {
      if (res.status() >= 400) {
        failedRequests.push(`HTTP ${res.status()} ${res.url()}`);
      }
    });

    await page.goto('http://127.0.0.1:4186/');
    await page.waitForFunction(() => document.documentElement.dataset.ready === '1');
    await page.waitForTimeout(300);

    const dbBadge = await page.locator('#db-status-badge').textContent();
    assert.equal(dbBadge?.includes('연결됨'), true, `DB 연결 상태 비정상: ${dbBadge}`);

    // 1. 1366x768 실측 및 C82 안내 문구 확인
    const layout1366 = await page.evaluate(() => ({
      overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      todoCount: document.querySelectorAll('.todo-card').length,
      logCount: document.querySelectorAll('.log-card').length,
      bannerText: document.querySelector('.notice-text')?.textContent?.trim(),
      metricsText: [...document.querySelectorAll('.metric-value')].map((n) => n.textContent?.trim())
    }));
    assert.equal(layout1366.overflowX, 0, '1366x768 가로 오버플로 발생');
    assert.equal(layout1366.todoCount >= 5, true, '할 일 5개 이상 필수');
    assert.equal(layout1366.logCount >= 3, true, '실행 기록 3개 이상 필수');
    assert.equal(
      layout1366.bannerText,
      '지금은 로그인이 없어 링크를 아는 사람은 누구나 볼 수 있습니다. 남이 봐도 괜찮은 내용만 넣으세요'
    );

    const a11y1366 = await measureContrastAndA11y(page);
    assert.equal(a11y1366.skippedHeadings, 0, '헤딩 건너뛰기 금지');
    assert.equal(a11y1366.minRatio >= 4.5, true, `명도 대비 4.5 미만: ${JSON.stringify(a11y1366)}`);

    await page.screenshot({ path: path.join(SHOT_DIR, '01_viewport-1366x768.png') });

    // 2. 수정 이력 비교 패널 확인 (T06-C08)
    await page.click('#btn-toggle-revisions');
    await page.waitForTimeout(100);
    const revCount = await page.locator('.revision-item').count();
    assert.equal(revCount >= 2, true, 'Plan #1 수정 이력 2건 이상 보존 확인');
    await page.screenshot({ path: path.join(SHOT_DIR, '02_plan-revisions-1366x768.png') });
    await page.click('#btn-toggle-revisions');

    // 3. 근거 드릴다운 확인 (T06-C83)
    await page.click('button[data-metric-key="delayed"]');
    await page.waitForTimeout(150);
    const drillText = await page.locator('#drilldown-banner-text').textContent();
    assert.equal(drillText?.includes('지연 수'), true);
    await page.screenshot({ path: path.join(SHOT_DIR, '03_review-drilldown-1366x768.png') });
    await page.click('#btn-clear-drilldown');

    // 4. 새로고침 영속성 확인 (T06-C35)
    await page.reload();
    await page.waitForFunction(() => document.documentElement.dataset.ready === '1');
    const afterReloadCount = await page.locator('.todo-card').count();
    assert.equal(afterReloadCount, layout1366.todoCount, '새로고침 후 할 일 개수 불일치');

    // 5. 단일 JSON 내보내기 다운로드 확인 (T06-C36)
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.click('#btn-export-json')
    ]);
    const exportPath = path.join(OUT_DIR, download.suggestedFilename());
    await download.saveAs(exportPath);
    const exportedJson = JSON.parse(fs.readFileSync(exportPath, 'utf8'));
    assert.equal(exportedJson.plans.length >= 2, true);
    assert.equal(exportedJson.todos.length >= 6, true);
    assert.equal(exportedJson.execution_logs.length >= 4, true);

    // 6. API 레벨 라이브 검증: 2연속 멱등 완료 + 복구, XSS 문자열 저장->렌더->정리
    const xssPayload = '<img src=x onerror="window.__xssTriggered=true">';
    const tempTodo = await sbRest('/rest/v1/todos', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({
        plan_id: '11111111-1111-4111-8111-111111111101',
        title: xssPayload,
        description: 'QA 멱등성 및 XSS 검증용 임시 항목',
        due_date: '2026-12-12',
        priority: 'low',
        priority_weight: 1,
        tags: ['QA'],
        estimated_minutes: 10
      })
    });
    assert.equal(tempTodo.ok, true);
    const tempId = tempTodo.body[0].id;

    try {
      const [c1, c2] = await Promise.all([
        sbRest('/rest/v1/rpc/rpc_complete_todo_idempotent', {
          method: 'POST',
          body: JSON.stringify({ p_todo_id: tempId, p_idempotency_key: `qa-k1-${Date.now()}` })
        }),
        sbRest('/rest/v1/rpc/rpc_complete_todo_idempotent', {
          method: 'POST',
          body: JSON.stringify({ p_todo_id: tempId, p_idempotency_key: `qa-k2-${Date.now()}` })
        })
      ]);
      assert.equal(c1.ok && c2.ok, true);
      const dupCount = [c1.body, c2.body].filter((b) => b.duplicate_prevented).length;
      assert.equal(dupCount, 1, '동시 2회 완료 요청 중 정확히 1건만 차단되어야 함');

      const compRows = await sbRest(`/rest/v1/todo_completions?todo_id=eq.${tempId}&is_active=eq.true`);
      assert.equal(compRows.body.length, 1, 'todo_completions 활성 행은 정확히 1건이어야 함');

      // T06-C12 완료 취소(reopen) 라이브 RPC 검증
      const reopenRes = await sbRest('/rest/v1/rpc/rpc_reopen_todo', {
        method: 'POST',
        body: JSON.stringify({ p_todo_id: tempId })
      });
      assert.equal(reopenRes.ok, true);
      assert.equal(reopenRes.body.todo.status, 'in_progress');
      const activeAfterReopen = await sbRest(`/rest/v1/todo_completions?todo_id=eq.${tempId}&is_active=eq.true`);
      assert.equal(activeAfterReopen.body.length, 0, '되돌리기 후 활성 완료 기록은 0건이어야 함');

      // 브라우저 재조회 후 XSS 미실행 + 텍스트 그대로 표시 검증
      await page.reload();
      await page.waitForFunction(() => document.documentElement.dataset.ready === '1');
      const xssCheck = await page.evaluate((payload) => ({
        triggered: Boolean(window.__xssTriggered),
        renderedLiteral: document.body.textContent?.includes(payload)
      }), xssPayload);
      assert.equal(xssCheck.triggered, false, 'XSS 스크립트 실행됨');
      assert.equal(xssCheck.renderedLiteral, true, 'XSS 문자열이 텍스트 그대로 보이지 않음');
    } finally {
      await sbRest(`/rest/v1/todos?id=eq.${tempId}`, { method: 'DELETE' });
    }

    // 6-2. T06-C08 계획 수정 이력 보존 라이브 RPC 왕복 검증 (생성 v1 -> 수정 v2 -> 정리)
    const tempPlanCreate = await sbRest('/rest/v1/rpc/rpc_create_or_update_plan', {
      method: 'POST',
      body: JSON.stringify({
        p_plan_id: null,
        p_title: 'QA 임시 계획 v1',
        p_category: 'QA 검증',
        p_period_start: '2026-12-11',
        p_period_end: '2026-12-12',
        p_priority: 'medium',
        p_success_criteria: '최초 성공 기준 v1',
        p_estimated_minutes: 60
      })
    });
    assert.equal(tempPlanCreate.ok, true);
    const tempPlanId = tempPlanCreate.body.plan.id;
    let planRevisionVerified = false;
    try {
      const tempPlanUpdate = await sbRest('/rest/v1/rpc/rpc_create_or_update_plan', {
        method: 'POST',
        body: JSON.stringify({
          p_plan_id: tempPlanId,
          p_title: 'QA 임시 계획 v1',
          p_category: 'QA 검증',
          p_period_start: '2026-12-11',
          p_period_end: '2026-12-13',
          p_priority: 'high',
          p_success_criteria: '수정된 성공 기준 v2',
          p_estimated_minutes: 90,
          p_change_reason: 'QA 이력 보존 검증'
        })
      });
      assert.equal(tempPlanUpdate.ok, true);
      assert.equal(tempPlanUpdate.body.plan.id, tempPlanId);
      assert.equal(tempPlanUpdate.body.plan.version, 2);
      const revList = await sbRest(`/rest/v1/plan_revisions?plan_id=eq.${tempPlanId}&order=revision_no.asc`);
      assert.equal(revList.ok, true);
      assert.equal(revList.body.length, 2);
      assert.equal(revList.body[1].before_snapshot.estimated_minutes, 60);
      assert.equal(revList.body[1].before_snapshot.success_criteria, '최초 성공 기준 v1');
      planRevisionVerified = true;
    } finally {
      await sbRest(`/rest/v1/plans?id=eq.${tempPlanId}`, { method: 'DELETE' });
    }

    // 7. 1920x1080 뷰포트 확인
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.reload();
    await page.waitForFunction(() => document.documentElement.dataset.ready === '1');
    await page.waitForTimeout(200);
    const overflow1920 = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    );
    assert.equal(overflow1920, 0, '1920x1080 가로 오버플로 발생');
    await page.screenshot({ path: path.join(SHOT_DIR, '04_viewport-1920x1080.png') });

    assert.equal(consoleErrors.length, 0, `콘솔 오류: ${consoleErrors.join('; ')}`);
    assert.equal(pageErrors.length, 0, `페이지 오류: ${pageErrors.join('; ')}`);
    assert.equal(failedRequests.length, 0, `네트워크 오류: ${failedRequests.join('; ')}`);

    const summary = {
      passed: true,
      layout1366,
      a11y1366,
      overflow1920,
      revCount,
      planRevisionVerified,
      reopenVerified: true,
      exportedKeys: Object.keys(exportedJson),
      securityCheck
    };
    fs.writeFileSync(path.join(OUT_DIR, 'qa-summary.json'), JSON.stringify(summary, null, 2), 'utf8');
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

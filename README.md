# T06 · 플랜두씨 다이어리 1 (Plan-Do-See 데이터 연계)

- **배포 URL**: `https://youmink77-max.github.io/Skt-Aleph-6/` (무인증 GitHub Pages 정적 웹)
- **데이터베이스**: Supabase PostgreSQL (`PostgREST` + 원자적 `PL/pgSQL RPC` 3종)
- **계약 정본**: `contracts/pds-schema-v2.json`
- **초기화 SQL**: `sql/001_pds_schema_v2.sql`

## 주요 구현 사항

1. **계획 (Plan) 등록 및 수정 이력 보존 (`T06-C04`~`C08`)**: `rpc_create_or_update_plan`으로 계획 ID를 유지한 채 `plan_revisions` 테이블에 수정 전 스냅샷(`before_snapshot`)과 변경 사유를 영구 누적합니다.
2. **할 일 (Do) CRUD · 검색 · 필터 · 결정론 정렬 (`T06-C09`~`C20`)**: 생성/수정/완료/진행 중 되돌리기/삭제, 검색 및 다중 필터, 보조 정렬(`created_at ASC, id ASC`) 고정을 제공합니다.
3. **실행 기록과 3중 중복 완료 차단 (`T06-C21`~`C27`)**: `execution_logs`를 별도 테이블에 저장해 원래 계획 예상 시간을 덮어쓰지 않으며, `idempotency_key` + 부분 유니크 인덱스(`WHERE is_active = true`) + `rpc_complete_todo_idempotent`로 연속 완료 호출을 1건으로 차단합니다.
4. **회고 (See) 7대 지표 · 근거 드릴다운 · 다음 계획 반영 (`T06-C28`~`C33`, `C83`)**: `Asia/Seoul` 기준 날짜로 지연(완료 건 제외)·막힘(고유 할 일 수)·예상/실제/차이(분 단위)를 산출하고, 각 지표 클릭 시 근거 기록으로 이동합니다.
5. **보안 & 공개 범위 (`T06-C57`, `C58`, `C82`)**: `innerHTML` 미사용(`textContent` 전용 DOM 렌더러), 공개용 `Publishable(anon)` 키만 사용(비밀키·개인정보 0건), 첫 화면 공개 안내 배너 상시 표시.

## 검증 실행

```bash
npm test
npm run qa
```

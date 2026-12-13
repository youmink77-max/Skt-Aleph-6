# T06 · 플랜두씨 다이어리 1 (Plan-Do-See 데이터 연계)

계획(Plan) → 실행(Do) → 회고(See) 전 주기를 **Supabase PostgreSQL 서버 데이터베이스**와 원자적 RPC로 연결해 수정 이력 보존, 3중 중복 완료 차단, 회고 지표·근거 드릴다운, 단일 JSON 내보내기를 구현한 무인증 공개 웹 애플리케이션입니다.

| 항목 | 내용 |
| --- | --- |
| **라이브 URL** | https://youmink77-max.github.io/Skt-Aleph-6/ |
| **소스 저장소** | https://github.com/youmink77-max/Skt-Aleph-6 |
| **접근 방식** | 무인증 GitHub Pages 정적 웹 + 공개 안내 배너 상시 표시 (새로고침 시 항상 서버 DB에서 복원) |
| **핵심 기술** | Vanilla HTML5 · CSS3 · ES Modules · Supabase PostgreSQL (`PostgREST` + `PL/pgSQL RPC` 3종) |
| **검증 현황** | 단위 테스트 **12/12 PASS** · 라이브 Supabase Chromium QA 통과 · 최소 명도 대비 `6.7:1` · 콘솔 오류 0건 |
| **데이터베이스** | Supabase PostgreSQL 6개 테이블 · `Asia/Seoul` 기준 · 분(`minutes`) 단위 고정 |
| **계약 정본 / SQL** | [`contracts/pds-schema-v2.json`](contracts/pds-schema-v2.json) · [`sql/001_pds_schema_v2.sql`](sql/001_pds_schema_v2.sql) |

---

## 1. 화면 미리보기

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/screenshots/01_viewport-1366x768.png" alt="T06 1366x768 첫 화면" width="100%" /><br />
      <sub>1366×768 Plan-Do-See 첫 화면 (공개 안내 배너 · 실제 계획 및 할 일 6건)</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/screenshots/03_review-drilldown-1366x768.png" alt="T06 회고 7대 지표 및 근거 드릴다운" width="100%" /><br />
      <sub>See 회고 7대 지표 집계 및 지연·막힘 근거 할 일 드릴다운</sub>
    </td>
  </tr>
</table>

---

## 2. 핵심 구현 및 기능

- **계획(Plan) 등록 및 수정 이력 보존 (`T06-C04`~`C08`)**
  - `rpc_create_or_update_plan`으로 계획 `id`를 유지한 채 `plan_revisions` 테이블에 수정 전 스냅샷(`before_snapshot`)과 변경 사유를 영구 누적해 `v1 ↔ v2` 이력을 비교할 수 있습니다.
- **할 일(Do) CRUD · 검색 · 필터 · 결정론 정렬 (`T06-C09`~`C20`)**
  - 생성·수정·완료·진행 중 되돌리기(`rpc_reopen_todo`)·소프트 삭제, 검색 및 상태·우선순위·태그 복합 필터, 보조 정렬(`created_at ASC, id ASC`) 고정을 제공합니다.
- **실행 기록 분리 및 3중 중복 완료 차단 (`T06-C21`~`C27`)**
  - `execution_logs`를 별도 테이블로 저장해 원래 계획 예상 시간을 덮어쓰지 않습니다.
  - 클라이언트 `idempotency_key` + DB 부분 유니크 인덱스(`WHERE is_active = true`) + `rpc_complete_todo_idempotent` 행 잠금으로 2연속 완료 호출을 1건으로 차단합니다.
- **회고(See) 7대 지표 · 근거 드릴다운 · 단일 JSON 내보내기 (`T06-C28`~`C36`, `C83`)**
  - `Asia/Seoul` 기준 날짜로 지연(완료 건 제외)·막힘(고유 할 일 수)·예상/실제/차이(분 단위)를 산출하고 지표 클릭 시 근거 기록으로 이동합니다.
  - `contracts/pds-schema-v2.json` 10개 최상위 키를 준수하는 단일 JSON 파일 내보내기를 제공합니다.
- **XSS 방어 & 공개 범위 보안 (`T06-C57`, `C58`, `C82`)**
  - `innerHTML`·`eval` 미사용(`textContent` 전용 DOM 렌더러), 공개용 `Publishable(anon)` 키 전용(비밀키·개인정보 0건), 첫 화면 공개 안내 문구 상시 표시를 준수합니다.

---

## 3. 빠른 확인 방법

1. **접속**: 새 시크릿 창에서 https://youmink77-max.github.io/Skt-Aleph-6/ 에 접속해 공개 안내 문구와 `Supabase PostgreSQL 연결됨` 배지, Plan #1 소속 할 일 6건·실행 기록 4건을 확인합니다.
2. **핵심 조작**: 회고 카드의 `지연 수`를 클릭해 근거 할 일로 이동한 뒤, 계획 수정 이력 확인 또는 할 일 완료·새로고침(`F5`), 상단 `[전체 데이터 내보내기 (.json)]`을 실행합니다.
3. **통과 기준**: 7대 지표가 0이 아닌 실데이터(`6건·3건·1건·2건·360분·255분·-105분`)로 표시되고, 새로고침 후 서버 DB 원본 복원 및 JSON 다운로드가 콘솔 오류 0건으로 완료되면 정상입니다.

---

## 4. 로컬 실행 및 검증

```powershell
# 단위 테스트 및 계약·정적 감사 실행 (12/12 PASS)
npm test

# 라이브 Supabase + 헤드리스 Chromium 전수 QA 실행
npm run qa
```

---

## 5. 품질 · 보안 검증 요약

| 점검 항목 | 실측 결과 | 비고 |
| --- | --- | --- |
| **해상도 & 접근성** | `1366×768` · `1920×1080` 가로 오버플로 `0px` · 최저 명도 대비 **`6.7:1`** | 가시 텍스트 185개 · 건너뛴 헤딩 `0건` |
| **중복 완료 & 영속성** | 서로 다른 `idempotency_key` 동시 전송 시 활성 `1건`만 생성 · F5 복원 | `localStorage` 캐시 미사용 |
| **XSS & 정적 보안 감사** | `<img src=x onerror=...>` 리터럴 출력(`__xssTriggered === false`) | `innerHTML`/`eval` `0건` · 비밀키 `0건` |
| **콘솔 · 네트워크 오류** | 콘솔 오류 `0건` · 페이지 오류 `0건` · HTTP `>=400` 오류 `0건` | `git log -p --all` 전수 스캔 통과 |

---

## 6. 문서 및 산출물

- [실측 검증 및 보안 점검 기록서](docs/T06_검증기록서.md)
- [데이터 계약 정본 (`contracts/pds-schema-v2.json`)](contracts/pds-schema-v2.json)
- [초기화 및 RPC SQL (`sql/001_pds_schema_v2.sql`)](sql/001_pds_schema_v2.sql)
- 스크린샷: `docs/screenshots/01_viewport-1366x768.png`, `docs/screenshots/02_plan-revisions-1366x768.png`, `docs/screenshots/03_review-drilldown-1366x768.png`, `docs/screenshots/04_viewport-1920x1080.png`

---

## 7. SKT-ALEPH 과제 시리즈

| 과제 | 프로젝트 | 라이브 | 저장소 |
| --- | --- | --- | --- |
| T01 | 자기소개 웹사이트 (Beom Yun Joon · Louis) | [라이브](https://youmink77-max.github.io/Skt-Aleph-1/) | [Skt-Aleph-1](https://github.com/youmink77-max/Skt-Aleph-1) |
| T02 | 픽셀 크로니클: 5×12 2D 턴제 아레나 | [라이브](https://youmink77-max.github.io/Skt-Aleph-2/) | [Skt-Aleph-2](https://github.com/youmink77-max/Skt-Aleph-2) |
| T03 | 글담 스튜디오 (한글 카드·밈 이미지 편집기) | [라이브](https://youmink77-max.github.io/Skt-Aleph-3/) | [Skt-Aleph-3](https://github.com/youmink77-max/Skt-Aleph-3) |
| T04 | 서울 도트 기상판 (Seoul Pixel Info Board) | [라이브](https://youmink77-max.github.io/Skt-Aleph-4/) | [Skt-Aleph-4](https://github.com/youmink77-max/Skt-Aleph-4) |
| T05 | 대화가 끊겨도 이어지는 프로젝트 (세션 인수인계) | [보고서](https://youmink77-max.github.io/Skt-Aleph-5/) · [개선 앱](https://youmink77-max.github.io/Skt-Aleph-5/app/) | [Skt-Aleph-5](https://github.com/youmink77-max/Skt-Aleph-5) |
| **T06 (현재)** | **플랜두씨 다이어리 1 (Plan-Do-See 데이터 연계)** | **[라이브](https://youmink77-max.github.io/Skt-Aleph-6/)** | **[Skt-Aleph-6](https://github.com/youmink77-max/Skt-Aleph-6)** |
| T07 | 플랜두씨 다이어리 2 (회원 인증·인가·세션) | [라이브](https://youmink77-max.github.io/Skt-Aleph-7/) | [Skt-Aleph-7](https://github.com/youmink77-max/Skt-Aleph-7) |

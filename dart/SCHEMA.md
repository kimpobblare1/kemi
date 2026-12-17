# DART 공시 수집 결과 — 필드 설명

이 문서는 `latest.json` / `daily/YYYYMMDD.json`을 가공하는 사람(또는 AI)을 위한 설명이에요.

## 파일 구조
```json
{
  "generated_at": "2026-12-17T16:05:12.000+09:00",
  "period": { "from": "2026-12-11", "to": "2026-12-17" },
  "count": 12,
  "items": [ /* 공시 1건씩, 접수번호 내림차순(최신 먼저) */ ]
}
```
`daily/*.json`은 `period` 대신 `"date"`가 있어요.

## 공시 1건 (`items[]`)
| 필드 | 형식 | 설명 |
|---|---|---|
| `rcept_no` | 문자열 14자리 | DART 접수번호. 공시의 고유 키 (앞 8자리 = 접수일) |
| `rcept_dt` | `YYYY-MM-DD` | 접수일 |
| `corp.name` / `corp.stock_code` / `corp.corp_code` | 문자열 | 회사명 / 종목코드 6자리 / DART 고유번호 8자리 |
| `corp.market` | `KOSPI` `KOSDAQ` `KONEX` `기타` | 시장 |
| `category.id` / `category.name` | 문자열 | `rules.json`의 카테고리 (아래 표) |
| `title` | 문자열 | DART 공시 제목 원문 (예: `[기재정정]주요사항보고서(자기주식취득결정)`) |
| `title_base` | 문자열 | 앞의 `[ ]` 표시를 뗀 제목 |
| `flags` | 문자열 배열 | 제목 앞 `[ ]` 표시들 (예: `기재정정`, `첨부정정`, `발행조건확정`) |
| `is_correction` | true/false | 정정 공시 여부. true면 같은 회사의 원래 공시를 고친 것 |
| `is_withdrawal` | true/false | 제목에 철회·취소가 들어간 공시 |
| `filer` | 문자열 | 공시 제출인 |
| `remark` | 문자열 | DART 비고 (`유`=유가증권, `코`=코스닥, `채`=채권상장법인, `넥`=코넥스, `공`=공정위, `연`=연결, `정`=정정 있음, `철`=철회) |
| `source_url` | URL | DART 원문 보기 주소 |
| `requested_as` | 문자열/null | 대상 종목으로 지정할 때 입력한 값 (`all` 모드면 null) |
| `api` | 객체/null | 주요사항보고서 API 결과. `{ "endpoint": "tsstkAqDecsn", "fields": { ... } }`. 해당 API가 없는 유형이면 null, API에 아직 안 올라왔으면 `fields`가 null |
| `document.title` | 문자열 | 원문 문서명 |
| `document.text` | 문자열 | 원문 전체를 평문으로 바꾼 것. 표는 한 줄에 한 행씩 `\| 칸 \| 칸 \|` 형태. 최대 8,000자 (`daily/*.json`에만 있음) |
| `document.text_truncated` / `text_length` | true/false / 숫자 | 8,000자를 넘어 잘렸는지 / 원래 길이 |
| `document.kv` | `[{key, value}]` | 원문 표에서 뽑은 "항목: 값". 병합된 칸은 `상위항목 > 하위항목`으로 연결 |
| `document.file` / `attachments` | 문자열 / 배열 | 본문 파일명 / 첨부 파일명 |
| `errors` | `[{step, message}]` | 일부 단계 실패 기록. 비어 있으면 정상 |
| `collected_at` | ISO 시각(+09:00) | 수집 시각 |

### 값 읽는 법
- `document.kv`의 `value`와 `api.fields`의 값은 **DART에 적힌 그대로의 문자열**이에요 (예: `"70,000,000,000"`, `"-"`).
  숫자로 쓸 때는 쉼표를 빼고 변환하세요. `-`는 해당 없음이에요.
- 단위는 보통 항목 이름에 붙어 있어요 (예: `취득예정금액(원)`, `최근매출액대비(%)`).
- 같은 내용이 `api.fields`(정리된 값)와 `document.kv`(원문 표)에 모두 있으면 `api.fields`가 더 정확해요.
  `api.fields`의 필드명은 DART OpenAPI 개발가이드(주요사항보고서 주요정보)의 응답 항목명 그대로예요.

## 카테고리
전체 목록과 조회 범위(`scope`)는 `rules.json`, 쉬운 설명은 `guide.json`을 보세요.

## 사이트용 파일 (`feed.json`)
`items[]` = `id`(접수번호) `date` `corp` `code` `market` `cat` `catName` `title` `url` `facts`(숫자 문장) `notes`(정정·철회·해지·자회사 안내).
값이 없거나 읽을 수 없으면 `facts`에서 그 문장을 빼요.

## 실행 요약 (`runs/last-run.json`)
`targets.resolved`(실제로 본 종목), `targets.unresolved`(못 찾은 종목명),
`collected`(새로 받은 수), `skipped_already_collected`, `errors`, `api_calls`.
가공 전에 `unresolved`와 `errors`를 먼저 확인하세요.

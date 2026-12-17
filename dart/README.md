# DART 공시 수집기

GitHub Actions가 **평일 08·12·16·20시(한국시간)**에 DART 전자공시를 받아
이 저장소의 `dart-data` 브랜치에 JSON으로 올려요. 서버도, 로컬 Python/Node 설치도 필요 없어요.

```
dart/collect-dart.js               수집 스크립트 (외부 라이브러리 없음)
dart/rules.json                    어떤 공시를 받을지 (카테고리 규칙)
dart/targets.json                  예약 실행 때 기본으로 볼 종목
dart/SCHEMA.md                     결과 JSON 필드 설명 (AI에게 같이 넘기면 좋아요)
.github/workflows/collect-dart.yml 실행 일정·수동 실행 버튼
```

## 2026-12-17 수정판에서 달라진 점
- 공시 유형 10개 → 29개 (CB·BW·EB 발행, 리픽싱, 전환청구, 감자, 최대주주 변경, 거래정지·상장폐지, 횡령·배임 등 추가)
- `rules.json`의 `scope`: `all`은 전체 상장사, `targets`는 대상 종목만 봐요.
- `targets.json`의 `auto: true`: 시가총액 상위 50개와 그날 기관·외국인·공매도 TOP5를 대상 종목으로 자동 사용
- `guide.json`(유형별 쉬운 설명) + `explain.js` → 사이트용 `feed.json` 생성. 설명을 고친 뒤에는 `build-disclosures.py`로 페이지도 다시 만들어요.
- `latest.json`에는 원문 평문이 없어요. 원문(최대 8,000자)은 `daily/*.json`에 있고 120일 보관해요.
- 점검: `node dart/test.js` (인증키 필요 없음)

## 처음 설정 (한 번만)
1. **DART 인증키**: https://opendart.fss.or.kr → 인증키 신청/관리에서 발급
2. **Secrets 등록**: 저장소 Settings → Secrets and variables → Actions → New repository secret
   - 이름 `DART_API_KEY`, 값 = 발급받은 인증키
3. **쓰기 권한**: Settings → Actions → General → Workflow permissions → *Read and write permissions* → Save
   (이미 다른 워크플로가 커밋하고 있다면 설정돼 있을 거예요)
4. **파일 올리기**
   - `dart` 폴더는 저장소 첫 화면 Add file → Upload files 로 폴더째 끌어다 놓기
   - `.github/workflows/collect-dart.yml`은 Add file → Create new file 에서 파일 이름 칸에
     `.github/workflows/collect-dart.yml` 을 그대로 입력하고 내용 붙여넣기
5. **첫 실행**: Actions 탭 → collect-dart → Run workflow → (그대로) Run → 초록 체크 확인
6. `https://raw.githubusercontent.com/kimpobblare1/kemi/dart-data/latest.json` 이 열리면 성공

## 그날 원하는 종목 받기
**방법 1 — 버튼으로 (추천)**
Actions → collect-dart → Run workflow
| 입력 | 예 | 설명 |
|---|---|---|
| stocks | `005930, SK하이닉스, 알테오젠` | 종목코드나 정확한 종목명. `all` = 전체 상장사 |
| days | `1` | 1 = 오늘만. 지난 공시가 필요하면 늘리기 (최대 90) |
| categories | `treasury_stock,dividend` | 비우면 전체 카테고리 |
| keep_today | `true` | 이 종목을 오늘 남은 예약 실행(12·16·20시)에도 써요. 다음 날엔 기본 목록으로 돌아가요 |
| force | `false` | `true`면 이미 받은 공시도 다시 받아요 |

**방법 2 — 기본 목록 고치기**
`dart/targets.json`의 `stocks`를 고쳐서 커밋하면 다음 예약 실행부터 적용돼요.

**방법 3 — 명령어로** (GitHub CLI가 있는 곳에서)
```
gh workflow run collect-dart -R kimpobblare1/kemi -f stocks="005930,000660" -f days=1
```

## 결과 파일 (`dart-data` 브랜치)
| 파일 | 내용 |
|---|---|
| `feed.json` | 사이트 공시해설 페이지가 읽는 가벼운 파일 |
| `latest.json` | 최근 7일 수집 공시 전체 (가공할 때 주로 쓰는 파일) |
| `daily/YYYYMMDD.json` | 접수일별 보관 |
| `runs/last-run.json` | 마지막 실행 요약 — 대상 종목, 못 찾은 종목, 수집 건수, 오류 |
| `runs/history.json` | 최근 100회 실행 기록 |
| `state/*` | 내부용 (처리한 접수번호, 상장사 코드 캐시, 오늘 지정 종목) |

주소: `https://raw.githubusercontent.com/kimpobblare1/kemi/dart-data/<파일>`
(raw 주소는 GitHub 캐시 때문에 최대 5분 늦게 바뀔 수 있어요)

## 공시 유형 추가·수정
`dart/rules.json`에 카테고리를 추가하거나 `include`(제목 키워드, 정규식)를 고치면 돼요.
제목은 공백을 지우고 비교하니 키워드도 공백 없이 적어 주세요. 위에서부터 처음 맞는 카테고리 하나만 붙어요.

## 알아둘 점
- 예약 실행은 GitHub 사정으로 몇 분~수십 분 늦을 수 있어요. 공휴일에도 돌지만 새 공시가 없으면 수집 0건으로 끝나요.
- 이미 받은 공시(접수번호 기준)는 다시 받지 않아요. 원문을 못 받은 공시는 다음 실행에서 다시 시도해요.
- DART 인증키는 하루 약 2만 회 호출 한도가 있어요. 실행 1번에 보통 수십 회 쓰고, `all`이나 긴 기간은 더 써요.
- 공개 저장소라도 인증키는 Secrets에만 있고, 로그에 URL·키를 남기지 않아요.
- 공개 저장소에 60일 동안 활동이 없으면 GitHub가 예약 실행을 멈출 수 있어요.

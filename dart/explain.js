'use strict';
/**
 * explain.js — 수집한 공시를 "아주 쉬운 말"로 바꿔 사이트용 feed.json을 만들어요.
 * - 유형별 설명은 guide.json에 사람이 써 둔 문장만 써요 (AI가 즉석에서 지어내지 않음).
 * - 숫자는 DART가 준 값만 써요. 값이 없거나 이상하면 그 문장을 아예 빼요.
 */
const guide = require('./guide.json');

function num(v) {
  const s = String(v == null ? '' : v).replace(/[,\s원주%]/g, '');
  if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return n > 0 ? n : null;
}
function won(n) { // 12345678900 → "123억 원"
  if (n == null) return null;
  if (n >= 1e12) { const jo = Math.floor(n / 1e12); const eok = Math.floor((n % 1e12) / 1e8); return `${jo.toLocaleString('ko-KR')}조${eok ? ` ${eok.toLocaleString('ko-KR')}억` : ''} 원`; }
  if (n >= 1e8) return `${(n >= 1e10 ? Math.round(n / 1e8) : Math.round(n / 1e7) / 10).toLocaleString('ko-KR')}억 원`;
  if (n >= 1e4) return `${Math.round(n / 1e4).toLocaleString('ko-KR')}만 원`;
  return `${n.toLocaleString('ko-KR')}원`;
}
const price = (n) => (n == null ? null : `${n.toLocaleString('ko-KR')}원`);
const shares = (n) => (n == null ? null : `${n.toLocaleString('ko-KR')}주`);
const pct = (n) => (n == null ? null : `${Math.round(n * 100) / 100}%`);
/** 조각 중 하나라도 값이 없으면 문장 전체를 버림 */
const line = (parts, ...vals) => (vals.some((v) => v == null) ? null : parts(...vals));

const PURPOSE = [['fdpp_fclt', '시설 투자'], ['fdpp_bsninh', '사업 인수'], ['fdpp_op', '회사 운영'], ['fdpp_dtrp', '빚 갚기'], ['fdpp_ocsa', '다른 회사 주식 사기'], ['fdpp_etc', '기타']];
function purposes(f) {
  const got = PURPOSE.map(([k, n]) => [n, num(f[k])]).filter((x) => x[1]);
  const total = got.reduce((a, x) => a + x[1], 0);
  const text = got.length ? `돈 쓸 곳: ${got.map(([n, v]) => `${n} ${won(v)}`).join(', ')}` : null;
  return { total: total || null, text };
}
/** 채권 공통: 금액 + 가격 + 늘어나는 비율 */
function bond(f, amount, priceKey, ratioKey, priceLabel, ratioText) {
  return [
    line((a) => `${a}을 빌려요`, won(num(f[amount]))),
    line((p) => `${priceLabel} ${p}`, price(num(f[priceKey]))),
    line((r) => ratioText(r), pct(num(f[ratioKey]))),
    purposes(f).text,
  ];
}
const BY_ENDPOINT = {
  cvbdIsDecsn: (f) => bond(f, 'bd_fta', 'cv_prc', 'cvisstk_tisstk_vs', '주식으로 바꾸는 가격은 1주에', (r) => `모두 바뀌면 주식 총수의 ${r}만큼 새 주식이 생겨요`),
  bdwtIsDecsn: (f) => bond(f, 'bd_fta', 'ex_prc', 'nstk_isstk_tisstk_vs', '새 주식을 살 수 있는 가격은 1주에', (r) => `쿠폰을 모두 쓰면 주식 총수의 ${r}만큼 새 주식이 생겨요`),
  exbdIsDecsn: (f) => bond(f, 'bd_fta', 'ex_prc', 'extg_tisstk_vs', '주식으로 바꾸는 가격은 1주에', (r) => `바꿔줄 주식은 주식 총수의 ${r}예요`),
  piicDecsn: (f) => {
    const neu = num(f.nstk_ostk_cnt); const before = num(f.bfic_tisstk_ostk); const p = purposes(f);
    return [
      line((a) => `모으려는 돈은 ${a}이에요`, won(p.total)),
      line((n) => `새 보통주 ${n}`, shares(neu)),
      line((r) => `지금 보통주의 ${r}만큼 늘어나요`, neu && before ? pct((neu / before) * 100) : null),
      f.ic_mthn && f.ic_mthn !== '-' ? `방식: ${f.ic_mthn}` : null,
      p.text,
    ];
  },
  fricDecsn: (f) => [
    line((r) => `보통주 1주당 새 주식 ${r}주를 줘요`, num(f.nstk_ascnt_ps_ostk)),
    f.nstk_asstd && f.nstk_asstd !== '-' ? `이날 주주여야 받아요(배정기준일): ${f.nstk_asstd}` : null,
  ],
  tsstkAqDecsn: (f) => [
    line((a) => `${a}어치를 사들일 계획이에요`, won(num(f.aqpln_prc_ostk))),
    line((n) => `보통주 ${n}`, shares(num(f.aqpln_stk_ostk))),
    f.aqexpd_bgd && f.aqexpd_edd && f.aqexpd_edd !== '-' ? `사는 기간: ${f.aqexpd_bgd} ~ ${f.aqexpd_edd}` : null,
    f.aq_pp && f.aq_pp !== '-' ? `목적: ${f.aq_pp}` : null,
  ],
  tsstkDpDecsn: (f) => [
    line((a) => `갖고 있던 자사주 ${a}어치를 넘겨요`, won(num(f.dppln_prc_ostk))),
    line((n) => `보통주 ${n}`, shares(num(f.dppln_stk_ostk))),
    f.dp_pp && f.dp_pp !== '-' ? `목적: ${f.dp_pp}` : null,
  ],
  crDecsn: (f) => [
    line((r) => `보통주가 ${r} 줄어요`, pct(num(f.cr_rt_ostk))),
    f.cr_mth && f.cr_mth !== '-' ? `방법: ${f.cr_mth}` : null,
    f.cr_rs && f.cr_rs !== '-' ? `이유: ${f.cr_rs}` : null,
  ],
};
function kvPick(doc, re) {
  const hit = ((doc && doc.kv) || []).find((x) => re.test(x.key.replace(/\s+/g, '')));
  return hit ? hit.value : null;
}
const BY_DOC = {
  contract: (d) => [
    line((a) => `계약 금액은 ${a}이에요`, won(num(kvPick(d, /계약금액(총액)?\(원\)/)))),
    line((r) => `최근 1년 매출의 ${r}예요`, pct(num(kvPick(d, /매출액대비\(%\)/)))),
  ],
  dividend: (d) => [
    line((a) => `보통주 1주당 ${a}을 줘요`, price(num(kvPick(d, /1주당배당금\(원\)>보통주식/)))),
    line((r) => `주가 대비 ${r}예요`, pct(num(kvPick(d, /시가배당[율률]\(%\)>보통주식/)))),
  ],
};
/** 제목만으로 뜻이 뒤집히는 경우를 먼저 알려줌 */
function notes(it) {
  const t = it.title.replace(/\s+/g, '');
  const out = [];
  if (it.is_withdrawal) out.push('계획을 취소하거나 거둬들인다는 공시예요. 아래 설명과 방향이 반대일 수 있어요.');
  if (/해지/.test(t)) out.push('계약을 끝낸다는 공시예요. 왜 끝났는지 원문을 꼭 확인하세요.');
  if (it.is_correction) out.push('먼저 낸 공시를 고친 거예요. 무엇이 바뀌었는지 원문 첫 장에서 볼 수 있어요.');
  if (/자회사|종속회사/.test(t)) out.push('이 회사가 아니라 자회사 이야기예요.');
  return out;
}
const clip = (s) => (s.length > 120 ? `${s.slice(0, 119)}…` : s);

function explainItem(it) {
  const g = guide[it.category.id];
  if (!g) return null;
  let facts = [];
  const sub = /자회사|종속회사/.test(it.title);
  if (it.api && it.api.fields && BY_ENDPOINT[it.api.endpoint]) facts = BY_ENDPOINT[it.api.endpoint](it.api.fields);
  else if (!it.is_correction && !it.is_withdrawal && !sub && !/해지/.test(it.title) && BY_DOC[it.category.id]) facts = BY_DOC[it.category.id](it.document);
  return {
    id: it.rcept_no, date: it.rcept_dt, corp: it.corp.name, code: it.corp.stock_code, market: it.corp.market,
    cat: it.category.id, catName: it.category.name, title: it.title, url: it.source_url,
    facts: facts.filter(Boolean).map(clip), notes: notes(it),
  };
}
function buildFeed(items) { return items.map(explainItem).filter(Boolean); }
module.exports = { buildFeed, explainItem, won, num, guide };

'use strict';
// 실행: node dart/test.js  (인증키 없이 분류·해설 규칙만 점검해요)
const assert = require('assert');
const { compileRules, matchCategory, pickAutoCodes, resolveStocks, makeTargetMatcher, decodeText } = require('./collect-dart');
const { explainItem, won, guide } = require('./explain');
const raw = require('./rules.json');
const rules = compileRules(raw);
const T = {
  '주요사항보고서(전환사채권발행결정)': 'cb_issue', '[기재정정]주요사항보고서(신주인수권부사채권발행결정)': 'bw_issue',
  '주요사항보고서(교환사채권발행결정)': 'eb_issue', '주요사항보고서(유무상증자결정)': 'bonus_rights_issue',
  '주요사항보고서(유상증자결정)': 'rights_issue', '주요사항보고서(무상증자결정)': 'bonus_issue', '주요사항보고서(감자결정)': 'capital_reduction',
  '전환가액의조정': 'refixing', '신주인수권행사가액의조정': 'refixing', '전환청구권행사': 'conversion', '신주인수권행사': 'conversion',
  '전환사채(해외전환사채포함)발행후만기전사채취득': 'cb_buyback', '주식소각결정': 'stock_cancellation', '주요사항보고서(자기주식취득결정)': 'treasury_stock',
  '현금ㆍ현물배당결정': 'dividend', '단일판매ㆍ공급계약체결': 'contract', '최대주주변경을수반하는주식양수도계약체결': 'owner_change',
  '횡령ㆍ배임혐의발생': 'embezzlement', '주권매매거래정지': 'delisting_risk', '영업(잠정)실적(공정공시)': 'earnings', '불성실공시법인지정': 'unfaithful',
  '주식등의대량보유상황보고서(약식)': 'big_holder', '주요사항보고서(상각형조건부자본증권발행결정)': 'cocobond', '주요사항보고서(회생절차개시신청)': 'default_rehab',
  '주권매매거래정지해제': null, '분기보고서 (2026.09)': null, '기업설명회(IR)개최': null,
};
for (const [t, want] of Object.entries(T)) { const c = matchCategory(t, rules); assert.strictEqual(c ? c.id : null, want, t); }
for (const c of raw.categories) { assert(guide[c.id], `해설 없음: ${c.id}`); assert(['all', 'targets'].includes(c.scope), c.id); }
assert.strictEqual(won(7e9), '70억 원'); assert.strictEqual(won(1.25e9), '12.5억 원'); assert.strictEqual(won(1.23e12), '1조 2,300억 원');
const mk = (cat, o) => ({ rcept_no: '1', rcept_dt: '2026-12-17', corp: { name: 'x', stock_code: '000000', market: 'KOSDAQ' }, category: { id: cat, name: cat }, title: cat, source_url: '', ...o });
const cb = explainItem(mk('cb_issue', { api: { endpoint: 'cvbdIsDecsn', fields: { bd_fta: '7,000,000,000', cv_prc: '10,000', cvisstk_tisstk_vs: '5.25', fdpp_op: '7,000,000,000' } } }));
assert.deepStrictEqual(cb.facts, ['70억 원을 빌려요', '주식으로 바꾸는 가격은 1주에 10,000원', '모두 바뀌면 새 주식이 전체의 5.25%를 차지해요', '돈 쓸 곳: 회사 운영 70억 원']);
assert.deepStrictEqual(explainItem(mk('cb_issue', { api: { endpoint: 'cvbdIsDecsn', fields: { bd_fta: '-' } } })).facts, []); // 값 없으면 문장도 없음
const doc = { kv: [{ key: '2. 계약내역 > 계약금액(원)', value: '50,000,000,000' }, { key: '2. 계약내역 > 매출액대비(%)', value: '12.3' }] };
assert.strictEqual(explainItem(mk('contract', { document: doc })).facts.length, 2);
assert.strictEqual(explainItem(mk('contract', { document: doc, is_correction: true })).facts.length, 0); // 정정 공시는 정정 전 값을 잘못 집을 수 있어 생략
assert.deepStrictEqual(pickAutoCodes({ marketCapTop: [{ code: '005930' }, { code: '005935' }], foreignBuyTop: [{ code: '005930' }, { code: '009150' }] }, 50), ['005930', '005935', '009150']);
const corp = { corp_code: '1', corp_name: '삼성전자', stock_code: '005930' };
assert.strictEqual(resolveStocks(['005935'], { byStock: new Map([['005930', corp]]), byName: new Map() }).resolved.length, 1);
const mt = makeTargetMatcher(['005935', 'SK 하이닉스']);
assert.strictEqual(mt({ stock_code: '005930', corp_name: '삼성전자' }), '005935'); assert.strictEqual(mt({ stock_code: '000660', corp_name: 'SK하이닉스' }), 'SK 하이닉스'); assert.strictEqual(mt({ stock_code: '1', corp_name: 'x' }), null);
assert.strictEqual(decodeText(Buffer.from('<meta charset=euc-kr>유상증자')), '<meta charset=euc-kr>유상증자');
assert.strictEqual(decodeText(Buffer.concat([Buffer.from('<?xml encoding="euc-kr"?>'), Buffer.from([0xb0, 0xa1])])), '<?xml encoding="euc-kr"?>가');
console.log('모든 점검 통과:', Object.keys(T).length, '개 제목,', raw.categories.length, '개 유형');

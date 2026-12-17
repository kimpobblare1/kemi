'use strict';
/**
 * ============================================================
 *  collect-dart.js — DART 전자공시 수집기 (GitHub Actions용)
 *
 *  하는 일
 *   1) 대상 종목을 정함 (실행 입력값 → 오늘 지정 종목 → dart/targets.json 순)
 *   2) DART 공시검색(list.json)으로 기간 내 공시 목록을 받음
 *   3) dart/rules.json의 카테고리 규칙(공시 제목)에 맞는 것만 남김
 *   4) 공시마다 상세 내용을 붙임
 *      - 주요사항보고서 API가 있는 유형 : 항목별로 정리된 값(api_fields)
 *      - 모든 공시                     : 원문(document.xml)을 평문(text)과 "항목: 값"(kv)으로 변환
 *   5) OUT_DIR(= dart-data 브랜치 내용)에 JSON으로 저장
 *
 *  실행 : node dart/collect-dart.js   (Node 20+ — 전역 fetch 사용, 외부 라이브러리 없음)
 *  환경변수
 *   DART_API_KEY      (필수) DART OpenAPI 인증키 — GitHub Secrets에서 받음
 *   OUT_DIR           결과 폴더 (기본 out)
 *   INPUT_STOCKS      종목코드/종목명, 쉼표 구분. "all"이면 전체 상장사
 *   INPUT_DAYS        조회 기간(일). 1 = 오늘만. 최대 90
 *   INPUT_CATEGORIES  카테고리 id, 쉼표 구분 (비우면 전체)
 *   INPUT_FORCE       "true"면 이미 수집한 공시도 다시 수집
 *   INPUT_KEEP_TODAY  "true"면 INPUT_STOCKS를 오늘의 대상 종목으로 저장 (이후 예약 실행에도 적용)
 * ============================================================
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { buildFeed } = require('./explain');

const API = 'https://opendart.fss.or.kr/api';
const ROOT = __dirname;
const OUT_DIR = path.resolve(process.env.OUT_DIR || 'out');
const RULES_PATH = process.env.DART_RULES || path.join(ROOT, 'rules.json');
const TARGETS_PATH = process.env.DART_TARGETS || path.join(ROOT, 'targets.json');

const LATEST_DAYS = 7;          // latest.json에 담을 최근 일수
const MAX_DAYS = 90;            // DART 공시검색은 회사 미지정 시 3개월까지만 조회 가능
const TEXT_LIMIT = 8000;        // 공시 1건당 원문 평문 최대 글자 수
const KV_LIMIT = 400;           // 공시 1건당 "항목: 값" 최대 개수
const CALL_GAP_MS = 150;        // DART 호출 간격
const PER_CORP_QUERY_MAX = 40;  // 대상 종목이 이 수 이하면 종목별로 조회, 넘으면 전체 조회 후 거름
const PROCESSED_KEEP_DAYS = 120;
const CORP_CACHE_DAYS = 30;     // 회사 고유번호 목록은 해외 서버에서 받는 데 몇 분 걸려서 30일에 한 번만
const DAILY_KEEP_DAYS = 120;    // daily/*.json 보관 일수 (저장소가 계속 커지지 않게)
const ANT_DATA_URL = 'https://raw.githubusercontent.com/kimpobblare1/gemidata-data/data/antdata.json';

// ---------------------------------------------------------------- 공통 유틸
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const KST_MS = 9 * 3600e3;
function kstYmd(daysAgo = 0) {
  return new Date(Date.now() + KST_MS - daysAgo * 86400e3).toISOString().slice(0, 10).replace(/-/g, '');
}
function kstIsoNow() {
  return new Date(Date.now() + KST_MS).toISOString().replace('Z', '+09:00');
}
function isoDate(yyyymmdd) {
  const s = String(yyyymmdd || '');
  return s.length === 8 ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : s;
}
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(rel, obj) {
  const file = path.join(OUT_DIR, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n', 'utf8');
}
function splitList(s) {
  return String(s || '').split(/[,\n;]+/).map((x) => x.trim()).filter(Boolean);
}
const truthy = (v) => /^(1|true|y|yes|예)$/i.test(String(v || '').trim());

// ---------------------------------------------------------------- DART 호출
const FATAL_STATUS = new Set(['010', '011', '012', '901']); // 키 미등록·사용불가·IP 차단·키 만료
class DartError extends Error {
  constructor(status, message) {
    super(`DART ${status}: ${message}`);
    this.status = status;
    this.fatal = FATAL_STATUS.has(status);
  }
}
let lastCallAt = 0;
let apiCalls = 0;

function parseDartErrorText(text) {
  try {
    const j = JSON.parse(text);
    if (j && j.status) return { status: String(j.status), message: String(j.message || '') };
  } catch { /* XML 형태일 수 있음 */ }
  const st = text.match(/<status>\s*([^<]+?)\s*<\/status>/i);
  const msg = text.match(/<message>\s*([^<]*?)\s*<\/message>/i);
  return { status: st ? st[1] : 'unknown', message: msg ? msg[1] : text.slice(0, 200) };
}

/** DART API 호출. URL에는 인증키가 들어가므로 로그·에러 메시지에 URL을 절대 남기지 않음. */
async function dartFetch(endpoint, params, { binary = false, timeout = 30000, tries = 4 } = {}) {
  const key = process.env.DART_API_KEY || '';
  const url = `${API}/${endpoint}?${new URLSearchParams({ crtfc_key: key, ...params })}`;
  const MAX_TRY = tries;
  const NET_WAIT_MS = [5000, 15000, 30000]; // 응답이 늦을 때 기다렸다 다시 시도하는 간격
  for (let attempt = 1; attempt <= MAX_TRY; attempt++) {
    const wait = lastCallAt + CALL_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastCallAt = Date.now();
    apiCalls++;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(timeout) });
      if (!res.ok) throw new Error(`HTTP ${res.status} (${endpoint})`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (binary && buf[0] === 0x50 && buf[1] === 0x4b) return buf; // ZIP 정상 응답
      const parsed = binary ? parseDartErrorText(buf.toString('utf8')) : null;
      const json = binary ? parsed : JSON.parse(buf.toString('utf8'));
      const status = String(json.status);
      if (!binary && (status === '000' || status === '013')) return json;
      if ((status === '020' || status === '800') && attempt < MAX_TRY) { // 호출 한도 초과 / 점검
        await sleep(5000 * attempt);
        continue;
      }
      throw new DartError(status, json.message || '');
    } catch (err) {
      if (err instanceof DartError) throw err;
      if (attempt === MAX_TRY) throw new Error(`${endpoint} 응답 실패: ${err.message}`);
      const w = NET_WAIT_MS[Math.min(attempt, NET_WAIT_MS.length) - 1];
      console.warn(`  ${endpoint} ${attempt}번째 시도 실패 (${err.name}) → ${w / 1000}초 뒤 다시 시도`);
      await sleep(w);
    }
  }
  throw new Error('unreachable');
}

// ---------------------------------------------------------------- ZIP 해제 (외부 라이브러리 없이)
function unzip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('zip: 끝 레코드를 찾지 못함');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('zip: 중앙 디렉터리 손상');
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28);
    const elen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const off = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString('latin1');
    p += 46 + nlen + elen + clen;
    if (name.endsWith('/')) continue;
    const start = off + 30 + buf.readUInt16LE(off + 26) + buf.readUInt16LE(off + 28);
    const raw = buf.subarray(start, start + csize);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = zlib.inflateRawSync(raw);
    else throw new Error(`zip: 지원하지 않는 압축 방식 ${method}`);
    files.push({ name, data });
  }
  return files;
}

/** XML/HTML 바이트를 문자열로. 선언된 인코딩(EUC-KR 등)을 따르고, 깨지면 EUC-KR로 재시도. */
function decodeText(buf) {
  // 한국거래소 공시는 EUC-KR이라고 적혀 있어도 실제로는 UTF-8인 경우가 많아, 오류 없이 읽히면 UTF-8로 봄
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { /* EUC-KR 등 */ }
  const head = buf.subarray(0, 400).toString('latin1');
  const m = head.match(/encoding=["']([^"']+)["']/i) || head.match(/charset=["']?([\w-]+)/i);
  const enc = (m ? m[1] : 'utf-8').toLowerCase();
  const isKr = /euc-?kr|ks_c_5601|cp949|ksc5601|x-windows-949/.test(enc);
  if (isKr) return new TextDecoder('euc-kr').decode(buf);
  let s = new TextDecoder('utf-8').decode(buf);
  const broken = (s.match(/�/g) || []).length;
  if (broken > 20 && broken > s.length / 500) s = new TextDecoder('euc-kr').decode(buf);
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

// ---------------------------------------------------------------- 원문 → 평문 / 항목:값
function decodeEntities(s) {
  return s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&apos;|&#39;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => safeCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => safeCodePoint(Number(d)))
    .replace(/&amp;/gi, '&');
}
function safeCodePoint(n) {
  try { return String.fromCodePoint(n); } catch { return ''; }
}
function cleanInline(s) {
  return decodeEntities(String(s).replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' '))
    .replace(/[\s 　]+/g, ' ')
    .trim();
}
function attrNum(attrs, name) {
  const m = attrs.match(new RegExp(`\\b${name}\\s*=\\s*["']?(\\d+)`, 'i'));
  const n = m ? parseInt(m[1], 10) : 1;
  return n > 0 && n < 100 ? n : 1;
}

/** 표 하나를 행 배열로. COLSPAN/ROWSPAN을 펼쳐 칸 위치를 맞춤. */
function parseTable(tableHtml) {
  const grid = [];
  const rowRe = /<TR\b[^>]*>([\s\S]*?)<\/TR>/gi;
  let rm;
  let r = 0;
  while ((rm = rowRe.exec(tableHtml))) {
    grid[r] = grid[r] || [];
    const row = grid[r];
    const cellRe = /<(TD|TH|TE|TU)\b([^>]*)>([\s\S]*?)<\/\1>/gi;
    let cm;
    let c = 0;
    let hasCell = false;
    while ((cm = cellRe.exec(rm[1]))) {
      hasCell = true;
      while (row[c] !== undefined) c++;
      const text = cleanInline(cm[3]);
      const cs = attrNum(cm[2], 'COLSPAN');
      const rs = attrNum(cm[2], 'ROWSPAN');
      for (let dr = 0; dr < rs; dr++) {
        grid[r + dr] = grid[r + dr] || [];
        for (let dc = 0; dc < cs; dc++) grid[r + dr][c + dc] = text;
      }
      c += cs;
    }
    if (hasCell) r++;
    else grid.length = r;
  }
  return grid.map((row) => {
    const cells = [];
    for (let i = 0; i < row.length; i++) {
      const v = row[i] === undefined ? '' : row[i];
      if (cells.length && cells[cells.length - 1] === v) continue; // 펼친 칸의 중복 제거
      cells.push(v);
    }
    return cells;
  }).filter((cells) => cells.some((v) => v !== ''));
}

/** 행 → "항목: 값". 마지막 칸이 값, 앞 칸들이 항목(계층은 " > "로 연결). */
function rowsToKv(rows) {
  const kv = [];
  for (const cells of rows) {
    const nonEmpty = cells.filter((v) => v !== '');
    if (nonEmpty.length < 2) continue;
    const value = nonEmpty[nonEmpty.length - 1];
    const keyParts = nonEmpty.slice(0, -1).filter((v, i, a) => a.indexOf(v) === i);
    if (value === '-' && keyParts.length === 0) continue;
    kv.push({ key: keyParts.join(' > '), value });
  }
  return kv;
}

/** DART 원문(XML/HTML) → { text, kv, title } */
function parseDocument(src) {
  let s = String(src)
    .replace(/<\?xml[\s\S]*?\?>/g, '')
    .replace(/<!DOCTYPE[^>]*>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|head)\b[\s\S]*?<\/\1>/gi, '');

  const titleM = s.match(/<DOCUMENT-NAME\b[^>]*>([\s\S]*?)<\/DOCUMENT-NAME>/i) || s.match(/<TITLE\b[^>]*>([\s\S]*?)<\/TITLE>/i);
  const title = titleM ? cleanInline(titleM[1]) : '';

  const tableTexts = [];
  const kv = [];
  s = s.replace(/<TABLE\b[\s\S]*?<\/TABLE>/gi, (tbl) => {
    const rows = parseTable(tbl);
    kv.push(...rowsToKv(rows));
    tableTexts.push(rows.map((cells) => '| ' + cells.join(' | ') + ' |').join('\n'));
    return `\n\u0000T${tableTexts.length - 1}\u0000\n`;
  });

  s = s
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?(P|DIV|TITLE|SECTION-\d+|SECTION|LIBRARY|BODY|COVER|COVER-TITLE|PGBRK|LI|UL|OL|H\d|PART|CORRECTION|EXTRACTION|IMAGE|INSERTION|SPAN-BLOCK)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  s = decodeEntities(s);

  const lines = s.split('\n')
    .map((l) => l.replace(/[\t  　]+/g, ' ').trim())
    .filter(Boolean)
    .map((l) => l.replace(/\u0000T(\d+)\u0000/g, (_, i) => tableTexts[Number(i)] || ''));
  return { title, text: lines.join('\n').replace(/\n{3,}/g, '\n\n'), kv };
}

// ---------------------------------------------------------------- 공시 제목 → 카테고리
function normTitle(t) {
  return String(t || '').replace(/\s+/g, '');
}
/** "[기재정정]주요사항보고서(자기주식취득결정)" → { flags:['기재정정'], name:'주요사항보고서(자기주식취득결정)' } */
function parseTitle(reportNm) {
  let name = String(reportNm || '').trim();
  const flags = [];
  let m;
  while ((m = name.match(/^\[([^\]]+)\]\s*/))) {
    flags.push(m[1]);
    name = name.slice(m[0].length);
  }
  return { flags, name };
}
function compileRules(rules) {
  return (rules.categories || []).map((c) => ({
    ...c,
    includeRe: (c.include || []).map((p) => new RegExp(p)),
    excludeRe: (c.exclude || []).map((p) => new RegExp(p)),
    apiRe: (c.apis || []).map((a) => ({ ...a, re: new RegExp(a.match) })),
  }));
}
/** 위에서부터 처음 맞는 카테고리 하나 */
function matchCategory(reportNm, compiled, allowIds) {
  const t = normTitle(reportNm);
  for (const c of compiled) {
    if (allowIds && !allowIds.has(c.id)) continue;
    if (c.includeRe.some((re) => re.test(t)) && !c.excludeRe.some((re) => re.test(t))) return c;
  }
  return null;
}

// ---------------------------------------------------------------- 고유번호(corpCode) 목록
const MARKET = { Y: 'KOSPI', K: 'KOSDAQ', N: 'KONEX', E: '기타' };

async function loadCorpIndex() {
  const cacheFile = path.join(OUT_DIR, 'state', 'corpcode.json');
  const today = kstYmd();
  let cache = readJson(cacheFile, null);
  if (!cache || cache.fetched < kstYmd(CORP_CACHE_DAYS) || !Array.isArray(cache.corps) || !cache.corps.length) {
    const zip = await dartFetch('corpCode.xml', {}, { binary: true, timeout: 420000, tries: 2 }) // 7분×2번이라 작업 제한 30분 안에 끝남;
    const xmlFile = unzip(zip).find((f) => /\.xml$/i.test(f.name));
    if (!xmlFile) throw new Error('corpCode.xml 압축 안에 XML이 없음');
    const xml = decodeText(xmlFile.data);
    const corps = [];
    const re = /<list>([\s\S]*?)<\/list>/g;
    let m;
    const pick = (blk, tag) => {
      const x = blk.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
      return x ? decodeEntities(x[1]).trim() : '';
    };
    while ((m = re.exec(xml))) {
      const stock = pick(m[1], 'stock_code');
      if (!/^[0-9A-Z]{6}$/.test(stock)) continue; // 상장사만
      corps.push([pick(m[1], 'corp_code'), pick(m[1], 'corp_name'), stock]);
    }
    cache = { fetched: today, count: corps.length, corps };
    writeJson('state/corpcode.json', cache);
    console.log(`상장사 고유번호 ${corps.length}개 갱신`);
  }
  const byStock = new Map();
  const byName = new Map();
  for (const [corp_code, corp_name, stock_code] of cache.corps) {
    const c = { corp_code, corp_name, stock_code };
    byStock.set(stock_code, c);
    for (const k of [corp_name, corp_name.replace(/\s+/g, '').toLowerCase()]) {
      if (!byName.has(k)) byName.set(k, []);
      byName.get(k).push(c);
    }
  }
  return { byStock, byName, count: cache.corps.length };
}

function resolveStocks(tokens, idx) {
  const resolved = [];
  const unresolved = [];
  const seen = new Set();
  for (const raw of tokens) {
    const tok = raw.trim();
    const code = tok.replace(/^A(?=[0-9A-Z]{6}$)/i, '').toUpperCase();
    let hits = [];
    if (/^[0-9A-Z]{6}$/.test(code) && idx.byStock.has(code)) hits = [idx.byStock.get(code)];
    if (!hits.length && /^\d{5}[1-9A-Z]$/.test(code) && idx.byStock.has(code.slice(0, 5) + '0')) hits = [idx.byStock.get(code.slice(0, 5) + '0')]; // 우선주 → 보통주 회사
    if (!hits.length) hits = idx.byName.get(tok) || idx.byName.get(tok.replace(/\s+/g, '').toLowerCase()) || [];
    if (!hits.length) { unresolved.push(tok); continue; }
    for (const h of hits) {
      if (seen.has(h.corp_code)) continue;
      seen.add(h.corp_code);
      resolved.push({ input: tok, ...h });
    }
  }
  return { resolved, unresolved };
}

/** 개미데이터 시세 파일에서 시총 상위 + 그날 수급·공매도 TOP5 종목코드를 가져옴. 실패하면 빈 배열. */
function pickAutoCodes(data, capTop) {
  const codes = [];
  const add = (list, n) => (Array.isArray(list) ? list : []).slice(0, n).forEach((x) => x && x.code && codes.push(String(x.code)));
  add(data.marketCapTop, capTop);
  for (const k of ['institutionBuyTop', 'institutionSellTop', 'foreignBuyTop', 'foreignSellTop', 'shortSaleTop']) add(data[k], 5);
  return [...new Set(codes)];
}
async function loadAutoCodes(capTop) {
  try {
    const res = await fetch(ANT_DATA_URL, { signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return pickAutoCodes((await res.json()).data || {}, capTop);
  } catch (e) {
    console.warn(`시총 상위 종목을 자동으로 못 가져왔어요 (${e.message}) → targets.json의 stocks만 써요`);
    return [];
  }
}

/** 종목코드·종목명 목록 → 공시 목록 1건이 대상인지 확인하는 함수 (우선주 코드는 보통주로 봄). 맞으면 입력값, 아니면 null */
function makeTargetMatcher(tokens) {
  const map = new Map();
  for (const raw of tokens) {
    const t = raw.trim();
    const code = t.replace(/^A(?=[0-9A-Z]{6}$)/i, '').toUpperCase();
    const key = /^\d{5}[0-9A-Z]$/.test(code) ? code.slice(0, 5) + '0' : t.replace(/\s+/g, '').toLowerCase();
    if (!map.has(key)) map.set(key, t);
  }
  return (it) => map.get(String(it.stock_code || '').trim()) || map.get(String(it.corp_name || '').replace(/\s+/g, '').toLowerCase()) || null;
}

/** 대상 종목·카테고리·기간 결정. 우선순위: 실행 입력값 → 오늘 지정 종목(state/today-targets.json) → dart/targets.json */
function decideSpec() {
  const today = kstYmd();
  const file = readJson(TARGETS_PATH, {}) || {};
  const todayFile = readJson(path.join(OUT_DIR, 'state', 'today-targets.json'), null);
  const inputStocks = (process.env.INPUT_STOCKS || '').trim();
  const inputCats = (process.env.INPUT_CATEGORIES || '').trim();

  let source;
  let stocksRaw;
  let catsRaw;
  if (inputStocks) {
    source = '실행 입력값';
    stocksRaw = inputStocks;
    catsRaw = inputCats || '';
  } else if (todayFile && todayFile.date === today && todayFile.stocks) {
    source = `오늘 지정 종목 (${todayFile.saved_at} 저장)`;
    stocksRaw = todayFile.stocks;
    catsRaw = inputCats || todayFile.categories || '';
  } else {
    source = 'dart/targets.json';
    stocksRaw = Array.isArray(file.stocks) ? file.stocks.join(',') : String(file.stocks || '');
    if (String(file.mode || '').toLowerCase() === 'all') stocksRaw = 'all';
    catsRaw = inputCats || (Array.isArray(file.categories) ? file.categories.join(',') : String(file.categories || ''));
  }
  const all = /^(all|전체)$/i.test(stocksRaw.trim());
  const days = Math.min(MAX_DAYS, Math.max(1, parseInt(process.env.INPUT_DAYS, 10) || parseInt(file.days, 10) || 2));
  return {
    source,
    mode: all ? 'all' : 'list',
    stocks: all ? [] : splitList(stocksRaw),
    stocksRaw: all ? 'all' : stocksRaw,
    auto: !all && source === 'dart/targets.json' && file.auto === true,
    autoCapTop: parseInt(file.auto_market_cap_top, 10) || 50,
    picked: !!inputStocks || source.startsWith('오늘 지정'), // 사람이 종목을 지정하면 전체 상장사 조회 없이 그 종목만
    categories: splitList(catsRaw),
    days,
    force: truthy(process.env.INPUT_FORCE),
    keepToday: inputStocks && truthy(process.env.INPUT_KEEP_TODAY),
  };
}

// ---------------------------------------------------------------- 공시 목록
async function pageThrough(params, acc) {
  for (let page = 1; ; page++) {
    const j = await dartFetch('list.json', { ...params, page_no: String(page), page_count: '100' });
    if (j.status === '013' || !Array.isArray(j.list)) break;
    acc.push(...j.list);
    if (page >= Number(j.total_page || 1)) break;
  }
}
async function listDisclosures(bgn, end, spec, corps) {
  const acc = [];
  if (spec.mode === 'list' && !spec.wide && corps.length <= PER_CORP_QUERY_MAX) {
    for (const c of corps) await pageThrough({ corp_code: c.corp_code, bgn_de: bgn, end_de: end }, acc);
  } else {
    await pageThrough({ bgn_de: bgn, end_de: end }, acc);
  }
  const uniq = new Map();
  for (const it of acc) uniq.set(it.rcept_no, it);
  return [...uniq.values()];
}

// ---------------------------------------------------------------- 상세 수집
const apiCache = new Map();
async function fetchApiRecord(endpoint, item) {
  const key = `${endpoint}|${item.corp_code}|${item.rcept_dt}`;
  if (!apiCache.has(key)) {
    apiCache.set(key, dartFetch(`${endpoint}.json`, { corp_code: item.corp_code, bgn_de: item.rcept_dt, end_de: item.rcept_dt })
      .then((j) => (Array.isArray(j.list) ? j.list : [])));
  }
  const list = await apiCache.get(key);
  const rec = list.find((r) => r.rcept_no === item.rcept_no);
  if (!rec) return null;
  const out = {};
  for (const [k, v] of Object.entries(rec)) {
    if (['rcept_no', 'corp_cls', 'corp_code', 'corp_name'].includes(k)) continue;
    out[k] = v;
  }
  return out;
}

async function fetchDocument(rceptNo) {
  const zip = await dartFetch('document.xml', { rcept_no: rceptNo }, { binary: true });
  const files = unzip(zip).filter((f) => /\.(xml|html?)$/i.test(f.name));
  if (!files.length) throw new Error('원문 압축 안에 문서 파일이 없음');
  const main = files.find((f) => f.name.startsWith(rceptNo + '.')) || [...files].sort((a, b) => b.data.length - a.data.length)[0];
  const parsed = parseDocument(decodeText(main.data));
  return {
    file: main.name,
    attachments: files.filter((f) => f !== main).map((f) => f.name),
    title: parsed.title,
    text: parsed.text.length > TEXT_LIMIT ? parsed.text.slice(0, TEXT_LIMIT) : parsed.text,
    text_truncated: parsed.text.length > TEXT_LIMIT,
    text_length: parsed.text.length,
    kv: parsed.kv.slice(0, KV_LIMIT),
  };
}

async function buildRecord(item, cat, corpInput) {
  const { flags, name } = parseTitle(item.report_nm);
  const rec = {
    rcept_no: item.rcept_no,
    rcept_dt: isoDate(item.rcept_dt),
    corp: {
      name: item.corp_name,
      stock_code: item.stock_code,
      corp_code: item.corp_code,
      market: MARKET[item.corp_cls] || item.corp_cls || '',
    },
    category: { id: cat.id, name: cat.name },
    title: item.report_nm.trim(),
    title_base: name,
    flags,
    is_correction: flags.some((f) => /정정/.test(f)),
    is_withdrawal: /철회|취소/.test(normTitle(name)),
    filer: item.flr_nm,
    remark: item.rm || '',
    source_url: `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${item.rcept_no}`,
    requested_as: corpInput || null,
    api: null,
    document: null,
    errors: [],
    collected_at: kstIsoNow(),
  };
  const api = cat.apiRe.find((a) => a.re.test(normTitle(name)));
  if (api) {
    try {
      const fields = await fetchApiRecord(api.endpoint, item);
      rec.api = { endpoint: api.endpoint, fields };
    } catch (e) {
      if (e.fatal) throw e;
      rec.errors.push({ step: `api:${api.endpoint}`, message: e.message });
    }
  }
  try {
    rec.document = await fetchDocument(item.rcept_no);
  } catch (e) {
    if (e.fatal) throw e;
    rec.errors.push({ step: 'document', message: e.message });
  }
  return rec;
}

// ---------------------------------------------------------------- 저장
function loadDaily(ymd) {
  return readJson(path.join(OUT_DIR, 'daily', `${ymd}.json`), null);
}
function saveDaily(ymd, items) {
  items.sort((a, b) => (a.rcept_no < b.rcept_no ? 1 : -1));
  writeJson(`daily/${ymd}.json`, { date: isoDate(ymd), count: items.length, items });
}
function rebuildLatest() {
  const items = [];
  const from = kstYmd(LATEST_DAYS - 1);
  const dir = path.join(OUT_DIR, 'daily');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^\d{8}\.json$/.test(f)) : [];
  for (const f of files) {
    if (f.slice(0, 8) < from) continue;
    const d = readJson(path.join(dir, f), null);
    if (d && Array.isArray(d.items)) items.push(...d.items);
  }
  items.sort((a, b) => (a.rcept_no < b.rcept_no ? 1 : -1));
  const head = { generated_at: kstIsoNow(), period: { from: isoDate(from), to: isoDate(kstYmd()) }, count: items.length };
  // latest.json은 원문 평문을 빼서 가볍게 (원문은 daily/*.json에 있음)
  writeJson('latest.json', { ...head, items: items.map((x) => (x.document ? { ...x, document: { ...x.document, text: undefined } } : x)) });
  // feed.json은 사이트 공시해설 페이지가 읽는 파일 (해설 문장 포함, 아주 가벼움)
  writeJson('feed.json', { ...head, items: buildFeed(items) });
  const old = kstYmd(DAILY_KEEP_DAYS);
  for (const f of files) if (f.slice(0, 8) < old) fs.unlinkSync(path.join(dir, f));
  return items.length;
}

// ---------------------------------------------------------------- 메인
async function main() {
  const startedAt = kstIsoNow();
  if (!process.env.DART_API_KEY) {
    console.error('DART_API_KEY가 없어요. GitHub 저장소 Settings → Secrets and variables → Actions에 등록해 주세요.');
    process.exit(2);
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const rules = compileRules(readJson(RULES_PATH, null) || { categories: [] });
  if (!rules.length) throw new Error(`공시 규칙이 비어 있어요: ${RULES_PATH}`);
  const spec = decideSpec();
  const allowIds = spec.categories.length ? new Set(spec.categories) : null;
  const unknownCats = spec.categories.filter((id) => !rules.some((r) => r.id === id));

  if (spec.auto) {
    const auto = await loadAutoCodes(spec.autoCapTop);
    if (auto.length) { spec.stocks = [...auto, ...spec.stocks]; spec.source += ` + 자동 ${auto.length}종목`; }
  }
  const wide = !spec.picked && rules.some((r) => r.scope === 'all' && (!allowIds || allowIds.has(r.id)));

  // 전체 상장사를 훑는 실행은 공시 목록에 든 종목코드로 바로 비교해요 (느린 고유번호 목록이 필요 없음)
  let resolved = [];
  let unresolved = [];
  if (spec.mode !== 'all' && !wide) ({ resolved, unresolved } = resolveStocks(spec.stocks, await loadCorpIndex()));
  const wideTargets = wide ? makeTargetMatcher(spec.stocks) : null;

  if (spec.keepToday) {
    writeJson('state/today-targets.json', {
      date: kstYmd(),
      saved_at: kstIsoNow(),
      stocks: spec.stocksRaw,
      categories: spec.categories.join(','),
    });
  }

  const bgn = kstYmd(spec.days - 1);
  const end = kstYmd();
  console.log(`대상: ${spec.mode === 'all' ? '전체 상장사' : wide ? `위험·증자·CB 등은 전체 상장사, 나머지는 ${spec.stocks.length}종목` : resolved.map((c) => c.corp_name).join(', ') || '(없음)'} | 출처: ${spec.source}`);
  console.log(`기간: ${bgn} ~ ${end} | 카테고리: ${spec.categories.join(',') || '전체'}`);
  if (unresolved.length) console.warn(`찾지 못한 종목: ${unresolved.join(', ')}`);

  const summary = {
    started_at: startedAt,
    trigger: process.env.GITHUB_EVENT_NAME || 'local',
    targets: {
      source: spec.source,
      mode: spec.mode,
      resolved: resolved.map(({ input, corp_name, stock_code }) => ({ input, corp_name, stock_code })),
      unresolved,
    },
    categories: spec.categories.length ? spec.categories : 'all',
    unknown_categories: unknownCats,
    period: { from: isoDate(bgn), to: isoDate(end) },
    listed_total: 0,
    matched: 0,
    skipped_already_collected: 0,
    collected: 0,
    with_errors: 0,
    errors: [],
  };

  const processedFile = path.join(OUT_DIR, 'state', 'processed.json');
  const processed = readJson(processedFile, {}) || {};
  const newByDay = new Map();

  spec.wide = wide;
  if (spec.mode === 'all' || wide || resolved.length) {
    const list = await listDisclosures(bgn, end, spec, resolved);
    summary.listed_total = list.length;
    const targetCodes = new Map(resolved.map((c) => [c.corp_code, c.input]));

    const matched = [];
    for (const it of list) {
      if (!it.stock_code || !String(it.stock_code).trim()) continue;
      const cat = matchCategory(it.report_nm, rules, allowIds);
      if (!cat) continue;
      const everyone = spec.mode === 'all' || (wide && cat.scope === 'all');
      const asked = wideTargets ? wideTargets(it) : targetCodes.get(it.corp_code) || null;
      if (!everyone && !asked) continue;
      if (!spec.force && processed[it.rcept_no]) { summary.skipped_already_collected++; continue; }
      matched.push({ it, cat, asked });
    }
    summary.matched = matched.length + summary.skipped_already_collected;
    console.log(`공시 ${list.length}건 중 규칙에 맞는 새 공시 ${matched.length}건 수집 시작`);

    for (const { it, cat, asked } of matched) {
      try {
        const rec = await buildRecord(it, cat, asked);
        const ymd = it.rcept_dt;
        if (!newByDay.has(ymd)) newByDay.set(ymd, []);
        newByDay.get(ymd).push(rec);
        summary.collected++;
        if (rec.errors.length) {
          summary.with_errors++;
          summary.errors.push({ rcept_no: it.rcept_no, corp: it.corp_name, errors: rec.errors });
        }
        const waitingApi = rec.api && !rec.api.fields && it.rcept_dt === end; // 접수 당일엔 정리된 값이 늦게 올라올 수 있어 다음 실행에서 다시 확인
        if (rec.document && !waitingApi) processed[it.rcept_no] = rec.collected_at; // 원문까지 받은 것만 완료 처리 → 실패분은 다음 실행에서 재시도
        console.log(`  ✔ ${it.corp_name} | ${it.report_nm.trim()}${rec.errors.length ? ' (일부 실패)' : ''}`);
      } catch (e) {
        if (e.fatal) throw e;
        summary.errors.push({ rcept_no: it.rcept_no, corp: it.corp_name, errors: [{ step: 'record', message: e.message }] });
        console.warn(`  ✖ ${it.corp_name} | ${it.report_nm.trim()} — ${e.message}`);
      }
    }
  } else {
    console.log('대상 종목이 없어 수집하지 않았어요. dart/targets.json 또는 실행 입력값(stocks)을 확인해 주세요.');
  }

  for (const [ymd, recs] of newByDay) {
    const prev = loadDaily(ymd);
    const map = new Map((prev && prev.items ? prev.items : []).map((x) => [x.rcept_no, x]));
    for (const r of recs) map.set(r.rcept_no, r);
    saveDaily(ymd, [...map.values()]);
  }
  const latestCount = rebuildLatest();

  const cutoff = kstYmd(PROCESSED_KEEP_DAYS);
  for (const k of Object.keys(processed)) if (k.slice(0, 8) < cutoff) delete processed[k];
  writeJson('state/processed.json', processed);

  summary.finished_at = kstIsoNow();
  summary.latest_count = latestCount;
  summary.api_calls = apiCalls;
  writeJson('runs/last-run.json', summary);
  const history = readJson(path.join(OUT_DIR, 'runs', 'history.json'), []) || [];
  history.unshift({
    started_at: summary.started_at,
    trigger: summary.trigger,
    source: spec.source,
    targets: spec.mode === 'all' ? 'all' : resolved.length,
    period: summary.period,
    collected: summary.collected,
    with_errors: summary.with_errors,
    api_calls: apiCalls,
  });
  writeJson('runs/history.json', history.slice(0, 100));

  console.log(`완료: 새로 수집 ${summary.collected}건, 이미 수집 ${summary.skipped_already_collected}건, 오류 ${summary.errors.length}건, API 호출 ${apiCalls}회`);
}

module.exports = { unzip, decodeText, parseDocument, parseTable, rowsToKv, parseTitle, compileRules, matchCategory, resolveStocks, normTitle, pickAutoCodes, makeTargetMatcher };

if (require.main === module) {
  main().catch((e) => {
    console.error('수집 실패:', e.message);
    if (e.fatal) console.error('인증키 문제예요. DART_API_KEY가 맞는지, 키 상태가 정상인지 확인해 주세요.');
    process.exit(e.fatal ? 2 : 1); // 2 = 다시 해도 안 되는 문제(인증키), 1 = 일시적일 수 있는 문제
  });
}

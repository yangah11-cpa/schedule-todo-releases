// AI 요약 (Claude API) — 사용자가 켰을 때만. 키는 프로그램에 저장하지 않고 keys.env(이름=값)에서 그때그때 읽음.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const MODEL = 'claude-haiku-5-5';
const API = () => process.env.ST_AI_BASE || 'https://api.anthropic.com';
let userData = '';
function init(d) {
  userData = d;
  // 1.0.104까지 앱에 암호화 저장하던 키 파일 정리 (이제 keys.env에서 읽음)
  for (const f of ['ai-key.bin', 'ai-admin-key.bin']) {
    try {
      fs.rmSync(path.join(d, f), { force: true });
    } catch {
      /* 무시 */
    }
  }
}
const cacheFile = () => path.join(userData, 'ai-cache.json');
const usageFile = () => path.join(userData, 'ai-usage.json');

/* ───── API 키: keys.env에서 읽기 (프로그램은 키를 저장하지 않음) ───── */
// 기본 위치: %USERPROFILE%\OneDrive\문서\keys\keys.env  (시험용으로 ST_KEYS_ENV로 바꿀 수 있음)
const KEY_NAMES = ['ANTHROPIC_API_KEY', 'CLAUDE_API_KEY'];
const ADMIN_NAMES = ['ANTHROPIC_ADMIN_KEY', 'CLAUDE_ADMIN_KEY'];
function keysEnvPath() {
  if (process.env.ST_KEYS_ENV) return process.env.ST_KEYS_ENV;
  const od = [process.env.OneDrive, path.join(os.homedir(), 'OneDrive')].filter(Boolean);
  const cands = od.flatMap((d) => ['문서', 'Documents'].map((x) => path.join(d, x, 'keys', 'keys.env')));
  return cands.find((f) => fs.existsSync(f)) || cands[0];
}

/** "이름=값" 줄들 → { 이름: 값 } (# 주석·빈 줄·export 접두어·따옴표 허용) */
function parseKeysEnv(txt) {
  const out = {};
  for (const raw of String(txt || '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '');
    out[m[1]] = v.trim();
  }
  return out;
}
/** keys.env에서 이름 목록 중 처음 찾은 값 → { name, value } (값은 저장하지 않음) */
function pick(names, test) {
  let env;
  try {
    env = parseKeysEnv(fs.readFileSync(keysEnvPath(), 'utf8'));
  } catch {
    return null;
  }
  for (const n of names) if (env[n] && test(env[n])) return { name: n, value: env[n] };
  return null;
}
const keyInfo = () => (process.env.ST_AI_KEY ? { name: 'ST_AI_KEY', value: process.env.ST_AI_KEY } : pick(KEY_NAMES, (v) => /^sk-ant-/.test(v) && !/^sk-ant-admin/.test(v)));
const adminInfo = () => (process.env.ST_AI_ADMIN_KEY ? { name: 'ST_AI_ADMIN_KEY', value: process.env.ST_AI_ADMIN_KEY } : pick(ADMIN_NAMES, (v) => /^sk-ant-admin/.test(v)));
const getKey = () => keyInfo()?.value || null;
const getAdminKey = () => adminInfo()?.value || null;
const readJson = (p, d) => {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return d;
  }
};
const month = () => new Date().toISOString().slice(0, 7);
// Haiku 5.5: 입력 $0.10 / 출력 $0.50 (100만 토큰당)
const costOf = (inn, out) => (inn * 0.1 + out * 0.5) / 1e6;
function status() {
  const u = readJson(usageFile(), {});
  const m = u[month()] || { n: 0, in: 0, out: 0 };
  // 전체 누적 (월별 키만 합산, _로 시작하는 설정 키는 제외)
  const all = { n: 0, in: 0, out: 0 };
  for (const [k, v] of Object.entries(u)) {
    if (k.startsWith('_') || !v || typeof v !== 'object') continue;
    all.n += v.n || 0;
    all.in += v.in || 0;
    all.out += v.out || 0;
  }
  const totalCost = costOf(all.in, all.out);
  const cr = u._credit || null; // { amount, baseCost, at }
  let credit = null;
  if (cr && typeof cr.amount === 'number') {
    const used = Math.max(0, totalCost - (cr.baseCost || 0));
    credit = { amount: cr.amount, at: cr.at || 0, used, left: cr.amount - used };
  }
  return {
    has: !!getKey(),
    adminHas: !!getAdminKey(),
    keyName: keyInfo()?.name || null,
    keysPath: keysEnvPath(),
    keysFound: fs.existsSync(keysEnvPath()),
    model: MODEL,
    month: m,
    cost: costOf(m.in, m.out),
    all,
    allCost: totalCost,
    credit,
    recon: u._recon || null,
  };
}
// 충전액 입력: 현재 누적 사용액을 기준점으로 저장 → 남은 잔액 = 충전액 - (이후 사용액)
function setCredit(amount) {
  const u = readJson(usageFile(), {});
  const n = Number(amount);
  if (!n || n <= 0) {
    delete u._credit;
    fs.writeFileSync(usageFile(), JSON.stringify(u));
    return { ok: true, credit: null };
  }
  let base = 0;
  for (const [k, v] of Object.entries(u)) {
    if (k.startsWith('_') || !v || typeof v !== 'object') continue;
    base += costOf(v.in || 0, v.out || 0);
  }
  u._credit = { amount: n, baseCost: base, at: Date.now() };
  fs.writeFileSync(usageFile(), JSON.stringify(u));
  return { ok: true };
}

const SYSTEM = `너는 한국의 회계·세무 실무자(회계사)가 받은 메일·문자·통화 녹음 글을 요약하는 도우미다.
반드시 아래 JSON 하나만 출력한다. 다른 말은 쓰지 않는다.
{"title":"30자 이내 제목","gist":"무엇에 대한 내용인지 1~2문장","requests":["상대가 나에게 요청한 일(없으면 빈 배열)"],"dues":[{"date":"YYYY-MM-DD","start":"HH:MM 또는 null","end":"HH:MM 또는 null","place":"장소 또는 null","text":"근거가 된 짧은 문장"}],"company":"관련 회사 이름 또는 null","work":true}
- 날짜는 기준 시각을 기준으로 "내일", "다음 주 화요일" 등을 실제 날짜로 바꾼다.
- 이미 지난 날짜, 인사말·서명·광고 문구는 넣지 않는다.
- work: 업무(회계·세무·감사·자문, 고객사·회사 동료·기관과의 일)와 관련 있으면 true. 가족·지인 사적 연락, 쇼핑·배송·카드·은행·광고·인증번호 같은 개인 알림이면 false. 애매하면 true.
- 통화 녹음 글은 음성 인식 결과라 틀린 글자가 있을 수 있으니 문맥으로 바로잡아 이해한다.
- 짧게 쓴다: requests 최대 5개, dues 최대 5개, 각 text는 40자 이내. 코드 블록(\`\`\`) 없이 JSON만.`;

/** 개인정보 가리기: 주민번호·카드·전화·계좌·이메일·긴 숫자 */
function mask(t) {
  return String(t || '')
    .replace(/\b\d{6}\s?-\s?[1-8]\d{6}\b/g, '[주민번호]')
    .replace(/\b\d{4}[- ]\d{4}[- ]\d{4}[- ]\d{3,4}\b/g, '[카드번호]')
    .replace(/(?:\+82[- ]?|\b0)(?:1[016789]|2|[3-6][1-5]|70|50\d)[- .)]?\d{3,4}[- .]?\d{4}\b/g, '[전화번호]')
    .replace(/\b(?:1[5-8]\d{2})-\d{4}\b/g, '[전화번호]')
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '[이메일]')
    .replace(/\b\d{2,6}-\d{2,6}-\d{2,8}(?:-\d{1,4})?\b/g, (m) => (m.replace(/\D/g, '').length >= 10 ? '[계좌·번호]' : m))
    .replace(/\b\d{10,16}\b/g, '[번호]');
}

// 오류 기록 (내용은 남기지 않고 원인만)
const logErr = (m) => {
  try {
    fs.appendFileSync(path.join(userData, 'ai-error.log'), `${new Date().toISOString()} ${String(m).slice(0, 300)}\n`);
  } catch {
    /* 무시 */
  }
};

let cache = null;
function getCache() {
  if (!cache) cache = readJson(cacheFile(), {});
  return cache;
}
function saveCache() {
  const ks = Object.keys(cache);
  if (ks.length > 3000) for (const k of ks.slice(0, ks.length - 3000)) delete cache[k];
  fs.writeFileSync(cacheFile(), JSON.stringify(cache));
}
const netFetch = (url, opt) => {
  try {
    const { net } = require('electron');
    if (net?.fetch) return net.fetch(url, opt);
  } catch {
    /* Electron 밖 */
  }
  return fetch(url, opt);
};

/**
 * 요약 하나. 같은 내용이면 저장해 둔 결과를 씀(비용 0).
 * @param {{id:string, kind:'mail'|'sms'|'call', from:string, subject?:string, at:string, body:string, cachedOnly?:boolean}} o
 */
async function summarize(o) {
  const body = (o.mask ? mask : String)(String(o.body || '').slice(0, 12000));
  const hash = crypto.createHash('sha1').update(`${o.mask ? 'm' : ''}|${o.kind}|${o.at}|${o.subject || ''}|${body}`).digest('hex').slice(0, 16);
  const c = getCache();
  // 첨부 전송을 끈 뒤 본문만으로 해시가 달라져도 이미 요약한 Outlook 메일은 다시 보내지 않는다.
  if (c[o.id]?.h === hash || (o.kind === 'mail' && o.reuseSavedMail && c[o.id]?.s)) return { ok: true, cached: true, sum: c[o.id].s };
  if (o.cachedOnly) return { ok: true, sum: null };
  const key = getKey();
  if (!key) return { ok: false, code: 'noKey', error: `API 키가 없습니다. keys.env에 ANTHROPIC_API_KEY=sk-ant-… 줄을 추가하세요. (${keysEnvPath()})` };
  const kind = { mail: '메일', sms: '문자', call: '통화 녹음 글' }[o.kind] || '메일';
  const from = o.mask ? (/[\d@]/.test(o.from || '') ? '상대' : String(o.from || '').replace(/<[^>]*>/g, '').trim()) : o.from || '';
  const subject = o.mask ? mask(o.subject) : o.subject;
  const user = `종류: ${kind}\n기준 시각: ${o.at}\n${o.kind === 'call' ? '통화 상대' : '보낸 사람'}: ${from}\n${subject ? `제목: ${subject}\n` : ''}\n내용:\n${body}`;
  let res;
  try {
    res = await netFetch(`${API()}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: MODEL, max_tokens: 2000, system: SYSTEM, messages: [{ role: 'user', content: user }] }),
    });
  } catch (e) {
    logErr(`net ${e.message}`);
    return { ok: false, code: 'net', error: `인터넷 연결 오류: ${e.message}` };
  }
  const j = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = j?.error?.message || `HTTP ${res.status}`;
    logErr(`http ${res.status} ${msg}`);
    const code = res.status === 401 ? 'auth' : /credit|balance|billing/i.test(msg) ? 'credit' : res.status === 429 ? 'rate' : 'error';
    const ko = { auth: 'API 키가 잘못되었거나 만료되었습니다.', credit: '크레딧이 부족합니다. Console → Billing에서 충전하세요.', rate: '요청이 많아 잠시 뒤 다시 시도합니다.' }[code];
    return { ok: false, code, error: ko || msg };
  }
  const text = (j.content || []).map((b) => b.text || '').join('').replace(/```(?:json)?/gi, '');
  let sum = null;
  try {
    sum = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
  } catch {
    logErr(`parse stop=${j.stop_reason} out=${j.usage?.output_tokens} len=${text.length}`);
    return { ok: false, code: 'parse', error: j.stop_reason === 'max_tokens' ? 'AI 응답이 너무 길어 잘렸습니다.' : 'AI 응답을 읽지 못했습니다.' };
  }
  // 사용량
  const u = readJson(usageFile(), {});
  const m = (u[month()] ||= { n: 0, in: 0, out: 0 });
  m.n++;
  m.in += j.usage?.input_tokens || 0;
  m.out += j.usage?.output_tokens || 0;
  fs.writeFileSync(usageFile(), JSON.stringify(u));
  c[o.id] = { h: hash, s: sum, t: Date.now() };
  saveCache();
  return { ok: true, sum };
}

// 월 범위 (UTC)
const monthRange = (ym) => {
  const [y, mo] = ym.split('-').map(Number);
  const start = new Date(Date.UTC(y, mo - 1, 1));
  const end = new Date(Date.UTC(y, mo, 1));
  return { start: start.toISOString(), end: end.toISOString() };
};
// 실제 사용량 조회 → 앱 계산내역과 비교. month 예: "2026-12" (기본: 이번 달)
async function reconcile(monthStr) {
  const admin = getAdminKey();
  if (!admin) return { ok: false, error: `Admin 키가 없습니다. keys.env에 ANTHROPIC_ADMIN_KEY=sk-ant-admin… 줄을 추가하세요. (${keysEnvPath()})` };
  const ym = /^\d{4}-\d{2}$/.test(monthStr || '') ? monthStr : month();
  const { start, end } = monthRange(ym);
  let page = null;
  let actualAll = 0; // 센트
  let actualModel = 0; // 센트, 이 앱 모델만
  try {
    for (let i = 0; i < 6; i++) {
      const qs = new URLSearchParams({ starting_at: start, ending_at: end, bucket_width: '1d', limit: '31' });
      qs.append('group_by[]', 'description');
      if (page) qs.set('page', page);
      const res = await netFetch(`${API()}/v1/organizations/cost_report?${qs}`, {
        headers: { 'x-api-key': admin, 'anthropic-version': '2023-06-01' },
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = j?.error?.message || `HTTP ${res.status}`;
        return { ok: false, error: res.status === 401 ? 'Admin 키가 잘못되었거나 권한이 없습니다.' : msg };
      }
      for (const b of j.data || []) {
        for (const r of b.results || []) {
          const amt = parseFloat(r.amount) || 0;
          actualAll += amt;
          if (r.model === MODEL) actualModel += amt;
        }
      }
      if (j.has_more && j.next_page) page = j.next_page;
      else break;
    }
  } catch (e) {
    return { ok: false, error: `조회 오류: ${e.message}` };
  }
  const u = readJson(usageFile(), {});
  const mm = u[ym] || { n: 0, in: 0, out: 0 };
  const appCost = costOf(mm.in, mm.out);
  const actualCost = actualModel / 100; // USD, 앱 모델만
  const actualTotal = actualAll / 100; // USD, 조직 전체
  const rec = { month: ym, appCost, actualCost, actualTotal, n: mm.n, at: Date.now() };
  (u._recon ||= {})[ym] = { appCost, actualCost, actualTotal, at: rec.at };
  // 최근 6개월치만 보관
  const keys = Object.keys(u._recon).sort();
  while (keys.length > 6) delete u._recon[keys.shift()];
  fs.writeFileSync(usageFile(), JSON.stringify(u));
  return { ok: true, ...rec };
}

module.exports = { init, setCredit, status, summarize, reconcile, mask, parseKeysEnv, keysEnvPath, MODEL };

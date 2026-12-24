// 실제 키, 저장 자료, Google 계정 없이 전송 직전까지 검사한다.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
function extract(file) {
  const text = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  return (start, end) => {
    const i = text.indexOf(start), j = text.indexOf(end, i);
    assert(i >= 0 && j > i, start);
    return text.slice(i, j);
  };
}
const pc = extract('src/renderer/app.js');
const ai = extract('src/ai.js');
const common = {
  clearTimeout() {}, setTimeout() { throw new Error('unexpected timer'); },
  setKeywords() {}, keywordsOf: (x) => x, mergeKeywords: (x) => x,
};
async function run() {
  const calls = [];
  const drive = {
    async load(name) { calls.push('read ' + name); return { ok: true, data: null }; },
    async save(name) { calls.push('write ' + name); return { ok: true }; },
    async delete(name) { calls.push('delete ' + name); return { ok: true, data: true }; },
  };
  const st = vm.runInNewContext(pc('const DEFAULT_SETTINGS =', 'const ALARMS_ALLDAY') + 'DEFAULT_SETTINGS');
  const since = '2026-12-01T10:00:00';
  const S = { g: { connected: true, drive: true }, mailList: [], data: { ai: { on: true, mask: true, since, budget: 7 } } };
  const m = { id: 'sample', source: 'mail', received: '2026-12-02T10:00:00', subject: '예시', from: 'a@example.invalid',
    body: '본문 b@example.invalid', attText: [{ name: 'private.xlsx', text: 'attachment-only' }] };
  const sample = { mail: m, work: { biz: true }, rule: { cat: 'request' }, sum: { cat: 'request', title: '예시' } };
  const app = vm.runInNewContext([
    pc('function aiState()', 'function aiToSum('), pc('function aiRequest(', 'async function aiQueue('),
    pc('function kwStore()', 'function companyNames('), pc('let phTimer =', 'setInterval(() => S.data && pushSummariesToPhone()'),
    '({aiState, aiRequest, aiTargets, pushSummariesToPhone, saveKw, syncKw, removePhoneSummary})',
  ].join('\n'), {
    ...common, window: { api: { drive } }, S, settings: () => st, save() {}, mailFp: () => 'fp',
    mvItems: () => [sample, { ...sample, mail: { ...m, received: '2026-11-01T00:00:00' } }],
  });
  assert.equal(app.aiState().on, true);
  assert.equal(app.aiState().since, since);
  assert.equal(app.aiState().budget, 7);
  assert.equal(app.aiTargets().length, 1);
  const req = app.aiRequest(m);
  assert.equal(req.mask, true);
  assert.equal(req.body, m.body);
  assert(!JSON.stringify(req).includes('private.xlsx'));
  assert(!JSON.stringify(req).includes('attachment-only'));
  const messages = [], cached = {};
  const summarize = vm.runInNewContext(ai('function mask(t)', 'const logErr =') +
    ai('async function summarize(o)', '  // 사용량') + '  return sum; }\nsummarize', {
    crypto: require('node:crypto'), getCache: () => cached, getKey: () => true,
    API: () => '', MODEL: '', SYSTEM: '',
    async netFetch(url, opts) {
      messages.push(JSON.parse(opts.body).messages[0].content);
      return { ok: true, json: async () => ({ content: [{ text: '{}' }] }) };
    },
  });
  for (const source of ['mail', 'sms', 'call']) await summarize(app.aiRequest({ ...m, source }));
  assert.equal(messages.length, 3);
  for (const sent of messages) {
    assert.match(sent, /본문/);
    assert.doesNotMatch(sent, /example\.invalid|private\.xlsx|attachment-only/);
  }
  cached.sample = { h: 'old', s: { title: '저장한 요약' } };
  assert.equal((await summarize(req)).cached, true);
  assert.equal(messages.length, 3);
  st.aiAttachmentSince = '2026-12-03T00:00:00';
  assert.equal(app.aiRequest(m).body, m.body);
  await summarize(app.aiRequest({ ...m, received: '2026-12-04T00:00:00' }));
  assert.match(messages.at(-1), /private\.xlsx/);
  assert.match(messages.at(-1), /attachment-only/);

  app.saveKw();
  await app.syncKw(true);
  await app.pushSummariesToPhone();
  assert.deepEqual(calls, []);
  st.syncKeywords = true;
  await app.syncKw(true);
  assert.deepEqual(calls.splice(0), ['read keywords.json', 'write keywords.json']);
  st.phoneSummary = true;
  await app.pushSummariesToPhone();
  assert.deepEqual(calls.splice(0), ['read mail-done.json', 'write mail-summary.json']);
  await assert.rejects(app.removePhoneSummary(), /꺼 주세요/);
  st.phoneSummary = false;
  await app.removePhoneSummary();
  assert.deepEqual(calls.splice(0), ['delete mail-summary.json']);
  st.phoneSummary = true;
  drive.load = async () => { st.phoneSummary = st.syncKeywords = false; return { ok: true, data: null }; };
  await app.pushSummariesToPhone();
  st.syncKeywords = true;
  await app.syncKw(true);
  assert.deepEqual(calls, []);

  // 설정 메뉴에서 실제로 만들어지는 체크박스와 변경 처리기를 확인한다.
  const body = { addEventListener(name, fn) { this[name] = fn; } };
  const ui = { body, h: String, renderUpdate() {}, render() {}, calVisible: () => true, clearTimeout() {} };
  S.g.connected = false;
  st.aiAttachmentSince = null;
  const openPC = vm.runInNewContext(pc('async function openSettings(', '/* ───────────── 알림 ─') + 'openSettings', {
    ...ui, S, settings: () => st, window: { api: { version: () => '', info: () => ({}), prefs: { get: () => ({}) } } },
    openModal: () => ({ el: { addEventListener() {} } }), $: (q) => q === '#setBody' ? body : q === '.mhead h1' ? {} : null,
    mailState: () => ({}), callState: () => ({}), kwStore: () => ({}), aiState: app.aiState,
    nowLocal: () => since, save() {},
  });
  await openPC('ai');
  const checks = () => [...body.innerHTML.matchAll(/<input type="checkbox" id="([^"]+)"\s*(checked)?>/g)].map(m => [m[1], !!m[2]]);
  assert.deepEqual(checks(), [['s-aion',true],['s-aimask',true],['s-aiatt',false],['s-phonesummary',false],['s-synckw',false]]);
  await body.change({ target: { id: 's-aiatt', checked: true } });
  await openPC('ai');
  assert.equal(checks()[2][1], true);
  console.log('PASS: PC settings, AI masking, attachments, cache, Drive controls and summary deletion');
}
run().catch((e) => { console.error(e); process.exitCode = 1; });

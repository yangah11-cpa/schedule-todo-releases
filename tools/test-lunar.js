// 실제 계정이나 앱 저장 폴더에 접근하지 않고 동기화 경로를 검사한다.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { randomUUID: uid } = require('node:crypto');
function part(file, start, end) {
  const s = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const i = s.indexOf(start), j = s.indexOf(end, i);
  assert(i >= 0 && j > i);
  return s.slice(i, j);
}
const timers = [];
vm.runInNewContext(part('src/main.js', 'function setupAutoUpdate()', "app.on('window-all-closed'") + 'setupAutoUpdate()', {
  app: { isPackaged: true }, ipcMain: { handle() {} }, require: () => ({ autoUpdater: { on() {} } }),
  setTimeout: (_, ms) => timers.push(['once', ms]), setInterval: (_, ms) => timers.push(['repeat', ms]),
});
assert.deepEqual(timers, [['once', 8000], ['repeat', 7200000]]);
const list = vm.runInNewContext('({' + part('src/google.js', 'async listLunar(', '  getEvent(') + '})', { URLSearchParams });
const fault = (status) => Object.assign(new Error('simulated ' + status), { status });
const event = () => ({
  id: uid(), calendarId: 'test/calendar', title: '예시', allDay: true, repeat: 'lunarYearly', calType: 'lunar',
  lunar: { month: 1, day: 1, baseYear: 2026, leap: false }, sync: 'pending', exdates: [],
});

async function run() {
  const lib = await import('../src/renderer/lib/gsync.js');
  const { lunarToSolar } = await import('../src/renderer/lib/lunar.js');
  const D = { today: () => '2026-01-01', parts: () => ({ y: 2026 }) };
  const db = new Map();
  let posts, fail, snapshot, stale, deny;
  const S = { g: { connected: true }, data: {} };
  const reset = () => {
    db.clear();
    posts = 0;
    fail = stale = deny = false;
    const e = event();
    S.data.events = [e];
    return e;
  };
  list.api = async (method, url) => {
    assert.equal(method, 'GET');
    const u = new URL(url, 'https://example.invalid');
    assert.equal(u.pathname, '/calendars/test%2Fcalendar/events');
    assert.equal(u.searchParams.get('privateExtendedProperty'), 'stApp=' + S.data.events[0].id);
    if (stale) return {};
    const at = Number(u.searchParams.get('pageToken'));
    const items = [...db.values()].slice(at, at + 2);
    return { items, nextPageToken: at + 2 < db.size ? String(at + 2) : null };
  };
  async function gcall(action, cal, id, payload) {
    if (action === 'lunar') return list.listLunar(cal, id);
    if (action === 'remove') return db.delete(id);
    if (action === 'get') return db.get(id);
    if (action === 'patch') {
      if (!db.has(id)) throw fault(404);
      db.set(id, { ...payload, id });
      return db.get(id);
    }
    assert.equal(action, 'insert');
    const body = id;
    assert.match(body.id, /^[0-9a-v]{5,1024}$/);
    posts++;
    if (db.has(body.id)) throw fault(409);
    if (fail === 'before' && posts === 4) throw fault(503);
    db.set(body.id, body);
    if (fail === 'after' && posts === 4) throw fault(503);
    return body;
  }
  const api = { save: async (data) => {
    if (deny) throw fault(500);
    snapshot = structuredClone(data.events[0]);
    return true;
  } };
  const push = vm.runInNewContext(part('src/renderer/app.js', 'async function deleteRemote(', 'async function processPending(') + 'pushEvent', {
    ...lib, D, S, uid, gcall, settings: () => ({ lunarYears: 10 }), save() {}, window: { api },
  });
  const check = (e) => {
    assert.equal(e.sync, 'ok', e.syncError);
    assert.equal(db.size, 10);
    assert.equal(new Set([...db.values()].map(x => x.extendedProperties.private.stYear)).size, 10);
    assert.equal(Object.keys(e.google.instances).length, 10);
    assert(!e.google.reserved);
  };
  let e = reset();
  fail = 'before';
  await push(e);
  assert.equal(e.sync, 'pending');
  assert.equal(Object.keys(e.google.instances).length, 3);
  await push(e);
  check(e);
  assert.equal(posts, 11);

  for (const delayed of [false, true]) {
    e = reset();
    fail = 'after';
    await push(e);
    assert.equal(db.size, 4);
    assert.equal(e.sync, 'pending');
    stale = delayed;
    S.data.events = [snapshot]; // 첫 요청 직전 저장본으로 재시작
    e = snapshot;
    await push(e);
    check(e);
  }
  e = reset();
  await Promise.all([push(e), push(e)]);
  check(e);
  assert.equal(posts, 10);
  e.google = null; // 예전 판에서 연도별 번호를 잃은 상태, 여러 페이지에 걸쳐 조회
  await push(e);
  check(e);
  assert.equal(posts, 10);
  const first = e.google.instances[2026];
  db.delete(first);
  await push(e);
  check(e);
  assert.notEqual(e.google.instances[2026], first);
  e.exdates = [lunarToSolar(2026, 1, 1, false).date];
  await push(e);
  assert.equal(db.size, 9);
  e.exdates = [];
  await push(e);
  check(e);
  db.set('other', { ...db.get(e.google.instances[2026]), id: 'other' });
  e.google = null;
  await push(e);
  assert.equal(e.sync, 'pending');
  assert.equal(db.size, 11);
  assert.match(e.syncError, /여러 개/);
  e = reset();
  deny = true;
  await push(e);
  assert.equal(e.sync, 'pending');
  assert.equal(posts, 0);
  e = reset();
  fail = 'after';
  await push(e);
  const id = e.google.reserved[2029];
  db.get(id).extendedProperties.private.stApp = 'other';
  await push(e);
  assert.equal(e.sync, 'pending');
  assert.equal(db.get(id).extendedProperties.private.stApp, 'other');
  assert.equal(db.size, 4);
  const cal = (url, { method, body } = {}) => {
    const key = url.split('?')[0].split('/').pop();
    if (method === 'POST') return gcall('insert', '', body);
    if (method === 'PATCH') return gcall('patch', '', key, body);
    return gcall('get', '', key);
  };
  const create = vm.runInNewContext(part('docs/app.js', 'async function createEvent(f)', 'async function updateEvent(') + 'createEvent', {
    ...lib, lunarToSolar, cal, uid, D, LUNAR_YEARS: 10,
  });
  const form = () => ({ ...event(), lMonth: 1, lDay: 1, leap: false, place: '', alarm: '' });
  reset();
  fail = 'after';
  const f = form();
  await assert.rejects(create(f), /503/);
  assert.equal(db.size, 4);
  await create(f);
  assert.equal(db.size, 10);
  assert.equal(posts, 11);
  assert.deepEqual([...db.values()].map(x => x.extendedProperties.private.stYear).sort(),
    Array.from({ length: 10 }, (_, i) => String(2026 + i)));
  await create(form());
  assert.equal(db.size, 20); // 같은 제목으로 새로 만든 별도 일정은 합치지 않음
  console.log('OK: update timers, PC interruption/restart/retry, conflict, exclusions, PWA retry and separate events');
}
run().catch((err) => { console.error(err); process.exitCode = 1; });

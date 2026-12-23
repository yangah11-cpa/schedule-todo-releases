// node tools/test-storage.js — 오직 이 테스트가 만든 임시 폴더에서만 실행
const fs = require('fs');
const path = require('path');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { randomUUID } = require('crypto');
const { loadData, sweepCards, cleanupCards } = require('../src/storageSafety');
const renderer = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8');
const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'schedule-safety-'));
const file = (p, s) => fs.writeFileSync(p, typeof s === 'string' ? s : JSON.stringify(s));
const read = (p) => fs.readFileSync(p, 'utf8');
const old = Date.now() - 2 * 86400000;
const age = (p, ms = old) => fs.utimesSync(p, new Date(ms), new Date(ms));
const data = (notes = [], pendingCleanup = []) => ({ events: [], todos: [], memo: { cos: [], notes, pendingCleanup } });
const fault = (code) => { throw Object.assign(new Error(code), { code }); };
function override(key, fn, action) {
  const base = fs[key];
  fs[key] = (...args) => fn(base, ...args);
  try { action(); } finally { fs[key] = base; }
}
let n = 0;
function test(name, run) {
  const dir = fs.mkdtempSync(path.join(root, 't-'));
  const p = (...parts) => path.join(dir, ...parts);
  const db = p('data.json'), bak = p('data.bak.json');
  const assets = () => {
    const img = randomUUID(), att = randomUUID();
    const image = p('memo-img', img + '.png'), sub = p('memo-files', att);
    const doc = path.join(sub, '문서.txt');
    fs.mkdirSync(p('memo-img')); fs.mkdirSync(sub, { recursive: true });
    file(image, 'img'); file(doc, 'doc'); [image, doc, sub].forEach((x) => age(x));
    const html = '<img data-mimg="' + img + '.png"><span data-matt="' + att + '/문서.txt"></span>';
    const queue = [{ id: img, ext: '.png', at: old }, { id: att, ext: '', at: old }];
    const intact = () => { assert.equal(read(image), 'img'); assert.equal(read(doc), 'doc'); };
    return { image, sub, doc, html, queue, intact };
  };
  const from = p('from'), to = p('to'), name1 = '개인명함첩_1.xlsx';
  fs.mkdirSync(from); fs.mkdirSync(to);
  const source = path.join(from, name1), dest = path.join(to, name1);
  run({ db, bak, dir, assets, from, to, source, dest });
  console.log('PASS', ++n, name);
}
async function main() {
  test('최초 실행', ({ db }) => assert.deepEqual(loadData(db).data.todos, []));
  test('메모가 없는 구버전', ({ db, assets }) => {
    const a = assets(); file(db, { events: [], todos: [] }); loadData(db); a.intact();
  });
  test('원본과 백업 손상', ({ db, bak, assets }) => {
    const a = assets(); file(db, '{'); file(bak, '{bad'); assert.throws(() => loadData(db));
    assert.equal(read(db), '{'); assert.equal(read(bak), '{bad'); a.intact();
  });
  test('저장본 없이 첨부만 남은 경우', ({ db, assets }) => {
    const a = assets(); assert.throws(() => loadData(db)); a.intact();
  });
  test('임시 저장본만 남은 경우', ({ db }) => { file(db + '.tmp', data()); assert.throws(() => loadData(db)); });
  test('백업 복구와 손상 원본 보존', ({ db, bak, dir, assets }) => {
    const a = assets(); file(db, '{'); file(bak, data([], a.queue)); const saved = read(bak);
    assert.ok(loadData(db).restored); assert.equal(read(db), saved); assert.equal(read(bak), saved);
    assert.equal(read(path.join(dir, fs.readdirSync(dir).find((s) => s.includes('.damaged-')))), '{'); a.intact();
  });
  test('복구 쓰기 실패', ({ db, bak, assets }) => {
    const a = assets(); file(db, 'broken'); file(bak, data()); const saved = read(bak);
    override('renameSync', () => fault('EPERM'), () => assert.throws(() => loadData(db)));
    assert.equal(read(db), 'broken'); assert.equal(read(bak), saved); a.intact();
  });
  test('비정상 메모 구조', ({ db, assets }) => {
    const a = assets(); file(db, data([{}], a.queue)); assert.throws(() => loadData(db)); a.intact();
  });
  test('백업 누락·손상 시 보류', ({ db, bak, assets }) => {
    const a = assets(); file(db, data([], a.queue)); loadData(db); a.intact(); file(bak, '{'); loadData(db); a.intact();
  });
  test('다른 노트의 글상자에서 사용하는 파일 보호', ({ db, bak, assets }) => {
    const a = assets(); file(db, data([{ html: '', boxes: [{ html: a.html }] }], a.queue)); file(bak, data());
    assert.equal(loadData(db).data.memo.pendingCleanup.length, 0); a.intact();
  });
  test('직전 백업에서 사용 중', ({ db, bak, assets }) => {
    const a = assets(); file(db, data([], a.queue)); file(bak, data([{ html: a.html }])); loadData(db); a.intact();
  });
  test('삭제 후 하루 미경과', ({ db, bak, assets }) => {
    const a = assets(); file(db, data([], a.queue.map((x) => ({ ...x, at: Date.now() })))); file(bak, data()); loadData(db); a.intact();
  });
  test('정상 정리 및 다른 파일 보호', ({ db, bak, dir, assets }) => {
    const a = assets(); const spare = path.join(dir, 'memo-img', randomUUID() + '.png'); file(spare, 'other'); age(spare);
    file(db, data([], a.queue)); file(bak, data()); loadData(db);
    assert.ok(!fs.existsSync(a.image) && !fs.existsSync(a.sub)); assert.equal(read(spare), 'other');
  });
  test('추가 파일이 있는 첨부 폴더 보존', ({ db, bak, assets }) => {
    const a = assets(); file(path.join(a.sub, '추가.txt'), 'x'); age(a.sub);
    file(db, data([], a.queue.slice(1))); file(bak, data()); loadData(db); a.intact();
  });
  test('실제 화면 함수로 삭제 후보 선별', ({ assets }) => {
    const a = assets(); const memo = {};
    const helpers = renderer.match(/^const memo(?:ImgNames|AttKeys) = .*$/gm).join('\n');
    const fn = renderer.match(/function queueMemoCleanup\([\s\S]*?\n\}/)[0];
    const queue = vm.runInNewContext(helpers + '\n' + fn + '\nqueueMemoCleanup', { memoData: () => memo });
    queue([{ html: a.html }], a.html); assert.equal(memo.pendingCleanup, undefined);
    queue([{ html: a.html, boxes: [{ html: a.html }] }]); assert.equal(memo.pendingCleanup.length, 2);
    assert.deepEqual(Array.from(memo.pendingCleanup, (x) => x.id), a.queue.map((x) => x.id));
  });
  test('동일 폴더와 정리 우회 차단', ({ from, source }) => {
    file(source, 'x'); assert.throws(() => sweepCards(from, from)); assert.throws(() => cleanupCards(from, 3, from)); assert.equal(read(source), 'x');
  });
  test('다른 경로로 접근한 같은 폴더', ({ from, source, dir }) => {
    file(source, 'x'); let alias = path.join(dir, 'alias');
    try { fs.symlinkSync(from, alias, 'junction'); }
    catch (err) {
      if (!['EPERM', 'EACCES'].includes(err.code)) throw err;
      alias = path.relative(process.cwd(), from);
      console.log('연결 폴더 생성 권한 없음 — 상대 경로로 대조');
    }
    assert.throws(() => sweepCards(from, alias)); assert.throws(() => cleanupCards(alias, 3, from)); assert.equal(read(source), 'x');
  });
  test('정상 이동과 날짜 보존', ({ from, to, source, dest }) => {
    file(source, 'new'); age(source); sweepCards(from, to); assert.equal(read(dest), 'new'); assert.ok(!fs.existsSync(source));
    assert.ok(Math.abs(fs.statSync(dest).mtimeMs - old) < 5);
  });
  test('동명 파일 덮어쓰기 방지', ({ from, to, source, dest }) => {
    file(source, 'new'); file(dest, 'old'); const { moved } = sweepCards(from, to);
    assert.equal(read(dest), 'old'); assert.equal(read(path.join(to, moved[0])), 'new'); assert.ok(!fs.existsSync(source));
  });
  test('링크 미지원 경로에서 동명 충돌', ({ from, to, source, dest }) => {
    file(source, 'new'); file(dest, 'old');
    override('linkSync', () => fault('ENOTSUP'), () => sweepCards(from, to));
    assert.equal(read(dest), 'old'); assert.equal(read(dest.replace('.xlsx', ' (2).xlsx')), 'new');
  });
  test('복사 실패 시 양쪽 보존', ({ from, to, source, dest }) => {
    file(source, 'new'); file(dest, 'old');
    override('copyFileSync', () => fault('ENOSPC'), () => assert.throws(() => sweepCards(from, to)));
    assert.equal(read(source), 'new'); assert.equal(read(dest), 'old');
  });
  test('복사본 내용 변조 감지', ({ from, to, source }) => {
    file(source, 'new'); override('copyFileSync', (base, a, b) => file(b, 'bad'), () => assert.throws(() => sweepCards(from, to)));
    assert.equal(read(source), 'new'); assert.deepEqual(fs.readdirSync(to), []);
  });
  test('이동 중 원본 변경 감지', ({ from, to, source }) => {
    file(source, 'new'); override('copyFileSync', (base, ...args) => { base(...args); file(source, 'more'); }, () => assert.throws(() => sweepCards(from, to)));
    assert.equal(read(source), 'more'); assert.deepEqual(fs.readdirSync(to), []);
  });
  test('원본 잠금 시 양쪽 파일 보존', ({ from, to, source, dest }) => {
    file(source, 'new'); const original = fs.realpathSync.native(source);
    override('unlinkSync', (base, f) => fs.realpathSync.native(f) === original ? fault('EBUSY') : base(f), () => assert.throws(() => sweepCards(from, to)));
    assert.equal(read(source), 'new'); assert.equal(read(dest), 'new');
  });
  test('최신 3개 유지와 무관 파일 보호', ({ from, to }) => {
    for (let i = 0; i < 5; i++) {
      const p = path.join(to, '리멤버_명함_' + i + '.xlsx'); file(p, String(i)); age(p, old + i * 2000);
    }
    const other = path.join(to, '기타.xlsx'); file(other, 'x'); age(other, old - 5000);
    assert.deepEqual(cleanupCards(to, 3, from).deleted.sort(), ['리멤버_명함_0.xlsx', '리멤버_명함_1.xlsx']);
    assert.equal(read(other), 'x'); assert.equal(fs.readdirSync(to).length, 4);
  });
  const fn = renderer.match(/async function autoImportContacts\([\s\S]*?\n\}/)[0];
  let called = 0;
  const contacts = { sweep: async () => ({ ok: false, error: '이동 중단' }), newest: () => called++, cleanup: () => called++ };
  const run = vm.runInNewContext(fn + '\nautoImportContacts', { ctAutoCfg: () => ({ folder: 'test' }), window: { api: { contacts } } });
  assert.equal((await run()).ok, false); assert.equal(called, 0);
  console.log('PASS', ++n, '화면에서 이동 실패 후 반영·정리 중단');
}
main().catch((err) => { console.error(err); process.exitCode = 1; }).finally(() => {
  const real = fs.realpathSync(root);
  if (path.dirname(real) === fs.realpathSync(require('os').tmpdir()) && path.basename(real).startsWith('schedule-safety-'))
    fs.rmSync(real, { recursive: true, force: true });
});

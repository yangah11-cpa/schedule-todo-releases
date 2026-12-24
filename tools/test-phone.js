// 휴대폰 기능 제거 뒤 남아야 할 기록과 동작을 실제 계정 없이 확인한다.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = (file) => fs.readFileSync(path.join(__dirname, '../docs', file), 'utf8');
const src = read('app.js');
function part(a,b) {
  const i = src.indexOf(a), j = src.indexOf(b,i);
  assert(i >= 0 && j > i, a);
  return src.slice(i,j);
}

async function run() {
  assert.doesNotMatch(read('index.html'), /viewMail|mailBadge/);
  assert.doesNotMatch(src, /scanGmail|mailCandidates|openGmailCands|loadMailSum|markMailDone|learnWords|syncKw|findSimilar|applyAuto|mail-summary\.json|mail-done\.json|keywords\.json/);
  const retired = ['st.mailsum','st.maildone','st.gm.cands','st.gm.seen','st.gm.done','st.hist','st.kw','st.sharing'];
  const keep = ['st.events','st.contacts','st.tasks','st.team','st.calendars','st.gmailOk','st.token','st.pushDevice','st.other'];
  const data = new Set([...retired,...keep]);
  const cleanup = part('function clearRetiredPhoneData()', '/** 클립보드 복사');
  for (let i = 0; i < 2; i++)
    vm.runInNewContext(cleanup, {localStorage:{removeItem:k=>data.delete(k)}});
  assert.deepEqual([...data],keep);
  vm.runInNewContext(cleanup, {localStorage:{removeItem(){throw Error('disabled');}}});

  const changes = [], notices = [], saved = [], refresh = [];
  const S = { calendars:[{id:'cal', primary:true, writable:true}], tasks:[{id:'a',status:'needsAction'}] };
  const body = {addEventListener(k,f){this[k]=f;}};
  const el = {addEventListener(k,f){this[k]=f;}};
  let response = async () => { throw Error('offline'); };
  const ui = {
    S, store: {get:k=>k==='st.gmailOk',set:(k,v)=>saved.push([k,structuredClone(v)])},
    tasks:(p,r)=>{changes.push(r.body.status);return response(r.body);}, TASK_LIST:'task',
    toast:m=>notices.push(m), render(){}, tokenOk:()=>true,
    $:()=>({classList:{add(){},remove(){}}}), h:String, calVisible:()=>true,
    openSheet:()=>({el,body,close(){}}), VERSION:'test', pushStatus:()=>({ok:false}),
    solarToLunar:()=>null, setTimeout(){}, loadCalendars:()=>refresh.push('calendars'),
    loadEvents:()=>refresh.push('events'), loadTeam:()=>refresh.push('team'),
    loadContacts:()=>refresh.push('contacts'), loadTasks:()=>refresh.push('tasks'),
  };
  const app = vm.runInNewContext([
    part('async function refreshAll()', 'async function ensureMonthLoaded()'),
    part('const togglingTasks =','function openTask('),
    part('async function openSettings()', '/** 아래 메뉴 이동'),
    part('const ALARMS_ALLDAY =','async function createEvent('),
    '({refreshAll,toggleTask,openSettings,openEvent})',
  ].join('\n'),ui);
  await app.refreshAll();
  assert.deepEqual(refresh,['calendars','events','tasks','team','contacts']);
  assert.equal(notices.length,0);
  await app.openSettings();
  assert.match(body.innerHTML,/메일에서 가져오기/);
  assert.doesNotMatch(body.innerHTML,/후보|단어|요약|data-sharing/);
  app.openEvent(null,'2026-12-24');
  assert.match(body.innerHTML,/id="e-place" value=""/);
  assert.match(body.innerHTML,/id="e-people"/);
  assert.doesNotMatch(body.innerHTML,/data-autoclear/);
  app.openEvent({date:'2026-12-24',writable:true,allDay:true,place:'회의실',people:['참여자']});
  assert.match(body.innerHTML,/value="회의실"/);
  assert.match(body.innerHTML,/class="person">참여자/);

  await app.toggleTask('a');
  assert.equal(S.tasks[0].status,'needsAction');
  assert.equal(saved.length,0);
  assert.match(notices[0],/offline/);
  response=async ()=>({});
  await app.toggleTask('a');
  assert.equal(S.tasks[0].status,'needsAction');
  assert.equal(saved.length,0);
  let release;
  response=()=>new Promise(resolve=>{release=resolve;});
  const p = app.toggleTask('a');
  await app.toggleTask('a');
  assert.equal(changes.length,3);
  assert.equal(S.tasks[0].status,'needsAction');
  release({id:'a',status:'completed',completed:'2026-12-24T01:00:00Z'});
  await p;
  assert.equal(saved[0][1][0].status,'completed');
  response=async body=>({id:'a',...body});
  await app.toggleTask('a');
  assert.equal(S.tasks[0].status,'needsAction');
  assert.equal(saved.length,2);
  console.log('PASS: phone data cleanup, refresh, manual Gmail, event fields, confirmed task changes and offline failures');
}
run().catch(e=>{console.error(e);process.exitCode=1;});

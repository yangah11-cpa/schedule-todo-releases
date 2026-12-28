import * as D from './lib/dates.js';
import { solarToLunar, lunarToSolar, LUNAR_MAX_YEAR } from './lib/lunar.js';
import { expandEvent, nextOccurrence, firstOnOrAfter, describeRule, parseQuickAdd, EVENT_REPEAT_LABEL } from './lib/recur.js';
import { getHolidays } from './lib/holidays.js';
import { ctWhen, ctNextDue, ctLogEntry, ctPushLog, ctResultText, ctExtraText } from './lib/ctrun.js';
import { packContacts, hashText, CT_PHONE_FILE } from './lib/ctphone.js';
import { solarPayload, lunarTargets, lunarPayload, insertLunarOnce, fromGoogle, timeRange, composeDescription } from './lib/gsync.js';
import { parseTeamWorkbook, myEngagements, teamOn, sameClient } from './lib/team.js';
import { detectSheet as detectAuditSheet, computeRow as computeAuditRow, searchContracts as searchAuditContracts, DEFAULT_PROCS as AUDIT_PROCS, parseClipboardTable, mergePartner } from './lib/audit.js';
import { summarize, companyOf, domainOf, CAT_LABEL } from './lib/mailsum.js';
import { mailCandidates, stripQuoted, highlightHtml, parseShared, cleanSubject, mailFp, setKeywords, extractWords, scoreWords, mergeKeywords, keywordsOf, BASE_KEYS } from './lib/mailparse.js';

/* ───────────── 공통 ───────────── */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const h = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const uid = () => crypto.randomUUID();
const REPEAT_ICON =
  '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M17 2l4 4-4 4M3 11V9a3 3 0 0 1 3-3h15M7 22l-4-4 4-4M21 13v2a3 3 0 0 1-3 3H3"/></svg>';

const DEFAULT_SETTINGS = {
  showLunar: true,
  showHolidays: true,
  lunarYears: 10,
  calendarVisibility: {},
  defaultCalendar: null,
  pendingDeletes: [],
  pendingTaskDeletes: [],
  teamMe: '',
  tasksSync: true,
  phoneEvents: false,
  phoneSummary: false,
  syncKeywords: false,
  aiAttachmentSince: null,
  lastAlarmCheck: null,
};

const ALARMS_ALLDAY = [
  ['', '알림 없음'],
  ['360', '전날 오후 6시'],
  ['900', '1일 전 오전 9시'],
  ['3780', '3일 전 오전 9시'],
  ['9540', '7일 전 오전 9시'],
];
const ALARMS_TIMED = [
  ['', '알림 없음'],
  ['0', '시작 시각'],
  ['10', '10분 전'],
  ['30', '30분 전'],
  ['60', '1시간 전'],
  ['1440', '1일 전'],
];

// 할 일 알림 (이 컴퓨터에서만 알림)
const TODO_ALARMS_TIMED = [
  ['', '알림 없음'],
  ['0', '정시'],
  ['10', '10분 전'],
  ['30', '30분 전'],
  ['60', '1시간 전'],
  ['1440', '1일 전'],
];
const TODO_ALARMS_DATE = [
  ['', '알림 없음'],
  ['-540', '당일 오전 9시'],
  ['360', '전날 오후 6시'],
  ['900', '전날 오전 9시'],
];
/** 기존 할 일(알림 항목 이전)은 시간이 있으면 정시 알림 */
const todoAlarm = (t) => (t.alarm === undefined ? (t.time ? 0 : null) : t.alarm);

const S = {
  data: null,
  view: 'month',
  cursor: D.today(),
  tab: 'all',
  showDone: false,
  g: { configured: false, connected: false, account: null },
  calendars: [],
  gEvents: [],
  gRange: null,
  syncing: false,
  lastSync: null,
  syncError: null,
  items: new Map(),
  openSubAdd: null,
};
const settings = () => S.data.settings;

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => window.api.save(S.data), 250);
  scheduleTaskSync();
}

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast.tm);
  toast.tm = setTimeout(() => t.classList.remove('show'), 3200);
}

async function gcall(name, ...args) {
  const r = await window.api.google[name](...args);
  if (!r.ok) {
    if (r.code === 'not_connected') S.g.connected = false;
    const e = new Error(r.error);
    e.status = r.status;
    e.code = r.code;
    throw e;
  }
  return r.data;
}

/* ───────────── 보기 범위 ───────────── */
function viewRange() {
  const c = S.cursor;
  if (S.view === 'day') return { from: c, to: c };
  if (S.view === 'week') {
    const s = D.startOfWeek(c);
    return { from: s, to: D.addDays(s, 6) };
  }
  const { y, m } = D.parts(c);
  const first = D.make(y, m, 1);
  const start = D.startOfWeek(first);
  const weeks = Math.ceil((D.dow(first) + D.daysInMonth(y, m)) / 7);
  return { from: start, to: D.addDays(start, weeks * 7 - 1) };
}

function fetchRange() {
  const { from, to } = viewRange();
  return { from: D.addDays(from, -7), to: D.addDays(to, 7) };
}

/* ───────────── 캘린더 항목 수집 ───────────── */
function calendarColor(id) {
  return S.calendars.find((c) => c.id === id)?.color || null;
}
function isCalVisible(c) {
  const v = settings().calendarVisibility[c.id];
  return v === undefined ? c.selected : v;
}

function collectItems(from, to) {
  const items = [];
  S.items = new Map();
  let n = 0;
  const add = (it) => {
    it.idx = `i${n++}`;
    S.items.set(it.idx, it);
    items.push(it);
  };
  const localIds = new Set();

  for (const ev of S.data.events) {
    localIds.add(ev.id);
    for (const o of expandEvent(ev, from, to)) {
      add({
        kind: 'event',
        ev,
        date: o.date,
        endDate: o.endDate,
        title: ev.title,
        allDay: ev.allDay,
        startTime: ev.startTime,
        cls: ev.calType === 'lunar' ? 'l' : ev.calendarId === 'local' ? 'c' : 'g',
        color: null, // Google 일정은 캘린더 고유색 대신 파란색 계열로 통일
        lunar: ev.calType === 'lunar',
        lunarRepeat: ev.repeat === 'lunarYearly',
        pending: ev.calendarId !== 'local' && ev.sync === 'pending',
      });
    }
  }
  let googleHolidays = false;
  if (S.g.connected) {
    for (const g of S.gEvents) {
      if (g.appId && localIds.has(g.appId)) continue; // 이 프로그램이 만든 일정은 원본으로 표시
      if (g.endDate < from || g.date > to) continue;
      if (g.holidayCal) {
        // 구글 휴일 캘린더: 일정이 아니라 날짜 옆 휴일 이름으로 표시
        googleHolidays = true;
        add({ kind: 'holiday', date: g.date, endDate: g.endDate, title: g.title, allDay: true, cls: 'h', isPublic: !/기념일/.test(g.rawDesc || '') });
        continue;
      }
      add({ kind: 'gevent', g, date: g.date, endDate: g.endDate, title: g.title, allDay: g.allDay, startTime: g.startTime, cls: 'g', color: null });
    }
  }
  if (settings().showHolidays && !googleHolidays) {
    for (let y = D.parts(from).y; y <= D.parts(to).y; y++) {
      for (const [d, name] of getHolidays(y)) {
        if (d >= from && d <= to) add({ kind: 'holiday', date: d, endDate: d, title: name, allDay: true, cls: 'h', isPublic: true });
      }
    }
  }
  for (const t of S.data.todos) {
    if (t.deleted || !t.due || !t.showOnCalendar) continue;
    if (t.due < from || t.due > to) continue;
    add({ kind: 'todo', t, date: t.due, endDate: t.due, title: t.title, allDay: !t.time, startTime: t.time, cls: 't', done: t.done });
  }
  return items;
}

function byDay(items, from, to) {
  const map = new Map();
  for (let d = from; d <= to; d = D.addDays(d, 1)) map.set(d, []);
  for (const it of items) {
    let d = it.date < from ? from : it.date;
    const end = it.endDate > to ? to : it.endDate;
    for (; d <= end; d = D.addDays(d, 1)) map.get(d)?.push(it);
  }
  const rank = (it) => (it.kind === 'holiday' ? 0 : it.kind === 'todo' ? 3 : it.allDay ? 1 : 2);
  for (const list of map.values()) {
    list.sort((a, b) => rank(a) - rank(b) || (a.startTime || '').localeCompare(b.startTime || '') || a.title.localeCompare(b.title));
  }
  return map;
}

/** 드래그로 옮길 수 있는 항목인지 */
function movable(it) {
  if (it.kind === 'event' || it.kind === 'todo') return true;
  if (it.kind === 'gevent') return !!it.g.writable && !it.g.holidayCal;
  return false;
}

function chipHtml(it, day) {
  let label = it.title;
  if (it.kind === 'event' || it.kind === 'gevent') {
    if (!it.allDay && it.startTime && it.date === day) label = `${it.startTime} ${label}`;
    if (it.lunar) label = `${it.lunarRepeat ? '음 ↻' : '음'} ${label}`;
  }
  if (it.kind === 'todo') label = `${it.done ? '☑' : '☐'} ${label}`;
  const dot = it.color ? `<span class="cdot" style="background:${h(it.color)}"></span>` : '';
  const cls = `chip ${it.cls}${it.done ? ' done' : ''}${it.pending ? ' pending' : ''}`;
  if (it.kind === 'holiday') return `<span class="${cls}" title="${h(it.title)}">${h(label)}</span>`;
  return `<button type="button" class="${cls}" data-item="${it.idx}" title="${h(label)}"${movable(it) ? ' draggable="true"' : ''}>${dot}${h(label)}</button>`;
}

const isSpan = (it) => it.endDate > it.date;

/** 한 주(7일) 안에서 항목을 줄(lane)에 배치한다. 여러 날 일정은 이어진 막대 하나로. */
function layoutWeek(items, ws) {
  const we = D.addDays(ws, 6);
  const rank = (it) => (it.kind === 'todo' ? 3 : isSpan(it) ? 0 : it.allDay ? 1 : 2);
  const segs = items
    .filter((it) => it.kind !== 'holiday' && it.endDate >= ws && it.date <= we)
    .map((it) => {
      const s = it.date < ws ? ws : it.date;
      const e = it.endDate > we ? we : it.endDate;
      return { it, s, col: D.diffDays(ws, s), span: D.diffDays(s, e) + 1, contPrev: it.date < ws, contNext: it.endDate > we };
    });
  segs.sort(
    (a, b) =>
      rank(a.it) - rank(b.it) ||
      b.span - a.span ||
      a.col - b.col ||
      (a.it.startTime || '').localeCompare(b.it.startTime || '') ||
      a.it.title.localeCompare(b.it.title)
  );
  const lanes = [];
  for (const sg of segs) {
    for (let L = 0; ; L++) {
      if (!lanes[L]) lanes[L] = new Array(7).fill(false);
      let free = true;
      for (let c = sg.col; c < sg.col + sg.span; c++) if (lanes[L][c]) free = false;
      if (free) {
        for (let c = sg.col; c < sg.col + sg.span; c++) lanes[L][c] = true;
        sg.lane = L;
        break;
      }
    }
  }
  return { segs, laneCount: lanes.length };
}

function segHtml(sg, row) {
  const it = sg.it;
  let label = it.title;
  if (it.kind === 'event' || it.kind === 'gevent') {
    if (!it.allDay && it.startTime && sg.s === it.date) label = `${it.startTime} ${label}`;
    if (it.lunar) label = `${it.lunarRepeat ? '음 ↻' : '음'} ${label}`;
  }
  if (it.kind === 'todo') label = `${it.done ? '☑' : '☐'} ${label}`;
  const bar = sg.span > 1 || sg.contPrev || sg.contNext;
  const cls = `chip ${it.cls}${bar ? ' bar' : ''}${sg.contPrev ? ' cprev' : ''}${sg.contNext ? ' cnext' : ''}${it.done ? ' done' : ''}${it.pending ? ' pending' : ''}`;
  let style = `grid-column:${sg.col + 1} / span ${sg.span};grid-row:${row}`;
  if (bar && it.color) style += `;background:${it.color};color:#fff`;
  const dot = !bar && it.color ? `<span class="cdot" style="background:${h(it.color)}"></span>` : '';
  return `<button type="button" class="${cls}" data-item="${it.idx}" title="${h(label)}" style="${h(style)}"${movable(it) ? ' draggable="true"' : ''}>${dot}${h(label)}</button>`;
}

/* ───────────── 렌더링: 상단 상태 ───────────── */
function renderStatus() {
  const el = $('#syncStatus');
  let dot = '';
  let txt = '';
  if (!S.g.connected) {
    txt = S.g.configured ? 'Google 캘린더 연결 안 됨 · 설정에서 연결하세요' : 'Google 캘린더 미연결 · 이 PC에만 저장';
  } else if (S.syncing) {
    dot = 'on';
    txt = '동기화 중…';
  } else if (S.syncError) {
    dot = 'err';
    txt = `동기화 오류: ${S.syncError}`;
  } else {
    dot = 'on';
    const mins = S.lastSync ? Math.floor((Date.now() - S.lastSync) / 60000) : null;
    const when = mins === null ? '' : mins < 1 ? ' · 방금 동기화' : ` · ${mins}분 전 동기화`;
    txt = `Google 캘린더 연동됨${S.g.account ? ` (${S.g.account})` : ''}${when}`;
  }
  el.innerHTML = `<span class="dot ${dot}"></span><span class="txt" title="${h(txt)}">${h(txt)}</span>`;
  $('#btnSync').disabled = !S.g.connected || S.syncing;
}

/* ───────────── 렌더링: 캘린더 ───────────── */
function lunarText(d, force) {
  const l = solarToLunar(d);
  if (!l) return { text: '', first: false };
  const first = l.day === 1;
  const text = first || force ? `${l.leap ? '윤' : ''}${l.month}.${l.day}` : String(l.day);
  return { text, first };
}

function renderCalendar() {
  const { from, to } = viewRange();
  const today = D.today();
  const { y, m } = D.parts(S.cursor);
  const showLunar = settings().showLunar;
  $('#chkLunar').checked = showLunar;
  $$('.seg button').forEach((b) => b.classList.toggle('on', b.dataset.view === S.view));

  const items = collectItems(from, to);
  // 날짜별 휴일 이름(holi)과 빨간 날짜로 칠할 공휴일(red)
  const holi = new Map();
  const red = new Set();
  for (const it of items) {
    if (it.kind !== 'holiday') continue;
    for (let d = it.date; d <= it.endDate; d = D.addDays(d, 1)) {
      const prev = holi.get(d);
      if (!prev || !prev.split(', ').includes(it.title)) holi.set(d, prev ? `${prev}, ${it.title}` : it.title);
      if (it.isPublic) red.add(d);
    }
  }
  const days = byDay(items, from, to);
  const body = $('#calBody');

  if (S.view === 'month') {
    $('#calTitle').textContent = `${y}년 ${m}월`;
    const l1 = solarToLunar(D.make(y, m, 1));
    const l2 = solarToLunar(D.make(y, m, D.daysInMonth(y, m)));
    $('#calLunarRange').textContent =
      showLunar && l1 && l2 ? `음력 ${l1.leap ? '윤' : ''}${l1.month}월 ${l1.day}일 – ${l2.leap ? '윤' : ''}${l2.month}월 ${l2.day}일` : '';
    const weeks = (D.diffDays(from, to) + 1) / 7;
    const MAXL = 4; // 하루 칸에 보이는 최대 줄 수
    let html = `<div class="dow-row">${D.DOW_KO.map((d, i) => `<div class="${i === 0 ? 'sun' : i === 6 ? 'sat' : ''}">${d}</div>`).join('')}</div>`;
    html += '<div class="month2">';
    for (let w = 0; w < weeks; w++) {
      const ws = D.addDays(from, w * 7);
      const { segs } = layoutWeek(items, ws);
      const hidden = new Array(7).fill(0);
      const visible = [];
      for (const sg of segs) {
        if (sg.lane < MAXL) visible.push(sg);
        else for (let c = sg.col; c < sg.col + sg.span; c++) hidden[c]++;
      }
      const anyHidden = hidden.some(Boolean);
      html += `<div class="wk" style="grid-template-rows: 26px repeat(${MAXL}, 22px)${anyHidden ? ' 20px' : ''} minmax(4px, 1fr)">`;
      for (let c = 0; c < 7; c++) {
        const d = D.addDays(ws, c);
        const p = D.parts(d);
        const cls = [];
        if (p.m !== m) cls.push('out');
        if (c === 0) cls.push('sun');
        if (c === 6) cls.push('sat');
        if (red.has(d)) cls.push('hol');
        if (d === today) cls.push('today');
        const lt = showLunar ? lunarText(d, w === 0 && c === 0) : { text: '' };
        const hol = holi.get(d) || '';
        html += `<div class="dbg ${cls.join(' ')}" data-date="${d}" style="grid-column:${c + 1};grid-row:1 / -1"></div>
          <div class="dhead ${cls.join(' ')}" data-date="${d}" style="grid-column:${c + 1};grid-row:1">
            <button type="button" class="num" data-goday="${d}" title="${D.label(d)}">${p.d}</button>
            <span class="hname${red.has(d) ? '' : ' obs'}" title="${h(hol)}">${h(hol)}</span>
            <span class="lun${lt.first ? ' first' : ''}">${h(lt.text)}</span>
          </div>`;
      }
      for (const sg of visible) html += segHtml(sg, sg.lane + 2);
      hidden.forEach((n, c) => {
        if (n) html += `<button type="button" class="more" data-goday="${D.addDays(ws, c)}" style="grid-column:${c + 1};grid-row:${MAXL + 2}">+${n}개 더보기</button>`;
      });
      html += '</div>';
    }
    body.innerHTML = html + '</div>';
  } else if (S.view === 'week') {
    const a = D.parts(from);
    const b = D.parts(to);
    $('#calTitle').textContent =
      a.m === b.m ? `${a.y}년 ${a.m}월 ${a.d}일 – ${b.d}일` : `${a.y}년 ${a.m}월 ${a.d}일 – ${b.y !== a.y ? `${b.y}년 ` : ''}${b.m}월 ${b.d}일`;
    $('#calLunarRange').textContent = '';
    // 여러 날 일정은 위쪽에 이어진 막대로, 하루 일정은 각 요일 칸에 목록으로
    const spans = items.filter((it) => it.kind !== 'holiday' && isSpan(it));
    const { segs, laneCount } = layoutWeek(spans, from);
    let html = `<div class="week2" style="grid-template-rows: auto${laneCount ? ` repeat(${laneCount}, 24px)` : ''} 1fr">`;
    let i = 0;
    for (const [d, list] of days) {
      const cls = ['wcol'];
      if (i === 0) cls.push('sun');
      if (i === 6) cls.push('sat');
      if (red.has(d)) cls.push('hol');
      if (d === today) cls.push('today');
      const lt = showLunar ? solarToLunar(d) : null;
      const evs = list.filter((it) => it.kind !== 'holiday' && !isSpan(it));
      const hol = list.filter((it) => it.kind === 'holiday').map((it) => it.title).join(', ');
      html += `<div class="wbg ${cls.join(' ')}" data-date="${d}" style="grid-column:${i + 1};grid-row:1 / -1"></div>
        <div class="whead ${cls.join(' ')}" data-goday="${d}" style="grid-column:${i + 1};grid-row:1">
          <span class="n">${D.parts(d).d}</span><span class="xs muted">${D.DOW_KO[i]}${lt ? ` · 음 ${lt.leap ? '윤' : ''}${lt.month}.${lt.day}` : ''}</span>
          ${hol ? `<span class="hname xs${red.has(d) ? '' : ' obs'}">${h(hol)}</span>` : ''}
        </div>
        <div class="wlist" data-date="${d}" style="grid-column:${i + 1};grid-row:${laneCount + 2}">
          ${evs.map((it) => chipHtml(it, d)).join('')}
        </div>`;
      i++;
    }
    for (const sg of segs) html += segHtml(sg, sg.lane + 2);
    body.innerHTML = html + '</div>';
  } else {
    const d = S.cursor;
    $('#calTitle').textContent = D.label(d);
    const l = solarToLunar(d);
    $('#calLunarRange').textContent = showLunar && l ? `음력 ${l.leap ? '윤' : ''}${l.month}월 ${l.day}일` : '';
    const list = days.get(d) || [];
    const hol = list.filter((it) => it.kind === 'holiday');
    const evs = list.filter((it) => it.kind === 'event' || it.kind === 'gevent');
    const tds = list.filter((it) => it.kind === 'todo');
    const color = (it) =>
      it.cls === 'l' ? 'var(--lunar)' : it.cls === 'c' ? 'var(--local-ink)' : 'var(--accent)';
    const meta = (it) => {
      const src = it.kind === 'event' ? it.ev : it.g;
      const parts = [];
      if (it.kind === 'event') {
        if (it.lunar) parts.push(`음력 ${src.lunar.leap ? '윤' : ''}${src.lunar.month}.${src.lunar.day}`);
        if (src.repeat && src.repeat !== 'none') parts.push(EVENT_REPEAT_LABEL[src.repeat]);
        parts.push(src.calendarId === 'local' ? '이 PC에만' : S.calendars.find((c) => c.id === src.calendarId)?.summary || 'Google');
      } else {
        parts.push(src.calendarName);
        if (src.recurringEventId) parts.push('반복');
      }
      if (src.place) parts.push(`장소: ${src.place}`);
      if (src.people?.length) parts.push(`참여: ${src.people.join(', ')}`);
      return parts.map((p) => `<span>${h(p)}</span>`).join('');
    };
    let html = '<div class="dayview">';
    if (hol.length) html += `<div class="warn" style="font-size:13px">${h(hol.map((x) => x.title).join(', '))}</div>`;
    html += '<h3>일정</h3>';
    if (!evs.length) html += '<div class="empty">일정이 없습니다. 아래 빈 곳을 클릭하거나 "+ 일정"으로 추가하세요.</div>';
    for (const it of evs) {
      const tm = it.allDay ? '종일' : `${it.startTime || ''}${it.kind === 'event' ? ` – ${it.ev.endTime || ''}` : it.g.endTime ? ` – ${it.g.endTime}` : ''}`;
      html += `<button type="button" class="ditem" data-item="${it.idx}"><span class="tm">${h(tm)}</span><span class="bar" style="background:${color(it)}"></span><span><div class="ttl">${h(it.title)}</div><div class="meta">${meta(it)}</div></span></button>`;
    }
    html += '<h3>이 날 기한인 할 일</h3>';
    if (!tds.length) html += '<div class="empty">없음</div>';
    for (const it of tds) {
      html += `<button type="button" class="ditem" data-item="${it.idx}"><span class="tm">${it.t.time || '시간 없음'}</span><span class="bar" style="background:var(--line2)"></span><span><div class="ttl" style="${it.done ? 'text-decoration:line-through;color:var(--faint)' : ''}">${h(it.title)}</div><div class="meta">${it.t.repeat?.type !== 'none' ? `<span>${h(describeRule(it.t.repeat))}</span>` : ''}</div></span></button>`;
    }
    html += `<div class="addzone" data-date="${d}" style="min-height:120px"></div></div>`;
    body.innerHTML = html;
  }
}

/* ───────────── 렌더링: 할 일 ───────────── */
function todoMeta(t) {
  const today = D.today();
  const parts = [];
  let over = false;
  if (t.due) {
    if (!t.done && t.due < today) over = true;
    if (t.due === today) parts.push(t.time ? `오늘 ${t.time}` : '오늘');
    else parts.push(`${D.shortLabel(t.due)}${t.time ? ` ${t.time}` : ''}`);
  }
  let html = '';
  if (t.repeat && t.repeat.type !== 'none') html += `${REPEAT_ICON}<span>${h(describeRule(t.repeat))}</span>`;
  if (parts.length) html += `${html ? '<span>·</span>' : ''}<span>${h(parts.join(' '))}</span>`;
  const subs = t.subtasks || [];
  if (subs.length) html += `${html ? '<span>·</span>' : ''}<span>하위 ${subs.filter((s) => s.done).length}/${subs.length}</span>`;
  if (t.memo) html += `${html ? '<span>·</span>' : ''}<span>메모</span>`;
  if (t.done && t.doneAt) html += `${html ? '<span>·</span>' : ''}<span>완료 ${h(D.shortLabel(D.ymd(new Date(t.doneAt))))}</span>`;
  return html ? `<span class="tm${over ? ' over' : ''}">${html}</span>` : '';
}

function todoRow(t) {
  const subs = t.subtasks || [];
  const open = !t.collapsed;
  let html = `<div class="trow${t.done ? ' done' : ''}">
    <input type="checkbox" data-check="${t.id}" ${t.done ? 'checked' : ''} aria-label="${h(t.title)} 완료">
    <button type="button" class="tb" data-todo="${t.id}"><span class="tt">${h(t.title)}</span>${todoMeta(t)}</button>
    ${
      subs.length
        ? `<button type="button" class="btn ghost icon" data-collapse="${t.id}" aria-label="하위 할 일 ${open ? '접기' : '펼치기'}" title="하위 할 일 ${open ? '접기' : '펼치기'}" style="width:28px;height:28px">${open ? '⌃' : '⌄'}</button>`
        : `<button type="button" class="btn ghost icon" data-subadd="${t.id}" aria-label="하위 할 일 추가" title="하위 할 일 추가" style="width:28px;height:28px;font-size:16px">+</button>`
    }
  </div>`;
  if ((subs.length && open) || S.openSubAdd === t.id) {
    html += `<div class="subs" style="padding:2px 0 8px 30px;display:flex;flex-direction:column;gap:2px;border-bottom:1px solid #E4EBED">`;
    for (const s of subs) {
      html += `<div class="row gap8" style="min-height:30px">
        <input type="checkbox" data-subcheck="${t.id}|${s.id}" ${s.done ? 'checked' : ''} style="width:16px;height:16px;margin:0;accent-color:var(--accent)" aria-label="${h(s.title)} 완료">
        <span class="grow small" style="${s.done ? 'text-decoration:line-through;color:var(--faint)' : ''};word-break:break-all">${h(s.title)}</span>
        <button type="button" class="btn ghost icon" data-subdel="${t.id}|${s.id}" aria-label="${h(s.title)} 삭제" title="삭제" style="width:26px;height:26px">×</button>
      </div>`;
    }
    html +=
      S.openSubAdd === t.id
        ? `<input class="inp subinp" data-subnew="${t.id}" placeholder="하위 할 일 입력 후 Enter (Esc: 닫기)" style="height:32px;font-size:13px;border-style:dashed">`
        : `<button type="button" class="btn ghost" data-subadd="${t.id}" style="align-self:flex-start;height:28px;padding:0 4px;font-size:13px;color:var(--muted)">+ 하위 할 일 추가</button>`;
    html += '</div>';
  }
  return html;
}

function renderTodos() {
  const today = D.today();
  const all = S.data.todos.filter((t) => !t.deleted);
  const pending = all.filter((t) => !t.done);
  const isRep = (t) => t.repeat && t.repeat.type !== 'none';
  const tabs = [
    ['all', '전체', null],
    ['today', '오늘', pending.filter((t) => t.due && t.due <= today).length],
    ['dated', '기한 있음', null],
    ['undated', '기한 없음', pending.filter((t) => !t.due).length],
    ['repeat', '반복', null],
  ];
  $('#todoTabs').innerHTML = tabs
    .map(([k, n, c]) => `<button type="button" role="tab" aria-selected="${S.tab === k}" class="${S.tab === k ? 'on' : ''}" data-tab="${k}">${n}${c ? ` ${c}` : ''}</button>`)
    .join('');
  $('#todoCount').textContent = `남은 항목 ${pending.length}`;

  const filt = {
    all: () => true,
    today: (t) => t.due && t.due <= today,
    dated: (t) => !!t.due,
    undated: (t) => !t.due,
    repeat: isRep,
  }[S.tab];
  const list = pending.filter(filt);
  const sortDue = (a, b) => a.due.localeCompare(b.due) || (a.time || '99').localeCompare(b.time || '99') || a.createdAt - b.createdAt;
  const groups = [
    ['over', '기한 지남', list.filter((t) => t.due && t.due < today).sort(sortDue)],
    ['today', `오늘 · ${D.parts(today).m}월 ${D.parts(today).d}일`, list.filter((t) => t.due === today).sort(sortDue)],
    ['', '예정', list.filter((t) => t.due && t.due > today).sort(sortDue)],
    ['', '기한 없음', list.filter((t) => !t.due).sort((a, b) => a.createdAt - b.createdAt)],
  ];
  let html = '';
  for (const [cls, title, arr] of groups) {
    if (!arr.length) continue;
    html += `<h3 class="${cls}">${h(title)}</h3>${arr.map(todoRow).join('')}`;
  }
  if (!html) html = '<div class="empty">할 일이 없습니다. 위 입력칸에 적고 Enter를 누르세요.</div>';
  const done = all.filter((t) => t.done && filt(t)).sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0));
  if (done.length) {
    html += `<button type="button" class="btn ghost showdone" id="btnShowDone">${S.showDone ? '완료한 항목 숨기기' : `완료한 항목 보기 (${done.length})`}</button>`;
    if (S.showDone) html += done.slice(0, 100).map(todoRow).join('');
  }
  html += '<div class="todo-fill" title="클릭해서 새 할 일 추가"><span>+ 빈 곳을 클릭해 할 일 추가</span></div>';
  const el = $('#todoList');
  const st = el.scrollTop;
  el.innerHTML = html;
  el.scrollTop = st;
  if (S.openSubAdd) $(`[data-subnew="${S.openSubAdd}"]`)?.focus();
}

const UPDATE_TEXT = {
  dev: '개발 모드에서는 업데이트를 확인하지 않습니다.',
  idle: '',
  checking: '업데이트 확인 중…',
  latest: '최신 버전입니다.',
  downloading: '새 버전을 내려받는 중…',
  ready: '새 버전이 준비되었습니다.',
  error: '업데이트 확인 실패',
};
function renderUpdate() {
  const u = S.update || { status: 'idle' };
  const b = $('#btnUpdate');
  if (S.patchReady) {
    b.hidden = false;
    b.textContent = `변경사항 적용 (${S.patchReady})`;
    b.title = '프로그램을 다시 시작해 새 변경사항을 적용합니다.';
  } else {
    // 이미 같은 버전이 적용되어 있으면 설치 버튼 숨김
    const cur = S.appVersion || '0';
    const vnum = (v) => String(v || '0').split('.').map((n) => parseInt(n, 10) || 0);
    const gt = (a, b) => {
      const x = vnum(a);
      const y = vnum(b);
      for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
      return false;
    };
    b.hidden = u.status !== 'ready' || !gt(u.version, cur);
    b.textContent = `새 버전 ${u.version || ''} 설치`;
    b.title = '프로그램을 다시 시작하면서 업데이트합니다. 지금 누르지 않아도 프로그램을 닫을 때 자동으로 설치됩니다.';
  }
  const el = $('#updMsg');
  if (el) {
    // 상단 "변경사항 적용"과 같은 상태를 보여 줌
    if (S.patchReady) el.innerHTML = `새 변경사항 <b>${h(S.patchReady)}</b> 준비됨 <button type="button" class="btn primary" data-applynow style="height:28px;margin-left:6px">지금 적용</button>`;
    else if (u.status === 'ready' && b && !b.hidden) el.innerHTML = `새 버전 <b>${h(u.version || '')}</b> 준비됨 <button type="button" class="btn primary" data-applynow style="height:28px;margin-left:6px">지금 설치</button>`;
    else el.textContent = `${UPDATE_TEXT[u.status] || ''}${u.status === 'error' && u.error ? `: ${u.error}` : ''}${u.status === 'downloading' && u.version ? ` (${u.version})` : ''}`;
  }
}

function renderAll() {
  renderStatus();
  renderCalendar();
  renderTodos();
}

/* ───────────── 모달 ───────────── */
function openModal(html, { cls = '', onClose } = {}) {
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `<div class="modal ${cls}" role="dialog" aria-modal="true">${html}</div>`;
  root.appendChild(ov);
  const close = () => {
    ov.remove();
    document.removeEventListener('keydown', onKey);
    onClose?.();
  };
  const onKey = (e) => {
    if (root.lastElementChild !== ov) return;
    if (e.key === 'Escape') close();
    // 저장 단축키: Ctrl+Enter 또는 Ctrl+S
    else if ((e.ctrlKey || e.metaKey) && !e.isComposing && (e.key === 'Enter' || e.key === 's' || e.key === 'S' || e.code === 'KeyS')) {
      const btn = ov.querySelector('[data-save]');
      if (btn) {
        e.preventDefault();
        // 한글 입력 중인 글자가 반영되도록 포커스를 잠시 해제한 뒤 저장
        document.activeElement?.blur?.();
        setTimeout(() => btn.click(), 0);
      }
    }
  };
  document.addEventListener('keydown', onKey);
  ov.addEventListener('mousedown', (e) => {
    if (e.target === ov) ov.dataset.down = '1';
  });
  ov.addEventListener('click', (e) => {
    if (e.target === ov && ov.dataset.down === '1') close();
    ov.dataset.down = '';
  });
  return { el: ov.firstElementChild, close };
}

function choose(title, message, buttons) {
  return new Promise((resolve) => {
    const { el, close } = openModal(
      `<div class="mhead"><h1>${h(title)}</h1></div>
       <div class="mbody"><div style="white-space:pre-line">${h(message)}</div></div>
       <div class="mfoot"><div class="spacer"></div>${buttons
         .map((b, i) => `<button type="button" class="btn ${b.cls || ''}" data-i="${i}">${h(b.label)}</button>`)
         .join('')}<button type="button" class="btn" data-i="-1">취소</button></div>`,
      { cls: 'narrow', onClose: () => resolve(null) }
    );
    el.addEventListener('click', (e) => {
      const b = e.target.closest('[data-i]');
      if (!b) return;
      const i = +b.dataset.i;
      resolve(i < 0 ? null : buttons[i].value);
      close();
    });
  });
}

/* ───────────── Google 동기화 ───────────── */
async function deleteRemote(calendarId, ids) {
  for (const id of ids) {
    try {
      await gcall('remove', calendarId, id);
    } catch {
      settings().pendingDeletes.push({ calendarId, id });
    }
  }
}

function remoteIds(ev) {
  if (!ev.google) return [];
  if (ev.google.instances) return Object.values(ev.google.instances);
  return ev.google.id ? [ev.google.id] : [];
}

async function upsertRemote(calId, id, payload) {
  if (id) {
    try {
      return await gcall('patch', calId, id, payload);
    } catch (e) {
      if (e.status !== 404 && e.status !== 410) throw e;
    }
  }
  return gcall('insert', calId, payload);
}

// 편집 저장과 자동 동기화가 겹쳐도 한 음력 일정은 순서대로 처리한다.
const lunarJobs = new Map();
async function pushEvent(ev) {
  if (ev.calType !== 'lunar') return sendEvent(ev);
  const previous = lunarJobs.get(ev.id);
  const job = (async () => {
    if (previous) await previous;
    if (S.data.events.includes(ev)) await sendEvent(ev);
  })();
  lunarJobs.set(ev.id, job);
  try {
    await job;
  } finally {
    if (lunarJobs.get(ev.id) === job) lunarJobs.delete(ev.id);
  }
}

async function pushLunar(ev) {
  const cal = ev.calendarId;
  const targets = lunarTargets(ev, settings().lunarYears, D.parts(D.today()).y);
  const want = new Set(targets.map((t) => String(t.year)));
  ev.sync = 'pending';
  ev.google ||= { calendarId: cal };
  const inst = (ev.google.instances ||= {});
  const reserved = (ev.google.reserved ||= {});
  const current = () => S.data.events.includes(ev);
  if (targets.some((t) => !inst[t.year]) || Object.keys(reserved).length) {
    const found = await gcall('lunar', cal, ev.id);
    if (!current()) return;
    const matches = { ...inst };
    for (const { year, id } of found) {
      if (!want.has(year) && reserved[year] !== id) continue;
      if (matches[year] && matches[year] !== id)
        throw new Error(year + '년 음력 일정이 여러 개입니다. Google 캘린더에서 확인하세요.');
      matches[year] = id;
    }
    Object.assign(inst, matches);
    for (const year of Object.keys(reserved)) if (inst[year] || !want.has(year)) delete reserved[year];
    for (const { year } of targets) if (!inst[year]) reserved[year] ||= uid().replace(/-/g, '');
    // Google이 저장한 직후 앱이 종료되어도 동일 번호로 이어서 등록한다.
    await window.api.save(S.data);
  }
  for (const [year, id] of Object.entries(inst)) {
    if (!current()) return;
    if (!want.has(year)) {
      await deleteRemote(cal, [id]);
      delete inst[year];
    }
  }
  const api = {
    insert: (body) => gcall('insert', cal, body),
    get: (id) => gcall('get', cal, id),
    patch: (id, body) => gcall('patch', cal, id, body),
  };
  for (const { year, date } of targets) {
    if (!current()) return;
    const payload = lunarPayload(ev, year, date);
    if (inst[year]) {
      try {
        await api.patch(inst[year], payload);
        continue;
      } catch (err) {
        if (err.status !== 404 && err.status !== 410) throw err;
        if (!current()) return;
        delete inst[year];
        reserved[year] = uid().replace(/-/g, '');
        await window.api.save(S.data);
        if (!current()) return;
      }
    }
    const id = reserved[year];
    await insertLunarOnce(id, payload, api);
    inst[year] = id;
    delete reserved[year];
    if (!current() && !S.data.events.some((x) => x.id === ev.id && x.calendarId === cal && x.calType === 'lunar'))
      await deleteRemote(cal, [id]);
    save();
  }
  if (!Object.keys(reserved).length) delete ev.google.reserved;
}

async function sendEvent(ev) {
  if (ev.calendarId === 'local') return;
  if (!S.g.connected) {
    ev.sync = 'pending';
    return;
  }
  try {
    if (ev.calType === 'lunar') {
      await pushLunar(ev);
    } else {
      const r = await upsertRemote(ev.calendarId, ev.google?.id, solarPayload(ev));
      ev.google = { calendarId: ev.calendarId, id: r.id };
      ev.syncedAt = Date.parse(r.updated || '') || Date.now();
    }
    ev.sync = 'ok';
    ev.syncError = null;
  } catch (e) {
    ev.sync = 'pending';
    ev.syncError = e.message;
  }
  save();
}

async function processPending() {
  const pd = settings().pendingDeletes.splice(0);
  for (const p of pd) await deleteRemote(p.calendarId, [p.id]);
  const thisYear = D.parts(D.today()).y;
  for (const ev of S.data.events) {
    if (ev.calendarId === 'local') continue;
    let need = ev.sync === 'pending';
    if (!need && ev.calType === 'lunar' && ev.repeat === 'lunarYearly') {
      const years = Object.keys(ev.google?.instances || {}).map(Number);
      const target = Math.min(LUNAR_MAX_YEAR, thisYear + settings().lunarYears - 1);
      if (!years.length || Math.max(...years) < target) need = true;
    }
    if (need) await pushEvent(ev);
  }
}

let refreshing = null;
async function refreshGoogle() {
  if (!S.g.connected) {
    S.gEvents = [];
    renderAll();
    return;
  }
  if (refreshing) return refreshing;
  refreshing = (async () => {
    const { from, to } = fetchRange();
    S.syncing = true;
    renderStatus();
    const errors = [];
    try {
      await processPending();
      S.calendars = await gcall('calendars');
      const cals = S.calendars.filter(isCalVisible);
      const tMin = new Date(`${from}T00:00:00`).toISOString();
      const tMax = new Date(`${D.addDays(to, 1)}T00:00:00`).toISOString();
      const res = await Promise.all(
        cals.map((c) =>
          gcall('events', c.id, tMin, tMax)
            .then((items) => items.filter((i) => i.status !== 'cancelled').map((i) => fromGoogle(i, c)))
            .catch((e) => {
              errors.push(`${c.summary}: ${e.message}`);
              return [];
            })
        )
      );
      S.gEvents = res.flat();
      learnFromGoogle();
      await pullOwnEvents();
      syncTasks();
      S.gRange = { from, to };
      S.lastSync = Date.now();
      S.syncError = errors.length ? errors.join(' / ') : null;
    } catch (e) {
      S.syncError = e.message;
      if (e.code === 'not_connected') toast(e.message);
    } finally {
      S.syncing = false;
      refreshing = null;
      save();
      renderAll();
    }
  })();
  return refreshing;
}

/** 이 프로그램이 Google에 올린 일정을 휴대폰 등 다른 곳에서 고치거나 지운 경우 PC에도 반영
 *  (반복이 없는 양력 일정만. 반복·음력 일정은 PC 쪽 설정이 기준) */
async function pullOwnEvents() {
  if (!S.gRange) return;
  const byGid = new Map(S.gEvents.map((g) => [g.gid, g]));
  const visible = new Set(S.calendars.filter(isCalVisible).map((c) => c.id));
  let changed = false;
  for (const ev of S.data.events.slice()) {
    if (ev.calendarId === 'local' || ev.calType === 'lunar' || (ev.repeat && ev.repeat !== 'none')) continue;
    if (ev.sync !== 'ok' || !ev.google?.id || !visible.has(ev.calendarId)) continue;
    if (ev.endDate < S.gRange.from || ev.date > S.gRange.to) continue;
    let g = byGid.get(ev.google.id);
    if (!g) {
      // 보이는 범위에 없으면 다른 날짜로 옮겨졌거나 지워진 것 → 직접 확인
      const r = await window.api.google.get(ev.calendarId, ev.google.id);
      if (!r.ok) {
        if (r.status === 404 || r.status === 410) {
          S.data.events = S.data.events.filter((x) => x !== ev);
          changed = true;
        }
        continue;
      }
      if (r.data.status === 'cancelled') {
        S.data.events = S.data.events.filter((x) => x !== ev);
        changed = true;
        continue;
      }
      g = fromGoogle(r.data, S.calendars.find((c) => c.id === ev.calendarId) || { id: ev.calendarId });
    }
    const remoteT = Date.parse(g.updated || '') || 0;
    if (remoteT > (ev.syncedAt || 0) + 3000) {
      Object.assign(ev, {
        title: g.title,
        memo: g.memo,
        place: g.place || '',
        people: g.people || [],
        date: g.date,
        endDate: g.endDate,
        allDay: g.allDay,
        startTime: g.allDay ? null : g.startTime,
        endTime: g.allDay ? null : g.endTime,
        syncedAt: remoteT,
        updatedAt: Date.now(),
      });
      changed = true;
    }
  }
  if (changed) save();
}

function maybeRefresh() {
  if (!S.g.connected) return;
  const { from, to } = viewRange();
  if (!S.gRange || from < S.gRange.from || to > S.gRange.to) refreshGoogle();
}

/* ───────────── 할 일 ↔ Google Tasks 동기화 ─────────────
 * 기본 목록("내 할 일")과 양방향 동기화. 제목·메모·기한 날짜·완료·하위 할 일만 주고받고,
 * 시간·반복 규칙·알림은 이 PC에만 보관한다. 반복 할 일은 완료 시 이 프로그램이 다음 회차를 만들어 올린다.
 * 마지막 동기화 시점의 내용(sig)과 비교해 바뀐 쪽을 반영(양쪽 다 바뀌면 PC 쪽 우선).
 */
const TASK_LIST = '@default';
const tasksOn = () => S.g.connected && S.g.tasks && settings().tasksSync !== false;

function localView(t) {
  return {
    title: (t.title || '').trim(),
    memo: (t.memo || '').trim(),
    due: t.due || null,
    done: !!t.done,
    subs: (t.subtasks || []).map((x) => `${x.done ? 1 : 0}${(x.title || '').trim()}`).sort(),
  };
}
function remoteView(r, kids) {
  return {
    title: (r.title || '').trim(),
    memo: (r.notes || '').trim(),
    due: r.due ? r.due.slice(0, 10) : null,
    done: r.status === 'completed',
    subs: kids.map((c) => `${c.status === 'completed' ? 1 : 0}${(c.title || '').trim()}`).sort(),
  };
}
const sigOf = (v) => JSON.stringify(v);
const taskBody = (t) => ({
  title: t.title,
  notes: t.memo || '',
  due: t.due ? `${t.due}T00:00:00.000Z` : null,
  status: t.done ? 'completed' : 'needsAction',
  ...(t.done ? {} : { completed: null }),
});
const subBody = (x) => ({ title: x.title, status: x.done ? 'completed' : 'needsAction', ...(x.done ? {} : { completed: null }) });

/** PC에서 지워지는 할 일의 Google 쪽 항목도 지우도록 기록 */
function forgetTask(t) {
  if (!t || !t.gtask?.id) return;
  settings().pendingTaskDeletes.push(t.gtask.id);
  t.gtask = null;
}

function needTaskSync() {
  if (!tasksOn()) return false;
  if (settings().pendingTaskDeletes.length) return true;
  return S.data.todos.some((t) => (t.gtask ? t.deleted || sigOf(localView(t)) !== t.gtask.sig : !t.deleted && !t.done));
}
let taskSyncTimer = null;
function scheduleTaskSync() {
  clearTimeout(taskSyncTimer);
  taskSyncTimer = setTimeout(() => {
    if (needTaskSync()) syncTasks();
  }, 3000);
}

const isGone = (e) => e && (e.status === 404 || e.status === 410);

async function insertTaskFor(t) {
  const r = await gcall('taskInsert', TASK_LIST, taskBody(t));
  t.gtask = { id: r.id, sig: null };
  let prev = null;
  for (const x of t.subtasks || []) {
    const c = await gcall('taskInsert', TASK_LIST, subBody(x), r.id, prev);
    x.gid = c.id;
    prev = c.id;
  }
  t.gtask.sig = sigOf(localView(t));
}

async function pushTask(t, kids) {
  await gcall('taskPatch', TASK_LIST, t.gtask.id, taskBody(t));
  const byId = new Map(kids.map((c) => [c.id, c]));
  const keep = new Set();
  let prev = null;
  for (const x of t.subtasks || []) {
    const c = x.gid && byId.get(x.gid);
    if (c) {
      keep.add(c.id);
      if ((c.title || '') !== x.title || (c.status === 'completed') !== !!x.done) await gcall('taskPatch', TASK_LIST, c.id, subBody(x));
      prev = c.id;
    } else {
      const n = await gcall('taskInsert', TASK_LIST, subBody(x), t.gtask.id, prev);
      x.gid = n.id;
      prev = n.id;
    }
  }
  for (const c of kids) {
    if (!keep.has(c.id)) {
      try {
        await gcall('taskDelete', TASK_LIST, c.id);
      } catch (e) {
        if (!isGone(e)) throw e;
      }
    }
  }
  t.gtask.sig = sigOf(localView(t));
}

function pullTask(t, r, kids) {
  const v = remoteView(r, kids);
  t.title = v.title || t.title;
  t.memo = r.notes || '';
  if (v.due !== (t.due || null)) {
    t.due = v.due;
    if (!t.due) t.time = null;
  }
  const local = new Map((t.subtasks || []).filter((x) => x.gid).map((x) => [x.gid, x]));
  t.subtasks = kids.map((c) => {
    const x = local.get(c.id) || { id: uid() };
    return { ...x, title: c.title || '', done: c.status === 'completed', gid: c.id };
  });
  if (v.done !== !!t.done) {
    // 휴대폰에서 완료/완료 취소 → 반복 할 일이면 다음 회차 생성 등 PC 규칙 적용
    t.done = v.done;
    t.doneAt = v.done ? Date.now() : null;
    if (v.done && t.repeat && t.repeat.type !== 'none' && !t.nextId && (t.genMode !== 'fixed' || t.repeat.type === 'afterN')) {
      const nx = t.repeat.type === 'afterN' ? D.addDays(D.today(), Math.max(1, t.repeat.interval || 1)) : nextOccurrence(t.repeat, t.due || D.today(), t.anchor || t.due);
      if (nx) {
        const n = makeInstance(t, nx);
        S.data.todos.push(n);
        t.nextId = n.id;
      }
    }
  }
  t.gtask.sig = sigOf(localView(t));
}

let taskSyncing = null;
let taskSyncAgain = false;
async function syncTasks() {
  if (!tasksOn()) return;
  if (taskSyncing) {
    taskSyncAgain = true;
    return taskSyncing;
  }
  taskSyncing = (async () => {
    try {
      await doTaskSync();
      S.taskError = null;
    } catch (e) {
      S.taskError = e.message;
      if (e.status === 403) S.taskError = 'Google Tasks 권한이 없거나 Tasks API가 꺼져 있습니다. 설정에서 확인하세요.';
    } finally {
      taskSyncing = null;
      window.api.save(S.data);
      renderAll();
      if (taskSyncAgain) {
        taskSyncAgain = false;
        setTimeout(syncTasks, 500);
      }
    }
  })();
  return taskSyncing;
}

async function doTaskSync() {
  const st = settings();
  for (const id of st.pendingTaskDeletes.splice(0)) {
    try {
      await gcall('taskDelete', TASK_LIST, id);
    } catch (e) {
      if (!isGone(e)) st.pendingTaskDeletes.push(id);
    }
  }
  const all = await gcall('taskList', TASK_LIST);
  const byId = new Map(all.map((x) => [x.id, x]));
  const kidsOf = new Map();
  for (const x of all) {
    if (!x.parent || x.deleted) continue;
    if (!kidsOf.has(x.parent)) kidsOf.set(x.parent, []);
    kidsOf.get(x.parent).push(x);
  }
  for (const k of kidsOf.values()) k.sort((a, b) => String(a.position).localeCompare(String(b.position)));
  const mapped = new Set();

  for (const t of S.data.todos.slice()) {
    if (!t.gtask?.id) continue;
    mapped.add(t.gtask.id);
    const r = byId.get(t.gtask.id);
    if (t.deleted) {
      if (r && !r.deleted) {
        try {
          await gcall('taskDelete', TASK_LIST, t.gtask.id);
        } catch (e) {
          if (!isGone(e)) throw e;
        }
      }
      t.gtask = null;
      continue;
    }
    const lv = sigOf(localView(t));
    if (!r || r.deleted) {
      if (lv === t.gtask.sig) {
        // 휴대폰에서 지움 → PC에서도 지움
        S.data.todos = S.data.todos.filter((o) => o !== t);
      } else {
        t.gtask = null; // PC에서 고친 내용이 있으면 다시 올림
      }
      continue;
    }
    const kids = kidsOf.get(r.id) || [];
    kids.forEach((c) => mapped.add(c.id));
    const rv = sigOf(remoteView(r, kids));
    if (lv !== t.gtask.sig) await pushTask(t, kids);
    else if (rv !== t.gtask.sig) {
      pullTask(t, r, kids);
      if ((t.subtasks || []).some((x) => !x.gid)) await pushTask(t, kids);
    }
  }

  // 휴대폰에서 새로 만든 할 일 가져오기 (완료된 옛 항목은 제외)
  for (const r of all) {
    if (r.parent || r.deleted || r.status === 'completed' || mapped.has(r.id) || !(r.title || '').trim()) continue;
    const kids = kidsOf.get(r.id) || [];
    const t = {
      id: uid(),
      title: r.title.trim(),
      due: r.due ? r.due.slice(0, 10) : null,
      time: null,
      repeat: { type: 'none' },
      genMode: 'onComplete',
      showOnCalendar: true,
      alarm: null,
      memo: r.notes || '',
      subtasks: kids.map((c) => ({ id: uid(), title: c.title || '', done: c.status === 'completed', gid: c.id })),
      createdAt: Date.now(),
      done: false,
      gtask: { id: r.id, sig: null },
    };
    t.gtask.sig = sigOf(localView(t));
    S.data.todos.push(t);
  }

  // PC의 새 할 일 올리기 (미완료만)
  for (const t of S.data.todos.slice()) {
    if (t.gtask || t.deleted || t.done) continue;
    await insertTaskFor(t);
  }
  S.taskSyncedAt = Date.now();
}

/* ───────────── 일정 창 ───────────── */
function writableCalendars() {
  return S.g.connected ? S.calendars.filter((c) => c.writable) : [];
}

function defaultCalendarId() {
  const d = settings().defaultCalendar;
  if (d === 'local') return 'local';
  const ws = writableCalendars();
  if (d && ws.some((c) => c.id === d)) return d;
  return ws.find((c) => c.primary)?.id || 'local';
}

/* ───────────── 장소·참여 인원 자동 채우기 (이전 일정 참고) ───────────── */
const normTitle = (t) => String(t || '').replace(/\s+/g, ' ').trim();
// 회사 이름 = 제목의 첫 단어 ((주)·㈜·주식회사 표기는 무시)
const stripCorp = (t) => normTitle(t).replace(/^(\(주\)|㈜|주식회사|\(유\)|유한회사)\s*/, '').replace(/\s*(\(주\)|㈜|주식회사)(?=\s|$)/, '');
const firstToken = (t) => stripCorp(t).split(' ')[0] || '';

/** 제목의 회사 이름으로 연락처에서 근무지 주소를 찾는다 (제목 첫 단어 = 회사명 기준) */
function contactAddrForTitle(title) {
  const key = normTitle(title || '');
  if (key.length < 2) return '';
  const tok = firstToken(key);
  const flat = stripCorp(key).replace(/\s/g, '');
  for (const c of contacts()) {
    if (!c.co || !c.addr) continue;
    const co = stripCorp(normTitle(c.co)).replace(/\s/g, '');
    if (co.length >= 2 && (co === tok || flat.startsWith(co))) return c.addr.trim();
  }
  return '';
}

/** 이전 일정의 장소·참여 인원을 제목별로 기록 (최근 400개) */
function remember(title, place, people, at = Date.now()) {
  const key = normTitle(title);
  if (!key || (!place && !(people && people.length))) return;
  const hist = (S.data.history ||= {});
  const prev = hist[key];
  if (prev && prev.at > at) return;
  hist[key] = { place: place || '', people: [...(people || [])], at };
  const keys = Object.keys(hist);
  if (keys.length > 400) {
    keys.sort((a, b) => hist[a].at - hist[b].at).slice(0, keys.length - 400).forEach((k) => delete hist[k]);
  }
}

function learnFromGoogle() {
  let changed = false;
  for (const g of S.gEvents) {
    if (g.holidayCal || (!g.place && !(g.people && g.people.length))) continue;
    const at = new Date(`${g.date}T12:00:00`).getTime();
    const before = JSON.stringify(S.data.history?.[normTitle(g.title)]);
    remember(g.title, g.place, g.people, at);
    if (before !== JSON.stringify(S.data.history?.[normTitle(g.title)])) changed = true;
  }
  if (changed) save();
}

/** 제목으로 가장 비슷한 이전 일정 찾기: ① 같은 제목 ② 첫 단어(회사명 등)가 같은 일정 중 가장 최근 */
function findSimilar(title) {
  const key = normTitle(title);
  if (key.length < 2) return null;
  const hist = S.data.history || {};
  if (hist[key]) return { title: key, ...hist[key] };
  const tok = firstToken(key);
  const flat = stripCorp(key).replace(/\s/g, '');
  let best = null;
  let bestScore = -1;
  for (const [t, v] of Object.entries(hist)) {
    const c = firstToken(t);
    const tflat = stripCorp(t).replace(/\s/g, '');
    // 같은 회사: 첫 단어가 같거나, 띄어쓰기 없이 회사 이름으로 시작하는 제목
    let company = null;
    if (c.length >= 2 && (c === tok || flat.startsWith(c))) company = c;
    else if (tok.length >= 2 && tflat.startsWith(tok)) company = tok;
    if (!company) continue;
    // 업무(중간감사·기말감사·재고실사 등) = 회사 이름 뒤의 나머지
    const work = flat.slice(company.length);
    const pastWork = tflat.slice(company.length);
    let score = 1; // 같은 회사
    if (work.length >= 2 && pastWork.length >= 2) {
      if (work === pastWork) score = 3; // 같은 회사 + 같은 업무
      else if (work.includes(pastWork) || pastWork.includes(work)) score = 2; // 비슷한 업무 (예: 중간감사 2차)
    }
    if (score > bestScore || (score === bestScore && v.at > best.at)) {
      best = { title: t, ...v };
      bestScore = score;
    }
  }
  return best;
}

function knownPlaces() {
  const set = new Map();
  for (const v of Object.values(S.data.history || {})) if (v.place) set.set(v.place, Math.max(set.get(v.place) || 0, v.at));
  return [...set.entries()].sort((a, b) => b[1] - a[1]).map((x) => x[0]).slice(0, 50);
}
function knownPeople() {
  const set = new Map();
  for (const v of Object.values(S.data.history || {})) for (const p of v.people || []) set.set(p, Math.max(set.get(p) || 0, v.at));
  return [...set.entries()].sort((a, b) => b[1] - a[1]).map((x) => x[0]).slice(0, 100);
}

function openEventDialog({ ev = null, g = null, date = null, occ = null, preset = null, onSaved = null } = {}) {
  const today = D.today();
  const base = date || today;
  const ext = !!g; // 다른 곳에서 만든 Google 일정
  const src = ev || g;
  const l0 = solarToLunar(src?.date || base) || { month: 1, day: 1, leap: false };
  const f = {
    title: src?.title || '',
    calType: ev?.calType || 'solar',
    date: src?.date || base,
    endDate: src?.endDate || src?.date || base,
    lYear: ev?.lunar?.baseYear || D.parts(src?.date || base).y,
    lMonth: ev?.lunar?.month || l0.month,
    lDay: ev?.lunar?.day || l0.day,
    leap: ev?.lunar?.leap || false,
    allDay: src ? src.allDay : true,
    startTime: src?.startTime || '09:00',
    endTime: src?.endTime || '10:00',
    repeat: ev?.repeat || 'none',
    alarm: src?.alarm === null || src?.alarm === undefined ? '' : String(src.alarm),
    calendarId: ev ? ev.calendarId : g ? g.calendarId : defaultCalendarId(),
    place: src?.place || '',
    people: [...(src?.people || [])],
    memo: src?.memo || '',
  };
  // 새 일정일 때만 자동 채우기. 사용자가 직접 고친 칸은 건드리지 않음
  const auto = { on: !src, placeTouched: false, peopleTouched: false, from: null, fromContact: false, filledPlace: false, filledPeople: false };
  if (preset && !src) {
    Object.assign(f, preset);
    if (preset.place) auto.placeTouched = true;
  }
  const readonly = ext && !g.writable;
  const recurringExt = ext && !!g.recurringEventId;

  const html = `
    <div class="mhead"><h1>${ev || g ? '일정 수정' : '새 일정'}</h1><button type="button" class="btn ghost icon" data-close aria-label="닫기">✕</button></div>
    <form class="mbody" id="evForm" autocomplete="off"></form>
    <div class="mfoot">
      ${ev || (g && !readonly) ? '<button type="button" class="btn danger" data-del>삭제</button>' : ''}
      ${g?.htmlLink ? '<button type="button" class="btn ghost" data-open-g>Google에서 열기</button>' : ''}
      <div class="spacer"></div>
      <span class="note">Ctrl+Enter 저장</span>
      <button type="button" class="btn" data-close>취소</button>
      <button type="button" class="btn primary" data-save title="Ctrl+Enter 또는 Ctrl+S">${readonly ? '닫기' : '저장'}</button>
    </div>`;
  const { el, close } = openModal(html);
  const form = $('#evForm', el);

  const calOptions = () => {
    const opts = [['local', '이 PC에만 저장']];
    for (const c of writableCalendars()) opts.push([c.id, `Google · ${c.summary}${c.primary ? ' (기본)' : ''}`]);
    if (f.calendarId !== 'local' && !opts.some((o) => o[0] === f.calendarId)) opts.push([f.calendarId, 'Google · (연결 안 됨)']);
    return opts.map(([v, t]) => `<option value="${h(v)}" ${v === f.calendarId ? 'selected' : ''}>${h(t)}</option>`).join('');
  };
  const sel = (opts, v) => opts.map(([k, t]) => `<option value="${k}" ${String(v) === k ? 'selected' : ''}>${h(t)}</option>`).join('');

  const lunarPreview = () => {
    const r = lunarToSolar(f.lYear, f.lMonth, f.lDay, f.leap);
    if (!r) return `<div class="warn">${f.lYear}년 음력 ${f.leap ? '윤' : ''}${f.lMonth}월 ${f.lDay}일은 변환할 수 없습니다 (지원 범위 1000~2050년).</div>`;
    const dates = [];
    if (f.repeat === 'lunarYearly') {
      const y0 = Math.max(f.lYear, D.parts(today).y);
      for (let y = y0; y < y0 + 6 && y <= LUNAR_MAX_YEAR; y++) {
        const x = lunarToSolar(y, f.lMonth, f.lDay, f.leap);
        if (x) dates.push(`${D.label(x.date)}${x.adjusted ? ' *' : ''}`);
      }
    } else dates.push(`${D.label(r.date)}${r.adjusted ? ' *' : ''}`);
    const adj = /\*/.test(dates.join('')) ? '<span class="note">* 해당 연도에 윤달이나 30일이 없어 평달·29일로 맞춘 날짜</span>' : '';
    const g =
      f.calendarId !== 'local'
        ? `<span class="note">Google 캘린더에는 ${f.repeat === 'lunarYearly' ? `앞으로 ${settings().lunarYears}년치를 연도별 양력 날짜로 각각 등록합니다.` : '위 양력 날짜로 등록합니다.'}</span>`
        : '';
    return `<b>양력 환산${f.repeat === 'lunarYearly' ? ' 미리보기' : ''}</b><div class="dates">${dates.map((d) => `<span>${d}</span>`).join('')}</div>${adj}${g}`;
  };

  const draw = () => {
    const isL = f.calType === 'lunar';
    const repOpts = isL
      ? [['none', '반복 안 함'], ['lunarYearly', '매년 (음력 기준)']]
      : [['none', '반복 안 함'], ['daily', '매일'], ['weekly', '매주'], ['monthly', '매월'], ['yearly', '매년']];
    const yearOpts = [];
    for (let y = D.parts(today).y - 5; y <= Math.min(LUNAR_MAX_YEAR, D.parts(today).y + 10); y++) yearOpts.push([String(y), `${y}년`]);
    if (!yearOpts.some((o) => +o[0] === f.lYear)) yearOpts.unshift([String(f.lYear), `${f.lYear}년`]);
    form.innerHTML = `
      ${readonly ? '<div class="note">읽기 전용 캘린더의 일정입니다.</div>' : ''}
      <div class="fld"><label class="lbl" for="e-title">제목</label><input class="inp" id="e-title" value="${h(f.title)}" ${readonly ? 'disabled' : ''}></div>
      ${
        isL
          ? `<div class="grid3" style="grid-template-columns: 1.1fr 1fr 1fr auto">
              <div class="fld"><label class="lbl" for="e-ly">${f.repeat === 'lunarYearly' ? '시작 연도' : '연도'}</label><select class="inp" id="e-ly">${sel(yearOpts, f.lYear)}</select></div>
              <div class="fld"><label class="lbl" for="e-lm">음력 월</label><select class="inp" id="e-lm">${sel(Array.from({ length: 12 }, (_, i) => [String(i + 1), `${i + 1}월`]), f.lMonth)}</select></div>
              <div class="fld"><label class="lbl" for="e-ld">음력 일</label><select class="inp" id="e-ld">${sel(Array.from({ length: 30 }, (_, i) => [String(i + 1), `${i + 1}일`]), f.lDay)}</select></div>
              <label class="checkline" style="height:40px"><input type="checkbox" id="e-leap" ${f.leap ? 'checked' : ''} style="accent-color:var(--lunar)">윤달</label>
            </div>`
          : `<div class="grid2">
              <div class="fld"><label class="lbl" for="e-date">시작일</label><input type="date" class="inp" id="e-date" value="${f.date}" ${readonly || recurringExt ? 'disabled' : ''}></div>
              <div class="fld"><label class="lbl" for="e-end">종료일</label><input type="date" class="inp" id="e-end" value="${f.endDate}" min="${f.date}" ${readonly || recurringExt ? 'disabled' : ''}></div>
            </div>`
      }
      ${
        auto.from
          ? `<div class="note" id="e-autonote">이전 일정 "${h(auto.from)}"을(를) 참고해 ${[auto.filledPlace && '장소', auto.filledPeople && '참여 인원'].filter(Boolean).join('·')}을(를) 채웠습니다. <button type="button" class="linkbtn" data-autoclear>지우기</button></div>`
          : auto.fromContact
            ? `<div class="note" id="e-autonote">연락처의 근무지 주소로 장소를 채웠습니다. <button type="button" class="linkbtn" data-autoclear>지우기</button></div>`
            : ''
      }
      <div class="fld"><label class="lbl" for="e-place">장소</label><input class="inp" id="e-place" list="dl-places" value="${h(f.place)}" placeholder="장소 또는 주소" ${readonly ? 'disabled' : ''}>
        <datalist id="dl-places">${knownPlaces().map((p) => `<option value="${h(p)}"></option>`).join('')}</datalist></div>
      <div class="fld"><label class="lbl" for="e-people">참여 인원</label>
        <div class="chipsbox" id="e-chips">${f.people
          .map((p, i) => `<span class="person">${h(p)}${readonly ? '' : `<button type="button" data-rmp="${i}" aria-label="${h(p)} 삭제">×</button>`}</span>`)
          .join('')}${readonly ? '' : '<input id="e-people" list="dl-people" placeholder="이름 입력 후 Enter">'}</div>
        <datalist id="dl-people">${teamNames().size ? '<option value="팀 전체"></option>' : ''}${knownPeople().filter((p) => !f.people.includes(p)).map((p) => `<option value="${h(p)}"></option>`).join('')}</datalist>
        ${f.calendarId !== 'local' ? '<span class="note">장소와 참여 인원은 Google 일정의 설명란에 함께 기록됩니다 (초대는 보내지 않음).</span>' : ''}
      </div>
      ${
        ext
          ? ''
          : `<div class="grid2">
              <div class="fld"><label class="lbl" for="e-rep">반복</label><select class="inp" id="e-rep">${sel(repOpts, f.repeat)}</select></div>
              <div class="fld"><label class="lbl" for="e-alarm">알림</label><select class="inp" id="e-alarm">${sel(f.allDay ? ALARMS_ALLDAY : ALARMS_TIMED, f.alarm)}</select></div>
            </div>
            ${isL ? `<div class="preview" id="e-prev">${lunarPreview()}</div>` : ''}`
      }
      ${ev && ev.repeat !== 'none' ? '<div class="note">반복 일정을 수정하면 반복 전체에 적용됩니다.</div>' : ''}
      <div class="grid2" style="align-items:end">
        <div class="fld"><span class="lbl">시간</span>
          <label class="checkline boxed"><input type="checkbox" id="e-allday" ${f.allDay ? 'checked' : ''} ${readonly || recurringExt ? 'disabled' : ''}>종일</label>
        </div>
        ${
          f.allDay
            ? '<div></div>'
            : `<div class="row gap8">
                <div class="fld grow"><label class="lbl" for="e-st">시작</label><input type="time" class="inp" id="e-st" value="${f.startTime}" ${readonly || recurringExt ? 'disabled' : ''}></div>
                <div class="fld grow"><label class="lbl" for="e-et">종료</label><input type="time" class="inp" id="e-et" value="${f.endTime}" ${readonly || recurringExt ? 'disabled' : ''}></div>
              </div>`
        }
      </div>
      ${recurringExt ? '<div class="note">Google 반복 일정입니다. 제목·메모·장소·참여 인원 변경은 반복 전체에 적용되며, 날짜와 시간은 Google 캘린더에서 바꾸세요.</div>' : ''}
      ${
        ext
          ? ''
          : `<div class="fld"><span class="lbl">날짜 기준</span>
        <div class="radio2 lunar" role="radiogroup">
          <label class="${!isL ? 'on' : ''}"><input type="radio" name="caltype" value="solar" ${!isL ? 'checked' : ''}>양력</label>
          <label class="${isL ? 'on l' : ''}"><input type="radio" name="caltype" value="lunar" ${isL ? 'checked' : ''} style="accent-color:var(--lunar)">음력</label>
        </div></div>`
      }
      ${ev?.syncError ? `<div class="warn">Google 동기화 대기 중: ${h(ev.syncError)}</div>` : ''}
      <div class="fld"><label class="lbl" for="e-memo">메모</label><textarea class="inp" id="e-memo" rows="3" ${readonly ? 'disabled' : ''}>${h(f.memo)}</textarea></div>
      ${
        ext
          ? `<div class="note">캘린더: Google · ${h(g.calendarName)}</div>`
          : `<div class="fld"><label class="lbl" for="e-cal">캘린더</label><select class="inp" id="e-cal">${calOptions()}</select>
              ${!S.g.connected ? '<span class="note">Google 캘린더를 연결하면 Google에 저장할 수 있습니다 (설정).</span>' : ''}
            </div>`
      }
      <div class="err" id="e-err"></div>`;
  };
  draw();
  $('#e-title', form)?.focus();

  const addPerson = () => {
    const inp = $('#e-people', form);
    if (!inp) return;
    // "팀 전체"(팀원 전체, 팀전체)는 팀 일정표의 팀원 모두로 바꿔 넣음
    const names = inp.value
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean)
      .flatMap((n) => (/^팀\s*(원\s*)?전체$/.test(n) ? (teamNames().size ? [...teamNames()] : (toast('팀 일정표를 먼저 가져오세요.'), [])) : [n]));
    if (!names.length) {
      inp.value = '';
      return;
    }
    f.people.push(...names.filter((n) => !f.people.includes(n)));
    auto.peopleTouched = true;
    auto.filledPeople = false;
    draw();
    $('#e-people', form)?.focus();
  };

  let autoTimer = null;
  const applyAuto = () => {
    if (!auto.on) return;
    const m = findSimilar(f.title);
    let changed = false;
    // 이전에 자동으로 채운 값은, 더 이상 맞는 일정이 없거나 다른 일정과 맞으면 다시 계산
    if (auto.filledPlace && !auto.placeTouched) {
      f.place = '';
      auto.filledPlace = false;
      changed = true;
    }
    if (auto.filledPeople && !auto.peopleTouched) {
      f.people = [];
      auto.filledPeople = false;
      changed = true;
    }
    auto.from = null;
    auto.fromContact = false;
    if (m) {
      if (!auto.placeTouched && !f.place && m.place) {
        f.place = m.place;
        auto.filledPlace = true;
      }
      if (!auto.peopleTouched && !f.people.length && m.people?.length) {
        f.people = [...m.people];
        auto.filledPeople = true;
      }
      if (auto.filledPlace || auto.filledPeople) {
        auto.from = m.title;
        changed = true;
      }
    }
    // 이전 일정으로 장소를 못 채웠으면 연락처의 근무지 주소로 보완
    if (!auto.placeTouched && !f.place) {
      const addr = contactAddrForTitle(f.title);
      if (addr) {
        f.place = addr;
        auto.filledPlace = true;
        auto.fromContact = true;
        changed = true;
      }
    }
    if (!changed) return;
    const t = $('#e-title', form);
    const focused = document.activeElement === t;
    const pos = t ? t.selectionStart : null;
    draw();
    if (focused) {
      const nt = $('#e-title', form);
      nt.focus();
      if (pos !== null) nt.setSelectionRange(pos, pos);
    }
  };

  form.addEventListener('input', (e) => {
    const id = e.target.id;
    if (id === 'e-title') {
      f.title = e.target.value;
      clearTimeout(autoTimer);
      autoTimer = setTimeout(applyAuto, 350);
    } else if (id === 'e-place') {
      f.place = e.target.value;
      auto.placeTouched = true;
      auto.filledPlace = false;
    }
    else if (id === 'e-people' && e.inputType === 'insertReplacementText') addPerson();
    else if (id === 'e-memo') f.memo = e.target.value;
    else if (id === 'e-st') {
      f.startTime = e.target.value;
      autoEndTime(f, form, f.startTime);
    }
    else if (id === 'e-et') f.endTime = e.target.value;
  });
  form.addEventListener('change', (e) => {
    const t = e.target;
    if (t.name === 'caltype') {
      f.calType = t.value;
      if (f.calType === 'lunar') {
        const l = solarToLunar(f.date);
        if (l) Object.assign(f, { lYear: D.parts(f.date).y, lMonth: l.month, lDay: l.day, leap: l.leap });
        f.repeat = 'lunarYearly';
      } else {
        const r = lunarToSolar(f.lYear, f.lMonth, f.lDay, f.leap);
        if (r) f.date = f.endDate = r.date;
        f.repeat = 'none';
      }
      draw();
    } else if (t.id === 'e-date') {
      const dur = D.diffDays(f.date, f.endDate);
      f.date = t.value || f.date;
      f.endDate = D.addDays(f.date, Math.max(0, dur));
      draw();
    } else if (t.id === 'e-end') {
      f.endDate = t.value && t.value >= f.date ? t.value : f.date;
      draw();
    } else if (t.id === 'e-allday') {
      f.allDay = t.checked;
      const opts = (f.allDay ? ALARMS_ALLDAY : ALARMS_TIMED).map((o) => o[0]);
      if (!opts.includes(f.alarm)) f.alarm = '';
      draw();
    } else if (t.id === 'e-rep') {
      f.repeat = t.value;
      draw();
    } else if (t.id === 'e-alarm') f.alarm = t.value;
    else if (t.id === 'e-cal') {
      f.calendarId = t.value;
      draw();
    } else if (['e-ly', 'e-lm', 'e-ld'].includes(t.id)) {
      f[{ 'e-ly': 'lYear', 'e-lm': 'lMonth', 'e-ld': 'lDay' }[t.id]] = +t.value;
      $('#e-prev', form).innerHTML = lunarPreview();
    } else if (t.id === 'e-leap') {
      f.leap = t.checked;
      $('#e-prev', form).innerHTML = lunarPreview();
    }
  });
  form.addEventListener('keydown', (e) => {
    if (e.target.id === 'e-people') {
      if (e.key === 'Enter' || e.key === ',') {
        e.preventDefault();
        addPerson();
      } else if (e.key === 'Backspace' && !e.target.value && f.people.length) {
        f.people.pop();
        auto.peopleTouched = true;
        auto.filledPeople = false;
        draw();
        $('#e-people', form)?.focus();
      }
    } else if (e.key === 'Enter' && e.target.tagName === 'INPUT' && e.target.type !== 'checkbox') {
      e.preventDefault();
    }
  });
  form.addEventListener('focusout', (e) => {
    if (e.target.id === 'e-people' && e.target.value.trim()) addPerson();
  });
  form.addEventListener('click', (e) => {
    const b = e.target.closest('[data-rmp]');
    if (b) {
      f.people.splice(+b.dataset.rmp, 1);
      auto.peopleTouched = true;
      auto.filledPeople = false;
      draw();
      return;
    }
    if (e.target.closest('[data-autoclear]')) {
      if (auto.filledPlace) f.place = '';
      if (auto.filledPeople) f.people = [];
      auto.on = false;
      auto.from = null;
      auto.fromContact = false;
      draw();
    }
  });

  el.addEventListener('click', async (e) => {
    if (e.target.closest('[data-close]')) return close();
    if (e.target.closest('[data-open-g]')) return window.api.openExternal(g.htmlLink);
    if (e.target.closest('[data-del]')) {
      const ok = ev ? await deleteLocalEvent(ev, occ) : await deleteExternal(g);
      if (ok) close();
      return;
    }
    if (e.target.closest('[data-save]')) {
      if (readonly) return close();
      const pi = $('#e-people', form);
      if (pi && pi.value.trim()) addPerson();
      const err = ext ? await saveExternal(g, f) : saveLocalEvent(ev, f);
      if (err) {
        $('#e-err', form).textContent = err;
        return;
      }
      close();
      if (!ev && !g) learnWords(f.title); // 새로 직접 추가한 일정 → 핵심 단어 배우기
      onSaved?.();
    }
  });
}

function saveLocalEvent(existing, f) {
  if (!f.title.trim()) return '제목을 입력하세요.';
  const ev = existing ? { ...existing } : { id: uid(), createdAt: Date.now(), exdates: [] };
  ev.title = f.title.trim();
  ev.calType = f.calType;
  if (f.calType === 'lunar') {
    const r = lunarToSolar(f.lYear, f.lMonth, f.lDay, f.leap);
    if (!r) return '음력 날짜를 양력으로 바꿀 수 없습니다. 날짜를 확인하세요.';
    ev.date = ev.endDate = r.date;
    ev.lunar = { month: f.lMonth, day: f.lDay, leap: f.leap, baseYear: f.lYear };
    ev.repeat = f.repeat === 'lunarYearly' ? 'lunarYearly' : 'none';
  } else {
    ev.date = f.date;
    ev.endDate = f.endDate >= f.date ? f.endDate : f.date;
    ev.repeat = f.repeat;
    delete ev.lunar;
  }
  ev.allDay = f.allDay;
  if (!f.allDay) {
    if (!f.startTime) return '시작 시각을 입력하세요.';
    ev.startTime = f.startTime;
    ev.endTime = f.endTime && (ev.endDate > ev.date || f.endTime > f.startTime) ? f.endTime : f.startTime;
  } else {
    ev.startTime = ev.endTime = null;
  }
  ev.alarm = f.alarm === '' ? null : Number(f.alarm);
  ev.place = f.place.trim();
  ev.people = f.people;
  ev.memo = f.memo;
  ev.updatedAt = Date.now();
  if (existing && (existing.calendarId !== f.calendarId || existing.calType !== ev.calType)) {
    const ids = remoteIds(existing);
    if (ids.length && existing.calendarId !== 'local') {
      for (const id of ids) settings().pendingDeletes.push({ calendarId: existing.calendarId, id });
    }
    ev.google = null;
  }
  if (existing && existing.date !== ev.date && ev.repeat === 'none') ev.exdates = [];
  ev.calendarId = f.calendarId;
  ev.sync = ev.calendarId === 'local' ? 'ok' : 'pending';
  settings().defaultCalendar = f.calendarId;

  remember(ev.title, ev.place, ev.people);
  const i = S.data.events.findIndex((x) => x.id === ev.id);
  if (i >= 0) S.data.events[i] = ev;
  else S.data.events.push(ev);
  const toTeam = syncTeamAdds(`e:${ev.id}`, ev);
  save();
  if (toTeam.length) toast(`팀 일정에도 넣었습니다: ${toTeam.join(', ')}`);
  renderAll();
  if (ev.calendarId !== 'local' || settings().pendingDeletes.length) {
    (async () => {
      const pd = settings().pendingDeletes.splice(0);
      for (const p of pd) await deleteRemote(p.calendarId, [p.id]);
      await pushEvent(ev);
      renderAll();
      if (ev.sync === 'pending' && S.g.connected) toast(`Google에 저장하지 못했습니다: ${ev.syncError}. 다음 동기화 때 다시 시도합니다.`);
    })();
  }
  return null;
}

async function deleteLocalEvent(ev, occ) {
  const repeating = ev.repeat && ev.repeat !== 'none';
  let mode = 'all';
  if (repeating && occ) {
    mode = await choose('반복 일정 삭제', `"${ev.title}"\n${D.label(occ)} 일정을 삭제합니다.`, [
      { label: '이 날짜만', value: 'one' },
      { label: '반복 전체', value: 'all', cls: 'danger' },
    ]);
  } else {
    mode = (await choose('일정 삭제', `"${ev.title}" 일정을 삭제할까요?`, [{ label: '삭제', value: 'all', cls: 'danger' }])) && 'all';
  }
  if (!mode) return false;
  if (mode === 'one') {
    ev.exdates = [...new Set([...(ev.exdates || []), occ])];
    ev.sync = ev.calendarId === 'local' ? 'ok' : 'pending';
    save();
    renderAll();
    if (ev.calendarId !== 'local') pushEvent(ev).then(renderAll);
    return true;
  }
  S.data.events = S.data.events.filter((x) => x.id !== ev.id);
  syncTeamAdds(`e:${ev.id}`, null);
  save();
  renderAll();
  if (ev.calendarId !== 'local') {
    const ids = remoteIds(ev);
    if (S.g.connected) deleteRemote(ev.calendarId, ids).then(save);
    else ids.forEach((id) => settings().pendingDeletes.push({ calendarId: ev.calendarId, id }));
  }
  return true;
}

async function saveExternal(g, f) {
  if (!f.title.trim()) return '제목을 입력하세요.';
  remember(f.title, f.place.trim(), f.people);
  const payload = { summary: f.title.trim(), description: composeDescription(f.memo, f.place.trim(), f.people) };
  let target = g.gid;
  if (g.recurringEventId) target = g.recurringEventId;
  else Object.assign(payload, timeRange(f.date, f.endDate, { allDay: f.allDay, startTime: f.startTime, endTime: f.endTime }));
  try {
    await gcall('patch', g.calendarId, target, payload);
  } catch (e) {
    return `Google 저장 실패: ${e.message}`;
  }
  if (!g.recurringEventId) {
    const toTeam = syncTeamAdds(`g:${g.gid}`, { title: f.title.trim(), date: f.date, endDate: f.endDate, people: f.people });
    save();
    if (toTeam.length) toast(`팀 일정에도 넣었습니다: ${toTeam.join(', ')}`);
  }
  await refreshGoogle();
  return null;
}

async function deleteExternal(g) {
  let target = g.gid;
  if (g.recurringEventId) {
    const mode = await choose('반복 일정 삭제', `"${g.title}"\n${D.label(g.date)} 일정을 삭제합니다.`, [
      { label: '이 날짜만', value: 'one' },
      { label: '반복 전체', value: 'all', cls: 'danger' },
    ]);
    if (!mode) return false;
    if (mode === 'all') target = g.recurringEventId;
  } else if (!(await choose('일정 삭제', `"${g.title}" 일정을 Google 캘린더에서 삭제할까요?`, [{ label: '삭제', value: 1, cls: 'danger' }]))) {
    return false;
  }
  try {
    await gcall('remove', g.calendarId, target);
  } catch (e) {
    toast(`삭제 실패: ${e.message}`);
    return false;
  }
  if (!g.recurringEventId) {
    syncTeamAdds(`g:${g.gid}`, null);
    save();
  }
  await refreshGoogle();
  return true;
}

/* ───────────── 할 일 로직 ───────────── */
const cloneSubs = (subs) => (subs || []).map((s) => ({ id: uid(), title: s.title, done: false }));

function makeInstance(t, due) {
  return {
    id: uid(),
    title: t.title,
    due,
    time: t.time || null,
    repeat: { ...t.repeat },
    genMode: t.genMode,
    showOnCalendar: t.showOnCalendar,
    alarm: todoAlarm(t),
    memo: t.memo || '',
    subtasks: cloneSubs(t.subtasks),
    seriesId: t.seriesId,
    anchor: t.anchor,
    createdAt: Date.now(),
    done: false,
  };
}

function ensureFixed() {
  const today = D.today();
  const groups = new Map();
  for (const t of S.data.todos) {
    if (!t.seriesId || !t.repeat || t.repeat.type === 'none' || t.genMode !== 'fixed') continue;
    if (!groups.has(t.seriesId)) groups.set(t.seriesId, []);
    groups.get(t.seriesId).push(t);
  }
  let changed = false;
  for (const g of groups.values()) {
    if (g.some((t) => t.seriesEnded)) continue;
    const dated = g.filter((t) => t.due).sort((a, b) => a.due.localeCompare(b.due));
    if (!dated.length) continue;
    const latest = dated[dated.length - 1];
    const tpl = [...dated].reverse().find((t) => !t.deleted) || latest;
    let cur = latest.due;
    for (let n = 0; n < 60; n++) {
      const nx = nextOccurrence(tpl.repeat, cur, tpl.anchor || dated[0].due);
      if (!nx || nx > today) break;
      S.data.todos.push(makeInstance(tpl, nx));
      cur = nx;
      changed = true;
    }
    const live = S.data.todos.filter((t) => t.seriesId === tpl.seriesId && !t.deleted);
    if (live.length && live.every((t) => t.done)) {
      const nx = nextOccurrence(tpl.repeat, cur, tpl.anchor || dated[0].due);
      if (nx) {
        S.data.todos.push(makeInstance(tpl, nx));
        changed = true;
      }
    }
  }
  return changed;
}

function toggleTodo(id, checked) {
  const t = S.data.todos.find((x) => x.id === id);
  if (!t) return;
  t.done = checked;
  t.doneAt = checked ? Date.now() : null;
  const rep = t.repeat && t.repeat.type !== 'none';
  if (checked && rep && (t.genMode !== 'fixed' || t.repeat.type === 'afterN') && !t.nextId) {
    const nx = t.repeat.type === 'afterN' ? D.addDays(D.today(), Math.max(1, t.repeat.interval || 1)) : nextOccurrence(t.repeat, t.due || D.today(), t.anchor || t.due);
    if (nx) {
      const n = makeInstance(t, nx);
      S.data.todos.push(n);
      t.nextId = n.id;
    }
  } else if (!checked && t.nextId) {
    const i = S.data.todos.findIndex((x) => x.id === t.nextId);
    const n = S.data.todos[i];
    if (n && !n.done && !n.touched && !(n.subtasks || []).some((s) => s.done)) {
      forgetTask(n);
      S.data.todos.splice(i, 1);
    }
    t.nextId = null;
  }
  if (rep && t.genMode === 'fixed') ensureFixed();
  save();
  renderAll();
}

function addQuickTodo(text) {
  const p = parseQuickAdd(text);
  if (!p.title) return;
  const t = {
    id: uid(),
    title: p.title,
    due: p.due,
    time: null,
    repeat: p.repeat,
    genMode: 'onComplete',
    showOnCalendar: true,
    memo: '',
    subtasks: [],
    createdAt: Date.now(),
    done: false,
  };
  if (p.repeat.type !== 'none') {
    t.seriesId = t.id;
    t.anchor = t.due || D.today();
  }
  S.data.todos.push(t);
  save();
  learnWords(t.title);
  renderAll();
}

/* ───────────── 할 일 창 ───────────── */
function openTodoDialog(existing = null, preset = null) {
  const today = D.today();
  const src = existing || preset || {};
  const f = {
    title: src.title || '',
    hasDue: !!src.due,
    due: src.due || today,
    time: src.time || '',
    repeat: { type: 'none', interval: 1, weekdays: [], monthDay: null, ...(src.repeat || {}) },
    genMode: src.genMode || 'onComplete',
    showOnCalendar: src.showOnCalendar ?? true,
    alarm: (() => {
      const a = existing ? todoAlarm(existing) : null;
      return a === null || a === undefined ? '' : String(a);
    })(),
    memo: src.memo || '',
    subtasks: (src.subtasks || []).map((s) => ({ ...s })),
  };
  if (!f.repeat.weekdays || !f.repeat.weekdays.length) f.repeat.weekdays = [D.dow(f.due)];
  if (!f.repeat.monthDay) f.repeat.monthDay = D.parts(f.due).d;

  const html = `
    <div class="mhead"><h1>${existing ? '할 일 수정' : '새 할 일'}</h1><button type="button" class="btn ghost icon" data-close aria-label="닫기">✕</button></div>
    <form class="mbody" id="tdForm" autocomplete="off"></form>
    <div class="mfoot">
      ${existing ? '<button type="button" class="btn danger" data-del>삭제</button>' : ''}
      <div class="spacer"></div>
      <span class="note">Ctrl+Enter 저장</span>
      <button type="button" class="btn" data-close>취소</button>
      <button type="button" class="btn primary" data-save title="Ctrl+Enter 또는 Ctrl+S">저장</button>
    </div>`;
  const { el, close } = openModal(html, { cls: '' });
  const form = $('#tdForm', el);
  const REP = [
    ['none', '안 함'],
    ['daily', '매일'],
    ['weekdays', '평일'],
    ['weekly', '매주'],
    ['monthly', '매월'],
    ['yearly', '매년'],
    ['afterN', '완료 후 N일'],
  ];
  const preview = () => {
    const r = f.repeat;
    if (r.type === 'none' || r.type === 'afterN' || !f.hasDue) return '';
    const anchor = existing?.anchor && existing.repeat?.type === r.type ? existing.anchor : f.due;
    const out = [];
    let cur = f.due;
    for (let i = 0; i < 3; i++) {
      cur = nextOccurrence(r, cur, anchor);
      if (!cur) break;
      out.push(D.shortLabel(cur));
    }
    return out.length ? `<span class="note">다음 회차: ${out.join(' · ')}</span>` : '';
  };
  const draw = () => {
    const r = f.repeat;
    const n = r.interval || 1;
    let detail = '';
    if (r.type === 'daily') detail = `<div class="row gap8 wrap"><input class="inp" id="t-int" type="number" min="1" max="365" value="${n}" style="width:70px;text-align:center" aria-label="간격"><span>일마다</span></div>`;
    else if (r.type === 'weekly')
      detail = `<div class="row gap8 wrap"><input class="inp" id="t-int" type="number" min="1" max="52" value="${n}" style="width:70px;text-align:center" aria-label="간격"><span>주마다</span>
        <div class="pills">${[1, 2, 3, 4, 5, 6, 0]
          .map((d) => `<button type="button" class="pill sm ${r.weekdays.includes(d) ? 'on' : ''}" data-wd="${d}" aria-pressed="${r.weekdays.includes(d)}">${D.DOW_KO[d]}</button>`)
          .join('')}</div></div>`;
    else if (r.type === 'monthly')
      detail = `<div class="row gap8 wrap"><span>매</span><input class="inp" id="t-int" type="number" min="1" max="24" value="${n}" style="width:70px;text-align:center" aria-label="간격"><span>개월마다</span>
        <select class="inp" id="t-md" aria-label="반복 기준일">${[...Array.from({ length: 31 }, (_, i) => [String(i + 1), `${i + 1}일`]), ['last', '말일']]
          .map(([v, t]) => `<option value="${v}" ${String(r.monthDay) === v ? 'selected' : ''}>${t}</option>`)
          .join('')}</select></div>${r.monthDay !== 'last' && r.monthDay > 28 ? '<span class="note">해당 날짜가 없는 달은 말일로 잡힙니다.</span>' : ''}`;
    else if (r.type === 'yearly') detail = `<div class="row gap8 wrap"><input class="inp" id="t-int" type="number" min="1" max="10" value="${n}" style="width:70px;text-align:center" aria-label="간격"><span>년마다 (기한일 기준)</span></div>`;
    else if (r.type === 'afterN') detail = `<div class="row gap8 wrap"><span>완료한 날로부터</span><input class="inp" id="t-int" type="number" min="1" max="365" value="${n}" style="width:70px;text-align:center" aria-label="일수"><span>일 뒤에 다시</span></div>`;
    const gen =
      r.type !== 'none' && r.type !== 'afterN'
        ? `<div class="col" style="display:flex;flex-direction:column;gap:6px;font-size:13px">
            <label class="checkline"><input type="radio" name="gen" value="onComplete" ${f.genMode === 'onComplete' ? 'checked' : ''}>완료하면 다음 회차 생성</label>
            <label class="checkline"><input type="radio" name="gen" value="fixed" ${f.genMode === 'fixed' ? 'checked' : ''}>완료 여부와 관계없이 날짜마다 생성</label>
          </div>`
        : '';
    form.innerHTML = `
      <div class="fld"><label class="lbl" for="t-title">할 일</label><input class="inp" id="t-title" value="${h(f.title)}"></div>
      <div class="fld"><span class="lbl">기한</span>
        <div class="radio2" role="radiogroup">
          <label class="${!f.hasDue ? 'on' : ''}"><input type="radio" name="due" value="0" ${!f.hasDue ? 'checked' : ''}>기한 없음</label>
          <label class="${f.hasDue ? 'on' : ''}"><input type="radio" name="due" value="1" ${f.hasDue ? 'checked' : ''}>날짜 지정</label>
        </div></div>
      ${
        f.hasDue
          ? `<div class="grid2">
              <div class="fld"><label class="lbl" for="t-due">기한일</label><input type="date" class="inp" id="t-due" value="${f.due}"></div>
              <div class="fld"><label class="lbl" for="t-time">시간 (선택)</label><input type="time" class="inp" id="t-time" value="${f.time}"></div>
            </div>
            <div class="fld"><label class="lbl" for="t-alarm">알림 <span class="muted" style="font-weight:400">(이 컴퓨터에서만)</span></label>
              <select class="inp" id="t-alarm">${(f.time ? TODO_ALARMS_TIMED : TODO_ALARMS_DATE)
                .map(([v, t]) => `<option value="${v}" ${f.alarm === v ? 'selected' : ''}>${t}</option>`)
                .join('')}</select></div>`
          : ''
      }
      <div class="fld"><span class="lbl">반복</span>
        <div class="pills">${REP.map(([k, t]) => `<button type="button" class="pill ${r.type === k ? 'on' : ''}" data-rep="${k}" aria-pressed="${r.type === k}">${t}</button>`).join('')}</div>
      </div>
      ${r.type !== 'none' ? `<div class="bluebox">${detail}${gen}${preview()}</div>` : ''}
      <div class="fld"><span class="lbl">하위 할 일</span>
        <div style="display:flex;flex-direction:column;border:1px solid var(--line2);border-radius:6px">
          ${f.subtasks
            .map(
              (s, i) => `<div class="row gap8" style="height:38px;padding:0 6px 0 12px;border-bottom:1px solid #E4EBED">
                <input type="checkbox" data-sdone="${i}" ${s.done ? 'checked' : ''} aria-label="완료" style="width:16px;height:16px;margin:0;accent-color:var(--accent)">
                <input class="grow" data-stitle="${i}" value="${h(s.title)}" aria-label="하위 할 일" style="border:0;height:30px;outline-offset:0;${s.done ? 'text-decoration:line-through;color:var(--faint)' : ''}">
                <button type="button" class="btn ghost icon" data-sdel="${i}" aria-label="삭제" style="width:28px;height:28px">×</button>
              </div>`
            )
            .join('')}
          <input id="t-subnew" placeholder="+ 하위 할 일 입력 후 Enter" style="height:38px;border:0;padding:0 12px;border-radius:0 0 6px 6px">
        </div>
        ${f.repeat.type !== 'none' ? '<span class="note">반복 할 일은 다음 회차에 하위 항목이 미완료 상태로 함께 생성됩니다.</span>' : ''}
      </div>
      <label class="checkline" style="justify-content:space-between">
        <span style="display:flex;flex-direction:column;gap:2px"><span>왼쪽 캘린더에 표시</span><span class="note">기한이 있는 할 일만 해당</span></span>
        <input type="checkbox" id="t-cal" ${f.showOnCalendar ? 'checked' : ''}>
      </label>
      <div class="fld"><label class="lbl" for="t-memo">메모</label><textarea class="inp" id="t-memo" rows="3">${h(f.memo)}</textarea></div>
      <div class="err" id="t-err"></div>`;
  };
  draw();
  $('#t-title', form).focus();

  const addSub = () => {
    const inp = $('#t-subnew', form);
    const v = inp.value.trim();
    if (!v) return;
    f.subtasks.push({ id: uid(), title: v, done: false });
    draw();
    $('#t-subnew', form).focus();
  };

  form.addEventListener('input', (e) => {
    const t = e.target;
    if (t.id === 't-title') f.title = t.value;
    else if (t.id === 't-memo') f.memo = t.value;
    else if (t.id === 't-time') f.time = t.value;
    else if (t.dataset.stitle !== undefined) f.subtasks[+t.dataset.stitle].title = t.value;
  });
  form.addEventListener('change', (e) => {
    const t = e.target;
    if (t.name === 'due') {
      f.hasDue = t.value === '1';
      if (!f.hasDue && !['none', 'afterN'].includes(f.repeat.type)) f.repeat.type = 'none';
      draw();
    } else if (t.id === 't-due') {
      f.due = t.value || today;
      draw();
    } else if (t.id === 't-time') {
      // 시간을 넣거나 지우면 알림 선택지가 바뀜
      const had = !!form.querySelector('#t-alarm option[value="0"]'); // 지금 보이는 알림 목록이 '시간 있음' 목록인지
      f.time = t.value;
      if (had !== !!f.time) {
        const opts = (f.time ? TODO_ALARMS_TIMED : TODO_ALARMS_DATE).map((o) => o[0]);
        if (!opts.includes(f.alarm)) f.alarm = f.time && f.alarm === '' ? '' : f.time ? '0' : '';
        draw();
      }
    } else if (t.id === 't-alarm') {
      f.alarm = t.value;
    } else if (t.id === 't-int') {
      f.repeat.interval = Math.max(1, parseInt(t.value, 10) || 1);
      draw();
    } else if (t.id === 't-md') {
      f.repeat.monthDay = t.value === 'last' ? 'last' : +t.value;
      draw();
    } else if (t.name === 'gen') f.genMode = t.value;
    else if (t.id === 't-cal') f.showOnCalendar = t.checked;
    else if (t.dataset.sdone !== undefined) {
      f.subtasks[+t.dataset.sdone].done = t.checked;
      draw();
    }
  });
  form.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.target.tagName !== 'INPUT') return;
    e.preventDefault();
    if (e.target.id === 't-subnew') addSub();
  });
  form.addEventListener('click', (e) => {
    const rp = e.target.closest('[data-rep]');
    if (rp) {
      f.repeat.type = rp.dataset.rep;
      if (!['none', 'afterN'].includes(f.repeat.type) && !f.hasDue) {
        f.hasDue = true;
        f.due = today;
      }
      if (f.repeat.type === 'weekly' && !f.repeat.weekdays.length) f.repeat.weekdays = [D.dow(f.due)];
      draw();
      return;
    }
    const wd = e.target.closest('[data-wd]');
    if (wd) {
      const d = +wd.dataset.wd;
      const set = new Set(f.repeat.weekdays);
      set.has(d) ? set.delete(d) : set.add(d);
      if (!set.size) set.add(D.dow(f.due));
      f.repeat.weekdays = [...set];
      draw();
      return;
    }
    const sd = e.target.closest('[data-sdel]');
    if (sd) {
      f.subtasks.splice(+sd.dataset.sdel, 1);
      draw();
    }
  });

  el.addEventListener('click', async (e) => {
    if (e.target.closest('[data-close]')) return close();
    if (e.target.closest('[data-del]')) {
      if (await deleteTodo(existing)) close();
      return;
    }
    if (e.target.closest('[data-save]')) {
      if ($('#t-subnew', form).value.trim()) addSub();
      if (!f.title.trim()) {
        $('#t-err', form).textContent = '할 일을 입력하세요.';
        return;
      }
      saveTodo(existing, f);
      if (!existing) learnWords(f.title);
      close();
    }
  });
}

function saveTodo(existing, f) {
  const t = existing || { id: uid(), createdAt: Date.now(), done: false };
  const prevRule = existing ? JSON.stringify(existing.repeat) : null;
  t.title = f.title.trim();
  t.due = f.hasDue ? f.due : null;
  t.time = f.hasDue && f.time ? f.time : null;
  const r = { type: f.repeat.type, interval: Math.max(1, f.repeat.interval || 1) };
  if (r.type === 'weekly') r.weekdays = f.repeat.weekdays;
  if (r.type === 'monthly') r.monthDay = f.repeat.monthDay;
  t.repeat = r;
  t.genMode = r.type === 'afterN' ? 'onComplete' : f.genMode;
  t.showOnCalendar = f.showOnCalendar;
  t.alarm = t.due && f.alarm !== '' ? Number(f.alarm) : null;
  t.memo = f.memo;
  t.subtasks = f.subtasks.filter((s) => s.title.trim()).map((s) => ({ ...s, title: s.title.trim() }));
  t.touched = true;
  if (r.type !== 'none') {
    if (!t.seriesId) t.seriesId = t.id;
    if (!existing || prevRule !== JSON.stringify(r) || !t.anchor) t.anchor = t.due || D.today();
  } else {
    t.seriesId = null;
    t.anchor = null;
  }
  if (!existing) S.data.todos.push(t);
  if (t.seriesId) {
    for (const o of S.data.todos) {
      if (o === t || o.seriesId !== t.seriesId || o.done || o.deleted) continue;
      Object.assign(o, { title: t.title, repeat: { ...r }, genMode: t.genMode, showOnCalendar: t.showOnCalendar, anchor: t.anchor, time: t.time, alarm: t.alarm });
    }
  }
  ensureFixed();
  save();
  renderAll();
}

async function deleteTodo(t) {
  const rep = t.repeat && t.repeat.type !== 'none';
  let mode;
  if (rep) {
    const fixed = t.genMode === 'fixed' && t.repeat.type !== 'afterN';
    mode = await choose('반복 할 일 삭제', `"${t.title}"`, [
      fixed ? { label: '이 항목만 삭제', value: 'one' } : { label: '이번 회차 건너뛰기', value: 'skip' },
      { label: '반복 전체 삭제', value: 'all', cls: 'danger' },
    ]);
  } else {
    mode = await choose('할 일 삭제', `"${t.title}"을(를) 삭제할까요?`, [{ label: '삭제', value: 'one', cls: 'danger' }]);
  }
  if (!mode) return false;
  if (mode === 'skip' && !t.done) {
    const nx = t.repeat.type === 'afterN' ? D.addDays(D.today(), Math.max(1, t.repeat.interval || 1)) : nextOccurrence(t.repeat, t.due || D.today(), t.anchor || t.due);
    if (nx) S.data.todos.push(makeInstance(t, nx));
  }
  if (mode === 'all') {
    for (const o of S.data.todos) {
      if (o.seriesId !== t.seriesId) continue;
      o.seriesEnded = true;
      if (!o.done) o.deleted = true;
    }
    t.deleted = true;
  } else t.deleted = true;
  // 반복이 아닌 삭제 항목은 실제로 제거 (고정 생성 반복만 날짜 기록용으로 남김)
  S.data.todos = S.data.todos.filter((o) => {
    const purge = o.deleted && !(o.seriesId && o.genMode === 'fixed' && !o.seriesEnded);
    if (purge) forgetTask(o);
    return !purge;
  });
  save();
  renderAll();
  return true;
}

/* ───────────── 설정 창 ───────────── */
async function openSettings(startPage = null) {
  const st = settings();
  const ver = await window.api.version();
  const info = await window.api.info();
  let prefs = await window.api.prefs.get();
  if (S.g.connected && S.g.tasks) {
    window.api.push.init().then((r) => {
      if (r.ok) {
        S.pushDevices = r.data.devices;
        const el = $('#s-phone');
        if (el) el.textContent = S.pushDevices.length ? `연결된 휴대폰: ${S.pushDevices.join(', ')}` : '연결된 휴대폰 없음 — 휴대폰 앱의 설정에서 "이 휴대폰으로 알림 받기"를 누르세요.';
      } else {
        const el = $('#s-phone');
        if (el) el.textContent = `휴대폰 알림 준비 실패: ${r.error}`;
      }
    });
  }
  const { el, close } = openModal(
    `<div class="mhead"><h1>설정</h1><button type="button" class="btn ghost icon" data-close aria-label="닫기">✕</button></div>
     <div class="mbody" id="setBody"></div>
     <div class="mfoot"><span class="note">버전 ${h(ver)}</span><div class="spacer"></div><button type="button" class="btn primary" data-close>닫기</button></div>`,
    { cls: 'wide', onClose: () => renderAll() }
  );
  const body = $('#setBody', el);
  let page = typeof startPage === 'string' ? startPage : null; // null = 첫 화면(메뉴)
  const ext = (url, label) => `<button type="button" class="linkbtn" data-ext="${url}">${label}</button>`;
  const pages = () => {
    const g = S.g;
    const m = mailState();
    const cs = callState();
    const kw = kwStore();
    const learned = Object.entries(kw.w || {}).filter(([, v]) => v.s > 0);
    return [
      {
        id: 'google',
        icon: '🔗',
        title: 'Google 계정',
        sum: g.connected ? `연결됨 · ${g.account || ''}` : '연결 안 됨',
        html: () =>
          g.connected
            ? `<div class="row gap8 wrap"><span class="small">계정 <b>${h(g.account || '알 수 없음')}</b></span><div class="spacer"></div><button type="button" class="btn danger" data-gdisconnect>연결 해제</button></div>
               <div class="kv"><span>캘린더</span><b class="ok">사용 중</b></div>
               <div class="kv"><span>할 일(Tasks)</span>${g.tasks ? '<b class="ok">사용 중</b>' : `<b class="err">권한 없음</b> ${ext('https://console.cloud.google.com/apis/library/tasks.googleapis.com', 'API 켜기')}`}</div>
               <div class="kv"><span>드라이브(휴대폰 공유)</span>${g.drive ? '<b class="ok">사용 중</b>' : `<b class="err">권한 없음</b> ${ext('https://console.cloud.google.com/apis/library/drive.googleapis.com', 'API 켜기')}`}</div>
               ${!g.tasks || !g.drive ? '<div class="row gap8"><button type="button" class="btn primary" data-greconnect>권한 추가 (다시 연결)</button><span class="small muted" id="s-gmsg2"></span></div>' : ''}`
            : `<ol class="steps">
                <li>${ext('https://console.cloud.google.com/projectcreate', 'Google Cloud')}에서 프로젝트 만들기</li>
                <li>${ext('https://console.cloud.google.com/apis/library/calendar-json.googleapis.com', 'Calendar API')} 켜기</li>
                <li>${ext('https://console.cloud.google.com/auth/overview', 'OAuth 동의 화면')}: 외부 · <b>프로덕션</b>으로 게시</li>
                <li>${ext('https://console.cloud.google.com/auth/clients', '클라이언트')} → <b>데스크톱 앱</b> ID 발급 후 아래에 붙여넣기</li>
              </ol>
              <div class="fld"><label class="lbl" for="s-cid">클라이언트 ID</label><input class="inp" id="s-cid" value="${h(g.clientId || '')}" placeholder="xxxxxxxx.apps.googleusercontent.com"></div>
              <div class="fld"><label class="lbl" for="s-sec">보안 비밀번호</label><input class="inp" id="s-sec" type="password" placeholder="${g.configured ? '저장됨 (바꿀 때만 입력)' : 'GOCSPX-…'}"></div>
              <div class="row gap8"><button type="button" class="btn primary" data-gconnect>연결</button><span class="small muted" id="s-gmsg"></span></div>`,
      },
      {
        id: 'cal',
        icon: '📅',
        title: '캘린더 · 표시',
        sum: `${st.showHolidays ? '공휴일' : ''}${st.showHolidays && st.showLunar ? ' · ' : ''}${st.showLunar ? '음력' : ''}${g.connected ? ` · 캘린더 ${cals().filter(isCalVisible).length}개` : ''}`,
        html: () => `
          ${
            g.connected && cals().length
              ? `<div class="lbl">표시할 캘린더</div><div class="callist">${cals()
                  .map(
                    (c) => `<label class="checkline small"><input type="checkbox" data-calvis="${h(c.id)}" ${isCalVisible(c) ? 'checked' : ''}><span class="cdot" style="display:inline-block;width:10px;height:10px;border-radius:99px;background:${h(c.color || '#999')}"></span>${h(c.summary)}${c.primary ? ' (기본)' : ''}${c.writable ? '' : ' · 읽기 전용'}</label>`
                  )
                  .join('')}</div>`
              : ''
          }
          <label class="checkline small"><input type="checkbox" id="s-hol" ${st.showHolidays ? 'checked' : ''}>공휴일 표시</label>
          <label class="checkline small"><input type="checkbox" id="s-lun" ${st.showLunar ? 'checked' : ''}>음력 날짜 표시</label>
          <div class="row gap8"><label class="small" for="s-ly">음력 반복 일정 등록 기간</label>
            <select class="inp" id="s-ly" style="width:auto;height:34px">${[5, 10, 20, 30].map((n) => `<option value="${n}" ${st.lunarYears === n ? 'selected' : ''}>${n}년</option>`).join('')}</select></div>`,
      },
      {
        id: 'phone',
        icon: '📱',
        title: '휴대폰 연동',
        sum: !g.connected || !g.tasks ? '사용 안 함' : `할 일 동기화 ${st.tasksSync !== false ? '켬' : '끔'}${S.pushDevices?.length ? ` · 알림 ${S.pushDevices.length}대` : ''}`,
        html: () =>
          g.connected && g.tasks
            ? `<label class="checkline small"><input type="checkbox" id="s-tasks" ${st.tasksSync !== false ? 'checked' : ''}>할 일을 Google Tasks와 동기화</label>
               <span class="note">시간·반복·알림은 이 PC에만 보관됩니다.</span>
               <span class="small ${S.taskError ? 'err' : 'muted'}" id="s-taskmsg">${S.taskError ? h(S.taskError) : S.taskSyncedAt ? `마지막 동기화 ${new Date(S.taskSyncedAt).toLocaleTimeString('ko-KR')}` : ''}</span>
               <div class="lbl" style="margin-top:6px">휴대폰 알림</div>
               <span class="small" id="s-phone">${S.pushDevices ? (S.pushDevices.length ? `연결된 휴대폰: ${h(S.pushDevices.join(', '))}` : '연결된 휴대폰 없음 (휴대폰 앱 설정에서 켜기)') : '확인 중…'}</span>
               <label class="checkline small"><input type="checkbox" id="s-phoneev" ${st.phoneEvents ? 'checked' : ''}>캘린더 일정 알림도 보내기</label>
               <span class="note">할 일 알림은 항상 보냅니다. PC 프로그램이 켜져 있을 때만 전달됩니다.</span>`
            : `<span class="note">Google 계정에서 할 일(Tasks) 권한을 먼저 추가하세요.</span><button type="button" class="btn" data-page="google">Google 계정 열기</button>`,
      },
      {
        id: 'team',
        icon: '👥',
        title: '팀 일정표',
        sum: S.data.team ? `${S.data.team.fileName}` : '가져온 일정표 없음',
        html: () => `
          <div class="row gap8 wrap"><label class="small" for="s-teamme">내 이름</label>
            <input class="inp" id="s-teamme" value="${h(st.teamMe || '')}" style="width:120px;height:34px">
            <button type="button" class="btn primary" data-teamimport>엑셀 가져오기</button></div>
          ${
            S.data.team
              ? `<div class="kv"><span>마지막 가져오기</span><b>${h(S.data.team.fileName)}</b></div>
                 <div class="kv"><span>휴대폰 앱</span><span id="s-teamphone" class="small ${phoneShareText().cls}">${h(phoneShareText().text)}</span><button type="button" class="btn" data-teamsend>다시 보내기</button></div>`
              : ''
          }
          <span class="note">내 일정만 캘린더에 등록하고, 팀원 일정은 날짜 오른쪽 클릭으로 봅니다.</span>`,
      },
      {
        id: 'mail',
        icon: '✉',
        title: '메일 일정 (Outlook)',
        sum: `자동 확인 ${m.enabled ? '켬' : '끔'} · 배운 단어 ${learned.length}개`,
        html: () => `
          <label class="checkline small"><input type="checkbox" id="s-mailauto" ${m.enabled ? 'checked' : ''}>30분마다 받은 편지함 확인</label>
          <div class="row gap8"><label class="small" for="s-maildays">확인 기간</label>
            <select class="inp" id="s-maildays" style="width:auto;height:34px">${[3, 7, 14, 30].map((d) => `<option value="${d}" ${m.days === d ? 'selected' : ''}>최근 ${d}일</option>`).join('')}</select></div>
          <span class="note">메일을 고르고 <b>Ctrl+Shift+D</b> → 일정·할 일로 바로 만들기</span>
          <div class="lbl" style="margin-top:6px">내 일정 단어 <span class="muted" style="font-weight:400">· 직접 저장한 제목에서 배움, 무시하면 점수 감소 · 공유 설정은 AI 요약 및 외부 전송에서 변경</span></div>
          <div class="kw-list">${
            learned
              .sort((a, b) => b[1].s - a[1].s)
              .map(([w, v]) => `<span class="kw">${h(w)}${v.ai ? ' <i class="mv-aitag" title="AI 요약에서 배운 단어">AI</i>' : ''} <small>${+v.s.toFixed(1)}</small><button type="button" data-kwdel="${h(w)}" aria-label="${h(w)} 지우기">×</button></span>`)
              .join('') || '<span class="small muted">아직 없음</span>'
          }</div>
          <div class="row gap8"><input class="inp" id="s-kwnew" placeholder="단어 추가" style="width:200px;height:34px"><button type="button" class="btn" data-kwadd>추가</button></div>
          <details class="kw-base"><summary class="small">기본 단어 켜기/끄기</summary><div class="kw-list">${BASE_KEYS.map(
            ([l]) => `<button type="button" class="kw b ${kw.off?.[l]?.v ? 'off' : ''}" data-kwoff="${h(l)}">${h(l)}</button>`
          ).join('')}</div></details>`,
      },
      {
        id: 'calls',
        icon: '📞',
        title: '통화 녹음',
        sum: `${cs.on ? (S.callReady ? '자동 변환 켬' : '음성 인식 설치 필요') : '끔'}`,
        html: () => `
          <label class="checkline small"><input type="checkbox" id="s-callon" ${cs.on ? 'checked' : ''}>OneDrive의 통화 녹음을 글로 바꿔 메일·문자 탭에 표시</label>
          <div class="kv"><span>녹음 폴더</span><span class="small" style="word-break:break-all">${h(cs.dir || S.callDir || '(기본) OneDrive\\통화녹음')}</span><button type="button" class="btn" data-calldir>바꾸기</button></div>
          <div class="row gap8"><label class="small" for="s-callmodel">음성 모델</label>
            <select class="inp" id="s-callmodel" style="width:auto;height:34px"><option value="small" ${cs.model === 'small' ? 'selected' : ''}>빠름 · small (약 260MB)</option><option value="turbo" ${cs.model === 'turbo' ? 'selected' : ''}>정확 · large-v3-turbo (약 570MB, 느림)</option></select></div>
          <div class="row gap8"><label class="small" for="s-callauto">자동 변환</label>
            <select class="inp" id="s-callauto" style="width:auto;height:34px">${[1, 3, 7].map((d) => `<option value="${d}" ${cs.auto === d ? 'selected' : ''}>${d === 1 ? '오늘' : `최근 ${d}일`} 녹음</option>`).join('')}</select></div>
          <label class="checkline small"><input type="checkbox" id="s-calldiar" ${cs.diar ? 'checked' : ''}>목소리 구분해서 말풍선으로 보기 (나 / 상대, 끄면 문단으로)</label>
          <label class="checkline small"><input type="checkbox" id="s-callfree" ${cs.free !== false ? 'checked' : ''}>변환 후 녹음 파일을 다시 '온라인 전용'으로 (PC 공간 확보)</label>
          <div class="kv"><span>음성 인식</span><span class="small" id="s-callst">확인 중…</span><button type="button" class="btn" data-callinst hidden>설치</button></div>
          <span class="note">녹음과 글은 PC 밖으로 나가지 않습니다. 글은 프로그램 데이터 폴더(calls)에만 저장됩니다.</span>`,
      },
      {
        id: 'ai',
        icon: '🤖',
        title: 'AI 요약 및 외부 전송',
        sum: aiState().on ? '켬 · Claude Haiku' : '끔',
        html: () => `
          <label class="checkline small"><input type="checkbox" id="s-aion" ${aiState().on ? 'checked' : ''}>메일·문자·통화를 AI(Claude)로 요약 · 켠 뒤로 받은 것만 자동</label>${aiState().on && aiState().since ? `<span class="note">${h(aiState().since.slice(5, 16).replace('-', '/').replace('T', ' '))} 이후 받은 것부터 요약 중</span>` : ''}
          <label class="checkline small"><input type="checkbox" id="s-aimask" ${aiState().mask !== false ? 'checked' : ''}>개인정보 가리고 보내기 (주민·카드·전화·계좌번호, 이메일, 보낸 사람 주소)</label>
          <label class="checkline small"><input type="checkbox" id="s-aiatt" ${st.aiAttachmentSince ? 'checked' : ''}>새 메일의 첨부파일 이름과 추출한 글도 Claude로 보내기</label>
          <span class="note">꺼도 PC에서 첨부파일의 일정과 기한을 찾습니다. 가리기를 켜도 회사명과 업무 내용은 본문에 남을 수 있습니다.</span>
          <div class="lbl">Google 드라이브 공유 (이전 휴대폰 앱용)</div>
          <label class="checkline small"><input type="checkbox" id="s-phonesummary" ${st.phoneSummary === true ? 'checked' : ''}>메일·문자·통화 요약 보내기 및 완료 내역 받기</label>
          <span class="note">기존 미완료 업무 최대 150건의 발신자·회사명·요약·기한과 완료·비업무 메일 식별 정보를 포함합니다. AI 개인정보 가리기는 여기에 적용되지 않습니다.</span>
          <label class="checkline small"><input type="checkbox" id="s-synckw" ${st.syncKeywords === true ? 'checked' : ''}>내 일정 단어 동기화 (기존 단어와 AI가 배운 단어 포함)</label>
          <span class="note">휴대폰 1.6.12부터 업무 요약과 단어를 받지 않습니다. 두 항목을 꺼도 팀 일정표와 연락처는 계속 연동됩니다. 기존 사본은 남겨 둡니다.</span>
          <button type="button" class="btn danger" data-clear-summary>드라이브의 기존 요약 삭제</button>
          <div class="lbl">AI 요약 사용량</div>
          <div class="kv"><span>API 키</span><span class="small" id="s-aikeyst" style="word-break:break-all">확인 중…</span><button type="button" class="btn" data-aikeyre>다시 읽기</button></div>
          <span class="note">키는 프로그램에 저장하지 않습니다. keys.env 파일에 <b>ANTHROPIC_API_KEY=sk-ant-…</b> 한 줄을 넣어 두면 요약할 때마다 그 파일에서 읽습니다.</span>
          <div class="row gap8"><label class="small" for="s-aibudget">월 예산 ($)</label><input class="inp" id="s-aibudget" type="number" min="1" step="1" value="${aiState().budget}" style="width:90px;height:34px"><span class="small muted">충전한 크레딧에 맞추면 위쪽에 남은 비율이 보입니다. 다 쓰면 자동으로 멈춥니다.</span></div>
          <div class="row gap8"><label class="small" for="s-aicredit">충전액 ($)</label><input class="inp" id="s-aicredit" type="number" min="0" step="1" placeholder="예: 20" style="width:90px;height:34px"><button type="button" class="btn" data-aicredit>적용</button><span class="small muted">입력한 시점부터 쓴 금액을 빼서 남은 잔액을 보여줍니다. 다시 충전하면 새 금액으로 적용하세요.</span></div>
          <div class="kv"><span>상태</span><span class="small" id="s-aist">확인 중…</span></div>
          <details class="ai-adv"><summary class="small muted" style="cursor:pointer">실제 사용량과 비교 (선택 · Admin 키)</summary>
            <div class="row gap8" style="margin-top:6px"><span class="small">Admin 키: keys.env의 <b>ANTHROPIC_ADMIN_KEY=sk-ant-admin…</b></span><button type="button" class="btn" data-airecon>지금 비교</button></div>
            <div class="kv"><span>비교</span><span class="small" id="s-airecon">—</span></div>
            <span class="note">월 1회 자동으로 콘솔의 실제 사용액을 가져와 프로그램 계산과 비교합니다. Admin 키는 콘솔(Settings → API keys → Admin keys)에서 발급해 keys.env에 넣습니다(프로그램에는 저장하지 않음). 실제 금액은 콘솔 집계 기준(앱 모델만 추려 비교, 조직 전체 금액도 함께 표시)입니다.</span></details>
          <span class="note">AI가 일정을 찾았는데 기본 규칙이 놓친 경우, 그 단어를 '내 일정 단어'에 배워서(0.5점) AI를 꺼도 비슷한 건을 찾습니다.</span>
          <span class="note">켜면 요약할 내용이 Anthropic(Claude API)으로 전송됩니다. 키는 keys.env에서 읽기만 합니다. 알림성 메일은 보내지 않습니다.</span>`,
      },
      {
        id: 'app',
        icon: '⚙',
        title: '프로그램',
        sum: `버전 ${ver}${S.patchReady ? ` · 새 변경사항 ${S.patchReady} 준비됨` : ''}${prefs.autoStart ? ' · 자동 실행' : ''}`,
        html: () => `
          <label class="checkline small"><input type="checkbox" id="s-autostart" ${prefs.autoStart ? 'checked' : ''}>Windows 시작 시 자동 실행</label>
          <label class="checkline small"><input type="checkbox" id="s-tray" ${prefs.closeToTray ? 'checked' : ''}>창을 닫아도 트레이에서 실행 (알림 받기)</label>
          <div class="row gap8 wrap" style="margin-top:6px"><span class="small">현재 버전 ${h(ver)}${info?.source === 'patch' ? ` <span class="muted">(설치본 ${h(info.bundledVersion)})</span>` : ''}</span><button type="button" class="btn" data-updcheck>업데이트 확인</button><span class="small muted" id="updMsg"></span></div>
          <div class="row gap8 wrap" style="margin-top:6px"><span class="small">데이터</span><button type="button" class="btn" data-export>백업</button><button type="button" class="btn" data-import>복원</button></div>
          <span class="note">할 일과 "이 PC에만" 일정은 이 컴퓨터에 저장됩니다.</span>`,
      },
    ];
  };
  const cals = () => S.calendars;
  const draw = () => {
    const ps = pages();
    const pg = ps.find((x) => x.id === page);
    $('.mhead h1', el).innerHTML = pg ? `<button type="button" class="btn ghost icon" data-page="" aria-label="뒤로">‹</button> ${h(pg.title)}` : '설정';
    body.innerHTML = pg
      ? `<div class="sect" style="border-top:0;padding-top:0">${pg.html()}</div>`
      : `<div class="setmenu">${ps
          .map((x) => `<button type="button" class="setrow" data-page="${x.id}"><span class="si">${x.icon}</span><span class="st"><b>${h(x.title)}</b><small>${h(x.sum)}</small></span><span class="sc">›</span></button>`)
          .join('')}</div>`;
    renderUpdate();
    if (page === 'calls') callStatusUI();
    if (page === 'ai') aiStatusUI();
  };
  const aiStatusUI = async () => {
    const el2 = $('#s-aist', body);
    if (!el2) return;
    const r = await window.api.ai.status();
    if (!el2.isConnected) return;
    const st = r.ok ? r.data : null;
    if (!st) {
      el2.textContent = `확인 실패: ${r.error}`;
      return;
    }
    const won = (d) => Math.round(d * 1450).toLocaleString('ko-KR');
    const ks = $('#s-aikeyst', body);
    if (ks) ks.textContent = st.has ? `keys.env의 ${st.keyName} 사용 ✓ (${st.keysPath})` : st.keysFound ? `keys.env에 ANTHROPIC_API_KEY가 없습니다 (${st.keysPath})` : `keys.env 파일이 없습니다 (${st.keysPath})`;
    let s = `${st.has ? '키 있음 ✓' : '키 없음'} · 이번 달 ${st.month.n}건 · 약 $${st.cost.toFixed(3)} (약 ${won(st.cost)}원)`;
    s += ` · 누적 ${st.all.n}건 $${st.allCost.toFixed(3)}`;
    if (st.credit) {
      const left = st.credit.left;
      s += ` · 충전 $${st.credit.amount} 중 쓴 금액 $${st.credit.used.toFixed(3)}, 남은 잔액 약 $${left.toFixed(3)} (약 ${won(Math.max(0, left))}원)`;
      if (left <= 0) s += ' ⚠ 소진';
    }
    if (S.aiErr) s += ` · ⚠ ${S.aiErr}`;
    el2.textContent = s;
    const ci = $('#s-aicredit', body);
    if (ci && st.credit && !ci.value) ci.value = st.credit.amount;
    renderReconUI(st);
    // 월 1회 자동 비교: Admin 키가 있고, 지난달 비교 기록이 없으면 지난달을 조회
    if (st.adminHas && !S.aiReconBusy) {
      const d = new Date();
      const y = d.getUTCMonth() === 0 ? d.getUTCFullYear() - 1 : d.getUTCFullYear();
      const mo = d.getUTCMonth() === 0 ? 12 : d.getUTCMonth(); // 전월 (1~12)
      const lm = `${y}-${String(mo).padStart(2, '0')}`;
      if (!st.recon || !st.recon[lm]) {
        S.aiReconBusy = true;
        window.api.ai.reconcile(lm).finally(() => {
          S.aiReconBusy = false;
          if ($('#s-airecon', body)) aiStatusUI();
        });
      }
    }
  };
  const renderReconUI = (st) => {
    const re = $('#s-airecon', body);
    if (!re) return;
    const won = (d) => Math.round(d * 1450).toLocaleString('ko-KR');
    const recon = st.recon || {};
    const months = Object.keys(recon).sort().reverse().slice(0, 3);
    if (S.aiReconBusy) {
      re.textContent = '실제 사용량 조회 중…';
      return;
    }
    if (!st.adminHas) {
      re.textContent = 'keys.env에 ANTHROPIC_ADMIN_KEY를 넣으면 월 1회 자동으로 비교합니다.';
      return;
    }
    if (!months.length) {
      re.textContent = '아직 비교 기록이 없습니다. "지금 비교"를 눌러보세요.';
      return;
    }
    re.innerHTML = months
      .map((m) => {
        const r = recon[m];
        const diff = r.actualCost - r.appCost;
        const warn = Math.abs(diff) > 0.01 && r.appCost > 0 ? ' ⚠' : '';
        return `${m}: 앱 $${r.appCost.toFixed(3)} / 실제 $${r.actualCost.toFixed(3)} (차이 ${diff >= 0 ? '+' : ''}$${diff.toFixed(3)})${warn}<br><span class="muted">　조직 전체 $${(r.actualTotal ?? r.actualCost).toFixed(3)} (약 ${won(r.actualTotal ?? r.actualCost)}원)</span>`;
      })
      .join('<br>');
  };
  const callStatusUI = async () => {
    const el2 = $('#s-callst', body);
    if (!el2) return;
    if (S.callInstall) {
      el2.textContent = S.callInstall;
      return;
    }
    const r = await window.api.calls.status({ model: callState().model });
    if (!el2.isConnected) return;
    const st = r.ok ? r.data : null;
    S.callReady = !!st?.ready;
    const btn = $('[data-callinst]', body);
    el2.className = `small ${st?.ready ? 'ok' : 'muted'}`;
    const wantDiar = !!callState().diar;
    el2.textContent = !st
      ? `확인 실패: ${r.error}`
      : st.ready && (st.diar || !wantDiar)
        ? `준비됨 ✓${wantDiar ? ' (목소리 구분 포함)' : ''}`
        : st.ready
          ? '글 변환 준비됨 · 목소리 구분(약 70MB) 설치 필요'
          : `설치 필요 · ${st.cli ? '' : '프로그램 + '}모델 ${st.models[callState().model]?.size || ''}MB${wantDiar ? ' + 목소리 구분 약 70MB' : ''}`;
    btn.hidden = !!(st?.ready && (st?.diar || !wantDiar));
  };
  draw();

  body.addEventListener('change', async (e) => {
    const t = e.target;
    if (t.id === 's-mailauto') {
      mailState().enabled = t.checked;
      save();
      if (t.checked) scanMail();
      return;
    }
    if (t.id === 's-aibudget') {
      const n = +t.value;
      if (n > 0) {
        aiState().budget = n;
        save();
        if (S.aiErr && /예산/.test(S.aiErr)) S.aiErr = null;
        renderAiMeter();
        aiStatusUI();
        aiQueue();
      }
      return;
    }
    if (t.id === 's-aiatt') {
      st.aiAttachmentSince = t.checked ? nowLocal() : null;
      save();
      return;
    }
    if (t.id === 's-phonesummary') {
      st.phoneSummary = t.checked;
      phLast = '';
      save();
      schedulePhonePush();
      return;
    }
    if (t.id === 's-synckw') {
      st.syncKeywords = t.checked;
      clearTimeout(kwTimer);
      save();
      if (st.syncKeywords) syncKw();
      return;
    }
    if (t.id === 's-aimask') {
      aiState().mask = t.checked;
      save();
      return;
    }
    if (t.id === 's-aion') {
      await aiToggle(t.checked);
      t.checked = aiState().on;
      return;
    }
    if (t.id === 's-calldiar') {
      callState().diar = t.checked;
      save();
      callStatusUI();
      sumCache.clear();
      return;
    }
    if (t.id === 's-callon' || t.id === 's-callfree') {
      callState()[t.id === 's-callon' ? 'on' : 'free'] = t.checked;
      save();
      if (t.id === 's-callon') {
        S.callList = null;
        loadCalls();
      }
      return;
    }
    if (t.id === 's-callmodel' || t.id === 's-callauto') {
      callState()[t.id === 's-callmodel' ? 'model' : 'auto'] = t.id === 's-callmodel' ? t.value : +t.value;
      save();
      callStatusUI();
      loadCalls();
      return;
    }
    if (t.id === 's-maildays') {
      mailState().days = +t.value;
      save();
      return;
    }
    if (t.id === 's-teamme') {
      st.teamMe = t.value.trim();
      save();
      return;
    }
    if (t.id === 's-phoneev') {
      st.phoneEvents = t.checked;
      save();
      return;
    }
    if (t.id === 's-tasks') {
      st.tasksSync = t.checked;
      save();
      if (t.checked) syncTasks();
      return;
    }
    if (t.id === 's-autostart' || t.id === 's-tray') {
      prefs = await window.api.prefs.set(t.id === 's-autostart' ? { autoStart: t.checked } : { closeToTray: t.checked });
      return;
    }
    if (t.dataset.calvis) {
      st.calendarVisibility[t.dataset.calvis] = t.checked;
      save();
      S.gRange = null;
      refreshGoogle();
    } else if (t.id === 's-ly') {
      st.lunarYears = +t.value;
      save();
      for (const ev of S.data.events) if (ev.calType === 'lunar' && ev.calendarId !== 'local') ev.sync = 'pending';
      refreshGoogle();
    } else if (t.id === 's-hol') {
      st.showHolidays = t.checked;
      save();
    } else if (t.id === 's-lun') {
      st.showLunar = t.checked;
      save();
    }
  });
  body.addEventListener('click', async (e) => {
    const ext = e.target.closest('[data-ext]');
    if (ext) return window.api.openExternal(ext.dataset.ext);
    if (e.target.closest('[data-page]')) return; // 페이지 이동은 아래(el)에서
    if (e.target.closest('[data-clear-summary]')) {
      if (st.phoneSummary === true) return toast('먼저 휴대폰으로 요약 보내기를 꺼 주세요.');
      if (!S.g.connected || !S.g.drive) return toast('Google 드라이브 연결을 확인하세요.');
      const ok = await choose('드라이브의 기존 요약 삭제', 'Google 드라이브의 메일·문자·통화 요약 사본만 지웁니다. PC 원본, 완료 기록과 학습 단어는 유지됩니다. 계속할까요?', [
        { label: '요약 사본 삭제', value: 1, cls: 'danger' },
      ]);
      if (!ok || st.phoneSummary === true) return;
      try {
        const removed = await removePhoneSummary();
        toast(removed ? '드라이브 요약을 삭제했습니다.' : '드라이브에 저장된 요약이 없습니다.');
      } catch (err) {
        toast('요약 삭제 실패 · ' + err.message);
      }
      return;
    }
    if (e.target.closest('[data-aikeyre]')) {
      S.aiErr = null;
      setTimeout(() => renderAiMeter(), 300);
      return aiStatusUI();
    }
    if (e.target.closest('[data-aicredit]')) {
      const v = $('#s-aicredit', body).value;
      const r = await window.api.ai.setCredit(v);
      const res = r.ok ? r.data : { ok: false, error: r.error };
      if (!res.ok) return toast(res.error || '충전액을 적용하지 못했습니다.');
      toast(+v > 0 ? `충전액 $${+v} 적용 — 지금부터 쓴 금액을 빼서 잔액을 보여줍니다.` : '충전액을 지웠습니다.');
      return aiStatusUI();
    }
    if (e.target.closest('[data-airecon]')) {
      if (S.aiReconBusy) return;
      S.aiReconBusy = true;
      renderReconUI({ adminHas: true, recon: {} });
      const r = await window.api.ai.reconcile();
      S.aiReconBusy = false;
      const res = r.ok ? r.data : { ok: false, error: r.error };
      if (!res.ok) {
        toast(res.error || '비교에 실패했습니다.');
        return aiStatusUI();
      }
      toast(`${res.month} 비교 완료 — 앱 $${res.appCost.toFixed(3)} / 실제 $${res.actualCost.toFixed(3)}`);
      return aiStatusUI();
    }
    if (e.target.closest('[data-calldir]')) {
      const r = await window.api.calls.pickDir();
      if (r.ok && r.data) {
        callState().dir = r.data;
        save();
        S.callList = null;
        loadCalls();
        draw();
      }
      return;
    }
    const ib = e.target.closest('[data-callinst]');
    if (ib) {
      ib.disabled = true;
      S.callInstall = '내려받는 중…';
      callStatusUI();
      const r = await window.api.calls.install({ model: callState().model, diar: !!callState().diar });
      S.callInstall = null;
      if (!r.ok) toast(`설치하지 못했습니다: ${r.error}`);
      else {
        toast('음성 인식이 준비되었습니다. 최근 통화부터 글로 바꿉니다.');
        S.callList = null;
        loadCalls();
      }
      ib.disabled = false;
      callStatusUI();
      return;
    }
    const kd = e.target.closest('[data-kwdel]');
    if (kd) {
      kwStore().w[kd.dataset.kwdel] = { s: 0, t: Date.now() };
      saveKw();
      return draw();
    }
    if (e.target.closest('[data-kwadd]')) {
      const w = $('#s-kwnew', body).value.trim().replace(/\s+/g, ' ');
      if (w.length < 2) return toast('두 글자 이상 입력하세요.');
      kwStore().w[w] = { s: Math.max(2, kwStore().w[w]?.s || 0), t: Date.now() };
      saveKw();
      return draw();
    }
    const ko = e.target.closest('[data-kwoff]');
    if (ko) {
      const kw = kwStore();
      kw.off ||= {};
      kw.off[ko.dataset.kwoff] = { v: !kw.off[ko.dataset.kwoff]?.v, t: Date.now() };
      saveKw();
      draw();
      $('.kw-base', body).open = true;
      return;
    }
    if (e.target.closest('[data-gconnect]')) {
      const msg = $('#s-gmsg', body);
      const id = $('#s-cid', body).value.trim();
      const sec = $('#s-sec', body).value.trim();
      if (!id || (!sec && !S.g.configured)) {
        msg.textContent = '클라이언트 ID와 보안 비밀번호를 입력하세요.';
        return;
      }
      let r = await window.api.google.setClient(id, sec);
      if (!r.ok) {
        msg.textContent = r.error;
        return;
      }
      msg.textContent = '브라우저에서 Google 로그인을 완료하세요…';
      r = await window.api.google.connect();
      if (!r.ok) {
        msg.textContent = `연결 실패: ${r.error}`;
        return;
      }
      S.g = r.data;
      for (const ev of S.data.events) if (ev.calendarId !== 'local' && ev.sync !== 'ok') ev.sync = 'pending';
      await refreshGoogle();
      draw();
      toast('Google 캘린더가 연결되었습니다.');
    }
    if (e.target.closest('[data-teamsend]')) {
      const el = $('#s-teamphone', body);
      if (el) el.textContent = '보내는 중…';
      await uploadTeamForPhone(true);
      return;
    }
    if (e.target.closest('[data-teamimport]')) {
      close();
      importTeam();
      return;
    }
    if (e.target.closest('[data-greconnect]')) {
      const msg = $('#s-gmsg2', body);
      msg.textContent = '브라우저에서 Google 로그인을 완료하세요…';
      const r = await window.api.google.connect();
      if (!r.ok) {
        msg.textContent = `연결 실패: ${r.error}`;
        return;
      }
      S.g = r.data;
      draw();
      if (S.data.team) uploadTeamForPhone(true);
      if (S.g.tasks) {
        toast('권한이 추가되었습니다.');
        await syncTasks();
        const pr = await window.api.push.init();
        if (pr.ok) S.pushDevices = pr.data.devices;
        draw();
      } else toast('할 일 권한이 승인되지 않았습니다. 로그인 화면에서 할 일 항목도 허용해 주세요.');
      return;
    }
    if (e.target.closest('[data-gdisconnect]')) {
      const ok = await choose('연결 해제', 'Google 캘린더 연결을 해제할까요?\n이미 Google에 등록된 일정은 그대로 남습니다.', [
        { label: '연결 해제', value: 1, cls: 'danger' },
      ]);
      if (!ok) return;
      const r = await window.api.google.disconnect();
      if (r.ok) S.g = r.data;
      S.gEvents = [];
      S.calendars = [];
      draw();
      renderAll();
    }
    if (e.target.closest('[data-applynow]')) return $('#btnUpdate').click();
    if (e.target.closest('[data-updcheck]')) {
      S.patchReady = (await window.api.patch.state()) || S.patchReady;
      S.update = { ...(S.update || {}), status: 'checking' };
      renderUpdate();
      S.update = await window.api.update.check();
      renderUpdate();
      return;
    }
    if (e.target.closest('[data-export]')) {
      if (await window.api.exportData(S.data)) toast('백업 파일을 저장했습니다.');
    }
    if (e.target.closest('[data-import]')) {
      try {
        const d = await window.api.importData();
        if (!d) return;
        const ok = await choose('가져오기', `일정 ${d.events.length}개, 할 일 ${d.todos.length}개를 불러옵니다.\n현재 데이터는 모두 바뀝니다.`, [
          { label: '불러오기', value: 1, cls: 'danger' },
        ]);
        if (!ok) return;
        // 백업에 있던 전송 허용 여부가 이 PC의 선택을 바꾸지 않도록 한다.
        d.settings = { ...DEFAULT_SETTINGS, ...(d.settings || {}), phoneSummary: st.phoneSummary,
          syncKeywords: st.syncKeywords, aiAttachmentSince: st.aiAttachmentSince };
        const currentAI = aiState();
        d.ai = { ...d.ai, on: currentAI.on, mask: currentAI.mask, since: currentAI.since };
        S.data = d;
        save();
        close();
        renderAll();
        refreshGoogle();
        toast('데이터를 불러왔습니다.');
      } catch (err) {
        toast(`가져오기 실패: ${err.message}`);
      }
    }
  });
  el.addEventListener('click', (e) => {
    if (e.target.closest('[data-close]')) return close();
    const pgb = e.target.closest('[data-page]');
    if (pgb) {
      page = pgb.dataset.page || null;
      draw();
    }
  });
}

/* ───────────── 알림 ───────────── */
function checkAlarms() {
  const now = Date.now();
  const st = settings();
  const since = Math.max(st.lastAlarmCheck || now - 60000, now - 24 * 3600000);
  const today = D.today();
  const from = D.addDays(today, -1);
  const to = D.addDays(today, 8);
  const phone = (title, body, tab) => {
    if (!S.g.connected || !S.g.tasks) return;
    window.api.push.notify({ title, body, tag: `${title}|${body}`, tab }).catch(() => {});
  };
  const notify = (title, body) => {
    try {
      const n = new Notification(title, { body, requireInteraction: true });
      n.onclick = () => window.api.focus();
    } catch {
      /* 무시 */
    }
  };
  const fresh = (at) => now - at < 30 * 60000; // 휴대폰에는 30분 이내 알림만 (PC가 꺼져 있다 켜졌을 때 몰아서 보내지 않게)
  for (const ev of S.data.events) {
    if (ev.alarm === null || ev.alarm === undefined) continue;
    const local = ev.calendarId === 'local';
    if (!local && !st.phoneEvents) continue; // 구글 캘린더 일정은 구글 캘린더 앱 알림 사용(선택 시 휴대폰 앱으로도)
    for (const o of expandEvent(ev, from, to)) {
      const start = D.toDateTime(o.date, ev.allDay ? '00:00' : ev.startTime).getTime();
      const at = start - ev.alarm * 60000;
      if (!(at > since && at <= now)) continue;
      const body = `${D.label(o.date)}${ev.allDay ? '' : ` ${ev.startTime}`}${ev.place ? ` · ${ev.place}` : ''}`;
      if (local) notify(ev.title, body);
      if (fresh(at)) phone(ev.title, body, 'cal');
    }
  }
  for (const t of S.data.todos) {
    const alarm = todoAlarm(t);
    if (t.done || t.deleted || !t.due || alarm === null) continue;
    const at = D.toDateTime(t.due, t.time || '00:00').getTime() - alarm * 60000;
    if (!(at > since && at <= now)) continue;
    const body = `${t.due === D.today() ? '오늘' : D.label(t.due)}${t.time ? ` ${t.time}` : ''}까지`;
    notify(`할 일: ${t.title}`, body);
    if (fresh(at)) phone(`할 일: ${t.title}`, body, 'todo');
  }
  st.lastAlarmCheck = now;
}

/* ───────────── 드래그로 일정 옮기기 ───────────── */
function dateAtPoint(x, y) {
  for (const el of document.elementsFromPoint(x, y)) {
    if (!el.closest('#calBody')) continue;
    const c = el.closest('.dbg, .dhead, .wbg, .wlist, .whead, .wcol');
    if (c) return c.dataset.date || c.dataset.goday || null;
  }
  return null;
}

const drag = { item: null, from: null, over: null };
function markDrop(date) {
  if (drag.over === date) return;
  drag.over = date;
  $$('#calBody .droptarget').forEach((x) => x.classList.remove('droptarget'));
  if (date) $$(`#calBody .dbg[data-date="${date}"], #calBody .wbg[data-date="${date}"]`).forEach((x) => x.classList.add('droptarget'));
}

async function moveItem(it, delta) {
  if (!delta) return;
  if (it.kind === 'todo') {
    it.t.due = D.addDays(it.t.due, delta);
    it.t.touched = true;
    save();
    renderAll();
    toast(`할 일을 ${D.shortLabel(it.t.due)}로 옮겼습니다.`);
    return;
  }
  if (it.kind === 'gevent') {
    const g = it.g;
    const payload = timeRange(D.addDays(g.date, delta), D.addDays(g.endDate, delta), { allDay: g.allDay, startTime: g.startTime, endTime: g.endTime });
    try {
      await gcall('patch', g.calendarId, g.gid, payload); // 반복 일정이면 이 날짜만 옮겨짐
    } catch (e) {
      toast(`옮기지 못했습니다: ${e.message}`);
      return;
    }
    await refreshGoogle();
    toast(`"${g.title}" 일정을 ${D.shortLabel(D.addDays(g.date, delta))}로 옮겼습니다.`);
    return;
  }
  // 이 프로그램의 일정
  const ev = it.ev;
  const occ = it.date;
  const newOcc = D.addDays(occ, delta);
  const repeating = ev.repeat && ev.repeat !== 'none';
  let mode = 'all';
  if (repeating) {
    mode = await choose('반복 일정 옮기기', `"${ev.title}"\n${D.label(occ)} → ${D.label(newOcc)}`, [
      { label: '이 날짜만', value: 'one' },
      { label: '반복 전체', value: 'all' },
    ]);
    if (!mode) return;
  }
  if (mode === 'one') {
    // 이 날짜는 반복에서 빼고, 옮긴 날짜에 단독 일정으로 새로 만듦
    ev.exdates = [...new Set([...(ev.exdates || []), occ])];
    ev.sync = ev.calendarId === 'local' ? 'ok' : 'pending';
    const dur = D.diffDays(it.date, it.endDate);
    const copy = {
      ...JSON.parse(JSON.stringify(ev)),
      id: uid(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
      calType: 'solar',
      date: newOcc,
      endDate: D.addDays(newOcc, dur),
      repeat: 'none',
      exdates: [],
      google: null,
      sync: ev.calendarId === 'local' ? 'ok' : 'pending',
    };
    delete copy.lunar;
    S.data.events.push(copy);
    save();
    renderAll();
    if (ev.calendarId !== 'local') {
      await pushEvent(ev);
      await pushEvent(copy);
      renderAll();
    }
    return;
  }
  ev.date = D.addDays(ev.date, delta);
  ev.endDate = D.addDays(ev.endDate || ev.date, delta);
  if (ev.calType === 'lunar') {
    // 옮긴 날짜 기준으로 음력 월·일을 다시 계산
    const target = repeating ? newOcc : ev.date;
    const l = solarToLunar(target);
    if (l) ev.lunar = { ...ev.lunar, month: l.month, day: l.day, leap: l.leap, baseYear: repeating ? ev.lunar.baseYear : D.parts(target).y };
    if (repeating) {
      const r = lunarToSolar(ev.lunar.baseYear, ev.lunar.month, ev.lunar.day, ev.lunar.leap);
      if (r) ev.date = ev.endDate = r.date;
    }
  }
  ev.exdates = (ev.exdates || []).map((d) => D.addDays(d, delta));
  ev.updatedAt = Date.now();
  ev.sync = ev.calendarId === 'local' ? 'ok' : 'pending';
  save();
  renderAll();
  if (ev.calType === 'lunar' && ev.lunar) toast(`음력 ${ev.lunar.leap ? '윤' : ''}${ev.lunar.month}월 ${ev.lunar.day}일로 바뀌었습니다.`);
  if (ev.calendarId !== 'local') {
    await pushEvent(ev);
    renderAll();
  }
}

/* ───────────── 팀 일정표(엑셀) ───────────── */
async function importTeam() {
  const r = await window.api.team.open();
  if (!r.ok) return toast(`엑셀을 읽지 못했습니다: ${r.error}`);
  if (!r.data) return;
  let parsed;
  try {
    parsed = applyTeamEdits(applyTeamAdds(parseTeamWorkbook(r.data.sheets)));
  } catch (e) {
    return toast(e.message);
  }
  const names = [...new Set(parsed.flatMap((p) => p.people.map((x) => x.name)))];
  let me = settings().teamMe;
  if (!names.includes(me)) {
    me = await choose('내 이름 선택', '일정표에서 본인 이름을 골라 주세요.', names.map((n) => ({ label: n, value: n })));
    if (!me) return;
    settings().teamMe = me;
  }
  // 팀원 일정은 이 PC에만 보관 (오른쪽 클릭으로 보기)
  S.data.team = { fileName: r.data.fileName, importedAt: Date.now(), parsed };
  save();
  uploadTeamForPhone(true);
  previewTeamImport(parsed, me);
}

/** 팀 일정표를 휴대폰 앱에서 볼 수 있게 구글 드라이브의 앱 전용 숨김 공간에 올림 (캘린더·Tasks에는 올리지 않음) */
async function uploadTeamForPhone(manual = false, quiet = false) {
  const t = S.data.team;
  if (!t) return;
  const fail = (msg) => {
    t.phone = { ok: false, at: Date.now(), error: msg };
    t.uploadedAt = null;
    save();
    if (!quiet) toast(`팀 일정을 휴대폰으로 보내지 못했습니다: ${msg}`);
    renderPhoneShare();
  };
  if (!S.g.connected) return fail('Google에 연결되어 있지 않습니다. 설정에서 Google을 연결해 주세요.');
  if (!S.g.drive)
    return fail('드라이브 권한이 없습니다. 설정 → "드라이브 권한 추가 (다시 연결)"을 누르고 모든 항목을 허용해 주세요.');
  const names = [];
  const entries = [];
  const dd = (d) => d.replace(/-/g, '');
  for (const p of t.parsed) {
    for (const person of p.people) {
      let ni = names.indexOf(person.name);
      if (ni < 0) ni = names.push(person.name) - 1;
      for (const e of person.entries) entries.push([ni, e.work ? `${e.text} ${e.work}` : e.text, dd(e.start), dd(e.end), e.lead ? 1 : 0]);
    }
  }
  const blob = JSON.stringify({
    v: 1,
    me: settings().teamMe,
    file: t.fileName,
    asOf: t.parsed.map((p) => p.asOf).filter(Boolean)[0] || null,
    from: t.parsed.reduce((a, p) => (!a || p.from < a ? p.from : a), null),
    to: t.parsed.reduce((a, p) => (!a || p.to > a ? p.to : a), null),
    names,
    e: entries,
  });
  const r = await window.api.drive.save('team-schedule.json', blob);
  if (!r.ok) return fail(r.error);
  t.uploadedAt = Date.now();
  t.phone = { ok: true, at: t.uploadedAt };
  save();
  if (manual) toast('팀 일정을 휴대폰으로 보냈습니다. 휴대폰 앱에서 새로고침하세요.');
  renderPhoneShare();
}

/** 설정 화면의 "휴대폰으로 팀 일정 보내기" 상태 줄 */
function phoneShareText() {
  const t = S.data.team;
  if (!t) return { cls: 'muted', text: '가져온 팀 일정표가 없습니다.' };
  const p = t.phone;
  const when = (x) => new Date(x).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  if (p?.ok || (t.uploadedAt && !p)) return { cls: 'muted', text: `보냄: ${when(p?.at || t.uploadedAt)} (${t.fileName || '팀 일정표'})` };
  if (p && !p.ok) return { cls: 'err', text: `보내지 못함: ${p.error}` };
  return { cls: 'muted', text: '아직 보내지 않았습니다.' };
}
function renderPhoneShare() {
  const el = document.getElementById('s-teamphone');
  if (!el) return;
  const x = phoneShareText();
  el.className = `small ${x.cls}`;
  el.textContent = x.text;
}

function previewTeamImport(parsed, me) {
  const all = myEngagements(parsed, me);
  const from = parsed.reduce((a, p) => (!a || p.from < a ? p.from : a), null);
  const to = parsed.reduce((a, p) => (!a || p.to > a ? p.to : a), null);
  let cutoff = settings().teamCutoff && settings().teamCutoff >= from && settings().teamCutoff <= to ? settings().teamCutoff : to;
  const label = { new: '새 일정', changed: '변경', removed: '일정표에서 빠짐', same: '변경 없음', exists: '이미 있음' };
  const color = { new: 'var(--accent)', changed: '#B26B00', removed: 'var(--sun)', same: 'var(--faint)', exists: 'var(--faint)' };
  const fmt = (a, b) => (a === b ? D.shortLabel(a) : `${D.shortLabel(a)} ~ ${D.shortLabel(b)}`);
  let rows = [];

  // 반영 기한 이후는 제외 (기한을 넘는 일정은 기한까지만)
  const build = () => {
    const mine = all
      .filter((m) => m.start <= cutoff)
      .map((m) => (m.end > cutoff ? { ...m, end: cutoff, cut: true } : m));
    const existing = S.data.events.filter((e) => e.team);
    const used = new Set();
    const localIdSet = new Set(S.data.events.map((e) => e.id));
    rows = [];
    for (const m of mine) {
      const ex = existing.find((e) => !used.has(e) && sameClient(e.team.client, m.client) && e.date <= m.end && m.start <= e.endDate);
      if (ex) {
        used.add(ex);
        const same = ex.date === m.start && ex.endDate === m.end && JSON.stringify(ex.people || []) === JSON.stringify(m.people);
        rows.push({ kind: same ? 'same' : 'changed', m, ex });
      } else {
        // 팀 일정표로 넣은 게 아니어도, 직접 넣은 같은 회사 일정(이 앱·구글 캘린더·휴대폰)이 기간이 겹치면 이미 있는 것으로 봄
        const other =
          S.data.events.find((e) => !e.team && !e.deleted && e.date <= m.end && m.start <= (e.endDate || e.date) && sameClient(m.client, e.title)) ||
          (S.g.connected ? S.gEvents.find((g) => !g.holidayCal && !(g.appId && localIdSet.has(g.appId)) && g.date <= m.end && m.start <= (g.endDate || g.date) && sameClient(m.client, g.title)) : null);
        rows.push(other ? { kind: 'exists', m, other } : { kind: 'new', m });
      }
    }
    for (const e of existing) {
      if (!used.has(e) && e.date >= from && e.date <= cutoff) rows.push({ kind: 'removed', ex: e });
    }
    rows.sort((a, b) => (a.m?.start || a.ex.date).localeCompare(b.m?.start || b.ex.date));
    return mine.length;
  };

  const cals = [['local', '이 PC에만 저장'], ...writableCalendars().map((c) => [c.id, `Google · ${c.summary}${c.primary ? ' (기본)' : ''}`])];
  const calId = defaultCalendarId();
  const { el, close } = openModal(
    `<div class="mhead"><h1>팀 일정표 가져오기 — ${h(me)}</h1><button type="button" class="btn ghost icon" data-close aria-label="닫기">✕</button></div>
     <div class="mbody">
       <div class="small">${h(parsed.map((p) => `${p.title || p.sheet}${p.asOf ? ` (${D.shortLabel(p.asOf)} 현재)` : ''}`).join(', '))} · 일정표 기간 ${h(fmt(from, to))}</div>
       <div class="grid2">
         <div class="fld"><label class="lbl" for="ti-cut">반영 기한 (이 날짜까지만 반영)</label><input type="date" class="inp" id="ti-cut" value="${cutoff}" min="${from}" max="${to}"></div>
         <div class="fld"><label class="lbl" for="ti-cal">등록할 캘린더</label><select class="inp" id="ti-cal">${cals
           .map(([v, t]) => `<option value="${h(v)}" ${v === calId ? 'selected' : ''}>${h(t)}</option>`)
           .join('')}</select></div>
       </div>
       <div class="note">내가 참여하는 일정만 등록됩니다. 참여 인원은 같은 기간에 같은 회사 일정이 있는 팀원, 인차지(*)는 메모에 적습니다. 반영 기한 이후의 일정은 등록·변경·삭제하지 않습니다. 다른 팀원 일정은 캘린더에 등록하지 않고 이 PC에만 보관합니다.</div>
       <div class="small" id="ti-sum"></div>
       <div id="ti-list" style="display:flex;flex-direction:column;border:1px solid var(--line);border-radius:8px;max-height:42vh;overflow:auto"></div>
     </div>
     <div class="mfoot"><div class="spacer"></div><button type="button" class="btn" data-close>취소</button><button type="button" class="btn primary" data-apply>적용</button></div>`,
    { cls: 'wide' }
  );
  const drawList = () => {
    const n = build();
    const counts = { new: 0, changed: 0, removed: 0, same: 0, exists: 0 };
    rows.forEach((x) => counts[x.kind]++);
    $('#ti-sum', el).textContent = `${D.shortLabel(cutoff)}까지 내 일정 ${n}건 — 새 일정 ${counts.new} · 변경 ${counts.changed} · 빠짐 ${counts.removed} · 변경 없음 ${counts.same}${counts.exists ? ` · 이미 있음 ${counts.exists}` : ''}`;
    $('#ti-list', el).innerHTML =
      rows
        .map(
          (x, i) => `<label class="row gap10" style="padding:8px 12px;border-bottom:1px solid #E4EBED;align-items:flex-start;${x.kind === 'same' || x.kind === 'exists' ? 'opacity:.6' : ''}">
            <input type="checkbox" data-ti="${i}" ${x.kind === 'same' ? 'disabled' : x.kind === 'exists' ? '' : 'checked'} style="margin-top:3px;width:16px;height:16px;accent-color:var(--accent)">
            <span class="grow" style="display:flex;flex-direction:column;gap:2px">
              <span><b style="color:${color[x.kind]};font-size:12px;margin-right:6px">${label[x.kind]}</b>${h(x.m ? x.m.title : x.ex.title)}</span>
              <span class="xs muted">${
                x.m
                  ? `${fmt(x.m.start, x.m.end)}${x.m.cut ? ' (반영 기한까지만)' : ''}${
                      x.kind === 'changed' && (x.ex.date !== x.m.start || x.ex.endDate !== x.m.end) ? ` (기존 ${fmt(x.ex.date, x.ex.endDate)})` : ''
                    } · 참여: ${h(x.m.people.join(', ') || '없음')}${x.m.leader ? ` · 인차지: ${h(x.m.leader)}` : ''}${
                      x.kind === 'exists' ? ` · 캘린더에 "${h(x.other.title)}" (${fmt(x.other.date, x.other.endDate || x.other.date)}) 있음 — 체크하면 따로 하나 더 등록` : ''
                    }`
                  : `${fmt(x.ex.date, x.ex.endDate)} · 체크하면 캘린더에서 삭제`
              }</span>
            </span></label>`
        )
        .join('') || '<div class="empty">반영할 일정이 없습니다.</div>';
  };
  drawList();
  el.addEventListener('change', (e) => {
    if (e.target.id !== 'ti-cut') return;
    const v = e.target.value;
    cutoff = v && v >= from ? (v > to ? to : v) : from;
    drawList();
  });
  el.addEventListener('click', async (e) => {
    if (e.target.closest('[data-close]')) return close();
    if (!e.target.closest('[data-apply]')) return;
    const cal = $('#ti-cal', el).value;
    const picked = $$('[data-ti]', el).filter((c) => c.checked).map((c) => rows[+c.dataset.ti]);
    settings().teamCutoff = cutoff;
    close();
    await applyTeamImport(picked, cal);
  });
}

function teamMemo(m) {
  return [m.leader ? `인차지: ${m.leader}` : '', `팀 일정표${m.asOf ? `(${D.shortLabel(m.asOf)} 현재)` : ''}에서 가져옴`].filter(Boolean).join('\n');
}

async function applyTeamImport(picked, calendarId) {
  const touched = [];
  for (const x of picked) {
    if (x.kind === 'removed') {
      S.data.events = S.data.events.filter((e) => e !== x.ex);
      if (x.ex.calendarId !== 'local') {
        const ids = remoteIds(x.ex);
        if (S.g.connected) await deleteRemote(x.ex.calendarId, ids);
        else ids.forEach((id) => settings().pendingDeletes.push({ calendarId: x.ex.calendarId, id }));
      }
      continue;
    }
    const m = x.m;
    if (x.kind === 'changed') {
      const ev = x.ex;
      ev.date = m.start;
      ev.endDate = m.end;
      ev.people = m.people;
      ev.memo = teamMemo(m);
      ev.team = { client: m.client, key: m.key, asOf: m.asOf };
      ev.updatedAt = Date.now();
      ev.sync = ev.calendarId === 'local' ? 'ok' : 'pending';
      touched.push(ev);
      continue;
    }
    const sim = findSimilar(m.title);
    const ev = {
      id: uid(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
      title: m.title,
      calType: 'solar',
      date: m.start,
      endDate: m.end,
      allDay: true,
      startTime: null,
      endTime: null,
      repeat: 'none',
      alarm: null,
      place: sim?.place || '',
      people: m.people,
      memo: teamMemo(m),
      exdates: [],
      calendarId,
      sync: calendarId === 'local' ? 'ok' : 'pending',
      team: { client: m.client, key: m.key, asOf: m.asOf },
    };
    remember(ev.title, ev.place, ev.people);
    S.data.events.push(ev);
    touched.push(ev);
  }
  save();
  renderAll();
  for (const ev of touched) if (ev.calendarId !== 'local') await pushEvent(ev);
  renderAll();
  toast(`팀 일정표를 반영했습니다. (${picked.length}건)`);
}

/** 오른쪽 클릭 메뉴 */
function openContextMenu(x, y, date) {
  $('#ctxMenu')?.remove();
  const m = document.createElement('div');
  m.id = 'ctxMenu';
  m.className = 'ctxmenu';
  m.innerHTML = `
    ${date ? `<button type="button" data-cm="team">팀원 일정 보기 (${h(D.shortLabel(date))})</button>` : ''}
    ${date ? `<button type="button" data-cm="new">새 일정</button>` : ''}
    <div class="sep"></div>
    <button type="button" data-cm="import">팀 일정표 가져오기…</button>`;
  document.body.appendChild(m);
  const r = m.getBoundingClientRect();
  m.style.left = `${Math.min(x, innerWidth - r.width - 8)}px`;
  m.style.top = `${Math.min(y, innerHeight - r.height - 8)}px`;
  const off = (e) => {
    if (e.type === 'keydown' && e.key !== 'Escape') return;
    if (e.type === 'mousedown' && m.contains(e.target)) return;
    m.remove();
    document.removeEventListener('mousedown', off, true);
    document.removeEventListener('keydown', off, true);
  };
  setTimeout(() => {
    document.addEventListener('mousedown', off, true);
    document.addEventListener('keydown', off, true);
  });
  m.addEventListener('click', (e) => {
    const b = e.target.closest('[data-cm]');
    if (!b) return;
    m.remove();
    if (b.dataset.cm === 'team') openTeamView(date);
    else if (b.dataset.cm === 'new') openEventDialog({ date });
    else importTeam();
  });
}

/** 팀원 일정 보기: 선택한 날짜가 있는 주 */
/** 팀원 일정 표 (한 주) — 팀 일정 탭과 창에서 함께 씀 */
function teamTableHtml(cur, selDate) {
  const team = S.data.team?.parsed;
  const me = settings().teamMe;
  const ws = D.addDays(cur, -((D.dow(cur) + 6) % 7)); // 월요일 시작
  const days = Array.from({ length: 7 }, (_, i) => D.addDays(ws, i));
  // 엑셀 팀 일정표 순서 그대로 (나는 강조), 같은 일정은 기간만큼 한 막대로 이어서 표시
  const names = [...new Set(team.flatMap((p) => p.people.map((x) => x.name)))];
  const we = days[6];
  const today = D.today();
  const cls = (d) => `${d === selDate ? 'sel' : ''} ${d === today ? 'today' : ''} ${D.dow(d) === 0 || D.dow(d) === 6 ? 'we' : ''}`;
  const rowHtml = (name) => {
    const segs = [];
    for (const [pi, p] of team.entries()) {
      const person = p.people.find((x) => x.name === name);
      if (!person) continue;
      for (const [ei, it] of person.entries.entries()) {
        if (it.end < ws || it.start > we) continue;
        const a = it.start < ws ? ws : it.start;
        const b = it.end > we ? we : it.end;
        segs.push({ it, pi, ei, a, b, i: D.diffDays(ws, a), n: D.diffDays(a, b) + 1, cont: it.start < ws, more: it.end > we });
      }
    }
    segs.sort((x, y) => x.i - y.i || y.n - x.n);
    let html = '';
    let i = 0;
    const chip = (g) =>
      `<button type="button" class="tchip${g.it.lead ? ' lead' : ''}${g.it.added ? ' added' : ''}${g.cont ? ' cont' : ''}${g.more ? ' more' : ''}${g.it.orig ? ' edited' : ''}" data-tedit="${g.pi}|${h(name)}|${g.ei}" title="${h(g.it.text)}${g.it.work ? ` · ${h(g.it.work)}` : ''} ${h(D.shortLabel(g.it.start))} ~ ${h(D.shortLabel(g.it.end))}${g.it.lead ? ' · 인차지' : ''}${g.it.added ? ' · 일정 탭에서 추가됨' : ''} — 눌러서 회사 이름·업무 내용 수정">${h(g.it.text)}${g.it.orig ? '<i class="ed">✎</i>' : ''}${g.it.work ? `<small>${h(g.it.work)}</small>` : ''}</button>`;
    for (let k = 0; k < segs.length; k++) {
      const g = segs[k];
      if (g.i < i) continue; // 겹치는 일정은 앞 칸에 함께 표시됨
      while (i < g.i) html += `<td class="${cls(days[i++])}"></td>`;
      const stack = segs.filter((o) => o !== g && o.i >= g.i && o.i < g.i + g.n);
      html += `<td colspan="${g.n}" class="span ${g.n === 1 ? cls(days[g.i]) : ''}">${chip(g)}${stack.map(chip).join('')}</td>`;
      i = g.i + g.n;
    }
    while (i < 7) html += `<td class="${cls(days[i++])}"></td>`;
    return `<tr class="${name === me ? 'tv-me' : ''}"><th>${h(name)}${name === me ? ' <small class="tv-metag">나</small>' : ''}</th>${html}</tr>`;
  };
  const inRange = team.some((p) => days.some((d) => d >= p.from && d <= p.to));
  return `${inRange ? '' : '<div class="warn">이 주는 가져온 팀 일정표의 기간 밖입니다.</div>'}
      <div style="overflow:auto">
      <table class="tview">
        <colgroup><col style="width:84px">${days.map(() => '<col>').join('')}</colgroup>
        <thead><tr><th></th>${days.map((d) => `<th class="${cls(d)}">${D.parts(d).m}/${D.parts(d).d} (${D.DOW_KO[D.dow(d)]})</th>`).join('')}</tr></thead>
        <tbody>${names.map(rowHtml).join('')}</tbody>
      </table></div>
      <div class="note">일정을 누르면 회사 이름·업무 내용을 고칠 수 있습니다 · ${h(S.data.team.fileName)} 기준 · 이 PC(와 내 휴대폰 앱)에만 보관되며 캘린더에는 등록하지 않습니다.</div>`;
}
const weekTitle = (cur) => {
  const ws = D.addDays(cur, -((D.dow(cur) + 6) % 7));
  const thu = D.parts(D.addDays(ws, 3));
  const a = D.parts(ws);
  const b = D.parts(D.addDays(ws, 6));
  return `${thu.m}월 ${Math.ceil(thu.d / 7)}주 <small>${a.m}/${a.d} ~ ${b.m}/${b.d}</small>`;
};
/** 위쪽 '팀 일정' 탭 */
function renderTeamTab() {
  const v = $('#teamView');
  if (!S.data.team?.parsed) {
    v.innerHTML = `<div class="tv-wrap"><div class="tv-empty">아직 팀 일정표가 없습니다.<br><button type="button" class="btn primary" data-tvimport>팀 일정표 엑셀 가져오기</button></div></div>`;
    return;
  }
  S.teamCur ||= D.today();
  v.innerHTML = `<div class="tv-wrap"><div class="tv-head">
      <button type="button" class="btn sq" data-tw="-7" aria-label="이전 주">‹</button>
      <button type="button" class="tv-title" data-tw="0" title="눌러서 이번 주로">${weekTitle(S.teamCur)}</button>
      <button type="button" class="btn sq" data-tw="7" aria-label="다음 주">›</button>
      <span class="spacer"></span>
      <button type="button" class="btn" data-tvimport>팀 일정표 다시 가져오기</button>
    </div>${teamTableHtml(S.teamCur, D.today())}</div>`;
}
function bindTeamTab() {
  $('#teamView').addEventListener('click', (e) => {
    const w = e.target.closest('[data-tw]');
    if (w) {
      S.teamCur = +w.dataset.tw === 0 ? D.today() : D.addDays(S.teamCur || D.today(), +w.dataset.tw);
      return renderTeamTab();
    }
    if (e.target.closest('[data-tvimport]')) return importTeam();
    const te = e.target.closest('[data-tedit]');
    if (te) {
      const [pi, name, ei] = te.dataset.tedit.split('|');
      return editTeamEntry(+pi, name, +ei, renderTeamTab);
    }
  });
}
/* ───────────── 감사시간 탭 (엑셀 AuditHour 11~34행) ───────────── */
// 회사 시스템에서 받은 투입시간 / 담당이사 / 계약목록 엑셀을 올리면, 내가 고른 프로젝트 코드만 계산해서 보여 준다.
// 자료는 이 PC에만 보관 (구글 드라이브·휴대폰으로 보내지 않음)
const AU_KIND = { contracts: '계약목록', hours: '투입시간', partner: '담당이사' };
const auData = () => (S.data.audit ||= { projects: [] });
const auN0 = (v) => (Number.isFinite(v) ? Math.round(v).toLocaleString('ko-KR') : '');
const auN1 = (v) => (Number.isFinite(v) ? (Math.round(v * 10) / 10).toLocaleString('ko-KR') : '');
const auPct = (v) => (Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : '');
const auNumIn = (i, f, v, ph = '') => `<input class="inp au-num ${['days', 'people', 'hpd'].includes(f) ? 'sm' : ''}" type="number" step="any" data-auf="${i}|${f}" value="${v ?? ''}" placeholder="${h(ph)}">`;
function renderAuditTab() {
  const v = $('#auditView');
  const A = auData();
  const src = A.src || {};
  // 자료별 ERP 메뉴 (한 줄). 올린 날짜·건수는 마우스를 올리면 보임
  const AU_MENU = { contracts: 'ERP > 계약관리 > 계약내용 조회', hours: 'ERP > 업무시간관리 > 감사업무시간집계표', partner: 'ERP > 업무시간관리 > 회계사별 업무시간 조회' };
  const md = (at) => new Date(at).toLocaleDateString('ko-KR', { month: 'numeric', day: 'numeric' });
  const chips = Object.entries(AU_KIND)
    .map(([k, label]) => {
      let state = src[k] ? 'ok' : '';
      let tip = src[k] ? `${auN0(src[k].count)}건 · ${new Date(src[k].at).toLocaleString('ko-KR')} 붙여넣음` : '아직 붙여넣지 않음';
      if (k === 'partner' && A.partnerSrc && Object.keys(A.partnerSrc).length) {
        const need = new Set(A.projects.map((p) => A.contracts?.[p.code]?.partner).filter(Boolean));
        const names = [...new Set([...need, ...Object.keys(A.partnerSrc)])];
        const miss = names.filter((nm) => !A.partnerSrc[nm]);
        state = miss.length ? 'miss' : 'ok';
        tip = names.map((nm) => `${nm}: ${A.partnerSrc[nm] ? `${md(A.partnerSrc[nm].at)} (${auN0(A.partnerSrc[nm].count)}건)` : '없음'}`).join('\n');
      }
      return `<span class="au-src ${state}" title="${h(tip)}"><b>${label}</b> : ${h(AU_MENU[k])}</span>`;
    })
    .join('');
  const rows = A.projects.map((p) => computeAuditRow(p, A));
  const head = `<div class="tv-head au-head"><span class="tv-title" style="cursor:default">감사시간</span><span class="au-srcs">${chips}</span><span class="spacer"></span>
      <button type="button" class="btn primary" data-aupaste title="회사 시스템 화면이나 엑셀에서 전체 선택(Ctrl+A) → 복사(Ctrl+C) 후 여기서 Ctrl+V">붙여넣기 (Ctrl+V)</button><button type="button" class="btn" data-auimport>엑셀 파일로</button><button type="button" class="btn" data-auexport title="고른 프로젝트로 업무시간 입력 요청표(AuditHour 3~9행 모양)를 엑셀로 저장">엑셀로 내보내기</button></div>
    <div class="au-add"><input class="inp" id="auQ" placeholder="프로젝트 코드나 회사명으로 추가" autocomplete="off"><button type="button" class="btn" data-auadd>추가</button><div class="au-sug" id="auSug" hidden></div></div>`;
  if (!A.projects.length) {
    v.innerHTML = `<div class="tv-wrap">${head}<div class="tv-empty">회사 시스템의 <b>투입시간 · 담당이사 · 계약목록</b> 화면(또는 내려받은 엑셀)에서<br><b>Ctrl+A → Ctrl+C</b> 한 뒤, 이 탭에서 <b>Ctrl+V</b> 하세요. 셋 다 같은 방법으로 넣으면 됩니다.<br>그다음 보고 싶은 프로젝트 코드를 위 칸에서 추가하세요.<br><span class="muted small">머리글(계약번호 등)까지 함께 복사해야 어떤 자료인지 알아봅니다. 예전 AuditHour 시트를 복사해 붙이면 프로젝트 목록도 가져옵니다.</span></div></div>`;
    return;
  }
  const sum = { days: 0, ic: 0, icd: 0, total: 0, std: 0, used: 0, need: 0 };
  const t1 = rows
    .map((r, i) => {
      const p = A.projects[i];
      sum.days += r.days;
      sum.ic += r.inCharge;
      sum.icd += r.inChargeDays;
      sum.total += r.total;
      sum.std += r.std;
      sum.used += r.used;
      sum.need += r.need;
      return `<tr>
      <td class="c st0">${i + 1}</td>
      <td class="st1"><b>${h(r.code)}</b>${r.missing.length ? `<div class="au-warn">${h(r.missing.join(', '))}에 없음</div>` : ''}</td>
      <td class="au-co st2">${h(r.co)}</td><td>${h(r.kind)}</td><td>${h(r.partner)}</td>
      <td class="n">${auNumIn(i, 'std', p.std, r.stdFromData ? auN0(r.std) : '')}</td>
      <td class="n">${auN0(r.used)}</td><td class="n">${auN0(r.need)}</td>
      <td class="n ${r.ratio >= 1 ? 'au-hi' : ''}">${auPct(r.ratio)}</td>
      <td class="n">${auN1(p.pHrs != null ? p.pHrs : r.partnerHrs)}</td>
      <td class="n ${p.pHrs == null && r.partnerRatio < 0.05 ? 'au-lo' : ''}">${auPct(p.pHrs != null ? (r.used ? p.pHrs / r.used : 0) : r.partnerRatio)}</td>
      <td class="n au-pl g0">${auNumIn(i, 'days', p.days, '0')}</td><td class="n au-pl">${auNumIn(i, 'people', p.people, '0')}</td><td class="n au-pl">${auNumIn(i, 'hpd', p.hpd, '13')}</td>
      <td class="n au-pl">${auN1(r.total)}</td><td class="n au-pl">${auN1(r.inCharge)}</td><td class="n au-pl">${auN1(r.inChargeDays)}</td>
      <td class="c"><button type="button" class="btn ghost icon" data-audel="${i}" aria-label="삭제" title="목록에서 빼기">✕</button></td></tr>`;
    })
    .join('');
  const procs = (A.procs?.length ? A.procs : AUDIT_PROCS).join('\n');
  v.innerHTML = `<div class="tv-wrap">${head}
    <div class="au-scroll"><table class="au-t"><thead>
      <tr class="grp"><th colspan="11">프로젝트</th><th colspan="6" class="au-pl g0">투입 계획</th><th></th></tr>
      <tr><th class="st0">순번</th><th class="st1">프로젝트코드</th><th class="st2">회사명</th><th>계약종류</th><th>담당이사</th><th>표준<br>감사시간</th><th>입력<br>시간</th><th>필요<br>시간</th><th>비율</th><th>담당이사<br>투입시간</th><th>투입시간<br>비율</th>
      <th class="au-pl g0">투입일수</th><th class="au-pl">투입인원</th><th class="au-pl">투입시간</th><th class="au-pl">총<br>투입시간</th><th class="au-pl">인차지<br>투입시간</th><th class="au-pl">인차지<br>투입일수</th><th></th></tr></thead>
      <tbody>${t1}<tr class="sum"><td colspan="5">합계</td><td class="n">${auN0(sum.std)}</td><td class="n">${auN0(sum.used)}</td><td class="n">${auN0(sum.need)}</td><td class="n ${sum.std && sum.used / sum.std >= 1 ? 'au-hi' : ''}">${sum.std ? auPct(sum.used / sum.std) : ''}</td><td colspan="2"></td><td class="n g0">${auN1(sum.days)}</td><td></td><td></td><td class="n">${auN1(sum.total)}</td><td class="n">${auN1(sum.ic)}</td><td class="n">${auN1(sum.icd)}</td><td></td></tr></tbody></table></div>
    <details class="au-more"><summary>담당이사 투입시간에 넣을 감사절차 (한 줄에 하나)</summary><textarea class="inp" id="auProcs" rows="3">${h(procs)}</textarea></details>
    <div class="muted small">표준감사시간은 직접 고칠 수 있어요 (비우면 자료 값). 담당이사 투입시간은 자료에서 자동 계산됩니다. 올린 자료는 이 PC에만 저장됩니다.</div></div>`;  // 왼쪽 세 칸(순번·코드·회사명)은 옆으로 넘겨도 고정
  const w0 = v.querySelector('th.st0')?.offsetWidth || 0;
  const w1 = v.querySelector('th.st1')?.offsetWidth || 0;
  v.querySelectorAll('.st1').forEach((e) => (e.style.left = `${w0}px`));
  v.querySelectorAll('.st2').forEach((e) => (e.style.left = `${w0 + w1}px`));
}
function auSuggest() {
  const q = $('#auQ')?.value || '';
  const box = $('#auSug');
  if (!box) return;
  const have = new Set(auData().projects.map((p) => p.code));
  const list = searchAuditContracts(auData(), q).filter((x) => !have.has(x.code));
  box.hidden = !list.length;
  box.innerHTML = list.map((x) => `<button type="button" data-aupick="${h(x.code)}"><b>${h(x.code)}</b> ${h(x.co)}</button>`).join('');
}
function auAdd(c) {
  c = String(c || '').trim();
  if (!c) return;
  const A = auData();
  if (A.projects.some((p) => p.code === c)) return toast('이미 목록에 있습니다.');
  if (A.contracts && !A.contracts[c] && !(A.hours && A.hours[c])) {
    const m = searchAuditContracts(A, c, 2);
    if (m.length === 1) c = m[0].code;
    else if (!/^\d{2}-\d{4}-\d{2}-\d{4}$/.test(c)) return toast('올린 자료에서 찾지 못했습니다. 프로젝트 코드를 정확히 넣어 주세요.');
  }
  A.projects.push({ code: c, days: 0, people: 0, hpd: 13 });
  save();
  renderAuditTab();
  $('#auQ')?.focus();
}
async function importAudit() {
  const r = await window.api.audit.open();
  if (!r.ok) return toast(`엑셀을 읽지 못했습니다: ${r.error}`);
  if (!r.data) return;
  const A = auData();
  const done = [];
  const bad = [];
  for (const f of r.data) {
    if (f.error) {
      bad.push(`${f.fileName}: ${f.error}`);
      continue;
    }
    let found = false;
    for (const s of f.sheets || []) if (auApplySheet(s, f.fileName, done)) found = true;
    if (!found) bad.push(`${f.fileName}: 투입시간 · 담당이사 · 계약목록 표를 찾지 못했습니다 (머리글 확인)`);
  }
  save();
  renderAuditTab();
  if (bad.length) alertBox('일부 파일을 읽지 못했습니다', bad.join('\n'));
  if (done.length) toast(`업데이트: ${done.join(', ')}`);
}
/** 업무시간 입력 요청표 (엑셀 AuditHour 3~9행 모양): 프로젝트마다 한 열 */
async function exportAudit() {
  const A = auData();
  if (!A.projects.length) return toast('먼저 프로젝트를 추가하세요.');
  const rows = A.projects.map((p) => computeAuditRow(p, A));
  const L = (t) => ({ v: t, s: 1 });
  const col = (i) => {
    let n = i + 1;
    let out = '';
    for (; n > 0; n = Math.floor((n - 1) / 26)) out = String.fromCharCode(65 + ((n - 1) % 26)) + out;
    return out;
  };
  // 1행: 안내 문구, 2~8행: AuditHour 3~9행
  const sheet = [
    [{ v: '회계사님 다음 회사 업무시간 입력 부탁드립니다.', s: 3 }],
    [L('회사명'), ...rows.map((r) => ({ v: r.co, s: 5 }))],
    [L('프로젝트코드'), ...rows.map((r) => ({ v: r.code, s: 5 }))],
    [L('보수'), ...rows.map((r) => ({ v: r.fee, s: 2 }))],
    [L('입력시간'), ...rows.map((r, i) => ({ f: `${col(i + 1)}7-${col(i + 1)}6`, v: r.used, s: 2 }))],
    [L('담당이사 추가입력시간'), ...rows.map(() => ({ v: 0, s: 4 }))],
    [L('총 투입시간'), ...rows.map((r) => ({ v: r.used, s: 2 }))],
    [L('시간당 보수'), ...rows.map((r) => ({ v: Math.round(r.perHour), s: 2 }))],
  ];
  const d = new Date();
  const name = `업무시간요청_${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}.xlsx`;
  const r = await window.api.audit.export({ sheet: '업무시간요청', cols: [22, ...rows.map(() => 24)], rows: sheet }, name);
  if (!r.ok) return toast(`저장하지 못했습니다: ${r.error}`);
  if (r.data) toast('엑셀로 저장했습니다.');
}
/** 표 하나를 알아보고 반영. 반영했으면 true */
function auApplySheet(sheet, from, done) {
  const A = auData();
  const d = detectAuditSheet(sheet);
  if (!d) return false;
  if (d.kind === 'projects') {
    let n = 0;
    for (const p of d.data)
      if (!A.projects.some((x) => x.code === p.code)) {
        A.projects.push({ code: p.code, std: p.std || null, days: p.days ?? 0, people: p.people ?? 0, hpd: p.hpd || 13 });
        n++;
      }
    done.push(n ? `프로젝트 ${n}개 추가` : '새 프로젝트 없음');
  } else if (d.kind === 'partner') {
    // 담당이사는 사람마다 따로 붙여넣음 → 붙인 사람 것만 교체
    const names = Object.keys(d.byName);
    A.partner = mergePartner(A.partner, d.data, names);
    A.partnerSrc ||= {};
    for (const nm of names) A.partnerSrc[nm] = { at: Date.now(), count: d.byName[nm], from };
    (A.src ||= {}).partner = { fileName: from, at: Date.now(), count: Object.values(A.partnerSrc).reduce((t, x) => t + x.count, 0) };
    done.push(`담당이사 ${names.join(', ')} (${auN0(d.count)}건)`);
  } else if (d.kind === 'hours') {
    // 투입시간은 프로젝트 코드별로 누적 업데이트 (이전 붙여넣기 유지, 같은 코드만 갱신)
    A.hours = { ...(A.hours || {}), ...d.data };
    const total = Object.keys(A.hours).length;
    (A.src ||= {}).hours = { fileName: from, at: Date.now(), count: total };
    done.push(`투입시간 ${auN0(d.count)}건 반영 (누적 ${auN0(total)}개 코드)`);
  } else {
    A[d.kind] = d.data;
    (A.src ||= {})[d.kind] = { fileName: from, at: Date.now(), count: d.count };
    done.push(`${AU_KIND[d.kind]} ${auN0(d.count)}건`);
  }
  return true;
}
/** 복사한 표 붙여넣기 (Ctrl+V 또는 버튼) */
function auPasteText(text) {
  if (!String(text || '').trim()) return toast('복사한 내용이 없습니다. 회사 시스템 화면에서 Ctrl+A → Ctrl+C 먼저 하세요.');
  const done = [];
  if (!auApplySheet(parseClipboardTable(text), '붙여넣기', done))
    return alertBox('어떤 자료인지 알아보지 못했습니다', '머리글(맨 윗줄)까지 함께 복사했는지 확인해 주세요.\n\n· 계약목록: 계약번호, 회사명, 감사보수, 담당이사\n· 투입시간: 계약번호, 투입시간\n· 담당이사: 이름, 계약번호, 감사절차');
  save();
  renderAuditTab();
  toast(`업데이트: ${done.join(', ')}`);
}
function alertBox(title, msg) {
  const { el, close } = openModal(`<div class="mhead"><h1>${h(title)}</h1><button type="button" class="btn ghost icon" data-close aria-label="닫기">✕</button></div><div class="mbody" style="padding:14px 18px;white-space:pre-wrap;line-height:1.7">${h(msg)}</div>`);
  el.addEventListener('click', (e) => e.target.closest('[data-close]') && close());
}
function bindAuditTab() {
  const v = $('#auditView');
  v.addEventListener('click', (e) => {
    if (e.target.closest('[data-auimport]')) return importAudit();
    if (e.target.closest('[data-auexport]')) return exportAudit();
    if (e.target.closest('[data-aupaste]')) return window.api.clipText().then((t) => auPasteText(t));
    if (e.target.closest('[data-auadd]')) {
      const first = $('#auSug button');
      return auAdd(first && !$('#auSug').hidden ? first.dataset.aupick : $('#auQ').value);
    }
    const pk = e.target.closest('[data-aupick]');
    if (pk) return auAdd(pk.dataset.aupick);
    const del = e.target.closest('[data-audel]');
    if (del) {
      auData().projects.splice(+del.dataset.audel, 1);
      save();
      return renderAuditTab();
    }
  });
  // 탭 어디서든 Ctrl+V (입력 칸 안에서는 원래대로 글자 붙여넣기)
  document.addEventListener('paste', (e) => {
    if (v.hidden || e.target.closest?.('input, textarea, [contenteditable]')) return;
    e.preventDefault();
    auPasteText(e.clipboardData?.getData('text/plain') || '');
  });
  v.addEventListener('input', (e) => {
    if (e.target.id === 'auQ') auSuggest();
  });
  v.addEventListener('keydown', (e) => {
    if (e.target.id === 'auQ' && e.key === 'Enter') {
      e.preventDefault();
      const first = $('#auSug button');
      auAdd(first && !$('#auSug').hidden ? first.dataset.aupick : e.target.value);
    }
  });
  v.addEventListener('change', (e) => {
    const t = e.target;
    if (t.id === 'auProcs') {
      auData().procs = t.value.split('\n').map((x) => x.trim()).filter(Boolean);
      save();
      return renderAuditTab();
    }
    if (!t.dataset.auf) return;
    const [i, f] = t.dataset.auf.split('|');
    const p = auData().projects[+i];
    if (!p) return;
    const val = t.value.trim();
    if (f === 'std' || f === 'pHrs') p[f] = val === '' ? null : Number(val);
    else p[f] = val === '' ? (f === 'hpd' ? 13 : 0) : Number(val);
    save();
    renderAuditTab();
  });
}

/* ───────────── 연락처 탭 (명함첩 엑셀을 올리면 병합 업데이트 · 검색 · 상세) ─────────────
   이 PC에만 저장. 목록은 한 줄로(길면 …), 셀 텍스트는 범위 지정 복사 가능. */
const CT = { q: '', sel: null };
const contacts = () => (S.data.contacts ||= []);
const ctNorm = (s) => (s == null ? '' : String(s)).trim().toLowerCase().replace(/\s+/g, '');
const ctKey = (c) => ctNorm(c.name) + '|' + ctNorm(c.co);
const CT_FIELDS = ['co', 'name', 'dept', 'title', 'email', 'mobile', 'addr', 'tel', 'fax', 'memo'];

function renderContactsTab() {
  const v = $('#contactsView');
  v.innerHTML = `
    <div class="ct-bar">
      <div class="ct-search">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4-4"/></svg>
        <input id="ctQ" class="ct-q" type="search" placeholder="이름·회사·부서·직함·메일·전화 검색" autocomplete="off">
      </div>
      <span class="ct-cnt" id="ctCnt"></span>
      <div class="ct-last" id="ctLast">${ctLastBox()}</div>
      <button type="button" class="btn" data-ctimport>📥 엑셀 불러오기</button>
    </div>
    ${ctAutoBar()}
    <div class="ct-tablewrap">
      <table class="ct-t">
        <colgroup><col class="c-co"><col class="c-nm"><col class="c-dept"><col class="c-title"><col class="c-em"><col class="c-ph"><col class="c-addr"></colgroup>
        <thead><tr><th>회사</th><th>이름</th><th>부서</th><th>직함</th><th>메일주소</th><th>핸드폰</th><th>근무지 주소</th></tr></thead>
        <tbody id="ctRows"></tbody>
      </table>
    </div>
    <div class="ct-detail" id="ctDetail" hidden></div>`;
  $('#ctQ').value = CT.q;
  ctRenderRows();
  if (CT.sel && contacts().some((c) => c.id === CT.sel)) {
    const keep = CT.sel;
    CT.sel = null;
    ctShowDetail(keep);
  } else {
    CT.sel = null;
  }
}

// 검색창 오른쪽 '마지막 실행' 칸(+ 최근 기록 목록)
function ctLastBox() {
  const c = ctAutoCfg();
  const log = Array.isArray(c.log) ? c.log : [];
  const e = log[0];
  const next = c.on ? '다음 ' + ctWhen(ctNextDue(c.weekday ?? 1, ctHours(c))) : '자동 반영 꺼짐';
  const extra = e ? ctExtraText(e) : '';
  const head = e
    ? `<b>마지막 실행 ${ctWhen(e.at)}</b> · <span class="${e.kind === 'fail' ? 'ct-fail' : ''}">${h(ctResultText(e))}</span>${extra ? ' · ' + h(extra) : ''}`
    : '<b>마지막 실행</b> · 기록 없음';
  const tip = e ? `마지막 실행 ${ctWhen(e.at)} · ${ctResultText(e)}${extra ? ' · ' + extra : ''} · ${next}` : next;
  const list = CT.hist
    ? `<div class="ct-hist"><table><thead><tr><th>실행</th><th>방식</th><th>결과</th></tr></thead><tbody>${
        log.map((x) => {
          const ex = ctExtraText(x);
          return `<tr title="${h(x.file || '')}"><td>${ctWhen(x.at)}</td><td>${x.auto ? '자동' : '수동'}</td><td class="${x.kind === 'fail' ? 'ct-fail' : ''}">${h(ctResultText(x))}${ex ? ' · ' + h(ex) : ''}</td></tr>`;
        }).join('') || '<tr><td colspan="3" class="ct-mut">아직 기록이 없습니다.</td></tr>'
      }</tbody></table></div>`
    : '';
  return `<span class="ct-dot ${e ? e.kind : ''}"></span><span class="ct-ltxt" title="${h(tip)}">${head}<span class="ct-next"> · ${next}</span></span>
    <button type="button" class="btn sm" data-cthist aria-expanded="${CT.hist ? 'true' : 'false'}">최근 기록 ${CT.hist ? '▴' : '▾'}</button>${list}`;
}
const ctRefreshLast = () => {
  const el = $('#ctLast');
  if (el) el.innerHTML = ctLastBox();
};

function ctAutoBar() {
  const c = ctAutoCfg();
  const WD = ['일', '월', '화', '수', '목', '금', '토'];
  const last = c.lastFile ? `최근: ${h(c.lastFile)}` : '최근 반영 없음';
  return `<div class="ct-auto">
    <label class="ct-sw"><input type="checkbox" id="ctAutoOn" ${c.on ? 'checked' : ''}> 자동 반영</label>
    <label class="ct-sw"><input type="checkbox" id="ctSweep" ${c.sweepDownloads !== false ? 'checked' : ''}> 다운로드에서 자동 이동</label>
    <label class="ct-sw"><input type="checkbox" id="ctCleanup" ${c.cleanup !== false ? 'checked' : ''}> 오래된 파일 정리(최신 3개)</label>
    <label class="ct-sw" title="구글 드라이브의 앱 전용 숨김 공간으로만 보냅니다. 끄면 드라이브의 사본을 지웁니다."><input type="checkbox" id="ctPhone" ${c.phone !== false ? 'checked' : ''}> 휴대폰으로 보내기</label>
    <span class="ct-pst${c.phoneErr && c.phone !== false ? ' ct-fail' : ''}" id="ctPhoneSt">${h(ctPhoneText())}</span>
    <span class="ct-amut">매주 ${WD[c.weekday ?? 1]} ${ctHours(c).map((x) => String(x).padStart(2, '0') + ':00').join('·')} · ${h(c.folder || '(폴더 미지정)')} · ${last}</span>
    <button type="button" class="btn sm" data-ctnow>지금 반영</button>
    <button type="button" class="btn sm" data-ctfolder>폴더 변경</button>
  </div>`;
}

function ctRenderRows() {
  const tb = $('#ctRows');
  if (!tb) return;
  const list = contacts();
  // 띄어쓰기로 여러 단어를 치면 각 단어가 어느 항목이든 모두 걸리는 연락처만(회사+이름 함께 검색)
  const terms = CT.q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const hit = (terms.length
    ? list.filter((c) => {
        const fields = ['co', 'name', 'dept', 'title', 'email', 'mobile', 'tel', 'addr'].map((k) => (c[k] || '').toLowerCase());
        return terms.every((t) => fields.some((f) => f.includes(t)));
      })
    : list.slice()
  ).sort((a, b) => {
    const ac = (a.co || '').trim();
    const bc = (b.co || '').trim();
    if (!ac !== !bc) return ac ? -1 : 1; // 회사 빈 값은 맨 아래로
    return ac.localeCompare(bc, 'ko') || (a.name || '').localeCompare(b.name || '', 'ko');
  });
  const reTerms = terms.length ? new RegExp('(' + terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')', 'gi') : null;
  const mk = (s) => {
    const e = h(s || '');
    return reTerms ? e.replace(reTerms, '<mark>$1</mark>') : e;
  };
  tb.innerHTML =
    hit
      .map(
        (c) => `<tr data-cid="${h(c.id)}"${c.id === CT.sel ? ' class="on"' : ''}>
      <td class="ct-cell" title="${h(c.co)}">${mk(c.co)}</td>
      <td class="ct-cell ct-nm" title="${h(c.name)}">${mk(c.name)}</td>
      <td class="ct-cell ct-mut" title="${h(c.dept)}">${mk(c.dept)}</td>
      <td class="ct-cell ct-mut" title="${h(c.title)}">${mk(c.title)}</td>
      <td class="ct-cell ct-em" title="${h(c.email)}">${mk(c.email)}</td>
      <td class="ct-cell" title="${h(c.mobile)}">${mk(c.mobile)}</td>
      <td class="ct-cell ct-mut" title="${h(c.addr)}">${mk(c.addr)}</td>
    </tr>`
      )
      .join('') ||
    `<tr><td colspan="7" class="ct-empty">${list.length ? '검색 결과가 없습니다.' : '연락처가 없습니다. "📥 엑셀 불러오기"로 명함첩 엑셀을 올리세요.'}</td></tr>`;
  const cnt = $('#ctCnt');
  if (cnt) cnt.textContent = terms.length ? `${hit.length} / ${list.length}명` : `${list.length}명`;
}

function ctShowDetail(id) {
  const d = $('#ctDetail');
  if (!d) return;
  if (CT.sel === id) {
    CT.sel = null;
    d.hidden = true;
    ctRenderRows();
    return;
  }
  const c = contacts().find((x) => x.id === id);
  if (!c) {
    CT.sel = null;
    d.hidden = true;
    return;
  }
  CT.sel = id;
  const rowL = (lb, val, cls) => (val ? `<tr><td class="ct-dl">${lb}</td><td class="${cls || ''}">${h(val)}</td></tr>` : '');
  d.innerHTML = `<div class="ct-dhead"><b>${h(c.name)}${c.co ? ' · ' + h(c.co) : ''}</b><button type="button" class="btn ghost icon" data-ctclose aria-label="닫기">✕</button></div>
    <table class="ct-dt">${rowL('부서', c.dept)}${rowL('직함', c.title)}${rowL('메일주소', c.email, 'ct-em')}${rowL('핸드폰', c.mobile)}${rowL('근무지 주소', c.addr)}${rowL('근무처 전화', c.tel)}${rowL('팩스', c.fax)}${rowL('메모', c.memo)}</table>`;
  d.hidden = false;
  ctRenderRows();
}

function ctHeaderMap(row) {
  if (!row) return null;
  const m = {};
  row.forEach((cell, idx) => {
    const t = (cell == null ? '' : String(cell)).replace(/\s+/g, '');
    if (!t) return;
    if (m.email == null && t.includes('메일')) m.email = idx;
    else if (m.addr == null && t.includes('주소')) m.addr = idx;
    else if (m.co == null && t.includes('회사')) m.co = idx;
    else if (m.name == null && (t.includes('이름') || t.includes('성명'))) m.name = idx;
    else if (m.dept == null && (t.includes('부서') || t.includes('팀'))) m.dept = idx;
    else if (m.title == null && (t.includes('직함') || t.includes('직위') || t.includes('직책'))) m.title = idx;
    else if (m.mobile == null && (t.includes('휴대') || t.includes('핸드폰') || t.includes('모바일'))) m.mobile = idx;
    else if (m.fax == null && t.includes('팩스')) m.fax = idx;
    else if (m.tel == null && t.includes('전화')) m.tel = idx;
    else if (m.memo == null && t.includes('메모')) m.memo = idx;
  });
  return m;
}

function ctParseSheet(rows) {
  if (!rows || !rows.length) return [];
  let hi = -1;
  let map = null;
  for (let i = 0; i < Math.min(rows.length, 20); i++) {
    const m = ctHeaderMap(rows[i]);
    if (m && m.name != null && (m.co != null || m.email != null || m.mobile != null)) {
      hi = i;
      map = m;
      break;
    }
  }
  if (hi < 0) return [];
  const get = (row, idx) => (idx == null || row[idx] == null ? '' : String(row[idx]).trim());
  const out = [];
  for (let i = hi + 1; i < rows.length; i++) {
    const row = rows[i];
    if (!row) continue;
    const name = get(row, map.name);
    if (!name) continue;
    out.push({
      co: get(row, map.co),
      name,
      dept: get(row, map.dept),
      title: get(row, map.title),
      email: get(row, map.email),
      mobile: get(row, map.mobile),
      addr: get(row, map.addr),
      tel: get(row, map.tel),
      fax: get(row, map.fax),
      memo: get(row, map.memo),
    });
  }
  return out;
}

// 파싱된 연락처를 병합(같은 사람=이름+회사 갱신, 새 사람 추가)
function mergeContacts(parsed) {
  const list = contacts();
  const byKey = new Map(list.map((c) => [ctKey(c), c]));
  let add = 0;
  let upd = 0;
  for (const p of parsed) {
    const ex = byKey.get(ctKey(p));
    if (ex) {
      for (const f of CT_FIELDS) if (p[f]) ex[f] = p[f];
      upd++;
    } else {
      const c = { id: uid(), ...p };
      list.push(c);
      byKey.set(ctKey(c), c);
      add++;
    }
  }
  list.sort((a, b) => (a.co || '').localeCompare(b.co || '', 'ko') || (a.name || '').localeCompare(b.name || '', 'ko'));
  _ctIdx = null; // 메일 탭 연락처 색인 무효화
  return { add, upd, total: list.length };
}

// 자동 반영 설정
const CT_HOURS = [14, 17]; // 매주 월 오후 2시·5시
const ctAutoCfg = () => {
  const c = ((S.data.settings ||= {}).contactsAuto ||= { on: true, folder: '', weekday: 1, hours: CT_HOURS.slice(), lastRun: 0, lastFile: '', lastMtime: 0 });
  if (!c.schedV3) {
    c.weekday = 1; // 월요일
    c.hours = CT_HOURS.slice(); // 오후 2시·5시
    c.hour = CT_HOURS[0]; // 예전 버전 호환
    c.schedV2 = true;
    c.schedV3 = true;
  }
  return c;
};
const ctHours = (c) => (Array.isArray(c.hours) && c.hours.length ? c.hours : [c.hour ?? 13]);
// 지금 기준 가장 최근에 지난 회차(요일·시각 여러 개 중 가장 늦은 것)
const ctLastDue = (weekday, hours, now = new Date()) => {
  let best = 0;
  for (const hour of [].concat(hours)) {
    const d = new Date(now);
    d.setHours(hour, 0, 0, 0);
    d.setDate(d.getDate() - ((d.getDay() - weekday + 7) % 7));
    if (d.getTime() > now.getTime()) d.setDate(d.getDate() - 7);
    best = Math.max(best, d.getTime());
  }
  return best;
};

// 폴더의 최신 엑셀을 읽어 병합
async function autoImportContacts({ force } = {}) {
  const c = ctAutoCfg();
  if (!c.folder) return { ok: false, msg: '폴더가 지정되지 않았습니다.' };
  const folder = c.folder;
  const downloadsFolder = c.downloadsFolder || '';
  // 반영 도중 폴더 선택이 바뀌어도 처음 확인한 폴더에서만 작업
  let swept = 0;
  if (c.sweepDownloads !== false) {
    try {
      const sr = await window.api.contacts.sweep(downloadsFolder, folder);
      if (!sr?.ok) return { ok: false, msg: sr?.error || '명함 이동을 확인하지 못해 반영과 정리를 중단했습니다.' };
      swept = sr.data.moved.length;
    } catch (e) {
      return { ok: false, msg: e.message || '명함 이동 실패 · 반영과 정리를 중단했습니다.' };
    }
  }
  let r;
  try {
    r = await window.api.contacts.newest(folder);
  } catch (e) {
    return { ok: false, msg: e.message || String(e) };
  }
  if (!r || !r.ok) return { ok: false, msg: r?.error || '폴더를 읽지 못했습니다.' };
  if (c.folder !== folder) return { ok: false, msg: '명함 폴더가 변경되어 반영을 중단했습니다.' };
  const d = r.data;
  const cleanup = async () => {
    if (c.cleanup === false) return 0;
    const cr = await window.api.contacts.cleanup(folder, 3, downloadsFolder);
    if (!cr?.ok) throw new Error('명함 정리 중단 · ' + (cr?.error || '폴더를 확인하세요.'));
    return cr.data.deleted.length;
  };
  if (!d) return { ok: false, msg: '폴더에 엑셀 파일이 없습니다.', swept };
  if (d.noFolder) return { ok: false, msg: '폴더를 찾을 수 없습니다: ' + c.folder, swept };
  if (d.error) return { ok: false, msg: '엑셀 읽기 실패: ' + d.error, swept };
  if (!force && d.fileName === c.lastFile && d.mtime === c.lastMtime) {
    const cleaned = await cleanup();
    return { ok: true, skipped: true, fileName: d.fileName, swept, cleaned };
  }
  const sheet = (d.sheets || []).find((s) => s.rows && s.rows.length) || d.sheets?.[0];
  const parsed = ctParseSheet(sheet?.rows || []);
  if (!parsed.length) return { ok: false, msg: '명함 형식을 인식하지 못했습니다: ' + d.fileName, swept };
  const m = mergeContacts(parsed);
  c.lastFile = d.fileName;
  c.lastMtime = d.mtime;
  save();
  const cleaned = await cleanup();
  if (!$('#contactsView').hidden) renderContactsTab();
  return { ok: true, fileName: d.fileName, swept, cleaned, ...m };
}

// 반영 실행 + 결과 기록(자동·수동 공통)
async function ctRun({ force, auto }) {
  const at = Date.now();
  let res;
  try {
    res = await autoImportContacts({ force });
  } catch (e) {
    res = { ok: false, msg: e.message || String(e) };
  }
  const c = ctAutoCfg();
  c.log = ctPushLog(c.log, ctLogEntry(res, { auto, at }));
  save();
  ctRefreshLast();
  if (res.ok && !res.skipped) ctPhoneSync();
  return res;
}

/* ───── 휴대폰 앱으로 연락처 보내기: 구글 드라이브 앱 전용 숨김 공간(appDataFolder)의 contacts.json ─────
   내용이 바뀌었을 때만 올림(해시 비교). 15분 확인 때도 불러 PC에서 고친 내용까지 따라가게 함. */
let _ctPhoneBusy = false;
function ctPhoneText() {
  const c = ctAutoCfg();
  if (c.phone === false) return '';
  if (c.phoneErr) return `보내지 못함: ${c.phoneErr}`;
  if (c.phoneAt) return `보냄 ${ctWhen(c.phoneAt)} · ${c.phoneN || 0}명`;
  return '아직 보내지 않음';
}
const ctPhoneRefresh = () => {
  const el = document.getElementById('ctPhoneSt');
  if (!el) return;
  el.textContent = ctPhoneText();
  el.classList.toggle('ct-fail', !!ctAutoCfg().phoneErr);
};
async function ctPhoneSync({ force = false, manual = false } = {}) {
  const c = ctAutoCfg();
  if (c.phone === false || _ctPhoneBusy) return;
  const fail = (msg) => {
    c.phoneErr = msg;
    save();
    ctPhoneRefresh();
    if (manual) toast('연락처를 휴대폰으로 보내지 못했습니다: ' + msg);
  };
  if (!S.g?.connected) return fail('Google에 연결되어 있지 않습니다.');
  if (!S.g.drive) return fail('드라이브 권한이 없습니다. 설정 → "드라이브 권한 추가 (다시 연결)"을 눌러 주세요.');
  const pack = packContacts(contacts());
  const body = JSON.stringify(pack.c);
  const hash = hashText(body);
  if (!force && c.phoneHash === hash && !c.phoneErr) return;
  _ctPhoneBusy = true;
  try {
    const r = await window.api.drive.save(CT_PHONE_FILE, JSON.stringify({ ...pack, asOf: nowLocal() }));
    if (!r?.ok) return fail(r?.error || '알 수 없는 오류');
    c.phoneHash = hash;
    c.phoneAt = Date.now();
    c.phoneN = pack.c.length;
    c.phoneErr = '';
    c.phoneDelPending = false;
    save();
    ctPhoneRefresh();
    if (manual) toast(`연락처 ${pack.c.length}명을 휴대폰으로 보냈습니다. 휴대폰 앱에서 새로고침하세요.`);
  } catch (e) {
    fail(e.message || String(e));
  } finally {
    _ctPhoneBusy = false;
  }
}
// 끄면 드라이브의 사본을 지움(휴대폰 앱도 다음 새로고침 때 지움)
async function ctPhoneOff() {
  const c = ctAutoCfg();
  c.phoneHash = '';
  c.phoneAt = 0;
  c.phoneErr = '';
  save();
  ctPhoneRefresh();
  if (!S.g?.connected || !S.g.drive) {
    c.phoneDelPending = true;
    save();
    return toast('휴대폰으로 보내기를 껐습니다. (Google 미연결이라 드라이브 사본은 연결되면 지웁니다)');
  }
  try {
    const r = await window.api.drive.delete(CT_PHONE_FILE);
    if (!r?.ok) throw new Error(r?.error || '알 수 없는 오류');
    toast('휴대폰으로 보내기를 껐습니다. 드라이브의 연락처 사본을 지웠습니다.');
  } catch (e) {
    c.phoneDelPending = true;
    save();
    toast('휴대폰으로 보내기를 껐지만 드라이브 사본을 지우지 못했습니다: ' + (e.message || e));
  }
}

// 스케줄 확인: 매주 지정 요일·시각이 지났고 아직 반영 안 했으면 자동 실행
function ctAutoTick() {
  const c = ctAutoCfg();
  if (c.phone === false && c.phoneDelPending && S.g?.connected && S.g.drive)
    window.api.drive.delete(CT_PHONE_FILE).then((r) => {
      if (r?.ok) {
        c.phoneDelPending = false;
        save();
      }
    }).catch(() => {});
  ctPhoneSync(); // 바뀐 내용이 있을 때만 올림
  if (!c.on || !c.folder) return;
  const due = ctLastDue(c.weekday ?? 1, ctHours(c));
  if ((c.lastRun || 0) >= due) return;
  c.lastRun = due;
  save();
  ctRun({ auto: true }).then((res) => {
    if (!res.ok) return toast('명함 자동 반영 실패: ' + res.msg);
    if (res.skipped) return toast('명함 자동 반영: 새 파일이 없습니다.');
    toast(`명함 자동 반영: ${res.add}명 추가, ${res.upd}명 갱신`);
  });
}

async function importContacts() {
  let r;
  try {
    r = await window.api.contacts.import();
  } catch (e) {
    return toast('엑셀을 불러오지 못했습니다: ' + (e.message || e));
  }
  if (!r || !r.ok) return toast('엑셀을 읽지 못했습니다: ' + (r?.error || '알 수 없는 오류'));
  const d = r.data;
  if (!d) return; // 취소
  if (d.error) return toast('엑셀을 읽지 못했습니다: ' + d.error);
  const sheet = (d.sheets || []).find((s) => s.rows && s.rows.length) || d.sheets?.[0];
  const parsed = ctParseSheet(sheet?.rows || []);
  if (!parsed.length) return toast('연락처를 찾지 못했습니다. (회사·이름·메일 등 머리글이 있는지 확인하세요)');
  const m = mergeContacts(parsed);
  save();
  renderContactsTab();
  ctPhoneSync();
  toast(`엑셀 반영: ${m.add}명 추가, ${m.upd}명 갱신 (총 ${m.total}명)`);
}

// 한 항목만 복사할 때 Chromium이 붙이는 표 서식과 셀 경계의 공백을 제거한다.
function copyContactValue(e, view) {
  if (view.hidden || e.defaultPrevented || !e.clipboardData || e.target.closest?.('input, textarea, [contenteditable]')) return;
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return;
  const range = selection.getRangeAt(0);
  const node = range.commonAncestorContainer;
  if (!view.contains(node)) return;
  const parent = node.nodeType === 1 ? node : node.parentElement;
  if (!parent.closest('table.ct-t, table.ct-dt')) return;
  const text = selection.toString().trim();
  if (!text) return;
  // 범위가 옆 칸의 빈 여백까지 걸친 경우도 처리하되 여러 값은 원래 표 형식으로 둔다.
  if (!parent.closest('td, th')) {
    if (/[\t\r\n]/.test(text)) return;
    const cells = range.cloneContents().querySelectorAll('td, th');
    if (Array.from(cells).filter((cell) => cell.textContent.trim()).length !== 1) return;
  }
  e.clipboardData.setData('text/plain', text);
  e.preventDefault();
}

function bindContactsTab() {
  const v = $('#contactsView');
  document.addEventListener('copy', (e) => copyContactValue(e, v));
  // 연락처 탭에서 Ctrl+F → 검색창으로 포커스
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === 'f' || e.key === 'F')) {
      const cv = $('#contactsView');
      if (!cv || cv.hidden) return;
      const q = $('#ctQ');
      if (q) {
        e.preventDefault();
        q.focus();
        q.select();
      }
    }
  });
  v.addEventListener('input', (e) => {
    if (e.target.id === 'ctQ') {
      CT.q = e.target.value;
      ctRenderRows();
    } else if (e.target.id === 'ctAutoOn') {
      ctAutoCfg().on = e.target.checked;
      save();
      ctRefreshLast();
      toast(e.target.checked ? '명함 자동 반영을 켰습니다.' : '명함 자동 반영을 껐습니다.');
    } else if (e.target.id === 'ctSweep') {
      ctAutoCfg().sweepDownloads = e.target.checked;
      save();
      toast(e.target.checked ? '다운로드 폴더에서 명함 파일을 자동 이동합니다.' : '다운로드 자동 이동을 껐습니다.');
    } else if (e.target.id === 'ctCleanup') {
      ctAutoCfg().cleanup = e.target.checked;
      save();
      toast(e.target.checked ? '반영 후 최신 3개만 남기고 정리합니다.' : '오래된 파일 정리를 껐습니다.');
    } else if (e.target.id === 'ctPhone') {
      ctAutoCfg().phone = e.target.checked;
      save();
      if (e.target.checked) ctPhoneSync({ force: true, manual: true });
      else ctPhoneOff();
    }
  });
  // 최근 기록 목록: 바깥을 누르거나 Esc로 닫기
  const closeHist = () => {
    if (!CT.hist) return;
    CT.hist = false;
    ctRefreshLast();
  };
  document.addEventListener('click', (e) => {
    if (!e.target.closest('#ctLast')) closeHist();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeHist();
  });
  v.addEventListener('click', async (e) => {
    if (e.target.closest('[data-cthist]')) {
      e.stopPropagation(); // 다시 그리면 누른 버튼이 사라져 바깥 클릭으로 오인됨
      CT.hist = !CT.hist;
      return ctRefreshLast();
    }
    if (e.target.closest('[data-ctimport]')) return importContacts();
    if (e.target.closest('[data-ctnow]')) {
      toast('폴더에서 최신 명함 파일을 확인 중…');
      const res = await ctRun({ force: true, auto: false });
      const mv = res.swept ? `다운로드에서 ${res.swept}개 이동 · ` : '';
      const cl = res.cleaned ? ` · 오래된 ${res.cleaned}개 삭제` : '';
      if (!res.ok) return toast(mv + (res.msg || '반영하지 못했습니다.'));
      if (res.skipped) return toast(mv + '새 파일이 없습니다. (이미 최신)' + cl);
      renderContactsTab();
      return toast(`${mv}반영 완료: ${res.add}명 추가, ${res.upd}명 갱신 (${h(res.fileName)})${cl}`);
    }
    if (e.target.closest('[data-ctfolder]')) {
      const r = await window.api.contacts.pickFolder();
      if (!r || !r.ok || !r.data) return;
      ctAutoCfg().folder = r.data;
      ctAutoCfg().lastFile = '';
      ctAutoCfg().lastMtime = 0;
      save();
      renderContactsTab();
      return toast('폴더를 변경했습니다: ' + r.data);
    }
    if (e.target.closest('[data-ctclose]')) {
      CT.sel = null;
      $('#ctDetail').hidden = true;
      return ctRenderRows();
    }
    const tr = e.target.closest('[data-cid]');
    if (tr) {
      // 셀 텍스트를 범위 지정하는 중이면 상세를 열지 않음(복사 방해 방지)
      if ((window.getSelection?.().toString() || '').trim()) return;
      ctShowDetail(tr.dataset.cid);
    }
  });
}

/* ───────────── 메모 탭 (원노트처럼: 회사 | 노트 목록 | 노트) ─────────────
   회사별 노트를 만들고 쓰고 고치고 지운다. 이 PC에만 저장 (구글·휴대폰으로 보내지 않음) */
const MEMO_COLORS = ['#31869B', '#4A6FA5', '#7B5EA7', '#B5584A', '#C27C2C', '#5E7A45', '#9A6478', '#3E8E7E'];
const memoData = () => (S.data.memo ||= { cos: [], notes: [], sel: { co: null, note: null } });
const MEMO = { q: '' };
const memoFmt = (ms) => {
  const d = new Date(ms);
  const day = `${d.getFullYear()}년 ${d.getMonth() + 1}월 ${d.getDate()}일 ${'일월화수목금토'[d.getDay()]}요일`;
  const hh = d.getHours();
  return `${day} ${hh < 12 ? '오전' : '오후'} ${hh % 12 || 12}:${String(d.getMinutes()).padStart(2, '0')}`;
};
const memoShort = (ms) => {
  const d = new Date(ms);
  return D.ymd(d) === D.today() ? `${d.getHours() < 12 ? '오전' : '오후'} ${d.getHours() % 12 || 12}:${String(d.getMinutes()).padStart(2, '0')}` : `${d.getFullYear() % 100}.${d.getMonth() + 1}.${d.getDate()}`;
};
const memoText = (html) => {
  const t = document.createElement('div');
  t.innerHTML = String(html || '').replace(/<\/?(div|p|li|h[1-3]|tr)\b[^>]*>|<br\s*\/?>/gi, ' $& ');
  return t.textContent.replace(/\s+/g, ' ').trim();
};
/** 붙여넣은 글(웹·원노트·엑셀 등)에서 안전한 서식만 남김 */
function memoClean(html) {
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  const ok = new Set(['B', 'STRONG', 'I', 'EM', 'U', 'S', 'BR', 'P', 'DIV', 'UL', 'OL', 'LI', 'H1', 'H2', 'H3', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TD', 'TH', 'MARK', 'A', 'SPAN', 'INPUT', 'IMG']);
  const walk = (n) => {
    for (const c of [...n.childNodes]) {
      if (c.nodeType === 8) c.remove();
      else if (c.nodeType === 1 && /^(STYLE|SCRIPT|META|LINK|TITLE|HEAD|XML|TEMPLATE|NOSCRIPT|IFRAME|OBJECT|SVG)$/i.test(c.tagName)) c.remove(); // 엑셀·워드가 함께 보내는 서식 설명(스타일) 등은 통째로 버림
      else if (c.nodeType === 1 && /^[a-z]+:/i.test(c.tagName)) {
        // <o:p> 같은 오피스 전용 태그: 내용만 남김
        walk(c);
        c.replaceWith(...c.childNodes);
      } else if (c.nodeType === 1) {
        if (c.tagName === 'IMG') {
          // 그림: 이 앱에 저장된 것(data-mimg) 또는 붙여넣은 그림 데이터(data:)만. 인터넷 주소 그림은 뺌
          const src = c.getAttribute('src') || '';
          const mi = c.getAttribute('data-mimg');
          const w = c.getAttribute('data-w');
          for (const a of [...c.attributes]) c.removeAttribute(a.name);
          if (mi && /^[\w-]+\.\w+$/.test(mi)) c.setAttribute('data-mimg', mi);
          else if (/^data:image\//i.test(src)) c.setAttribute('src', src);
          else {
            c.remove();
            continue;
          }
          if (w === 's' || w === 'm') c.setAttribute('data-w', w);
          continue;
        }
        if (!ok.has(c.tagName) || (c.tagName === 'INPUT' && c.type !== 'checkbox')) {
          walk(c);
          c.replaceWith(...c.childNodes);
          continue;
        }
        const st = c.getAttribute('style') || '';
        const matt = c.getAttribute('data-matt') || '';
        const right = /^(TD|TH)$/.test(c.tagName) && (/right/i.test(c.getAttribute('align') || '') || /text-align:\s*right/i.test(st));
        for (const a of [...c.attributes]) if (!(c.tagName === 'A' && a.name === 'href') && !(c.tagName === 'INPUT' && ['type', 'checked'].includes(a.name))) c.removeAttribute(a.name);
        if (right) c.setAttribute('align', 'right'); // 엑셀 숫자 칸 오른쪽 정렬 유지
        if (c.tagName === 'SPAN' && /^[\w-]+\/[^\\/]+$/.test(matt)) {
          // 첨부파일 칩은 그대로 (이 앱에서 복사한 것)
          const txt = c.textContent;
          c.setAttribute('data-matt', matt);
          c.setAttribute('class', 'matt');
          c.setAttribute('contenteditable', 'false');
          c.textContent = txt;
          continue;
        }
        if (c.tagName === 'SPAN') {
          // 굵게·기울임·밑줄·형광펜만 살림
          let el = c;
          if (/font-weight:\s*(bold|[6-9]00)/i.test(st)) (el = document.createElement('b')), c.replaceWith(el), el.append(...c.childNodes);
          else if (/background(-color)?:\s*(yellow|#ff0|#ffff00)/i.test(st)) (el = document.createElement('mark')), c.replaceWith(el), el.append(...c.childNodes);
          else if (/font-style:\s*italic/i.test(st)) (el = document.createElement('i')), c.replaceWith(el), el.append(...c.childNodes);
          walk(el);
          continue;
        }
        if (c.tagName === 'A' && !/^https?:|^mailto:/i.test(c.getAttribute('href') || '')) c.removeAttribute('href');
        walk(c);
      }
    }
  };
  walk(tpl.content);
  const d = document.createElement('div');
  d.append(tpl.content);
  return d.innerHTML;
}
function memoPrompt(title, value = '', ph = '', list = []) {
  return new Promise((resolve) => {
    const { el, close } = openModal(
      `<div class="mhead"><h1>${h(title)}</h1></div>
       <div class="mbody"><input class="inp" id="memoIn" value="${h(value)}" placeholder="${h(ph)}" list="memoDl" style="width:100%"><datalist id="memoDl">${list.map((x) => `<option value="${h(x)}"></option>`).join('')}</datalist></div>
       <div class="mfoot"><div class="spacer"></div><button type="button" class="btn primary" data-ok>확인</button><button type="button" class="btn" data-cancel>취소</button></div>`,
      { cls: 'narrow', onClose: () => resolve(null) }
    );
    const inp = el.querySelector('#memoIn');
    setTimeout(() => (inp.focus(), inp.select()), 30);
    const ok = () => {
      const v = inp.value.trim();
      if (!v) return inp.focus();
      resolve(v);
      close();
    };
    el.querySelector('[data-ok]').onclick = ok;
    el.querySelector('[data-cancel]').onclick = () => (resolve(null), close());
    inp.addEventListener('keydown', (e) => e.key === 'Enter' && !e.isComposing && ok());
  });
}
/** 회사 이름 후보: 감사시간 계약목록·팀 일정·메일에서 알아낸 회사 */
function memoCoSuggest() {
  const have = new Set(memoData().cos.map((c) => c.name));
  const s = new Set();
  for (const p of S.data.audit?.projects || []) {
    const co = S.data.audit?.contracts?.[p.code]?.co;
    if (co) s.add(co);
  }
  for (const p of S.data.team?.parsed || []) for (const x of p.people) for (const e of x.entries) if (e.text && !e.added) s.add(e.text.replace(/\*$/, ''));
  return [...s].filter((x) => !have.has(x)).slice(0, 200);
}
/** 회사 안 노트 순서: 내가 정한 순서(order). 처음에는 최근 수정순으로 매김 */
function memoNotesOf(coId) {
  const list = memoData().notes.filter((n) => n.coId === coId);
  if (list.some((n) => n.order == null)) {
    list.sort((a, b) => (a.order != null && b.order != null ? a.order - b.order : b.updated - a.updated));
    list.forEach((n, i) => (n.order = i));
  }
  return list.sort((a, b) => a.order - b.order);
}
function renderMemoTab() {
  const v = $('#memoView');
  const M = memoData();
  if (M.sel.co && !M.cos.some((c) => c.id === M.sel.co)) M.sel.co = null;
  if (!M.sel.co) M.sel.co = M.cos[0]?.id || null;
  const q = MEMO.q.trim().toLowerCase();
  const found = q ? M.notes.filter((n) => `${n.title} ${memoText(n.html)}`.toLowerCase().includes(q)).sort((a, b) => b.updated - a.updated) : null;
  const notes = found || (M.sel.co ? memoNotesOf(M.sel.co) : []);
  if (!notes.some((n) => n.id === M.sel.note)) M.sel.note = notes[0]?.id || null;
  const note = M.notes.find((n) => n.id === M.sel.note) || null;
  const co = M.cos.find((c) => c.id === (note?.coId || M.sel.co));
  const cosHtml = M.cos
    .map(
      (c) => `<button type="button" class="memo-co ${c.id === M.sel.co && !found ? 'cur' : ''}" data-mco="${c.id}" style="--c:${c.color}" draggable="true" title="끌어서 순서 바꾸기 · 오른쪽 클릭: 이름 바꾸기·색·삭제">
        <span class="nm">${h(c.name)}</span><span class="n">${M.notes.filter((n) => n.coId === c.id).length || ''}</span></button>`
    )
    .join('');
  const listHtml = notes
    .map((n) => {
      const c = M.cos.find((x) => x.id === n.coId);
      const snip = memoText(n.html).slice(0, 60);
      return `<button type="button" class="memo-pg ${n.id === M.sel.note ? 'cur' : ''}" data-mnote="${n.id}" style="--c:${c?.color || '#999'}" ${found ? '' : 'draggable="true" title="끌어서 순서 바꾸기 · 왼쪽 회사 위에 놓으면 그 회사로 옮김"'}>
        <span class="t">${h(n.title || '제목 없음')}</span>
        <span class="s">${found && c ? `<b>${h(c.name)}</b> · ` : ''}${h(memoShort(n.updated))}${snip ? ` · ${h(snip)}` : ''}</span></button>`;
    })
    .join('');
  v.innerHTML = `<div class="memo">
    <aside class="memo-cos">
      <div class="memo-h">회사</div>
      <div class="memo-col">${cosHtml || '<div class="muted small" style="padding:10px 12px">아직 회사가 없습니다.</div>'}</div>
      <button type="button" class="memo-add" data-mcoadd>＋ 회사 추가</button>
    </aside>
    <aside class="memo-pgs" style="--c:${co?.color || '#31869B'}">
      <div class="memo-search"><input class="inp" id="memoQ" placeholder="모든 노트 검색" value="${h(MEMO.q)}"></div>
      <div class="memo-h">${found ? `검색 결과 ${found.length}개` : h(co?.name || '')}</div>
      <div class="memo-col">${listHtml || `<div class="muted small" style="padding:10px 12px">${found ? '찾는 노트가 없습니다.' : M.cos.length ? '노트가 없습니다.' : '왼쪽에서 회사를 먼저 추가하세요.'}</div>`}</div>
      ${!found && co ? '<button type="button" class="memo-add" data-mnoteadd>＋ 노트 추가</button>' : ''}
    </aside>
    <section class="memo-page" style="--c:${co?.color || '#31869B'}">
      ${
        note
          ? `<div class="memo-tools" role="toolbar">
          <button type="button" data-cmd="bold" title="굵게 (Ctrl+B)"><b>가</b></button>
          <button type="button" data-cmd="italic" title="기울임 (Ctrl+I)"><i>가</i></button>
          <button type="button" data-cmd="underline" title="밑줄 (Ctrl+U)"><u>가</u></button>
          <button type="button" data-cmd="strikeThrough" title="취소선"><s>가</s></button>
          <button type="button" data-cmd="mark" title="형광펜 (Ctrl+Alt+H)"><mark>가</mark></button>
          <span class="sep"></span>
          <button type="button" data-cmd="h2" title="제목">제목</button>
          <button type="button" data-cmd="p" title="본문">본문</button>
          <span class="sep"></span>
          <button type="button" data-cmd="insertUnorderedList" title="글머리 기호">• 목록</button>
          <button type="button" data-cmd="insertOrderedList" title="번호 매기기">1. 목록</button>
          <button type="button" data-cmd="todo" title="할 일 태그 (Ctrl+1)">☑ 할 일</button>
          <button type="button" data-cmd="indent" title="들여쓰기 (Tab)">→</button>
          <button type="button" data-cmd="outdent" title="내어쓰기 (Shift+Tab)">←</button>
          <button type="button" data-cmd="date" title="오늘 날짜·시간 넣기 (Alt+Shift+D)">📅 날짜</button>
          <button type="button" data-cmd="img" title="그림 넣기 (붙여넣기·끌어다 놓기도 됨)">🖼 그림</button>
          <button type="button" data-cmd="file" title="파일 첨부 — PDF·엑셀·한글 등 (끌어다 놓기도 됨)">📎 파일</button>
          <span class="sep"></span>
          <button type="button" data-cmd="painter" title="서식 복사: 글자를 누르고 이 버튼 → 바꿀 글자를 드래그 (Ctrl+Shift+C / Ctrl+Shift+V)">🖌 서식 복사</button>
          <button type="button" data-cmd="pastetext" title="텍스트만 붙여넣기 (Ctrl+Alt+V)">값 붙여넣기</button>
          <button type="button" data-cmd="removeFormat" title="서식 지우기">지우기</button>
          <span class="spacer"></span>
          <select class="inp memo-move" data-mmove title="다른 회사로 옮기기">${M.cos.map((c) => `<option value="${c.id}" ${c.id === note.coId ? 'selected' : ''}>${h(c.name)}</option>`).join('')}</select>
          <button type="button" class="memo-del" data-mnotedel title="이 노트 삭제">삭제</button>
        </div>
        <div class="memo-sheet">
          <input class="memo-title" id="memoTitle" value="${h(note.title)}" placeholder="제목">
          <div class="memo-date">${h(memoFmt(note.created))}${note.updated - note.created > 60000 ? ` <span>· 수정 ${h(memoFmt(note.updated))}</span>` : ''}</div>
          <div class="memo-canvas" id="memoCanvas" title="빈 곳을 누르면 그 자리에 입력">${memoBoxes(note)
            .filter((b) => (b.html || '').replace(/<br\s*\/?>|&nbsp;|\s/g, ''))
            .map((b) => memoBoxHtml(b))
            .join('')}${memoBoxes(note).some((b) => (b.html || '').replace(/<br\s*\/?>|&nbsp;|\s/g, '')) ? '' : '<div class="memo-hint">아무 곳이나 눌러서 입력하세요</div>'}</div>
        </div>`
          : `<div class="memo-empty">${co ? '<button type="button" class="btn primary" data-mnoteadd>＋ 새 노트</button>' : '<button type="button" class="btn primary" data-mcoadd>＋ 회사 추가</button>'}</div>`
      }
    </section>
  </div>`;
  memoFixImgs(v);
  MEMO.box = null;
  const fixed = memoUnpile() || (note?.boxes || []).some((b) => b.fix);
  memoCanvasSize();
  if (fixed) {
    for (const b of note.boxes) delete b.fix;
    note.boxes = []; // 다시 저장되게
    memoFlush();
  }
}
/* 메모 그림: 파일은 프로그램 폴더(memo-img)에, 노트에는 이름(data-mimg)만 */
let memoImgBase = '';
const memoImgNames = (html) => [...String(html || '').matchAll(/data-mimg="([\w-]+\.\w+)"/g)].map((m) => m[1]);
function memoFixImgs(root) {
  for (const im of root.querySelectorAll('img[data-mimg]')) if (memoImgBase) im.src = memoImgBase + im.dataset.mimg;
}
/** 노트 html 저장용: 그림 주소(src)는 빼고 이름만 남김 */
function memoStoreHtml(body) {
  const c = body.cloneNode(true);
  c.querySelectorAll('img[data-mimg]').forEach((im) => im.removeAttribute('src'));
  c.querySelectorAll('img.sel').forEach((im) => im.classList.remove('sel'));
  c.querySelectorAll('img[class=""]').forEach((im) => im.removeAttribute('class'));
  return c.innerHTML === '<br>' ? '' : c.innerHTML;
}
const fileToDataUrl = (f) =>
  new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result);
    r.onerror = rej;
    r.readAsDataURL(f);
  });
/** 본문에 남아 있는 data: 그림을 파일로 저장하고 이름으로 바꿈 */
async function memoSaveDataImgs() {
  const body = $('#memoCanvas');
  if (!body) return;
  for (const im of body.querySelectorAll('img[src^="data:"]:not([data-mimg])')) {
    const r = await window.api.memo.img(im.getAttribute('src'));
    if (r.ok) {
      im.dataset.mimg = r.data.name;
      im.src = r.data.url;
      memoFitBox(im);
    } else im.remove();
  }
  memoSaveSoon();
}
/** 그림이 원본 크기로 보이도록 글상자 폭을 자동으로 넓힘 (캔버스 안에서, 줄이지는 않음) */
function memoFitBox(im) {
  if (!im || im.dataset.w) return; // 작게/중간으로 지정한 그림은 그대로
  const box = im.closest('.mbox');
  const canvas = $('#memoCanvas');
  if (!box || !canvas) return;
  const go = () => {
    const deficit = im.naturalWidth - im.clientWidth; // 축소된 만큼
    if (deficit <= 1) return;
    const avail = canvas.clientWidth - box.offsetLeft - 16; // 캔버스를 벗어나지 않게
    const want = box.offsetWidth + deficit + 6;
    const w = Math.min(want, Math.max(box.offsetWidth, avail));
    if (w > box.offsetWidth) {
      box.style.width = `${Math.round(w)}px`;
      memoSaveSoon();
    }
  };
  if (im.complete && im.naturalWidth) go();
  else im.addEventListener('load', go, { once: true });
}
async function memoInsertFiles(files) {
  const imgs = [...files].filter((f) => /^image\//.test(f.type));
  const others = [...files].filter((f) => !/^image\//.test(f.type));
  if (others.length) memoInsertAtts(await memoAttachFiles(others));
  if (!imgs.length) return others.length > 0;
  for (const f of imgs) {
    if (f.size > 15 * 1024 * 1024) {
      toast('15MB보다 큰 그림은 넣을 수 없습니다.');
      continue;
    }
    const r = await window.api.memo.img(await fileToDataUrl(f));
    if (!r.ok) {
      toast(`그림을 넣지 못했습니다: ${r.error}`);
      continue;
    }
    memoBox()?.focus();
    document.execCommand('insertHTML', false, `<img data-mimg="${r.data.name}" src="${r.data.url}"><br>`);
    const im = memoBox()?.querySelector(`img[data-mimg="${r.data.name}"]`);
    if (im) memoFitBox(im);
  }
  memoSaveSoon();
  return true;
}
/** 그림을 누르면 크기 고르기 (작게 / 중간 / 원래) */
function memoImgBar(im) {
  $('#memoImgBar')?.remove();
  $$('#memoCanvas img.sel').forEach((x) => x.classList.remove('sel'));
  if (!im) return;
  im.classList.add('sel');
  const sel = getSelection();
  const r = document.createRange();
  r.selectNode(im);
  sel.removeAllRanges();
  sel.addRange(r);
  const sheet = $('.memo-sheet');
  const bar = document.createElement('div');
  bar.id = 'memoImgBar';
  bar.className = 'memo-imgbar';
  bar.innerHTML = `<button type="button" data-imw="s">작게</button><button type="button" data-imw="m">중간</button><button type="button" data-imw="">원래 크기</button><button type="button" data-imw="del">삭제</button>`;
  const a = im.getBoundingClientRect();
  const b = sheet.getBoundingClientRect();
  bar.style.top = `${a.top - b.top + sheet.scrollTop + 6}px`;
  bar.style.left = `${a.left - b.left + 6}px`;
  sheet.appendChild(bar);
  bar.addEventListener('mousedown', (e) => e.preventDefault());
  bar.addEventListener('click', (e) => {
    const w = e.target.closest('[data-imw]')?.dataset.imw;
    if (w === undefined) return;
    if (w === 'del') im.remove();
    else if (w) im.dataset.w = w;
    else {
      delete im.dataset.w;
      memoFitBox(im);
    }
    memoImgBar(null);
    memoSaveSoon();
  });
}
/* 원노트처럼 노트 아무 곳에 글상자: { id, x, y, w, html } */
function memoBoxes(n) {
  if (!n.boxes) n.boxes = n.html ? [{ id: uid(), x: 0, y: 0, w: 640, html: n.html }] : []; // 예전 노트는 맨 위 글상자 하나로
  for (const b of n.boxes) if (!(b.w >= 160)) (b.w = 560), (b.fix = true); // 폭 0으로 저장된 글상자 고침 (1.0.82 이전 버그)
  return n.boxes;
}
/** 같은 자리에 겹쳐 저장된 글상자(예전 버그)를 아래로 차례대로 펼침 */
function memoUnpile() {
  const cv = $('#memoCanvas');
  if (!cv) return false;
  const seen = new Map();
  let moved = false;
  let bottom = 0;
  for (const el of cv.querySelectorAll('.mbox')) {
    const k = `${el.style.left}|${el.style.top}`;
    if (seen.has(k)) {
      el.style.top = `${bottom + 12}px`;
      moved = true;
    } else seen.set(k, el);
    bottom = Math.max(bottom, el.offsetTop + el.offsetHeight);
  }
  return moved;
}
const memoBoxHtml = (b) =>
  `<div class="mbox" data-bid="${b.id}" style="left:${b.x}px;top:${b.y}px;width:${b.w}px"><div class="mbox-h" title="끌어서 옮기기"></div><div class="mbox-c" contenteditable="true" spellcheck="false">${b.html || ''}</div><div class="mbox-r" title="끌어서 폭 조절"></div></div>`;
/** 지금 입력 중인 글상자 (없으면 맨 위에 하나 만듦) */
function memoBox() {
  if (MEMO.box?.isConnected) return MEMO.box;
  const cv = $('#memoCanvas');
  if (!cv) return null;
  const first = cv.querySelector('.mbox-c');
  if (first) return (MEMO.box = first);
  return memoNewBox(0, 0);
}
function memoNewBox(x, y) {
  const cv = $('#memoCanvas');
  if (!cv) return null;
  cv.querySelector('.memo-hint')?.remove();
  const b = { id: uid(), x: Math.max(0, Math.round(x)), y: Math.max(0, Math.round(y)), w: Math.min(560, Math.max(240, cv.clientWidth - x - 20)), html: '' };
  cv.insertAdjacentHTML('beforeend', memoBoxHtml(b));
  const c = cv.querySelector(`.mbox[data-bid="${b.id}"] .mbox-c`);
  MEMO.box = c;
  c.focus();
  memoCanvasSize();
  return c;
}
/** 글상자 아래로 여유 공간 (아래쪽 빈 곳도 눌러서 쓸 수 있게) */
function memoCanvasSize() {
  const cv = $('#memoCanvas');
  if (!cv) return;
  let bottom = 0;
  for (const b of cv.querySelectorAll('.mbox')) bottom = Math.max(bottom, b.offsetTop + b.offsetHeight);
  cv.style.minHeight = `${Math.max(bottom + 320, (cv.parentElement?.clientHeight || 600) - 120)}px`;
}
/** 글상자 오른쪽 클릭 메뉴 */
function memoBoxMenu(box, x, y) {
  box.classList.add('picked');
  const items = [
    {
      label: '복제',
      run: () => {
        const c = box.cloneNode(true);
        c.dataset.bid = uid();
        c.style.left = `${box.offsetLeft + 24}px`;
        c.style.top = `${box.offsetTop + box.offsetHeight + 12}px`;
        c.classList.remove('picked');
        box.after(c);
        memoCanvasSize();
        memoSaveSoon();
      },
    },
    {
      label: '삭제',
      cls: 'del',
      run: () => {
        box.remove();
        MEMO.box = null;
        memoCanvasSize();
        memoSaveSoon();
      },
    },
  ];
  items.onClose = () => box.classList.remove('picked');
  memoCtx(x, y, items);
}
/* 첨부파일: 프로그램 폴더(memo-files)에 복사, 노트에는 칩(data-matt="id/이름") */
const memoFileIcon = (n) => (/\.pdf$/i.test(n) ? '📕' : /\.(xlsx?|xlsm|csv)$/i.test(n) ? '📗' : /\.(docx?|hwpx?|txt|rtf)$/i.test(n) ? '📘' : /\.(pptx?)$/i.test(n) ? '📙' : /\.(zip|7z|rar)$/i.test(n) ? '🗜' : '📄');
const memoSize = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)}MB` : `${Math.max(1, Math.round(b / 1024))}KB`);
const memoAttHtml = (a) => `<span class="matt" contenteditable="false" data-matt="${h(a.key)}" title="두 번 눌러 열기 · 오른쪽 클릭 메뉴">${memoFileIcon(a.name)} ${h(a.name)} · ${memoSize(a.size)}</span>&nbsp;`;
const memoAttKeys = (html) => [...String(html || '').matchAll(/data-matt="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, '&'));
// 실제 편집·삭제로 사라진 파일만 다음 정상 시작 때 재확인한다.
// 공유된 그림, 복제된 글상자, 백업에서 쓰는 파일은 메인에서 한 번 더 보호한다.
function queueMemoCleanup(notes, remaining = '') {
  const M = memoData();
  const pending = Array.isArray(M.pendingCleanup) ? M.pendingCleanup : [];
  const seen = new Set(pending.map((x) => x?.id));
  const add = (id, ext) => {
    if (!id || seen.has(id) || remaining.includes(id)) return;
    seen.add(id);
    pending.push({ id, ext, at: Date.now() });
  };
  for (const note of notes) {
    const html = [note.html, ...(note.boxes || []).map((b) => b.html)].join(' ');
    for (const name of memoImgNames(html)) add(name.split('.')[0], name.slice(name.lastIndexOf('.')));
    for (const key of memoAttKeys(html)) add(key.split('/')[0], '');
  }
  if (pending.length) M.pendingCleanup = pending;
}

async function memoAttachFiles(files) {
  const out = [];
  for (const f of files) {
    if (f.size > 200 * 1024 * 1024) {
      toast(`${f.name}: 200MB보다 큰 파일은 첨부할 수 없습니다.`);
      continue;
    }
    const p = window.api.memo.filePath(f);
    const r = p ? await window.api.memo.attach([p]) : await window.api.memo.attachData(f.name, new Uint8Array(await f.arrayBuffer()));
    if (!r.ok) toast(`첨부하지 못했습니다: ${r.error}`);
    else out.push(...(Array.isArray(r.data) ? r.data : [r.data]));
  }
  return out;
}
function memoInsertAtts(list) {
  if (!list.length) return;
  memoBox()?.focus();
  document.execCommand('insertHTML', false, list.map(memoAttHtml).join(''));
  memoSaveSoon();
}
function memoAttMenu(chip, x, y) {
  memoCtx(x, y, [
    { label: '열기', run: () => memoAttOpen(chip.dataset.matt) },
    { label: '폴더에서 보기', run: () => memoAttOpen(chip.dataset.matt, 'show') },
    { label: '다른 이름으로 저장', run: () => window.api.memo.fileSaveAs(chip.dataset.matt).then((r) => r.ok && r.data && toast('저장했습니다.')) },
    { label: '삭제', cls: 'del', run: () => (chip.remove(), memoSaveSoon()) },
  ]);
}
async function memoAttOpen(key, how) {
  const r = await window.api.memo.fileOpen(key, how);
  if (!r.ok) toast(r.error);
}
/** 작은 오른쪽 클릭 메뉴 */
function memoCtx(x, y, items) {
  $('#memoBoxMenu')?.remove();
  const m = document.createElement('div');
  m.id = 'memoBoxMenu';
  m.className = 'memo-ctx';
  m.innerHTML = items.map((it, i) => (it.sep ? '<span class="sep"></span>' : `<button type="button" data-ci="${i}" class="${it.cls || ''}">${h(it.label)}${it.key ? `<kbd>${h(it.key)}</kbd>` : ''}</button>`)).join('');
  document.body.appendChild(m);
  m.style.left = `${Math.min(x, innerWidth - m.offsetWidth - 8)}px`;
  m.style.top = `${Math.min(y, innerHeight - m.offsetHeight - 8)}px`;
  const off = () => {
    m.remove();
    document.removeEventListener('mousedown', away, true);
    document.removeEventListener('keydown', esc, true);
    items.onClose?.();
  };
  const away = (ev) => !m.contains(ev.target) && off();
  const esc = (ev) => ev.key === 'Escape' && off();
  setTimeout(() => {
    document.addEventListener('mousedown', away, true);
    document.addEventListener('keydown', esc, true);
  });
  m.addEventListener('mousedown', (ev) => ev.preventDefault()); // 글 선택 유지
  m.addEventListener('click', (ev) => {
    const i = ev.target.closest('[data-ci]')?.dataset.ci;
    if (i === undefined) return;
    off();
    items[+i].run();
  });
}
/* 복사·붙여넣기: 텍스트만(값) 복사/붙여넣기, 서식 복사/붙여넣기 (원노트처럼 Ctrl+Shift+C / Ctrl+Shift+V) */
function memoSelHtml() {
  const sel = getSelection();
  if (!sel.rangeCount || sel.isCollapsed) return '';
  const d = document.createElement('div');
  d.append(sel.getRangeAt(0).cloneContents());
  return d.innerHTML;
}
async function memoPaste(mode) {
  const box = memoBox();
  if (!box) return;
  if (!box.contains(document.activeElement) && document.activeElement !== box) box.focus();
  const c = await window.api.clipRead();
  if (mode === 'text' || !c.html) {
    if (c.text) document.execCommand('insertText', false, c.text);
  } else {
    document.execCommand('insertHTML', false, memoClean(c.html));
    memoSaveDataImgs();
  }
  memoSaveSoon();
}
/** 지금 커서 위치의 서식 알아내기 */
function memoFmtAt() {
  const sel = getSelection();
  let n = sel.anchorNode;
  if (!n) return null;
  if (n.nodeType !== 1) n = n.parentElement;
  const box = n.closest('.mbox-c');
  if (!box) return null;
  const up = (sel2) => !!n.closest(sel2) && box.contains(n.closest(sel2));
  return {
    b: up('b,strong') || document.queryCommandState('bold'),
    i: up('i,em') || document.queryCommandState('italic'),
    u: up('u') || document.queryCommandState('underline'),
    s: up('s,strike') || document.queryCommandState('strikeThrough'),
    mark: up('mark'),
    h2: up('h2'),
  };
}
function memoFmtApply(f) {
  const sel = getSelection();
  if (!f || !sel.rangeCount || sel.isCollapsed) return false;
  const text = sel.toString();
  let html = h(text).replace(/\n/g, '<br>');
  if (f.mark) html = `<mark>${html}</mark>`;
  if (f.s) html = `<s>${html}</s>`;
  if (f.u) html = `<u>${html}</u>`;
  if (f.i) html = `<i>${html}</i>`;
  if (f.b) html = `<b>${html}</b>`;
  document.execCommand('insertHTML', false, html);
  document.execCommand('formatBlock', false, f.h2 ? 'h2' : 'div');
  memoSaveSoon();
  return true;
}
function memoPainter(on) {
  MEMO.painter = on ? memoFmtAt() : null;
  $('#memoCanvas')?.classList.toggle('painting', !!MEMO.painter);
  $('[data-cmd="painter"]')?.classList.toggle('on', !!MEMO.painter);
  if (on && !MEMO.painter) toast('서식을 가져올 글자를 먼저 누르세요.');
  else if (on) toast('서식을 바꿀 글자를 드래그해서 선택하세요. (Esc: 취소)');
}
function memoEditMenu(x, y) {
  const has = !getSelection().isCollapsed;
  memoCtx(x, y, [
    { label: '잘라내기', key: 'Ctrl+X', run: () => (document.execCommand('cut'), memoSaveSoon()) },
    { label: '복사', key: 'Ctrl+C', run: () => document.execCommand('copy') },
    { label: '텍스트만 복사 (값 복사)', run: () => window.api.clipWriteText(getSelection().toString()).then(() => toast('글자만 복사했습니다.')) },
    { sep: true },
    { label: '붙여넣기 (서식 유지)', key: 'Ctrl+V', run: () => memoPaste('html') },
    { label: '텍스트만 붙여넣기 (값 붙여넣기)', key: 'Ctrl+Alt+V', run: () => memoPaste('text') },
    { sep: true },
    { label: '서식 복사', key: 'Ctrl+Shift+C', run: () => ((MEMO.fmt = memoFmtAt()), toast('서식을 복사했습니다. 바꿀 글자를 선택하고 Ctrl+Shift+V')) },
    ...(MEMO.fmt && has ? [{ label: '서식 붙여넣기', key: 'Ctrl+Shift+V', run: () => memoFmtApply(MEMO.fmt) }] : []),
    { label: '서식 지우기', run: () => (document.execCommand('removeFormat'), memoSaveSoon()) },
  ]);
}
let memoSaveT = null;
function memoSaveSoon() {
  clearTimeout(memoSaveT);
  memoSaveT = setTimeout(memoFlush, 500);
}
function memoFlush() {
  clearTimeout(memoSaveT);
  const M = memoData();
  const n = M.notes.find((x) => x.id === M.sel.note);
  const cv = $('#memoCanvas');
  const title = $('#memoTitle');
  if (!n || !cv) return;
  // 빈 글상자는 버림 (입력 중인 것은 남김)
  const boxes = [...cv.querySelectorAll('.mbox')]
    .map((el) => {
      // 위치·폭은 글상자에 적어 둔 값으로 (화면이 숨겨져 있어도 0이 되지 않게)
      const px = (v, d) => (Number.isFinite(parseFloat(v)) ? Math.round(parseFloat(v)) : d);
      return { el, id: el.dataset.bid, x: px(el.style.left, el.offsetLeft), y: px(el.style.top, el.offsetTop), w: Math.max(160, px(el.style.width, el.offsetWidth)), html: memoStoreHtml(el.querySelector('.mbox-c')) };
    })
    .filter((b) => b.html.replace(/<br\s*\/?>|&nbsp;|\s/g, '') || b.el.contains(document.activeElement))
    .sort((a, b) => a.y - b.y || a.x - b.x)
    .map(({ el, ...b }) => b);
  const html = boxes.map((b) => b.html).filter(Boolean).join('<div></div>');
  const t = title.value.trim();
  if (JSON.stringify(n.boxes || []) === JSON.stringify(boxes) && n.title === t) return;
  if (n.html !== html) queueMemoCleanup([n], html);
  n.boxes = boxes;
  n.html = html;
  n.title = t;
  n.updated = Date.now();
  save();
  // 목록의 제목·미리보기만 바꿈 (편집 중인 커서는 그대로)
  const item = $(`.memo-pg[data-mnote="${n.id}"]`);
  if (item) {
    item.querySelector('.t').textContent = n.title || '제목 없음';
    const snip = memoText(n.html).slice(0, 60);
    item.querySelector('.s').textContent = `${memoShort(n.updated)}${snip ? ` · ${snip}` : ''}`;
  }
}
async function memoAddCo() {
  const name = await memoPrompt('회사 추가', '', '회사 이름', memoCoSuggest());
  if (!name) return;
  const M = memoData();
  const ex = M.cos.find((c) => c.name === name);
  if (ex) M.sel.co = ex.id;
  else {
    const c = { id: uid(), name, color: MEMO_COLORS[M.cos.length % MEMO_COLORS.length] };
    M.cos.push(c);
    M.sel.co = c.id;
  }
  M.sel.note = null;
  MEMO.q = '';
  save();
  renderMemoTab();
}
function memoAddNote() {
  const M = memoData();
  if (!M.sel.co) return memoAddCo();
  memoFlush();
  const now = Date.now();
  const top = Math.min(0, ...memoNotesOf(M.sel.co).map((x) => x.order));
  const n = { id: uid(), coId: M.sel.co, title: '', html: '', created: now, updated: now, order: top - 1 };
  M.notes.push(n);
  M.sel.note = n.id;
  MEMO.q = '';
  save();
  renderMemoTab();
  $('#memoTitle')?.focus();
}
async function memoCoMenu(c) {
  const M = memoData();
  const n = M.notes.filter((x) => x.coId === c.id).length;
  const act = await choose(c.name, `노트 ${n}개`, [
    { label: '이름 바꾸기', value: 'rename' },
    { label: '색 바꾸기', value: 'color' },
    { label: '위로', value: 'up' },
    { label: '삭제', value: 'del', cls: 'danger' },
  ]);
  if (act === 'rename') {
    const name = await memoPrompt('회사 이름 바꾸기', c.name);
    if (name) c.name = name;
  } else if (act === 'color') c.color = MEMO_COLORS[(MEMO_COLORS.indexOf(c.color) + 1) % MEMO_COLORS.length];
  else if (act === 'up') {
    const i = M.cos.indexOf(c);
    if (i > 0) M.cos.splice(i - 1, 0, M.cos.splice(i, 1)[0]);
  } else if (act === 'del') {
    if (n && (await choose('회사 삭제', `${c.name}의 노트 ${n}개도 함께 지워집니다. 되돌릴 수 없습니다.`, [{ label: '삭제', value: true, cls: 'danger' }])) !== true) return;
    M.cos = M.cos.filter((x) => x.id !== c.id);
    queueMemoCleanup(M.notes.filter((x) => x.coId === c.id));
    M.notes = M.notes.filter((x) => x.coId !== c.id);
  } else return;
  save();
  renderMemoTab();
}
function memoTodo() {
  // 지금 줄 앞에 체크박스 (원노트의 할 일 태그처럼). 이미 있으면 뺌
  const sel = getSelection();
  if (!sel.rangeCount) return;
  let blk = sel.anchorNode;
  const body = (blk?.nodeType === 1 ? blk : blk?.parentElement)?.closest('.mbox-c') || memoBox();
  while (blk && blk !== body && !(blk.nodeType === 1 && /^(DIV|P|LI|H[1-3])$/.test(blk.tagName))) blk = blk.parentNode;
  if (!blk || blk === body) {
    document.execCommand('formatBlock', false, 'div');
    return memoTodo();
  }
  const cb = blk.querySelector(':scope > input[type=checkbox]');
  if (cb) cb.remove();
  else blk.insertAdjacentHTML('afterbegin', '<input type="checkbox">');
  memoSaveSoon();
}
function memoCmd(cmd) {
  const body = memoBox();
  if (!body) return;
  if (!body.contains(document.activeElement) && document.activeElement !== body) body.focus();
  if (cmd === 'mark') {
    const inMark = getSelection().anchorNode?.parentElement?.closest('mark');
    if (inMark) inMark.replaceWith(...inMark.childNodes);
    else document.execCommand('insertHTML', false, `<mark>${h(getSelection().toString()) || '&#8203;'}</mark>`);
  } else if (cmd === 'h2') document.execCommand('formatBlock', false, 'h2');
  else if (cmd === 'p') document.execCommand('formatBlock', false, 'div');
  else if (cmd === 'todo') return memoTodo();
  else if (cmd === 'date') document.execCommand('insertText', false, memoFmt(Date.now()));
  else if (cmd === 'file') {
    window.api.memo.pickFiles().then((r) => (r.ok ? memoInsertAtts(r.data) : toast(r.error)));
    return;
  } else if (cmd === 'painter') return memoPainter(!MEMO.painter);
  else if (cmd === 'pastetext') return memoPaste('text');
  else if (cmd === 'img') {
    const f = document.createElement('input');
    f.type = 'file';
    f.accept = 'image/*';
    f.multiple = true;
    f.onchange = () => memoInsertFiles(f.files);
    f.click();
    return;
  }
  else document.execCommand(cmd);
  memoSaveSoon();
}
function bindMemoTab() {
  const v = $('#memoView');
  v.addEventListener('click', (e) => {
    const t = e.target;
    if (t.closest('[data-mcoadd]')) return memoAddCo();
    if (t.closest('[data-mnoteadd]')) return memoAddNote();
    const c = t.closest('[data-mco]');
    if (c) {
      memoFlush();
      const M = memoData();
      M.sel.co = c.dataset.mco;
      M.sel.note = memoNotesOf(M.sel.co)[0]?.id || null;
      MEMO.q = '';
      return renderMemoTab();
    }
    const n = t.closest('[data-mnote]');
    if (n) {
      memoFlush();
      const M = memoData();
      M.sel.note = n.dataset.mnote;
      if (!MEMO.q) M.sel.co = M.notes.find((x) => x.id === M.sel.note)?.coId || M.sel.co;
      return renderMemoTab();
    }
    const b = t.closest('[data-cmd]');
    if (b) return memoCmd(b.dataset.cmd);
    if (t.closest('[data-mnotedel]')) {
      const M = memoData();
      const note = M.notes.find((x) => x.id === M.sel.note);
      if (!note) return;
      return choose('노트 삭제', `"${note.title || '제목 없음'}" 노트를 지울까요? 되돌릴 수 없습니다.`, [{ label: '삭제', value: true, cls: 'danger' }]).then((ok) => {
        if (!ok) return;
        const list = memoNotesOf(note.coId);
        const i = list.indexOf(note);
        M.notes = M.notes.filter((x) => x.id !== note.id);
        queueMemoCleanup([note]);
        M.sel.note = (list[i + 1] || list[i - 1])?.id || null; // 바로 아래 노트로
        save();
        renderMemoTab();
      });
    }
    // 체크박스: 눌러서 완료 표시 (저장되도록 속성으로 남김)
    if (t.matches('.mbox-c input[type=checkbox]')) {
      t.toggleAttribute('checked', t.checked);
      memoSaveSoon();
    }
  });
  v.addEventListener('contextmenu', (e) => {
    // 글상자 위 막대(또는 테두리) 오른쪽 클릭: 삭제·복제
    const bh = e.target.closest('.mbox-h, .mbox-r');
    if (bh) {
      e.preventDefault();
      return memoBoxMenu(bh.closest('.mbox'), e.clientX, e.clientY);
    }
    const chip = e.target.closest('.matt');
    if (chip) {
      e.preventDefault();
      return memoAttMenu(chip, e.clientX, e.clientY);
    }
    if (e.target.closest('.mbox-c')) {
      e.preventDefault();
      return memoEditMenu(e.clientX, e.clientY);
    }
    const c = e.target.closest('[data-mco]');
    if (!c) return;
    e.preventDefault();
    const co = memoData().cos.find((x) => x.id === c.dataset.mco);
    if (co) memoCoMenu(co);
  });
  v.addEventListener('mousedown', (e) => {
    if (e.target.closest('[data-cmd]')) e.preventDefault(); // 도구를 눌러도 글 선택이 풀리지 않게
  });
  v.addEventListener('input', (e) => {
    if (e.target.classList?.contains('mbox-c')) {
      memoCanvasSize();
      return memoSaveSoon();
    }
    if (e.target.id === 'memoTitle') return memoSaveSoon();
    if (e.target.id === 'memoQ') {
      MEMO.q = e.target.value;
      const pos = e.target.selectionStart;
      renderMemoTab();
      const q = $('#memoQ');
      q.focus();
      q.setSelectionRange(pos, pos);
    }
  });
  v.addEventListener('change', (e) => {
    if (e.target.matches('[data-mmove]')) {
      memoFlush();
      const M = memoData();
      const n = M.notes.find((x) => x.id === M.sel.note);
      if (!n) return;
      n.coId = e.target.value;
      M.sel.co = n.coId;
      save();
      renderMemoTab();
    }
  });
  v.addEventListener('keydown', (e) => {
    if (e.target.id === 'memoTitle' && e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      memoBox()?.focus();
      return;
    }
    if (e.key === 'Escape' && MEMO.painter) return memoPainter(false);
    if (!e.target.classList?.contains('mbox-c')) return;
    const k = e.key.toLowerCase();
    if (e.ctrlKey && e.shiftKey && !e.altKey && k === 'c') {
      e.preventDefault();
      MEMO.fmt = memoFmtAt();
      return toast('서식을 복사했습니다. 바꿀 글자를 선택하고 Ctrl+Shift+V');
    }
    if (e.ctrlKey && e.shiftKey && !e.altKey && k === 'v') {
      e.preventDefault();
      if (!memoFmtApply(MEMO.fmt)) toast(MEMO.fmt ? '서식을 바꿀 글자를 먼저 선택하세요.' : '먼저 Ctrl+Shift+C로 서식을 복사하세요.');
      return;
    }
    if (e.ctrlKey && e.altKey && k === 'v') {
      e.preventDefault();
      return memoPaste('text');
    }
    if (e.ctrlKey && e.key === '1') {
      e.preventDefault();
      memoTodo();
    } else if (e.ctrlKey && e.altKey && (e.key === 'h' || e.key === 'H')) {
      e.preventDefault();
      memoCmd('mark');
    } else if (e.altKey && e.shiftKey && (e.key === 'd' || e.key === 'D')) {
      e.preventDefault();
      memoCmd('date');
    } else if (e.key === 'Tab') {
      e.preventDefault();
      document.execCommand(e.shiftKey ? 'outdent' : 'indent');
      memoSaveSoon();
    }
  });
  v.addEventListener('paste', (e) => {
    if (e.target.closest?.('.mbox-c') == null) return;
    const dt = e.clipboardData;
    const files = [...(dt?.files || [])];
    const html = dt?.getData('text/html');
    // 캡처한 그림·탐색기에서 복사한 파일 (글 없이 파일만 복사된 경우)
    if (files.length && !(html && /<(p|div|table|span)\b/i.test(html))) {
      e.preventDefault();
      memoInsertFiles(files);
      return;
    }
    if (!html) return; // 글자만 있으면 기본 동작
    e.preventDefault();
    document.execCommand('insertHTML', false, memoClean(html));
    memoSaveDataImgs();
  });
  // 끌어서 순서 바꾸기: 회사 목록 · 노트 목록 (노트를 왼쪽 회사 위에 놓으면 그 회사로 옮김)
  let drag = null;
  const clearMarks = () => $$('.memo .dropb, .memo .dropa, .memo .dropin').forEach((x) => x.classList.remove('dropb', 'dropa', 'dropin'));
  v.addEventListener('dragstart', (e) => {
    const co = e.target.closest?.('[data-mco]');
    const pg = e.target.closest?.('[data-mnote]');
    if (co) drag = { kind: 'co', id: co.dataset.mco };
    else if (pg && pg.draggable) drag = { kind: 'note', id: pg.dataset.mnote };
    else return;
    memoFlush();
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', '');
    setTimeout(() => (co || pg).classList.add('dragging'));
  });
  v.addEventListener('dragend', () => {
    drag = null;
    clearMarks();
    $$('.memo .dragging').forEach((x) => x.classList.remove('dragging'));
  });
  const target = (e) => {
    if (!drag) return null;
    const co = e.target.closest?.('[data-mco]');
    const pg = e.target.closest?.('[data-mnote]');
    if (drag.kind === 'co' && co && co.dataset.mco !== drag.id) return { el: co, id: co.dataset.mco, mode: 'order' };
    if (drag.kind === 'note' && pg && pg.dataset.mnote !== drag.id) return { el: pg, id: pg.dataset.mnote, mode: 'order' };
    if (drag.kind === 'note' && co) return { el: co, id: co.dataset.mco, mode: 'move' };
    return null;
  };
  v.addEventListener('dragover', (e) => {
    const t = target(e);
    if (!t) return;
    e.preventDefault();
    clearMarks();
    if (t.mode === 'move') t.el.classList.add('dropin');
    else {
      const r = t.el.getBoundingClientRect();
      t.el.classList.add(e.clientY < r.top + r.height / 2 ? 'dropb' : 'dropa');
    }
  });
  v.addEventListener('drop', (e) => {
    const t = target(e);
    if (!t) return;
    e.preventDefault();
    e.stopPropagation();
    const M = memoData();
    const r = t.el.getBoundingClientRect();
    const after = e.clientY >= r.top + r.height / 2;
    if (drag.kind === 'co') {
      const a = M.cos.find((x) => x.id === drag.id);
      M.cos = M.cos.filter((x) => x !== a);
      const i = M.cos.findIndex((x) => x.id === t.id);
      M.cos.splice(i + (after ? 1 : 0), 0, a);
    } else {
      const n = M.notes.find((x) => x.id === drag.id);
      if (t.mode === 'move') {
        n.coId = t.id;
        n.order = Math.min(0, ...memoNotesOf(t.id).filter((x) => x !== n).map((x) => x.order)) - 1;
        M.sel.co = t.id;
        M.sel.note = n.id;
        toast(`${M.cos.find((c) => c.id === t.id)?.name}(으)로 옮겼습니다.`);
      } else {
        const list = memoNotesOf(n.coId).filter((x) => x !== n);
        const i = list.findIndex((x) => x.id === t.id);
        list.splice(i + (after ? 1 : 0), 0, n);
        list.forEach((x, k) => (x.order = k));
      }
    }
    drag = null;
    clearMarks();
    save();
    renderMemoTab();
  });
  v.addEventListener('dblclick', (e) => {
    const chip = e.target.closest?.('.matt');
    if (chip) memoAttOpen(chip.dataset.matt);
  });
  v.addEventListener('mouseup', (e) => {
    if (!MEMO.painter || !e.target.closest?.('.mbox-c')) return;
    setTimeout(() => {
      if (memoFmtApply(MEMO.painter)) memoPainter(false);
    }, 0);
  });
  v.addEventListener('focusin', (e) => {
    if (e.target.classList?.contains('mbox-c')) MEMO.box = e.target;
  });
  // 빈 곳 누르면 그 자리에 새 글상자 (원노트처럼)
  v.addEventListener('mousedown', (e) => {
    const cv = e.target.closest?.('#memoCanvas');
    if (!cv || e.button !== 0) return;
    if (e.target === cv || e.target.classList.contains('memo-hint')) {
      e.preventDefault();
      memoFlush();
      const r = cv.getBoundingClientRect();
      memoNewBox(e.clientX - r.left - 4, e.clientY - r.top - 10);
      return;
    }
    // 글상자 옮기기(위 막대) · 폭 조절(오른쪽 끝)
    const hd = e.target.closest('.mbox-h, .mbox-r');
    if (!hd) return;
    e.preventDefault();
    const box = hd.closest('.mbox');
    const sx = e.clientX;
    const sy = e.clientY;
    const ox = box.offsetLeft;
    const oy = box.offsetTop;
    const ow = box.offsetWidth;
    const move = hd.classList.contains('mbox-h');
    box.classList.add('drag');
    const mm = (ev) => {
      if (move) {
        box.style.left = `${Math.max(0, ox + ev.clientX - sx)}px`;
        box.style.top = `${Math.max(0, oy + ev.clientY - sy)}px`;
      } else box.style.width = `${Math.max(160, ow + ev.clientX - sx)}px`;
    };
    const up = () => {
      document.removeEventListener('mousemove', mm);
      document.removeEventListener('mouseup', up);
      box.classList.remove('drag');
      memoCanvasSize();
      memoSaveSoon();
    };
    document.addEventListener('mousemove', mm);
    document.addEventListener('mouseup', up);
  });
  // 비어 있는 글상자는 다른 곳을 누르면 사라짐
  v.addEventListener('focusout', (e) => {
    const c = e.target.classList?.contains('mbox-c') ? e.target : null;
    if (!c) return;
    setTimeout(() => {
      if (c.isConnected && !c.contains(document.activeElement) && !c.innerHTML.replace(/<br\s*\/?>|&nbsp;|\s/g, '') && !$('#memoImgBar')) {
        c.closest('.mbox').remove();
        memoSaveSoon();
      }
    }, 150);
  });
  v.addEventListener('dragover', (e) => {
    if (e.target.closest?.('#memoCanvas') && [...(e.dataTransfer?.items || [])].some((i) => i.kind === 'file')) e.preventDefault();
  });
  v.addEventListener('drop', (e) => {
    const cv = e.target.closest?.('#memoCanvas');
    if (!cv) return;
    const files = [...(e.dataTransfer?.files || [])];
    if (!files.length) return;
    e.preventDefault();
    // 빈 곳에 놓으면 그 자리에 새 글상자
    if (!e.target.closest('.mbox-c')) {
      const r = cv.getBoundingClientRect();
      memoNewBox(e.clientX - r.left, e.clientY - r.top);
      return memoInsertFiles(files);
    }
    // 놓은 곳에 커서를 두고 넣음
    const r = document.caretRangeFromPoint?.(e.clientX, e.clientY);
    if (r) {
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(r);
    }
    memoInsertFiles(files);
  });
  v.addEventListener('click', (e) => {
    const im = e.target.closest?.('.mbox-c img');
    if (im) return memoImgBar(im);
    if (!e.target.closest?.('#memoImgBar')) memoImgBar(null);
  });
  window.addEventListener('beforeunload', memoFlush);
}

function openTeamView(date) {
  if (!S.data.team?.parsed) {
    toast('먼저 위쪽 "팀 일정" 탭으로 팀 일정표 엑셀을 가져오세요.');
    return;
  }
  let cur = date;
  const { el, close } = openModal('<div id="tvBody"></div>', { cls: 'xwide' });
  const draw = () => {
    $('#tvBody', el).innerHTML = `
      <div class="mhead"><h1>팀원 일정</h1>
        <div class="row gap4"><button type="button" class="btn sq" data-w="-7" aria-label="이전 주">‹</button><button type="button" class="btn" data-w="0">${h(D.shortLabel(date))}</button><button type="button" class="btn sq" data-w="7" aria-label="다음 주">›</button></div>
        <button type="button" class="btn ghost icon" data-close aria-label="닫기">✕</button></div>
      <div class="mbody" style="padding:12px 16px">${teamTableHtml(cur, date)}</div>`;
  };
  draw();
  el.addEventListener('click', (e) => {
    if (e.target.closest('[data-close]')) return close();
    const te = e.target.closest('[data-tedit]');
    if (te) {
      const [pi, name, ei] = te.dataset.tedit.split('|');
      return editTeamEntry(+pi, name, +ei, draw);
    }
    const w = e.target.closest('[data-w]');
    if (w) {
      cur = +w.dataset.w === 0 ? date : D.addDays(cur, +w.dataset.w);
      draw();
    }
  });
}

/* 팀 일정표 항목 수정 (회사 이름·업무 내용). 원문 기준으로 기억해 두었다가 다시 가져와도 그대로 적용 */
const teamEditKey = (name, orig, start) => `${name}|${orig}|${start}`;
/* ───── 일정 탭 참여자 → 팀 일정에 추가 ─────
   일정의 참여 인원 중 팀원이 있으면 그 팀원의 팀 일정에도 넣는다.
   그 날짜에 같은 회사 일정이 이미 있으면 넣지 않음. 엑셀을 다시 가져와도 유지되도록 따로 보관(S.data.teamAdds). */
function teamNames() {
  return new Set((S.data.team?.parsed || []).flatMap((p) => p.people.map((x) => x.name)));
}
/** 제목 → 팀 일정에 쓸 회사 이름 / 업무 ("월드와이드브랜즈 기말감사" → 회사·업무) */
function splitTitle(title) {
  const t = String(title || '').replace(/^\s*[\[(][^\])]*[\])]\s*/, '').trim();
  // 끝이 업무 이름(기말감사, 재고실사, 검토, 미팅 등)일 때만 회사 / 업무로 나눔. "팀 워크숍" 같은 건 그대로
  const w = t.split(/\s+/);
  if (w.length < 2 || !/(감사|실사|검토|입회|조사|평가|미팅|회의|방문|인터뷰|보고|업무)$/.test(w[w.length - 1])) return { text: t, work: '' };
  // "중간 감사"처럼 마지막 말이 짧으면 앞말까지 업무로
  const n = w[w.length - 1].length <= 2 && w.length >= 3 ? 2 : 1;
  return { text: w.slice(0, -n).join(' ').replace(/^주식회사\s+|\s+주식회사$/g, ''), work: w.slice(-n).join(' ') };
}
/** 엑셀에서 가져온 팀 일정에 '일정 탭에서 넣은 것'을 다시 끼워 넣음 */
function applyTeamAdds(parsed) {
  for (const p of parsed) for (const person of p.people) person.entries = person.entries.filter((e) => !e.added);
  for (const a of S.data.teamAdds || []) {
    const sheet = parsed.find((p) => a.start <= p.to && a.end >= p.from && p.people.some((x) => x.name === a.name)) || parsed.find((p) => p.people.some((x) => x.name === a.name));
    const person = sheet?.people.find((x) => x.name === a.name);
    if (person) person.entries.push({ raw: a.text, text: a.text, work: a.work || '', lead: false, start: a.start, end: a.end, added: a.key });
  }
  return parsed;
}
/** 일정 하나(key)에 맞춰 팀 일정 추가분을 다시 계산. 반환: 새로 넣은 사람 이름 */
function syncTeamAdds(key, ev) {
  const team = S.data.team?.parsed;
  const before = (S.data.teamAdds || []).filter((a) => a.key === key);
  S.data.teamAdds = (S.data.teamAdds || []).filter((a) => a.key !== key);
  const added = [];
  if (team && ev && !ev.team && (!ev.repeat || ev.repeat === 'none')) {
    const names = teamNames();
    const start = ev.date;
    const end = ev.endDate && ev.endDate > ev.date ? ev.endDate : ev.date;
    const { text, work } = splitTitle(ev.title);
    for (const name of new Set(ev.people || [])) {
      if (!names.has(name) || !text) continue;
      // 그 기간에 같은 회사 일정이 이미 있으면 넣지 않음 (다른 회사 일정만 있으면 함께 넣음)
      const has = team.some((p) =>
        p.people.some((x) => x.name === name && x.entries.some((e) => !e.added && e.start <= end && e.end >= start && (sameClient(e.text, text) || sameClient(e.orig || e.text, ev.title))))
      );
      if (has) continue;
      S.data.teamAdds.push({ key, name, text, work, start, end, at: Date.now() });
      if (!before.some((b) => b.name === name)) added.push(name);
    }
  }
  const changed = JSON.stringify(before.map((a) => [a.name, a.text, a.start, a.end])) !== JSON.stringify(S.data.teamAdds.filter((a) => a.key === key).map((a) => [a.name, a.text, a.start, a.end]));
  if (changed && team) {
    applyTeamEdits(applyTeamAdds(team));
    S.data.team.uploadedAt = null;
    if (S.g.connected && S.g.drive) uploadTeamForPhone(false, true);
  }
  return added;
}
function applyTeamEdits(parsed) {
  const ed = S.data.teamEdits || {};
  for (const p of parsed)
    for (const person of p.people)
      for (const e of person.entries) {
        const x = ed[teamEditKey(person.name, e.orig || e.text, e.start)];
        if (!x) continue;
        if (!e.orig) e.orig = e.text;
        e.text = x.text || e.orig;
        e.work = x.work || '';
      }
  return parsed;
}
function editTeamEntry(pi, name, ei, redraw) {
  const p = S.data.team.parsed[pi];
  const person = p?.people.find((x) => x.name === name);
  const it = person?.entries[ei];
  if (!it) return;
  const orig = it.orig || it.text;
  const norm = (x) => String(x || '').replace(/\s+/g, '');
  // 같은 회사(원문)·겹치는 기간의 다른 팀원 일정
  const mates = [];
  for (const o of p.people) {
    if (o === person) continue;
    o.entries.forEach((oe, k) => {
      if (norm(oe.orig || oe.text) === norm(orig) && oe.start <= it.end && it.start <= oe.end) mates.push({ o, oe, k });
    });
  }
  const { el, close } = openModal(
    `<div class="mhead"><h1>팀 일정 수정</h1><button type="button" class="btn ghost icon" data-x aria-label="닫기">✕</button></div>
     <div class="mbody">
       <div class="small muted" style="margin-bottom:10px">${h(name)} · ${h(D.shortLabel(it.start))}${it.end !== it.start ? ` ~ ${h(D.shortLabel(it.end))}` : ''}${it.lead ? ' · 인차지' : ''}${it.orig ? ` · 엑셀 원문: ${h(it.orig)}` : ''}</div>
       <div class="fld"><label class="lbl" for="te-c">회사 이름</label><input class="inp" id="te-c" value="${h(it.text)}"></div>
       <div class="fld" style="margin-top:10px"><label class="lbl" for="te-w">업무 내용</label><input class="inp" id="te-w" value="${h(it.work || '')}" placeholder="${h(p.workType ? `${p.workType} (일정표 기본값)` : '예: 중간감사, 재고실사')}"></div>
       ${mates.length ? `<label class="checkline small" style="margin-top:12px"><input type="checkbox" id="te-all" checked>같은 일정의 다른 팀원에게도 적용 (${h(mates.map((m) => m.o.name).join(', '))})</label>` : ''}
       <div class="note" style="margin-top:8px">수정 내용은 이 PC에 기억되어 팀 일정표를 다시 가져와도 그대로 적용됩니다. 내 일정은 다음에 팀 일정표를 가져올 때 캘린더 제목에 반영됩니다.</div>
     </div>
     <div class="mfoot">${it.orig ? '<button type="button" class="btn" data-reset>원래대로</button>' : ''}<div class="spacer"></div><button type="button" class="btn" data-x>취소</button><button type="button" class="btn primary" data-save>저장</button></div>`,
    { cls: 'narrow' }
  );
  setTimeout(() => $('#te-c', el)?.focus(), 0);
  const commit = (text, work) => {
    S.data.teamEdits ||= {};
    const targets = [{ o: person, oe: it }, ...($('#te-all', el)?.checked ? mates : [])];
    for (const { o, oe } of targets) {
      const og = oe.orig || oe.text;
      const k = teamEditKey(o.name, og, oe.start);
      if ((text === og || !text) && !work) {
        delete S.data.teamEdits[k];
        oe.text = og;
        delete oe.orig;
        delete oe.work;
      } else {
        S.data.teamEdits[k] = { text: text || og, work };
        oe.orig = og;
        oe.text = text || og;
        oe.work = work;
      }
    }
    save();
    S.data.team.uploadedAt = null;
    uploadTeamForPhone(false, false);
    close();
    redraw();
    toast('팀 일정을 수정했습니다.');
  };
  el.addEventListener('click', (e) => {
    if (e.target.closest('[data-x]')) return close();
    if (e.target.closest('[data-reset]')) return commit('', '');
    if (e.target.closest('[data-save]')) return commit($('#te-c', el).value.trim(), $('#te-w', el).value.trim());
  });
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing && e.target.matches('input.inp')) {
      e.preventDefault();
      $('[data-save]', el).click();
    }
  });
}

function bindDrag() {
  const body = $('#calBody');
  // 날짜에서 오른쪽 클릭 → 팀원 일정 보기
  body.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const d = dateAtPoint(e.clientX, e.clientY);
    if (d) openTeamView(d);
  });
  body.addEventListener('dragstart', (e) => {
    const chip = e.target.closest('[data-item][draggable="true"]');
    if (!chip) return;
    const it = S.items.get(chip.dataset.item);
    if (!it) return;
    drag.item = it;
    drag.from = dateAtPoint(e.clientX, e.clientY) || it.date;
    // 여러 날 막대에서 잡은 위치가 일정 범위를 벗어나면 시작일 기준
    if (drag.from < it.date || drag.from > it.endDate) drag.from = it.date;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', it.title);
    chip.classList.add('dragging');
  });
  body.addEventListener('dragover', (e) => {
    if (!drag.item) return;
    const d = dateAtPoint(e.clientX, e.clientY);
    if (!d) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    markDrop(d);
  });
  body.addEventListener('dragleave', (e) => {
    if (!body.contains(e.relatedTarget)) markDrop(null);
  });
  body.addEventListener('drop', (e) => {
    if (!drag.item) return;
    e.preventDefault();
    const d = dateAtPoint(e.clientX, e.clientY);
    const it = drag.item;
    const from = drag.from;
    drag.item = null;
    markDrop(null);
    if (d && from) moveItem(it, D.diffDays(from, d));
  });
  body.addEventListener('dragend', () => {
    drag.item = null;
    markDrop(null);
    $$('#calBody .dragging').forEach((x) => x.classList.remove('dragging'));
  });
}

/* ───────────── 이벤트 연결 ───────────── */
function bind() {
  $('#btnPrev').onclick = () => move(-1);
  $('#btnNext').onclick = () => move(1);
  $('#btnPrevYear').onclick = () => moveYear(-1);
  $('#btnNextYear').onclick = () => moveYear(1);
  $('#btnToday').onclick = () => {
    S.cursor = D.today();
    renderCalendar();
    maybeRefresh();
  };
  $$('.seg button').forEach((b) => {
    b.onclick = () => {
      S.view = b.dataset.view;
      renderCalendar();
      maybeRefresh();
    };
  });
  const bti = $('#btnTeamImport');
  if (bti) bti.onclick = () => importTeam();
  const bm = $('#btnMail');
  if (bm) bm.onclick = () => openMailDialog();
  $('#btnAddEvent').onclick = () => openEventDialog({ date: S.view === 'month' && S.cursor.slice(0, 7) !== D.today().slice(0, 7) ? S.cursor : S.view === 'month' ? D.today() : S.cursor });
  $('#btnSync').onclick = () => {
    S.gRange = null;
    refreshGoogle();
  };
  $('#btnSettings').onclick = openSettings;
  $('#chkLunar').onchange = (e) => {
    settings().showLunar = e.target.checked;
    save();
    renderCalendar();
  };

  bindDrag();
  $('#calBody').addEventListener('click', (e) => {
    const goday = e.target.closest('[data-goday]');
    if (goday) {
      S.cursor = goday.dataset.goday;
      S.view = 'day';
      renderCalendar();
      return;
    }
    const chip = e.target.closest('[data-item]');
    if (chip) {
      const it = S.items.get(chip.dataset.item);
      if (!it) return;
      if (it.kind === 'event') openEventDialog({ ev: it.ev, occ: it.date });
      else if (it.kind === 'gevent') openEventDialog({ g: it.g });
      else if (it.kind === 'todo') openTodoDialog(it.t);
      return;
    }
    const cell = e.target.closest('[data-date]');
    if (cell && !e.target.closest('.chip')) openEventDialog({ date: cell.dataset.date });
  });
  $('#calBody').addEventListener('wheel', (e) => {
    if (S.view !== 'month' || Math.abs(e.deltaY) < 30) return;
    const el = $('#calBody');
    if (el.scrollHeight > el.clientHeight + 4) return;
    move(e.deltaY > 0 ? 1 : -1);
  }, { passive: true });

  $('#quickForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const inp = $('#quick');
    if (!inp.value.trim()) return;
    addQuickTodo(inp.value);
    inp.value = '';
  });
  $('#btnTodoDialog').onclick = () => {
    const v = $('#quick').value.trim();
    const p = v ? parseQuickAdd(v) : null;
    openTodoDialog(null, p ? { title: p.title, due: p.due, repeat: p.repeat } : null);
    $('#quick').value = '';
  };
  $('#todoTabs').addEventListener('click', (e) => {
    const b = e.target.closest('[data-tab]');
    if (!b) return;
    S.tab = b.dataset.tab;
    renderTodos();
  });
  const list = $('#todoList');
  list.addEventListener('change', (e) => {
    const t = e.target;
    if (t.dataset.check) toggleTodo(t.dataset.check, t.checked);
    else if (t.dataset.subcheck) {
      const [tid, sid] = t.dataset.subcheck.split('|');
      const td = S.data.todos.find((x) => x.id === tid);
      const s = td?.subtasks?.find((x) => x.id === sid);
      if (s) {
        s.done = t.checked;
        save();
        renderAll();
      }
    }
  });
  list.addEventListener('click', (e) => {
    const tb = e.target.closest('[data-todo]');
    if (tb) {
      const t = S.data.todos.find((x) => x.id === tb.dataset.todo);
      if (t) openTodoDialog(t);
      return;
    }
    const col = e.target.closest('[data-collapse]');
    if (col) {
      const t = S.data.todos.find((x) => x.id === col.dataset.collapse);
      t.collapsed = !t.collapsed;
      save();
      renderTodos();
      return;
    }
    const sa = e.target.closest('[data-subadd]');
    if (sa) {
      S.openSubAdd = S.openSubAdd === sa.dataset.subadd ? null : sa.dataset.subadd;
      renderTodos();
      return;
    }
    const sd = e.target.closest('[data-subdel]');
    if (sd) {
      const [tid, sid] = sd.dataset.subdel.split('|');
      const td = S.data.todos.find((x) => x.id === tid);
      td.subtasks = td.subtasks.filter((s) => s.id !== sid);
      save();
      renderAll();
      return;
    }
    if (e.target.id === 'btnShowDone') {
      S.showDone = !S.showDone;
      renderTodos();
      return;
    }
    // 빈 곳 클릭 → 새 할 일
    if (!e.target.closest('.trow, .subs, button, input, a, label')) openTodoDialog();
  });
  list.addEventListener('keydown', (e) => {
    const t = e.target;
    if (!t.dataset.subnew) return;
    if (e.key === 'Escape') {
      S.openSubAdd = null;
      renderTodos();
      return;
    }
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const v = t.value.trim();
    if (!v) return;
    const td = S.data.todos.find((x) => x.id === t.dataset.subnew);
    td.subtasks = [...(td.subtasks || []), { id: uid(), title: v, done: false }];
    td.collapsed = false;
    S.openSubAdd = td.id;
    save();
    renderAll();
  });

  document.addEventListener('keydown', (e) => {
    if ($('#modalRoot').children.length) return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (e.key === 'ArrowLeft') move(-1);
    else if (e.key === 'ArrowRight') move(1);
    else if (e.key === 'n' || e.key === 'N') {
      e.preventDefault();
      openEventDialog({ date: S.view === 'month' ? D.today() : S.cursor });
    } else if (e.key === 't' || e.key === 'T') {
      e.preventDefault();
      $('#quick').focus();
    }
  });
}

function moveYear(dir) {
  const { y, m, d } = D.parts(S.cursor);
  const ny = y + dir;
  S.cursor = D.make(ny, m, Math.min(d, D.daysInMonth(ny, m)));
  renderCalendar();
  maybeRefresh();
}

function move(dir) {
  if (S.view === 'month') {
    const { y, m } = D.parts(S.cursor);
    const n = D.addMonths(y, m, dir);
    S.cursor = D.make(n.y, n.m, 1);
  } else if (S.view === 'week') S.cursor = D.addDays(S.cursor, 7 * dir);
  else S.cursor = D.addDays(S.cursor, dir);
  renderCalendar();
  maybeRefresh();
}

/* ───────────── 시작 ───────────── */
async function init() {
  const d = await window.api.load();
  if (!d) return; // 시작 실패 시 메인에서 경고 후 종료. 동기화·저장·정리 금지
  d.events ||= [];
  d.todos ||= [];
  if (!d.history) {
    d.history = {};
    S.data = d;
    for (const ev of d.events) remember(ev.title, ev.place, ev.people, ev.updatedAt || ev.createdAt || 0);
  }
  d.settings = { ...DEFAULT_SETTINGS, ...(d.settings || {}) };
  for (const t of d.todos) t.subtasks ||= [];
  S.data = d;
  const st = await window.api.google.status();
  if (st.ok) S.g = st.data;
  if (ensureFixed()) save();
  bind();
  renderAll();
  S.appVersion = await window.api.version();
  window.api.info?.().then((inf) => {
    if (inf?.patchError) toast(`변경사항을 적용하지 못해 이전 버전으로 실행했습니다: ${inf.patchError}`);
    else if (inf?.relaunched) toast(`변경사항을 적용했습니다 (버전 ${S.appVersion}).`);
  });
  S.update = await window.api.update.state();
  renderUpdate();
  window.api.update.onState((u) => {
    const was = S.update?.status;
    S.update = u;
    renderUpdate();
    if (u.status === 'ready' && was !== 'ready') toast(`새 버전 ${u.version}이 준비되었습니다. 프로그램을 닫으면 자동으로 설치됩니다.`);
  });
  $('#btnUpdate').onclick = () => (S.patchReady ? window.api.patch.apply() : window.api.update.install());
  S.patchReady = await window.api.patch.state();
  renderUpdate();
  window.api.patch.onReady((v) => {
    S.patchReady = v;
    renderUpdate();
    toast(`변경사항(${v})이 준비되었습니다. 상단의 "변경사항 적용"을 누르면 바로 반영됩니다.`);
  });
  if (S.g.connected) refreshGoogle();
  if (S.g.connected && S.g.tasks) {
    window.api.push.init().catch(() => {});
  }
  if (S.g.connected && S.data.team && !S.data.team.uploadedAt) {
    uploadTeamForPhone(false, true); // 아직 휴대폰으로 못 보냈으면 시작할 때 다시 시도
  }

  renderMailBadge();
  setKeywords(keywordsOf(kwStore()));
  setTimeout(() => syncKw(), 8000); // 휴대폰과 단어 목록 맞추기
  window.api.outlook.onPick?.(() => pickOutlookMail());
  window.api.clip?.onPick?.((d) => openClipChooser(d));
  bindMailView();
  bindTeamTab();
  bindAuditTab();
  bindMemoTab();
  bindContactsTab();
  ctAutoTick(); // 앱 시작 시 한 번 확인
  setInterval(ctAutoTick, 15 * 60 * 1000); // 15분마다 스케줄 확인
  window.api.memo.imgBase().then((r) => {
    if (r.ok) memoImgBase = r.data;
    if (!$('#memoView').hidden) renderMemoTab();
  });
  document.getElementById('aiMeter')?.addEventListener('click', () => openSettings('ai'));
  setTimeout(() => renderAiMeter(), 1500);
  window.api.calls?.onProgress?.((p) => {
    S.callInstall = `${p.step} ${p.total ? `${Math.round((p.got / p.total) * 100)}%` : `${Math.round(p.got / 1e6)}MB`}`;
    const el2 = document.getElementById('s-callst');
    if (el2) el2.textContent = S.callInstall;
  });
  setTimeout(() => mailState().enabled && scanMail(), 20000); // 시작 20초 뒤 첫 확인
  setInterval(() => mailState().enabled && scanMail(), 30 * 60 * 1000); // 30분마다
  setTimeout(loadCalls, 30000); // 통화 녹음: 시작 30초 뒤, 그 뒤 10분마다
  setInterval(loadCalls, 10 * 60 * 1000);

  let lastDay = D.today();
  setInterval(() => {
    checkAlarms();
    renderStatus();
    if (D.today() !== lastDay) {
      lastDay = D.today();
      if (ensureFixed()) save();
      renderAll();
    }
  }, 30000);
  setInterval(() => {
    if (S.g.connected && !S.syncing) refreshGoogle();
  }, 5 * 60000);
  window.addEventListener('focus', () => {
    if (S.g.connected && S.lastSync && Date.now() - S.lastSync > 60000) refreshGoogle();
  });
}

init();

/** 시작 시간을 고르면 종료 시간을 1시간 뒤로 자동 입력하고, 바뀐 칸을 잠깐 강조해 확인할 수 있게 한다 */
function autoEndTime(f, root, start) {
  if (!/^\d{1,2}:\d{2}/.test(start || '')) return;
  const [hh, mm] = start.split(':').map(Number);
  const m = Math.min(hh * 60 + mm + 60, 23 * 60 + 59);
  f.endTime = `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  const et = root.querySelector('#e-et');
  if (!et) return;
  et.value = f.endTime;
  et.classList.remove('autofilled');
  void et.offsetWidth;
  et.classList.add('autofilled');
}

/* ───────────── Outlook 메일 → 일정 후보 ───────────── */
function mailState() {
  S.data.mail ||= { enabled: false, days: 7, done: {}, cands: [], lastScan: null, lastError: null };
  return S.data.mail;
}
function renderMailBadge() {
  const b = $('#mailBadge');
  if (!b) return;
  const n = mailState().cands.length;
  b.hidden = !n;
  b.textContent = n;
}
const MAIL_ERR = {
  notRunning: 'Outlook이 실행 중이 아니어서 확인하지 못했습니다. Outlook을 켜 두거나 "지금 확인"을 누르세요.',
  noOutlook: 'PC에 설치된 Outlook을 찾지 못했습니다. 클래식 Outlook(Microsoft 365/Office)만 지원되며, "새 Outlook"은 지원되지 않습니다.',
};
let mailBusy = false;
const mailBodies = new Map();
async function scanMail(manual = false, quiet = false) {
  if (mailBusy) return;
  mailBusy = true;
  const m = mailState();
  S.mailLoading = true;
  if (mvVisible()) renderMailView();
  try {
    const r = await window.api.outlook.read({ days: Math.max(m.days, mvState().days), start: manual });
    const res = r.ok ? r.data : { ok: false, error: r.error };
    if (!res.ok) {
      m.lastError = MAIL_ERR[res.code] || `메일을 읽지 못했습니다: ${res.error || '알 수 없는 오류'}`;
      if (res.code === 'notRunning' && !manual) m.lastError = MAIL_ERR.notRunning;
      save();
      if (manual && !quiet) toast(m.lastError);
      return;
    }
    S.mailList = res.mails || [];
    S.mailDiag = res.diag || [];
    S.mailListAt = Date.now();
    sumCache.clear();
    const today = D.today();
    const nd = new Date();
    const now = `${today}T${String(nd.getHours()).padStart(2, '0')}:${String(nd.getMinutes()).padStart(2, '0')}`;
    // 처리한 후보 기록은 90일 지나면 정리
    const cut = Date.now() - 90 * 864e5;
    for (const [k, t] of Object.entries(m.done)) if (t < cut) delete m.done[k];
    const prev = new Set(m.cands.map((c) => c.key));
    const cands = [];
    mailBodies.clear(); // 본문은 저장하지 않고 메모리에만 (미리보기용)
    for (const mail of res.mails || []) {
      mailBodies.set(mail.id, { body: stripQuoted(mail.body || '').trim(), atts: [].concat(mail.attText || []) });
      for (const c of mailCandidates(mail, today, now)) {
        if (m.done[c.key]) continue;
        cands.push({ ...c, subject: mail.subject, from: mail.from, received: mail.received });
      }
    }
    m.cands = cands;
    m.lastScan = Date.now();
    m.lastError = null;
    save();
    renderMailBadge();
    const fresh = cands.filter((c) => !prev.has(c.key));
    if (fresh.length && !manual && m.notified !== fresh.map((c) => c.key).join()) {
      m.notified = fresh.map((c) => c.key).join();
      try {
        const n = new Notification('메일에서 일정 후보를 찾았습니다', { body: fresh.slice(0, 3).map((c) => `${mailWhen(c)} ${c.title}`).join('\n') });
        n.onclick = () => {
          window.api.focus?.();
          openMailDialog();
        };
      } catch {
        /* 알림 실패는 무시 */
      }
    }
    if (manual && !quiet) toast(cands.length ? `일정 후보 ${cands.length}건을 찾았습니다.` : '새 일정 후보가 없습니다.');
    refreshMailDialog?.();
  } finally {
    mailBusy = false;
    S.mailLoading = false;
    renderMailSumBadge();
    if (mvVisible()) renderMailView();
  }
}
function mailWhen(c) {
  const d = (x) => `${+x.slice(5, 7)}/${+x.slice(8, 10)}(${'일월화수목금토'[D.dow(x)]})`;
  let s = d(c.date);
  if (c.endDate && c.endDate !== c.date) s += ` ~ ${d(c.endDate)}`;
  if (c.startTime) s += ` ${c.startTime}${c.endTime ? `~${c.endTime}` : ''}`;
  return s;
}
let refreshMailDialog = null;
function openMailDialog() {
  const m = mailState();
  const { el, close } = openModal(
    `<div class="mhead"><h1>메일 일정 후보</h1><button type="button" class="btn ghost icon" data-x aria-label="닫기">✕</button></div>
     <div class="mbody" id="mailBody"></div>
     <div class="mfoot">
       <label class="checkline small"><input type="checkbox" id="mail-auto" ${m.enabled ? 'checked' : ''}>30분마다 자동 확인</label>
       <select class="inp small" id="mail-days" style="width:auto;height:32px">${[3, 7, 14, 30].map((d) => `<option value="${d}" ${m.days === d ? 'selected' : ''}>최근 ${d}일</option>`).join('')}</select>
       <div class="spacer"></div>
       <button type="button" class="btn" data-pick title="Outlook에서 선택하거나 열어 둔 메일로 일정·할 일 만들기 (Ctrl+Shift+D)">선택한 메일로…</button>
       <button type="button" class="btn" data-scan>지금 확인</button>
       <button type="button" class="btn primary" data-x>닫기</button>
     </div>`,
    {
      cls: 'wide',
      onClose: () => {
        refreshMailDialog = null;
        hidePeek(true);
      },
    }
  );
  const body = $('#mailBody', el);
  const draw = () => {
    const st = m.lastError
      ? `<div class="warn">${h(m.lastError)}</div>`
      : `<div class="note">${m.lastScan ? `마지막 확인: ${new Date(m.lastScan).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })} · ` : ''}PC의 Outlook 받은 편지함에서 날짜·시간이 적힌 메일(첨부 PDF·Word·한글 파일 포함)을 찾아 보여 줍니다. 메일 내용은 이 PC 안에서만 처리합니다.</div>`;
    const groups = new Map();
    for (const c of m.cands) {
      if (!groups.has(c.mailId)) groups.set(c.mailId, []);
      groups.get(c.mailId).push(c);
    }
    const list = [...groups.values()]
      .map(
        (cs) => `<div class="mailg" data-mid="${h(cs[0].mailId)}">
          <div class="mailh"><b>${h(cs[0].subject || '(제목 없음)')}</b><span class="small muted">${h(cs[0].from || '')} · ${h((cs[0].received || '').slice(5, 16).replace('T', ' ').replace('-', '/'))}</span></div>
          ${cs
            .map(
              (c) => `<div class="mailc">
                <div class="mailw"><span class="mwhen">${h(mailWhen(c))}</span>${c.meeting ? '<span class="tag">모임 요청</span>' : ''}${c.att ? `<span class="tag att" title="첨부 파일에서 찾음">📎 ${h(c.att)}</span>` : ''}${c.place ? `<span class="small muted">· ${h(c.place)}</span>` : ''}
                  ${c.why?.length ? `<div class="small muted">배운 단어로 찾음: ${h(c.why.join(', '))}</div>` : ''}
                  <div class="small muted msnip">${c.meeting ? h(c.snippet) : highlightHtml(c.snippet, c.hits, h)}</div></div>
                <button type="button" class="btn" data-mskip="${h(c.key)}">무시</button>
                <button type="button" class="btn primary" data-madd="${h(c.key)}">일정 추가</button>
              </div>`
            )
            .join('')}
        </div>`
      )
      .join('');
    body.innerHTML = st + (list || `<div class="empty">${m.lastScan ? '새 일정 후보가 없습니다.' : '"지금 확인"을 눌러 받은 편지함을 확인하세요.'}</div>`);
  };
  refreshMailDialog = draw;
  // 메일에 마우스를 올리면 본문 미리보기
  let peekTimer = null;
  body.addEventListener('mouseover', (e) => {
    const g = e.target.closest('.mailg');
    if (!g || e.target.closest('button')) return;
    if (peekEl && peekEl.dataset.mid === g.dataset.mid) return keepPeek();
    clearTimeout(peekTimer);
    peekTimer = setTimeout(() => showPeek(g), 350);
  });
  body.addEventListener('mouseout', (e) => {
    const g = e.target.closest('.mailg');
    if (g && !g.contains(e.relatedTarget)) {
      clearTimeout(peekTimer);
      hidePeek();
    }
  });
  draw();
  const markDone = (key) => {
    m.done[key] = Date.now();
    m.cands = m.cands.filter((c) => c.key !== key);
    save();
    renderMailBadge();
    draw();
  };
  el.addEventListener('change', (e) => {
    if (e.target.id === 'mail-auto') {
      m.enabled = e.target.checked;
      save();
      if (m.enabled) scanMail();
    } else if (e.target.id === 'mail-days') {
      m.days = +e.target.value;
      save();
    }
  });
  el.addEventListener('click', async (e) => {
    if (e.target.closest('[data-x]')) return close();
    if (e.target.closest('[data-pick]')) {
      close();
      return pickOutlookMail();
    }
    if (e.target.closest('[data-scan]')) {
      body.insertAdjacentHTML('afterbegin', '<div class="note" id="mail-wait">받은 편지함 확인 중… (Outlook이 꺼져 있으면 켜는 데 시간이 걸릴 수 있습니다)</div>');
      await scanMail(true);
      draw();
      return;
    }
    const sk = e.target.closest('[data-mskip]');
    if (sk) {
      penalizeWords(m.cands.find((c) => c.key === sk.dataset.mskip)?.why); // 배운 단어 때문에 잡힌 후보면 점수 나눠 깎기
      return markDone(sk.dataset.mskip);
    }
    const ad = e.target.closest('[data-madd]');
    if (ad) {
      const c = m.cands.find((x) => x.key === ad.dataset.madd);
      if (!c) return;
      const end1h = (t) => {
        const [hh, mm] = t.split(':').map(Number);
        const v = Math.min(hh * 60 + mm + 60, 23 * 60 + 59);
        return `${String(Math.floor(v / 60)).padStart(2, '0')}:${String(v % 60).padStart(2, '0')}`;
      };
      openEventDialog({
        date: c.date,
        preset: {
          title: c.title,
          date: c.date,
          endDate: c.endDate || c.date,
          allDay: c.allDay,
          startTime: c.startTime || '09:00',
          endTime: c.endTime || (c.startTime ? end1h(c.startTime) : '10:00'),
          place: c.place || '',
          memo: `메일: ${c.subject || ''}\n보낸 사람: ${c.from || ''} (${(c.received || '').slice(0, 16).replace('T', ' ')})${c.snippet && !c.meeting ? `\n${c.snippet}` : ''}`,
        },
        onSaved: () => markDone(c.key),
      });
    }
  });
}

/* 메일 본문 미리보기 (마우스 올림) */
let peekEl = null;
let peekHide = null;
function keepPeek() {
  clearTimeout(peekHide);
}
function hidePeek(now = false) {
  clearTimeout(peekHide);
  const go = () => {
    peekEl?.remove();
    peekEl = null;
  };
  if (now) go();
  else peekHide = setTimeout(go, 250); // 미리보기 창으로 옮겨 가 스크롤할 수 있게 잠깐 기다림
}
function showPeek(g) {
  hidePeek(true);
  const m = mailState();
  const cs = m.cands.filter((c) => c.mailId === g.dataset.mid);
  if (!cs.length) return;
  const mb = mailBodies.get(g.dataset.mid);
  const text = mb?.body;
  // 일정으로 잡은 근거(날짜·시간·일정 단어·장소)를 강조
  const hits = cs.flatMap((c) => c.hits || []);
  let html;
  if (text === undefined) html = '<div class="muted">본문은 [지금 확인] 후에 볼 수 있습니다. (메일 내용은 저장하지 않습니다)</div>';
  else if (!text) html = '<div class="muted">(본문 없음)</div>';
  else html = highlightHtml((text.length > 4000 ? `${text.slice(0, 4000)}…` : text).replace(/\n{3,}/g, '\n\n'), hits, h);
  // 첨부 파일 내용
  for (const a of mb?.atts || []) {
    const t = a.text.length > 3000 ? `${a.text.slice(0, 3000)}…` : a.text;
    html += `<div class="mp-att">📎 ${h(a.name)}</div>${highlightHtml(t.replace(/\n{3,}/g, '\n\n'), hits, h)}`;
  }
  const legend = '<div class="mp-lg"><mark class="hl-date">날짜</mark><mark class="hl-time">시간</mark><mark class="hl-key">일정 단어</mark><mark class="hl-place">장소</mark></div>';
  peekEl = document.createElement('div');
  peekEl.className = 'mailpeek';
  peekEl.dataset.mid = g.dataset.mid;
  peekEl.innerHTML = `<div class="mp-h"><b>${h(cs[0].subject || '(제목 없음)')}</b><span>${h(cs[0].from || '')} · ${h((cs[0].received || '').slice(0, 16).replace('T', ' '))}</span></div>${legend}<div class="mp-b">${html}</div>`;
  document.body.appendChild(peekEl);
  peekEl.addEventListener('mouseenter', keepPeek);
  peekEl.addEventListener('mouseleave', () => hidePeek());
  // 후보 창 옆(공간이 넓은 쪽)에 표시
  const r = g.getBoundingClientRect();
  const modal = g.closest('.modal')?.getBoundingClientRect() || r;
  const W = Math.min(440, Math.max(modal.left, innerWidth - modal.right) - 24);
  const pw = W >= 280 ? W : Math.min(440, innerWidth - 40);
  peekEl.style.width = `${pw}px`;
  const ph = Math.min(peekEl.offsetHeight, innerHeight - 40);
  let left;
  let top = Math.max(20, Math.min(r.top, innerHeight - ph - 20));
  if (W >= 280) left = modal.left > innerWidth - modal.right ? modal.left - pw - 12 : modal.right + 12;
  else {
    left = Math.max(20, Math.min(r.left, innerWidth - pw - 20));
    top = r.bottom + 6 + ph < innerHeight ? r.bottom + 6 : Math.max(20, r.top - ph - 6);
  }
  peekEl.style.left = `${left}px`;
  peekEl.style.top = `${top}px`;
}

/* ───────────── Outlook에서 고른 메일 → 일정 / 할 일 ───────────── */
let picking = false;
async function pickOutlookMail() {
  if (picking) return;
  picking = true;
  toast('Outlook에서 선택한 메일을 읽는 중…');
  try {
    const r = await window.api.outlook.selected();
    const res = r.ok ? r.data : { ok: false, error: r.error };
    if (!res.ok) {
      const msg = {
        notRunning: 'Outlook이 실행 중이 아닙니다. Outlook을 열고 메일을 선택한 뒤 다시 눌러 주세요.',
        noSelection: 'Outlook에서 메일을 하나 선택하거나 열어 두고 다시 눌러 주세요.',
        notMail: '선택한 항목이 메일이 아닙니다.',
        noOutlook: MAIL_ERR.noOutlook,
      }[res.code] || `메일을 읽지 못했습니다: ${res.error || '알 수 없는 오류'}`;
      toast(msg);
      return;
    }
    const mail = res.mails[0];
    mailBodies.set(mail.id, { body: stripQuoted(mail.body || '').trim(), atts: [].concat(mail.attText || []) });
    openPickedMail(mail);
  } finally {
    picking = false;
  }
}
function openPickedMail(mail) {
  const today = D.today();
  const nd = new Date();
  const now = `${today}T${String(nd.getHours()).padStart(2, '0')}:${String(nd.getMinutes()).padStart(2, '0')}`;
  const atts = [].concat(mail.attText || []);
  // 1) 자동 후보와 같은 기준 (모임 요청·본문·첨부) → 2) 없으면 날짜만 있어도 찾기
  let c = mailCandidates(mail, today, now)[0] || null;
  if (!c) {
    const full = [stripQuoted(mail.body || ''), ...atts.map((a) => a.text)].join('\n\n');
    const r = parseShared(full, today, now);
    if (r.found) c = { date: r.date, endDate: r.endDate, allDay: r.allDay, startTime: r.startTime, endTime: r.endTime, place: r.place, snippet: '' };
  }
  const subject = cleanSubject(mail.subject) || '(제목 없음)';
  const d = (x) => `${+x.slice(5, 7)}/${+x.slice(8, 10)}(${'일월화수목금토'[D.dow(x)]})`;
  const foundTxt = c
    ? `${d(c.date)}${c.endDate && c.endDate !== c.date ? ` ~ ${d(c.endDate)}` : ''}${c.startTime ? ` ${c.startTime}${c.endTime ? `~${c.endTime}` : ''}` : ' 종일'}${c.place ? ` · ${c.place}` : ''}${c.att ? ` (📎 ${c.att})` : ''}`
    : '날짜를 찾지 못했습니다. 다음 창에서 직접 고르세요.';
  const memo = `메일: ${mail.subject || ''}\n보낸 사람: ${mail.from || ''} (${(mail.received || '').slice(0, 16).replace('T', ' ')})${c?.snippet && !c.meeting ? `\n${c.snippet}` : ''}`;
  const { el, close } = openModal(
    `<div class="mhead"><h1>메일로 일정·할 일 만들기</h1><button type="button" class="btn ghost icon" data-x aria-label="닫기">✕</button></div>
     <div class="mbody">
       <div class="small muted">${h(mail.from || '')} · ${h((mail.received || '').slice(0, 16).replace('T', ' '))}${atts.length ? ` · 📎 ${atts.length}개 읽음` : ''}</div>
       <div class="fld" style="margin-top:10px"><label class="lbl" for="pk-t">제목</label><input class="inp" id="pk-t" value="${h(subject)}"></div>
       <div class="pk-found ${c ? '' : 'none'}"><b>찾은 날짜</b> ${h(foundTxt)}</div>
       <div class="pk-body">${c?.hits?.length ? highlightHtml(stripQuoted(mail.body || '').trim().slice(0, 2500), c.hits, h) : h(stripQuoted(mail.body || '').trim().slice(0, 2500))}</div>
     </div>
     <div class="mfoot"><span class="note">Ctrl+Shift+D로 언제든 열 수 있습니다</span><div class="spacer"></div>
       <button type="button" class="btn" data-x>취소</button>
       <button type="button" class="btn" data-mk="todo">할 일로</button>
       <button type="button" class="btn primary" data-mk="event">일정으로</button></div>`,
    { cls: 'wide' }
  );
  setTimeout(() => $('#pk-t', el)?.select(), 0);
  el.addEventListener('click', (e) => {
    if (e.target.closest('[data-x]')) return close();
    const b = e.target.closest('[data-mk]');
    if (!b) return;
    const title = $('#pk-t', el).value.trim() || subject;
    close();
    if (b.dataset.mk === 'event') {
      const st = c?.startTime || '09:00';
      const [hh, mm] = st.split(':').map(Number);
      const v = Math.min(hh * 60 + mm + 60, 23 * 60 + 59);
      const end1 = `${String(Math.floor(v / 60)).padStart(2, '0')}:${String(v % 60).padStart(2, '0')}`;
      openEventDialog({
        date: c?.date || today,
        preset: {
          title,
          date: c?.date || today,
          endDate: c?.endDate || c?.date || today,
          allDay: c ? c.allDay : true,
          startTime: st,
          endTime: c?.endTime || end1,
          place: c?.place || '',
          memo,
        },
        onSaved: () => c?.key && (mailState().done[c.key] = Date.now()),
      });
    } else {
      openTodoDialog(null, { title, due: c?.date || null, time: c?.startTime || '', memo });
    }
  });
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.id === 'pk-t' && !e.isComposing) {
      e.preventDefault();
      $('[data-mk="event"]', el).click();
    }
  });
}

/* ───────────── 내 일정 단어 (배우기 · 휴대폰과 공유) ───────────── */
function kwStore() {
  S.data.kw ||= { w: {}, off: {} };
  return S.data.kw;
}
let kwTimer = null;
function saveKw() {
  save();
  setKeywords(keywordsOf(kwStore()));
  clearTimeout(kwTimer);
  if (settings().syncKeywords === true) kwTimer = setTimeout(() => syncKw(true), 2500);
}
/** 드라이브(앱 전용 숨김 공간)의 목록과 합치기 */
async function syncKw(write = false) {
  if (settings().syncKeywords !== true || !S.g?.connected || !S.g?.drive) return;
  try {
    const r = await window.api.drive.load('keywords.json');
    if (!r.ok || settings().syncKeywords !== true) return;
    const remote = r.data ? JSON.parse(r.data) : {};
    const merged = mergeKeywords(kwStore(), remote);
    const changed = JSON.stringify(merged) !== JSON.stringify(remote);
    S.data.kw = merged;
    save();
    setKeywords(keywordsOf(merged));
    if (write || changed) await window.api.drive.save('keywords.json', JSON.stringify(merged));
  } catch {
    /* 오프라인 등: 이 PC 안에서만 */
  }
}
/** 회사 이름(일정 제목 첫 단어·팀 일정표 회사)은 배우지 않음 */
function companyNames() {
  const out = new Set();
  for (const e of S.data.events || []) {
    // "가나철강 중간감사"처럼 '회사 + 업무' 형태일 때만 첫 단어를 회사로 봄
    const [w, ...rest] = String(e.title || '').replace(/^(\(주\)|㈜|주식회사)\s*/, '').split(/\s+/);
    if (w && /감사|실사|검토|평가|자문|실무|결산|컨설팅|용역/.test(rest.join(' '))) out.add(w);
  }
  for (const p of S.data.team?.parsed || []) for (const person of p.people) for (const en of person.entries) out.add(en.text);
  return out;
}
function learnWords(title) {
  const ws = extractWords(title, companyNames());
  if (!ws.length) return;
  scoreWords(kwStore(), ws, +1);
  saveKw();
}
function penalizeWords(words) {
  if (!words?.length) return;
  scoreWords(kwStore(), words, -1);
  saveKw();
}


/* ───────────── 시간 선택 창 (스크롤 없이 한눈에: 오전/오후 · 1~12시 · 5분 단위) ───────────── */
let tpop = null;
function closeTimePop() {
  tpop?.remove();
  tpop = null;
}
function openTimePop(inp) {
  closeTimePop();
  const pad = (n) => String(n).padStart(2, '0');
  const cur = () => {
    const [H, M] = (inp.value || '09:00').split(':').map(Number);
    return { pm: H >= 12, h12: H % 12 || 12, m: M };
  };
  const set = (pm, h12, m) => {
    const H = (h12 % 12) + (pm ? 12 : 0);
    inp.value = `${pad(H)}:${pad(m)}`;
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    inp.dispatchEvent(new Event('change', { bubbles: true }));
    draw();
  };
  tpop = document.createElement('div');
  tpop.className = 'tpop';
  const draw = () => {
    const c = cur();
    tpop.innerHTML = `
      <div class="tcol">${['오전', '오후'].map((x, i) => `<button type="button" data-ap="${i}" class="${+c.pm === i ? 'on' : ''}">${x}</button>`).join('')}</div>
      <div class="tcol">${Array.from({ length: 12 }, (_, i) => i + 1).map((x) => `<button type="button" data-hh="${x}" class="${c.h12 === x ? 'on' : ''}">${x}</button>`).join('')}</div>
      <div class="tcol">${Array.from({ length: 12 }, (_, i) => i * 5).map((x) => `<button type="button" data-mm="${x}" class="${c.m === x ? 'on' : ''}">${pad(x)}</button>`).join('')}</div>`;
  };
  draw();
  document.body.appendChild(tpop);
  const r = inp.getBoundingClientRect();
  const ph = tpop.offsetHeight;
  tpop.style.left = `${Math.min(r.left, innerWidth - tpop.offsetWidth - 8)}px`;
  tpop.style.top = `${r.bottom + 4 + ph < innerHeight ? r.bottom + 4 : Math.max(8, r.top - ph - 4)}px`;
  tpop.addEventListener('mousedown', (e) => e.preventDefault()); // 입력칸 포커스 유지
  tpop.addEventListener('click', (e) => {
    e.stopPropagation(); // 다시 그리면서 버튼이 바뀌어도 '바깥 클릭'으로 닫히지 않게
    const b = e.target.closest('button');
    if (!b) return;
    const c = cur();
    if (b.dataset.ap !== undefined) set(b.dataset.ap === '1', c.h12, c.m);
    else if (b.dataset.hh) set(c.pm, +b.dataset.hh, c.m);
    else if (b.dataset.mm !== undefined) {
      set(c.pm, c.h12, +b.dataset.mm);
      closeTimePop(); // 분을 고르면 닫힘
    }
  });
}
document.addEventListener('click', (e) => {
  const inp = e.target.closest?.('input[type="time"]');
  if (inp && !inp.disabled && inp.offsetParent) {
    if (!tpop) openTimePop(inp);
    return;
  }
  if (tpop && !tpop.contains(e.target)) closeTimePop();
});
document.addEventListener('keydown', (e) => {
  if (!tpop) return;
  if (e.key === 'Escape') {
    e.stopPropagation();
    closeTimePop();
  } else if (e.key === 'Tab' || e.key === 'Enter') closeTimePop();
}, true);
window.addEventListener('resize', closeTimePop);
document.addEventListener('scroll', closeTimePop, true);

/* ───────────── 메일 요약 탭 (PC 안에서 핵심 문장 뽑기) ───────────── */
const sumCache = new Map();
function mvState() {
  S.data.mailSum ||= { days: 3, done: {}, domains: {}, over: {} };
  const v = S.data.mailSum;
  v.phones ||= {}; // 번호(뒤 8자리) → 회사
  v.done ||= {};
  v.domains ||= {};
  v.over ||= {};
  v.work ||= {}; // 메일 id → 'w'(업무) | 'p'(비업무) — 내가 직접 정한 것
  v.workFrom ||= {}; // 보낸 사람(번호·메일 주소) → 'w' | 'p'
  return v;
}
const MV = { tab: 'main', cat: 'all', co: '', q: '', showDone: false, sel: null, src: 'all', showPersonal: false };
const mvVisible = () => MV.tab === 'mail';
/** 휴대폰과 연결(Phone Link) 문자 읽기 */
let smsBusy = false;
async function loadSms() {
  if (smsBusy || mvState().sms === false) return;
  smsBusy = true;
  try {
    const r = await window.api.phone.messages({ days: Math.max(mvState().days, 3) });
    const res = r.ok ? r.data : { ok: false, error: r.error };
    if (res.ok) {
      S.smsList = res.messages.map((m) => {
        const first = m.body.split('\n').map((l) => l.trim()).find(Boolean) || '';
        return { ...m, subject: m.subject || first.slice(0, 60), atts: [], unread: false };
      });
      S.smsErr = null;
    } else {
      S.smsList = [];
      S.smsErr = res.code === 'noPhoneLink' ? '휴대폰과 연결 앱의 문자를 찾지 못했습니다.' : `문자를 읽지 못했습니다: ${res.error || res.code}`;
    }
    sumCache.clear();
  } finally {
    smsBusy = false;
    renderMailSumBadge();
    if (mvVisible()) renderMailView();
  }
}
/* ───────────── 통화 녹음 → 글 (PC 안에서 whisper) ───────────── */
function callState() {
  S.data.calls ||= { on: true, dir: '', model: 'small', auto: 3, free: true, failed: {} };
  const c = S.data.calls;
  c.failed ||= {};
  return c;
}
const isNum = (w) => /^[\d+\-\s]{7,}$/.test(w || '');
const fmtPhone = (n) => {
  const d = String(n).replace(/\D/g, '').replace(/^82/, '0');
  if (d.startsWith('02') && (d.length === 9 || d.length === 10)) return `02-${d.slice(2, d.length - 4)}-${d.slice(-4)}`;
  return d.length === 11 ? `${d.slice(0, 3)}-${d.slice(3, 7)}-${d.slice(7)}` : d.length === 10 ? `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}` : d.length === 8 ? `${d.slice(0, 4)}-${d.slice(4)}` : d;
};
let callsBusy = false;
let callLoading = false;
async function loadCalls() {
  const c = callState();
  if (!c.on) {
    S.callList = null;
    return;
  }
  if (callsBusy || callLoading) return;
  callLoading = true;
  try {
    const r = await window.api.calls.list({ dir: c.dir || undefined, days: Math.max(mvState().days, c.auto, 3) });
    const res = r.ok ? r.data : { ok: false, code: 'error', error: r.error };
    if (!res.ok) {
      S.callList = [];
      S.callErr = res.code === 'noDir' ? `통화 녹음 폴더가 없습니다: ${res.dir}` : `통화 녹음을 읽지 못했습니다: ${res.error || res.code}`;
      return;
    }
    S.callErr = null;
    S.callDir = res.dir;
    const nums = res.files.map((f) => f.who).filter(isNum);
    const cr = nums.length ? await window.api.phone.contacts(nums) : null;
    const ppl = cr?.ok ? cr.data || {} : {};
    S.callList = res.files.map((f) => {
      const num = isNum(f.who) ? f.who : '';
      const who = num ? ppl[num.replace(/\D/g, '').replace(/^82/, '0').slice(-8)] : null;
      const old = (S.callList || []).find((y) => y.name === f.name);
      if (old && (old.body !== (f.text || '') || old.me !== f.me)) sumCache.delete(old.id);
      return {
        id: `call:${f.name}`,
        source: 'call',
        file: f.path,
        name: f.name,
        from: who?.name || (num ? fmtPhone(num) : f.who),
        fromAddr: num,
        contact: !!who || !num,
        company: who?.company || '',
        received: f.at,
        subject: '',
        body: f.text || '',
        lines: f.lines || null,
        me: f.me,
        meBy: f.meBy,
        pending: f.text == null,
        busy: old?.busy,
        atts: [],
        unread: false,
      };
    });
  } finally {
    callLoading = false;
    renderMailSumBadge();
    if (mvVisible()) renderMailView();
  }
  queueCalls();
}
/** m4a 등 → 16kHz 모노 WAV (Chromium 디코더 사용, PC 안에서) */
async function toWav16k(u8) {
  const ab = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
  const ctx = new OfflineAudioContext(1, 16000, 16000);
  const buf = await ctx.decodeAudioData(ab);
  const n = buf.length;
  const chs = [...Array(buf.numberOfChannels)].map((_, i) => buf.getChannelData(i));
  const out = new ArrayBuffer(44 + n * 2);
  const dv = new DataView(out);
  const str = (o, t) => [...t].forEach((ch, i) => dv.setUint8(o + i, ch.charCodeAt(0)));
  str(0, 'RIFF');
  dv.setUint32(4, 36 + n * 2, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, 1, true);
  dv.setUint32(24, 16000, true);
  dv.setUint32(28, 32000, true);
  dv.setUint16(32, 2, true);
  dv.setUint16(34, 16, true);
  str(36, 'data');
  dv.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    let v = 0;
    for (const d of chs) v += d[i];
    v = Math.max(-1, Math.min(1, v / chs.length));
    dv.setInt16(44 + i * 2, v < 0 ? v * 32768 : v * 32767, true);
  }
  return { wav: new Uint8Array(out), seconds: n / 16000 };
}
const callLeft = () => {
  const c = callState();
  const since = D.addDays(D.today(), -(c.auto - 1));
  return (S.callList || []).filter((m) => m.busy || m.redo || (m.pending && (m.force || (!c.failed[m.name] && m.received.slice(0, 10) >= since)))).length;
};
async function queueCalls() {
  const c = callState();
  if (callsBusy || !c.on || !S.callList?.length) return;
  const st = await window.api.calls.status({ model: c.model });
  S.callReady = !!(st.ok && st.data.ready);
  if (!S.callReady) return;
  const since = D.addDays(D.today(), -(c.auto - 1));
  callsBusy = true;
  try {
    for (;;) {
      const x = S.callList.find((m) => !m.busy && (m.redo || (m.pending && (m.force || (!c.failed[m.name] && m.received.slice(0, 10) >= since)))));
      if (!x) break;
      await transcribeCall(x);
    }
  } finally {
    callsBusy = false;
  }
}
async function transcribeCall(x) {
  const c = callState();
  x.busy = true;
  if (mvVisible()) renderMailView();
  try {
    const a = await window.api.calls.audio(x.file);
    if (!a.ok) throw new Error(a.error);
    const { wav, seconds } = await toWav16k(a.data);
    const r = await window.api.calls.transcribe({ name: x.name, file: x.file, wav, seconds, model: c.model, free: c.free !== false, diar: !!c.diar });
    const res = r.ok ? r.data : { ok: false, error: r.error };
    if (!res.ok) throw new Error(res.error || res.code);
    x.body = res.text;
    x.lines = res.lines || null;
    x.me = res.me;
    x.meBy = null;
    x.pending = false;
    delete c.failed[x.name];
    sumCache.delete(x.id);
    // 일정 후보가 있으면 알림
    const t = x.received.slice(0, 10);
    const sm = summarize({ ...x }, t, x.received.slice(0, 16));
    const due = sm.dues.find((d) => d.date && d.date >= D.today());
    if (due && !x.force) {
      try {
        const n = new Notification(`통화에서 일정 후보: ${x.from}`, { body: `${dueTxt(due)} ${due.text || ''}`.slice(0, 120) });
        n.onclick = () => {
          window.api.focus?.();
          MV.sel = x.id;
          MV.src = 'call';
          setAppTab('mail');
        };
      } catch {
        /* 무시 */
      }
    }
  } catch (e) {
    c.failed[x.name] = String(e.message || e).slice(0, 200);
  } finally {
    x.busy = false;
    x.force = false;
    x.redo = false;
    save();
    renderMailSumBadge();
    if (mvVisible()) renderMailView();
  }
}
/* ───────────── AI 요약 (Claude API, 켰을 때만) ───────────── */
function aiState() {
  S.data.ai ||= { on: false, mask: true, budget: 5 };
  if (!(S.data.ai.budget > 0)) S.data.ai.budget = 5;
  if (S.data.ai.mask === undefined) S.data.ai.mask = true;
  if (S.data.ai.on && !S.data.ai.since) S.data.ai.since = nowLocal(); // 켠 시각 이후에 받은 것만
  return S.data.ai;
}
const aiRes = new Map(); // id → { sum } | { err }
const nowLocal = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};
let aiBusy = false;
const aiTargets = () =>
  S.mailList || S.smsList || S.callList ?  mvItems().filter((x) => (x.mail.received || '') >= (aiState().since || '9999') && x.rule.cat !== 'auto' && !(x.mail.source === 'call' && x.mail.pending) && !aiRes.has(x.mail.id)) : [];
const aiLeft = () => aiTargets().length;
function aiToSum(r, rule) {
  const dues = (r.dues || [])
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d.date || ''))
    .map((d) => ({ date: d.date, endDate: d.date, startTime: d.start || null, endTime: d.end || null, place: d.place || '', text: d.text || '', hits: [] }));
  const requests = [].concat(r.requests || []).filter(Boolean).slice(0, 5);
  return {
    ...rule,
    ai: true,
    title: r.title || rule.title,
    gist: r.gist || rule.gist,
    requests,
    dues,
    company: r.company || null,
    cat: rule.cat === 'auto' ? 'auto' : dues.length ? 'due' : requests.length ? 'request' : 'info',
  };
}
/**
 * AI가 일정(날짜)을 찾았는데 규칙 요약은 못 찾았으면 → 그 단어들을 배워서
 * AI를 꺼도 비슷한 메일·문자·통화를 일정 후보로 잡게 한다. (0.5점씩, 본문에 실제 있는 단어만)
 */
function aiLearn(x, r) {
  const a = aiState();
  a.learned ||= {};
  if (a.learned[x.mail.id] || !r?.dues?.some((d) => d.date) || x.rule.cat === 'auto') return;
  a.learned[x.mail.id] = Date.now();
  for (const [k, t] of Object.entries(a.learned)) if (t < Date.now() - 60 * 864e5) delete a.learned[k];
  if (x.rule.dues.some((d) => d.date)) return save(); // 규칙도 이미 찾음 → 배울 것 없음
  const body = `${x.mail.subject || ''} ${x.mail.body || ''}`;
  // 인사·서술어·흔한 말은 빼고 명사 같은 단어만
  const GEN = /^(감사|수고|부탁|가능|여부|확인|요청|회신|답변|다들|모두|오늘|내일|모레|이번|다음|지난|오전|오후|저녁|아침|관련|문의|안내|드림|일정|시간|날짜|자료|내용|말씀|연락|전화|메일|문자|통화|회계사|담당자|진행|예정|참석|가능성)$/;
  const ws = [r.title, ...r.dues.map((d) => d.text)]
    .flatMap((t) => extractWords(t, companyNames()))
    .filter((w) => body.includes(w) && !GEN.test(w) && !/(니다|세요|어요|아요|해요|하고|하는|해서|드려|으신|시는|겠|다|요|죠|님|께)$/.test(w));
  if (!ws.length) return save();
  const kw = kwStore();
  scoreWords(kw, ws.slice(0, 4), +0.5);
  for (const w of ws.slice(0, 4)) if (kw.w[w]) kw.w[w].ai = 1;
  S.aiLearnedN = (S.aiLearnedN || 0) + 1;
  saveKw();
}
async function aiToggle(on) {
  if (on) {
    const st = await window.api.ai.status();
    if (!st.ok || !st.data.has) {
      toast('keys.env에 ANTHROPIC_API_KEY=sk-ant-… 줄을 먼저 넣어 주세요. (설정 → AI 요약에서 위치 확인)');
      aiState().on = false;
      save();
      renderMailView();
      return openSettings('ai');
    }
  }
  aiState().on = on;
  if (on) aiState().since = nowLocal(); // 켠 뒤로 받은 것만 AI로
  S.aiErr = null;
  renderAiMeter();
  save();
  for (const x of sumCache.values()) x.aiSum = null;
  renderMailView();
  renderMailSumBadge();
  if (on) aiQueue();
}
function aiRequest(m) {
  const since = settings().aiAttachmentSince;
  const include = typeof since === 'string' && since.length === 19 && (m.received || '') >= since;
  const attachments = [].concat(m.attText || []);
  const body = include
    ? [m.body || '', ...attachments.map((a) => `[첨부 ${a.name}]\n${a.text}`)].join('\n\n')
    : m.body || '';
  return {
    id: m.id, kind: m.source === 'sms' || m.source === 'call' ? m.source : 'mail',
    from: m.from, subject: m.source === 'mail' || !m.source ? m.subject : '',
    at: (m.received || '').slice(0, 16), body, mask: aiState().mask !== false,
    reuseSavedMail: !include && attachments.length > 0,
  };
}

async function aiQueue() {
  if (aiBusy || !aiState().on) return;
  if (aiSt && aiSt.cost >= aiState().budget) {
    S.aiErr = `이번 달 예산($${aiState().budget})을 다 썼습니다. 설정에서 예산을 늘리면 다시 요약합니다.`;
    return;
  }
  aiBusy = true;
  try {
    for (;;) {
      if (!aiState().on) break;
      const x = aiTargets()[0];
      if (!x) break;
      const m = x.mail;
      const r = await window.api.ai.summarize(aiRequest(m));
      const res = r.ok ? r.data : { ok: false, error: r.error };
      if (res.ok) {
        aiRes.set(m.id, { sum: res.sum });
        aiLearn(x, res.sum);
        if (!res.cached) {
          await renderAiMeter();
          if (aiSt && aiSt.cost >= aiState().budget) {
            S.aiErr = `이번 달 예산($${aiState().budget})을 다 썼습니다. 설정에서 예산을 늘리면 다시 요약합니다.`;
            break;
          }
        }
      }
      else if (res.code === 'auth' || res.code === 'credit' || res.code === 'noKey') {
        S.aiErr = res.error;
        break;
      } else if (res.code === 'rate' || res.code === 'net') {
        await new Promise((ok) => setTimeout(ok, 20000));
        continue;
      } else aiRes.set(m.id, { err: res.error });
      S.aiErr = null;
      x.aiSum = null;
      if (mvVisible()) renderMailView();
    }
  } finally {
    aiBusy = false;
    renderMailSumBadge();
    if (mvVisible()) renderMailView();
  }
}
setInterval(() => S.data && aiState().on && !S.aiErr && aiQueue(), 15000);
/** 위쪽 막대: AI 사용량 (월 예산 대비 남은 비율) */
let aiSt = null;
async function renderAiMeter(refresh = true) {
  const b = document.getElementById('aiMeter');
  if (!b || !S.data) return;
  if (refresh) {
    const r = await window.api.ai.status();
    aiSt = r.ok ? r.data : aiSt;
  }
  if (!aiSt || (!aiSt.has && !aiState().on)) return (b.hidden = true);
  const budget = aiState().budget;
  const left = Math.max(0, 1 - aiSt.cost / budget);
  const pct = Math.round(left * 100);
  b.hidden = false;
  b.className = `ai-meter ${aiState().on ? '' : 'off'} ${pct <= 10 ? 'low' : pct <= 30 ? 'mid' : ''}`;
  b.title = `AI 요약 ${aiState().on ? '켜짐' : '꺼짐'} · 이번 달 ${aiSt.month.n}건, 약 $${aiSt.cost.toFixed(2)} / 예산 $${budget} (남은 ${pct}%)\n누르면 AI 요약 설정`;
  b.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M12 2l1.8 5.2L19 9l-5.2 1.8L12 16l-1.8-5.2L5 9l5.2-1.8z" fill="currentColor"/><path d="M19 14l.9 2.1L22 17l-2.1.9L19 20l-.9-2.1L16 17l2.1-.9z" fill="currentColor"/></svg><span class="bar"><i style="width:${pct}%"></i></span><b>${pct}%</b>`;
}
setInterval(() => renderAiMeter(), 5 * 60 * 1000);
const phoneKey = (n) => String(n || '').replace(/\D/g, '').replace(/^82/, '0').slice(-8);
// 연락처(메일/번호) 색인 — 메일 탭에서 발신자를 이름·회사로 채우기
let _ctIdx = null;
function ctIndex() {
  if (_ctIdx) return _ctIdx;
  const byEmail = new Map();
  const byPhone = new Map();
  for (const c of contacts()) {
    // 메일 칸에 주소가 여러 개(, ; 공백)일 수 있음
    for (const e of String(c.email || '').toLowerCase().match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g) || []) if (!byEmail.has(e)) byEmail.set(e, c);
    for (const p of [c.mobile, c.tel]) {
      const k = phoneKey(p);
      if (k.length >= 7 && !byPhone.has(k)) byPhone.set(k, c);
    }
  }
  _ctIdx = { byEmail, byPhone };
  return _ctIdx;
}
function ctMatchMail(m) {
  const idx = ctIndex();
  // Outlook 메일은 source가 비어 있음 → 문자·통화가 아니면 메일 주소로 찾음
  if (m.source !== 'sms' && m.source !== 'call') {
    const e = ((m.fromAddr || '').match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/) || [''])[0].toLowerCase();
    return (e && idx.byEmail.get(e)) || null;
  }
  const k = phoneKey(m.fromAddr);
  return (k.length >= 7 && idx.byPhone.get(k)) || null;
}
// 발신자 표시: 이름 · 회사 (연락처 매칭 시 이름 포함)
const coLabel = (co) => (co.person ? (co.name ? `${co.person} · ${co.name}` : co.person) : co.name || '');
function mvClients() {
  return [...companyNames(), ...Object.values(mvState().domains)];
}
function mvItems() {
  const v = mvState();
  const today = D.today();
  const nd = new Date();
  const now = `${today}T${String(nd.getHours()).padStart(2, '0')}:${String(nd.getMinutes()).padStart(2, '0')}`;
  const since = D.addDays(today, -(v.days - 1));
  const clients = mvClients();
  const src = [...(S.mailList || []), ...(v.sms !== false ? S.smsList || [] : []), ...(callState().on ? S.callList || [] : [])];
  return src
    .filter((m) => (m.received || '').slice(0, 10) >= since)
    .map((m) => {
      let x = sumCache.get(m.id);
      if (!x) {
        const mail = { ...m, body: [m.body || '', ...[].concat(m.attText || []).map((a) => a.text)].join('\n\n') };
        // 요지·요청은 본문, 기한·일정은 본문 + 첨부(attText)에서
        // 통화: "내일", "다음 주"는 통화한 날 기준
        x = { mail: m, sum: m.source === 'call' ? summarize(m, m.received.slice(0, 10), m.received.slice(0, 16)) : summarize(m, today, now), mailForCo: mail };
        if (m.source === 'call') {
          // 통화: 인사·맞장구("여보세요", "네 안녕하세요")를 건너뛴 첫 내용 문장을 요지로
          const strip = (t) =>
            t
              .replace(/(여보세요|안녕하(세요|십니까)|수고(하세요|하셨습니다|많으십니다)|감사합니다|고맙습니다|들어가세요|[가-힣]{1,4}님)[\s,.!?~]*/g, '')
              .replace(/^((네|예|아|어|음|응|그래요|알겠습니다)[\s,.!?~]+)+/, '')
              .trim();
          const real = (x.sum.sentences || []).map(strip).filter((t) => t.length >= 8);
          x.sum.gist = (real[0] || x.sum.gist || '').slice(0, 120);
          x.sum.title = m.pending ? '통화 녹음' : (x.sum.gist || '통화 녹음').slice(0, 40);
          if (x.sum.cat === 'auto') x.sum.cat = 'info';
        }
        if (m.source === 'sms') {
          // 문자: 첫 줄을 제목으로, 연락처에 없는 [Web발신]은 알림으로
          x.sum.title = (m.subject || '').replace(/^\[[^\]]{1,12}\]\s*/, '') || '(문자)';
          if (m.web && !m.contact && x.sum.cat === 'info') x.sum.cat = 'auto';
        }
        x.rule = x.sum;
        sumCache.set(m.id, x);
      }
      // AI 요약이 켜져 있고 결과가 있으면 그것으로
      const ar = aiState().on ? aiRes.get(m.id)?.sum : null;
      x.sum = ar ? (x.aiSum ||= aiToSum(ar, x.rule)) : x.rule;
      const ov = v.over[m.id];
      const pk = m.source === 'sms' || m.source === 'call' ? phoneKey(m.fromAddr) : '';
      const cm = ov ? null : ctMatchMail(m); // 연락처(메일/번호) 매칭
      x.co = ov
        ? { name: ov, by: 'user' }
        : cm
          ? { name: (cm.co || '').trim(), by: 'contact-db', person: cm.name }
        : pk && v.phones[pk]
          ? { name: v.phones[pk], by: 'phone' }
        : x.sum.cat === 'auto'
          ? { name: '', by: 'auto' }
          : m.company
            ? { name: m.company, by: 'contact' }
            : companyOf(x.mailForCo, clients, v.domains);
      // AI가 찾은 회사: 규칙으로 못 찾았고 연락처 매칭도 없을 때만
      if (!ov && x.co.by !== 'contact-db' && x.sum.ai && x.sum.company && x.sum.cat !== 'auto' && (!x.co.name || x.co.by === 'domain-raw')) x.co = { name: x.sum.company, by: 'ai' };
      x.done = !!v.done[m.id];
      x.work = workOf(x, ar);
      if (m.source === 'call' && m.pending) {
        const c = callState();
        x.sum.gist = m.busy ? '⏳ 글로 바꾸는 중…' : c.failed[m.name] ? `변환 실패: ${c.failed[m.name]}` : S.callReady === false ? '음성 인식 준비 전 (설정 → 통화 녹음)' : m.received.slice(0, 10) >= D.addDays(today, -(c.auto - 1)) ? '변환 대기 중' : '아직 글로 바꾸지 않음';
      }
      return x;
    })
    .sort((a, b) => (b.mail.received || '').localeCompare(a.mail.received || ''))
    .filter((x, i, arr) => {
      // 같은 번호의 문자는 가장 최근 것 하나만 (나머지는 상세 화면의 대화 기록에서)
      if (x.mail.source !== 'sms') return true;
      const k = String(x.mail.fromAddr || '').replace(/\D/g, '').slice(-8);
      const first = arr.findIndex((y) => y.mail.source === 'sms' && String(y.mail.fromAddr || '').replace(/\D/g, '').slice(-8) === k);
      if (first === i) x.more = arr.filter((y) => y.mail.source === 'sms' && String(y.mail.fromAddr || '').replace(/\D/g, '').slice(-8) === k).length - 1;
      return first === i;
    });
}
/* ───────────── 휴대폰으로 요약 보내기 (구글 드라이브 앱 전용 숨김 공간) ───────────── */
let phTimer = null;
let phLast = '';
let phWrite = null;
async function removePhoneSummary() {
  if (phWrite) await phWrite;
  if (settings().phoneSummary === true) throw new Error('요약 전송을 먼저 꺼 주세요.');
  const r = await window.api.drive.delete('mail-summary.json');
  if (!r.ok) throw new Error(r.error || '드라이브를 확인하세요.');
  phLast = '';
  return r.data;
}
function schedulePhonePush() {
  clearTimeout(phTimer);
  if (settings().phoneSummary === true) phTimer = setTimeout(pushSummariesToPhone, 8000);
}
/** 휴대폰에서 '완료'한 것 가져오기 */
async function pullPhoneDone() {
  const r = await window.api.drive.load('mail-done.json');
  if (settings().phoneSummary !== true || !r.ok || !r.data) return false;
  let d = {};
  try {
    d = JSON.parse(r.data) || {};
  } catch {
    return false;
  }
  const v = mvState();
  const seen = v.phoneSeen || 0;
  let n = 0;
  let max = seen;
  for (const [id, t] of Object.entries(d)) {
    if (t <= seen) continue;
    max = Math.max(max, t);
    if (!v.done[id]) {
      v.done[id] = t;
      n++;
    }
  }
  v.phoneSeen = max;
  if (n || max !== seen) save();
  return n > 0;
}
async function pushSummariesToPhone() {
  if (settings().phoneSummary !== true || !S.g?.connected || !S.g?.drive || !(S.mailList || S.smsList || S.callList)) return;
  try {
    if (await pullPhoneDone()) {
      renderMailSumBadge(true);
      if (mvVisible()) renderMailView();
    }
    if (settings().phoneSummary !== true || phWrite) return;
    const items = mvItems()
      .filter((x) => !x.done && x.work.biz && x.sum.cat !== 'auto' && !(x.mail.source === 'call' && x.mail.pending))
      .slice(0, 150)
      .map((x) => ({
        id: x.mail.id,
        src: x.mail.source === 'sms' || x.mail.source === 'call' ? x.mail.source : 'mail',
        from: x.mail.from || '',
        co: x.co?.name || '',
        at: (x.mail.received || '').slice(0, 16),
        title: x.sum.title || '',
        gist: x.sum.gist || '',
        cat: x.sum.cat,
        req: (x.sum.requests || []).slice(0, 4),
        dues: (x.sum.dues || [])
          .filter((d) => d.date)
          .slice(0, 4)
          .map((d) => ({ date: d.date, endDate: d.endDate || d.date, allDay: !!d.allDay || !d.startTime, start: d.startTime || null, end: d.endTime || null, place: d.place || '', text: (d.text || '').slice(0, 80) })),
        ai: !!x.sum.ai,
        more: x.more || 0,
        fp: x.mail.source === 'mail' ? mailFp(x.mail.subject, x.mail.fromAddr || x.mail.from) : '',
      }));
    // PC에서 완료했거나 비업무로 숨긴 메일의 지문 (휴대폰 Gmail '일정 후보'에서 빼는 데 씀. 제목·내용은 보내지 않음)
    const done = [
      ...new Set(
        mvItems()
          .filter((x) => x.mail.source === 'mail' && (x.done || !x.work.biz))
          .map((x) => mailFp(x.mail.subject, x.mail.fromAddr || x.mail.from))
          .filter(Boolean)
      ),
    ].slice(0, 800);
    const body = JSON.stringify([items, done]);
    if (body === phLast) return;
    phWrite = window.api.drive.save('mail-summary.json', JSON.stringify({ v: 1, asOf: nowLocal(), items, done }));
    try {
      const r = await phWrite;
      if (r.ok && settings().phoneSummary === true) phLast = body;
    } finally {
      phWrite = null;
    }
  } catch {
    /* 오프라인 등: 다음에 다시 */
  }
}
setInterval(() => S.data && pushSummariesToPhone(), 10 * 60 * 1000);
/* ───── 업무 / 비업무 구분 ─────
   비업무(개인 연락, 쇼핑·배송·금융·광고 알림)는 목록·휴대폰·배지에서 숨긴다.
   순서: 내가 정한 것 > 보낸 사람에 정한 것 > AI 판단 > 규칙. 애매하면 업무로 둔다(놓치지 않게). */
const WORK_WORDS = /세금계산서|홈택스|국세청|세무서|위택스|지방세|금융감독원|금감원|DART|전자공시|공시|감사|회계|세무|결산|재무제표|외부감사|공인회계사|KICPA|원천세|부가세|부가가치세|법인세|소득세|양도세|4대\s*보험|급여|용역|계약서|견적|청구|인보이스|invoice|미팅|회의|보고서|의견서|실사|평가|자료\s*요청|품관|품질관리/i;
const PERSONAL_WORDS = /택배|배송|배달|출고|도착\s*예정|주문|결제|승인|카드\s*(사용|승인|결제)|입금|출금|잔액|이체|인증\s*번호|본인\s*확인|쿠폰|할인|이벤트|\(광고\)|광고|수신\s*거부|무료\s*거부|080-?\d|당첨|포인트|적립|마일리지|관리비|학원|어린이집|유치원|학교|병원|치과|진료|약국|미용|헤어|네일|예약\s*(확인|안내)|로그인\s*알림|비밀번호/;
function workKey(m) {
  return m.source === 'sms' || m.source === 'call' ? `p:${phoneKey(m.fromAddr)}` : `m:${String(m.fromAddr || m.from || '').toLowerCase()}`;
}
function workOf(x, ar) {
  const v = mvState();
  const m = x.mail;
  const u = v.work[m.id] || v.workFrom[workKey(m)];
  if (u) return { biz: u === 'w', by: v.work[m.id] ? 'user' : 'sender' };
  if (ar && typeof ar.work === 'boolean') return { biz: ar.work, by: 'ai' };
  const text = `${m.subject || ''} ${x.sum.title || ''} ${x.sum.gist || ''} ${(m.body || '').slice(0, 600)}`;
  if (WORK_WORDS.test(text)) return { biz: true, by: 'rule' };
  if (x.co?.name && x.co.by !== 'auto' && x.co.by !== 'domain-raw') return { biz: true, by: 'rule' };
  if (x.sum.cat === 'auto' || PERSONAL_WORDS.test(text)) return { biz: false, by: 'rule' };
  return { biz: true, by: 'rule' };
}
/** 업무 / 비업무 직접 정하기 (이 건만 또는 보낸 사람 전체) */
async function mvSetWork(x) {
  const v = mvState();
  const to = x.work.biz ? 'p' : 'w';
  const who = x.mail.from || x.mail.fromAddr || '보낸 사람';
  const how = await choose(to === 'p' ? '비업무로 숨기기' : '업무로 표시', `${who}`, [
    { label: '이 건만', value: 'one' },
    { label: `${who}에게서 온 것 모두`, value: 'all' },
  ]);
  if (!how) return;
  if (how === 'all') {
    v.workFrom[workKey(x.mail)] = to;
    delete v.work[x.mail.id];
  } else v.work[x.mail.id] = to;
  save();
  schedulePhonePush();
  renderMailSumBadge();
  renderMailView();
  toast(to === 'p' ? '비업무로 숨겼습니다. 아래 "비업무 보기"에서 다시 볼 수 있어요.' : '업무로 표시했습니다.');
}
function renderMailSumBadge(noPush) {
  if (!noPush) schedulePhonePush();
  const b = $('#mailSumBadge');
  if (!b) return;
  const n = S.mailList || S.smsList ? mvItems().filter((x) => !x.done && x.work.biz && (x.sum.cat === 'request' || x.sum.cat === 'due')).length : 0;
  b.hidden = !n;
  b.textContent = n;
}
function setAppTab(t) {
  MV.tab = t;
  document.querySelectorAll('[data-apptab]').forEach((b) => b.classList.toggle('on', b.dataset.apptab === t));
  $('main.main').hidden = t !== 'main';
  $('#mailView').hidden = t !== 'mail';
  $('#teamView').hidden = t !== 'team';
  $('#auditView').hidden = t !== 'audit';
  $('#contactsView').hidden = t !== 'contacts';
  if (t !== 'memo' && !$('#memoView').hidden) memoFlush(); // 숨기기 전에 저장 (숨긴 뒤에는 크기·위치를 읽을 수 없음)
  $('#memoView').hidden = t !== 'memo';
  if (t === 'team') renderTeamTab();
  else if (t === 'audit') renderAuditTab();
  else if (t === 'contacts') renderContactsTab();
  else if (t === 'memo') renderMemoTab();
  else if (t === 'mail') {
    renderMailView();
    // 처음 열거나 10분 넘게 지났으면 새로 읽기
    if (!S.mailList || Date.now() - (S.mailListAt || 0) > 10 * 60000) scanMail(true, true);
    if (!S.smsList || Date.now() - (S.smsAt || 0) > 2 * 60000) {
      S.smsAt = Date.now();
      loadSms();
      loadCalls();
    }
  } else renderAll();
}
const fmtDay = (d) => {
  const t = D.today();
  const lab = `${+d.slice(5, 7)}월 ${+d.slice(8, 10)}일 (${'일월화수목금토'[D.dow(d)]})`;
  return d === t ? `오늘 · ${lab}` : d === D.addDays(t, -1) ? `어제 · ${lab}` : lab;
};
const dueTxt = (d) => {
  if (!d.date) return '';
  const f = (x) => `${+x.slice(5, 7)}/${+x.slice(8, 10)}(${'일월화수목금토'[D.dow(x)]})`;
  return `${f(d.date)}${d.endDate && d.endDate !== d.date ? `~${f(d.endDate)}` : ''}${d.startTime ? ` ${d.startTime}` : ''}${!d.startTime && /까지/.test(d.text || '') ? '까지' : ''}`;
};
function renderMailView() {
  const root = $('#mailView');
  if (!root || root.hidden) return;
  const v = mvState();
  const all = mvItems();
  const personalN = all.filter((x) => !x.work.biz && (MV.showDone || !x.done)).length;
  const shown0 = all.filter((x) => (MV.showDone || !x.done) && (MV.showPersonal || x.work.biz));
  // 회사 목록 (현재 기간)
  const coCount = new Map();
  for (const x of shown0) coCount.set(x.co.name || '', (coCount.get(x.co.name || '') || 0) + 1);
  const cos = [...coCount.entries()].filter(([n]) => n).sort((a, b) => b[1] - a[1]);
  if (MV.co && MV.co !== '__none' && !coCount.has(MV.co)) MV.co = '';
  const byCo = shown0.filter((x) => !MV.co || (MV.co === '__none' ? !x.co.name : x.co.name === MV.co));
  const q = MV.q.trim().toLowerCase();
  const byQ0 = q ? byCo.filter((x) => `${x.mail.from} ${x.mail.subject} ${x.sum.gist} ${x.co.name}`.toLowerCase().includes(q)) : byCo;
  const srcOf = (x) => (x.mail.source === 'sms' || x.mail.source === 'call' ? x.mail.source : 'mail');
  const srcCnt = { all: byQ0.length, mail: 0, sms: 0, call: 0 };
  for (const x of byQ0) srcCnt[srcOf(x)]++;
  const byQ = MV.src === 'all' ? byQ0 : byQ0.filter((x) => srcOf(x) === MV.src);
  const cnt = { all: byQ.length, request: 0, due: 0, info: 0, auto: 0 };
  for (const x of byQ) cnt[x.sum.cat]++;
  const list = byQ.filter((x) => MV.cat === 'all' || x.sum.cat === MV.cat);
  if (!list.some((x) => x.mail.id === MV.sel)) {
    // 완료·일정 등록 등으로 목록에서 빠지면 맨 위가 아니라 바로 아래 항목으로 (없으면 바로 위)
    const prev = MV.order || [];
    const at = prev.indexOf(MV.sel);
    const ids = new Set(list.map((x) => x.mail.id));
    const next = at >= 0 ? [...prev.slice(at + 1), ...prev.slice(0, at).reverse()].find((id) => ids.has(id)) : null;
    MV.sel = next || list[0]?.mail.id || null;
  }
  MV.order = list.map((x) => x.mail.id);
  const m = mailState();
  const status = S.mailLoading
    ? '받은 편지함 읽는 중…'
    : m.lastError && !S.mailList
      ? m.lastError
      : S.mailListAt
        ? `${new Date(S.mailListAt).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })} 확인${
            S.mailList && !S.mailList.length && S.mailDiag?.length ? ` · 메일 0통 (${S.mailDiag.map((d) => `${d.store}: 전체 ${d.total}통`).join(', ')})` : ''
          }`
        : '';
  let html = `<div class="mv-bar">
      ${['all', 'request', 'due', 'info', 'auto']
        .map((c) => `<button type="button" class="mv-chip ${MV.cat === c ? 'on' : ''}" data-mvcat="${c}">${c === 'all' ? '전체' : CAT_LABEL[c]}<em>${cnt[c]}</em></button>`)
        .join('')}
      <input class="inp mv-q" id="mv-q" placeholder="🔍 보낸 사람·제목 검색" value="${h(MV.q)}">
      <label class="checkline small"><input type="checkbox" id="mv-done" ${MV.showDone ? 'checked' : ''}>완료한 메일도 보기</label>
      <label class="checkline small" title="개인 연락·쇼핑·배송·금융·광고 알림 등"><input type="checkbox" id="mv-personal" ${MV.showPersonal ? 'checked' : ''}>비업무도 보기${personalN ? ` (${personalN})` : ''}</label>
      <label class="mv-aisw ${aiState().on ? 'on' : ''}" title="Claude API로 요약 (설정 → AI 요약에서 키 입력)"><input type="checkbox" id="mv-ai" ${aiState().on ? 'checked' : ''}><span class="sw"></span>AI 요약</label>${aiState().on ? `<span class="small ${S.aiErr ? 'err' : 'muted'}">${h(S.aiErr || (aiBusy ? `AI 요약 중… ${aiLeft()}개 남음` : ''))}</span>` : ''}
      <div class="spacer"></div>${S.smsErr && MV.src !== 'mail' ? `<span class="small muted" title="${h(S.smsErr)}">문자 없음</span>` : ''}${callsBusy ? `<span class="small muted">통화 글로 바꾸는 중… ${callLeft() > 1 ? `(남은 ${callLeft()}개)` : ''}</span>` : ''}<span class="small muted">${h(status)}</span>
      <button type="button" class="btn" data-mvrefresh ${S.mailLoading ? 'disabled' : ''}>↻ 새로고침</button>
    </div>`;
  if (!S.mailList && !S.smsList) {
    html += `<div class="mv-empty">${S.mailLoading ? 'Outlook 받은 편지함을 읽는 중입니다…' : h(m.lastError || 'Outlook 받은 편지함을 읽어 옵니다.')}<br><br>${S.mailLoading ? '' : '<button type="button" class="btn primary" data-mvrefresh>불러오기</button>'}</div>`;
    root.innerHTML = html;
    return;
  }
  // 목록
  let lastDay = '';
  const items = list
    .map((x) => {
      const d = (x.mail.received || '').slice(0, 10);
      const head = d !== lastDay ? `<div class="mv-day">${h(fmtDay(d))}</div>` : '';
      lastDay = d;
      const due = x.sum.dues.find((y) => y.date);
      const ats = x.sum.atts.length;
      const pick = MV.pick && x.mail.source === 'call';
      return `${head}<div data-src="${srcOf(x)}" class="mv-item ${MV.sel === x.mail.id && !MV.pick ? 'cur' : ''} ${x.done ? 'done' : ''} ${x.work.biz ? '' : 'personal'} ${pick && MV.pick.has(x.mail.id) ? 'picked' : ''}" data-mvid="${h(x.mail.id)}">
        ${pick ? `<input type="checkbox" class="mv-pick" tabindex="-1" ${MV.pick.has(x.mail.id) ? 'checked' : ''}>` : ''}<span class="mv-cat c-${x.work.biz ? x.sum.cat : 'personal'}">${h(!x.work.biz ? '비업무' : x.sum.cat === 'due' ? '기한' : CAT_LABEL[x.sum.cat])}</span>
        <div class="mv-it"><div class="mv-r1"><b>${srcIcon(srcOf(x))}${h(x.mail.from || '')}</b><span>${x.more ? `<i class="mv-more">+${x.more}</i> ` : ''}${h((x.mail.received || '').slice(11, 16))}${x.done ? ' ✓완료' : ''}</span></div>
          <div class="mv-sub ${x.mail.unread ? '' : 'read'}">${h(x.sum.title)}</div>
          ${x.sum.gist && !x.sum.gist.startsWith(x.sum.title.replace(/…$/, '')) ? `<div class="mv-g">${h(x.sum.gist)}</div>` : ''}
          <div class="mv-tags">${x.co.person || x.co.name ? `<span class="mv-co-t">${h(coLabel(x.co))}</span>` : ''}${due ? `<span class="mv-tag d">📅 ${h(dueTxt(due))}</span>` : ''}${ats ? `<span class="mv-tag">📎 ${ats === 1 ? h(x.sum.atts[0]) : ats}</span>` : ''}${x.sum.requests.length ? `<span class="mv-tag">요청 ${x.sum.requests.length}</span>` : ''}</div>
        </div></div>`;
    })
    .join('');
  // 상세
  const x = list.find((y) => y.mail.id === MV.sel);
  let det = '<div class="mv-empty">메일이 없습니다.</div>';
  if (x) {
    const mb = mailBodies.get(x.mail.id);
    const hits = (x.rule || x.sum).dues.flatMap((d) => d.hits || []);
    const readAtts = new Set([].concat(x.mail.attText || []).map((a) => a.name));
    det = `<div class="mv-dh"><div style="flex:1;min-width:0"><h2>${h(x.sum.title)}</h2>
        <div class="mv-m">${x.co.person || x.co.name ? `<span class="mv-co-t">${h(coLabel(x.co))}</span> ` : ''}${h(x.mail.from || '')}${x.mail.source === 'call' ? (x.mail.fromAddr && x.mail.from !== fmtPhone(x.mail.fromAddr) ? ` (${h(fmtPhone(x.mail.fromAddr))})` : '') : x.mail.fromAddr && !/^\/o=/i.test(x.mail.fromAddr) && x.mail.fromAddr !== x.mail.from ? ` &lt;${h(x.mail.fromAddr)}&gt;` : ''} · ${h(fmtDay((x.mail.received || '').slice(0, 10)).replace(/^(오늘|어제) · /, ''))} ${h((x.mail.received || '').slice(11, 16))} · <button type="button" class="linkbtn" data-mvco>${x.co.name ? '회사 바꾸기' : '회사 지정'}</button></div></div>
        ${
          x.mail.source === 'sms'
            ? `<span class="mv-srcpill">${srcIcon('sms')}휴대폰 문자</span>`
            : x.mail.source === 'call'
              ? `${x.mail.busy ? '' : x.mail.pending ? '<button type="button" class="btn" data-mvconv>글로 바꾸기</button>' : '<button type="button" class="btn" data-mvconv title="목소리 구분까지 다시">다시 바꾸기</button>'}<button type="button" class="btn" data-mvplay>▶ 녹음 듣기</button>`
              : '<button type="button" class="btn" data-mvopen>Outlook에서 열기</button>'
        }
        <button type="button" class="btn" data-mvwork title="${x.work.biz ? '개인 연락·광고 등이면 목록에서 숨김' : '업무 목록에 다시 표시'}${x.work.by === 'ai' ? ' (지금은 AI 판단)' : ''}">${x.work.biz ? '비업무로' : '업무로'}</button>
        <button type="button" class="btn ${x.done ? '' : 'primary'}" data-mvdone>${x.done ? '완료 취소' : '✓ 완료'}</button></div>
      <div class="mv-scroll">
      <div class="mv-sum">
        <div><h4>${x.mail.source === 'sms' ? '최근 문자 요지' : x.mail.source === 'call' ? '통화 요지' : '요지'}${x.sum.ai ? ' <span class="mv-aitag">AI</span>' : aiState().on && aiRes.get(x.mail.id)?.err ? ` <span class="mv-aierr">AI 실패: ${h(aiRes.get(x.mail.id).err)}</span> <button type="button" class="linkbtn" data-airetry>다시 시도</button>` : ''}</h4><div class="mv-gist">${h(x.sum.gist || '(본문 없음)')}</div></div>
        ${x.sum.requests.length ? `<div><h4>요청 사항</h4><ul>${x.sum.requests.map((r) => `<li>${h(r)}</li>`).join('')}</ul></div>` : ''}
        ${
          x.sum.dues.length
            ? `<div><h4>기한 · 일정</h4>${x.sum.dues
                .map(
                  (d, i) => `<div class="mv-due">${d.date ? `<span class="dt">${h(dueTxt(d))}</span>` : ''}<span class="tx">${h(d.text || '')}${d.att ? ` · 📎 ${h(d.att)}` : ''}</span>
                    <button type="button" class="btn" data-mvdue="todo" data-i="${i}">할 일로</button><button type="button" class="btn primary" data-mvdue="event" data-i="${i}">일정으로</button></div>`
                )
                .join('')}</div>`
            : ''
        }
        ${x.sum.atts.length ? `<div><h4>첨부</h4><div class="mv-att">${x.sum.atts.map((n) => `<span>📎 ${h(n)}${readAtts.has(n) ? ' · 읽음' : ''}</span>`).join('')}</div></div>` : ''}
      </div>
      ${x.mail.source === 'call' && !x.mail.pending ? callLog(x.mail, hits, callState().diar && x.mail.lines?.some((l) => l.spk != null)) : ''}
      ${x.mail.source === 'sms' ? `<div class="mv-thread" id="mv-sms-thread" data-tid="${h(x.mail.id)}"><div class="mv-th-h">대화 기록 · ${h(x.mail.from || '')}</div><div class="muted small" style="padding:10px">불러오는 중…</div></div>` : ''}
      <details class="mv-orig" ${x.mail.source === 'call' ? 'hidden' : ''} ${x.mail.source === 'sms' ? '' : 'open'}><summary>원문</summary><div>${highlightHtml((mb?.body || stripQuoted(x.mail.body || '')).slice(0, 6000), hits, h)}</div>${[].concat(x.mail.attText || [])
        .map((a) => `<div class="mv-attt">📎 ${h(a.name)}</div><div>${highlightHtml(a.text.slice(0, 3000), hits, h)}</div>`)
        .join('')}</details>
      </div>
      <div class="mv-foot"><button type="button" class="btn" data-mvmk="todo">할 일로</button><button type="button" class="btn primary" data-mvmk="event">일정으로</button></div>`;
  }
  const lhead = `<div class="mv-lh">
      <div class="mv-stabs">${[
        ['all', '전체'],
        ['mail', '메일'],
        ['sms', '문자'],
        ...(callState().on ? [['call', '통화']] : []),
      ]
        .map(([k, l]) => `<button type="button" class="${MV.src === k ? 'on' : ''}" data-mvsrc="${k}" data-src="${k}">${k === 'all' ? '' : srcIcon(k)}${l}<em>${srcCnt[k]}</em></button>`)
        .join('')}</div>
      <div class="mv-lf">
        <select class="inp mv-sel" id="mv-days">${[1, 3, 7, 14, 30].map((d) => `<option value="${d}" ${v.days === d ? 'selected' : ''}>${d === 1 ? '오늘' : `최근 ${d}일`}</option>`).join('')}</select>
        <select class="inp mv-sel mv-co" id="mv-co"><option value="">🏢 회사: 전체 (${shown0.length})</option>${cos
          .map(([n, c]) => `<option value="${h(n)}" ${MV.co === n ? 'selected' : ''}>🏢 ${h(n)} (${c})</option>`)
          .join('')}${coCount.get('') ? `<option value="__none" ${MV.co === '__none' ? 'selected' : ''}>회사 미확인 (${coCount.get('')})</option>` : ''}</select>
      </div></div>`;
  html += `<div class="mv-body"><div class="mv-list">${lhead}<div class="mv-ls">${items || `<div class="mv-empty small">해당하는 ${MV.src === 'sms' ? '문자' : MV.src === 'mail' ? '메일' : MV.src === 'call' ? '통화 녹음' : '메일·문자'}가 없습니다.${MV.src === 'call' && S.callErr ? `<br>${h(S.callErr)}` : ''}</div>`}</div></div><div class="mv-detail" ${x ? `data-src="${srcOf(x)}"` : ''}>${det}</div></div>`;
  const keepScroll = root.querySelector('.mv-ls')?.scrollTop || 0;
  const focusQ = document.activeElement?.id === 'mv-q';
  root.innerHTML = html;
  root.querySelector('.mv-ls').scrollTop = keepScroll;
  root.querySelector('.mv-item.cur')?.scrollIntoView({ block: 'nearest' });
  // 같은 번호 통화가 여러 통이면 통화 내용 칸 안에서 지금 보는 통화 위치로
  const lg = root.querySelector('.mv-calllog');
  const cs = lg?.querySelector('.mv-callsep.cur');
  if (lg && cs) lg.scrollTop = cs.offsetTop - 8;
  const st = $('#mv-sms-thread', root);
  if (st) loadThread(st);
  if (focusQ) {
    const qi = $('#mv-q', root);
    qi.focus();
    qi.setSelectionRange(qi.value.length, qi.value.length);
  }
}
/** 메일·문자·통화 아이콘 (색은 CSS의 출처 색) */
const SRC_ICON = {
  mail: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="M4 7l8 6 8-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>',
  sms: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v8a2.5 2.5 0 0 1-2.5 2.5H10l-4.5 4v-4h0A2.5 2.5 0 0 1 4 13.5z" fill="currentColor"/></svg>',
  call: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.6 3.5l2.6.4 1.4 4.1-1.9 1.6a12 12 0 0 0 5.7 5.7l1.6-1.9 4.1 1.4.4 2.6c-.2 1.5-1.6 2.6-3.1 2.5C10 19.4 4.6 14 4.1 6.6 4 5.1 5.1 3.7 6.6 3.5z" fill="currentColor"/></svg>',
};
const srcIcon = (k) => `<i class="mv-ico" data-src="${k}">${SRC_ICON[k] || ''}</i>`;
/** 통화 글: 쉬는 구간마다 문단으로 (앞에 녹음 시각) */
function callParasBody(m, hits) {
  const mmss = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
  let ps = [];
  if (m.lines?.length) {
    // 짧은 맞장구("네.")는 앞 문단에 붙임
    for (const l of m.lines) {
      const prev = ps[ps.length - 1];
      if (prev && (l.text.length < 25 || prev.text.length < 25) && (prev.text + l.text).length < 240) prev.text += ` ${l.text}`;
      else ps.push({ t: l.t || 0, text: l.text });
    }
  } else {
    // 예전 방식(시간 없음): 200자 정도씩 묶기
    let cur = '';
    for (const l of String(m.body || '').split(/\n+/)) {
      cur = cur ? `${cur} ${l}` : l;
      if (cur.length > 200) {
        ps.push({ t: null, text: cur });
        cur = '';
      }
    }
    if (cur) ps.push({ t: null, text: cur });
  }
  // 짧은 문단(30자 미만)은 앞 문단과 합치고, 긴 문단(220자 넘음)은 문장 단위로 끊기
  const merged = [];
  for (const p of ps) {
    const prev = merged[merged.length - 1];
    if (prev && (prev.text.length < 30 || p.text.length < 30) && prev.text.length + p.text.length < 160) prev.text += ` ${p.text}`;
    else merged.push({ ...p });
  }
  ps = [];
  for (const p of merged) {
    if (p.text.length <= 220) {
      ps.push(p);
      continue;
    }
    const sents = p.text.split(/(?<=[.!?。]|다|요|죠|까)\s+/);
    let cur = '';
    let first = true;
    for (const t of sents) {
      if (cur && (cur + t).length > 180) {
        ps.push({ t: first ? p.t : null, text: cur });
        first = false;
        cur = t;
      } else cur = cur ? `${cur} ${t}` : t;
    }
    if (cur) ps.push({ t: first ? p.t : null, text: cur });
  }
  return ps.map((p) => `<div class="mv-para"><span class="mv-pt">${p.t != null ? mmss(p.t) : ''}</span><p>${highlightHtml(p.text, hits, h)}</p></div>`).join('');
}
function callParas(m, hits) {
  const body = callParasBody(m, hits);
  return `<div class="mv-thread mv-call"><div class="mv-th-h">통화 내용 · ${h(m.from)} <span class="muted" style="font-weight:400">· 자동 변환, 틀린 부분이 있을 수 있음</span></div><div class="mv-paras">${body || '<div class="muted small">내용 없음</div>'}</div></div>`;
}
/** 통화 내용: 같은 번호의 예전 통화까지 날짜순으로 이어서 (한 통뿐이면 그 통화만) */
function callLog(m, hits, bubbles) {
  const k = phoneKey(m.fromAddr);
  const all = k.length >= 7 ? (S.callList || []).filter((c) => phoneKey(c.fromAddr) === k && (c.id === m.id || !c.pending)) : [];
  const one = bubbles ? callBubbles(m) : callParas(m, hits);
  if (all.length <= 1) return one;
  all.sort((a, b) => (a.received || '').localeCompare(b.received || ''));
  const sep = (c) => {
    const at = (c.received || '').slice(0, 19);
    const cur = c.id === m.id;
    return `<div class="mv-callsep ${cur ? 'cur' : ''}">${h(thDay(at.slice(0, 10)))} ${h(thTime(at))} 통화${cur ? ' · 지금 보는 통화' : ''}</div>`;
  };
  if (bubbles) {
    // 말풍선 보기: 예전 통화는 문단으로, 지금 통화는 말풍선 그대로
    const prior = all.filter((c) => (c.received || '') < (m.received || '')).map((c) => `${sep(c)}<div class="mv-paras">${callParasBody(c, [])}</div>`).join('');
    const after = all.filter((c) => (c.received || '') > (m.received || '')).map((c) => `${sep(c)}<div class="mv-paras">${callParasBody(c, [])}</div>`).join('');
    return one.replace('<div class="mv-th-l">', `<div class="mv-th-l mv-calllog">${prior}${sep(m)}`).replace(/<\/div><\/div>$/, `${after}</div></div>`);
  }
  const body = all.map((c) => `${sep(c)}<div class="mv-paras">${callParasBody(c, c.id === m.id ? hits : []) || '<div class="muted small">내용 없음</div>'}</div>`).join('');
  return `<div class="mv-thread mv-call"><div class="mv-th-h">통화 내용 · ${h(m.from)} <span class="muted" style="font-weight:400">· ${all.length}통 · 자동 변환, 틀린 부분이 있을 수 있음</span></div><div class="mv-calllog">${body}</div></div>`;
}
/** 통화 말풍선: 나(오른쪽 파랑) / 상대(왼쪽 회색) */
function callBubbles(m) {
  const spks = [...new Set(m.lines.map((l) => l.spk).filter((v) => v != null))];
  const known = m.me != null;
  const mmss = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
  let prev = '';
  const body = m.lines
    .map((l) => {
      const me = known && l.spk === m.me;
      const who = !spks.length ? '' : known ? (me ? '나' : m.from) : `화자 ${String.fromCharCode(65 + Math.max(0, spks.indexOf(l.spk)))}`;
      const head = l.spk !== prev ? `<div class="mv-th-t">${h(who)} · ${mmss(l.t || 0)}</div>` : '';
      prev = l.spk;
      return `<div class="mv-th-m ${me ? 'me' : ''} ${!known && spks.indexOf(l.spk) === 1 ? 'alt' : ''}" ${!known && spks.length > 1 ? `data-mvme="${l.spk}" title="눌러서 '나'로 지정"` : ''}>${head}<div class="b">${h(l.text)}</div></div>`;
    })
    .join('');
  const tools =
    spks.length < 2
      ? '<span class="muted" style="font-weight:400">· 목소리 구분 없음</span>'
      : known
        ? `<button type="button" class="linkbtn" data-mvswap>나/상대 바꾸기</button>${m.meBy === 'user' ? '' : '<span class="muted" style="font-weight:400"> · 자동</span>'}`
        : '<span class="mv-hint">내가 말한 말풍선을 한 번 눌러 주세요</span>';
  return `<div class="mv-thread mv-call"><div class="mv-th-h">통화 내용 · ${h(m.from)} ${tools}</div><div class="mv-th-l">${body}</div></div>`;
}
function mvCurrent() {
  return mvItems().find((x) => x.mail.id === MV.sel);
}
function mvMake(kind, x, due) {
  const d = due || x.sum.dues.find((y) => y.date) || null;
  const memo = `${x.mail.source === 'sms' ? '문자' : x.mail.source === 'call' ? '통화' : '메일'}: ${x.mail.subject || x.sum.title || ''}\n${x.mail.source === 'call' ? '통화 상대' : '보낸 사람'}: ${x.mail.from || ''} (${(x.mail.received || '').slice(0, 16).replace('T', ' ')})${x.sum.gist ? `\n${x.sum.gist}` : ''}`;
  const title = x.co.name && !x.sum.title.includes(x.co.name) ? `${x.co.name} ${x.sum.title}` : x.sum.title;
  if (kind === 'todo') return openTodoDialog(null, { title, due: d?.date || null, time: d?.startTime || '', memo });
  const st = d?.startTime || '09:00';
  const [hh, mm] = st.split(':').map(Number);
  const v = Math.min(hh * 60 + mm + 60, 23 * 60 + 59);
  openEventDialog({
    date: d?.date || D.today(),
    preset: {
      title,
      date: d?.date || D.today(),
      endDate: d?.endDate || d?.date || D.today(),
      allDay: d ? !d.startTime : true,
      startTime: st,
      endTime: d?.endTime || `${String(Math.floor(v / 60)).padStart(2, '0')}:${String(v % 60).padStart(2, '0')}`,
      place: d?.place || '',
      memo,
    },
  });
}
async function mvSetCompany(x) {
  const v = mvState();
  const pk = x.mail.source === 'sms' || x.mail.source === 'call' ? phoneKey(x.mail.fromAddr) : '';
  const dom = pk ? '' : domainOf(x.mail.fromAddr);
  const { el, close } = openModal(
    `<div class="mhead"><h1>회사 지정</h1><button type="button" class="btn ghost icon" data-x aria-label="닫기">✕</button></div>
     <div class="mbody">
       <div class="fld"><label class="lbl" for="co-n">회사 이름</label><input class="inp" id="co-n" value="${h(x.co.name || '')}" list="co-list"><datalist id="co-list">${[...new Set(mvClients())].map((c) => `<option value="${h(c)}">`).join('')}</datalist></div>
       ${dom && !x.mail.internal ? `<label class="checkline small" style="margin-top:10px"><input type="checkbox" id="co-dom" checked>${h(dom)}에서 오는 메일은 앞으로 이 회사로 표시</label>` : ''}
       ${pk ? `<label class="checkline small" style="margin-top:10px"><input type="checkbox" id="co-ph" checked>${h(fmtPhone(x.mail.fromAddr))} 번호의 문자·통화는 모두 이 회사로 표시</label>` : ''}
     </div>
     <div class="mfoot"><div class="spacer"></div><button type="button" class="btn" data-x>취소</button><button type="button" class="btn primary" data-ok>저장</button></div>`,
    { cls: 'narrow' }
  );
  setTimeout(() => $('#co-n', el)?.select(), 0);
  const ok = () => {
    const n = $('#co-n', el).value.trim();
    if (n) v.over[x.mail.id] = n;
    else delete v.over[x.mail.id];
    if (n && $('#co-dom', el)?.checked) v.domains[dom] = n;
    if (pk && $('#co-ph', el)) {
      // 번호 단위로 저장: 같은 번호의 다른 문자·통화도 같은 회사
      if (n && $('#co-ph', el).checked) {
        v.phones[pk] = n;
        for (const y of [...(S.smsList || []), ...(S.callList || [])]) if (phoneKey(y.fromAddr) === pk) delete v.over[y.id];
      } else if (!n) delete v.phones[pk];
    }
    save();
    close();
    renderMailView();
  };
  el.addEventListener('click', (e) => {
    if (e.target.closest('[data-x]')) return close();
    if (e.target.closest('[data-ok]')) ok();
  });
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      ok();
    }
  });
}
function bindMailView() {
  document.querySelector('.apptabs')?.addEventListener('click', (e) => {
    const b = e.target.closest('[data-apptab]');
    if (b) setAppTab(b.dataset.apptab);
  });
  const root = $('#mailView');
  root.addEventListener('click', async (e) => {
    const v = mvState();
    const it = e.target.closest('[data-mvid]');
    if (it) {
      if (MV.pick && it.dataset.mvid.startsWith('call:')) {
        const id = it.dataset.mvid;
        const ids = [...root.querySelectorAll('[data-mvid^="call:"]')].map((n) => n.dataset.mvid);
        if (e.shiftKey && MV.pickLast && ids.includes(MV.pickLast)) {
          const [a, b] = [ids.indexOf(MV.pickLast), ids.indexOf(id)].sort((p, q) => p - q);
          for (const k of ids.slice(a, b + 1)) MV.pick.add(k);
        } else if (MV.pick.has(id)) MV.pick.delete(id);
        else MV.pick.add(id);
        MV.pickLast = id;
        return renderMailView();
      }
      MV.sel = it.dataset.mvid;
      return renderMailView();
    }
    if (e.target.closest('[data-mvpick]')) {
      MV.pick = new Set();
      return renderMailView();
    }
    if (e.target.closest('[data-mvpickx]')) {
      MV.pick = null;
      return renderMailView();
    }
    if (e.target.closest('[data-mvpickall]')) {
      const ids = [...root.querySelectorAll('[data-mvid^="call:"]')].map((n) => n.dataset.mvid);
      if (ids.every((k) => MV.pick.has(k))) MV.pick.clear();
      else ids.forEach((k) => MV.pick.add(k));
      return renderMailView();
    }
    if (e.target.closest('[data-mvpickgo]')) {
      const st = await window.api.calls.status({ model: callState().model });
      if (!st.ok || !st.data.ready) return toast('먼저 설정 → 통화 녹음에서 음성 인식을 설치하세요.');
      let n = 0;
      for (const m of S.callList || []) {
        if (!MV.pick.has(m.id) || m.busy) continue;
        if (m.pending) m.force = true;
        else m.redo = true;
        delete callState().failed[m.name];
        n++;
      }
      MV.pick = null;
      toast(`통화 ${n}개를 차례로 글로 바꿉니다.`);
      renderMailView();
      return queueCalls();
    }
    const st = e.target.closest('[data-mvsrc]');
    if (st) {
      MV.src = st.dataset.mvsrc;
      MV.pick = null;
      return renderMailView();
    }
    const c = e.target.closest('[data-mvcat]');
    if (c) {
      MV.cat = c.dataset.mvcat;
      return renderMailView();
    }
    if (e.target.closest('[data-mvrefresh]')) {
      S.smsAt = Date.now();
      loadSms();
      loadCalls();
      return scanMail(true, true);
    }
    const x = mvCurrent();
    if (!x) return;
    if (e.target.closest('[data-mvdone]')) {
      if (v.done[x.mail.id]) delete v.done[x.mail.id];
      else v.done[x.mail.id] = Date.now();
      // 오래된 완료 기록 정리
      for (const [k, t] of Object.entries(v.done)) if (t < Date.now() - 60 * 864e5) delete v.done[k];
      schedulePhonePush();
      save();
      renderMailSumBadge();
      return renderMailView();
    }
    if (e.target.closest('[data-mvopen]')) {
      const r = await window.api.outlook.open(x.mail.id);
      if (!r.ok || (r.data && r.data.ok === false)) toast(`Outlook에서 열지 못했습니다: ${r.error || r.data?.error || ''}`);
      return;
    }
    if (e.target.closest('[data-mvco]')) return mvSetCompany(x);
    if (e.target.closest('[data-mvwork]')) return mvSetWork(x);
    if (e.target.closest('[data-airetry]')) {
      aiRes.delete(x.mail.id);
      S.aiErr = null;
      renderMailView();
      return aiQueue();
    }
    if (e.target.closest('[data-mvplay]')) return window.api.calls.openFile(x.mail.file);
    const mb = e.target.closest('[data-mvme]');
    if (mb || e.target.closest('[data-mvswap]')) {
      const spks = [...new Set((x.mail.lines || []).map((l) => l.spk).filter((v) => v != null))];
      const spk = mb ? +mb.dataset.mvme : spks.find((k) => k !== x.mail.me);
      if (spk == null) return;
      await window.api.calls.setMe({ name: x.mail.name, spk });
      x.mail.me = spk;
      x.mail.meBy = 'user';
      renderMailView();
      return loadCalls(); // 다른 통화도 내 목소리 기준으로 다시 맞춤
    }
    if (e.target.closest('[data-mvconv]')) {
      const m = S.callList?.find((y) => y.id === x.mail.id);
      if (!m) return;
      const st = await window.api.calls.status({ model: callState().model });
      if (!st.ok || !st.data.ready) return toast('먼저 설정 → 통화 녹음에서 음성 인식을 설치하세요.');
      if (!m.pending) m.redo = true;
      m.force = true;
      delete callState().failed[m.name];
      return queueCalls();
    }
    const du = e.target.closest('[data-mvdue]');
    if (du) return mvMake(du.dataset.mvdue, x, x.sum.dues[+du.dataset.i]);
    const mk = e.target.closest('[data-mvmk]');
    if (mk) return mvMake(mk.dataset.mvmk, x);
  });
  root.addEventListener('change', (e) => {
    const v = mvState();
    if (e.target.id === 'mv-days') {
      v.days = +e.target.value;
      save();
      if (v.days > mailState().days && Date.now() - (S.mailListAt || 0) > 0) scanMail(true, true);
      loadCalls();
      renderMailView();
    } else if (e.target.id === 'mv-src') {
      MV.src = e.target.value;
      renderMailView();
    } else if (e.target.id === 'mv-co') {
      MV.co = e.target.value;
      renderMailView();
    } else if (e.target.id === 'mv-ai') {
      aiToggle(e.target.checked);
    } else if (e.target.id === 'mv-done') {
      MV.showDone = e.target.checked;
      renderMailView();    } else if (e.target.id === 'mv-personal') {
      MV.showPersonal = e.target.checked;
      renderMailView();
    }
  });
  let qt = null;
  root.addEventListener('input', (e) => {
    if (e.target.id !== 'mv-q') return;
    MV.q = e.target.value;
    clearTimeout(qt);
    qt = setTimeout(renderMailView, 200);
  });
  // ↑↓ 로 메일 이동
  document.addEventListener('keydown', (e) => {
    if (!mvVisible() || document.querySelector('.modal-back, .modal') || /input|select|textarea/i.test(document.activeElement?.tagName || '')) return;
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const ids = [...$('#mailView').querySelectorAll('[data-mvid]')].map((n) => n.dataset.mvid);
    const i = ids.indexOf(MV.sel);
    const n = ids[Math.max(0, Math.min(ids.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
    if (n && n !== MV.sel) {
      e.preventDefault();
      MV.sel = n;
      renderMailView();
      $('#mailView .mv-item.cur')?.scrollIntoView({ block: 'nearest' });
    }
  });
}

/* ───────────── 카카오톡 등에서 복사한 글 → 일정 / 할 일 (Ctrl+Shift+D) ───────────── */
function openClipChooser({ text = '', app = '', copied = false } = {}) {
  const isKakao = /kakao/i.test(app);
  const src = isKakao ? '카카오톡' : app && !/electron|일정/i.test(app) ? app : '복사한 글';
  if (!text.trim()) {
    toast(isKakao ? '카톡 메시지를 복사(오른쪽 클릭 → 복사)한 뒤 Ctrl+Shift+D를 눌러 주세요.' : '복사한 글이 없습니다. 글을 복사한 뒤 Ctrl+Shift+D를 눌러 주세요.');
    return;
  }
  const today = D.today();
  const nd = new Date();
  const now = `${today}T${String(nd.getHours()).padStart(2, '0')}:${String(nd.getMinutes()).padStart(2, '0')}`;
  const { el, close } = openModal(
    `<div class="mhead"><h1>${h(src)}에서 일정·할 일 만들기</h1><button type="button" class="btn ghost icon" data-x aria-label="닫기">✕</button></div>
     <div class="mbody">
       <div class="small muted">${copied ? '선택한 글을 복사해 왔습니다.' : '선택한 글이 없어 복사해 둔 글을 가져왔습니다.'} 고쳐서 쓸 수 있습니다.</div>
       <div class="fld" style="margin-top:8px"><label class="lbl" for="cp-title">제목</label><input class="inp" id="cp-title"></div>
       <div class="fld" style="margin-top:8px"><label class="lbl" for="cp-t">내용</label><textarea class="inp" id="cp-t" rows="7">${h(text.slice(0, 4000))}</textarea></div>
       <div class="pk-found" id="cp-found"></div>
     </div>
     <div class="mfoot"><span class="note">Outlook에서는 선택한 메일, 카톡에서는 선택한 글</span><div class="spacer"></div>
       <button type="button" class="btn" data-x>취소</button>
       <button type="button" class="btn" data-mk="todo">할 일로</button>
       <button type="button" class="btn primary" data-mk="event">일정으로</button></div>`,
    { cls: 'wide' }
  );
  const ta = $('#cp-t', el);
  const ti = $('#cp-title', el);
  let titleTouched = false;
  ti.addEventListener('input', () => (titleTouched = true));
  const d = (x) => `${+x.slice(5, 7)}/${+x.slice(8, 10)}(${'일월화수목금토'[D.dow(x)]})`;
  const show = () => {
    const r = parseShared(ta.value, today, now);
    if (!titleTouched) ti.value = r.title;
    const f = $('#cp-found', el);
    f.className = `pk-found ${r.found ? '' : 'none'}`;
    f.innerHTML = r.found
      ? `<b>찾은 날짜</b> ${h(d(r.date))}${r.endDate !== r.date ? ` ~ ${h(d(r.endDate))}` : ''}${r.startTime ? ` ${h(r.startTime)}${r.endTime ? `~${h(r.endTime)}` : ''}` : ' 종일'}${r.place ? ` · ${h(r.place)}` : ''}`
      : '날짜를 찾지 못했습니다. 다음 창에서 직접 고르세요.';
    return r;
  };
  ta.addEventListener('input', show);
  show();
  setTimeout(() => ti.select(), 0);
  el.addEventListener('click', (e) => {
    if (e.target.closest('[data-x]')) return close();
    const b = e.target.closest('[data-mk]');
    if (!b) return;
    const r = show();
    const title = ti.value.trim() || r.title;
    const memo = `${src}: ${ta.value.trim()}`.slice(0, 1500);
    close();
    if (b.dataset.mk === 'todo') return openTodoDialog(null, { title, due: r.found ? r.date : null, time: r.startTime || '', memo });
    const st = r.startTime || '09:00';
    const [hh, mm] = st.split(':').map(Number);
    const v = Math.min(hh * 60 + mm + 60, 23 * 60 + 59);
    openEventDialog({
      date: r.date,
      preset: {
        title,
        date: r.date,
        endDate: r.endDate || r.date,
        allDay: r.allDay,
        startTime: st,
        endTime: r.endTime || `${String(Math.floor(v / 60)).padStart(2, '0')}:${String(v % 60).padStart(2, '0')}`,
        place: r.place || '',
        memo,
      },
    });
  });
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.id === 'cp-title' && !e.isComposing) {
      e.preventDefault();
      $('[data-mk="event"]', el).click();
    }
  });
}

const thDay = (d) => {
  const t = D.today();
  return d === t ? '오늘' : d === D.addDays(t, -1) ? '어제' : `${+d.slice(5, 7)}월 ${+d.slice(8, 10)}일 (${'일월화수목금토'[D.dow(d)]})`;
};
const thTime = (at) => {
  const hh = +at.slice(11, 13);
  return `${hh < 12 ? '오전' : '오후'} ${hh % 12 || 12}:${at.slice(14, 16)}`;
};
/* 같은 번호와 주고받은 문자 기록 (휴대폰과 연결 앱처럼) */
const threadCache = new Map();
async function loadThread(el) {
  const id = el.dataset.tid;
  let msgs = threadCache.get(id);
  if (!msgs) {
    const r = await window.api.phone.thread({ id, limit: 80 });
    const res = r.ok ? r.data : { ok: false };
    if (!res.ok) {
      if (el.isConnected) el.querySelector('.muted').textContent = '대화 기록을 불러오지 못했습니다.';
      return;
    }
    msgs = res.messages;
    threadCache.set(id, msgs);
    setTimeout(() => threadCache.delete(id), 60000);
  }
  if (!el.isConnected || el.dataset.tid !== id) return;
  const who = el.querySelector('.mv-th-h').textContent.replace(/^대화 기록 · /, '');
  let last = '';
  let prevMin = '';
  const html = msgs
    .map((m) => {
      const d = m.at.slice(0, 10);
      const sep = d !== last ? `<div class="mv-th-day">${h(thDay(d))}</div>` : '';
      last = d;
      const min = `${m.sent}|${m.at.slice(0, 16)}`;
      const head = min !== prevMin ? `<div class="mv-th-t">${m.sent ? '' : `${h(who)} `}${h(thTime(m.at))}</div>` : '';
      prevMin = min;
      return `${sep}<div class="mv-th-m ${m.sent ? 'me' : ''} ${m.id === id ? 'cur' : ''}">${head}<div class="b">${h(m.body)}</div></div>`;
    })
    .join('');
  el.innerHTML = `<div class="mv-th-h">${el.querySelector('.mv-th-h').innerHTML} <span class="muted">· ${msgs.length}건</span></div><div class="mv-th-l">${html || '<div class="muted small">기록이 없습니다.</div>'}</div>`;
  const l = el.querySelector('.mv-th-l');
  l.scrollTop = l.scrollHeight;
}


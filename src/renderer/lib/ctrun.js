// 명함 자동 반영: 회차 계산과 실행 기록(화면·저장소와 무관한 순수 함수)
const WD = ['일', '월', '화', '수', '목', '금', '토'];
const p2 = (n) => String(n).padStart(2, '0');
export const CT_LOG_MAX = 10;

// 12/28(월) 14:03
export function ctWhen(ms) {
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()}(${WD[d.getDay()]}) ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

// 다음 회차(요일·시각 여러 개 중 가장 이른 것)
export function ctNextDue(weekday, hours, now = new Date()) {
  let best = Infinity;
  for (const hour of [].concat(hours)) {
    const d = new Date(now);
    d.setHours(hour, 0, 0, 0);
    d.setDate(d.getDate() + ((weekday - d.getDay() + 7) % 7));
    if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 7);
    best = Math.min(best, d.getTime());
  }
  return best;
}

// 반영 결과 → 기록 1건. 명함 내용(이름·연락처)은 넣지 않고 건수·파일명·실패 이유만 남긴다.
export function ctLogEntry(res, { auto, at }) {
  const e = { at, auto: !!auto, kind: !res?.ok ? 'fail' : res.skipped ? 'none' : 'done' };
  if (e.kind === 'fail') e.msg = String(res?.msg || '알 수 없는 오류').slice(0, 200);
  if (e.kind === 'done') {
    e.add = res.add || 0;
    e.upd = res.upd || 0;
  }
  if (res?.fileName) e.file = res.fileName;
  if (res?.swept) e.swept = res.swept;
  if (res?.cleaned) e.cleaned = res.cleaned;
  return e;
}

// 최신이 앞. 최근 10회만 보관
export const ctPushLog = (log, e) => [e, ...(Array.isArray(log) ? log : [])].slice(0, CT_LOG_MAX);

export function ctResultText(e) {
  if (e.kind === 'fail') return '실패: ' + e.msg;
  if (e.kind === 'none') return '새 파일 없음';
  return `${e.add}명 추가, ${e.upd}명 갱신`;
}

export function ctExtraText(e) {
  return [e.swept ? `다운로드에서 ${e.swept}개 이동` : '', e.cleaned ? `오래된 파일 ${e.cleaned}개 삭제` : ''].filter(Boolean).join(' · ');
}

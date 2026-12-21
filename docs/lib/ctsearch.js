// 연락처 검색(휴대폰 앱): PC가 보낸 contacts.json 풀기와 검색. 화면과 무관한 순수 함수.

/** { f:[필드명], c:[[값…]] } → [{ co, name, … }] */
export function unpackContacts(d) {
  if (!d || !Array.isArray(d.f) || !Array.isArray(d.c)) return [];
  return d.c
    .filter((r) => Array.isArray(r))
    .map((r) => {
      const o = {};
      d.f.forEach((k, i) => (o[k] = r[i] == null ? '' : String(r[i])));
      return o;
    })
    .filter((o) => o.name);
}

const digits = (s) => String(s || '').replace(/\D/g, '');
const low = (s) => String(s || '').toLowerCase().replace(/\s+/g, '');

/** 검색어를 단어로 나눔. 숫자·하이픈·괄호·+ 로만 된 단어는 전화번호 검색(숫자만 비교) */
export function parseQuery(q) {
  return String(q || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => {
      const isPhone = /^[\d\-+().]+$/.test(w) && digits(w).length >= 2;
      return isPhone ? { phone: digits(w) } : { text: low(w) };
    });
}

/**
 * 이름·회사·전화번호·메일로 검색. 여러 단어는 모두 걸려야 함(예: "가나 김민").
 * 정렬: 이름이 검색어와 같은 사람 → 이름이 검색어로 시작 → 나머지, 각각 회사·이름 순
 */
export function searchContacts(list, q) {
  const terms = parseQuery(q);
  if (!terms.length) return [];
  const out = [];
  for (const c of list || []) {
    const name = low(c.name);
    const text = [name, low(c.co), low(c.email)];
    const phones = [digits(c.mobile), digits(c.tel)].filter(Boolean);
    const ok = terms.every((t) =>
      t.phone ? phones.some((p) => p.includes(t.phone)) || text.some((f) => f.includes(t.phone)) : text.some((f) => f.includes(t.text))
    );
    if (!ok) continue;
    let rank = 2;
    for (const t of terms) {
      if (!t.text) continue;
      if (name === t.text) rank = Math.min(rank, 0);
      else if (name.startsWith(t.text)) rank = Math.min(rank, 1);
    }
    out.push({ c, rank });
  }
  out.sort(
    (a, b) =>
      a.rank - b.rank ||
      (a.c.co || '').localeCompare(b.c.co || '', 'ko') ||
      (a.c.name || '').localeCompare(b.c.name || '', 'ko')
  );
  return out.map((x) => x.c);
}

/** 전화 걸기용 번호(숫자와 + 만) */
export const telHref = (s) => String(s || '').replace(/[^\d+]/g, '');

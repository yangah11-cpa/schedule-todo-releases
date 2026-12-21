// 휴대폰 앱으로 보낼 연락처 묶음(화면·저장소와 무관한 순수 함수)
// 구글 드라이브 앱 전용 숨김 공간(appDataFolder)의 contacts.json 으로만 올린다.
export const CT_PHONE_FIELDS = ['co', 'name', 'dept', 'title', 'email', 'mobile', 'tel', 'fax', 'addr', 'memo'];
export const CT_PHONE_FILE = 'contacts.json';

const clean = (v) => (v == null ? '' : String(v).trim());

/** 연락처 목록 → { v, f, c } (이름 없는 줄 제외, 끝의 빈 칸 생략) */
export function packContacts(list) {
  const c = [];
  for (const x of list || []) {
    if (!x || !clean(x.name)) continue;
    const row = CT_PHONE_FIELDS.map((k) => clean(x[k]));
    while (row.length && !row[row.length - 1]) row.pop();
    c.push(row);
  }
  return { v: 1, f: CT_PHONE_FIELDS.slice(), c };
}

/** 내용이 바뀌었는지 비교용 짧은 해시(FNV-1a 32비트) */
export function hashText(s) {
  let h = 0x811c9dc5;
  const t = String(s);
  for (let i = 0; i < t.length; i++) {
    h ^= t.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

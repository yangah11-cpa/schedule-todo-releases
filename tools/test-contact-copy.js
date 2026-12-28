// 네트워크나 시스템 클립보드를 쓰지 않고 실제 연락처 복사 처리기를 검사한다.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8');
const start = source.indexOf('function copyContactValue(');
const end = source.indexOf('/* ───────────── 메모 탭', start);
assert(start >= 0 && end > start);
const view = { addEventListener() {}, contains: (node) => node.inside };
let selection, onCopy;
vm.runInNewContext(source.slice(start, end) + 'bindContactsTab();', {
  $: (id) => id === '#contactsView' ? view : null,
  window: { getSelection: () => selection },
  document: { addEventListener(type, fn) { if (type === 'copy') onCopy = fn; } },
});
function check(text, expected, options = {}) {
  const parent = { closest: (selector) => selector.includes('table.') ? !options.other : !options.cells };
  const range = {
    commonAncestorContainer: { inside: !options.outside, nodeType: 3, parentElement: parent },
    cloneContents: () => ({ querySelectorAll: () => options.cells.map(textContent => ({ textContent })) }),
  };
  selection = { toString: () => text, rangeCount: 1, isCollapsed: !text, getRangeAt: () => range };
  const data = {};
  let handled = false;
  onCopy({
    target: { closest: () => options.input },
    clipboardData: { setData: (key, value) => { data[key] = value; } },
    preventDefault: () => { handled = true; },
  });
  assert.equal(handled, expected !== null);
  assert.deepEqual(data, expected === null ? {} : { 'text/plain': expected });
}
for (const value of ['010-0000-0000', 'test@example.invalid', '예시로 12  3층', '이름', '부서', '직함', '한 줄\n다음 줄', '0000']) {
  check('\t' + value + '\t\r\n', value);
}
check('\ttest@example.invalid\t', 'test@example.invalid', { cells: ['', 'test@example.invalid', ' '] });
check('회사\t이름', null, { cells: ['회사', '이름'] });
check('회사이름', null, { cells: ['회사', '이름'] });
check('회사\n이름', null, { cells: ['회사', '이름'] });
check('\t\n', null);
check('', null);
check('검색', null, { input: true });
check('다른 표', null, { other: true });
check('다른 탭', null, { outside: true });
view.hidden = true;
check('숨긴 탭', null);
console.log('PASS: contacts copy, selection boundaries, multiple cells and unaffected fields');

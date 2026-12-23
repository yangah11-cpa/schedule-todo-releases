// 묶기 전 기본 확인: node tools/check.js  (외부 라이브러리·인터넷 필요 없음)
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const at = (...p) => path.join(root, ...p);
const read = (f) => fs.readFileSync(at(f), 'utf8');
let bad = 0;
const report = (name, errs) => {
  console.log(`${errs.length ? '실패' : '통과'}  ${name}`);
  for (const e of errs) console.log(`      - ${e}`);
  bad += errs.length;
};

const walk = (dir) =>
  fs.readdirSync(at(dir), { withFileTypes: true }).flatMap((e) => {
    const f = `${dir}/${e.name}`;
    if (e.isDirectory()) return e.name === 'vendor' ? [] : walk(f);
    return [f];
  });
const files = [...walk('src'), ...walk('docs')];
const js = files.filter((f) => f.endsWith('.js'));
const isModule = (f) => (f.startsWith('docs/') && f !== 'docs/sw.js') || f.startsWith('src/renderer/');

// 1. 문법
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'st-check-'));
report(
  `문법 (${js.length}개 파일)`,
  js.flatMap((f) => {
    const t = path.join(tmp, isModule(f) ? 'x.mjs' : 'x.cjs');
    fs.copyFileSync(at(f), t);
    const r = spawnSync(process.execPath, ['--check', t], { encoding: 'utf8' });
    return r.status === 0 ? [] : [`${f}: ${r.stderr.split('\n').slice(0, 5).join(' | ')}`];
  })
);
fs.rmSync(tmp, { recursive: true, force: true });

// 2. 불러오는 파일이 실제로 있는지
report(
  '불러오는 파일 위치',
  js.flatMap((f) => {
    const re = isModule(f) ? /(?:from\s+|import\s*\(\s*|^import\s+)['"](\.{1,2}\/[^'"]+)['"]/gm : /require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g;
    return [...read(f).matchAll(re)]
      .map((m) => path.join(path.dirname(at(f)), m[1]))
      .filter((p) => !fs.existsSync(p) && !fs.existsSync(`${p}.js`))
      .map((p) => `${f} → ${path.relative(root, p)} 없음`);
  })
);

// 3. preload에서 부르는 기능이 main에 있는지
const handled = new Set([...read('src/main.js').matchAll(/ipcMain\.handle\(\s*'([^']+)'/g)].map((m) => m[1]));
const called = [...read('src/preload.js').matchAll(/(?:call\(|invoke\()'([^']+)'/g)].map((m) => m[1]);
report(`preload ↔ main 연결 (${called.length}개)`, called.filter((c) => !handled.has(c)).map((c) => `main.js에 '${c}' 없음`));

// 4. PC와 휴대폰이 함께 쓰는 파일은 내용이 같아야 함
report(
  'PC·휴대폰 공용 파일 일치',
  ['dates', 'recur', 'lunar', 'holidays', 'gsync', 'mailparse']
    .filter((n) => read(`src/renderer/lib/${n}.js`) !== read(`docs/lib/${n}.js`))
    .map((n) => `${n}.js가 src/renderer/lib과 docs/lib에서 다름`)
);

// 5. 휴대폰 앱 오프라인 목록
const shell = /const SHELL = \[([\s\S]*?)\]/.exec(read('docs/sw.js'))?.[1] || '';
const shellFiles = [...shell.matchAll(/'\.\/([^']*)'/g)].map((m) => m[1]).filter(Boolean);
report('휴대폰 앱 오프라인 목록', [
  ...(shellFiles.length ? [] : ['sw.js의 SHELL 목록을 찾지 못함']),
  ...shellFiles.filter((f) => !fs.existsSync(at('docs', f))).map((f) => `docs/${f} 없음`),
  ...walk('docs/lib').map((f) => f.slice(5)).filter((f) => !shellFiles.includes(f)).map((f) => `sw.js SHELL에 ./${f} 추가 필요`),
]);

// 6. 버전 표시
const version = JSON.parse(read('package.json')).version;
const top = /^## (\S+)/m.exec(read('RELEASE_NOTES.md'))?.[1];
report('버전 표시', [
  ...(/^\d+\.\d+\.\d+$/.test(version) ? [] : [`package.json version 형식 오류: ${version}`]),
  ...(top === version ? [] : [`RELEASE_NOTES.md 맨 위(${top})와 package.json(${version})이 다름`]),
  ...(/VERSION = '\d+\.\d+\.\d+'/.test(read('docs/config.js')) ? [] : ['docs/config.js VERSION 없음']),
  ...(/CACHE = 'st-pwa-v\d+'/.test(read('docs/sw.js')) ? [] : ['docs/sw.js CACHE 없음']),
]);

// 7. 키 값·줄인 코드
report(
  '키 값·생략된 코드 없음',
  files
    .filter((f) => /\.(js|html|css|json|webmanifest)$/.test(f))
    .flatMap((f) => {
      const t = read(f);
      const out = [];
      if (/sk-ant-[A-Za-z0-9_-]{20,}|sk-proj-[A-Za-z0-9_-]{20,}|GOCSPX-[A-Za-z0-9_-]{15,}|AIza[0-9A-Za-z_-]{30,}|gh[pousr]_[A-Za-z0-9]{30,}|BEGIN [A-Z ]*PRIVATE KEY/.test(t)) out.push(`${f}: 키로 보이는 값이 있음`);
      if (/(?:\/\/|\/\*)\s*(?:\.{3}|…)\s*(?:기존|나머지|이하|중략|생략|rest|existing|unchanged)/i.test(t)) out.push(`${f}: 코드를 줄인 표시가 있음`);
      return out;
    })
);

console.log(bad ? `\n문제 ${bad}건 — 고친 뒤 다시 실행하세요.` : `\n모두 통과 (PC ${version})`);
process.exit(bad ? 1 : 0);

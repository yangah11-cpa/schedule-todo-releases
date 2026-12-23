// PC 자료 보호. Electron 없이 임시 폴더에서도 같은 함수를 시험할 수 있다.
const fs = require('fs');
const path = require('path');
const { randomUUID, createHash } = require('crypto');

function validData(d) {
  const records = (xs) => Array.isArray(xs) && xs.every((x) => x && typeof x === 'object' && !Array.isArray(x));
  if (!d || !records(d.events) || !records(d.todos)) return false;
  if (!Object.hasOwn(d, 'memo')) return true; // 메모 기능 이전 자료
  const m = d.memo;
  return !!m && records(m.cos) && records(m.notes) && m.notes.every((n) =>
    (typeof n.html === 'string' || Array.isArray(n.boxes)) &&
    (n.boxes == null || (records(n.boxes) && n.boxes.every((b) => typeof b.html === 'string'))));
}

function snapshot(file) {
  try {
    const raw = fs.readFileSync(file);
    const data = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''));
    return validData(data) ? { data, raw } : { damaged: true };
  } catch (err) {
    if (err.code === 'ENOENT') return { missing: true };
    if (err instanceof SyntaxError) return { damaged: true };
    throw err; // 읽기 권한 오류 등을 새 설치로 간주하지 않는다.
  }
}

function hasFiles(dir) {
  try {
    return fs.readdirSync(dir).length > 0;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return false;
  }
}

function loadData(file) {
  const dir = path.dirname(file);
  const primary = snapshot(file);
  if (primary.data) {
    // 목록에서 사라진 것을 추측하지 않는다. 정상 저장된 삭제 후보만 처리한다.
    if (primary.data.memo?.pendingCleanup?.length) {
      try {
        const backup = snapshot(path.join(dir, 'data.bak.json'));
        if (backup.data?.memo) cleanMemo(dir, primary.data.memo, backup.data.memo);
      } catch { /* 백업이나 파일 상태를 확인할 수 없으면 다음 시작까지 보류 */ }
    }
    return { data: primary.data };
  }
  const backup = snapshot(path.join(dir, 'data.bak.json'));
  if (backup.data) {
    // 정상 백업을 손상된 원본으로 덮지 않도록, 자동 저장 전에 원본부터 복구한다.
    const id = randomUUID();
    if (!primary.missing) fs.copyFileSync(file, file + '.damaged-' + id, fs.constants.COPYFILE_EXCL);
    const tmp = file + '.restore-' + id;
    fs.writeFileSync(tmp, backup.raw, { flag: 'wx', flush: true });
    fs.renameSync(tmp, file);
    return { data: backup.data, restored: true };
  }
  if (primary.missing && backup.missing && !fs.existsSync(file + '.tmp') &&
      !hasFiles(path.join(dir, 'memo-img')) && !hasFiles(path.join(dir, 'memo-files'))) {
    return { data: { version: 1, events: [], todos: [], settings: {} } };
  }
  throw new Error('저장 자료와 백업을 확인할 수 없습니다.');
}

// 새 버전에서 편집·삭제한 노트에서 빠진 그림/첨부만 후보로 기록한다.
// 예전 자료, 백업 가져오기, 화면을 열지 못한 경우에는 전체 폴더를 비우지 않는다.
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
function cleanMemo(dir, memo, backup) {
  if (!Array.isArray(memo.pendingCleanup)) return;
  const current = JSON.stringify(memo.notes).toLowerCase();
  const previous = JSON.stringify(backup.notes).toLowerCase();
  memo.pendingCleanup = memo.pendingCleanup.filter((item) => {
    const { id, at, ext } = item || {};
    if (typeof id !== 'string' || !uuid.test(id) || !Number.isSafeInteger(at) || at <= 0 ||
        typeof ext !== 'string' || (ext && !/^\.(png|jpe?g|gif|webp|bmp)$/i.test(ext))) return false;
    if (current.includes(id.toLowerCase())) return false;
    if (previous.includes(id.toLowerCase()) || Date.now() - at < 86400000) return true;
    const base = path.join(dir, ext ? 'memo-img' : 'memo-files');
    const target = path.join(base, id + ext);
    try {
      if (fs.lstatSync(base).isSymbolicLink()) return true;
      const st = fs.lstatSync(target);
      if (st.isSymbolicLink() || Date.now() - st.mtimeMs < 86400000) return true;
      if (ext) {
        if (!st.isFile()) return true;
        fs.unlinkSync(target);
      } else {
        // 앱에서 만든 첨부 전용 폴더(파일 1개)만 정리. 재귀 삭제 금지.
        if (!st.isDirectory()) return true;
        const names = fs.readdirSync(target);
        if (names.length !== 1) return true;
        const child = path.join(target, names[0]);
        const info = fs.lstatSync(child);
        if (!info.isFile() || Date.now() - info.mtimeMs < 86400000) return true;
        fs.unlinkSync(child);
        fs.rmdirSync(target);
      }
      return false;
    } catch (err) {
      return err.code !== 'ENOENT';
    }
  });
}

const cardName = (name) => !name.startsWith('~$') && /(개인명함첩|리멤버).*\.(xlsx|xlsm|xls|csv)$/i.test(name);
function checkFolders(fromDir, toDir) {
  const from = fromDir || path.join(require('os').homedir(), 'Downloads');
  if (!toDir) throw new Error('명함 폴더를 지정해 주세요.');
  const dest = fs.realpathSync.native(toDir);
  const ds = fs.statSync(dest, { bigint: true });
  if (!ds.isDirectory()) throw new Error('명함 폴더를 확인해 주세요.');
  let src;
  try {
    src = fs.realpathSync.native(from);
  } catch (err) {
    if (err.code === 'ENOENT') return { src: null, dest };
    throw err;
  }
  const ss = fs.statSync(src, { bigint: true });
  if (src.toLowerCase() === dest.toLowerCase() || (ss.ino !== 0n && ss.dev === ds.dev && ss.ino === ds.ino)) {
    throw new Error('다운로드와 명함 폴더가 같습니다. 다른 명함 폴더를 선택해 주세요. 이동과 정리를 중단했습니다.');
  }
  return { src, dest };
}

function digest(file) {
  const hash = createHash('sha256');
  const buf = Buffer.allocUnsafe(128 * 1024);
  const fd = fs.openSync(file, 'r');
  try {
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

function unchanged(file, before) {
  const after = fs.lstatSync(file, { bigint: true });
  return ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every((k) => before[k] === after[k]);
}

function moveCard(source, dest, name) {
  const before = fs.lstatSync(source, { bigint: true });
  if (!before.isFile()) throw new Error('일반 파일이 아닙니다.');
  const { name: stem, ext } = path.parse(name);
  // 검증 도중 종료돼도 미완성 파일이 명함 엑셀로 반영되지 않도록 별도 확장자를 쓴다.
  const tmp = path.join(dest, '.card-' + randomUUID() + '.tmp');
  fs.copyFileSync(source, tmp, fs.constants.COPYFILE_EXCL);
  try {
    const fd = fs.openSync(tmp, 'r+');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    const expected = digest(source);
    if (digest(tmp) !== expected || !unchanged(source, before)) throw new Error('이동 중 원본 또는 복사본이 바뀌었습니다.');
    fs.utimesSync(tmp, Number(before.atimeNs) / 1e9, Number(before.mtimeNs) / 1e9);
    // 파일 이름을 선점하지 못하면 다음 번호로 재시도. 기존 파일 덮어쓰기 금지.
    for (let i = 1; i <= 10000; i++) {
      const next = i === 1 ? name : stem + ' (' + i + ')' + ext;
      const target = path.join(dest, next);
      try {
        try {
          fs.linkSync(tmp, target);
        } catch (err) {
          if (!['ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EINVAL', 'EXDEV'].includes(err.code)) throw err;
          fs.copyFileSync(tmp, target, fs.constants.COPYFILE_EXCL);
        }
      } catch (err) {
        if (err.code === 'EEXIST') continue;
        throw err;
      }
      const copied = fs.lstatSync(target, { bigint: true });
      if (!copied.isFile() || copied.size !== before.size || digest(target) !== expected ||
          !unchanged(target, copied) || !unchanged(source, before)) throw new Error('이동 결과를 확인할 수 없습니다.');
      fs.unlinkSync(source);
      return next;
    }
    throw new Error('같은 이름의 파일이 너무 많습니다.');
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* 임시 파일은 반영·정리 대상에서 제외 */ }
  }
}

function sweepCards(fromDir, toDir) {
  const { src, dest } = checkFolders(fromDir, toDir);
  const moved = [];
  if (!src) return { moved };
  for (const name of fs.readdirSync(src).filter(cardName)) {
    const source = path.join(src, name);
    if (!fs.lstatSync(source).isFile()) continue;
    try {
      moved.push(moveCard(source, dest, name));
    } catch (err) {
      throw new Error('명함 이동 실패 (' + (err.code || err.message) + '). 다운로드 원본을 확인하세요. 이번 정리는 건너뜁니다.');
    }
  }
  return { moved };
}

function cleanupCards(folder, keep, fromDir) {
  const { dest } = checkFolders(fromDir, folder); // 자동 이동이 꺼진 경우에도 검사
  const files = fs.readdirSync(dest).filter(cardName).map((name) => {
    const file = path.join(dest, name);
    return { name, file, st: fs.lstatSync(file, { bigint: true }) };
  }).filter((x) => x.st.isFile()).sort((a, b) => Number(b.st.mtimeNs - a.st.mtimeNs) || Number(b.st.birthtimeNs - a.st.birthtimeNs));
  const deleted = [];
  for (const { name, file, st } of files.slice(Math.max(3, keep || 3))) {
    const now = fs.lstatSync(file, { bigint: true });
    if (now.ino !== st.ino || now.ctimeNs !== st.ctimeNs || !now.isFile()) throw new Error('정리 중 파일이 바뀌었습니다.');
    fs.unlinkSync(file);
    deleted.push(name);
  }
  return { deleted };
}

module.exports = { loadData, validData, sweepCards, cleanupCards };

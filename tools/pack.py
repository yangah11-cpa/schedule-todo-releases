"""사용자에게 줄 파일 만들기 (외부 라이브러리·인터넷 필요 없음)

  python tools/pack.py                 out/ 에 결과 파일을 만든다
  python tools/pack.py mark-uploaded   사용자가 지난 결과를 GitHub에 올렸다고 확인했을 때, 고치기 전에 실행

BASE.json (소스 zip에만 있음)
  github : GitHub에 올라가 있는 파일들의 해시. 올릴 파일을 고르는 기준
  last   : 마지막으로 사용자에게 준 판의 해시와 버전. 버전을 올렸는지 확인하는 기준
"""
import hashlib
import json
import re
import sys
import zipfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BASE = ROOT / 'BASE.json'
OUT = ROOT / 'out'
SKIP_TOP = {'.git', 'node_modules', 'dist', 'out', 'BASE.json'}
OCR = 'docs/vendor/ocr/'  # 용량이 커서 소스 zip에는 넣지 않음. GitHub에는 그대로 있음


def sources():
    found = {}
    for p in sorted(ROOT.rglob('*')):
        rel = p.relative_to(ROOT).as_posix()
        if not p.is_file() or rel.split('/')[0] in SKIP_TOP or '__pycache__' in rel or rel.startswith(OCR):
            continue
        found[rel] = hashlib.sha256(p.read_bytes()).hexdigest()
    return found


def versions():
    def grab(name, pattern):
        m = re.search(pattern, (ROOT / name).read_text('utf-8'))
        if not m:
            sys.exit(f'{name}에서 버전을 찾지 못했습니다.')
        return m.group(1)

    return {
        'pc': json.loads((ROOT / 'package.json').read_text('utf-8'))['version'],
        'pwa': grab('docs/config.js', r"VERSION = '([\d.]+)'"),
        'cache': grab('docs/sw.js', r"CACHE = 'st-pwa-v(\d+)'"),
    }


def newer(a, b):
    return [int(x) for x in a.split('.')] > [int(x) for x in b.split('.')]


def changed(now, before):
    return [f for f in now if before.get(f) != now[f]], [f for f in before if f not in now]


def touches(names, prefix):
    return any(n.startswith(prefix) for n in names)


def write_zip(name, names, prefix='', extra=None):
    OUT.mkdir(exist_ok=True)
    target = OUT / name
    with zipfile.ZipFile(target, 'w', zipfile.ZIP_DEFLATED) as z:
        for n in names:
            z.write(ROOT / n, prefix + n)
        for n, text in (extra or {}).items():
            z.writestr(prefix + n, text)
    with zipfile.ZipFile(target) as z:
        if z.testzip():
            sys.exit(f'{name}이 손상되었습니다.')
    print(f'만듦  out/{name}  ({target.stat().st_size / 1e6:.1f} MB)')


def main():
    now, ver = sources(), versions()
    base = json.loads(BASE.read_text('utf-8')) if BASE.exists() else None

    if sys.argv[1:] == ['mark-uploaded']:
        if not base:
            sys.exit('BASE.json이 없습니다.')
        if now != base['last']['files']:
            sys.exit('이미 고친 파일이 있습니다. 받은 소스 zip을 새로 푼 직후에 실행하세요.')
        base['github'] = base['last']['files']
        BASE.write_text(json.dumps(base, ensure_ascii=False, indent=1), 'utf-8')
        print('GitHub에 올린 것으로 기록했습니다.')
        return
    if sys.argv[1:]:
        sys.exit(__doc__)

    pc_files = [f for f in now if f == 'package.json' or f.startswith('src/')]
    if not base:
        print('BASE.json이 없어 PC 패치만 만듭니다. 바뀐 파일은 git으로 확인하세요.')
        write_zip(f'일정할일_PC패치_{ver["pc"]}.zip', pc_files)
        return

    last = base['last']
    mod, gone = changed(now, last['files'])
    if not mod and not gone:
        sys.exit('지난번 판에서 바뀐 파일이 없습니다.')
    pc = touches(mod + gone, 'src/')
    pwa = touches(mod + gone, 'docs/')
    errors = []
    if pc and not newer(ver['pc'], last['pc']):
        errors.append(f'src/가 바뀌었으니 package.json version을 {last["pc"]}보다 올리세요.')
    if pwa and not newer(ver['pwa'], last['pwa']):
        errors.append(f'docs/가 바뀌었으니 docs/config.js VERSION을 {last["pwa"]}보다 올리세요.')
    if pwa and int(ver['cache']) <= int(last['cache']):
        errors.append(f'docs/가 바뀌었으니 docs/sw.js CACHE를 st-pwa-v{last["cache"]}보다 올리세요.')
    if errors:
        sys.exit('묶지 않았습니다.\n- ' + '\n- '.join(errors))

    if OUT.exists():
        for old in OUT.glob('일정할일_*.zip'):
            old.unlink()
    day = datetime.now(timezone(timedelta(hours=9))).strftime('%y%m%d')
    if pc:
        write_zip(f'일정할일_PC패치_{ver["pc"]}.zip', pc_files)
    up, removed = changed(now, base['github'])
    write_zip(f'일정할일_GitHub올릴파일_{day}.zip', up)
    new_base = {'github': base['github'], 'last': {**ver, 'files': now}}
    write_zip(
        f'일정할일_소스_{day}.zip', list(now), 'schedule-todo/',
        {'BASE.json': json.dumps(new_base, ensure_ascii=False, indent=1)},
    )

    print(f'\nPC {last["pc"]} → {ver["pc"]} · 휴대폰 {last["pwa"]} → {ver["pwa"]}')
    print('이번에 바뀐 파일:', *(mod + [f'(삭제) {f}' for f in gone]), sep='\n  ')
    if len(up) > 100:
        print(f'\n주의: 올릴 파일이 {len(up)}개입니다. GitHub 화면에서는 한 번에 100개까지만 올릴 수 있습니다.')
    if removed:
        print('\nGitHub에서 직접 지워야 할 파일:', *removed, sep='\n  ')


main()

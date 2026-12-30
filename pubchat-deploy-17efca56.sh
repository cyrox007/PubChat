#!/usr/bin/env bash
# Exact PubChat release 17efca56; run only after successful final CI and with owner approval.
# Usage: bash pubchat-deploy-17efca56.sh [ARCHIVE]
set -Eeuo pipefail
umask 077
cd /home/projects/pubchat
OLD=0372e27794f8619e169da2e139909f0d8bc1b16d
NEW=17efca56faf2c39fed344557040a561faec63a5d
EXPECTED_TREE=42b1c665f437618a265ca47af1955e7333a66c13
A="${1:-/root/pubchat-dist-17efca56.tar.gz}"
ARCHIVE_SHA=d911b2ed9e55f13cd96f975649cf80c9ce273a1cd499ce79b6d48ac013378fdc
PARENT=a6r0t5u55005
TARGET=b7s1u6v66006
test "$(git rev-parse HEAD)" = "$OLD"
test -z "$(git status --porcelain --untracked-files=no)"
test -f "$A"
printf '%s  %s\n' "$ARCHIVE_SHA" "$A" | sha256sum -c -
systemctl is-active --quiet pubchat-backend.socket
systemctl is-active --quiet pubchat-backend.service
test "$(systemctl show -p WorkingDirectory --value pubchat-backend.service)" = /home/projects/pubchat/backend
systemctl show -p ExecReload --value pubchat-backend.service | grep -q -- '-HUP'
nginx -t
curl -fsS --max-time 5 http://127.0.0.1:9000/health/ready >/dev/null
git fetch origin main
test "$(git rev-parse origin/main)" = "$NEW"
test "$(git rev-parse "$NEW^{tree}")" = "$EXPECTED_TREE"
git merge-base --is-ancestor "$OLD" "$NEW"
# If requirements changed, inspect exact dependency delta and plan separate
# validated venv; do not silently install/pip-upgrade on this small server.
git diff --quiet "$OLD" "$NEW" -- backend/requirements.txt || { echo "Dependencies changed; STOP"; exit 1; }

B=$(mktemp -d /var/backups/pubchat-release-before.XXXXXX)
chmod 700 "$B"
echo "Backup directory: $B"
git bundle create "$B/code.bundle" HEAD
git bundle verify "$B/code.bundle"
tar -czf "$B/dist.tar.gz" -C frontend dist
tar -tzf "$B/dist.tar.gz" >/dev/null
mkdir "$B/stage"
python3 - "$A" "$B/stage" "$NEW" "$(git rev-parse "$NEW^{tree}")" <<'PY'
import hashlib,json,sys,tarfile,pathlib
archive,stage,target,tree=sys.argv[1:]
dest=pathlib.Path(stage)
with tarfile.open(archive,'r:gz') as t:
    members=t.getmembers()
    names=[m.name for m in members]
    assert len(names)==len(set(names))
    assert all(m.isfile() and not pathlib.PurePosixPath(m.name).is_absolute() and '..' not in pathlib.PurePosixPath(m.name).parts for m in members)
    manifest=json.load(t.extractfile('release-manifest.json'))
    assert manifest['commit']==target and manifest['tree']==tree
    assert manifest['build']['VITE_API_BASE_URL']=='/api' and not manifest['build']['VITE_API_WS_SERVER_URL']
    files=manifest['files']
    assert {'dist/index.html','dist/service-worker.js','dist/offline.html'} <= set(files)
    assert set(names)==set(files)|{'release-manifest.json'}
    assert all(n.startswith('dist/') for n in files)
    for n,expected in files.items():
        data=t.extractfile(n).read()
        assert len(data)==expected['size'] and hashlib.sha256(data).hexdigest()==expected['sha256']
        targetfile=dest/n
        targetfile.parent.mkdir(parents=True,exist_ok=True)
        targetfile.write_bytes(data)
    (dest/'release-manifest.json').write_text(json.dumps(manifest))
print('Archive verified against final commit and tree')
PY

# DB maintenance helper only consumes app's existing DB settings and service
# overrides. No URLs, passwords, process environment, or backup contents printed.
cat >"$B/db-maintenance.py" <<'PY'
import os,sys,pathlib,subprocess,shutil,re
root=pathlib.Path(sys.argv[1])
action,parent,target=sys.argv[2:]
keys=('DB_HOST','DB_PORT','DB_NAME','DB_USER','DB_PASSWORD')
try:
    pid=int(subprocess.check_output(['systemctl','show','pubchat-backend.service','-p','MainPID','--value']))
    assert pid>1
    # Match the running backend's explicit DB overrides; the normal dotenv
    # configuration falls back to the same backend WorkingDirectory.
    entries=pathlib.Path(f'/proc/{pid}/environ').read_bytes().split(b'\0')
    src={k: next((line[len(k)+1:].decode() for line in entries if line.startswith(k.encode()+b'=')),None) for k in keys}
    del entries
    for k in keys:
        os.environ.pop(k,None)
        if src[k] is not None: os.environ[k]=src[k]
    # This helper lives in the protected backup directory, not in backend/.
    sys.path.insert(0,str(pathlib.Path.cwd()))
    from settings import config
    from sqlalchemy import create_engine,text
    from alembic.runtime.migration import MigrationContext
    from alembic.config import Config as AlembicConfig
    from alembic.script import ScriptDirectory
    engine=create_engine(config.database_url(),pool_pre_ping=True)
    with engine.connect() as conn:
        heads=tuple(MigrationContext.configure(conn).get_current_heads())
        print('Actual DB revision(s):',heads,flush=True)
        assert heads in ((parent,),(target,)), 'Unexpected production revision; STOP'
        size=int(conn.execute(text('SELECT pg_database_size(current_database())')).scalar_one())
        print('Database bytes:',size,flush=True)
        server_num=int(conn.execute(text('SHOW server_version_num')).scalar_one())
        server_major=str(server_num//10000) if server_num>=100000 else f'{server_num//10000}.{server_num//100%100}'
        print('PostgreSQL server major:',server_major,flush=True)
        if action=='backup':
            assert shutil.disk_usage(root).free > size + 1073741824, 'Insufficient backup storage'
    engine.dispose()
    log=root/'db-maintenance.log'
    if action=='backup':
        # Select a matching major-version pair; never try a mismatched client
        # or install packages silently. Record paths and version strings only.
        pgtools={}
        for name in ('pg_dump','pg_restore'):
            candidates=[str(pathlib.Path('/usr/lib/postgresql')/server_major/'bin'/name),shutil.which(name,path=os.defpath),shutil.which(name)]
            found=[]
            for path in dict.fromkeys(p for p in candidates if p):
                if not pathlib.Path(path).is_file() or not os.access(path,os.X_OK): continue
                try:
                    version=subprocess.check_output([path,'--version'],text=True,stderr=subprocess.DEVNULL,timeout=5).strip()
                except (OSError,subprocess.SubprocessError): continue
                match=re.match(rf'^{name} \(PostgreSQL\) (\d+)(?:\.(\d+))?',version)
                if not match: continue
                major=match[1] if int(match[1])>=10 else f'{match[1]}.{match[2]}'
                found.append(f'{path}: {version}')
                if major==server_major:
                    pgtools[name]=path
                    print('Verified PostgreSQL client:',path,version,flush=True)
                    break
            if name not in pgtools:
                print(f'STOP: PostgreSQL server major {server_major}; matching {name} not found. Checked: '+('; '.join(found) or 'no usable binaries'),file=sys.stderr,flush=True)
                sys.exit(1)
        # No password in command arguments. Private temporary pgpass under
        # mode-0700 backup dir; remove even on error.
        def esc(v): return str(v).replace('\\','\\\\').replace(':','\\:')
        host,user,db,password=config.DB_HOST,config.DB_USER,config.DB_NAME,config.DB_PASSWORD
        passfile=root/'pgpass.tmp'
        passfile.write_text(':'.join(map(esc,[host,config.DB_PORT,db,user,password]))+'\n')
        passfile.chmod(0o600)
        env={k:v for k,v in os.environ.items() if not k.startswith('PG')}
        env.update(PGHOST=host,PGPORT=str(config.DB_PORT),PGDATABASE=db,PGUSER=user,PGPASSFILE=str(passfile),PGCONNECT_TIMEOUT='10')
        dump=root/'database.dump'
        try:
            with log.open('ab') as out:
                subprocess.run([pgtools['pg_dump'],'--no-password','--format=custom','--file',str(dump)],env=env,stdout=out,stderr=out,check=True)
            assert dump.stat().st_size>0
            with (root/'database.toc').open('wb') as toc, log.open('ab') as out:
                subprocess.run([pgtools['pg_restore'],'--list',str(dump)],stdout=toc,stderr=out,check=True)
            assert (root/'database.toc').stat().st_size>0
            with log.open('ab') as out:
                subprocess.run([pgtools['pg_restore'],'--file=/dev/null',str(dump)],stdout=out,stderr=out,check=True)
            print('DB backup + TOC + full archive read OK, bytes:',dump.stat().st_size,flush=True)
        finally:
            passfile.unlink(missing_ok=True)
    elif action=='migrate':
        code_heads=tuple(ScriptDirectory.from_config(AlembicConfig('alembic.ini')).get_heads())
        print('Target Alembic heads:',code_heads,flush=True)
        assert code_heads==(target,), 'Unexpected migration graph; STOP'
        assert (root/'database.dump').is_file(), 'No verified backup'
        if heads==(parent,):
            with log.open('ab') as out:
                subprocess.run([sys.executable,'-m','alembic','upgrade',target],stdout=out,stderr=out,check=True)
        engine=create_engine(config.database_url(),pool_pre_ping=True)
        with engine.connect() as conn:
            assert tuple(MigrationContext.configure(conn).get_current_heads()) == (target,)
        engine.dispose()
        print('Migration target verified',flush=True)
    else:
        raise ValueError('action')
except Exception as exc:
    # Private logs stay root-only; never print exception text/DSN.
    print('DB step failed:',type(exc).__name__,file=sys.stderr)
    sys.exit(1)
PY
chmod 600 "$B/db-maintenance.py"
(cd backend && venv/bin/python "$B/db-maintenance.py" "$B" backup "$PARENT" "$TARGET")
sha256sum "$B/database.dump" > "$B/database.sha256"
test -s "$B/database.sha256"
sha256sum -c "$B/database.sha256"
echo "DB backup verified before migration"
# From this point maintenance can modify production only under explicit owner approval.
git merge --ff-only "$NEW"
(cd backend && venv/bin/python "$B/db-maintenance.py" "$B" migrate "$PARENT" "$TARGET")
systemctl reload pubchat-backend.service
for i in $(seq 1 30); do
  if curl -fsS --max-time 3 http://127.0.0.1:9000/health/ready >/dev/null; then break; fi
  sleep 1
done
curl -fsS --max-time 5 http://127.0.0.1:9000/health/ready >/dev/null
# Keep old hashed assets; publish index last and atomically.
find "$B/stage/dist" -type d -exec chmod 755 {} +
find "$B/stage/dist" -type f -exec chmod 644 {} +
(tar -C "$B/stage/dist" --exclude='./index.html' -cf - .) | tar -C frontend/dist -xf -
install -m 0644 "$B/stage/dist/index.html" frontend/dist/index.html.next
mv -f frontend/dist/index.html.next frontend/dist/index.html
cmp "$B/stage/dist/index.html" frontend/dist/index.html
test "$(git rev-parse HEAD)" = "$NEW"
test "$(git rev-parse HEAD^{tree})" = "$EXPECTED_TREE"
curl -fsS --max-time 8 https://pubchat.ru/api/health/ready
# Check public SW/index/entry assets against manifest, without trusting HTML text as commands.
python3 - "$B/stage/release-manifest.json" <<'PY'
import json,re,sys,hashlib,subprocess
m=json.load(open(sys.argv[1]))
paths=['dist/index.html','dist/service-worker.js']
home=subprocess.check_output(['curl','-fsS','--max-time','8','https://pubchat.ru/'])
for ref in re.findall(rb'(?:src|href)="/(assets/[^"]+)"',home):
    paths.append('dist/'+ref.decode())
assert len(paths)>2
for p in dict.fromkeys(paths):
    data=home if p=='dist/index.html' else subprocess.check_output(['curl','-fsS','--max-time','8','https://pubchat.ru/'+p[5:]])
    assert hashlib.sha256(data).hexdigest()==m['files'][p]['sha256'],p
print('Public index, worker and referenced assets verified')
PY
echo "DEPLOY OK: $NEW BACKUP=$B"


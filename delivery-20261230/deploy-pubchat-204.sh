bash -s <<'SH'
set -Eeuo pipefail
umask 077
cd /home/projects/pubchat
OLD=7abf442030ca62285a77208f0d5566ac378e7e54
NEW=0a2b5c161a9199b0002d13d1dd1937b4dfead444
A=/root/pubchat-dist-0a2b5c16.tar.gz
test "$(git rev-parse HEAD)" = "$OLD"
test -z "$(git status --porcelain --untracked-files=no)"
printf '%s  %s\n' d3769565820242a108a2a2fa1b7569ff7925b3e8503260d1ed125c3b8c794ca4 "$A" | sha256sum -c -
git fetch origin main
test "$(git rev-parse origin/main)" = "$NEW"
git merge-base --is-ancestor "$OLD" "$NEW"
systemctl is-active --quiet pubchat-backend.socket
systemctl is-active --quiet pubchat-backend.service
nginx -t
B=$(mktemp -d /var/backups/pubchat-204-before.XXXXXX)
git bundle create "$B/code.bundle" HEAD
git bundle verify "$B/code.bundle"
tar -czf "$B/dist.tar.gz" -C frontend dist
tar -tzf "$B/dist.tar.gz" >/dev/null
mkdir "$B/stage"
python3 - "$A" "$B/stage" "$NEW" <<'PY'
import hashlib,json,sys,tarfile,pathlib
archive,stage,target=sys.argv[1:]
with tarfile.open(archive,'r:gz') as t:
    members=t.getmembers()
    names=[m.name for m in members]
    assert len(names)==len(set(names))
    assert all(m.isfile() and not pathlib.PurePosixPath(m.name).is_absolute() and '..' not in pathlib.PurePosixPath(m.name).parts for m in members)
    manifest=json.load(t.extractfile('release-manifest.json'))
    assert manifest['commit']==target
    files=manifest['files']
    assert set(names)==set(files)|{'release-manifest.json'} and len(files)==83
    assert all(n.startswith('dist/') for n in files)
    for n,expected in files.items():
        data=t.extractfile(n).read()
        assert len(data)==expected['size'] and hashlib.sha256(data).hexdigest()==expected['sha256']
    t.extractall(stage)
print('Archive verified')
PY
find "$B/stage/dist" -type d -exec chmod 755 {} +
find "$B/stage/dist" -type f -exec chmod 644 {} +
git merge --ff-only "$NEW"
systemctl reload pubchat-backend.service
for i in $(seq 1 30); do
  if curl -fsS --max-time 3 http://127.0.0.1:9000/health/ready >/dev/null; then break; fi
  sleep 1
done
curl -fsS http://127.0.0.1:9000/health/ready
(tar -C "$B/stage/dist" --exclude='./index.html' -cf - .) | tar -C frontend/dist -xf -
install -m 0644 "$B/stage/dist/index.html" frontend/dist/index.html.next
mv -f frontend/dist/index.html.next frontend/dist/index.html
cmp "$B/stage/dist/index.html" frontend/dist/index.html
curl -fsS https://pubchat.ru/api/health/ready
curl -fsS https://pubchat.ru/ | grep -q 'index-BVGtNKxs.js'
curl -fsS https://pubchat.ru/assets/index-BVGtNKxs.js -o /dev/null
git rev-parse HEAD
echo "BACKUP=$B"
echo "PUBCHAT UPDATE OK"
SH

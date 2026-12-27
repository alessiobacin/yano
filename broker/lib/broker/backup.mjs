// Backup di un server in gestione completa sul disco di rete: database, configurazioni, applicazioni.
// Lo stesso script serve prima delle operazioni delicate (lo manda il broker a ogni volta, così una
// copia manomessa sul server non conta) e ogni notte (installato da `yano server mount --backup`).
// Limite noto: il server può cancellare i file del proprio disco; la difesa sono gli snapshot.

// `$` seguito da graffa è della shell: in un template va scritto così
const D = '$';

export const SCRIPT = String.raw`#!/bin/bash
# yano backup: databases, configuration and applications to the storage disk.
# usage: yano-backup <mount> <server> <label> [extra paths...]
set -uo pipefail
MOUNT="$1"; SERVER="$2"; LABEL="$3"; shift 3
umask 077
have() { command -v "$1" >/dev/null 2>&1; }
die() { echo "FAIL $*"; echo "RESULT failed"; exit 1; }
ls "$MOUNT" >/dev/null 2>&1
# never write a "backup" onto the local disk because the network disk is not there
findmnt -rn -T "$MOUNT" -o FSTYPE | grep -qxE 'cifs|smb3' || die "disk: $MOUNT is not mounted"
ROOT="$MOUNT/yano-backups/$SERVER"
DEST="$ROOT/$(date -u +%Y%m%dT%H%M%SZ)-$LABEL"
mkdir -p "$DEST" || die "disk: cannot create $DEST"
echo "DEST $DEST"
failed=0; partial=0

# name command...: the output of the command, compressed and checked
save() {
  local name="$1"; shift
  if "$@" 2>"$DEST/$name.err" | gzip > "$DEST/$name" && gzip -t "$DEST/$name" 2>/dev/null && [ "$(stat -c %s "$DEST/$name")" -gt 40 ]; then
    echo "OK $name $(stat -c %s "$DEST/$name")"; rm -f "$DEST/$name.err"
  else
    echo "FAIL $name: $(head -c 200 "$DEST/$name.err" 2>/dev/null | tr '\n' ' ')"; failed=1
  fi
}

# name folder: tar exit 1 means a file changed while reading, which is expected on a live server
pack() {
  local name="$1" dir="$2" size rc
  [ -d "$dir" ] && [ -n "$(ls -A "$dir" 2>/dev/null)" ] || return 0
  size=$(du -sbx --exclude=node_modules --exclude=.cache "$dir" 2>/dev/null | cut -f1)
  if [ "${D}{size:-0}" -gt $((20 * 1024 * 1024 * 1024)) ]; then echo "SKIPPED $dir (more than 20 GB)"; partial=1; return 0; fi
  tar -czf "$DEST/$name" --one-file-system --warning=no-file-changed --warning=no-file-removed \
    --exclude=node_modules --exclude=.cache --exclude=.next/cache -C / "${D}{dir#/}" 2>"$DEST/$name.err"
  rc=$?
  if [ $rc -le 1 ] && gzip -t "$DEST/$name" 2>/dev/null; then echo "OK $name $(stat -c %s "$DEST/$name")"; rm -f "$DEST/$name.err"
  else echo "FAIL $name: $(head -c 200 "$DEST/$name.err" | tr '\n' ' ')"; failed=1; fi
}

# databases installed on the server: a dump when running, a cold copy of the data when stopped
if ls /var/lib/postgresql/*/*/PG_VERSION >/dev/null 2>&1; then
  if have pg_isready && pg_isready -q; then save postgres.sql.gz su postgres -c pg_dumpall
  else pack postgres-data.tar.gz /var/lib/postgresql; fi
fi
if [ -d /var/lib/mysql/mysql ]; then
  if have mysqladmin && mysqladmin ping >/dev/null 2>&1; then
    save mysql.sql.gz "$(command -v mariadb-dump || command -v mysqldump)" --all-databases --single-transaction --routines --events
  else pack mysql-data.tar.gz /var/lib/mysql; fi
fi
if [ -d /var/lib/mongodb ]; then
  if pgrep -x mongod >/dev/null 2>&1 && have mongodump; then save mongo.archive.gz mongodump --quiet --archive
  else pack mongo-data.tar.gz /var/lib/mongodb; fi
fi
pack redis-data.tar.gz /var/lib/redis

# databases in Docker containers, then every volume
if have docker && docker info >/dev/null 2>&1; then
  has() { docker exec "$1" sh -c "command -v $2" >/dev/null 2>&1; }
  for c in $(docker ps --format '{{.Names}}'); do
    if has "$c" postgres || docker exec "$c" sh -c 'ls /usr/lib/postgresql/*/bin/postgres' >/dev/null 2>&1; then
      save "docker-$c-postgres.sql.gz" docker exec "$c" sh -c 'PGPASSWORD="${D}{POSTGRES_PASSWORD:-}" exec pg_dumpall -U "${D}{POSTGRES_USER:-postgres}"'
    elif has "$c" mysqld || has "$c" mariadbd; then
      save "docker-$c-mysql.sql.gz" docker exec "$c" sh -c 'MYSQL_PWD="${D}{MARIADB_ROOT_PASSWORD:-${D}{MYSQL_ROOT_PASSWORD:-}}" exec $(command -v mariadb-dump || command -v mysqldump) -uroot --all-databases --single-transaction'
    elif has "$c" mongod; then
      save "docker-$c-mongo.archive.gz" docker exec "$c" sh -c 'exec mongodump --quiet --archive ${D}{MONGO_INITDB_ROOT_USERNAME:+-u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin}'
    elif has "$c" redis-server; then
      save "docker-$c-redis.rdb.gz" docker exec "$c" sh -c 'redis-cli ${D}{REDIS_PASSWORD:+-a "$REDIS_PASSWORD" --no-auth-warning} --rdb /tmp/yano.rdb >/dev/null && cat /tmp/yano.rdb && rm -f /tmp/yano.rdb'
    fi
  done
  for v in $(docker volume ls -q); do
    pack "volume-$v.tar.gz" "$(docker volume inspect -f '{{.Mountpoint}}' "$v")"
  done
fi

pack etc.tar.gz /etc
for d in /var/www /opt /srv /data/coolify /root /home; do
  pack "$(echo "${D}{d#/}" | tr / -).tar.gz" "$d"
done
# what the operation is about to touch, when it is not already inside the folders above
for p in "$@"; do
  case "$p" in /etc/*|/var/www/*|/opt/*|/srv/*|/data/coolify/*|/root/*|/home/*|/var/lib/*) continue ;; esac
  [ -d "$p" ] && pack "extra-$(echo "${D}{p#/}" | tr -c 'A-Za-z0-9._\n' -).tar.gz" "$p"
  [ -f "$p" ] && save "extra-$(basename "$p").gz" cat "$p"
done

echo "SIZE $(du -sb "$DEST" | cut -f1)"
if [ "$LABEL" = daily ]; then ls -1d "$ROOT"/*-daily 2>/dev/null | head -n -14 | xargs -r rm -rf; fi
if [ $failed = 1 ]; then echo "RESULT failed"; elif [ $partial = 1 ]; then echo "RESULT partial"; else echo "RESULT ok"; fi
`;

const human = (bytes) => (bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : bytes >= 1024 ** 2 ? `${Math.round(bytes / 1024 ** 2)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

/** L'uscita dello script in un verdetto. Senza `RESULT` il backup non c'è. */
export function parseBackup(stdout) {
  const lines = String(stdout ?? '').split('\n');
  const after = (tag) => lines.filter((l) => l.startsWith(`${tag} `)).map((l) => l.slice(tag.length + 1));
  const result = after('RESULT').at(-1) ?? 'failed';
  const where = after('DEST')[0] ?? null;
  const size = Number(after('SIZE')[0] ?? 0);
  const ok = result === 'ok' || result === 'partial';
  if (!ok) return { ok, where, note: after('FAIL')[0] ?? 'the backup script did not finish' };
  const skipped = after('SKIPPED');
  return { ok, where, size: human(size), note: skipped.length ? `not included: ${skipped.join(', ')}` : '' };
}

/** La riga che l'utente legge insieme alla richiesta di autorizzazione. */
export function backupLine(b) {
  if (!b.ok) return `NO BACKUP (${b.note})`;
  return `backup ${b.size} in ${b.where}${b.note ? ` (${b.note})` : ''}`;
}

const quote = (v) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(v) ? v : `'${String(v).replace(/'/g, `'\\''`)}'`);

/**
 * Fa il backup adesso. `run` è una sessione ssh di deploy (root con sudo senza password).
 * Non lancia: un backup impossibile è un risultato che l'utente deve leggere.
 */
export async function runBackup({ run, server, secret, label, paths = [] }) {
  const mount = secret.mounts?.find((m) => m.backup)?.path;
  if (!mount) return { ok: false, where: null, note: `no backup disk on ${server}: yano server mount ${server} <disk> --backup` };
  const args = [mount, server, label, ...paths.slice(0, 20)].map(quote).join(' ');
  try {
    const r = await run(`sudo -n bash -s -- ${args}`, { stdin: SCRIPT });
    return parseBackup(r.stdout);
  } catch (e) {
    return { ok: false, where: null, note: e.message };
  }
}

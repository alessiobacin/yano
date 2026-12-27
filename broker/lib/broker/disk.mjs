// Disco di rete (CIFS/SMB, es. storage box) su un server: gli script girano come root e ricevono
// la chiave sullo stdin, mai nella riga di comando. La chiave sta in un file leggibile solo da root.
import { SCRIPT as BACKUP_SCRIPT } from './backup.mjs';

const credFile = (storage) => `/etc/yano/${storage}.cred`;

const service = (path, server) => `[Unit]
Description=yano backup of ${server}
RequiresMountsFor=${path}

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/yano-backup ${path} ${server} daily
`;

const timer = `[Unit]
Description=nightly yano backup

[Timer]
OnCalendar=*-*-* 03:00:00
RandomizedDelaySec=45m
Persistent=true

[Install]
WantedBy=timers.target
`;

const nightly = (path, server) => `install -d -m 0755 /usr/local/sbin
cat > /usr/local/sbin/yano-backup <<'YANO_SCRIPT'
${BACKUP_SCRIPT}YANO_SCRIPT
chmod 0700 /usr/local/sbin/yano-backup
if [ -d /run/systemd/system ]; then
cat > /etc/systemd/system/yano-backup.service <<'YANO_UNIT'
${service(path, server)}YANO_UNIT
cat > /etc/systemd/system/yano-backup.timer <<'YANO_UNIT'
${timer}YANO_UNIT
systemctl daemon-reload
systemctl enable --now yano-backup.timer
else
echo '30 3 * * * root /usr/local/sbin/yano-backup ${path} ${server} daily >/var/log/yano-backup.log 2>&1' > /etc/cron.d/yano-backup
fi
`;

/** `owner`: chi legge e scrive i file montati. Il disco dei backup resta di root. */
export function mountScript({ disk, storage, path, server, backup, owner }) {
  const modes = owner === 'root' ? 'uid=0,gid=0,file_mode=0600,dir_mode=0700' : `uid=${owner},gid=${owner},file_mode=0660,dir_mode=0770`;
  const share = disk.share;
  return `set -e
if ! command -v mount.cifs >/dev/null 2>&1; then
  if command -v apt-get >/dev/null 2>&1; then export DEBIAN_FRONTEND=noninteractive; apt-get update -q >/dev/null; apt-get install -y -q cifs-utils >/dev/null
  else dnf install -y -q cifs-utils >/dev/null; fi
fi
install -d -m 0700 /etc/yano
cred=${credFile(storage)}
had=0; [ -f "$cred" ] && had=1 && cp -p "$cred" "$cred.old"
( umask 077; cat > "$cred" <<'YANO_CRED'
username=${disk.user}
password=${disk.password}
YANO_CRED
)
install -d -m 0755 ${path}
cp -p /etc/fstab /etc/fstab.yano.bak
# su errore si torna com'era: un disco a metà non deve restare in fstab
undo() {
  cp -p /etc/fstab.yano.bak /etc/fstab
  if [ $had = 1 ]; then mv "$cred.old" "$cred"; else rm -f "$cred"; fi
  mount ${path} >/dev/null 2>&1 || true
}
trap undo ERR
awk -v p=${path} '!($2 == p && $3 == "cifs")' /etc/fstab.yano.bak > /etc/fstab
echo '${share} ${path} cifs credentials=${credFile(storage)},iocharset=utf8,seal,${modes},nofail,_netdev 0 0' >> /etc/fstab
if findmnt -rn -M ${path} >/dev/null 2>&1; then umount ${path}; fi
mount ${path}
probe=${path}/.yano-write-test
echo ok > "$probe"
grep -q ok "$probe"
rm -f "$probe" "$cred.old"
trap - ERR
${backup ? nightly(path, server) : ''}`;
}

export function unmountScript({ storage, path, backup }) {
  return `set -e
if findmnt -rn -M ${path} >/dev/null 2>&1; then umount ${path}; fi
cp -p /etc/fstab /etc/fstab.yano.bak
awk -v p=${path} '!($2 == p && $3 == "cifs")' /etc/fstab.yano.bak > /etc/fstab
rm -f ${credFile(storage)}
rmdir ${path} 2>/dev/null || true
${backup ? `if [ -d /run/systemd/system ]; then systemctl disable --now yano-backup.timer >/dev/null 2>&1 || true; rm -f /etc/systemd/system/yano-backup.service /etc/systemd/system/yano-backup.timer; systemctl daemon-reload; fi
rm -f /usr/local/sbin/yano-backup /etc/cron.d/yano-backup
` : ''}`;
}

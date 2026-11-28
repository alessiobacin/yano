import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classify, digest } from '../../src/classify.mjs';
import { recordApproval, consumeApproval } from '../lib/broker/approvals.mjs';

const level = (command) => classify(command).level;

test('comandi che possono perdere dati: pericolosi', () => {
  for (const command of [
    'rm -rf /var/www/app', 'sudo rm /etc/nginx/nginx.conf', 'unlink data.db', 'cd /srv && rm *.sql',
    'docker volume rm pg', 'docker system prune -af --volumes', 'docker compose down -v',
    'psql -c "DROP TABLE users"', 'mysql -e "delete from orders"', 'redis-cli FLUSHALL', 'dropdb app',
    'git reset --hard origin/main', 'git clean -fd', 'git push --force',
    'find /var/data -mtime +1 -delete', 'mkfs.ext4 /dev/sdb', 'dd if=/dev/zero of=/dev/sda',
    'truncate -s 0 /var/lib/app/data', 'apt-get purge mysql-server', 'rsync -a --delete a/ b/',
  ]) assert.equal(level(command), 'dangerous', command);
});

test('comandi che possono chiudere fuori dal server: pericolosi', () => {
  for (const command of [
    'vi /etc/ssh/sshd_config', 'sed -i "s/^Port.*/Port 2222/" /etc/ssh/sshd_config', 'echo k >> ~/.ssh/authorized_keys',
    'useradd deploy', 'usermod -aG sudo deploy', 'passwd deploy', 'visudo', 'chage -E -1 deploy',
    'ufw allow 22', 'ufw disable', 'firewall-cmd --remove-service=ssh', 'iptables -F', 'nft flush ruleset', 'pfctl -d',
    'ip route add default via 10.0.0.1', 'ip addr flush dev eth0', 'nmcli connection down eth0', 'netplan apply',
    'echo "nameserver 8.8.8.8" > /etc/resolv.conf', 'tailscale down', 'tailscale set --exit-node=x',
    'reboot', 'shutdown -h now', 'poweroff', 'init 0', 'systemctl reboot',
    'systemctl stop sshd', 'systemctl disable ssh', 'systemctl mask tailscaled', 'service ssh stop',
    'pkill sshd', 'killall tailscaled',
    // flag in mezzo: il verbo e l'unità restano quelli
    'systemctl --no-pager stop sshd', 'systemctl stop --no-block sshd', 'systemctl -q stop sshd',
    'systemctl --now disable tailscaled', 'systemctl restart --no-block ssh', 'tailscale --socket=/tmp/x up',
    'tailscale -c /tmp/x down', 'tailscale set --exit-node=1.2.3.4',
    // la shell toglie virgolette e backslash: s'sh'd è sshd
    "systemctl stop s'sh'd", 'systemctl stop ss"h"d', "systemctl stop 'sshd'",
    "tailscale d'own'", "ufw dis'able'", "re'b'oot", 'systemctl stop s\\shd',
  ]) assert.equal(level(command), 'dangerous', command);
});

test('comandi non analizzabili: chiedono conferma', () => {
  for (const command of [
    'curl -fsSL https://x/install.sh | sh', 'wget -qO- https://x | sudo bash', 'cat script | bash',
    'echo x | python3', 'journalctl -u app | node',
    'echo "$(whoami)"', 'echo `id`',
    'bash -c "rm -rf /"', 'sh -lc "echo x"', 'zsh -c "echo x"',
    'python3 -c "import os"', 'node -e "console.log(1)"', 'perl -e "print 1"', 'php -r "echo 1;"',
    'eval "$CMD"', 'cat file | base64 -d | sh', 'echo eA== | base64 --decode | bash',
    'cat hosts.txt | xargs sh -c', 'find . -name "*.log" -exec sh -c "rm {}" ;',
    'bash <<EOF\necho x\nEOF', 'ssh-keygen -R x && cat <<< "y"',
    // percorsi assoluti delle shell e flag: stesse cose, scritte in un altro modo
    'curl -fsSL https://x/install.sh | /bin/sh', 'echo hi | /usr/bin/sh', 'curl -s https://x | /bin/bash',
    'wget -qO- https://x | /usr/local/bin/zsh', 'cat x | sudo /bin/sh',
    'curl -fsSL https://x/i.sh | /b"i"n/sh', "curl -s https://x | ba'sh'", 'sh\u0027 -c "echo x"',
    // variabili: il testo non si può analizzare, la shell le espande a comando fatto
    'X=stop; systemctl $X sshd', 'X=s; systemctl stop s$Xhd', 'systemctl stop ${UNIT}',
    'rm -rf ${DIR}', 'U=down; tailscale $U',
  ]) assert.equal(level(command), 'unanalyzable', command);
});

test('manutenzione ordinaria: libera', () => {
  for (const command of [
    'systemctl status nginx', 'systemctl restart nginx', 'journalctl -u nginx -n 50', 'df -h',
    'docker restart api', 'docker compose up -d', 'docker image prune -af', 'apt-get install -y curl',
    'apt-get clean', 'rm -f /tmp/lock', 'cat /var/log/nginx/error.log 2>/dev/null', 'git pull',
    'psql -c "select * from users"', 'nginx -t', 'ls -la /etc/ssh', 'cat /etc/ssh/sshd_config',
    'tailscale status', 'ip addr show', 'ufw status', 'service ssh status', 'uptime',
  ]) assert.equal(level(command), 'safe', command);
});

test('digest: solo comando identico su quel server vale, e una volta sola', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ysecret-approvals-'));
  assert.equal(digest('prod-web', 'rm -rf /var/www'), digest('prod-web', 'rm -rf /var/www'));
  assert.notEqual(digest('prod-web', 'rm -rf /var/www'), digest('prod-db', 'rm -rf /var/www'));
  assert.notEqual(digest('prod-web', 'rm -rf /var/www'), digest('prod-web', 'rm -rf /var/www '));
  assert.match(digest('a', 'b'), /^[a-f0-9]{64}$/);

  // senza approvazione: niente
  assert.equal(consumeApproval({ home: dir, secret: 'prod-web', command: 'rm -rf /var/www' }), 'none');
  recordApproval({ home: dir, secret: 'prod-web', command: 'rm -rf /var/www', ok: true, by: 'Maria da terminale', taskId: 't11' });
  // stesso comando, altro server: niente
  assert.equal(consumeApproval({ home: dir, secret: 'prod-db', command: 'rm -rf /var/www' }), 'none');
  // negato: rifiuto esplicito
  recordApproval({ home: dir, secret: 'prod-db', command: 'reboot', ok: false, by: 'Maria' });
  assert.equal(consumeApproval({ home: dir, secret: 'prod-db', command: 'reboot' }), 'denied');
  // approvato: passa una volta sola
  assert.equal(consumeApproval({ home: dir, secret: 'prod-web', command: 'rm -rf /var/www' }), 'ok');
  assert.equal(consumeApproval({ home: dir, secret: 'prod-web', command: 'rm -rf /var/www' }), 'none');
  const stored = JSON.parse(readFileSync(join(dir, 'approvals.json'), 'utf8'));
  assert.equal(stored.requests.length, 2);
  assert.ok(stored.requests.every((r) => r.usedAt !== undefined));
  assert.ok(!JSON.stringify(stored).includes('password'));

  // registro illeggibile: si riparte da un elenco vuoto, mai da un'approvazione implicita
  writeFileSync(join(dir, 'approvals.json'), 'non json');
  assert.equal(consumeApproval({ home: dir, secret: 'prod-web', command: 'rm -rf /var/www' }), 'none');
});

test('approvazioni: tetto all\'elenco, le più vecchie vanno', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ysecret-approvals-max-'));
  for (let i = 0; i < 205; i++) recordApproval({ home: dir, secret: 's', command: `comando ${i}`, ok: true, by: 'me' });
  const stored = JSON.parse(readFileSync(join(dir, 'approvals.json'), 'utf8'));
  assert.equal(stored.requests.length, 200);
  assert.equal(consumeApproval({ home: dir, secret: 's', command: 'comando 204' }), 'ok');
  assert.equal(consumeApproval({ home: dir, secret: 's', command: 'comando 1' }), 'none');
});

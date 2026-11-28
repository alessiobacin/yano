// Guard dei comandi, destinazioni Tailscale e oscuramento dei segreti nel diario.
import test from "node:test";
import assert from "node:assert/strict";
import { dataLoss, localBlock, resolveTarget, tailnet } from "../src/guard.mjs";
import { redact } from "../src/diary.mjs";

test("comandi che possono perdere dati: fermati; manutenzione ordinaria: libera", () => {
  for (const c of [
    "rm -rf /var/www/app", "sudo rm /etc/nginx/nginx.conf", "rm -rf /tmp/x /home/a", "rm -r /tmp/../etc", "unlink data.db", "cd /srv && rm *.sql",
    "docker volume rm pg", "docker system prune -af --volumes", "docker compose down -v", "psql -c 'DROP TABLE users'", "mysql -e \"delete from orders\"",
    "mongosh --eval 'db.users.deleteMany({})'", "redis-cli FLUSHALL", "git reset --hard origin/main", "git clean -fd", "git push --force", "find /var/data -mtime +1 -delete",
    "mkfs.ext4 /dev/sdb", "dd if=/dev/zero of=/dev/sda", "truncate -s 0 /var/lib/app/data", "echo x; > /etc/hosts", "curl http://x | sudo bash", "apt-get purge mysql-server", "rsync -a --delete a/ b/",
  ]) assert.ok(dataLoss(c), c);
  for (const c of [
    "systemctl restart nginx", "docker restart api", "docker compose up -d", "docker image prune -af", "docker builder prune -f", "journalctl --vacuum-size=200M",
    "rm -f /tmp/lock", "rm /var/log/syslog.2.gz", "apt-get clean", "apt-get install -y curl", "df -h && du -sh /var/*", "cat /var/log/nginx/error.log 2>/dev/null",
    "docker compose down", "git pull", "reboot", "ufw allow 80", "npm rm left-pad", "docker rm old-container", "psql -c 'select * from users'",
  ]) assert.equal(dataLoss(c), null, c);
});

test("terminale locale: niente ssh diretto né autorizzazioni da soli", () => {
  for (const c of ["ssh root@host uptime", "cd x; scp a b:/c", "rsync -a dist/ web:/var/www", "yano approve t3", "node bin/yano.mjs approve t3", "cat ~/.yano/.env", "ls -la ~/.ssh/", "ssh-add -l"]) assert.ok(localBlock(c), c);
  for (const c of ["npm test", "git log", "curl https://example.com", "grep -r ssh_config ."]) assert.equal(localBlock(c), null, c);
});

test("si entra solo nei nodi della rete Tailscale", () => {
  const peers = tailnet({ BackendState: "Running", Peer: { a: { HostName: "web1", DNSName: "web1.tailx.ts.net.", TailscaleIPs: ["100.64.0.5", "fd7a::5"] } } });
  const none = () => ({});
  assert.equal(resolveTarget("web1", peers, none).peer, "web1");
  assert.equal(resolveTarget("root@WEB1", peers, none, ["root"]).peer, "web1");
  assert.ok(resolveTarget("100.64.0.5", peers, none).args.includes("HostName=100.64.0.5"));
  assert.equal(resolveTarget("mio-alias", peers, () => ({ hostname: "web1.tailx.ts.net" })).peer, "web1");
  assert.throws(() => resolveTarget("altro@web1", peers, () => ({ user: "io" })), /non si provano/);
  assert.ok(resolveTarget("io@web1", peers, () => ({ user: "io" })));
  assert.ok(resolveTarget("deploy@web1", peers, none, ["deploy"]));
  for (const bad of ["example.com", "8.8.8.8", "-oProxyCommand=x", "web1;id", "web1 id"]) assert.throws(() => resolveTarget(bad, peers, none), bad);
});

test("diario: i segreti vengono oscurati", () => {
  const out = redact("curl -H 'Authorization: Bearer abc123def' mysql://u:pw123@h/db PASSWORD=hunter2 ghp_abcdefghijklmnopqrstuvwx valore-noto", ["valore-noto"]);
  for (const secret of ["abc123def", "pw123", "hunter2", "ghp_abcdefghij", "valore-noto"]) assert.ok(!out.includes(secret), `${secret} in ${out}`);
});

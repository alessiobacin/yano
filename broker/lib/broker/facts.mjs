// Lo stato di un server in sola lettura: dischi, unità fallite, container, memoria.
export const FACTS_SCRIPT = `set -u
echo "@disks"
df -P 2>/dev/null | awk 'NR>1 && $1 !~ /^(tmpfs|devtmpfs|overlay|shm|udev|none)$/ {gsub("%","",$5); print $5"\\t"$6"\\t"$1}'
echo "@failed"
command -v systemctl >/dev/null 2>&1 && systemctl --failed --no-legend --plain 2>/dev/null | awk '{print $1}'
echo "@containers"
if command -v docker >/dev/null 2>&1; then
  ids=$(docker ps -aq 2>/dev/null)
  [ -n "$ids" ] && docker inspect -f '{{.Name}}{{"\\t"}}{{.State.Status}}{{"\\t"}}{{.State.ExitCode}}{{"\\t"}}{{.HostConfig.RestartPolicy.Name}}{{"\\t"}}{{if .State.Health}}{{.State.Health.Status}}{{end}}{{"\\t"}}{{.RestartCount}}' $ids 2>/dev/null
fi
echo "@memory"
awk '/^MemTotal:/{t=$2}/^MemAvailable:/{a=$2}END{if(t)print int(a*100/t)}' /proc/meminfo
echo "@end"
`;

export function parseFacts(text) {
  const out = { disks: [], failed: [], containers: [], memory: null, complete: false };
  let section = '';
  for (const line of String(text).split('\n')) {
    if (line.startsWith('@')) {
      section = line.slice(1).trim();
      if (section === 'end') out.complete = true;
      continue;
    }
    if (!line.trim()) continue;
    if (section === 'disks') {
      const [used, mount, source = ''] = line.split('\t');
      // i pacchetti snap sono sempre pieni al 100%: non sono dischi
      if (mount && !mount.startsWith('/snap/') && Number.isFinite(Number(used))) out.disks.push({ mount, used: Number(used), network: source.startsWith('//') });
    } else if (section === 'failed') out.failed.push(line.trim());
    else if (section === 'containers') {
      const [name, state, exit, restart, health = '', restarts = '0'] = line.split('\t');
      if (state) out.containers.push({ name: name.replace(/^\//, ''), state, exit: Number(exit), restart, health, restarts: Number(restarts) });
    } else if (section === 'memory') out.memory = Number(line.trim());
  }
  return out;
}

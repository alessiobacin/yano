// Un host Linux finto, abbastanza per l'osservazione e il piano di deploy: nessun valore reale.
// La shell dei comandi si legge come uno script; quello che non conosce risponde 127.

const SUDO_LINE = /^\w+ ALL = \(root\) NOPASSWD: (\/\S+)(?: (.*))?$/;

export function createHost({
  admin = 'ubuntu', adminPassword = 'admin-pw', sudoPassword = 'sudo-pw', nopasswd = false,
  appDir = '/var/www', appDirOwner = null, deployUser = 'deploy', deployMarker = null,
} = {}) {
  const state = {
    users: {
      [admin]: { uid: 1000, gid: 1000, home: `/home/${admin}`, shell: '/bin/bash', locked: false, groups: [admin, 'sudo'] },
    },
    files: new Map(), // path -> { content, owner, mode }
    appDir: { path: appDir, exists: false, owner: appDirOwner ?? 'root', group: appDirOwner ?? 'root', mode: '755' },
    adminPassword,
    sudoPassword,
    nopasswd,
    deployUser,
    deployMarker,
    visudoBroken: false, // per il test del sudoers rifiutato
    readBroken: false, // lettura dello stato non riuscita (passo -> unknown)
    finalCheckBroken: false, // solo la validazione finale (visudo -c) fallisce
    cpBroken: false, // la copia di sicurezza del sudoers fallisce
    mktempBroken: false, // niente cartella temporanea disponibile
    tmpCounter: 0,
    tmpDirs: [], // cartelle create da mktemp in questa vita dell'host
    writes: [], // comandi che modificano il server
    scripts: [], // script passati a `sudo bash -s`
    scriptBroken: false,
  };
  if (deployMarker) addUser(state, deployUser, { marker: deployMarker, groups: ['deploy'] });

  const read = (path) => state.files.get(path);
  const write = (path, content, owner = 'root', mode = '0644') => {
    state.files.set(path, { content, owner, mode });
  };
  if (deployMarker) write(`/home/${deployUser}/.yano-deploy`, deployMarker, deployUser, '0644');

  const user = (name) => state.users[name];
  const passwdLine = (name) => {
    const u = user(name);
    return `${name}:x:${u.uid}:${u.gid}::${u.home}:${u.shell}`;
  };
  const sudoersValid = (content) => {
    if (state.visudoBroken) return false;
    const lines = String(content).split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    return lines.length > 0 && lines.every((l) => {
      if (/^\w+ ALL = \(ALL:ALL\) NOPASSWD: ALL$/.test(l)) return true;
      const m = SUDO_LINE.exec(l);
      // come visudo: niente wildcard negli argomenti dei comandi
      return !!m && !(m[2] && /[*?[\]]/.test(m[2]));
    });
  };

  // Come su un host vero: senza root questi comandi falliscono. Un finto server permissivo
  // nasconderebbe proprio il bug (osservazione e piano devono passare da sudo).
  const PRIVILEGED = /^(useradd|usermod|gpasswd|passwd |install |chown |chmod |visudo )|^cat (\/etc\/|\/home\/[^/]+\/\.ssh\/)|^cat >>? \/etc\/|^cat >> \/home\/[^/]+\/\.ssh\/|^tee /;

  /** Esegue un comando come utente `ctx.user`, con `asRoot` se passa da sudo. */
  function exec(line, entry, ctx, isRoot) {
    // Come in una shell vera: con il redirect dopo un comando root il file lo scrive l'utente normale.
    if (isRoot && /^(cat|tee|echo|printf)\b.* >>? (?!\/dev\/null$)\S+$/.test(line)) return { code: 1, stdout: '', stderr: 'bash: Permission denied\n' };
    const command = line.replace(/ > \/dev\/null$/, '');
    if (command === 'bash -s') {
      state.scripts.push(entry.stdin);
      return { code: state.scriptBroken ? 1 : 0, stdout: '', stderr: state.scriptBroken ? 'boom\n' : '' };
    }
    const out = (s, code = 0) => ({ code, stdout: s === undefined ? '' : s.endsWith('\n') ? s : s + '\n', stderr: '' });
    // due frammenti di shell usati dal piano sudoers: backup e ripristino
    if (command.startsWith('sh -c ')) {
      if (!isRoot) return out('', 1);
      const body = command.slice(6).replace(/^'/, '').replace(/'$/, '');
      // copia condizionale di quello che c'è (fallisce se cp fallisce: niente `|| true`)
      const backup = /^if \[ -e (\S+) \]; then cp -p \1 (\S+); fi$/.exec(body);
      if (backup) {
        const [, from, to] = backup;
        const file = read(from);
        if (!file) return out('');
        if (state.cpBroken) return out('cp: impossibile copiare', 1);
        write(to, file.content, file.owner, file.mode);
        return out('');
      }
      // ripristino: solo se in questa esecuzione si è installato (sentinella) e la copia è valida
      const restore = /^d=(\S+); \[ -e \$d\/installed \] \|\| exit 0; if \[ -f \$d\/sudoers[.]bak \] && visudo -cf \$d\/sudoers[.]bak >\/dev\/null 2>&1; then install -m 0440 -o root -g root \$d\/sudoers[.]bak (\S+); else rm -f \2; fi$/.exec(body);
      if (restore) {
        const [, dir, target] = restore;
        if (!read(`${dir}/installed`)) return out('');
        const saved = read(`${dir}/sudoers.bak`);
        if (saved && sudoersValid(saved.content)) write(target, saved.content, 'root', '0440');
        else state.files.delete(target);
        return out('');
      }
      return out('sh: frammento non gestito', 127);
    }
    if (!isRoot && PRIVILEGED.test(command)) return out('', 1);
    let m;
    if (command === 'true') return out('');
    // cartella temporanea nuova a ogni chiamata, come mktemp -d (0700, di chi la crea)
    if (command === 'mktemp -d /tmp/yano-deploy.XXXXXXXX') {
      if (state.mktempBroken) return out('mktemp: nessuna cartella disponibile', 1);
      const dir = `/tmp/yano-deploy.${String(state.tmpCounter++).padStart(8, '0')}`;
      state.tmpDirs.push(dir);
      return out(dir);
    }
    if ((m = /^cp -p (\S+) (\S+)$/.exec(command))) {
      const from = read(m[1]);
      if (!from || state.cpBroken) return out('cp: impossibile copiare', 1);
      write(m[2], from.content, from.owner, from.mode);
      state.writes.push(command);
      return out('');
    }
    if ((m = /^touch (\S+)$/.exec(command))) {
      write(m[1], '', 'root', '0644');
      state.writes.push(command);
      return out('');
    }
    if ((m = /^rm -rf (\S+)$/.exec(command))) {
      for (const key of [...state.files.keys()]) if (key.startsWith(`${m[1]}/`)) state.files.delete(key);
      state.writes.push(command);
      return out('');
    }
    if (command === 'id -u') return out(String(isRoot ? 0 : user(ctx.user)?.uid ?? 1));
    if ((m = /^id -u (\w+)$/.exec(command))) return user(m[1]) ? out(String(user(m[1]).uid)) : out('', 1);
    if ((m = /^getent passwd (\w+)$/.exec(command))) {
      if (state.readBroken) return out('', 2);
      return user(m[1]) ? out(passwdLine(m[1])) : out('', 2);
    }
    if ((m = /^id -nG (\w+)$/.exec(command))) return user(m[1]) ? out(user(m[1]).groups.join(' ')) : out('', 1);
    if ((m = /^passwd -S (\w+)$/.exec(command))) return user(m[1]) ? out(`${m[1]} ${user(m[1]).locked ? 'L' : 'P'} 01/01/2026 0 99999 7 -1`) : out('', 1);
    if ((m = /^passwd -l (\w+)$/.exec(command))) {
      if (!user(m[1])) return out('', 1);
      user(m[1]).locked = true;
      state.writes.push(command);
      return out(`passwd: password expiry information changed.`);
    }
    if ((m = /^cat (\S+)$/.exec(command))) {
      const f = read(m[1]);
      return f ? out(f.content) : out('', 1);
    }
    if ((m = /^stat -c '%U %G %a' (\S+)$/.exec(command))) {
      if (!state.appDir.exists && m[1] === state.appDir.path) return out('', 1);
      return out(`${state.appDir.owner} ${state.appDir.group} ${state.appDir.mode}`);
    }
    if ((m = /^visudo -cf (\S+)$/.exec(command))) {
      const f = read(m[1]);
      return f && sudoersValid(f.content) ? out(`${m[1]}: parsed OK`) : out('', 1);
    }
    if (command === 'visudo -c') return state.finalCheckBroken ? out('', 1) : out('sudoers file: parsed OK');
    if ((m = /^useradd (.*)$/.exec(command))) {
      const name = command.split(/\s+/).at(-1);
      if (user(name)) return out('', 9);
      addUser(state, name);
      state.writes.push(command);
      return out('');
    }
    if ((m = /^usermod --shell (\S+) (\w+)$/.exec(command))) {
      if (!user(m[2])) return out('', 6);
      user(m[2]).shell = m[1];
      state.writes.push(command);
      return out('');
    }
    if ((m = /^usermod -aG docker (\w+)$/.exec(command))) {
      if (!user(m[1])) return out('', 6);
      if (!user(m[1]).groups.includes('docker')) user(m[1]).groups.push('docker');
      state.writes.push(command);
      return out('');
    }
    if ((m = /^gpasswd -d (\w+) docker$/.exec(command))) {
      if (!user(m[1])) return out('', 1);
      user(m[1]).groups = user(m[1]).groups.filter((g) => g !== 'docker');
      state.writes.push(command);
      return out('');
    }
    if ((m = /^install -d -m (\d+) -o (\w+) -g (\w+) (\S+)$/.exec(command))) {
      if (m[4] === state.appDir.path) {
        Object.assign(state.appDir, { exists: true, owner: m[2], group: m[3], mode: m[1].replace(/^0/, '') });
      } else {
        write(m[4], '', m[2], m[1]);
      }
      state.writes.push(command);
      return out('');
    }
    if ((m = /^install -m (0440|0755) -o (\w+) -g (\w+) (\S+) (\S+)$/.exec(command))) {
      const from = read(m[4]);
      if (!from) return out('', 1);
      if (m[5].startsWith('/etc/sudoers.d/') && !sudoersValid(from.content)) return out('', 1);
      write(m[5], from.content, m[2], m[1]);
      state.writes.push(command);
      return out('');
    }
    if ((m = /^(?:cat >>|tee -a) (\S+)$/.exec(command))) {
      const old = read(m[1]);
      write(m[1], (old?.content ?? '') + entry.stdin, old?.owner ?? ctx.user, old?.mode ?? '0644');
      state.writes.push(command);
      return out('');
    }
    if ((m = /^(?:cat >|tee) (\S+)$/.exec(command))) {
      write(m[1], entry.stdin, ctx.user, '0644');
      state.writes.push(command);
      return out('');
    }
    if ((m = /^chown ([\w]+):([\w]+) (\S+)$/.exec(command))) {
      const f = read(m[3]);
      if (f) f.owner = m[1];
      state.writes.push(command);
      return out('');
    }
    if ((m = /^chmod (\d+) (\S+)$/.exec(command))) {
      const f = read(m[2]);
      if (f) f.mode = m[1];
      state.writes.push(command);
      return out('');
    }
    if ((m = /^rm -f (\S+)$/.exec(command))) {
      state.files.delete(m[1]);
      return out('');
    }
    return out(`comando finto non gestito: ${command}`.trim(), 127);
  }

  const waitsStdin = (command) => /^cat > |^cat >> |^tee |^sudo -S |^bash -s$/.test(command);
  // la forma del broker quando il segreto ha la password di sudo
  const GUARDED = /^if sudo -n true 2>\/dev\/null; then IFS= read -r yano_pw\nsudo -n ([\s\S]+)\nelse sudo -S -p '' [\s\S]+\nfi$/;

  /** onCommand per fakessh: sudo emulato, stdin atteso dove serve. */
  function onCommand(stream, info, entry, ctx) {
    const run = (command, isRoot) => {
      const r = exec(command, entry, ctx, isRoot);
      if (r.stdout) stream.write(r.stdout);
      if (r.stderr) stream.stderr.write(r.stderr);
      stream.exit(r.code);
      stream.end();
    };
    const raw = info.command;
    // sudo: senza -S/-n è l'identità di deploy e vale il suo sudoers (qui niente root)
    const guarded = GUARDED.exec(raw);
    if (guarded) {
      return void stream.on('end', () => {
        const nl = entry.stdin.indexOf('\n');
        const password = entry.stdin.slice(0, nl);
        entry.stdin = entry.stdin.slice(nl + 1);
        // nopasswd: la riga la butta la shell; altrimenti la legge sudo e deve essere giusta
        if (!state.nopasswd && password !== state.sudoPassword) return run('sudo: authentication failed', false);
        run(guarded[1], true);
      });
    }
    if (raw.startsWith('sudo -S -p \'\' ')) {
      const rest = raw.slice("sudo -S -p '' ".length);
      return void stream.on('end', () => {
        // come sudo vero: la prima riga è la password, il resto è lo stdin del comando
        const nl = entry.stdin.indexOf('\n');
        const password = nl >= 0 ? entry.stdin.slice(0, nl) : entry.stdin;
        const content = nl >= 0 ? entry.stdin.slice(nl + 1) : '';
        if (password !== state.sudoPassword) return run('sudo: authentication failed', false);
        entry.stdin = content;
        run(rest, true);
      });
    }
    if (raw.startsWith('sudo -n ')) {
      const rest = raw.slice('sudo -n '.length);
      // anche un comando che legge stdin (cat > …) va eseguito dopo la chiusura, come su un host vero
      if (waitsStdin(rest)) return void stream.on('end', () => run(rest, true));
      return run(rest, true);
    }
    if (waitsStdin(raw)) return void stream.on('end', () => run(raw, false));
    return run(raw, false);
  }

  return { state, onCommand, exec, read, write };
}

function addUser(state, name, { marker = null, groups = [name] } = {}) {
  const uid = 1001 + Object.keys(state.users).length;
  state.users[name] = { uid, gid: uid, home: `/home/${name}`, shell: '/bin/bash', locked: true, groups };
  if (marker) {
    state.files ??= new Map();
  }
}

# Immagine comune a tutti i team (yano-base): pi-bolt, git, ricerca e dipendenze di yano. Si costruisce una volta sola.
# Ci stanno anche gli strumenti della scansione di sicurezza (src/scan/tools.json): versioni fissate
# e impronte verificate qui, mai scaricati a runtime.
FROM node:24-bookworm-slim

ARG PIBOLT_VERSION=bolt-v1.3.1
ARG PIBOLT_SHA256=6d88b6f2bb4bcefcd8245a7330a1f693ed2a0158224a9a680c667b988bd0ea19
# sha256 dell'archivio e del binario estratto (il binario è quello atteso in tools.json).
ARG GITLEAKS_VERSION=8.28.0
ARG GITLEAKS_TARBALL_SHA256=eff65261156100e5d94a6b3dec313d532fddfe19ae1590bf7a2b4f2699128356
ARG GITLEAKS_BIN_SHA256=3770c7ebeb625e3e96c183525ca18285a01aedef2d75a2c41ceb3e141af2e8b7
ARG OSV_SCANNER_VERSION=2.2.2
ARG OSV_SCANNER_SHA256=62004a8b3c84d5041e6565113cc98af17da8d5ef9ebd070d355f1522bcd1d383
# semgrep dalla wheel fissata; le sue dipendenze le sceglie pip (versione dello strumento bloccata).
ARG SEMGREP_VERSION=1.100.0
ARG SEMGREP_WHEEL_SHA256=bf3333aa83cfc1f22cb67a36736b13af0c6b05ac3256f7e8c1f63b2ca733cb46
ARG NPM_VERSION=10.9.0
ENV LANG=C.UTF-8

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git ripgrep python3 python3-venv zip unzip \
 && curl -fsSL -o /tmp/pibolt.tgz "https://github.com/opensec-git/Pi-Bolt/releases/download/${PIBOLT_VERSION}/pi-bolt-linux-arm64.tar.gz" \
 && echo "${PIBOLT_SHA256}  /tmp/pibolt.tgz" | sha256sum -c - \
 && mkdir /opt/pi-bolt && tar -xzf /tmp/pibolt.tgz -C /opt/pi-bolt && rm /tmp/pibolt.tgz \
 && ln -s "$(find /opt/pi-bolt -maxdepth 2 -type f -name pi | head -n 1)" /usr/local/bin/pi-bolt \
 && pi-bolt --version \
 && curl -fsSL -o /tmp/gitleaks.tgz "https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_linux_arm64.tar.gz" \
 && echo "${GITLEAKS_TARBALL_SHA256}  /tmp/gitleaks.tgz" | sha256sum -c - \
 && tar -xzf /tmp/gitleaks.tgz -C /tmp gitleaks \
 && echo "${GITLEAKS_BIN_SHA256}  /tmp/gitleaks" | sha256sum -c - \
 && install -m 0755 /tmp/gitleaks /usr/local/bin/gitleaks \
 && curl -fsSL -o /tmp/osv-scanner "https://github.com/google/osv-scanner/releases/download/v${OSV_SCANNER_VERSION}/osv-scanner_linux_arm64" \
 && echo "${OSV_SCANNER_SHA256}  /tmp/osv-scanner" | sha256sum -c - \
 && install -m 0755 /tmp/osv-scanner /usr/local/bin/osv-scanner \
 && npm install -g "npm@${NPM_VERSION}" --no-audit --no-fund \
 && rm -f /tmp/gitleaks.tgz /tmp/gitleaks /tmp/osv-scanner \
 && rm -rf /var/lib/apt/lists/*

RUN python3 -m venv /opt/scan-venv \
 && /opt/scan-venv/bin/pip download --no-deps --no-cache-dir -d /tmp/wheels "semgrep==${SEMGREP_VERSION}" \
 && (cd /tmp/wheels && echo "${SEMGREP_WHEEL_SHA256}  $(ls semgrep-*.whl)" | sha256sum -c -) \
 && /opt/scan-venv/bin/pip install --no-cache-dir /tmp/wheels/semgrep-"${SEMGREP_VERSION}"-*.whl \
 && ln -s /opt/scan-venv/bin/semgrep /usr/local/bin/semgrep \
 && rm -rf /tmp/wheels \
 && gitleaks --version && osv-scanner --version && semgrep --version && ln -sf /opt/yano/bin/yano.mjs /usr/local/bin/yano && npm --version

# Gruppo agents (gid 2000) + utenti slot 2001..2016: senza, `docker exec --user <uid>` darebbe gid 0
# e i file creati dall'agente sarebbero del gruppo root. Allineato a teams/base.Dockerfile.
RUN getent group agents >/dev/null || groupadd --gid 2000 agents; \
    for slot in $(seq 1 16); do \
      uid=$((2000+slot)); getent passwd $uid >/dev/null || useradd --uid $uid --gid agents --no-create-home --shell /bin/sh agent$slot; \
    done

WORKDIR /opt/yano
COPY package.json package-lock.json ./
# Le dipendenze "peer" (pi) le fornisce pi-bolt.
RUN npm ci --omit=dev --legacy-peer-deps --no-audit --no-fund && npm cache clean --force

# Un utente di sistema per agente (slotUid in src/box.mjs: 2001..2016) e il gruppo "agents": stanno nell'immagine
# comune perche' i team con un Dockerfile proprio (dev, team-and-agent-builder) partono da qui, non da base.Dockerfile.
# Senza gruppo la preparazione dei volumi (chgrp agents) fallisce e nessun agente parte.
RUN getent group agents >/dev/null || groupadd --gid 2000 agents; \
    for slot in $(seq 1 16); do \
      uid=$((2000+slot)); getent passwd $uid >/dev/null || useradd --uid $uid --gid agents --no-create-home --shell /bin/sh agent$slot; \
    done; \
    usermod -aG agents node
# node (il motore: npm ci, commit, test nel worktree) e' anche del gruppo agents: i file creati dagli agenti (umask 0002, gruppo 2000)
# sono cosi' scrivibili dal motore. Senza, npm ci e git commit fallivano con EACCES su node_modules e COMMIT_EDITMSG (t171, 20/12).

# Immagine comune a tutti i team (yano-base): pi-bolt, git, ricerca e dipendenze di yano. Si costruisce una volta sola.
FROM node:24-bookworm-slim

ARG PIBOLT_VERSION=bolt-v1.3.1
ARG PIBOLT_SHA256=6d88b6f2bb4bcefcd8245a7330a1f693ed2a0158224a9a680c667b988bd0ea19
ENV LANG=C.UTF-8

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git ripgrep \
 && curl -fsSL -o /tmp/pibolt.tgz "https://github.com/opensec-git/Pi-Bolt/releases/download/${PIBOLT_VERSION}/pi-bolt-linux-arm64.tar.gz" \
 && echo "${PIBOLT_SHA256}  /tmp/pibolt.tgz" | sha256sum -c - \
 && mkdir /opt/pi-bolt && tar -xzf /tmp/pibolt.tgz -C /opt/pi-bolt && rm /tmp/pibolt.tgz \
 && ln -s "$(find /opt/pi-bolt -maxdepth 2 -type f -name pi | head -n 1)" /usr/local/bin/pi-bolt \
 && pi-bolt --version \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/yano
COPY package.json package-lock.json ./
# Le dipendenze "peer" (pi) le fornisce pi-bolt.
RUN npm ci --omit=dev --legacy-peer-deps --no-audit --no-fund && npm cache clean --force

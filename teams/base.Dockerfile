# Parte da yano-base (la costruisce yano). Aggiungi qui solo ciò che serve a questo team.
ARG YANO_BASE=yano-base:latest
FROM ${YANO_BASE}
ARG TEAM

COPY bin ./bin
COPY src ./src
COPY extension ./extension
# src/toolout.mjs importa il redattore del broker: senza questo file l'estensione non si carica.
COPY broker/lib/redact.mjs ./broker/lib/redact.mjs
COPY playbooks ./playbooks
COPY teams/advisor.md ./teams/advisor.md
COPY teams/${TEAM} ./teams/${TEAM}

# L'agente gira come utente normale: il codice deve restare leggibile anche se sul Mac i file sono privati.
RUN chmod -R a+rX /opt/yano && ln -sf /opt/yano/bin/yano.mjs /usr/local/bin/yano && mkdir -p /work && chown node:node /work
USER node
WORKDIR /work

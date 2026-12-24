# Team builder sopra yano-base: documentazione aggiornata con context7.
ARG YANO_BASE=yano-base:latest
FROM ${YANO_BASE}
ARG TEAM=team-and-agent-builder

RUN npm install -g @upstash/context7-mcp && npm cache clean --force

COPY bin ./bin
COPY src ./src
COPY extension ./extension
# src/toolout.mjs importa il redattore del broker: senza questo file l'estensione non si carica.
COPY broker/lib/redact.mjs ./broker/lib/redact.mjs
COPY playbooks ./playbooks
COPY teams/advisor.md ./teams/advisor.md
COPY teams/org ./teams/org
COPY teams/${TEAM} ./teams/${TEAM}

# L'agente gira come utente normale: il codice deve restare leggibile anche se sul Mac i file sono privati.
RUN chmod -R a+rX /opt/yano && ln -sf /opt/yano/bin/yano.mjs /usr/local/bin/yano && mkdir -p /work && chown node:node /work
USER node
WORKDIR /work

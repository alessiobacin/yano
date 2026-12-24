# Strumenti del team dev sopra yano-base. Ruoli, modelli, skill e MCP stanno in team.json; password e collegamenti arrivano all'avvio.
ARG YANO_BASE=yano-base:latest
FROM ${YANO_BASE}
ARG TEAM=dev
ARG PLAYWRIGHT_CLI=0.1.18
# dembrandt: versione fissata in teams/dev/team.json (design.reference.version)
ARG DEMBRANDT=0.43.0
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright PLAYWRIGHT_MCP_BROWSER=chromium

RUN npm install -g "@playwright/cli@${PLAYWRIGHT_CLI}" @upstash/context7-mcp "dembrandt@${DEMBRANDT}" \
 && node "$(npm root -g)/@playwright/cli/node_modules/playwright/cli.js" install --with-deps --no-shell chromium \
 && npm cache clean --force && rm -rf /var/lib/apt/lists/*

# Chrome per gli script delle skill di design: cercano CHROME_PATH prima del browser di sistema.
RUN chrome="$(find /opt/ms-playwright -maxdepth 3 -type f -name chrome -path '*/chrome-linux/*' | head -1)" \
 && test -n "$chrome" && ln -s "$chrome" /usr/local/bin/chrome && chmod -R a+rX /opt/ms-playwright
ENV CHROME_PATH=/usr/local/bin/chrome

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

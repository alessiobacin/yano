# Strumenti del team dev sopra yano-base. Ruoli, modelli, skill e MCP stanno in team.json; password e collegamenti arrivano all'avvio.
ARG YANO_BASE=yano-base:latest
FROM ${YANO_BASE}
ARG TEAM=dev
ARG PLAYWRIGHT_CLI=0.1.18
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright PLAYWRIGHT_MCP_BROWSER=chromium

RUN npm install -g "@playwright/cli@${PLAYWRIGHT_CLI}" @upstash/context7-mcp \
 && node "$(npm root -g)/@playwright/cli/node_modules/playwright/cli.js" install --with-deps --no-shell chromium \
 && npm cache clean --force && rm -rf /var/lib/apt/lists/*

COPY bin ./bin
COPY src ./src
COPY extension ./extension
COPY playbooks ./playbooks
COPY teams/advisor.md ./teams/advisor.md
COPY teams/${TEAM} ./teams/${TEAM}

# L'agente gira come utente normale: il codice deve restare leggibile anche se sul Mac i file sono privati.
RUN chmod -R a+rX /opt/yano && mkdir -p /work && chown node:node /work
USER node
WORKDIR /work

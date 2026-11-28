# Strumenti del team remediation sopra yano-base. Ruoli, modelli, skill e MCP stanno in team.json;
# i server si raggiungono solo dal broker dei segreti, mai da questo container.
ARG YANO_BASE=yano-base:latest
FROM ${YANO_BASE}
ARG TEAM=remediation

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

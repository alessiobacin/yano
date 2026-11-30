// Isola i test dall'ambiente in cui girano: dentro un container di yano le variabili YANO_*
// dell'agente (topics del team, credenziali MQTT) farebbero parlare i test con il motore vero.
const KEEP = new Set(["YANO_YES"]);
for (const key of Object.keys(process.env)) if (/^(YANO_|PI_SESSION_|CELERIS_)/.test(key) && !KEEP.has(key)) delete process.env[key];

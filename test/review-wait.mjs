// Quanto la review aspetta che il motore risponda e che un task arrivi a `review_pending`.
// Deve stare sotto il timeout del test (60 s), ma non troppo corto: su un host conteso il motore
// può impiegare molto più dei 20 s di prima e il test falliva per contesa, non per un difetto.
// Il valore è in un modulo a sé così il controllo di regressione può leggerlo.
export const REVIEW_WAIT_MS = 50_000;

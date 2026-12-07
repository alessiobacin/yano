// Dispatch del secondo fattore: dal metodo dichiarato sul servizio al codice.
// L'agente non vede nulla: qui si produce solo ciò che va digitato nel form.
import { YError } from '../errors.mjs';
import { fetchEmailCode } from './email.mjs';
import { generateTotp } from './totp.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Risolve il codice per totp ed email. Per sms attende il webhook del gateway
 * (il codice arriva dal telefono: `store` è la cache in memoria del broker).
 */
export async function resolveCode({ secret, secretName, secrets = {}, store, deps = {}, now = Date.now(), waitMs = 60000, pollMs = 500 }) {
  const mfa = secret?.mfa;
  if (!mfa) throw new YError('MFA_REQUIRED', 'secondo fattore richiesto ma nessun metodo dichiarato: mi fermo');
  if (mfa.method === 'totp') {
    const seedName = mfa.totp?.secret;
    const seed = secrets[seedName];
    if (!seed) throw new YError('MFA_UNAVAILABLE', `seed TOTP non trovato nel vault: yano vault add ${seedName} --kind totp`);
    if (seed.kind !== 'totp') throw new YError('MFA_UNAVAILABLE', `${seedName} non è un segreto di tipo totp`);
    const base = { seed: seed.seed, digits: seed.digits, period: seed.period, algorithm: seed.algorithm, at: now };
    const code = generateTotp(base);
    // ±1 passo: se l'orologio del servizio è sfasato, il broker riprova col vicino
    const alternates = [generateTotp({ ...base, stepOffset: -1 }), generateTotp({ ...base, stepOffset: 1 })];
    return { code, method: 'totp', alternates };
  }
  if (mfa.method === 'email') {
    const { code } = await fetchEmailCode({ cfg: mfa.email, now, imap: deps.imap });
    return { code, method: 'email' };
  }
  if (mfa.method === 'sms') {
    const deadline = now + waitMs;
    for (;;) {
      const code = store?.take(secretName, Date.now());
      if (code) return { code, method: 'sms' };
      if (Date.now() >= deadline) throw new YError('MFA_CODE_NOT_FOUND', 'nessun codice SMS entro il tempo previsto');
      await sleep(pollMs);
    }
  }
  // push non produce un codice: la pagina non deve chiederlo
  throw new YError('MFA_REQUIRED', 'la pagina chiede un codice ma il metodo dichiarato è push: mi fermo');
}

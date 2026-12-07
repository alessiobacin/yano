import { chromium } from 'playwright-core';
import { YError } from '../errors.mjs';
import { originOf } from '../model.mjs';
import { engineKind, startEngine } from './engine.mjs';
import { resolveCode } from '../mfa/index.mjs';
import { awaitPushApproval } from '../mfa/push.mjs';

const CAPTCHA_SELECTORS = [
  'iframe[src*="recaptcha"]',
  'iframe[src*="hcaptcha"]',
  'iframe[src*="turnstile"]',
  'iframe[src*="challenges.cloudflare"]',
  'iframe[src*="captcha"]',
  '#captcha',
  '[class*="captcha" i]',
  '[id*="captcha" i]',
];

const OTP_SELECTOR =
  'input[autocomplete="one-time-code"], input[name*="otp" i], input[id*="otp" i], input[name*="2fa" i], input[name*="verification_code" i]';

function isPrivateHost(hostname) {
  const h = hostname.replace(/^\[|\]$/g, '');
  return (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    /^127\./.test(h) ||
    h === '::1' ||
    /^10\./.test(h) ||
    /^192\.168\./.test(h) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h)
  );
}

function assertOrigin(url, origin) {
  const got = originOf(url);
  if (got !== origin) throw new YError('ORIGIN_MISMATCH', `origine ${got ?? url} diversa da quella autorizzata ${origin}`);
}

async function challenge(page) {
  const captcha = await page.evaluate((sels) => sels.some((s) => !!document.querySelector(s)), CAPTCHA_SELECTORS);
  if (captcha) throw new YError('CAPTCHA_DETECTED', 'CAPTCHA rilevato: mi fermo, nessun aggiramento');
  const otp = await page.evaluate((sel) => !!document.querySelector(sel), OTP_SELECTOR);
  return { otp };
}

/** Il form che contiene la password deve postare solo sull'origine autorizzata. */
async function assertFormOrigin(page, passSelector, origin) {
  const found = await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return { missing: true };
    const form = el.form;
    return { action: form ? form.action || location.href : location.href };
  }, passSelector);
  if (found.missing) throw new YError('LOGIN_FAILED', `campo password non trovato con il selettore ${passSelector}`);
  const got = originOf(found.action);
  if (got !== origin) {
    throw new YError('FORM_ORIGIN_MISMATCH', `il form invia a ${got} invece che a ${origin}: password non digitata`);
  }
}

/** Difesa in profondità: nessuna richiesta verso origini diverse da quella autorizzata. */async function blockForeignRequests(page, origin) {
  try {
    await page.route('**/*', (route) => {
      const url = route.request().url();
      if (/^(data|blob|about):/.test(url)) return route.continue();
      let o = null;
      try {
        o = new URL(url).origin;
      } catch {}
      if (o && o !== origin) return route.abort();
      return route.continue();
    });
  } catch {
    // shortcut: se il motore non regge l'intercettazione resta il controllo su action/origine
  }
}

/** Solo sessione dell'origine autorizzata, in formato Playwright. */
export function filterState(state, origin) {
  const host = new URL(origin).hostname;
  const cookies = (state?.cookies ?? []).filter((c) => {
    const d = String(c.domain ?? '').replace(/^\./, '');
    return d === host || host.endsWith(`.${d}`);
  });
  const origins = (state?.origins ?? []).filter((o) => o.origin === origin);
  return { cookies, origins };
}

/** Un sito rotto può riflettere la password in cookie o localStorage: la si oscura prima di consegnare. */function sanitize(state, redact) {
  const text = JSON.stringify(state);
  const clean = redact(text);
  if (clean === text) return state;
  try {
    return JSON.parse(clean);
  } catch {
    return { cookies: [], origins: [] }; // se la bonifica rompe il JSON, meglio nessuna sessione che una con il valore dentro
  }
}

/**
 * Dopo l'approvazione push la pagina deve arrivare alla sessione autorizzata: si ricarica finché
 * il secondo fattore non è sparito e c'è una sessione. Il broker non forza nulla.
 */
async function waitAuthorized({ page, context, secret, timeoutMs }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { otp } = await challenge(page);
    const state = filterState(await context.storageState(), secret.origin);
    if (!otp && (state.cookies.length || state.origins.length)) return;
    if (Date.now() >= deadline) throw new YError('TIMEOUT', "la pagina non è arrivata alla sessione autorizzata dopo l'approvazione");
    await page.waitForTimeout(300);
    await page.reload({ waitUntil: 'domcontentloaded', timeout: timeoutMs }).catch(() => {});
    assertOrigin(page.url(), secret.origin);
  }
}

/**
 * Il broker apre un browser proprio, digita le credenziali solo sull'origine esatta
 * e restituisce al client esclusivamente la sessione di quell'origine.
 */
export async function runLogin({ secret, home: h, timeoutMs = 60000, kind = engineKind(), redact = (s) => s, mfa = {} }) {
  const allowPrivateNetwork = isPrivateHost(new URL(secret.origin).hostname) || process.env.YSECRET_ALLOW_PRIVATE === '1';
  const engine = await startEngine({ kind, home: h, allowPrivateNetwork });
  let browser;
  try {
    browser = await chromium.connectOverCDP(engine.wsUrl, { timeout: timeoutMs });
    const context = browser.contexts()[0] ?? (await browser.newContext());
    const page = await context.newPage();
    await page.goto(secret.loginUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    assertOrigin(page.url(), secret.origin);

    await blockForeignRequests(page, secret.origin);
    const first = await challenge(page);
    if (first.otp) throw new YError('MFA_REQUIRED', 'secondo fattore richiesto prima delle credenziali: mi fermo');
    await assertFormOrigin(page, secret.fields.pass, secret.origin);

    const submittedAt = Date.now();
    await page.fill(secret.fields.user, secret.username, { timeout: timeoutMs });
    await page.fill(secret.fields.pass, secret.password, { timeout: timeoutMs });
    await page.click(secret.fields.submit, { timeout: timeoutMs });

    await page.waitForLoadState('load', { timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(300);

    assertOrigin(page.url(), secret.origin);
    const second = await challenge(page);
    let method = null;
    // tutti i codici provati vanno oscurati, anche quelli scartati
    const tried = [];
    if (second.otp) {
      // il codice lo risolve il broker: all'agente resta solo la sessione
      if (!secret.mfa) throw new YError('MFA_REQUIRED', 'secondo fattore richiesto: mi fermo, nessun aggiramento');
      const resolved = await resolveCode({ secret, secretName: mfa.secretName, secrets: mfa.secrets, store: mfa.store, deps: mfa.deps, waitMs: Math.min(timeoutMs, 60000) });
      method = resolved.method;
      // codice corrente e, se l'orologio del servizio è sfasato, i due passi vicini (±1)
      const candidates = [resolved.code, ...(resolved.alternates ?? [])];
      let accepted = false;
      for (const candidate of candidates) {
        tried.push(candidate);
        await page.fill(OTP_SELECTOR, candidate, { timeout: timeoutMs });
        await page.press(OTP_SELECTOR, 'Enter');
        await page.waitForLoadState('load', { timeout: 10000 }).catch(() => {});
        await page.waitForTimeout(300);
        assertOrigin(page.url(), secret.origin);
        const again = await challenge(page);
        if (!again.otp) {
          accepted = true;
          break;
        }
      }
      if (!accepted) throw new YError('MFA_CODE_NOT_FOUND', 'il codice inserito non è stato accettato');
    } else if (secret.mfa?.method === 'push') {
      // trigger senza campo OTP: si attende l'approvazione della notifica già inviata dal servizio
      await awaitPushApproval({ cfg: secret.mfa.push, secret: mfa.secrets?.[secret.mfa.push.mcp], submittedAt, timeoutMs: Math.min(timeoutMs, secret.mfa.push.timeoutSec * 1000), redact, lookup: mfa.lookup });
      method = 'push';
      await waitAuthorized({ page, context, secret, timeoutMs });
    }

    // un sito rotto può riflettere anche il codice: lo si oscura prima di consegnare la sessione
    const safeRedact = tried.length ? (s) => tried.reduce((acc, v) => acc.split(v).join('[REDACTED:mfa]'), redact(s)) : redact;
    const state = sanitize(filterState(await context.storageState(), secret.origin), safeRedact);
    if (!state.cookies.length && !state.origins.length) {
      throw new YError('LOGIN_FAILED', 'nessuna sessione ottenuta: credenziali rifiutate o login non completato');
    }
    // anche l'URL finale passa dal redattore che conosce il codice: un sito può rifletterlo nella query
    return { origin: secret.origin, finalUrl: safeRedact(page.url()), engine: kind, storageState: state, mfa: method };
  } finally {
    try {
      await browser?.close();
    } catch {}
    await engine.stop();
  }
}

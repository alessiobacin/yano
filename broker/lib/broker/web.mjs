import { chromium } from 'playwright-core';
import { YError } from '../errors.mjs';
import { originOf } from '../model.mjs';
import { engineKind, startEngine } from './engine.mjs';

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

async function assertNoChallenge(page) {
  const captcha = await page.evaluate((sels) => sels.some((s) => !!document.querySelector(s)), CAPTCHA_SELECTORS);
  if (captcha) throw new YError('CAPTCHA_DETECTED', 'CAPTCHA rilevato: mi fermo, nessun aggiramento');
  const otp = await page.evaluate((sel) => !!document.querySelector(sel), OTP_SELECTOR);
  if (otp) throw new YError('MFA_REQUIRED', 'secondo fattore richiesto: mi fermo, nessun aggiramento');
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

/** Difesa in profondità: nessuna richiesta verso origini diverse da quella autorizzata. */
async function blockForeignRequests(page, origin) {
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

/** Un sito rotto può riflettere la password in cookie o localStorage: la si oscura prima di consegnare. */
function sanitize(state, redact) {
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
 * Il broker apre un browser proprio, digita le credenziali solo sull'origine esatta
 * e restituisce al client esclusivamente la sessione di quell'origine.
 */
export async function runLogin({ secret, home: h, timeoutMs = 60000, kind = engineKind(), redact = (s) => s }) {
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
    await assertNoChallenge(page);
    await assertFormOrigin(page, secret.fields.pass, secret.origin);

    await page.fill(secret.fields.user, secret.username, { timeout: timeoutMs });
    await page.fill(secret.fields.pass, secret.password, { timeout: timeoutMs });
    await page.click(secret.fields.submit, { timeout: timeoutMs });

    await page.waitForLoadState('load', { timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(300);

    assertOrigin(page.url(), secret.origin);
    await assertNoChallenge(page);

    const state = sanitize(filterState(await context.storageState(), secret.origin), redact);
    if (!state.cookies.length && !state.origins.length) {
      throw new YError('LOGIN_FAILED', 'nessuna sessione ottenuta: credenziali rifiutate o login non completato');
    }
    return { origin: secret.origin, finalUrl: redact(page.url()), engine: kind, storageState: state };
  } finally {
    try {
      await browser?.close();
    } catch {}
    await engine.stop();
  }
}

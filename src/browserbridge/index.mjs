// Il ponte: l'agente chiede una misura della pagina della sua app, yano la fa con un browser sul Mac e
// restituisce solo il risultato. Dell'agente entrano solo un percorso, delle misure note e un'etichetta.
import fs from "node:fs";
import path from "node:path";
import { HOME } from "../config.mjs";
import { MEASURES } from "../visual/measures.mjs";
import { overflowProbe, hscrollProbe, tapTargetProbe, labelProbe } from "../visual/dom.js";
import { axeFile } from "../visual/checks.mjs";
import { startProxy } from "./proxy.mjs";
import { boxTunnel, localTunnel } from "./tunnel.mjs";
import { findBrowser, launch } from "./chrome.mjs";

const settingsFile = (home) => path.join(home, "browser.json");
export function enabled({ home = HOME, env = process.env } = {}) {
  if (env.YANO_MAC_BROWSER === "0") return false;
  try { return JSON.parse(fs.readFileSync(settingsFile(home), "utf8")).enabled !== false; } catch { return true; }
}
export function setEnabled(on, { home = HOME } = {}) {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(settingsFile(home), `${JSON.stringify({ enabled: !!on })}\n`);
}
export function status(options = {}) {
  const executable = findBrowser(options.env);
  return { enabled: enabled(options), browser: executable, ready: enabled(options) && !!executable };
}

export const FALLBACK = "Use the browser inside the container (playwright-cli) instead.";

export function checkRequest({ path: page = "/", measures = ["desktop-1280x800"], label, screenshot = true } = {}) {
  if (typeof page !== "string" || !page.startsWith("/") || page.startsWith("//") || page.length > 2000 || /[\s\\]/.test(page)) throw new Error("path: a path of your app, like /login");
  if (!Array.isArray(measures) || !measures.length || measures.length > MEASURES.length) throw new Error(`measures: 1 to ${MEASURES.length} of ${MEASURES.map((m) => m.id).join(", ")}`);
  const list = measures.map((id) => {
    const m = MEASURES.find((x) => x.id === id);
    if (!m) throw new Error(`unknown measure ${String(id).slice(0, 40)}: ${MEASURES.map((x) => x.id).join(", ")}`);
    return m;
  });
  if (label !== undefined && (typeof label !== "string" || label.length > 200)) throw new Error("label: a short text");
  return { page, measures: list, label, screenshot: screenshot !== false };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function onPage(browser, auth, { url, measure, label, screenshot, axeSource, settleMs }) {
  const { browserContextId } = await browser.send("Target.createBrowserContext", { disposeOnDetach: true });
  await browser.send("Browser.setDownloadBehavior", { behavior: "deny", browserContextId });
  const { targetId } = await browser.send("Target.createTarget", { url: "about:blank", browserContextId });
  const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
  const send = (method, params) => browser.send(method, params, sessionId);
  let consoleErrors = 0;
  let loaded = false;
  // Per id: un redirect ripete l'evento con lo stesso id.
  const inflight = new Set();
  let quietSince = Date.now();
  const off = browser.on((m) => {
    if (m.sessionId !== sessionId) return;
    const p = m.params;
    if (m.method === "Runtime.exceptionThrown" || (m.method === "Runtime.consoleAPICalled" && p.type === "error")) consoleErrors++;
    else if (m.method === "Log.entryAdded" && p.entry.level === "error") consoleErrors++;
    else if (m.method === "Page.loadEventFired") loaded = true;
    else if (m.method === "Network.requestWillBeSent") { inflight.add(p.requestId); quietSince = Date.now(); }
    else if (m.method === "Network.loadingFinished" || m.method === "Network.loadingFailed") { inflight.delete(p.requestId); quietSince = Date.now(); }
    else if (m.method === "Fetch.requestPaused") send("Fetch.continueRequest", { requestId: p.requestId }).catch(() => {});
    // La password è solo quella del nostro proxy: a un sito che la chiede non si risponde mai.
    else if (m.method === "Fetch.authRequired") send("Fetch.continueWithAuth", { requestId: p.requestId, authChallengeResponse: p.authChallenge.source === "Proxy" ? { response: "ProvideCredentials", ...auth } : { response: "CancelAuth" } }).catch(() => {});
    else if (m.method === "Page.javascriptDialogOpening") send("Page.handleJavaScriptDialog", { accept: false }).catch(() => {});
  });
  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error("the page could not be measured");
    return r.result.value;
  };
  try {
    for (const method of ["Page.enable", "Runtime.enable", "Log.enable", "Network.enable"]) await send(method);
    await send("Fetch.enable", { handleAuthRequests: true });
    const touch = measure.input === "touch";
    await send("Emulation.setDeviceMetricsOverride", { width: measure.width, height: measure.height, deviceScaleFactor: 1, mobile: touch });
    if (touch) await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    const nav = await send("Page.navigate", { url });
    if (nav.errorText) throw new Error(`the app did not answer (${nav.errorText})`);
    // Una pagina che non si ferma mai (polling) si misura comunque dopo 15 secondi.
    const end = Date.now() + 15_000;
    while (Date.now() < end && !(loaded && !inflight.size && Date.now() - quietSince >= settleMs)) await sleep(50);

    const probes = await evaluate(`(() => ({
      url: location.href,
      overflow: (${overflowProbe})(${measure.width}, ${measure.height}),
      scrollWidth: (${hscrollProbe})().scrollWidth,
      smallTargets: (${tapTargetProbe})(${touch ? 44 : 24}),
      label: ${label === undefined ? "null" : `(${labelProbe})(${JSON.stringify(label)})`},
    }))()`);
    if (probes.label?.present) {
      const { x, y, w, h } = probes.label.rect;
      // Cosa c'è davvero al centro: se non è l'elemento cercato, qualcosa lo copre.
      probes.label.hit = await evaluate(`(() => { const el = document.elementFromPoint(${Math.round(x + w / 2)}, ${Math.round(y + h / 2)}); return el ? [el.tagName.toLowerCase(), el.id && "#" + el.id, ...el.classList].join("") : null; })()`);
    }
    const out = { ...probes, measure: measure.id, png: undefined, screenshot: undefined, hscroll: probes.scrollWidth > measure.width + 1, consoleErrors, axe: { status: "missing", violations: [] } };
    // La foto prima di axe, che inietta il suo script nella pagina.
    if (screenshot) out.png = Buffer.from((await send("Page.captureScreenshot", { format: "png" })).data, "base64");
    if (axeSource) {
      try {
        await send("Page.setBypassCSP", { enabled: true });
        await evaluate(`${axeSource}\n;0`);
        const violations = await evaluate(`window.axe.run(document, { resultTypes: ["violations"] }).then((r) => r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => ({ rule: v.id, impact: v.impact, selector: String((v.nodes[0] && v.nodes[0].target || []).join(" ")).slice(0, 200) })))`);
        out.axe = { status: "ok", violations: violations.slice(0, 30) };
      } catch { out.axe = { status: "failed", violations: [] }; }
    }
    return out;
  } finally {
    off();
    await browser.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {});
  }
}

export async function measure(input, { port, container, home = HOME, env = process.env, lookup, interfaces, settleMs = 500, overallMs = 90_000, tunnel: given } = {}) {
  if (!enabled({ home, env })) return { fallback: true, warning: `The Mac browser is switched off. ${FALLBACK}` };
  const executable = findBrowser(env);
  if (!executable) return { fallback: true, warning: `No browser on this Mac. ${FALLBACK}` };
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("the task has no reserved port");
  const req = checkRequest(input);
  const origin = `http://127.0.0.1:${port}`;
  const url = new URL(req.page, origin);
  if (url.origin !== origin) throw new Error("path: a path of your app");
  const tunnel = given ?? (container ? boxTunnel(container, port) : localTunnel(port));
  let proxy;
  let browser;
  let timer;
  try {
    proxy = await startProxy({ appPort: port, tunnel, lookup, interfaces });
    try {
      browser = await launch({ proxyPort: proxy.port, executable });
      await browser.send("Browser.getVersion");
    } catch (err) {
      return { fallback: true, warning: `The Mac browser did not start (${err.message}). ${FALLBACK}` };
    }
    const axe = axeFile(env);
    const axeSource = fs.existsSync(axe) ? fs.readFileSync(axe, "utf8") : null;
    const work = (async () => {
      const results = [];
      for (const m of req.measures) results.push(await onPage(browser, proxy.auth, { url: url.href, measure: m, label: req.label, screenshot: req.screenshot, axeSource, settleMs }));
      return { results, blocked: [...proxy.blocked] };
    })();
    work.catch(() => {});
    return await Promise.race([work, new Promise((_r, reject) => { timer = setTimeout(() => reject(new Error("measure too slow: stopped")), overallMs); })]);
  } finally {
    clearTimeout(timer);
    await browser?.close();
    proxy?.close();
    tunnel.close();
  }
}

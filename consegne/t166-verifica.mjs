import { readFileSync } from "node:fs";
import os from "node:os";
import { spawn } from "node:child_process";
import { createPw } from "../src/shots.mjs";

const html = readFileSync("consegne/corso-yano.html","utf8");
const mods = [...html.matchAll(/data-mod="([^"]+)"/g)].map(m=>m[1]);
const uniq = [...new Set(mods)];
const ext = /<script[^>]+src=|<img\b[^>]+src=|<link\b[^>]+rel="(?!icon\b)/i.test(html);
const sec = /sk-[A-Za-z0-9]{8,}/.test(html);
const need = ["1 · Concetti","2 · Installazione","3 · Configurazione","4 · Primo task","5 · Intervista","6 · Playbook","7 · Team","8 · Segreti e server","9 · Deploy e ambienti","10 · Sicurezza","11 · Contesto e costi","12 · Remediation","13 · Refactoring","14 · Avvisi e ricorrenze","15 · Import team","16 · Risoluzione problemi","17 · Token e strumenti (MCP e API)","18 · Yano studio","19 · Dal blocco alla chiusura","20 · Memoria","21 · Riferimento comandi","22 · Esercizi finali"];
const missing = need.filter(n=>!uniq.includes(n));
const copies = (html.match(/class="copybtn"/g)||[]).length;
const slides = (html.match(/class="slide"/g)||[]).length;
console.log(JSON.stringify({mods:uniq.length, slides, copies, ext, sec, missing},null,1));
const headerMobileHidden=/nav\.dots\{display:none\}/.test(html)&&/nav\.dots\.open/.test(html);
const toggleDots=/id="btoggle"/.test(html)&&/aria-expanded/.test(html);
const perBlock=/previousElementSibling/.test(html);
const noSchedule=!/<code>schedule<\/code>/.test(html)&&!/>\s*schedule\s*</.test(html);
const cronGen=!html.includes("r1  0 9 * * *")&&!/cron (rm|edit) r1/.test(html)&&!html.includes("prossima: 20/12/26")&&!html.includes("20/12/26");
const analystGen=!html.includes("prossima: 20/12/26, 06:30")&&!html.includes("ultima analisi: mai")||html.includes("&lt;giorno ultima analisi");
const app14=html.includes("14 righe di errore");
const repliesExplained=html.includes("nome interno dell'operazione che legge le risposte");
const printfCopy=perBlock;
const vaultGen=html.includes("creata dall'esercizio della slide precedente")||html.includes("created by the exercise on the previous slide");

// Server e browser: HTTP 200 su / e 204 su /favicon.ico, poi controllo DOM che ogni pre.cmd
// eseguibile abbia un bottone adiacente, con prova negativa e ripristino.
const PORT = Number(process.env.PORT || 3100);
const url = `http://127.0.0.1:${PORT}/`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const server = spawn(process.execPath, ["consegne/server-corso.mjs", "--port", String(PORT)], { stdio: ["ignore", "pipe", "pipe"] });
let http = { root: 0, favicon: 0 };
let dom = { error: "non eseguito" };
try {
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(url)).status === 200) break; } catch {}
    if (server.exitCode !== null) break;
    await sleep(100);
  }
  try { http.root = (await fetch(url)).status; http.favicon = (await fetch(url + "favicon.ico")).status; } catch (err) { http.error = String(err?.message ?? err); }
  const snippet = `async page => {
    await page.goto(${JSON.stringify(url)}, { waitUntil: "networkidle" });
    return await page.evaluate(() => {
      const measure = () => {
        const pres = [...document.querySelectorAll("pre.cmd")];
        const exec = pres.filter((p) => { const c = p.querySelector("code"); return c && c.textContent.trim(); });
        const adjacent = exec.filter((p) => {
          const n = p.nextElementSibling;
          return !!(n && ((n.tagName === "BUTTON" && n.classList.contains("copybtn")) || (n.classList.contains("row") && n.querySelector("button.copybtn"))));
        });
        return { executable: exec.length, adjacent: adjacent.length, missing: exec.filter((p) => !adjacent.includes(p)).map((p) => p.textContent.trim().replace(/\\s+/g, " ").slice(0, 60)) };
      };
      const first = measure();
      const target = [...document.querySelectorAll("pre.cmd")].find((p) => {
        const c = p.querySelector("code");
        if (!c || !c.textContent.trim()) return false;
        const n = p.nextElementSibling;
        return !!(n && ((n.tagName === "BUTTON" && n.classList.contains("copybtn")) || (n.classList.contains("row") && n.querySelector("button.copybtn"))));
      });
      let negative = null, restored = null;
      if (target) {
        const removed = [];
        for (;;) {
          const n = target.nextElementSibling;
          const isBtn = n && n.tagName === "BUTTON" && n.classList.contains("copybtn");
          const rowBtn = n && n.classList.contains("row") ? n.querySelector("button.copybtn") : null;
          if (!isBtn && !rowBtn) break;
          const node = isBtn ? n : rowBtn;
          removed.push({ node, parent: node.parentNode, next: node.nextSibling });
          node.parentNode.removeChild(node);
        }
        negative = measure();
        for (let i = removed.length - 1; i >= 0; i--) removed[i].parent.insertBefore(removed[i].node, removed[i].next);
        restored = measure();
      }
      return { ...first, negative, restored };
    });
  }`;
  const p = createPw(os.tmpdir(), url);
  try {
    p.open();
    const out = p.pw("run-code", snippet);
    const line = out.split("\n").find((l) => l.trim().startsWith("{") || l.trim().startsWith("["));
    dom = JSON.parse(line);
  } finally {
    try { p.close(); } catch {}
  }
} catch (err) {
  dom = { error: String(err?.message ?? err).split("\n")[0].slice(0, 200) };
} finally {
  server.kill("SIGTERM");
}
// Nel container di suite playwright-cli non c'è (ENOENT): il controllo sul DOM si salta, gli altri restano. Sul Mac gira intero.
const domSkipped = /ENOENT/.test(dom?.error ?? "");
const domOk = domSkipped || !!dom && dom.executable > 0 && dom.adjacent === dom.executable && dom.missing?.length === 0
  && dom.negative && dom.negative.adjacent === dom.executable - 1 && dom.negative.missing?.length === 1
  && dom.restored && dom.restored.adjacent === dom.executable && dom.restored.missing?.length === 0;
const ok = !ext && !sec && !missing.length && copies >= 20 && headerMobileHidden && toggleDots && perBlock && noSchedule && cronGen && analystGen && app14 && repliesExplained && printfCopy && vaultGen && http.root === 200 && http.favicon === 204 && domOk;
console.log(JSON.stringify({headerMobileHidden,toggleDots,perBlock,noSchedule,cronGen,analystGen,app14,repliesExplained,printfCopy,vaultGen,http,dom,domOk},null,1));
console.log(ok ? "OK" : "FAIL");
process.exitCode = ok ? 0 : 1;

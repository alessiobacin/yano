// Da dove arriva la descrizione di un'API: testo (JSON o YAML) o un indirizzo web. Qui si legge e basta.
const MAX = 15_000_000;

export async function parse(text) {
  const body = String(text ?? "").replace(/^\uFEFF/, "");
  if (body.length > MAX) throw new Error("the description is too large (15 MB at most)");
  if (/^\s*[{[]/.test(body)) {
    try { return JSON.parse(body); } catch (err) { throw new Error(`the description is not valid JSON: ${err.message}`); }
  }
  if (/^\s*</.test(body)) throw new Error("that is a web page, not an API description: look for a link to openapi.json or openapi.yaml");
  let yaml;
  try { yaml = await import("yaml"); } catch { throw new Error("to read YAML run npm install in the yano folder"); }
  let spec;
  try { spec = yaml.parse(body, { maxAliasCount: 200 }); } catch (err) { throw new Error(`the description is not valid YAML: ${String(err.message).split("\n")[0]}`); }
  if (!spec || typeof spec !== "object") throw new Error("the description is empty");
  // Le date e gli alias di YAML diventano dati semplici, come da JSON.
  return JSON.parse(JSON.stringify(spec));
}

export async function read({ text, url }, { fetcher = fetch } = {}) {
  if (!url) return parse(text);
  const at = new URL(url);
  const local = ["127.0.0.1", "localhost"].includes(at.hostname);
  if (at.protocol !== "https:" && !local) throw new Error("the address of the description must start with https://");
  const r = await fetcher(url, { headers: { accept: "application/json, application/yaml, */*" }, signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`the description cannot be downloaded: HTTP ${r.status}`);
  const spec = await parse(await r.text());
  // Un indirizzo relativo ("/v1") vale rispetto a dove sta la descrizione.
  if (spec.servers?.[0]?.url?.startsWith("/")) spec.servers[0].url = `${at.origin}${spec.servers[0].url}`;
  else if (spec.openapi && !spec.servers?.length) spec.servers = [{ url: at.origin }];
  else if (spec.swagger && !spec.host) { spec.host = at.host; spec.schemes ??= [at.protocol.slice(0, -1)]; }
  return spec;
}

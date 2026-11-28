// Sessione fissa per l'advisor: gira senza sessioni su disco, ma llmProxy deve ritrovare la cache
// dei prompt (contratto v5, punto A). Caricata con "-e" esplicito, funziona anche con --no-extensions.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default async function (pi: ExtensionAPI) {
  const { cacheSessionId } = await import(new URL("../src/context.mjs", import.meta.url).href);
  pi.on("before_provider_headers", async (event: any) => {
    const id = cacheSessionId(process.env.YANO_CACHE_SESSION);
    if (id) event.headers["x-opencode-session"] = id;
  });
}

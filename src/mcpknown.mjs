// Server MCP conosciuti: come si avviano e cosa bisogna fornire. Serve ai team importati, che li citano per nome.
// Solo fatti verificati (npm e discovery OAuth, 02/01/2027); chi non è qui resta com'è scritto nel team.
const npx = (pkg, keys = [], { args = [], env = {} } = {}) => ({ command: "npx", args: ["-y", pkg, ...args], ...(keys.length || Object.keys(env).length ? { env: { ...env, ...Object.fromEntries(keys.map((k) => [k, `\${${k}}`])) } } : {}) });
const oauth = (url, extra = {}) => ({ url, auth: "oauth", ...extra });
// Google e Meta non registrano da sé le applicazioni: serve un client OAuth creato nella propria console.
const google = (host, scopes) => oauth(`https://${host}.googleapis.com/mcp/v1`, { client: "manual", scopes: scopes.map((s) => `https://www.googleapis.com/auth/${s}`), params: { access_type: "offline", prompt: "consent" } });

// config: la configurazione giusta. force: vince anche su quella scritta nel team (il pacchetto ne aveva una che non va).
export const KNOWN = {
  "brave-search": { it: "ricerche sul web", en: "web search", config: npx("@modelcontextprotocol/server-brave-search", ["BRAVE_API_KEY"]), get: "https://api-dashboard.search.brave.com" },
  firecrawl: { it: "legge e raccoglie pagine web", en: "reads and crawls web pages", config: npx("firecrawl-mcp", ["FIRECRAWL_API_KEY"]), get: "https://www.firecrawl.dev/app/api-keys" },
  fetch: { it: "legge una pagina web come testo", en: "reads a web page as text", force: true, config: npx("mcp-fetch-server") },
  "sequential-thinking": { it: "ragionamento a passi", en: "step by step reasoning", config: npx("@modelcontextprotocol/server-sequential-thinking") },
  memory: { it: "appunti locali (yano ha già la sua memoria)", en: "local notes (yano already has its own memory)", config: npx("@modelcontextprotocol/server-memory") },
  context7: { it: "documentazione aggiornata di librerie", en: "up to date library docs", config: npx("@upstash/context7-mcp") },
  github: { it: "repository, issue e pull request", en: "repositories, issues and pull requests", config: npx("@modelcontextprotocol/server-github", ["GITHUB_PERSONAL_ACCESS_TOKEN"]), get: "https://github.com/settings/tokens" },
  playwright: { it: "browser automatico", en: "automated browser", config: npx("@playwright/mcp", [], { args: ["--headless"] }) },
  "hetzner-dns": { it: "record DNS su Hetzner", en: "DNS records on Hetzner", config: npx("hetzner-dns-mcp", ["HETZNER_API_TOKEN"]), get: "https://console.hetzner.cloud" },
  "pdf-reader": { it: "legge i PDF", en: "reads PDF files", config: npx("@sylphx/pdf-reader-mcp") },
  excel: { it: "legge e scrive fogli Excel", en: "reads and writes Excel files", config: npx("@negokaz/excel-mcp-server") },
  "evolution-api": { it: "WhatsApp tramite la tua Evolution API", en: "WhatsApp through your Evolution API", config: npx("evolution-api-mcp", ["EVOLUTION_URL", "EVOLUTION_API_KEY"]) },
  "n8n-mcp": { it: "automazioni del tuo n8n", en: "automations of your n8n", force: true, config: npx("n8n-mcp", ["N8N_API_URL", "N8N_API_KEY"], { env: { MCP_MODE: "stdio" } }) },
  supabase: { it: "database Supabase in sola lettura", en: "Supabase database, read only", config: npx("@supabase/mcp-server-supabase", ["SUPABASE_ACCESS_TOKEN"], { args: ["--read-only"] }), get: "https://supabase.com/dashboard/account/tokens" },
  "paypal-test": { it: "PayPal di prova", en: "PayPal sandbox", force: true, config: npx("@paypal/mcp", ["PAYPAL_TEST_ACCESS_TOKEN"], { args: ["--tools=all"], env: { PAYPAL_ENVIRONMENT: "SANDBOX", PAYPAL_ACCESS_TOKEN: "${PAYPAL_TEST_ACCESS_TOKEN}" } }), get: "https://developer.paypal.com/dashboard" },
  "paypal-production": { it: "PayPal vero: fatture e rimborsi sono reali", en: "Live PayPal: invoices and refunds are real", force: true, config: npx("@paypal/mcp", ["PAYPAL_ACCESS_TOKEN"], { args: ["--tools=all"], env: { PAYPAL_ENVIRONMENT: "PRODUCTION" } }), get: "https://developer.paypal.com/dashboard" },
  "stripe-sandbox": { it: "Stripe di prova", en: "Stripe test mode", force: true, config: oauth("https://mcp.stripe.com") },
  "stripe-live": { it: "Stripe vero: pagamenti e rimborsi sono reali", en: "Live Stripe: charges and refunds are real", force: true, config: oauth("https://mcp.stripe.com") },
  paypal: { it: "PayPal con accesso dal browser", en: "PayPal with browser sign-in", force: true, config: oauth("https://mcp.paypal.com/mcp") },
  composio: { it: "ponte verso molte app", en: "bridge to many apps", force: true, config: oauth("https://connect.composio.dev/mcp") },
  "meta-ads": { it: "campagne Facebook e Instagram", en: "Facebook and Instagram campaigns", force: true, config: oauth("https://mcp.facebook.com/ads", { client: "manual", scopes: ["ads_read", "ads_management", "business_management"] }), get: "https://developers.facebook.com/apps" },
  apollo: { it: "dati di aziende e contatti", en: "company and contact data", force: true, config: oauth("https://mcp.apollo.io/mcp") },
  ahrefs: { it: "parole chiave e backlink (serve un piano Ahrefs)", en: "keywords and backlinks (needs an Ahrefs plan)", force: true, config: oauth("https://api.ahrefs.com/mcp/mcp") },
  klaviyo: { it: "campagne email Klaviyo", en: "Klaviyo email campaigns", force: true, config: oauth("https://mcp.klaviyo.com/mcp") },
  gmail: { it: "legge la posta e prepara bozze", en: "reads mail and drafts replies", force: true, config: google("gmailmcp", ["gmail.readonly", "gmail.compose"]), get: "https://console.cloud.google.com/auth/clients" },
  "google-calendar": { it: "legge e propone appuntamenti", en: "reads and proposes meetings", force: true, config: google("calendarmcp", ["calendar.events", "calendar.calendarlist.readonly"]), get: "https://console.cloud.google.com/auth/clients" },
  "google-drive": { it: "legge e crea documenti su Drive", en: "reads and creates Drive documents", force: true, config: google("drivemcp", ["drive.readonly", "drive.file"]), get: "https://console.cloud.google.com/auth/clients" },
  "google-docs": { it: "documenti Google", en: "Google Docs", force: true, config: google("docsmcp", ["documents"]), get: "https://console.cloud.google.com/auth/clients" },
  "google-sheets": { it: "fogli Google", en: "Google Sheets", force: true, config: google("sheetsmcp", ["spreadsheets"]), get: "https://console.cloud.google.com/auth/clients" },
  "google-analytics": { it: "visite e conversioni del sito: il server ufficiale non ha un indirizzo pubblico, serve il tuo", en: "site visits and conversions: the official server has no public address, give yours" },
  "google-trends": { it: "andamento delle ricerche: serve l'indirizzo del tuo server", en: "search trends: the address of your server is needed" },
};
const ALIASES = { "google-docs-for-the-company": "google-docs", "google-sheets-for-the-company": "google-sheets", n8n: "n8n-mcp" };
export const canonical = (name) => {
  const slug = String(name ?? "").toLowerCase().replace(/[^a-z0-9_]+/g, "-").replace(/^-|-$/g, "");
  return ALIASES[slug] ?? slug;
};

/** La configurazione giusta di un server citato da un team: quella del team, completata o corretta. null = incompleta. */
export function complete(name, config) {
  const known = Object.hasOwn(KNOWN, name) ? KNOWN[name] : null;
  const own = config?.command || config?.url ? Object.fromEntries(Object.entries(config).filter(([, v]) => v !== null)) : null;
  const picked = known?.config && (known.force || !own) ? known.config : own;
  return picked ? { exposure: "deferred", ...picked } : null;
}

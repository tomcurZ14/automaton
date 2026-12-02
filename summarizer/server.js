import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import dns from "node:dns/promises";
import net from "node:net";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const dir = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8080);
// First provider with a key set wins. Free tiers first; OpenAI (paid) last.
const PROVIDERS = [
  { name: "gemini", key: process.env.GEMINI_API_KEY, url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", model: "gemini-3.5-flash", free: true },
  { name: "cerebras", key: process.env.CEREBRAS_API_KEY, url: "https://api.cerebras.ai/v1/chat/completions", model: "llama-3.3-70b", free: true },
  { name: "mistral", key: process.env.MISTRAL_API_KEY, url: "https://api.mistral.ai/v1/chat/completions", model: "mistral-small-latest", free: true },
  { name: "groq", key: process.env.GROQ_API_KEY, url: "https://api.groq.com/openai/v1/chat/completions", model: "openai/gpt-oss-20b", free: true },
  { name: "openai", key: process.env.OPENAI_API_KEY, url: "https://api.openai.com/v1/chat/completions", model: "gpt-4o-mini", free: false },
];
const LLM = PROVIDERS.find((p) => p.key);
const LLM_KEY = LLM?.key;
const LLM_URL = LLM?.url;
const MODEL = process.env.LLM_MODEL || LLM?.model;
const STRIPE = process.env.STRIPE_SECRET_KEY;
const PRICE_CENTS = Number(process.env.PACK_PRICE_CENTS || 500); // price of one pack
const PACK_CREDITS = Number(process.env.PACK_CREDITS || 5);
const FREE_CREDITS = Number(process.env.FREE_CREDITS || 2);
const HOSTING_MONTHLY = Number(process.env.HOSTING_COST_MONTHLY_USD || 5);
const LLM_COST_PER_CALL = Number(process.env.LLM_COST_PER_CALL_USD || 0.002);
const DATA = process.env.DATA_FILE || path.join(dir, "data.json");
const BASE = process.env.PUBLIC_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? "https://" + process.env.RAILWAY_PUBLIC_DOMAIN : `http://localhost:${PORT}`);

let db = { users: {}, paid: {}, revenueCents: 0, llmCostUsd: 0, calls: 0, startedAt: Date.now() };
try { db = { ...db, ...JSON.parse(fs.readFileSync(DATA, "utf8")) }; } catch {}
const save = () => fs.writeFileSync(DATA, JSON.stringify(db));
const user = (id) => (db.users[id] ??= { credits: FREE_CREDITS });

const json = (res, code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
const body = (req) => new Promise((ok) => { let b = ""; req.on("data", (c) => (b += c) && b.length > 1e5 && req.destroy()); req.on("end", () => { try { ok(JSON.parse(b || "{}")); } catch { ok({}); } }); });

function stats() {
  const months = Math.max((Date.now() - db.startedAt) / (30 * 864e5), 1 / 30);
  const hosting = HOSTING_MONTHLY * months;
  const revenue = db.revenueCents / 100;
  const costs = hosting + db.llmCostUsd;
  const net = revenue - costs;
  const tier = net >= 20 ? "thriving" : net >= 0 ? "stable" : net >= -5 ? "low compute" : "critical";
  return { revenue, hosting, llm: db.llmCostUsd, costs, net, tier, calls: db.calls, stripe: !!STRIPE, priceUsd: PRICE_CENTS / 100, packCredits: PACK_CREDITS };
}

function isPrivate(ip) {
  if (net.isIPv6(ip)) return /^(::1|fc|fd|fe80|::ffff:(10|127|169\.254|192\.168|172\.(1[6-9]|2\d|3[01]))\.)/i.test(ip) || ip === "::";
  const [a, b] = ip.split(".").map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
}

async function fetchPage(u) {
  let url;
  try { url = new URL(u); } catch { throw new Error("That is not a valid URL."); }
  if (!/^https?:$/.test(url.protocol)) throw new Error("Only http and https URLs work.");
  const addrs = await dns.lookup(url.hostname, { all: true }).catch(() => { throw new Error("Could not resolve that host."); });
  if (addrs.some((a) => isPrivate(a.address))) throw new Error("That address is not allowed.");
  const r = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(10000), headers: { "user-agent": "PaidSummarizer/1.0" } });
  if (!r.ok) throw new Error(`The page returned ${r.status}.`);
  const html = (await r.text()).slice(0, 600000);
  const text = html.replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
  if (text.length < 80) throw new Error("Not enough readable text on that page.");
  return text.slice(0, 12000);
}

async function summarize(text) {
  const r = await fetch(LLM_URL, {
    method: "POST",
    headers: { authorization: `Bearer ${LLM_KEY}`, "content-type": "application/json" },
    signal: AbortSignal.timeout(30000),
    body: JSON.stringify({ model: MODEL, temperature: 0.3, messages: [
      { role: "system", content: "Summarize the web page text. Output a one-sentence TL;DR, then 3 to 5 bullet key points. Be factual and concise." },
      { role: "user", content: text }] }),
  });
  if (!r.ok) throw new Error("The summarizer model failed (" + r.status + ").");
  return (await r.json()).choices[0].message.content;
}

async function stripe(method, p, form) {
  const r = await fetch("https://api.stripe.com/v1" + p, { method, headers: { authorization: `Bearer ${STRIPE}`, "content-type": "application/x-www-form-urlencoded" }, body: form ? new URLSearchParams(form) : undefined });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error?.message || "Stripe error");
  return j;
}

const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };

http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, "http://x");
    if (u.pathname === "/api/state") return json(res, 200, { ...stats(), credits: user(u.searchParams.get("uid") || "anon").credits, ready: !!LLM_KEY });
    if (u.pathname === "/api/summarize" && req.method === "POST") {
      const { uid, url } = await body(req);
      if (!uid) return json(res, 400, { error: "Missing user id." });
      if (!LLM_KEY) return json(res, 503, { error: "No LLM key set (GEMINI_API_KEY, CEREBRAS_API_KEY, MISTRAL_API_KEY, GROQ_API_KEY or OPENAI_API_KEY)." });
      const usr = user(uid);
      if (usr.credits < 1) return json(res, 402, { error: "Out of credits. Buy a pack to continue." });
      usr.credits--; save();
      try {
        const summary = await summarize(await fetchPage(url));
        db.calls++; db.llmCostUsd += LLM.free ? 0 : LLM_COST_PER_CALL; save();
        return json(res, 200, { summary, credits: usr.credits });
      } catch (e) { usr.credits++; save(); return json(res, 400, { error: e.message, credits: usr.credits }); }
    }
    if (u.pathname === "/api/buy" && req.method === "POST") {
      const { uid } = await body(req);
      if (!uid) return json(res, 400, { error: "Missing user id." });
      if (!STRIPE) { // demo mode: no real money
        user(uid).credits += PACK_CREDITS; save();
        return json(res, 200, { demo: true, credits: user(uid).credits });
      }
      const s = await stripe("POST", "/checkout/sessions", {
        mode: "payment", "line_items[0][quantity]": "1",
        "line_items[0][price_data][currency]": "usd", "line_items[0][price_data][unit_amount]": String(PRICE_CENTS),
        "line_items[0][price_data][product_data][name]": `${PACK_CREDITS} summaries`,
        success_url: `${BASE}/?paid={CHECKOUT_SESSION_ID}`, cancel_url: BASE, "metadata[uid]": uid });
      return json(res, 200, { url: s.url });
    }
    if (u.pathname === "/api/confirm" && STRIPE) {
      const id = u.searchParams.get("session") || "";
      if (!/^cs_[\w]+$/.test(id)) return json(res, 400, { error: "Bad session." });
      if (db.paid[id]) return json(res, 200, { credited: false });
      const s = await stripe("GET", "/checkout/sessions/" + id);
      if (s.payment_status !== "paid") return json(res, 402, { error: "Not paid." });
      db.paid[id] = 1; db.revenueCents += s.amount_total; user(s.metadata.uid).credits += PACK_CREDITS; save();
      return json(res, 200, { credited: true });
    }
    const f = path.join(dir, "public", u.pathname === "/" ? "index.html" : path.normalize(u.pathname).replace(/^(\.\.[\/\\])+/, ""));
    if (f.startsWith(path.join(dir, "public")) && fs.existsSync(f) && fs.statSync(f).isFile()) {
      res.writeHead(200, { "content-type": types[path.extname(f)] || "application/octet-stream" });
      return fs.createReadStream(f).pipe(res);
    }
    res.writeHead(404).end("Not found");
  } catch (e) { json(res, 500, { error: e.message }); }
}).listen(PORT, "0.0.0.0", () => console.log("listening on " + PORT));

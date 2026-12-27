import crypto from "node:crypto";

const GATEWAY_URL = "https://api.osmoza-dvo.com/api/lena";
const L402_SECRET = process.env.L402_SECRET_KEY || "TWOJ_SEKRETNY_KLUCZ_L402";

if (L402_SECRET === "TWOJ_SEKRETNY_KLUCZ_L402") {
  console.error("❌ Ustaw zmienną L402_SECRET_KEY przed uruchomieniem testu!");
  process.exit(1);
}

// 1. Generujemy losowy 32-bajtowy preimage (dowód opłacenia faktury Lightning)
// oraz odpowiadający mu payment_hash = SHA-256(preimage)
const preimageBytes = crypto.randomBytes(32);
const preimageHex = preimageBytes.toString("hex");
const paymentHashHex = crypto.createHash("sha256").update(preimageBytes).digest("hex");

// 2. Tworzymy Macaroon podpisany kluczem HMAC-SHA256 dla ścieżki /api/lena
const payload = JSON.stringify({
  v: 1,
  payment_hash: paymentHashHex,
  path: "/api/lena",
  exp: Date.now() + 3600 * 1000,
});

const signature = crypto
  .createHmac("sha256", L402_SECRET)
  .update(payload)
  .digest("hex");

const macaroonB64 = Buffer.from(JSON.stringify({ payload, signature })).toString("base64");
const authHeader = `L402 ${macaroonB64}:${preimageHex}`;

const requestBody = JSON.stringify({
  prompt: "Wymień 3 zalety protokołu L402 dla mikroserwisu AI."
});

async function runRequest(attemptLabel) {
  const t0 = performance.now();
  const res = await fetch(GATEWAY_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": authHeader,
    },
    body: requestBody,
  });
  const elapsed = (performance.now() - t0).toFixed(1);
  const data = await res.json();

  console.log(`\n=== ${attemptLabel} ===`);
  console.log(`Status HTTP:      ${res.status}`);
  console.log(`X-L402-Auth:      ${res.headers.get("X-L402-Auth")}`);
  console.log(`X-Cache-Status:   ${res.headers.get("X-Cache-Status")}`);
  console.log(`X-L402-Latency:   ${res.headers.get("X-L402-Latency")} (RTT klienta: ${elapsed} ms)`);
  console.log("Odpowiedź JSON:  ", JSON.stringify(data, null, 2));
}

// Żądanie 1: Weryfikacja L402 + wywołanie Gemini (oczekiwany Cache MISS)
await runRequest("ŻĄDANIE #1 (Cold / Gemini Origin)");

// Krótka pauza na asynchroniczny zapis ctx.waitUntil(cache.put) w Cloudflare PoP
await new Promise((r) => setTimeout(r, 800));

// Żądanie 2: To samo zapytanie z pamięci brzegowej (oczekiwany Cache HIT)
await runRequest("ŻĄDANIE #2 (Edge Cache / Zero kosztu Gemini)");

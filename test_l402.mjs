import crypto from 'node:crypto';

// === KONFIGURACJA TESTU ===
const WORKER_URL = "https://edge-tiered-caching-l402.osmoza-edge-backend.workers.dev";
const L402_SECRET_KEY = "<WKLEJ_SWOJ_L402_SECRET_KEY>";
const TARGET_PATH = "/api/lena";

// 1. Symulacja preimage z sieci Lightning (32 bajty hex)
const preimageBytes = crypto.randomBytes(32);
const preimageHex = preimageBytes.toString('hex');
const paymentHashHex = crypto.createHash('sha256').update(preimageBytes).digest('hex');

// 2. Budowa i podpisanie Macaroonu (identycznie jak w Workerze)
const payload = JSON.stringify({
  v: 1,
  payment_hash: paymentHashHex,
  path: TARGET_PATH,
  exp: Date.now() + 3600 * 1000
});

const signature = crypto
  .createHmac('sha256', L402_SECRET_KEY)
  .update(payload)
  .digest('hex');

const macaroon = Buffer.from(JSON.stringify({ payload, signature })).toString('base64');
const authHeader = `L402 ${macaroon}:${preimageHex}`;

async function runTest(attempt) {
  const start = Date.now();
  const res = await fetch(`${WORKER_URL}${TARGET_PATH}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': authHeader
    },
    body: JSON.stringify({ prompt: "Podaj jedno zdanie o przyszłości AI na krawędzi sieci." })
  });

  const elapsed = Date.now() - start;
  const data = await res.json();

  console.log(`\n--- ZAPYTANIE #${attempt} (${elapsed} ms) ---`);
  console.log(`Status HTTP:     ${res.status}`);
  console.log(`X-L402-Auth:     ${res.headers.get('X-L402-Auth')}`);
  console.log(`X-Cache-Status:  ${res.headers.get('X-Cache-Status')}`);
  console.log(`X-L402-Latency:  ${res.headers.get('X-L402-Latency')}`);
  console.log(`Odpowiedź:      `, JSON.stringify(data, null, 2));
}

// Uruchamiamy dwa razy pod rząd, aby przetestować MISS -> HIT
await runTest(1);
await runTest(2);

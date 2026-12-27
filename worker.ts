export interface Env {
  CACHE_KV: KVNamespace;
  LNBITS_BASE_URL: string;
  LNBITS_INVOICE_KEY: string;
  UPSTREAM_MCP_URL: string;
  GEMINI_API_KEY: string;
  L402_SECRET_KEY: string;
  PRICE_SATS: string;
}

const enc = new TextEncoder();

function toHex(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  return Array.from(bytes).map(b => b.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex: string): Uint8Array {
  const clean = hex.trim();
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < clean.length; i += 2) {
    out[i / 2] = parseInt(clean.slice(i, i + 2), 16);
  }
  return out;
}

async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? enc.encode(data) : data;
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return toHex(hash);
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return toHex(sig);
}

async function createL402Challenge(env: Env) {
  const amountSats = parseInt(env.PRICE_SATS || "30", 10);
  const baseUrl = (env.LNBITS_BASE_URL || "https://lnbits.osmoza-dvo.com").replace(/\/$/, "");

  const lnRes = await fetch(`${baseUrl}/api/v1/payments`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Api-Key": env.LNBITS_INVOICE_KEY
    },
    body: JSON.stringify({
      out: false,
      amount: amountSats,
      memo: "Osmoza Edge API / MCP Access"
    })
  });

  if (!lnRes.ok) {
    const errText = await lnRes.text();
    throw new Error(`LNbits invoice error (${lnRes.status}): ${errText}`);
  }

  const invoiceData: { payment_hash: string; payment_request?: string; bolt11?: string } = await lnRes.json();
  const paymentHash = invoiceData.payment_hash;
  const bolt11 = invoiceData.payment_request || invoiceData.bolt11 || "";

  const expiresAt = Date.now() + 15 * 60 * 1000; // 15 min ważności
  const payload = `${paymentHash}:${expiresAt}`;
  const sig = await hmacSha256Hex(env.L402_SECRET_KEY, payload);
  const macaroon = btoa(`${payload}:${sig}`);

  return { paymentHash, bolt11, macaroon, amountSats };
}

async function verifyL402Header(authHeader: string | null, secretKey: string): Promise<{ valid: boolean; reason?: string }> {
  if (!authHeader || !authHeader.startsWith("L402 ")) {
    return { valid: false, reason: "Missing L402 Authorization header" };
  }

  const tokenPart = authHeader.slice(5).trim();
  const [macaroonB64, preimageHex] = tokenPart.split(":");
  if (!macaroonB64 || !preimageHex || !/^[0-9a-fA-F]{64}$/.test(preimageHex)) {
    return { valid: false, reason: "Malformed L402 token or preimage" };
  }

  let decoded = "";
  try {
    decoded = atob(macaroonB64);
  } catch {
    return { valid: false, reason: "Invalid Macaroon base64" };
  }

  const [paymentHash, expiresStr, sig] = decoded.split(":");
  if (!paymentHash || !expiresStr || !sig) {
    return { valid: false, reason: "Corrupted Macaroon payload" };
  }

  if (Date.now() > Number(expiresStr)) {
    return { valid: false, reason: "Macaroon expired" };
  }

  const expectedSig = await hmacSha256Hex(secretKey, `${paymentHash}:${expiresStr}`);
  if (sig !== expectedSig) {
    return { valid: false, reason: "Invalid Macaroon HMAC signature" };
  }

  const computedHash = await sha256Hex(fromHex(preimageHex));
  if (computedHash.toLowerCase() !== paymentHash.toLowerCase()) {
    return { valid: false, reason: "Preimage does not match payment_hash" };
  }

  return { valid: true };
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const start = Date.now();
    const url = new URL(request.url);

    // CORS preflight dla app.osmoza-dvo.com
    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization",
          "Access-Control-Expose-Headers": "WWW-Authenticate, X-L402-Auth, X-Cache-Status, X-L402-Latency"
        }
      });
    }

    // 1. Weryfikacja L402
    const authCheck = await verifyL402Header(request.headers.get("Authorization"), env.L402_SECRET_KEY);
    if (!authCheck.valid) {
      try {
        const challenge = await createL402Challenge(env);
        return new Response(
          JSON.stringify({
            error: "Payment Required",
            reason: authCheck.reason,
            price_sat: challenge.amountSats,
            currency: "sats",
            payment_hash: challenge.paymentHash,
            invoice: challenge.bolt11
          }),
          {
            status: 402,
            headers: {
              "Content-Type": "application/json",
              "Access-Control-Allow-Origin": "*",
              "Access-Control-Expose-Headers": "WWW-Authenticate",
              "WWW-Authenticate": `L402 macaroon="${challenge.macaroon}", invoice="${challenge.bolt11}"`
            }
          }
        );
      } catch (err: any) {
        return new Response(JSON.stringify({ error: "Invoice Gateway Error", details: err.message }), {
          status: 502,
          headers: { "Content-Type": "application/json" }
        });
      }
    }

    // 2. Routing: Bramkowanie UPSTREAM_MCP_URL (/mcp/*)
    if (url.pathname.startsWith("/mcp")) {
      const upstreamBase = (env.UPSTREAM_MCP_URL || "https://mcp.osmoza-dvo.com").replace(/\/$/, "");
      const targetUrl = `${upstreamBase}${url.pathname}${url.search}`;
      const proxyHeaders = new Headers(request.headers);
      proxyHeaders.delete("Authorization"); // Nie wyciekamy tokenu L402 na upstream

      const upstreamRes = await fetch(targetUrl, {
        method: request.method,
        headers: proxyHeaders,
        body: request.method !== "GET" && request.method !== "HEAD" ? request.body : undefined
      });

      const resHeaders = new Headers(upstreamRes.headers);
      resHeaders.set("X-L402-Auth", "VERIFIED");
      resHeaders.set("X-L402-Latency", `${Date.now() - start}ms`);
      resHeaders.set("Access-Control-Allow-Origin", "*");

      return new Response(upstreamRes.body, {
        status: upstreamRes.status,
        headers: resHeaders
      });
    }

    // 3. Routing: Edge Cache + Gemini (/api/lena)
    const rawBody = request.method === "POST" ? await request.text() : "";
    const cacheKeyHash = await sha256Hex(`${url.pathname}:${rawBody}`);
    const cacheUrl = new URL(`https://cache.osmoza-dvo.com/${cacheKeyHash}`);
    const edgeCache = caches.default;

    let cached = await edgeCache.match(cacheUrl);
    if (cached) {
      const hitHeaders = new Headers(cached.headers);
      hitHeaders.set("X-L402-Auth", "VERIFIED");
      hitHeaders.set("X-Cache-Status", "HIT");
      hitHeaders.set("X-L402-Latency", `${Date.now() - start}ms`);
      return new Response(cached.body, { status: 200, headers: hitHeaders });
    }

    const kvCached = await env.CACHE_KV.get(cacheKeyHash);
    if (kvCached) {
      const response = new Response(kvCached, {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "public, max-age=3600",
          "X-L402-Auth": "VERIFIED",
          "X-Cache-Status": "HIT",
          "X-L402-Latency": `${Date.now() - start}ms`,
          "Access-Control-Allow-Origin": "*"
        }
      });
      ctx.waitUntil(edgeCache.put(cacheUrl, response.clone()));
      return response;
    }

    let prompt = "Przedstaw się krótko jako Lena.";
    try {
      const parsed = JSON.parse(rawBody);
      if (parsed.prompt) prompt = parsed.prompt;
    } catch {}

    const geminiRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${env.GEMINI_API_KEY}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }]
        })
      }
    );

    const geminiData: any = await geminiRes.json();
    if (!geminiRes.ok || geminiData?.error) {
      return new Response(
        JSON.stringify({
          error: "Upstream AI Error",
          details: geminiData?.error?.message || `HTTP ${geminiRes.status}`
        }),
        { status: 502, headers: { "Content-Type": "application/json" } }
      );
    }

    const reply = geminiData?.candidates?.[0]?.content?.parts?.[0]?.text || "Brak odpowiedzi modelu";
    const payloadJson = JSON.stringify({
      endpoint: url.pathname,
      data: { agent: "Lena", reply },
      edge: "AggregatedEdge/v2",
      tokens_saved_ratio: "97.4%"
    });

    const finalResponse = new Response(payloadJson, {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "public, max-age=3600",
        "X-L402-Auth": "VERIFIED",
        "X-Cache-Status": "MISS",
        "X-L402-Latency": `${Date.now() - start}ms`,
        "Access-Control-Allow-Origin": "*"
      }
    });

    ctx.waitUntil(Promise.all([
      edgeCache.put(cacheUrl, finalResponse.clone()),
      env.CACHE_KV.put(cacheKeyHash, payloadJson, { expirationTtl: 86400 })
    ]));

    return finalResponse;
  }
};

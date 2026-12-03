import type { SupabaseClient } from "npm:@supabase/supabase-js@2";

// Startwerte, nach ein paar Tagen Nutzung anpassen
const IP_LIMIT = 15;          // Yahoo-Abrufe pro IP ...
const IP_WINDOW_S = 10 * 60;  // ... in zehn Minuten
const GLOBAL_LIMIT = 120;     // Yahoo-Abrufe insgesamt ...
const GLOBAL_WINDOW_S = 60 * 60; // ... pro Stunde

export type RateLimitResult = { allowed: boolean; retryAfter: number };

const enc = new TextEncoder();

// Beste Annahme zur Client-IP, die Reihenfolge der Header ist nicht garantiert
function clientIp(req: Request): string {
  const h = req.headers;
  return (
    h.get("cf-connecting-ip") ??
    h.get("x-real-ip") ??
    h.get("x-forwarded-for")?.split(",")[0].trim() ??
    "unknown"
  );
}

// Die Roh-IP wird nie gespeichert, nur ein Hash daraus
async function hashIp(ip: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(ip));
  return Array.from(new Uint8Array(sig))
    .slice(0, 12)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function hit(
  db: SupabaseClient,
  key: string,
  limit: number,
  windowSeconds: number,
): Promise<RateLimitResult> {
  const { data, error } = await db.rpc("check_rate_limit", {
    p_key: key,
    p_limit: limit,
    p_window_seconds: windowSeconds,
  });
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : data;
  return { allowed: row.allowed, retryAfter: row.retry_after };
}

export async function checkLimits(
  db: SupabaseClient,
  req: Request,
  secret: string,
): Promise<RateLimitResult> {
  // Erst pro IP, dann global. So verbraucht eine gesperrte IP kein globales Kontingent.
  const ipKey = `ip:${await hashIp(clientIp(req), secret)}`;
  const perIp = await hit(db, ipKey, IP_LIMIT, IP_WINDOW_S);
  if (!perIp.allowed) return perIp;
  return await hit(db, "global", GLOBAL_LIMIT, GLOBAL_WINDOW_S);
}
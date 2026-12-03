import YahooFinance from "npm:yahoo-finance2@4";
import { createClient } from "npm:@supabase/supabase-js@2";
import { checkLimits } from "./ratelimit.ts";

const yf = new YahooFinance();

// Admin-Client (umgeht RLS, nur in der Funktion verwenden)
function getSecretKey(): string {
  try {
    const keys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
    if (keys.default) return keys.default;
  } catch { /* weiter mit Fallback */ }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
}
const db = createClient(Deno.env.get("SUPABASE_URL")!, getSecretKey(), {
  auth: { persistSession: false },
});

const FRESH_MS = 10 * 60 * 1000; // Daten jünger als 10 Minuten nicht neu laden
const PROFILE_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000; // Sektor/Branche selten neu
const WARN_THRESHOLD_PCT = 5; // Abweichung zu Yahoos KGV in Prozent

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

const isNum = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);

function toDate(d: unknown): Date | null {
  if (isNum(d)) return new Date(d * 1000); // Yahoo liefert Sekunden
  if (d instanceof Date) return d;
  if (typeof d === "string") return new Date(d);
  return null;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const { symbol } = await req.json();
    if (
      typeof symbol !== "string" ||
      !/^[A-Za-z0-9.\-^=]{1,15}$/.test(symbol.trim())
    ) {
      return json({ error: "Ungültiges Symbol" }, 400);
    }
    const sym = symbol.trim().toUpperCase();
    const warnings: string[] = [];

    // 1. Schon frisch in der DB?
    const { data: existing } = await db
      .from("stocks").select("id, profile_fetched_at").eq("symbol", sym)
      .maybeSingle();
    if (existing) {
      const { data: last } = await db
        .from("price_snapshots").select("fetched_at")
        .eq("stock_id", existing.id)
        .order("fetched_at", { ascending: false }).limit(1).maybeSingle();
      if (last && Date.now() - new Date(last.fetched_at).getTime() < FRESH_MS) {
        const { data: row } = await db
          .from("pe_ratio").select("*").eq("stock_id", existing.id)
          .maybeSingle();
        return json({ source: "cache", result: row });
      }
    }

    // 1b. Rate Limit (nur für Abrufe, die Yahoo belasten)
    const limit = await checkLimits(db, req, getSecretKey());
    if (!limit.allowed) {
      return new Response(
        JSON.stringify({
          error:
            `Zu viele Abfragen. Bitte in ${limit.retryAfter} Sekunden erneut versuchen.`,
        }),
        {
          status: 429,
          headers: {
            ...corsHeaders,
            "Content-Type": "application/json",
            "Retry-After": String(limit.retryAfter),
          },
        },
      );
    }

    // 2. Kurs von Yahoo
    const quote = await yf.quote(sym, {}, { validateResult: false });
    if (!quote) return json({ error: "Symbol nicht gefunden" }, 404);

    const price = quote.regularMarketPrice;
    if (!isNum(price) || price <= 0) {
      return json({ error: "Kein gültiger Kurs von Yahoo" }, 502);
    }
    if (
      quote.financialCurrency && quote.currency &&
      quote.financialCurrency !== quote.currency
    ) {
      warnings.push(
        `Währungen verschieden: Kurs ${quote.currency}, Bericht ${quote.financialCurrency}`,
      );
    }

    // 2b. Sektor und Branche (ändern sich selten, daher nur gelegentlich laden)
    const profileAge = existing?.profile_fetched_at
      ? Date.now() - new Date(existing.profile_fetched_at).getTime()
      : Infinity;
    let sector: string | null = null;
    let industry: string | null = null;
    let profileLoaded = false;
    if (profileAge > PROFILE_MAX_AGE_MS) {
      try {
        const summary = await yf.quoteSummary(
          sym,
          { modules: ["assetProfile"] },
          { validateResult: false },
        );
        sector = summary?.assetProfile?.sector ?? null;
        industry = summary?.assetProfile?.industry ?? null;
        profileLoaded = true;
      } catch (e) {
        warnings.push(`Profil-Abruf fehlgeschlagen: ${String(e)}`);
      }
    }

    // 3. TTM-Gewinn von Yahoo
    let netIncome: number | null = null;
    let periodEnd: string | null = null;
    try {
      const ttm = await yf.fundamentalsTimeSeries(
        sym,
        { period1: "2025-01-01", type: "trailing", module: "financials" },
        { validateResult: false },
      ) as Array<Record<string, unknown>>;

      const latest = [...ttm]
        .map((r) => ({ r, d: toDate(r.date) }))
        .filter((x) => x.d && !isNaN(x.d.getTime()))
        .sort((a, b) => b.d!.getTime() - a.d!.getTime())[0];

      const ni = latest?.r.netIncomeCommonStockholders;
      if (latest && isNum(ni)) {
        netIncome = ni;
        periodEnd = latest.d!.toISOString().slice(0, 10);
      } else {
        warnings.push("Kein TTM-Gewinn für Stammaktionäre gefunden");
      }
    } catch (e) {
      warnings.push(`TTM-Abruf fehlgeschlagen: ${String(e)}`);
    }

    // Gesamtzahl aller Aktien (alle Gattungen), nicht nur die Vorzüge
    const shares = isNum(quote.impliedSharesOutstanding)
      ? quote.impliedSharesOutstanding
      : null;
    if (shares === null) warnings.push("Gesamtzahl der Aktien fehlt");

    // 4. Plausibilitätscheck gegen Yahoos KGV
    const eps = netIncome !== null && shares ? netIncome / shares : null;
    const sameCurrency = !quote.financialCurrency || !quote.currency ||
      quote.financialCurrency === quote.currency;
    const yahooPe = isNum(quote.trailingPE) ? quote.trailingPE : null;

    let peCalc: number | null = null;
    let peDeviation: number | null = null;
    let peCheck = "nicht prüfbar";
    if (eps !== null && eps > 0 && sameCurrency) {
      peCalc = Math.round((price / eps) * 100) / 100;
      if (yahooPe !== null && yahooPe > 0) {
        peDeviation = Math.round(((peCalc - yahooPe) / yahooPe) * 1000) / 10;
        peCheck = Math.abs(peDeviation) <= WARN_THRESHOLD_PCT ? "ok" : "warnung";
        if (peCheck === "warnung") {
          warnings.push(
            `KGV weicht von Yahoo ab: ${peCalc} gegen ${yahooPe} (${peDeviation} %)`,
          );
        }
      }
    }

    // Zusatzkennzahlen von Yahoo (nur sinnvoll, wenn positiv)
    const forwardPe = isNum(quote.forwardPE) && quote.forwardPE > 0 ? quote.forwardPE : null;
    const priceToBook = isNum(quote.priceToBook) && quote.priceToBook > 0 ? quote.priceToBook : null;

    // 5. Speichern
    const stockRow: Record<string, unknown> = {
      symbol: sym,
      name: quote.longName ?? quote.shortName ?? null,
      exchange: quote.fullExchangeName ?? null,
      currency: quote.currency ?? null,
    };
    if (profileLoaded) {
      stockRow.sector = sector;
      stockRow.industry = industry;
      stockRow.profile_fetched_at = new Date().toISOString();
    }

    const { data: stock, error: e1 } = await db
      .from("stocks")
      .upsert(stockRow, { onConflict: "symbol" })
      .select("id").single();
    if (e1) throw e1;

    const { error: e2 } = await db.from("price_snapshots").insert({
      stock_id: stock.id,
      price,
      currency: quote.currency ?? null,
      yahoo_trailing_pe: yahooPe,
      pe_calculated: peCalc,
      pe_deviation_pct: peDeviation,
      pe_check: peCheck,
      forward_pe: forwardPe,
      eps_forward: isNum(quote.epsForward) ? quote.epsForward : null,
      price_to_book: priceToBook,
      book_value: isNum(quote.bookValue) ? quote.bookValue : null,
    });
    if (e2) throw e2;

    if (netIncome !== null && periodEnd !== null) {
      const { error: e3 } = await db.from("fundamentals").upsert(
        {
          stock_id: stock.id,
          period_type: "ttm",
          period_end: periodEnd,
          net_income_common: netIncome,
          diluted_eps: eps,
          diluted_shares: shares,
          currency: quote.financialCurrency ?? quote.currency ?? null,
          fetched_at: new Date().toISOString(),
        },
        { onConflict: "stock_id,period_type,period_end" },
      );
      if (e3) throw e3;
    }

    // 6. Ergebnis aus der View lesen
    const { data: row, error: e4 } = await db
      .from("pe_ratio").select("*").eq("stock_id", stock.id).maybeSingle();
    if (e4) throw e4;

    return json({ source: "yahoo", result: row, warnings });
  } catch (e) {
    const msg = e instanceof Error ? e.message : JSON.stringify(e);
    return json({ error: msg }, 500);
  }
});
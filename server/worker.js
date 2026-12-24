/* Κυνηγός πτήσεων: μικρός server για Cloudflare Workers.
   Κρατά κρυφό το κλειδί του SerpApi και δίνει στην εφαρμογή μόνο ό,τι χρειάζεται.

   ΜΗ ΓΡΑΨΕΙΣ ΚΛΕΙΔΙΑ ΕΔΩ ΜΕΣΑ. Μπαίνουν στο Cloudflare:
   Settings > Variables and Secrets > Add, τύπος Secret
     SERPAPI_KEY  το κλειδί από το serpapi.com
     APP_CODE     ένας δικός σου κωδικός, τουλάχιστον 8 χαρακτήρες, για να μη χρησιμοποιούν άλλοι τις αναζητήσεις σου */

const HEAD = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "x-code",
  "access-control-allow-methods": "GET, OPTIONS",
  "access-control-max-age": "86400",
  "cache-control": "no-store",
};
const reply = (body, status = 200) =>
  new Response(body === null ? null : JSON.stringify(body), { status, headers: { ...HEAD, "content-type": "application/json; charset=utf-8" } });

const AIRPORTS = /^[A-Z]{3}(,[A-Z]{3}){0,6}$/;
const AIRLINES = /^[A-Z0-9]{2}(,[A-Z0-9]{2}){0,12}$/;
const isDate = (s) => /^\d{4}-\d\d-\d\d$/.test(s || "") && !Number.isNaN(Date.parse(s));

class Bad extends Error {}
const need = (ok) => { if (!ok) throw new Bad(); };

async function sameCode(a, b) {
  const h = async (s) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const [x, y] = await Promise.all([h(a), h(b)]);
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}

async function serp(env, params) {
  const u = new URL("https://serpapi.com/search.json");
  for (const [k, v] of Object.entries({ hl: "el", gl: "gr", currency: "EUR", ...params })) if (v !== "" && v != null) u.searchParams.set(k, v);
  u.searchParams.set("api_key", env.SERPAPI_KEY);
  const r = await fetch(u);
  const j = await r.json().catch(() => ({}));
  if (j.error && /hasn't returned any results|no results/i.test(j.error)) return {};
  if (r.status === 401) throw { code: "bad_key" };
  if (r.status === 429 || /run out of searches|exceeded/i.test(j.error || "")) throw { code: "quota" };
  if (!r.ok || j.error) throw { code: "upstream" };
  return j;
}

function common(q) {
  const from = q.get("from"), to = q.get("to"), airs = q.get("airs") || "";
  need(AIRPORTS.test(from || ""));
  need(!airs || AIRLINES.test(airs));
  return { from, to, airs, stops: q.get("direct") === "1" ? "1" : "" };
}

const routes = {
  // Πόσες αναζητήσεις απομένουν (δεν χρεώνεται)
  async "/status"(q, env) {
    const r = await fetch("https://serpapi.com/account.json?api_key=" + encodeURIComponent(env.SERPAPI_KEY));
    if (r.status === 401) throw { code: "bad_key" };
    if (!r.ok) throw { code: "upstream" };
    const j = await r.json();
    return { left: j.total_searches_left ?? j.plan_searches_left ?? null, month: j.searches_per_month ?? null };
  },
  // Πτήσεις για συγκεκριμένες μέρες: 1 αναζήτηση
  async "/flights"(q, env) {
    const c = common(q), dep = q.get("dep"), ret = q.get("ret") || "", after = q.get("after") || "";
    need(AIRPORTS.test(c.to || "") && isDate(dep) && (!ret || (isDate(ret) && ret > dep)) && /^(\d|1\d|2[0-3])?$/.test(after));
    const j = await serp(env, {
      engine: "google_flights", departure_id: c.from, arrival_id: c.to, outbound_date: dep, return_date: ret, type: ret ? "1" : "2",
      adults: "1", bags: q.get("bag") === "1" ? "1" : "", stops: c.stops, include_airlines: c.airs, outbound_times: after && after + ",23",
    });
    const list = [...(j.best_flights || []).map((f) => [f, 1]), ...(j.other_flights || []).map((f) => [f, 0])]
      .filter(([f]) => Number.isFinite(f.price) && f.flights?.length).slice(0, 60)
      .map(([f, best]) => {
        const a = f.flights[0], z = f.flights.at(-1);
        return {
          from: a.departure_airport?.id, to: z.arrival_airport?.id, dep: a.departure_airport?.time, arr: z.arrival_airport?.time,
          min: f.total_duration, price: f.price, best, airs: [...new Set(f.flights.map((x) => x.airline))], no: f.flights.map((x) => x.flight_number),
          stops: (f.layovers || []).map((l) => ({ id: l.id, min: l.duration, night: !!l.overnight })),
        };
      });
    const p = j.price_insights || {};
    return { list, typical: p.typical_price_range || null, level: p.price_level || null, url: j.search_metadata?.google_flights_url || null };
  },
  // Τιμή ανά μέρα, έως 200 μέρες: 1 αναζήτηση
  async "/calendar"(q, env) {
    const c = common(q), start = q.get("start"), end = q.get("end"), nights = q.get("nights") || "", fixed = q.get("fixed") === "1";
    need(/^[A-Z]{3}$/.test(c.from) && /^[A-Z]{3}$/.test(c.to || "") && isDate(start) && isDate(end) && end >= start && (Date.parse(end) - Date.parse(start)) / 864e5 < 200 && /^\d{0,2}$/.test(nights));
    const j = await serp(env, {
      engine: "google_flights_calendar", departure_id: c.from, arrival_id: c.to, type: nights || fixed ? "1" : "2", date_range_start: start, date_range_end: end,
      round_trip_days: fixed ? "" : nights, fixed_outbound_date: fixed ? "true" : "", stops: c.stops, include_airlines: c.airs,
    });
    return { days: (j.prices || []).filter((p) => Number.isFinite(p.price)).map((p) => [fixed ? p.return_date : p.outbound_date, p.price]) };
  },
  // Παντού: 1 αναζήτηση
  async "/explore"(q, env) {
    const c = common(q), dep = q.get("dep"), ret = q.get("ret") || "";
    need(isDate(dep) && (!ret || (isDate(ret) && ret > dep)));
    const j = await serp(env, {
      engine: "google_travel_explore", departure_id: c.from, outbound_date: dep, return_date: ret, type: ret ? "1" : "2", travel_mode: "1",
      bags: q.get("bag") === "1" ? "1" : "", stops: c.stops, include_airlines: c.airs,
    });
    return {
      list: (j.destinations || []).filter((d) => Number.isFinite(d.flight_price)).map((d) => ({
        name: d.name, country: d.country || "", code: d.destination_airport?.code || "", price: d.flight_price, stops: d.number_of_stops ?? null, min: d.flight_duration ?? null, air: d.airline || "",
      })),
    };
  },
};

export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") return reply(null, 204);
    if (req.method !== "GET") return reply({ error: "method" }, 405);
    const u = new URL(req.url);
    if (u.pathname === "/") return reply({ ok: true, app: "kynigos-ptiseon" });
    const run = Object.hasOwn(routes, u.pathname) ? routes[u.pathname] : null;
    if (!run) return reply({ error: "not_found" }, 404);
    if (!env.SERPAPI_KEY || !env.APP_CODE || env.APP_CODE.length < 8) return reply({ error: "setup" }, 500);
    if (!(await sameCode(req.headers.get("x-code") || "", env.APP_CODE))) return reply({ error: "bad_code" }, 401);
    try {
      return reply(await run(u.searchParams, env));
    } catch (e) {
      if (e instanceof Bad) return reply({ error: "bad_request" }, 400);
      const code = e?.code || "upstream";
      return reply({ error: code }, code === "quota" ? 429 : 502);
    }
  },
};

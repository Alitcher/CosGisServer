import { Hono } from "hono";
import type { Bindings } from "../types";

const PHOTON = "https://photon.komoot.io";
/** minLon,minLat,maxLon,maxLat: Greenland and Iceland in the west to Finland in the east. */
const BBOX = "-75,53,32,84";

/**
 * Address search for the submit forms, through Photon (free OpenStreetMap geocoder).
 *   GET /v1/geocode?q=...&lat=..&lon=..   search (lat/lon = where to favor results)
 *   GET /v1/geocode/reverse?lat=..&lon=..  which place a point is in (city auto-detect)
 * Both return Photon's GeoJSON as is.
 *
 * Why not call Photon from the browser: Photon started refusing (403) requests sent from
 * the live site. Here the request names our app, and answers are cached for a day, so the
 * same search is only sent to Photon once.
 */
async function askPhoton(url: URL): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url.toString(), {
      headers: { Accept: "application/json", "User-Agent": "CosOverHere/1.0 (address search for event submissions)" },
      cf: { cacheTtl: 86400, cacheEverything: true },
    });
  } catch {
    return Response.json({ error: "Address search not available" }, { status: 502 });
  }
  if (!res.ok) return Response.json({ error: "Address search not available", status: res.status }, { status: 502 });
  return new Response(await res.text(), {
    headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=86400" },
  });
}

/** A coordinate from the query, rounded so nearby callers share one cached answer. */
function coord(v: string | undefined, digits: number): string | null {
  const n = Number(v);
  return v !== undefined && v !== "" && Number.isFinite(n) ? n.toFixed(digits) : null;
}

export function geocodeController() {
  const routes = new Hono<{ Bindings: Bindings }>();

  routes.get("/v1/geocode", async (c) => {
    const q = (c.req.query("q") ?? "").trim();
    if (q.length < 2 || q.length > 200) return c.json({ type: "FeatureCollection", features: [] });
    const url = new URL("/api/", PHOTON);
    url.searchParams.set("q", q);
    url.searchParams.set("limit", "15");
    url.searchParams.set("lang", "en");
    url.searchParams.set("bbox", BBOX);
    const lat = coord(c.req.query("lat"), 2), lon = coord(c.req.query("lon"), 2);
    if (lat && lon) { url.searchParams.set("lat", lat); url.searchParams.set("lon", lon); }
    return askPhoton(url);
  });

  routes.get("/v1/geocode/reverse", async (c) => {
    // 4 digits = about 10 m: still the right city, and repeat lookups hit the cache.
    const lat = coord(c.req.query("lat"), 4), lon = coord(c.req.query("lon"), 4);
    if (!lat || !lon) return c.json({ error: "Bad lat/lon" }, 400);
    const url = new URL("/reverse", PHOTON);
    url.searchParams.set("lat", lat);
    url.searchParams.set("lon", lon);
    url.searchParams.set("lang", "en");
    url.searchParams.set("limit", "1");
    return askPhoton(url);
  });

  return routes;
}

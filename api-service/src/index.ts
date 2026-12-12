import { Hono } from "hono";
import { cors } from "hono/cors";
import type { Bindings } from "./types";
import { eventsController } from "./controllers/events.controller";
import { placesController } from "./controllers/places.controller";
import { adminController } from "./controllers/admin.controller";
import { imageController } from "./controllers/image.controller";
import { geocodeController } from "./controllers/geocode.controller";
import { d1EventsRepo } from "./repositories/events.repo";
import { d1PlacesRepo } from "./repositories/places.repo";
import { translateMissing } from "./services/translate";
import { syncLinkedEvents, ESPOO } from "./services/linkedevents";
import { syncConit } from "./services/conit";
import { syncOuluComics } from "./services/oulucomics";
import { purgeOldQuota } from "./middleware/rate-limit";

/**
 * The merged API service: events + places + admin auth in ONE Cloudflare Worker
 * backed by ONE D1 database. This replaces the former events-service and
 * places-service (which duplicated CORS, the admin gate, and the session token
 * logic). `gis-proxy` stays its own Worker - it's a stateless cache with a
 * different failure mode.
 *
 * Layering (per the code review): controllers (HTTP) -> services (business
 * rules) -> repositories (SQL). Each controller is a Hono sub-app mounted here.
 */
const app = new Hono<{ Bindings: Bindings }>();

// CORS only governs *browsers* - it does not secure the API against curl/scripts
// (the admin token does that). Reflect the request origin only if it's in
// ALLOWED_ORIGINS. Empty/unset reflects any origin, convenient for local dev.
app.use("/v1/*", cors({
  origin: (origin, c) => {
    const allowed = ((c.env as Bindings).ALLOWED_ORIGINS ?? "")
      .split(",").map((s) => s.trim()).filter(Boolean);
    return allowed.length === 0 ? origin : allowed.includes(origin) ? origin : null;
  },
}));

app.get("/", (c) =>
  c.json({
    service: "api-service",
    endpoints: [
      "/v1/events", "/v1/events.geojson", "/v1/events/:id", "/v1/events/submissions",
      "/v1/places", "/v1/places.geojson", "/v1/places/:id", "/v1/places/submissions",
      "/v1/admin/status", "/health",
    ],
  }),
);
app.get("/health", (c) => c.json({ ok: true, service: "api-service" }));

// Mount each layer's controller at root; they declare their own /v1/... paths.
app.route("/", eventsController());
app.route("/", placesController());
app.route("/", adminController());
app.route("/", imageController()); // picture relay for "Share as picture"
app.route("/", geocodeController()); // address search for the submit forms

export default {
  fetch: app.fetch,
  // Cron Trigger (see wrangler.toml). Auto-imports Helsinki and Espoo Linked Events,
  // the nationwide conit.fi convention feed and the Oulu Comics Center feed; each
  // sync's own freshness guard still prevents redundant downloads. It also sweeps
  // yesterday's submission-quota counters. A failing feed must not take the others
  // down with it, so each import is caught separately.
  async scheduled(_event: ScheduledController, env: Bindings, ctx: ExecutionContext) {
    const repo = d1EventsRepo(env.DB);
    ctx.waitUntil(
      syncLinkedEvents(repo, env.DB).catch((e) => console.error("linkedevents sync failed", e)),
    );
    ctx.waitUntil(
      syncLinkedEvents(repo, env.DB, {}, ESPOO).catch((e) => console.error("linkedevents espoo sync failed", e)),
    );
    ctx.waitUntil(syncConit(repo, env.DB).catch((e) => console.error("conit sync failed", e)));
    ctx.waitUntil(syncOuluComics(repo, env.DB).catch((e) => console.error("oulucomics sync failed", e)));
    // Translate imports and older rows that have no other languages yet (capped per run).
    const ai = env.AI;
    if (ai) {
      const places = d1PlacesRepo(env.DB);
      ctx.waitUntil(
        (async () => translateMissing(ai, [
          { items: await repo.list(), repo },
          { items: await places.list(), repo: places },
        ]))().catch((e) => console.error("translate sync failed", e)),
      );
    }
    ctx.waitUntil(purgeOldQuota(env.DB));
  },
};

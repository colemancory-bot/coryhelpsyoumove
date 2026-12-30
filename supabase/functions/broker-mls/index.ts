// broker-mls: read-only MLS access for AFK Broker, Cory's own back office app.
//
// Server to server only. AFK Broker's server is the sole caller; it holds
// BROKER_MLS_KEY instead of this project's service role key. No CORS headers,
// so a browser cannot call it. It only SELECTs from mls_listings and
// mls_media, and never calls MLS Grid or Navica itself: for documents it asks
// the mls-documents function, which does.
//
// Deploy: supabase functions deploy broker-mls --no-verify-jwt
//   (the caller sends x-broker-key, not a Supabase JWT)
// Env:    BROKER_MLS_KEY (32+ characters), SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
//         SUPABASE_ANON_KEY (all but the first are provided by Supabase)
// Docs:   docs/mls-architecture.md, "broker-mls"
//
// POST {action:"search", ...filters} -> 200 {listings: ListingSummary[], more}
// POST {action:"get", listingKey | listingId} -> 200 {listing: ListingDetail}
// POST {action:"documents", listingKey | listingId}
//   -> 200 {source:{mls,listingId,listingKey}|null, documents:[{mediaKey,type,name,order,modified}], stale?:true}
// POST {action:"document", listingKey | listingId, mediaKey}
//   -> 200 {url, expiresIn, contentType, stale?:true}
//   errors -> {error, message}

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { createHandler } from "./handler.ts";

const supabase = createClient(
  Deno.env.get("SUPABASE_URL") || "",
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "",
  { auth: { persistSession: false, autoRefreshToken: false } },
);

Deno.serve(createHandler({
  key: Deno.env.get("BROKER_MLS_KEY") || "",
  db: supabase,
  documentsService: {
    supabaseUrl: Deno.env.get("SUPABASE_URL") || "",
    anonKey: Deno.env.get("SUPABASE_ANON_KEY") || "",
  },
}));

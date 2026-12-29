// Pure helpers behind the mls-documents edge function (admin-only Canopy
// documents). Node 22.18+/24 strips TypeScript types, so the helper file is
// imported directly. The function itself runs in broker-documents.test.mjs,
// against stand-ins for Deno, the database, Storage and MLS Grid.
import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyListingId, isValidMediaKey, pickCanopyTwin, buildDocumentsUrl,
  firstRecord, recordDocuments, findDoc, toMetadataRows, shapeDocuments,
  rowsToDocuments, latestListedSet, isStoredFresh, inDownloadCooldown,
  buildStoragePath, resolveFileType, redactMediaUrl, redactUrlsIn, parseBearer, jwtRole,
  allowedOrigin, corsHeaders, MAX_BYTES,
} from "../supabase/functions/mls-documents/helpers.ts";

const MEDIA_URL = "https://media.mlsgrid.com/token=SECRETTOKEN123&expires=1766340000&id=abc123/docs/CAR312919622/0b8f6a1e-1111-2222-3333-444455556666.pdf";
const DOCS = [
  { LongDescription: "SELLER DISCLOSURE", ResourceRecordKey: "312919933", Order: 1, ShortDescription: "Disclosure", MediaURL: MEDIA_URL, MediaModificationTimestamp: "2026-08-15T10:00:00.000Z", MediaKey: "bbb222" },
  { LongDescription: "OFFER INSTRUCTIONS", ResourceRecordKey: "312919934", Order: 0, ShortDescription: "Other", MediaURL: MEDIA_URL, MediaModificationTimestamp: "2026-08-14T20:45:23.883Z", MediaKey: "aaa111" },
  { LongDescription: "", ResourceRecordKey: "312919935", Order: 2, ShortDescription: "Plat", MediaURL: MEDIA_URL, MediaModificationTimestamp: null, MediaKey: "ccc333" },
];
const toB64url = (o) => Buffer.from(JSON.stringify(o)).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
const fakeJwt = (claims) => `${toB64url({ alg: "HS256", typ: "JWT" })}.${toB64url(claims)}.sig`;

// ── Canopy id resolution: input handling ──
test("Canopy ids are recognised and upper-cased", () => {
  assert.deepEqual(classifyListingId("CAR4414139"), { kind: "canopy", id: "CAR4414139" });
  assert.deepEqual(classifyListingId("car4414139"), { kind: "canopy", id: "CAR4414139" });
  assert.deepEqual(classifyListingId(" CARNCM576730 "), { kind: "canopy", id: "CARNCM576730" });
});

test("CSAR ids (digits) go through the address group lookup", () => {
  assert.deepEqual(classifyListingId("26048301"), { kind: "other", id: "26048301" });
  assert.deepEqual(classifyListingId(26048301), { kind: "other", id: "26048301" });
});

test("Ids that could change the OData filter are rejected", () => {
  for (const bad of ["", "CAR441' or 1 eq 1", "CAR-1", "DEMO-1002", "a b", "x".repeat(33), null, undefined, {}, ["CAR1"]]) {
    assert.equal(classifyListingId(bad), null, String(bad));
  }
});

test("Media keys: letters, digits, dash and underscore only", () => {
  assert.equal(isValidMediaKey("6a7f0c_ab-12"), true);
  assert.equal(isValidMediaKey("../etc"), false);
  assert.equal(isValidMediaKey("a'b"), false);
  assert.equal(isValidMediaKey(""), false);
  assert.equal(isValidMediaKey(12), false);
});

test("The Canopy twin of a CSAR listing: winner first, then newest", () => {
  const rows = [
    { listing_id: "26048301", listing_key: "N1", originating_system_name: "CSAR", is_winner: true },
    { listing_id: "CAR111", listing_key: "K1", originating_system_name: "carolina", is_winner: false, modification_timestamp: "2026-01-01T00:00:00Z" },
    { listing_id: "CAR222", listing_key: "K2", originating_system_name: "carolina", is_winner: false, modification_timestamp: "2026-06-01T00:00:00Z" },
  ];
  assert.deepEqual(pickCanopyTwin(rows), { listing_id: "CAR222", listing_key: "K2" });
  rows[1].is_winner = true;
  assert.deepEqual(pickCanopyTwin(rows), { listing_id: "CAR111", listing_key: "K1" });
});

test("No Canopy row in the group means no twin (and so no MLS Grid call)", () => {
  assert.equal(pickCanopyTwin([{ listing_id: "26048301", originating_system_name: "CSAR" }]), null);
  assert.equal(pickCanopyTwin([]), null);
  assert.equal(pickCanopyTwin(null), null);
  assert.equal(pickCanopyTwin([{ listing_id: "CAR'1", originating_system_name: "carolina" }]), null);
});

test("The OData URL filters on OriginatingSystemName and the ListingId, plain $expand", () => {
  const url = buildDocumentsUrl("CAR4414139");
  const filter = decodeURIComponent(url.split("$filter=")[1].split("&")[0]);
  assert.equal(filter, "OriginatingSystemName eq 'carolina' and ListingId eq 'CAR4414139'");
  assert.match(url, /^https:\/\/api\.mlsgrid\.com\/v2\/Property\?/);
  assert.match(url, /&\$select=ListingId,ListingKey&\$top=1&\$expand=Documents$/);
  assert.throws(() => buildDocumentsUrl("CAR1' or ListingId ne '"));
});

// ── Response shaping: MediaURL never leaves ──
test("Shaped documents carry no MediaURL and are sorted by order", () => {
  const out = shapeDocuments(DOCS, []);
  assert.deepEqual(out.map((d) => d.mediaKey), ["aaa111", "bbb222", "ccc333"]);
  assert.deepEqual(Object.keys(out[0]).sort(), ["mediaKey", "modified", "name", "order", "stored", "type"]);
  const serial = JSON.stringify(out);
  assert.ok(!serial.includes("mlsgrid"), "no media URL host");
  assert.ok(!serial.includes("SECRETTOKEN123"), "no token");
  assert.ok(!serial.includes("312919933"), "no ResourceRecordKey");
  assert.deepEqual(out[0], { mediaKey: "aaa111", type: "Other", name: "OFFER INSTRUCTIONS", order: 0, modified: "2026-08-14T20:45:23.883Z", stored: false });
  assert.equal(out[2].name, "Plat", "an empty name falls back to the type");
  assert.equal(out[2].modified, null);
});

test("stored is true only for a saved copy at least as new as the MLS version", () => {
  const out = shapeDocuments(DOCS, [
    { media_key: "aaa111", storage_path: "canopy/K/aaa111.pdf", stored_modified: "2026-08-14T20:45:23.883Z" },
    { media_key: "bbb222", storage_path: "canopy/K/bbb222.pdf", stored_modified: "2026-08-01T00:00:00Z" },
    { media_key: "ccc333", storage_path: null },
  ]);
  assert.deepEqual(out.map((d) => d.stored), [true, false, false]);
});

test("Metadata rows hold no URL and leave storage columns alone", () => {
  const rows = toMetadataRows(DOCS, { listingId: "CAR4414139", listingKey: "CAR312919622" }, "2026-12-21T12:00:00.000Z");
  assert.equal(rows.length, 3);
  for (const r of rows) {
    assert.ok(!JSON.stringify(r).includes("mlsgrid"));
    for (const k of ["storage_path", "stored_modified", "bytes", "content_type", "downloaded_at", "MediaURL", "media_url"]) assert.ok(!(k in r), k);
  }
  const a = rows.find((r) => r.media_key === "aaa111");
  assert.deepEqual(a, {
    media_key: "aaa111", listing_key: "CAR312919622", listing_id: "CAR4414139", originating_system: "carolina",
    doc_type: "Other", name: "OFFER INSTRUCTIONS", sort_order: 0, mls_modified: "2026-08-14T20:45:23.883Z",
    last_listed_at: "2026-12-21T12:00:00.000Z",
  });
});

test("Record helpers read the OData envelope and skip documents without a usable key", () => {
  const rec = firstRecord({ value: [{ ListingId: "CAR1", ListingKey: "K", Documents: [...DOCS, { MediaKey: "bad key!" }, null] }] });
  assert.equal(rec.ListingKey, "K");
  assert.equal(recordDocuments(rec).length, 3);
  assert.equal(findDoc(recordDocuments(rec), "bbb222").LongDescription, "SELLER DISCLOSURE");
  assert.equal(findDoc(recordDocuments(rec), "nope"), null);
  assert.equal(firstRecord({ value: [] }), null);
  assert.equal(firstRecord(null), null);
  assert.deepEqual(recordDocuments(null), []);
});

test("The fallback list uses the most recent listing and the same shape", () => {
  const rows = [
    { media_key: "old", doc_type: "Other", name: "REMOVED DOC", sort_order: 0, last_listed_at: "2026-12-01T00:00:00Z" },
    { media_key: "b", doc_type: "Plat", name: "PLAT", sort_order: 2, last_listed_at: "2026-12-20T00:00:00Z", storage_path: "canopy/K/b.pdf", stored_modified: "2026-01-02T00:00:00Z", mls_modified: "2026-01-01T00:00:00Z" },
    { media_key: "a", doc_type: "Other", name: "OFFER", sort_order: 1, last_listed_at: "2026-12-20T00:00:00Z" },
  ];
  const latest = latestListedSet(rows);
  assert.deepEqual(latest.map((r) => r.media_key).sort(), ["a", "b"]);
  const out = rowsToDocuments(latest);
  assert.deepEqual(out.map((d) => [d.mediaKey, d.stored]), [["a", false], ["b", true]]);
  assert.deepEqual(latestListedSet([]), []);
});

// ── Staleness rule ──
test("isStoredFresh: needs a path, and a stored version at least as new", () => {
  assert.equal(isStoredFresh(null), false);
  assert.equal(isStoredFresh({ storage_path: null, mls_modified: null }), false);
  assert.equal(isStoredFresh({ storage_path: "p", mls_modified: null }), true, "no MLS timestamp, nothing newer known");
  assert.equal(isStoredFresh({ storage_path: "p", mls_modified: "2026-08-14T20:45:23Z", stored_modified: "2026-08-14T20:45:23Z" }), true);
  assert.equal(isStoredFresh({ storage_path: "p", mls_modified: "2026-08-14T20:45:23Z", stored_modified: "2026-09-01T00:00:00Z" }), true);
  assert.equal(isStoredFresh({ storage_path: "p", mls_modified: "2026-08-14T20:45:23Z", stored_modified: "2026-08-14T20:45:22Z" }), false);
  assert.equal(isStoredFresh({ storage_path: "p", mls_modified: "2026-08-14T20:45:23Z", stored_modified: null }), false);
});

test("Download cooldown: one download per file per hour", () => {
  const now = Date.parse("2026-12-21T12:00:00Z");
  assert.equal(inDownloadCooldown("2026-12-21T11:30:00Z", now), true);
  assert.equal(inDownloadCooldown("2026-12-21T11:00:00Z", now), false);
  assert.equal(inDownloadCooldown("2026-12-21T10:00:00Z", now), false);
  assert.equal(inDownloadCooldown(null, now), false);
  assert.equal(inDownloadCooldown("not a date", now), false);
});

// ── Storage path ──
test("Storage path is canopy/<ListingKey>/<MediaKey>.<ext>, sanitised", () => {
  assert.equal(buildStoragePath("CAR312919622", "6a7f0c", "pdf"), "canopy/CAR312919622/6a7f0c.pdf");
  assert.equal(buildStoragePath("../../etc", "a/b", "pdf"), "canopy/______etc/a_b.pdf");
  assert.throws(() => buildStoragePath("", "k", "pdf"));
  assert.throws(() => buildStoragePath("K", "///", "pdf"));
  assert.throws(() => buildStoragePath("K", "k", "p.df"));
});

test("File types: allowlist from header, then extension, then magic bytes", () => {
  assert.deepEqual(resolveFileType("application/pdf; charset=binary", "/x/y", null), { contentType: "application/pdf", ext: "pdf" });
  assert.deepEqual(resolveFileType("image/jpeg", "", null), { contentType: "image/jpeg", ext: "jpg" });
  assert.deepEqual(resolveFileType("application/octet-stream", "/docs/CAR1/u.PDF", null), { contentType: "application/pdf", ext: "pdf" });
  assert.deepEqual(resolveFileType("", "/docs/CAR1/u", new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])), { contentType: "application/pdf", ext: "pdf" });
  assert.deepEqual(resolveFileType(null, "/docs/CAR1/u.docx", null).ext, "docx");
  assert.equal(resolveFileType("text/html", "/docs/a.pdf", null), null, "HTML is never stored, whatever the extension");
  assert.equal(resolveFileType("application/zip", "", null), null);
  assert.equal(resolveFileType("application/octet-stream", "/docs/a.exe", new Uint8Array([0x4d, 0x5a, 0, 0])), null);
  assert.equal(MAX_BYTES, 52428800);
});

// ── URL redaction for logs ──
test("Media URLs are logged as host and path with the token removed", () => {
  const r = redactMediaUrl(MEDIA_URL);
  assert.equal(r, "media.mlsgrid.com/[redacted]/docs/CAR312919622/0b8f6a1e-1111-2222-3333-444455556666.pdf");
  assert.ok(!r.includes("SECRETTOKEN123") && !r.includes("expires"));
  assert.equal(redactMediaUrl("https://media.mlsgrid.com/docs/a.pdf?token=abc&sig=1#x"), "media.mlsgrid.com/docs/a.pdf");
  assert.equal(redactMediaUrl("https://media.mlsgrid.com/token%3Dabc%26expires%3D1/docs/a.pdf"), "media.mlsgrid.com/[redacted]/docs/a.pdf");
  assert.equal(redactMediaUrl("not a url"), "[unparseable url]");
  assert.equal(redactUrlsIn(`error sending request for url (${MEDIA_URL}): timed out`), `error sending request for url (${r}): timed out`);
});

// ── Auth input handling ──
test("Bearer parsing and the anon key turned away by role", () => {
  assert.equal(parseBearer("Bearer abc.def.ghi"), "abc.def.ghi");
  assert.equal(parseBearer("bearer  abc.def.ghi "), "abc.def.ghi");
  assert.equal(parseBearer("Basic abc"), null);
  assert.equal(parseBearer(""), null);
  assert.equal(parseBearer(null), null);
  assert.equal(jwtRole(fakeJwt({ role: "anon", iss: "supabase" })), "anon");
  assert.equal(jwtRole(fakeJwt({ role: "authenticated", sub: "u1" })), "authenticated");
  assert.equal(jwtRole(fakeJwt({ role: "service_role" })), "service_role");
  assert.equal(jwtRole("sb_publishable_abc"), null);
  assert.equal(jwtRole("a.b.c"), null);
});

test("CORS allows the live site and local dev only", () => {
  assert.equal(allowedOrigin("https://coryhelpsyoumove.com"), "https://coryhelpsyoumove.com");
  assert.equal(allowedOrigin("https://www.coryhelpsyoumove.com"), "https://www.coryhelpsyoumove.com");
  assert.equal(allowedOrigin("http://127.0.0.1:8093"), "http://127.0.0.1:8093");
  assert.equal(allowedOrigin("http://localhost:3000"), "http://localhost:3000");
  assert.equal(allowedOrigin("https://coryhelpsyoumove.com.evil.example"), null);
  assert.equal(allowedOrigin("http://coryhelpsyoumove.com"), null);
  assert.equal(allowedOrigin(null), null);
  assert.equal(corsHeaders("https://evil.example")["Access-Control-Allow-Origin"], undefined);
  assert.equal(corsHeaders("https://coryhelpsyoumove.com").Vary, "Origin");
  assert.doesNotMatch(corsHeaders("https://coryhelpsyoumove.com")["Access-Control-Allow-Headers"], /broker/i);
});

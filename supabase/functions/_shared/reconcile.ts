// Pure decision logic for the off-market reconciliation job (mls-reconcile).
//
// WHY THIS EXISTS: navica-sync and mls-sync are incremental. They only learn
// about a status change when the feed hands them a record with a newer
// modification timestamp. A listing that simply stops being returned (pulled
// from IDX, withdrawn without the change reaching our cursor, purged) is never
// seen again, so its row stays `standard_status = 'Active'` forever and keeps
// showing on the public site. That is an MLS Rule 11B violation. 2026-12
// incident: MLS 26047651 was withdrawn but still Active locally since
// 2026-07-08, along with hundreds of other stale CSAR rows.
//
// mls-reconcile compares the set of locally "public" rows against the full set
// of keys each feed currently reports as active, and moves the leftovers to a
// non-public status. This file holds the parts of that which are pure
// functions (diff, status decision, safety guards, restore detection) so they
// can be unit tested by Node (`node --test`, see test/reconcile.test.mjs).
//
// Keep this file free of Deno globals and remote imports, and keep the
// TypeScript to erasable syntax only (no enums, namespaces or parameter
// properties) so Node can strip the types and import it directly.

/** Statuses that make a row publicly visible (RLS, search_listings, home_featured, CMA). */
export const PUBLIC_STATUSES: readonly string[] = ["Active", "Active Under Contract", "Pending"];

/**
 * Statuses that mean "the listing is still live in the MLS". Coming Soon is not
 * public on our site, but a lookup that returns it means the listing exists and
 * is live, so we must not stamp it off market.
 */
export const FEED_LIVE_STATUSES: readonly string[] = [...PUBLIC_STATUSES, "Coming Soon"];

/**
 * Status written when the feed stopped returning a listing and could not tell
 * us why. Deliberately NOT a RESO StandardStatus value: it means "our
 * reconciler hid this", which keeps those rows easy to find, audit and undo,
 * and keeps them out of anything that filters on real RESO statuses (for
 * example CMA comps, which want 'Closed').
 */
export const OFF_MARKET_STATUS = "Off Market";

/**
 * Rows touched this recently are skipped. A brand-new listing can land in our
 * table from the incremental sync after we loaded the feed's key set (or the
 * feed's own replica can lag its sync API by a few minutes), so a fresh row
 * missing from the key set is not evidence of anything yet.
 */
export const RACE_GUARD_MS = 2 * 60 * 60 * 1000;

/** Abort the feed when the feed returns fewer active keys than this share of our candidates. */
export const MIN_FEED_RATIO = 0.5;

/** Abort the feed (unless forced) when more than this share of candidates looks missing. */
export const MAX_MISSING_RATIO = 0.5;

/** A local row that is currently publicly visible for a feed. */
export interface LocalCandidate {
  listing_key: string;
  listing_id: string | null;
  standard_status: string;
  is_winner: boolean | null;
  modification_timestamp: string | null;
  updated_at: string | null;
  full_address?: string | null;
  city?: string | null;
}

export interface StatusMismatch {
  candidate: LocalCandidate;
  feedStatus: string;
}

export interface DiffResult {
  /** Candidates whose key is absent from the feed's active set (race guard applied). */
  missing: LocalCandidate[];
  /** Candidates absent from the feed but too recently updated to judge. */
  raceGuarded: LocalCandidate[];
  /** Candidates present in the feed with a different status. Reported, never written. */
  statusMismatch: StatusMismatch[];
}

export interface MarkPlan {
  candidate: LocalCandidate;
  oldStatus: string;
  newStatus: string;
  /** StandardStatus returned by the per-key lookup, or null when the feed did not return it. */
  feedStatus: string | null;
}

export interface MissingPlan {
  /** Rows to move to a non-public status. */
  toMark: MarkPlan[];
  /** Rows the lookup says are still live. Left untouched; a red flag for the key-set scan. */
  stillActive: MarkPlan[];
}

export interface GuardInput {
  localCount: number;
  feedCount: number;
  missingCount: number;
  force?: boolean;
  lookupStillActive?: number;
}

export interface GuardResult {
  abort: boolean;
  reason: string | null;
  warnings: string[];
}

export interface RestoreCandidate {
  listing_key: string;
  listing_id: string | null;
  newStatus: string;
}

/** True when a status makes a row publicly visible on our site. */
export function isPublicStatus(status: string | null | undefined): boolean {
  return !!status && PUBLIC_STATUSES.includes(status);
}

/** True when a feed status means the listing is still live in the MLS. */
export function isFeedLiveStatus(status: string | null | undefined): boolean {
  return !!status && FEED_LIVE_STATUSES.includes(status);
}

/**
 * Split local candidates into missing / race-guarded / status-mismatch.
 *
 * `feedActive` maps ListingKey -> StandardStatus for every key the feed
 * currently reports as active. `scanStart` is the moment the candidate set was
 * loaded; rows with `updated_at` later than `scanStart - raceGuardMs` are not
 * judged this run. A row with no parsable `updated_at` is judged normally.
 */
export function diffCandidates(
  candidates: LocalCandidate[],
  feedActive: Map<string, string>,
  scanStart: Date,
  raceGuardMs: number = RACE_GUARD_MS,
): DiffResult {
  const cutoff = scanStart.getTime() - raceGuardMs;
  const missing: LocalCandidate[] = [];
  const raceGuarded: LocalCandidate[] = [];
  const statusMismatch: StatusMismatch[] = [];

  for (const c of candidates) {
    const feedStatus = feedActive.get(c.listing_key);
    if (feedStatus !== undefined) {
      if (feedStatus && feedStatus !== c.standard_status) {
        statusMismatch.push({ candidate: c, feedStatus });
      }
      continue;
    }
    const updated = c.updated_at ? Date.parse(c.updated_at) : NaN;
    if (!Number.isNaN(updated) && updated > cutoff) {
      raceGuarded.push(c);
      continue;
    }
    missing.push(c);
  }

  return { missing, raceGuarded, statusMismatch };
}

/**
 * Decide the new status for a row that dropped out of the feed's active set.
 *
 *   - feed says it is live (Active / AUC / Pending / Coming Soon): leave it
 *     alone. The key-set scan missed it, which deserves a look, but the row is
 *     not stale.
 *   - feed returns a real non-live RESO status (Withdrawn, Expired, Canceled,
 *     Closed, Hold, ...): use it, so the row carries the truth.
 *   - feed returns 'Deleted': write 'Off Market'. Deleting rows is the sync's
 *     job (it already deletes on Deleted); this job never deletes.
 *   - feed does not return the key at all (or no lookup was possible): write
 *     'Off Market'.
 *
 * Returns null when the row must not be touched.
 */
export function decideNewStatus(feedStatus: string | null | undefined): string | null {
  const s = typeof feedStatus === "string" ? feedStatus.trim() : "";
  if (!s) return OFF_MARKET_STATUS;
  if (isFeedLiveStatus(s)) return null;
  if (s === "Deleted") return OFF_MARKET_STATUS;
  return s;
}

/**
 * Turn the missing rows plus the per-key lookup into a write plan.
 *
 * `lookup` maps ListingKey -> StandardStatus (or null) for keys the lookup
 * covered. Keys absent from the map are treated as "not returned" (null).
 */
export function planMissing(
  missing: LocalCandidate[],
  lookup: Map<string, string | null>,
): MissingPlan {
  const toMark: MarkPlan[] = [];
  const stillActive: MarkPlan[] = [];
  for (const c of missing) {
    const feedStatus = lookup.has(c.listing_key) ? (lookup.get(c.listing_key) ?? null) : null;
    const newStatus = decideNewStatus(feedStatus);
    if (newStatus === null) {
      stillActive.push({ candidate: c, oldStatus: c.standard_status, newStatus: c.standard_status, feedStatus });
    } else {
      toMark.push({ candidate: c, oldStatus: c.standard_status, newStatus, feedStatus });
    }
  }
  return { toMark, stillActive };
}

/**
 * Safety guards, evaluated before any write.
 *
 *   - Feed returned fewer active keys than half our candidates: that looks
 *     like an outage, an auth problem or a filter the API ignored, not a mass
 *     delisting. Always abort; `force` does not override this one.
 *   - More than half the candidates look missing: abort unless `force`.
 *     The first production run is expected to be large (hundreds of stale CSAR
 *     rows) but well under half.
 *   - Any lookup that says "still active" is a warning only.
 *
 * With zero local candidates nothing can be written, so nothing aborts.
 */
export function evaluateGuards(input: GuardInput): GuardResult {
  const { localCount, feedCount, missingCount } = input;
  const force = input.force === true;
  const warnings: string[] = [];

  if ((input.lookupStillActive || 0) > 0) {
    warnings.push(
      `${input.lookupStillActive} missing key(s) are still live per lookup; the key-set scan missed them (left untouched)`,
    );
  }

  if (localCount > 0 && feedCount < localCount * MIN_FEED_RATIO) {
    return {
      abort: true,
      reason: `feed returned ${feedCount} active keys, under ${MIN_FEED_RATIO * 100}% of ${localCount} local candidates (feed outage or auth trouble?)`,
      warnings,
    };
  }

  if (localCount > 0 && missingCount > localCount * MAX_MISSING_RATIO) {
    if (!force) {
      return {
        abort: true,
        reason: `${missingCount} of ${localCount} local candidates missing from the feed (over ${MAX_MISSING_RATIO * 100}%); pass force:true to apply`,
        warnings,
      };
    }
    warnings.push(`${missingCount} of ${localCount} missing (over ${MAX_MISSING_RATIO * 100}%), applied because force:true`);
  }

  return { abort: false, reason: null, warnings };
}

/**
 * Rows we previously stamped 'Off Market' whose key is back in the feed's
 * active set. They get the feed's current status back. Rows with any other
 * status are ignored: a real RESO status we copied from the feed will be
 * corrected by the incremental sync when the listing changes again.
 */
export function findRestoreCandidates(
  rows: Array<{ listing_key: string; listing_id?: string | null; standard_status: string }>,
  feedActive: Map<string, string>,
): RestoreCandidate[] {
  const out: RestoreCandidate[] = [];
  for (const r of rows) {
    if (r.standard_status !== OFF_MARKET_STATUS) continue;
    const feedStatus = feedActive.get(r.listing_key);
    if (!feedStatus) continue;
    out.push({ listing_key: r.listing_key, listing_id: r.listing_id ?? null, newStatus: feedStatus });
  }
  return out;
}

/**
 * Group mark plans by (old status, new status) so each UPDATE can set
 * `status_before_off_market` to a single value and also re-check the old
 * status in its WHERE clause (so a row the sync changed mid-run is skipped).
 */
export function groupByStatusPair(plans: MarkPlan[]): Array<{ oldStatus: string; newStatus: string; keys: string[] }> {
  const groups = new Map<string, { oldStatus: string; newStatus: string; keys: string[] }>();
  for (const p of plans) {
    const id = `${p.oldStatus}\u0000${p.newStatus}`;
    let g = groups.get(id);
    if (!g) {
      g = { oldStatus: p.oldStatus, newStatus: p.newStatus, keys: [] };
      groups.set(id, g);
    }
    g.keys.push(p.candidate.listing_key);
  }
  return [...groups.values()];
}

/** Count items by a string key. */
export function countBy<T>(items: T[], keyOf: (item: T) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const it of items) {
    const k = keyOf(it);
    out[k] = (out[k] || 0) + 1;
  }
  return out;
}

/** Split an array into chunks of `size`. */
export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

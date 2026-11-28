import { maskCompanyName, maskFolio } from "./mask.js";
import { normalizeName } from "./names.js";
import { normalizeCompanyQuery, type ResultAccess } from "./search.js";

/**
 * Federated search: our own imported IEPF statements plus live external
 * sources, queried server-side and kept in memory only (never written to the
 * database). Every external record carries where and when it came from.
 */
export type SearchSourceId = "local-iepf" | "nseinfo";

export interface SourceStatus {
  source: SearchSourceId;
  /** ok: answered; degraded: failed or timed out (other sources still answer); disabled: not configured. */
  status: "ok" | "degraded" | "disabled";
  tookMs: number;
  count: number;
  /** True when the answer came from the in-memory cache. */
  cached?: boolean;
}

/** One holding from an external source, normalized by its adapter. Server-side only. */
export interface ExternalHolding {
  holderName: string;
  companyName: string;
  /** Folio number, or DP ID + client ID for demat holdings. */
  folioOrClientId: string | null;
  isin: string | null;
  state: string | null;
  city: string | null;
  shares: number | null;
  amountPaise: number | null;
  financialYear: string | null;
  /** The source's own record id, when it gives one. */
  sourceRecordId: string | null;
}

export interface Provenance {
  source: SearchSourceId;
  /** When the source answered (the original fetch, also for cached answers). */
  fetchedAt: string;
  cached: boolean;
}

/** An external holding as shown to one viewer: masked by the same tiers as our own records. */
export interface FederatedRecord {
  id: string;
  access: ResultAccess;
  holderName: string;
  /** Masked for the public. */
  companyName: string;
  /** Masked unless the viewer is staff; null when the source gives none. */
  folioOrClientId: string | null;
  state: string | null;
  city: string | null;
  /** Null for the public, and when the source gives none. */
  shares: number | null;
  amountPaise: number | null;
  financialYear: string | null;
  matchClass: "exact" | "partial" | "variant";
  provenance: Provenance;
}

const bare = (s: string | null | undefined) => (s ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");

/** (company, folio or client id, holder): the same holding, whichever source lists it. */
export function holdingKey(company: string, folio: string | null, holder: string): string {
  return `${normalizeCompanyQuery(company)}|${bare(folio)}|${normalizeName(holder)}`;
}

/**
 * How a holder name answers the typed name parts:
 *   exact    every part matches a whole word, and at least two parts were typed
 *   partial  every typed part matches a whole word
 *   variant  otherwise (the source matched on its own fuzzy rules)
 */
export function holderMatchClass(
  holder: string,
  parts: string[],
): FederatedRecord["matchClass"] {
  const words = new Set(normalizeName(holder).split(" "));
  const typed = parts.map(normalizeName).flatMap((p) => p.split(" ")).filter(Boolean);
  if (!typed.length || !typed.every((t) => words.has(t))) return "variant";
  return typed.length >= 2 ? "exact" : "partial";
}

const CLASS_RANK = { exact: 0, partial: 1, variant: 2 } as const;

/** Exact matches first, then partial, then variants; the order within a class is kept. */
export function rankByMatchClass<T extends { matchClass: keyof typeof CLASS_RANK }>(
  rows: readonly T[],
): T[] {
  return rows
    .map((r, i) => ({ r, i }))
    .sort((a, b) => CLASS_RANK[a.r.matchClass] - CLASS_RANK[b.r.matchClass] || a.i - b.i)
    .map((x) => x.r);
}

/**
 * Drops external holdings already listed by our own records (`known` keys)
 * or earlier in the same answer. Our own rows are never dropped: two
 * statement lines for different years of one folio are different events.
 */
export function dedupeExternal(
  holdings: readonly ExternalHolding[],
  known: ReadonlySet<string>,
): ExternalHolding[] {
  const seen = new Set(known);
  const out: ExternalHolding[] = [];
  for (const h of holdings) {
    const key = holdingKey(h.companyName, h.folioOrClientId, h.holderName);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(h);
  }
  return out;
}

/** What one viewer may see of an external holding. */
export function presentExternal(
  h: ExternalHolding,
  access: ResultAccess,
  provenance: Provenance,
  parts: string[],
  id: string,
): FederatedRecord {
  const open = access !== "public";
  return {
    id,
    access,
    holderName: h.holderName,
    companyName: open ? h.companyName : maskCompanyName(h.companyName),
    folioOrClientId:
      h.folioOrClientId === null
        ? null
        : access === "staff"
          ? h.folioOrClientId
          : maskFolio(h.folioOrClientId),
    state: h.state,
    city: h.city,
    shares: open ? h.shares : null,
    amountPaise: open ? h.amountPaise : null,
    financialYear: h.financialYear,
    matchClass: holderMatchClass(h.holderName, parts),
    provenance,
  };
}

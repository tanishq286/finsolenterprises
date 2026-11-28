import type { ExternalHolding } from "@finsol/shared";
import { z } from "zod";

/**
 * Turns an nseinfo.me search answer into ExternalHolding rows.
 *
 * The API's documentation is not in hand yet, so this reads the shapes such
 * APIs commonly use: a JSON array, or an object holding the array under one
 * of ENVELOPE_KEYS. Each field is taken from the first of its candidate keys
 * present on the record. When the docs arrive, trim FIELD_KEYS to the real
 * names; nothing else needs to change. Records without a holder or company
 * name are dropped and counted, never guessed at.
 */
export const ENVELOPE_KEYS = ["results", "data", "records", "items"] as const;

export const FIELD_KEYS = {
  holderName: ["holderName", "holder_name", "investorName", "investor_name", "shareholderName", "shareholder_name", "name"],
  companyName: ["companyName", "company_name", "company", "issuerName", "issuer"],
  folioOrClientId: ["folioNumber", "folio_number", "folioNo", "folio_no", "folio", "clientId", "client_id", "dpIdClientId"],
  isin: ["isin", "ISIN"],
  state: ["state"],
  city: ["city"],
  shares: ["shares", "noOfShares", "no_of_shares", "shareCount", "quantity"],
  /** Rupees; converted to paise. */
  amountRupees: ["amount", "amountRupees", "amount_rupees", "unclaimedAmount", "dividendAmount"],
  financialYear: ["financialYear", "financial_year", "fy"],
  sourceRecordId: ["id", "recordId", "record_id"],
} as const;

const recordSchema = z.record(z.string(), z.unknown());
const answerSchema = z.union([
  z.array(z.unknown()),
  z.looseObject({}).transform((o, ctx) => {
    for (const k of ENVELOPE_KEYS) if (Array.isArray(o[k])) return o[k] as unknown[];
    ctx.addIssue({ code: "custom", message: "no result array" });
    return z.NEVER;
  }),
]);

const MAX_TEXT = 200;

function pick(r: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const k of keys) if (r[k] !== undefined && r[k] !== null && r[k] !== "") return r[k];
  return undefined;
}

function text(v: unknown): string | null {
  if (typeof v !== "string" && typeof v !== "number") return null;
  const s = String(v).replace(/\s+/g, " ").trim();
  return s && s.length <= MAX_TEXT ? s : null;
}

/** A non-negative number, from a number or a string such as "1,250.50". */
function amount(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v.replace(/[,\s₹]/g, "")) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export interface AdaptedAnswer {
  holdings: ExternalHolding[];
  /** Records that lacked a holder or company name, or were not objects. */
  dropped: number;
}

/** Throws when the answer has no recognisable result array (the source counts as degraded). */
export function adaptNseInfoAnswer(body: unknown): AdaptedAnswer {
  const answer = answerSchema.safeParse(body);
  if (!answer.success) throw new Error("answer has no result array");
  const rows = answer.data;
  const holdings: ExternalHolding[] = [];
  let dropped = 0;
  for (const raw of rows) {
    const parsed = recordSchema.safeParse(raw);
    if (!parsed.success) {
      dropped++;
      continue;
    }
    const r = parsed.data;
    const holderName = text(pick(r, FIELD_KEYS.holderName));
    const companyName = text(pick(r, FIELD_KEYS.companyName));
    if (!holderName || !companyName) {
      dropped++;
      continue;
    }
    const isin = text(pick(r, FIELD_KEYS.isin))?.toUpperCase() ?? null;
    const shares = amount(pick(r, FIELD_KEYS.shares));
    const rupees = amount(pick(r, FIELD_KEYS.amountRupees));
    holdings.push({
      holderName,
      companyName,
      folioOrClientId: text(pick(r, FIELD_KEYS.folioOrClientId)),
      isin: isin && /^IN[A-Z0-9]{10}$/.test(isin) ? isin : null,
      state: text(pick(r, FIELD_KEYS.state)),
      city: text(pick(r, FIELD_KEYS.city)),
      shares: shares !== null && Number.isInteger(shares) ? shares : null,
      amountPaise: rupees !== null ? Math.round(rupees * 100) : null,
      financialYear: text(pick(r, FIELD_KEYS.financialYear)),
      sourceRecordId: text(pick(r, FIELD_KEYS.sourceRecordId)),
    });
  }
  return { holdings, dropped };
}

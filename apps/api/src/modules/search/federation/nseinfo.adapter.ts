import type { ExternalHolding } from "@finsol/shared";
import { z } from "zod";

/**
 * Turns an nseinfo.me `GET /v1/search` answer into ExternalHolding rows.
 *
 *   { "query", "limit", "offset", "count",
 *     "results": [{ "id", "first_name", "middle_name", "last_name",
 *                   "father_husband_name", "recovery_values", "address",
 *                   "country", "state", "city" }] }
 *
 * nseinfo lists holders, not holdings: no company, folio, shares or year, so
 * those stay null and are never guessed at. Records with no name part are
 * dropped and counted.
 */
const answerSchema = z.looseObject({ results: z.array(z.unknown()) });
const recordSchema = z.record(z.string(), z.unknown());

const MAX_TEXT = 200;

function text(v: unknown): string | null {
  if (typeof v !== "string" && typeof v !== "number") return null;
  const s = String(v).replace(/\s+/g, " ").trim();
  return s && s.length <= MAX_TEXT ? s : null;
}

/** A non-negative number, from a number or a string such as "1,250.50". */
function amount(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v.replace(/[,\s₹]/g, "")) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** The source's integer record id, as text. */
function recordId(v: unknown): string | null {
  const s = text(v);
  return s && /^\d{1,18}$/.test(s) ? s : null;
}

export interface AdaptedAnswer {
  holdings: ExternalHolding[];
  /** Records with no name part, or that were not objects. */
  dropped: number;
}

/** Throws when the answer has no result array (the source counts as degraded). */
export function adaptNseInfoAnswer(body: unknown): AdaptedAnswer {
  const answer = answerSchema.safeParse(body);
  if (!answer.success) throw new Error("answer has no result array");
  const holdings: ExternalHolding[] = [];
  let dropped = 0;
  for (const raw of answer.data.results) {
    const parsed = recordSchema.safeParse(raw);
    if (!parsed.success) {
      dropped++;
      continue;
    }
    const r = parsed.data;
    const holderName = text(
      [r.first_name, r.middle_name, r.last_name].map(text).filter(Boolean).join(" "),
    );
    if (!holderName) {
      dropped++;
      continue;
    }
    // recovery_values is read as rupees.
    const rupees = amount(r.recovery_values);
    holdings.push({
      holderName,
      fatherOrHusbandName: text(r.father_husband_name),
      companyName: null,
      folioOrClientId: null,
      isin: null,
      state: text(r.state),
      city: text(r.city),
      country: text(r.country),
      address: text(r.address),
      shares: null,
      amountPaise: rupees !== null ? Math.round(rupees * 100) : null,
      financialYear: null,
      sourceRecordId: recordId(r.id),
    });
  }
  return { holdings, dropped };
}

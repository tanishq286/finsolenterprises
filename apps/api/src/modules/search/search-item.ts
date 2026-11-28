import { decryptField, type FieldKeys, type Prisma } from "@finsol/db";
import {
  countsShareValue,
  holdingValuePaise,
  maskCompanyName,
  maskPincode,
  STAFF_ROLES,
  type ResultAccess,
  type SearchResponse,
  type SearchResultItem,
} from "@finsol/shared";

import type { SessionClaims } from "../../common/auth/tokens.service.js";
import { num } from "../../common/serialize.js";
import type { SearchHit } from "./search-engine.js";
import type { ResultRow } from "./search-results.js";

type FolioWithCompany = Prisma.UnclaimedFolioGetPayload<{ include: { company: true } }>;

/** Masked company names, computed once per company rather than once per row. */
const maskedNames = new Map<string, string>();
function maskedCompany(name: string): string {
  let m = maskedNames.get(name);
  if (m === undefined) {
    if (maskedNames.size > 20_000) maskedNames.clear();
    m = maskCompanyName(name);
    maskedNames.set(name, m);
  }
  return m;
}

/** The tier comes only from the verified session token, never from the request. */
export function accessOf(user: SessionClaims | null): ResultAccess {
  if (!user) return "public";
  return (STAFF_ROLES as readonly string[]).includes(user.role) ? "staff" : "member";
}

export function estimateValuePaise(f: FolioWithCompany): number {
  return (
    (countsShareValue({
      custodyStatus: f.custodyStatus,
      investmentType: f.investmentType,
      shares: f.postActionShares,
    })
      ? holdingValuePaise(f.postActionShares, num(f.company.currentMarketPrice))
      : 0) + Math.round(num(f.unclaimedDividendAmount) * 100)
  );
}

/** One result row as this viewer may see it. */
export function toSearchItem(
  f: ResultRow,
  hit: SearchHit,
  access: ResultAccess,
  released: Set<string>,
  matchedHolder: "primary" | "joint",
  mode: SearchResponse["mode"],
  keys: FieldKeys,
): SearchResultItem {
  const open = access !== "public";
  const folioReleased = access === "staff" || released.has(f.id);
  const dividendPaise = Math.round(f.dividend_rupees * 100);
  // A statement that lists only an amount states no share count: unknown, not zero.
  const sharesStated = f.original_shares > 0;
  // Only shares with the IEPF, due for transfer or in suspense are unclaimed;
  // the shares behind an unclaimed dividend still belong to the holder.
  const shareValue = countsShareValue({
    custodyStatus: f.custody_status,
    investmentType: f.investment_type,
    shares: f.post_action_shares,
  });
  return {
    id: f.id,
    access,
    investorFullName: f.investor_full_name,
    fatherOrSpouseName: f.father_or_spouse_name,
    city: f.city,
    pincodeMasked: maskPincode(f.pincode),
    investorClusterId: f.investor_cluster_id,
    state: f.state,
    custodyStatus: f.custody_status,
    companyName: open ? f.company_name : maskedCompany(f.company_name),
    companySlug: open ? f.company_slug : null,
    // Ciphertext is decrypted only for a row this viewer may see.
    folioNumber: folioReleased ? decryptField(f.folio_number, keys) : f.folio_number_masked,
    folioReleased,
    postActionShares: open && sharesStated ? f.post_action_shares : null,
    sharesStated,
    recordKind: shareValue ? "SHARES" : "UNCLAIMED_AMOUNT",
    estimatedTotalValuePaise:
      open && shareValue && f.price_rupees !== null
        ? holdingValuePaise(f.post_action_shares, f.price_rupees) + dividendPaise
        : null,
    sharePricePaise: open && f.price_rupees !== null ? Math.round(f.price_rupees * 100) : null,
    priceUpdatedAt: open && f.price_updated_at ? f.price_updated_at.toISOString() : null,
    unclaimedDividendPaise: open ? dividendPaise : null,
    eventDate: f.event_date,
    investmentType: f.investment_type,
    transferFinancialYear: f.transfer_financial_year,
    matchedHolder,
    matchScore: hit.score,
    matchedBy: hit.matchedBy,
    matchClass: hit.matchedBy !== "exact" ? "variant" : mode === "FULL" ? "exact" : "partial",
    source:
      f.source_published_at || f.source_retrieved_at
        ? {
            publishedAt: f.source_published_at?.toISOString() ?? null,
            retrievedAt: f.source_retrieved_at?.toISOString() ?? null,
          }
        : null,
  };
}

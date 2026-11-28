import type { CustodyStatus, FolioState } from "@finsol/shared";

/**
 * The columns a search result needs and the prepared statements that fetch
 * them on the search pool. A statement's text is fixed per name: change the
 * text and the name's version together (pooled connections keep the old plan).
 * Every statement here is also prepared at start-up by PrewarmService.
 */
export const RESULT_LIMIT = 50;

/** Exactly the columns a search result needs, one row per matched folio. */
export interface ResultRow {
  id: string;
  state: FolioState;
  investor_full_name: string;
  father_or_spouse_name: string | null;
  city: string | null;
  pincode: string | null;
  investor_cluster_id: string;
  custody_status: CustodyStatus;
  folio_number: string;
  folio_number_masked: string;
  post_action_shares: number;
  original_shares: number;
  dividend_rupees: number;
  source_published_at: Date | null;
  source_retrieved_at: Date | null;
  event_date: string | null;
  investment_type: string | null;
  transfer_financial_year: string | null;
  company_name: string;
  company_slug: string;
  price_rupees: number | null;
  price_updated_at: Date | null;
}

const RESULT_COLUMNS = `
  f.id, f.state::text AS state, f.investor_full_name, f.father_or_spouse_name, f.city, f.pincode,
  f.investor_cluster_id, f.custody_status::text AS custody_status, f.folio_number,
  f.folio_number_masked, f.post_action_shares, f.original_shares,
  f.unclaimed_dividend_amount::float8 AS dividend_rupees,
  to_char(f.event_date, 'YYYY-MM-DD') AS event_date, f.investment_type, f.transfer_financial_year,
  c.name AS company_name, c.slug AS company_slug,
  c.current_market_price::float8 AS price_rupees, c.price_updated_at,
  d.published_at AS source_published_at, d.retrieved_at AS source_retrieved_at
FROM unclaimed_folios f JOIN companies c ON c.id = f.company_id
LEFT JOIN source_documents d ON d.id = f.source_document_id`;
/** Quarantined and withdrawn records are never returned: they wait for, or failed, review. */
const PUBLISHED = `f.review_status = 'PUBLISHED'`;

/** Pruned to the matched states at run time; Meilisearch hits carry no state. */
export const RESULTS_BY_STATE = {
  name: "search_results_by_state_v2",
  text: `SELECT ${RESULT_COLUMNS} WHERE f.state = ANY($2::"IndianState"[]) AND f.id = ANY($1::uuid[]) AND ${PUBLISHED}`,
};
export const RESULTS_BY_ID = {
  name: "search_results_by_id_v2",
  text: `SELECT ${RESULT_COLUMNS} WHERE f.id = ANY($1::uuid[]) AND ${PUBLISHED}`,
};
/**
 * Exact company + folio: served by the leftmost prefix of each partition's
 * unique (company_id, folio_number_hash, investor_full_name, state) index.
 */
export const RESULTS_BY_FOLIO = {
  name: "search_results_by_folio_v1",
  text: `SELECT ${RESULT_COLUMNS} WHERE f.company_id = ANY($1::uuid[]) AND f.folio_number_hash = ANY($2::text[]) AND ${PUBLISHED} LIMIT ${RESULT_LIMIT}`,
};
export const RESULTS_BY_FOLIO_IN_STATE = {
  name: "search_results_by_folio_state_v1",
  text: `SELECT ${RESULT_COLUMNS} WHERE f.state = $3::"IndianState" AND f.company_id = ANY($1::uuid[]) AND f.folio_number_hash = ANY($2::text[]) AND ${PUBLISHED} LIMIT ${RESULT_LIMIT}`,
};

/**
 * Name search inside chosen companies: every typed name part ($2, uppercase
 * letters only) must be a whole word of the holder's name, wherever it sits.
 * This finds "MANAN SHARMA" for "Manan" even when a filing put the whole name
 * in one column. Reads one company's rows through the same company_id index
 * prefix as the folio lookup, so it never scans other companies.
 * $3 is an optional custody status.
 */
const TOKENS_MATCH = `f.company_id = ANY($1::uuid[]) AND ${PUBLISHED}
  AND ($3::text IS NULL OR f.custody_status::text = $3::text)
  AND NOT EXISTS (SELECT 1 FROM unnest($2::text[]) t WHERE f.investor_full_name !~* ('\\m' || t || '\\M'))`;
export const RESULTS_BY_COMPANY_TOKENS = {
  name: "search_results_by_company_tokens_v1",
  text: `SELECT ${RESULT_COLUMNS} WHERE ${TOKENS_MATCH} ORDER BY f.investor_full_name, f.id LIMIT ${RESULT_LIMIT + 1}`,
};
/** The same, in one state's partition and the UNKNOWN partition ($4). */
export const RESULTS_BY_COMPANY_TOKENS_IN_STATE = {
  name: "search_results_by_company_tokens_state_v1",
  text: `SELECT ${RESULT_COLUMNS} WHERE f.state = ANY($4::"IndianState"[]) AND ${TOKENS_MATCH} ORDER BY f.investor_full_name, f.id LIMIT ${RESULT_LIMIT + 1}`,
};

/** Every statement above with harmless values, for preparing on each pooled connection. */
export const WARM_STATEMENTS: { name: string; text: string; values: unknown[] }[] = [
  { ...RESULTS_BY_STATE, values: [[], ["MAHARASHTRA"]] },
  { ...RESULTS_BY_ID, values: [[]] },
  { ...RESULTS_BY_FOLIO, values: [[], []] },
  { ...RESULTS_BY_FOLIO_IN_STATE, values: [[], [], "MAHARASHTRA"] },
  { ...RESULTS_BY_COMPANY_TOKENS, values: [[], ["WARMUP"], null] },
  { ...RESULTS_BY_COMPANY_TOKENS_IN_STATE, values: [[], ["WARMUP"], null, ["MAHARASHTRA", "UNKNOWN"]] },
];

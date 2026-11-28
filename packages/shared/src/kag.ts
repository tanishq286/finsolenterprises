/**
 * Knowledge graph of company entities (KAG): the names people actually type
 * for a company, keyed by ISIN. Merged into the company index the search
 * uses, so "JK laxmi" finds JK Lakshmi Cement Limited. Bump KAG_VERSION on
 * every change: cached briefs are keyed by it.
 *
 * Only real, verifiable identifiers belong here (ISIN from the depositories,
 * NSE/BSE symbols from the exchanges). Never contacts or filing routes.
 */
export const KAG_VERSION = "2026-11-28.1";

export interface KagEntity {
  isin: string;
  legalName: string;
  /** Other names for the company, as people type them. */
  aliases: string[];
  /** Exchange symbols and short codes. */
  codes: string[];
}

export const KAG_ENTITIES: readonly KagEntity[] = [
  {
    isin: "INE786A01032",
    legalName: "JK Lakshmi Cement Limited",
    aliases: ["JK Lakshmi", "J.K. Lakshmi Cement", "JK Laxmi Cement", "JK Lakshmi Cement"],
    codes: ["JKLAKSHMI", "JKLC"],
  },
];

const byIsin = new Map(KAG_ENTITIES.map((e) => [e.isin, e]));

/** The KAG entity for any of a company's ISINs, current or legacy. */
export function kagEntityFor(isins: readonly (string | null | undefined)[]): KagEntity | null {
  for (const isin of isins) {
    const e = isin ? byIsin.get(isin.toUpperCase()) : undefined;
    if (e) return e;
  }
  return null;
}

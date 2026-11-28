import { Injectable } from "@nestjs/common";
import { kagEntityFor, normalizeCompanyQuery } from "@finsol/shared";

import { PrismaService } from "../../common/prisma.service.js";

/** Shorter queries would match most company names. */
export const MIN_COMPANY_QUERY = 3;
const MAX_COMPANY_MATCHES = 5;
const INDEX_TTL_MS = 10 * 60_000;

export interface CompanyMatch {
  id: string;
  slug: string;
  name: string;
}

interface Entry extends CompanyMatch {
  /** Normalized names and aliases (register and KAG), matched by prefix or substring. */
  names: string[];
  /** Normalized slug, NSE ticker, ISINs and KAG codes, matched exactly. */
  codes: string[];
}

/** 0: a name or code exactly; 1: the start of a name; 2: anywhere in a name. */
export function companyRank(e: Pick<Entry, "names" | "codes">, q: string): number | null {
  if (e.codes.includes(q) || e.names.includes(q)) return 0;
  if (e.names.some((n) => n.startsWith(q))) return 1;
  if (e.names.some((n) => n.includes(q))) return 2;
  return null;
}

/**
 * Finds the companies a typed name means ("JK laxmi" is JK Lakshmi Cement
 * Limited), from our company table, the source register's aliases and the
 * KAG alias map. Read-only; the index is cached briefly per instance.
 */
@Injectable()
export class CompanyMatcherService {
  constructor(private readonly prisma: PrismaService) {}

  private cache: { at: number; value: Entry[] } | null = null;

  private async index(): Promise<Entry[]> {
    if (this.cache && Date.now() - this.cache.at < INDEX_TTL_MS) return this.cache.value;
    const db = this.prisma.client;
    const [companies, registers] = await Promise.all([
      db.company.findMany({
        select: { id: true, name: true, slug: true, tickerNse: true, isin: true, legacyIsins: true },
      }),
      db.sourceRegister.findMany({
        where: { companyId: { not: null } },
        select: { companyId: true, name: true, aliases: true },
      }),
    ]);
    const value = companies.map((c) => {
      const kag = kagEntityFor([c.isin, ...c.legacyIsins]);
      const extra = registers.filter((r) => r.companyId === c.id);
      const names = [
        c.name,
        ...extra.flatMap((r) => [r.name, ...r.aliases]),
        ...(kag ? [kag.legalName, ...kag.aliases] : []),
      ]
        .map(normalizeCompanyQuery)
        .filter(Boolean);
      const codes = [c.slug.replace(/-/g, " "), c.tickerNse, c.isin, ...c.legacyIsins, ...(kag?.codes ?? [])]
        .filter((x): x is string => !!x)
        .map(normalizeCompanyQuery);
      return { id: c.id, slug: c.slug, name: c.name, names: [...new Set(names)], codes };
    });
    this.cache = { at: Date.now(), value };
    return value;
  }

  /** Up to five companies for a normalized query, closest first. */
  async match(companyQuery: string): Promise<CompanyMatch[]> {
    if (companyQuery.length < MIN_COMPANY_QUERY) return [];
    const ranked: { e: Entry; rank: number }[] = [];
    for (const e of await this.index()) {
      const rank = companyRank(e, companyQuery);
      if (rank !== null) ranked.push({ e, rank });
    }
    return ranked
      .sort((a, b) => a.rank - b.rank || a.e.name.localeCompare(b.e.name))
      .slice(0, MAX_COMPANY_MATCHES)
      .map(({ e }) => ({ id: e.id, slug: e.slug, name: e.name }));
  }
}

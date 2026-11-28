import { BadRequestException, HttpException, HttpStatus, Inject, Injectable } from "@nestjs/common";
import { blindIndex, decryptField } from "@finsol/db";
import type pg from "pg";
import {
  ALL_INDIA,
  folioVariants,
  holdingKey,
  normalizeCompanyQuery,
  expandSingleWord,
  rankByMatchClass,
  resolveSearch,
  VALUATION_BASIS,
  type FolioSearchInput,
  type FolioSearchResponse,
  type ResolvedSearch,
  type SearchCoverage,
  type SearchInput,
  type SearchResponse,
} from "@finsol/shared";

import { ENV, type Env } from "../../config/env.js";
import { AuditService } from "../../common/audit.service.js";
import { PrismaService } from "../../common/prisma.service.js";
import type { SessionClaims } from "../../common/auth/tokens.service.js";
import { LiveMcaSyncService } from "./live-mca-sync.service.js";
import { SearchDemandService } from "./search-demand.service.js";
import { SEARCH_ENGINE, SEARCH_POOL } from "./search.tokens.js";
import type { SearchEngine, SearchHit } from "./search-engine.js";
import { CompanyMatcherService, MIN_COMPANY_QUERY } from "./company-matcher.service.js";
import { accessOf, toSearchItem } from "./search-item.js";
import {
  RESULT_LIMIT,
  RESULTS_BY_COMPANY_TOKENS,
  RESULTS_BY_COMPANY_TOKENS_IN_STATE,
  RESULTS_BY_FOLIO,
  RESULTS_BY_FOLIO_IN_STATE,
  RESULTS_BY_ID,
  RESULTS_BY_STATE,
  type ResultRow,
} from "./search-results.js";

const COVERAGE_TTL_MS = 10 * 60_000;

/** The distinct words of a resolved name, uppercase letters only (safe inside a regex). */
function nameTokens(r: ResolvedSearch): string[] {
  return [...new Set([r.first, r.middle, r.last].join(" ").split(/\s+/).filter(Boolean))];
}

/** What a viewer may search with: who they are and where the request came from. */
type Viewer = { user?: SessionClaims | null; ip?: string | null };

@Injectable()
export class SearchService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly live: LiveMcaSyncService,
    private readonly audit: AuditService,
    @Inject(SEARCH_ENGINE) private readonly engine: SearchEngine,
    @Inject(SEARCH_POOL) private readonly pool: pg.Pool,
    @Inject(ENV) private readonly env: Env,
    private readonly demand: SearchDemandService,
    private readonly companies: CompanyMatcherService,
  ) {}

  private coverageCache: { at: number; value: SearchCoverage } | null = null;

  /** What the search covers, cached briefly per instance. Aggregates only. */
  async coverage(): Promise<SearchCoverage> {
    if (this.coverageCache && Date.now() - this.coverageCache.at < COVERAGE_TTL_MS)
      return this.coverageCache.value;
    const db = this.prisma.client;
    const [perCompany, profiles, equities, sources, years] = await Promise.all([
      db.$queryRaw<{ name: string; records: bigint }[]>`
        SELECT c.name, count(*) AS records FROM unclaimed_folios f
          JOIN companies c ON c.id = f.company_id
         WHERE f.review_status = 'PUBLISHED'
         GROUP BY c.name ORDER BY count(*) DESC`,
      db.company.count(),
      db.listedEquity.count(),
      db.sourceDocument.aggregate({
        where: { status: "IMPORTED" },
        _max: { publishedAt: true, retrievedAt: true },
      }),
      db.$queryRaw<{ oldest: number | null; newest: number | null }[]>`
        SELECT min(extract(year FROM event_date))::int AS oldest,
               max(extract(year FROM event_date))::int AS newest
          FROM unclaimed_folios WHERE review_status = 'PUBLISHED'`,
    ]);
    const companiesWithRecords = perCompany.map((c) => ({
      name: c.name,
      records: Number(c.records),
    }));
    const value: SearchCoverage = {
      holderRecords: companiesWithRecords.reduce((a, c) => a + c.records, 0),
      companiesWithRecords,
      companiesWithRecordsCount: companiesWithRecords.length,
      companyProfiles: profiles,
      listedEquities: equities,
      latestSourcePublishedAt: sources._max.publishedAt?.toISOString() ?? null,
      latestSourceRetrievedAt: sources._max.retrievedAt?.toISOString() ?? null,
      oldestRecordYear: years[0]?.oldest ?? null,
      newestRecordYear: years[0]?.newest ?? null,
    };
    this.coverageCache = { at: Date.now(), value };
    return value;
  }

  /** Folio ids released to this person: by an analyst, or by a signed mandate. */
  private async releasedFor(userId: string): Promise<Set<string>> {
    const user = await this.prisma.client.user.findUnique({
      where: { id: userId },
      select: { phone: true },
    });
    if (!user) return new Set();
    const [leads, cases] = await Promise.all([
      this.prisma.client.leadInquiry.findMany({
        where: { phone: user.phone },
        select: { releasedFolioIds: true },
      }),
      // Released on a case: by an analyst, or by signing the Digital Mandate.
      this.prisma.client.recoveryCase.findMany({
        where: { clientUserId: userId, folioReleasedAt: { not: null }, folioId: { not: null } },
        select: { folioId: true },
      }),
    ]);
    return new Set([...leads.flatMap((l) => l.releasedFolioIds), ...cases.map((c) => c.folioId!)]);
  }

  /**
   * The 3-Minute Check. Everyone sees who matched and where; signed-in
   * members also see the company, shares and value; folio numbers stay
   * masked until an analyst releases them. Staff see everything.
   */
  async search(input: SearchInput, viewer: Viewer): Promise<SearchResponse> {
    return (await this.searchLocal(input, viewer)).response;
  }

  /**
   * The search over our own records, plus the key of every holding it
   * returned (company, folio, holder), so a federated source's copies of
   * the same holdings can be dropped. The keys never leave the server.
   *
   * With a company ("JK laxmi"), the search is limited to the companies that
   * name means, and every typed name part found as a whole word of a
   * holder's name in those companies is listed first, wherever the filing
   * put it.
   */
  async searchLocal(
    input: SearchInput,
    viewer: Viewer,
  ): Promise<{ response: SearchResponse; keys: Set<string>; parts: string[] }> {
    const started = performance.now();
    const q = resolveSearch(input);
    if (!q) throw new BadRequestException("Enter the investor's name.");
    const companyQuery = input.company ? normalizeCompanyQuery(input.company) : "";
    if (input.company && companyQuery.length < MIN_COMPANY_QUERY)
      throw new BadRequestException("Enter at least three letters of the company name.");
    const joint = input.jointHolderName
      ? resolveSearch({ fullName: input.jointHolderName, state: input.state })
      : null;
    const user = viewer.user ?? null;
    const access = accessOf(user);
    if (access === "member") await this.enforceMemberLimit(user!);
    const companies = companyQuery ? await this.companies.match(companyQuery) : [];
    const companyIds = companies.map((c) => c.id);
    const companySlugs = new Set(companies.map((c) => c.slug));
    // A company we hold no records for does not empty the answer: it is said so, unscoped.
    const scoped = companyIds.length > 0;

    // Whole-word name matches inside the chosen companies; needs one part of two letters or more.
    const byTokens = async (r: ResolvedSearch | null): Promise<ResultRow[]> => {
      const tokens = r ? nameTokens(r) : [];
      if (!companyIds.length || !tokens.some((t) => t.length >= 2)) return [];
      const custody = q.custodyStatus ?? null;
      const { rows } = await this.pool.query<ResultRow>(
        q.state === ALL_INDIA
          ? { ...RESULTS_BY_COMPANY_TOKENS, values: [companyIds, tokens, custody] }
          : {
              ...RESULTS_BY_COMPANY_TOKENS_IN_STATE,
              values: [companyIds, tokens, custody, [q.state, "UNKNOWN"]],
            },
      );
      return rows;
    };

    // One more than the limit, to know whether the list was cut short. A single
    // typed word is searched as surname, first and middle name.
    const searchAll = async (r: typeof q) => {
      const lists = await Promise.all(
        expandSingleWord(r).map((x) => this.engine.search(x, RESULT_LIMIT + 1)),
      );
      const best = new Map<string, SearchHit>();
      for (const h of lists.flat()) {
        const seen = best.get(h.id);
        if (!seen || h.score > seen.score) best.set(h.id, h);
      }
      return [...best.values()].sort((a, b) => b.score - a.score);
    };
    const [primaryHits, jointHits, primaryTokens, jointTokens, coverage] = await Promise.all([
      searchAll(q),
      joint ? searchAll(joint) : Promise.resolve([]),
      byTokens(q),
      byTokens(joint),
      this.coverage(),
    ]);
    const exact = (f: ResultRow): SearchHit => ({ id: f.id, state: f.state, score: 1, matchedBy: "exact" });
    const hits = new Map<string, { hit: SearchHit; holder: "primary" | "joint" }>();
    for (const f of primaryTokens) hits.set(f.id, { hit: exact(f), holder: "primary" });
    for (const f of jointTokens) if (!hits.has(f.id)) hits.set(f.id, { hit: exact(f), holder: "joint" });
    for (const h of primaryHits) if (!hits.has(h.id)) hits.set(h.id, { hit: h, holder: "primary" });
    for (const h of jointHits) if (!hits.has(h.id)) hits.set(h.id, { hit: h, holder: "joint" });

    const byId = new Map([...primaryTokens, ...jointTokens].map((f) => [f.id, f]));
    const matched = [...hits.values()].map((h) => h.hit).filter((h) => !byId.has(h.id));
    const ids = matched.map((h) => h.id);
    const states = [...new Set(matched.map((h) => h.state))];
    const folios = ids.length
      ? (
          await this.pool.query<ResultRow>(
            states.every(Boolean)
              ? { ...RESULTS_BY_STATE, values: [ids, states] }
              : { ...RESULTS_BY_ID, values: [ids] },
          )
        ).rows
      : [];
    for (const f of folios)
      // With a company given, the engine's matches count only inside that company.
      if (!scoped || companySlugs.has(f.company_slug)) byId.set(f.id, f);
    const released = access === "member" ? await this.releasedFor(user!.sub) : new Set<string>();
    const shown = [...hits.values()].flatMap(({ hit, holder }) => {
      const f = byId.get(hit.id);
      return f ? [{ f, item: toSearchItem(f, hit, access, released, holder, q.mode, this.prisma.fieldKeys) }] : [];
    });
    const ranked = rankByMatchClass(shown.map((s) => ({ ...s, matchClass: s.item.matchClass })));
    const truncated =
      ranked.length > RESULT_LIMIT ||
      primaryTokens.length > RESULT_LIMIT ||
      jointTokens.length > RESULT_LIMIT ||
      // Without a company the engine's lists are the whole answer; with one they are filtered.
      (!scoped && (primaryHits.length > RESULT_LIMIT || jointHits.length > RESULT_LIMIT));
    const kept = ranked.slice(0, RESULT_LIMIT);
    const results = kept.map((s) => s.item);
    const keys = new Set(
      kept.map(({ f }) =>
        holdingKey(f.company_name, decryptField(f.folio_number, this.prisma.fieldKeys), f.investor_full_name),
      ),
    );
    if (results.length === 0)
      await this.demand.record({
        mode: "name",
        companyQuery: companyQuery || null,
        companyKnown: companies.length > 0,
        state: q.state === ALL_INDIA ? null : q.state,
        material: `name|${q.first}|${q.middle}|${q.last}|${q.state}${companyQuery ? `|${companyQuery}` : ""}`,
        resultCount: 0,
      });
    if (access === "member")
      await this.audit.record({
        actorId: user!.sub,
        actorRole: user!.role,
        action: "search.member",
        entityType: "search",
        entityId: null,
        data: { state: q.state, matches: results.length, joint: !!joint, company: companyQuery || null },
        ip: viewer.ip ?? null,
      });
    const response: SearchResponse = {
      mode: q.mode,
      query: {
        first: q.first,
        middle: q.middle,
        last: q.last,
        state: q.state,
        jointHolder: joint ? [joint.first, joint.middle, joint.last].filter(Boolean).join(" ") : "",
      },
      access,
      total: results.length,
      results,
      limit: RESULT_LIMIT,
      truncated,
      // Company names stay masked for the public, so the coverage gives only a count.
      coverage: access === "public" ? { ...coverage, companiesWithRecords: [] } : coverage,
      valuationBasis: VALUATION_BASIS,
      engine: this.engine.name,
      tookMs: Math.round(performance.now() - started),
      liveRefreshId: this.live.trigger(q.state),
      ...(companyQuery ? { companyFilter: { query: companyQuery, matched: scoped } } : {}),
    };
    return { response, keys, parts: nameTokens(q) };
  }

  /** Members get a limited number of checks a day, name and folio lookups together. */
  private async enforceMemberLimit(user: SessionClaims): Promise<void> {
    const today = await this.prisma.client.auditEvent.count({
      where: {
        actorId: user.sub,
        action: "search.member",
        createdAt: { gte: new Date(Date.now() - 86_400_000) },
      },
    });
    if (today >= this.env.MEMBER_SEARCHES_PER_DAY)
      throw new HttpException(
        "You have run the most checks allowed today. Your analyst will continue from here.",
        HttpStatus.TOO_MANY_REQUESTS,
      );
  }

  /**
   * Company + folio lookup, an exact match on the folio as printed. The public
   * learns only whether a record exists; members and staff get the same rows,
   * masked the same way, as the name search.
   */
  async searchByFolio(
    input: FolioSearchInput,
    viewer: Viewer,
  ): Promise<FolioSearchResponse> {
    const companyQuery = normalizeCompanyQuery(input.company);
    if (companyQuery.length < MIN_COMPANY_QUERY)
      throw new BadRequestException("Enter the company name as it appears on the certificate.");
    const variants = folioVariants(input.folio);
    if (!variants.length) throw new BadRequestException("Enter the folio number.");
    const user = viewer.user ?? null;
    const access = accessOf(user);
    if (access === "member") await this.enforceMemberLimit(user!);

    const companyIds = (await this.companies.match(companyQuery)).map((c) => c.id);
    const hashes = variants.map((v) => blindIndex(v, this.prisma.fieldKeys));
    const rows = companyIds.length
      ? (
          await this.pool.query<ResultRow>(
            input.state
              ? { ...RESULTS_BY_FOLIO_IN_STATE, values: [companyIds, hashes, input.state] }
              : { ...RESULTS_BY_FOLIO, values: [companyIds, hashes] },
          )
        ).rows
      : [];
    const companyMatched = companyIds.length > 0;
    if (rows.length === 0)
      await this.demand.record({
        mode: "company_folio",
        companyQuery,
        companyKnown: companyMatched,
        state: input.state ?? null,
        material: `folio|${companyQuery}|${variants[variants.length - 1]!.replace(/\s+/g, "").toUpperCase()}`,
        resultCount: 0,
      });
    if (access === "public")
      return { mode: "COMPANY_FOLIO", access, companyMatched, found: rows.length };

    const released = access === "member" ? await this.releasedFor(user!.sub) : new Set<string>();
    const results = rows.map((f) =>
      toSearchItem(
        f,
        { id: f.id, score: 1, matchedBy: "exact" },
        access,
        released,
        "primary",
        "FULL",
        this.prisma.fieldKeys,
      ),
    );
    if (access === "member")
      await this.audit.record({
        actorId: user!.sub,
        actorRole: user!.role,
        action: "search.member",
        entityType: "search",
        entityId: null,
        data: { mode: "company_folio", state: input.state ?? null, matches: results.length },
        ip: viewer.ip ?? null,
      });
    return { mode: "COMPANY_FOLIO", access, companyMatched, found: results.length, results };
  }
}

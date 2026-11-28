import { Inject, Injectable, NotFoundException } from "@nestjs/common";
import { decryptField } from "@finsol/db";
import { KAG_VERSION, normalizeCompanyQuery } from "@finsol/shared";
import { z } from "zod";

import { AuditService } from "../../common/audit.service.js";
import type { SessionClaims } from "../../common/auth/tokens.service.js";
import { PrismaService } from "../../common/prisma.service.js";
import { TtlCache } from "../../common/ttl-cache.js";
import { ENV, type Env } from "../../config/env.js";
import { CompanyMatcherService } from "../search/company-matcher.service.js";
import {
  briefChecklist,
  briefCompany,
  CITATIONS,
  RELATIONSHIPS,
  splitCompanies,
  type BriefChecklist,
  type BriefCompany,
  type Citation,
  type CitationId,
  type TraceFacts,
} from "./brief.rules.js";
import { anthropicAsk, writeSummary, type AskClaude, type BriefSummary, type SummaryFacts } from "./brief-summary.js";
import { resolveSopDir, SopLibrary, type SopHit } from "./sop-retriever.js";

const CACHE_TTL_MS = 10 * 60_000;

/** The decrypted details, read defensively: older traces may lack fields. */
const detailsSchema = z.looseObject({
  relationship: z.enum(RELATIONSHIPS).catch("SELF"),
  certificateStatus: z.enum(["AVAILABLE", "LOST", "PARTIAL", "UNKNOWN"]).optional().catch(undefined),
  companies: z.string().max(500).optional().catch(undefined),
});

export interface BriefCompanyMatch extends BriefCompany {
  /** The name as the visitor typed it. */
  typed: string;
  /** Other companies the typed name also matches: confirm the right one. */
  otherMatches: number;
}

export interface TraceBrief {
  traceId: string;
  reference: string;
  status: string;
  generatedAt: string;
  kagVersion: string;
  sopDigest: string;
  relationship: TraceFacts["relationship"];
  certificateStatus: TraceFacts["certificateStatus"] | null;
  companies: BriefCompanyMatch[];
  /** Typed names that match no company we hold. */
  unmatchedCompanies: string[];
  checklist: BriefChecklist;
  citations: Citation[];
  sop: SopHit[];
  summary: BriefSummary;
  cached: boolean;
}

/**
 * The staff brief for one trace request (KAG + CAG + RAG): company entities
 * and registrars from our rows and the KAG map, a rules checklist, the SOP
 * sections that apply, and an optional validated summary. Cached per trace
 * version, KAG version and SOP text. Reads only the trace's details: never
 * the holder's name or PAN.
 */
@Injectable()
export class BriefService {
  private readonly cache = new TtlCache<Omit<TraceBrief, "cached">>(CACHE_TTL_MS, 200);
  private readonly sops: SopLibrary;
  private readonly ask: AskClaude | null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly matcher: CompanyMatcherService,
    @Inject(ENV) env: Env,
  ) {
    this.sops = new SopLibrary(resolveSopDir(env.SOP_DIR));
    this.ask = env.ANTHROPIC_API_KEY ? anthropicAsk(env.ANTHROPIC_API_KEY) : null;
  }

  async brief(id: string, user: SessionClaims): Promise<TraceBrief> {
    const trace = await this.prisma.client.traceRequest.findUnique({
      where: { id },
      select: { id: true, reference: true, status: true, updatedAt: true, detailsEnc: true },
    });
    if (!trace) throw new NotFoundException("Trace request not found.");
    const sop = await this.sops.get();
    const key = `${trace.id}:${trace.updatedAt.toISOString()}:${KAG_VERSION}:${sop.digest}`;
    let brief = this.cache.get(key);
    const cached = !!brief;
    if (!brief) {
      const raw: unknown = JSON.parse(decryptField(trace.detailsEnc, this.prisma.fieldKeys));
      const details = detailsSchema.parse(raw && typeof raw === "object" ? raw : {});
      brief = await this.build(trace, details, sop.digest, (q) => sop.search(q, 3));
      this.cache.set(key, brief);
    }
    await this.audit.record({
      actorId: user.sub,
      actorRole: user.role,
      action: "TRACE_BRIEF_VIEWED",
      entityType: "TraceRequest",
      entityId: id,
      data: { cached, summaryStatus: brief.summary.status, companies: brief.companies.length },
    });
    return { ...brief, cached };
  }

  private async build(
    trace: { id: string; reference: string; status: string },
    details: z.infer<typeof detailsSchema>,
    sopDigest: string,
    searchSop: (q: string) => SopHit[],
  ): Promise<Omit<TraceBrief, "cached">> {
    const facts: TraceFacts = {
      relationship: details.relationship,
      certificateStatus: details.certificateStatus,
      companies: details.companies,
    };
    const { companies, unmatched } = await this.matchCompanies(splitCompanies(facts.companies));
    const checklist = briefChecklist(facts);
    const cited = new Set<CitationId>(["CA2013_S125", ...checklist.notes.flatMap((n) => n.cites)]);
    const citations = (Object.keys(CITATIONS) as CitationId[]).filter((c) => cited.has(c)).map((c) => CITATIONS[c]);
    const sop = searchSop(
      [
        checklist.scenario.replace(/_/g, " "),
        facts.relationship.replace(/_/g, " "),
        facts.certificateStatus ?? "",
        "certificates claim IEPF registrar",
        ...companies.flatMap((c) => [c.rta.label, c.rta.displayName ?? ""]),
      ].join(" "),
    );
    const summary = await writeSummary(summaryFacts(checklist, citations, companies, unmatched.length, sop, facts), this.ask);
    return {
      traceId: trace.id,
      reference: trace.reference,
      status: trace.status,
      generatedAt: new Date().toISOString(),
      kagVersion: KAG_VERSION,
      sopDigest,
      relationship: facts.relationship,
      certificateStatus: facts.certificateStatus ?? null,
      companies,
      unmatchedCompanies: unmatched,
      checklist,
      citations,
      sop,
      summary,
    };
  }

  private async matchCompanies(typed: string[]): Promise<{ companies: BriefCompanyMatch[]; unmatched: string[] }> {
    const picks: { typed: string; id: string; otherMatches: number }[] = [];
    const unmatched: string[] = [];
    for (const name of typed) {
      const matches = await this.matcher.match(normalizeCompanyQuery(name));
      const first = matches[0];
      if (!first) unmatched.push(name);
      else if (!picks.some((p) => p.id === first.id))
        picks.push({ typed: name, id: first.id, otherMatches: matches.length - 1 });
    }
    if (!picks.length) return { companies: [], unmatched };
    const ids = picks.map((p) => p.id);
    const db = this.prisma.client;
    const [rows, registers] = await Promise.all([
      db.company.findMany({
        where: { id: { in: ids } },
        select: {
          id: true,
          slug: true,
          name: true,
          isin: true,
          legacyIsins: true,
          tickerNse: true,
          tickerBse: true,
          rtaName: true,
          rtaDisplayName: true,
          rtaWebsite: true,
        },
      }),
      db.sourceRegister.findMany({
        where: { companyId: { in: ids } },
        select: { companyId: true, registrar: true, registrarBasis: true },
      }),
    ]);
    const byId = new Map(rows.map((r) => [r.id, r]));
    const companies = picks.flatMap((p) => {
      const row = byId.get(p.id);
      if (!row) return [];
      const regs = registers.filter((r) => r.companyId === p.id);
      return [{ ...briefCompany({ ...row, registers: regs }), typed: p.typed, otherMatches: p.otherMatches }];
    });
    return { companies, unmatched };
  }
}

/**
 * What the summary model sees. Redacted by construction: no holder name,
 * PAN, contact, address, years or typed text, and no database ids.
 */
export function summaryFacts(
  checklist: BriefChecklist,
  citations: Citation[],
  companies: BriefCompany[],
  unmatchedCount: number,
  sop: SopHit[],
  facts: Pick<TraceFacts, "relationship" | "certificateStatus">,
): SummaryFacts {
  return {
    claimType: checklist.scenario,
    claimantRelationship: facts.relationship,
    certificateStatus: facts.certificateStatus ?? "NOT_GIVEN",
    companies: companies.map((c) => ({
      name: c.name,
      isin: c.identifiers.isin,
      legacyIsins: c.identifiers.legacyIsins,
      nseSymbol: c.identifiers.nseSymbol,
      bseCode: c.identifiers.bseCode,
      registrar: c.rta.unknown ? null : (c.rta.displayName ?? c.rta.label),
    })),
    companiesNamedButNotMatched: unmatchedCount,
    documents: checklist.items.map((i) => ({ document: i.label, neededBeforeFiling: i.beforeFiling })),
    notes: checklist.notes.map((n) => n.text),
    citations: citations.map((c) => `${c.source}, ${c.clause}: ${c.summary}`),
    sop: sop.map((s) => ({ section: s.heading, text: s.excerpt })),
  };
}

import { BadRequestException, Injectable } from "@nestjs/common";
import type { ClaimRequestBody, ClaimResponse } from "@finsol/shared";

import { AuditService } from "../../common/audit.service.js";
import type { SessionClaims } from "../../common/auth/tokens.service.js";
import { competingClaims, isContested, lockFolios } from "../../common/claims.js";
import { PrismaService } from "../../common/prisma.service.js";
import { JobQueueService } from "../../common/queue/job-queue.service.js";
import { estimateValuePaise } from "./search-item.js";

const MAX_CLAIM_FOLIOS = 10;

/** Members asking Finsol to take up holdings a search found. */
@Injectable()
export class SearchClaimService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly jobs: JobQueueService,
  ) {}

  /** A signed-in member asks Finsol to take up the holdings they picked. */
  async claim(
    body: ClaimRequestBody,
    claims: SessionClaims,
    ip: string | null,
  ): Promise<ClaimResponse> {
    const folioIds = [...new Set(body.folioIds)];
    if (!folioIds.length || folioIds.length > MAX_CLAIM_FOLIOS)
      throw new BadRequestException(`Choose between 1 and ${MAX_CLAIM_FOLIOS} holdings.`);
    const db = this.prisma.client;
    const user = await db.user.findUniqueOrThrow({ where: { id: claims.sub } });
    const folios = await db.unclaimedFolio.findMany({
      where: { id: { in: folioIds } },
      include: { company: true },
    });
    if (folios.length !== folioIds.length)
      throw new BadRequestException("Some of those holdings no longer exist. Run the check again.");

    const associate = body.referralCode
      ? await db.associate.findUnique({
          where: { referralCode: body.referralCode.trim().toUpperCase() },
          select: { id: true },
        })
      : null;
    const estimate = folios.reduce((s, f) => s + estimateValuePaise(f), 0);
    const now = new Date();
    const analyst = await this.pickAnalyst();
    // One transaction, with the records locked: two people claiming the same
    // record at once both end up in review instead of both slipping through.
    const { lead, contest, reviewAlert } = await db.$transaction(async (tx) => {
      await lockFolios(tx, folioIds);
      const contest = await competingClaims(tx, folioIds, user.phone);
      const reviewAlert = isContested(contest) ? ("DUPLICATE_CLAIMANT_REVIEW" as const) : null;
      const existing = await tx.leadInquiry.findFirst({
        where: {
          phone: user.phone,
          crmStage: { not: "CONVERTED_TO_CASE" },
          createdAt: { gte: new Date(Date.now() - 30 * 86_400_000) },
        },
        orderBy: { createdAt: "desc" },
      });
      const lead = existing
        ? await tx.leadInquiry.update({
            where: { id: existing.id },
            data: {
              claimantName: user.name,
              email: user.email ?? existing.email,
              relationshipToHolder: body.relationshipToHolder,
              physicalCertStatus: body.physicalCertStatus,
              phoneOtpVerified: true,
              matchedFolioIds: [...new Set([...existing.matchedFolioIds, ...folioIds])],
              unlockedAt: now,
              estimatedValuePaise: BigInt(Math.max(Number(existing.estimatedValuePaise), estimate)),
              associateId: existing.associateId ?? associate?.id ?? null,
              reviewAlert: reviewAlert ?? existing.reviewAlert,
            },
          })
        : await tx.leadInquiry.create({
            data: {
              claimantName: user.name,
              phone: user.phone,
              phoneOtpVerified: true,
              email: user.email,
              relationshipToHolder: body.relationshipToHolder,
              physicalCertStatus: body.physicalCertStatus,
              matchedFolioIds: folioIds,
              unlockedAt: now,
              assignedAnalystId: analyst,
              estimatedValuePaise: BigInt(estimate),
              associateId: associate?.id ?? null,
              reviewAlert,
              searchContext: {
                folios: folios.map((f) => ({ last: f.lastNameNorm, state: f.state })),
              },
            },
          });
      if (reviewAlert) {
        // The earlier claimants' requests enter review too; nobody is told who else asked.
        await tx.leadInquiry.updateMany({
          where: {
            OR: [
              { id: { in: contest.leads.map((l) => l.id) } },
              { convertedCaseId: { in: contest.cases.map((c) => c.id) } },
            ],
          },
          data: { reviewAlert },
        });
      }
      return { lead, contest, reviewAlert };
    });
    const contestedCases = contest.cases;
    const contestedLeads = contest.leads;
    await this.audit.record({
      actorId: user.id,
      actorRole: user.role,
      action: "search.claim",
      entityType: "lead",
      entityId: lead.id,
      data: { folioIds, relationship: body.relationshipToHolder },
      ip,
    });
    if (reviewAlert)
      await this.audit.record({
        actorId: user.id,
        actorRole: user.role,
        action: "lead.duplicate_claimant",
        entityType: "lead",
        entityId: lead.id,
        data: {
          folioIds,
          otherCases: contestedCases.map((c) => c.caseCode),
          otherLeads: contestedLeads.map((l) => l.id),
        },
        ip,
      });
    await this.jobs.enqueue("lead.notify-analyst", { leadId: lead.id });
    return {
      leadId: lead.id,
      folioCount: lead.matchedFolioIds.length,
      underReview: !!lead.reviewAlert,
    };
  }

  /** The valuation analyst with the fewest open leads. */
  private async pickAnalyst(): Promise<string | null> {
    const analysts = await this.prisma.client.user.findMany({
      where: { role: "VALUATION_ANALYST", isActive: true },
      select: {
        id: true,
        _count: {
          select: { assignedLeads: { where: { crmStage: { not: "CONVERTED_TO_CASE" } } } },
        },
      },
    });
    analysts.sort(
      (a, b) => a._count.assignedLeads - b._count.assignedLeads || a.id.localeCompare(b.id),
    );
    return analysts[0]?.id ?? null;
  }
}

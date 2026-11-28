import { Controller, Get, Param } from "@nestjs/common";
import { z } from "zod";

import { CurrentUser, Roles } from "../../common/auth/decorators.js";
import type { SessionClaims } from "../../common/auth/tokens.service.js";
import { BriefService } from "./brief.service.js";

@Roles("VALUATION_ANALYST", "LEGAL_OPS_EXEC")
@Controller("admin/traces")
export class BriefController {
  constructor(private readonly briefs: BriefService) {}

  /** GET /api/v1/admin/traces/:id/brief: staff only, audited. Never includes the holder's PAN. */
  @Get(":id/brief")
  brief(@Param("id", { schema: z.uuid() }) traceId: string, @CurrentUser() user: SessionClaims) {
    return this.briefs.brief(traceId, user);
  }
}

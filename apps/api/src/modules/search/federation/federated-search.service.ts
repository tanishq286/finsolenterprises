import { Inject, Injectable } from "@nestjs/common";
import {
  ALL_INDIA,
  dedupeExternal,
  presentExternal,
  rankByMatchClass,
  type SearchInput,
  type SearchResponse,
} from "@finsol/shared";

import type { SessionClaims } from "../../../common/auth/tokens.service.js";
import { SearchService } from "../search.service.js";
import { NSEINFO_PROVIDER, type ExternalSearchProvider } from "./nseinfo.provider.js";

type Viewer = { user?: SessionClaims | null; ip?: string | null };

/** The investor's name as one string, for a source that takes a single name field. */
function typedName(input: SearchInput): string {
  return (input.fullName ?? [input.firstName, input.middleName, input.lastName].filter(Boolean).join(" ")).trim();
}

/**
 * The 3-Minute Check across every source: our own imported IEPF records and
 * the live external sources, asked at the same time. Our records answer
 * first-class; an external holding we already list is dropped, the rest are
 * masked by the same tiers and tagged with where they came from. A failed or
 * slow source never fails the search: it is marked degraded.
 */
@Injectable()
export class FederatedSearchService {
  constructor(
    private readonly local: SearchService,
    @Inject(NSEINFO_PROVIDER) private readonly nseinfo: ExternalSearchProvider,
  ) {}

  async search(input: SearchInput, viewer: Viewer): Promise<SearchResponse> {
    const name = typedName(input);
    const [local, ext] = await Promise.all([
      this.local.searchLocal(input, viewer),
      // nseinfo searches by the shareholder's own name only; the company is never sent.
      this.nseinfo.search({ name, state: input.state === ALL_INDIA ? null : input.state }),
    ]);
    const { response, keys, parts } = local;
    const fresh = dedupeExternal(ext.holdings, keys);
    const provenance = { source: ext.status.source, fetchedAt: ext.fetchedAt ?? new Date().toISOString(), cached: !!ext.status.cached };
    const external = rankByMatchClass(
      fresh.map((h, i) => presentExternal(h, response.access, provenance, parts, `${ext.status.source}:${i}`)),
    );
    return {
      ...response,
      sources: [
        { source: "local-iepf", status: "ok", tookMs: response.tookMs, count: response.total },
        { ...ext.status, count: external.length },
      ],
      external,
    };
  }
}

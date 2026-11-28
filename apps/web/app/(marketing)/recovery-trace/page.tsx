import type { Metadata } from "next";
import Link from "next/link";
import { cookies } from "next/headers";
import {
  FileSearchIcon,
  InfoIcon,
  PlusIcon,
  RotateCwIcon,
  SearchXIcon,
  ServerCrashIcon,
} from "lucide-react";
import {
  BRAND,
  ALL_INDIA,
  COVERAGE_DISCLAIMER,
  isIndianState,
  STATE_LABELS,
  type SearchResponse,
  type SearchScope,
} from "@finsol/shared";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { SegmentedTabs } from "@/components/ui/segmented-tabs";
import { FolioLookup } from "@/components/search/folio-lookup";
import { LiveRefresh } from "@/components/search/live-refresh";
import { CoveragePanel } from "@/components/search/coverage-panel";
import { DeeperTrace } from "@/components/search/deeper-trace";
import { ExternalResults, SourceStatusNotice } from "@/components/search/federated-results";
import { SearchResults } from "@/components/search/search-results";
import { UnclaimedSearchForm } from "@/components/search/unclaimed-search-form";
import { TRACE_PATH } from "@/components/site/cta";
import { SESSION_COOKIE } from "@/lib/api/config";
import { api, ApiError } from "@/lib/api/server";

export const metadata: Metadata = {
  title: "Recovery Trace for unclaimed shares",
  description:
    "Trace unclaimed shares and dividends with just a name and a state, then ask an analyst to look further. Free, confidential, no folio number needed.",
  alternates: { canonical: TRACE_PATH },
  // Results name private individuals; keep them out of search engines.
  robots: { index: false, follow: true },
};

type Params = Record<string, string | string[] | undefined>;
/** One trimmed, length-capped value: the API and the trace form cap names at 120. */
const one = (v: string | string[] | undefined, max = 120) =>
  ((Array.isArray(v) ? v[0] : v) ?? "").trim().slice(0, max);

/**
 * The Unified Recovery Trace. Stage 1 is the instant trace (a name and a
 * state, searched across our index and any live source); Stage 2, directly
 * below the results, hands the same details to an analyst with whatever
 * else the family knows. Old /search and /deeper-trace links redirect here.
 */
export default async function RecoveryTracePage({
  searchParams,
}: {
  searchParams: Promise<Params>;
}) {
  const p = await searchParams;
  // first/last names still work for links shared before `name` existed.
  const name =
    one(p.name) || [one(p.firstName), one(p.middleName), one(p.lastName)].filter(Boolean).join(" ");
  const joint = one(p.joint);
  const company = one(p.company);
  const stateRaw = one(p.state);
  const state: SearchScope | "" =
    stateRaw === ALL_INDIA ? ALL_INDIA : isIndianState(stateRaw) ? stateRaw : "";
  const ref = one(p.ref) || undefined;
  const asked = name.length > 0;
  /** Stage 2 opens without a search for handoffs (calculator, folio lookup, old links). */
  const wantsDeeper = one(p.stage) === "deeper";

  let data: SearchResponse | null = null;
  /** input: fix the form; limited: too many checks; unavailable: our side, retry. */
  let error: { kind: "input" | "limited" | "unavailable"; message: string } | null = null;
  const qs = new URLSearchParams({ state: state || "", fullName: name });
  if (joint) qs.set("jointHolderName", joint);
  if (company) qs.set("company", company);
  if (asked && state) {
    try {
      data = await api<SearchResponse>(`search/unclaimed?${qs}`, {
        session: true,
        timeoutMs: 15_000,
      });
    } catch (e) {
      const status = e instanceof ApiError ? e.status : 500;
      error =
        status === 429
          ? { kind: "limited", message: (e as Error).message }
          : status < 500
            ? { kind: "input", message: (e as Error).message }
            : {
                kind: "unavailable",
                message:
                  status === 504
                    ? "The trace took too long to answer. Nothing was searched, so this is not a “no match”."
                    : "The trace is not available right now, so nothing was searched. This is not a “no match”.",
              };
    }
  } else if (asked && !state && !wantsDeeper) {
    error = {
      kind: "input",
      message: "Choose the state on the investor's last known address, or All India.",
    };
  }
  // The same search again, for the retry link.
  const retryHref = `${TRACE_PATH}?${new URLSearchParams({ name, state: state || "", ...(joint ? { joint } : {}), ...(company ? { company } : {}) })}`;
  const externalCount = data?.external?.length ?? 0;
  const found = !!data && (data.total > 0 || externalCount > 0);
  const signedIn = data
    ? data.access !== "public"
    : Boolean((await cookies()).get(SESSION_COOKIE)?.value);
  // Stage 2 is open once Stage 1 has answered (or failed), or on a handoff.
  const deeperOpen = asked || wantsDeeper || company.length > 0;

  const who = [name, joint].filter(Boolean).join(" or ");
  const where = !data
    ? ""
    : data.query.state === ALL_INDIA
      ? "all of India"
      : data.query.state === "OUT_OF_INDIA"
        ? "Out of India / NRI"
        : STATE_LABELS[data.query.state];

  const stage2 = (
    <DeeperTrace
      key={`${name}:${state}:${company}`}
      holderName={name}
      scope={state}
      company={company}
      signedIn={signedIn}
    />
  );

  return (
    <div className="mx-auto max-w-[1200px] px-4 py-12 sm:px-6 sm:py-16">
      <div className="mx-auto max-w-[56rem]">
        <p className="text-sm font-medium text-signal">Stage 1 · Instant Trace</p>
        <h1 className="display mt-2 max-w-[20ch] text-[clamp(2rem,4vw,3rem)] text-fg">
          Start your Recovery Trace
        </h1>
        <p className="mt-4 max-w-[60ch] text-lg text-fg-2">
          Just a name and a state. {BRAND.promise.join(" • ")}.
        </p>
        <SegmentedTabs
          label="Trace by"
          className="mt-8"
          actionsClassName="mb-4"
          tabs={[
            {
              id: "name",
              label: "By Name",
              content: (
                <UnclaimedSearchForm defaults={{ name, jointHolder: joint, company, state }} />
              ),
            },
            { id: "folio", label: "By Company & Folio", content: <FolioLookup /> },
          ]}
        />
        {!deeperOpen && (
          <p className="mt-4 text-sm text-fg-2">
            Have an old certificate, a former address or a company in mind?{" "}
            <a href="#deeper-trace" className="link font-medium whitespace-nowrap text-signal">
              Go to the Deeper Trace ↓
            </a>
          </p>
        )}
      </div>

      <section aria-live="polite" aria-label="Results" className="mt-12">
        {error?.kind === "unavailable" && (
          <Alert variant="blocker" role="alert" data-testid="search-unavailable">
            <ServerCrashIcon aria-hidden="true" />
            <AlertTitle>Trace unavailable</AlertTitle>
            <AlertDescription>
              <p>{error.message}</p>
              <Button asChild variant="outline" size="sm" className="mt-3">
                <Link href={retryHref} prefetch={false}>
                  <RotateCwIcon aria-hidden="true" />
                  Try again
                </Link>
              </Button>
            </AlertDescription>
          </Alert>
        )}
        {error && error.kind !== "unavailable" && (
          <Alert variant="pending" role="alert">
            <InfoIcon aria-hidden="true" />
            <AlertDescription>{error.message}</AlertDescription>
          </Alert>
        )}

        {data?.companyFilter && !data.companyFilter.matched && (
          <Alert variant="info" className="mb-5" role="status" data-testid="company-unmatched">
            <InfoIcon aria-hidden="true" />
            <AlertDescription>
              We hold no records yet for a company called “{company}”, so every company was
              searched. The Deeper Trace below keeps it for our analysts.
            </AlertDescription>
          </Alert>
        )}
        {data && <SourceStatusNotice sources={data.sources} />}

        {data && !found && (
          <div
            className="panel flex flex-col items-start gap-4 rounded-xl border-2 border-primary/20 bg-card p-8 shadow-sm"
            data-testid="search-no-match"
          >
            <div className="flex items-center gap-3">
              <span className="flex size-11 items-center justify-center rounded-full bg-primary/10 text-primary">
                <SearchXIcon className="size-6" aria-hidden="true" />
              </span>
              <div>
                <h2 className="text-2xl font-bold text-fg">
                  Instant Trace results for {who} in {where}
                </h2>
                <p className="text-sm text-fg-3">0 direct matches found in current digital index</p>
              </div>
            </div>
            <div className="w-full rounded-lg border border-primary/25 bg-primary/10 p-5">
              <p
                className="text-lg leading-relaxed font-semibold text-fg"
                data-testid="deeper-trace-reassurance"
              >
                We searched our instant index of listed companies. Many older companies and physical
                certificates are not in our index yet; an analyst can trace them.
              </p>
            </div>
            <p className="max-w-[75ch] text-sm text-fg-2">
              The instant index currently holds records from{" "}
              {data.coverage.companiesWithRecordsCount === 0
                ? "no company statements yet"
                : data.coverage.companiesWithRecordsCount === 1
                  ? "one company"
                  : `${data.coverage.companiesWithRecordsCount} companies`}
              . Physical certificates, name variations, old addresses and shares held in company
              suspense accounts often appear in none of the published lists. The Deeper Trace below
              already has what you entered; our analysts look further, at no upfront cost.
            </p>
            {data.liveRefreshId && <LiveRefresh id={data.liveRefreshId} />}
          </div>
        )}

        {data && found && (
          <>
            <div className="mb-5 flex flex-wrap items-baseline justify-between gap-x-6 gap-y-2">
              <h2 className="text-xl font-semibold text-fg">
                <span className="tnum">{data.total + externalCount}</span>
                {data.truncated ? "+" : ""} {data.total + externalCount === 1 ? "record" : "records"}{" "}
                for {who} in {where}
              </h2>
              {data.liveRefreshId && <LiveRefresh id={data.liveRefreshId} />}
            </div>
            {data.truncated && (
              <Alert variant="pending" className="mb-5" role="status">
                <InfoIcon aria-hidden="true" />
                <AlertDescription>
                  Showing the first {data.limit} records; more matched. Add a first name or choose a
                  state to narrow the search.
                </AlertDescription>
              </Alert>
            )}
            {data.total > 0 && (
              <SearchResults results={data.results} access={data.access} referralCode={ref} />
            )}
            <ExternalResults records={data.external} />
            {data.access !== "public" && (
              <Alert variant="info" className="mt-8">
                <InfoIcon aria-hidden="true" />
                <AlertTitle>How the estimate is worked out</AlertTitle>
                <AlertDescription>{data.valuationBasis}</AlertDescription>
              </Alert>
            )}
          </>
        )}
      </section>

      <section
        id="deeper-trace"
        aria-labelledby="deeper-trace-heading"
        className="mt-10 scroll-mt-24"
        data-testid="deeper-trace-stage"
      >
        {deeperOpen ? (
          <>
            <p className="text-sm font-medium text-signal">Stage 2 · Deeper Trace</p>
            <h2 id="deeper-trace-heading" className="mt-1 text-2xl font-semibold text-fg">
              {found ? "Not everything listed? Ask an analyst to look further" : "Ask an analyst to look further"}
            </h2>
            <p className="mt-2 mb-5 max-w-[70ch] text-fg-2">
              What you entered above is already filled in. Add anything else you know: the
              shareholder&apos;s PAN (stored encrypted), other spellings or family names, old
              addresses and certificate details.
            </p>
            {stage2}
          </>
        ) : (
          <details className="group panel p-5 sm:p-6">
            <summary className="flex cursor-pointer list-none items-center gap-2 [&::-webkit-details-marker]:hidden">
              <FileSearchIcon className="size-5 text-signal" aria-hidden="true" />
              <span id="deeper-trace-heading" className="text-lg font-semibold text-fg">
                Stage 2 · Deeper Trace: already know more?
              </span>
              <PlusIcon
                className="ml-auto size-4 transition-transform group-open:rotate-45"
                aria-hidden="true"
              />
            </summary>
            <div className="mt-5">{stage2}</div>
          </details>
        )}
      </section>

      {data && <CoveragePanel coverage={data.coverage} className="mt-10" />}
      {!data && !asked && (
        <p className="mt-6 max-w-[70ch] text-sm text-fg-3">{COVERAGE_DISCLAIMER}</p>
      )}
    </div>
  );
}

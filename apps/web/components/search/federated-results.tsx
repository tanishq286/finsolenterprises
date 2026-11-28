import { CloudOffIcon, GlobeIcon, UserRoundIcon } from "lucide-react";
import {
  isIndianState,
  STATE_LABELS,
  type FederatedRecord,
  type SearchSourceId,
  type SourceStatus,
} from "@finsol/shared";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { StatusBadge } from "@/components/ui/status-badge";
import { formatCount, formatPaise } from "@/lib/format";

const SOURCE_LABEL: Record<SearchSourceId, string> = {
  "local-iepf": "Finsol IEPF index",
  nseinfo: "nseinfo.me (live)",
};

const CLASS_LABEL: Record<FederatedRecord["matchClass"], string> = {
  exact: "Exact name",
  partial: "Partial match",
  variant: "Spelling variant",
};

/** City, state and (outside India) country; "OUT OF INDIA" gives way to the country. */
const place = (r: FederatedRecord) => {
  const abroad = !!r.country && r.country.toUpperCase() !== "INDIA";
  const state =
    r.state && !(abroad && r.state.toUpperCase() === "OUT OF INDIA")
      ? isIndianState(r.state)
        ? STATE_LABELS[r.state]
        : r.state
      : null;
  return [r.city, state, abroad ? r.country : null].filter(Boolean).join(", ");
};

const when = (iso: string) =>
  new Date(iso).toLocaleString("en-IN", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    // Rendered on the server (UTC); show India time.
    timeZone: "Asia/Kolkata",
  });

/**
 * Says when a live source failed or timed out (our own index still answered),
 * and when one was not asked because it needs a state and All India was chosen.
 */
export function SourceStatusNotice({ sources }: { sources?: SourceStatus[] }) {
  const degraded = (sources ?? []).filter((s) => s.status === "degraded");
  const needsState = (sources ?? []).some((s) => s.hint === "select_state");
  if (!degraded.length && !needsState) return null;
  return (
    <>
      {needsState && (
        <Alert variant="info" className="mb-5" role="status" data-testid="search-state-hint">
          <GlobeIcon aria-hidden="true" />
          <AlertDescription>
            Select a state to also search the 55-lakh Pan-India index.
          </AlertDescription>
        </Alert>
      )}
      {degraded.length > 0 && (
        <Alert variant="pending" className="mb-5" role="status" data-testid="search-degraded">
          <CloudOffIcon aria-hidden="true" />
          <AlertTitle className="flex flex-wrap items-center gap-2">
            Partial results
            {degraded.map((s) => (
              <StatusBadge key={s.source} tone="pending" live={false}>
                {SOURCE_LABEL[s.source]}: degraded
              </StatusBadge>
            ))}
          </AlertTitle>
          <AlertDescription>
            A live source did not answer in time, so these results come from our own index only. Try
            again in a few minutes to include it.
          </AlertDescription>
        </Alert>
      )}
    </>
  );
}

/**
 * Holdings found only in a live external source. They are masked like our
 * own records, are not stored, and are not verified by us yet, so they carry
 * no claim action: an analyst confirms them through a Deeper Trace.
 */
export function ExternalResults({ records }: { records?: FederatedRecord[] }) {
  if (!records?.length) return null;
  const isPublic = records[0]!.access === "public";
  return (
    <section aria-labelledby="external-results" className="mb-6" data-testid="external-results">
      <h3 id="external-results" className="text-base font-semibold text-fg">
        From live sources <span className="text-fg-3 tnum">({records.length})</span>
      </h3>
      <p className="mb-3 text-sm text-fg-3">
        Listed by a live external source and not stored by us. One may repeat a record above; our
        analysts verify each one before any claim.
      </p>
      <ul className="grid gap-3">
        {records.map((r) => (
          <li key={r.id}>
            <article aria-labelledby={`x-${r.id}`} className="panel grid gap-3 p-4 sm:p-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <h4
                    id={`x-${r.id}`}
                    className="flex items-center gap-2 text-lg font-semibold text-fg"
                  >
                    <UserRoundIcon className="size-4 shrink-0 text-fg-3" aria-hidden="true" />
                    {r.holderName}
                  </h4>
                  <p className="mt-1 text-sm text-fg-2">
                    {[
                      r.fatherOrHusbandName && `Father or husband: ${r.fatherOrHusbandName}`,
                      r.companyName,
                      place(r),
                      r.financialYear && `FY ${r.financialYear}`,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <StatusBadge tone="neutral" live={false}>
                    {CLASS_LABEL[r.matchClass]}
                  </StatusBadge>
                  <StatusBadge tone="active" live={false}>
                    <GlobeIcon className="size-3.5" aria-hidden="true" />
                    {SOURCE_LABEL[r.provenance.source]}
                  </StatusBadge>
                </div>
              </div>
              {!isPublic && (r.shares !== null || r.amountPaise !== null || r.folioOrClientId) && (
                <p className="text-sm text-fg-2">
                  {r.folioOrClientId && (
                    <>
                      Folio <span className="font-mono tnum">{r.folioOrClientId}</span> ·{" "}
                    </>
                  )}
                  {r.shares !== null && (
                    <span className="tnum">{formatCount(r.shares)} shares </span>
                  )}
                  {r.amountPaise !== null && (
                    <span className="tnum">
                      {formatPaise(r.amountPaise)}{" "}
                      {r.companyName === null
                        ? "recovery value, as listed by the source"
                        : "listed"}
                    </span>
                  )}
                </p>
              )}
              {r.address && (
                <p className="text-sm text-fg-2">
                  Address as listed: <span className="break-words">{r.address}</span>
                </p>
              )}
              <p className="text-xs text-fg-3">
                Source answered {when(r.provenance.fetchedAt)}
                {r.provenance.cached ? " (cached)" : ""}.
                {r.companyName === null ? " The source does not name the company." : ""}
                {isPublic ? " An analyst confirms the company and amounts in a Deeper Trace." : ""}
              </p>
            </article>
          </li>
        ))}
      </ul>
    </section>
  );
}

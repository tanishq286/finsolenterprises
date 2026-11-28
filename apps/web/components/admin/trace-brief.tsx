import { StatusBadge } from "@/components/ui/status-badge";

/** GET /admin/traces/:id/brief, as the staff page reads it (apps/api/src/modules/brief). */
export interface TraceBriefView {
  generatedAt: string;
  kagVersion: string;
  companies: {
    id: string;
    name: string;
    typed: string;
    otherMatches: number;
    identifiers: {
      isin: string | null;
      legacyIsins: string[];
      nseSymbol: string | null;
      bseCode: string | null;
      kagCodes: string[];
    };
    rta: {
      label: string;
      displayName: string | null;
      website: string | null;
      register: { registrar: string; basis: string | null } | null;
      unknown: boolean;
    };
  }[];
  unmatchedCompanies: string[];
  checklist: {
    scenario: string;
    items: { docType: string; label: string; reason: string; beforeFiling: boolean }[];
    notes: { text: string; cites: string[] }[];
  };
  citations: { id: string; source: string; clause: string; summary: string }[];
  sop: { cite: string; heading: string; excerpt: string }[];
  summary: { status: string; text: string | null; reason: string | null; model: string | null };
  cached: boolean;
}

const SUMMARY_NOTE: Record<string, string> = {
  disabled: "No summary: ANTHROPIC_API_KEY is not set. The checklist below is complete without it.",
  rejected: "Summary withheld: it named a number or identifier that is not in the facts.",
  refused: "Summary not written: the model declined.",
  error: "Summary not available right now.",
};

/**
 * The staff trace brief. Every identifier, registrar and checklist item
 * comes from our records, the KAG map and fixed rules; the optional summary
 * only rewords those facts and was checked before it reached this page.
 */
export function TraceBrief({ brief }: { brief: TraceBriefView | null }) {
  if (!brief)
    return (
      <section className="panel mt-8 p-4" aria-labelledby="brief">
        <h2 id="brief" className="text-xl font-semibold">
          Trace brief
        </h2>
        <p className="mt-2 text-sm text-fg-3">The brief could not be built right now. Reload to retry.</p>
      </section>
    );
  const cite = new Map(brief.citations.map((c) => [c.id, c]));
  return (
    <section className="mt-8 grid gap-5" aria-labelledby="brief">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="brief" className="text-xl font-semibold">
          Trace brief
        </h2>
        <p className="text-xs text-fg-3">
          {brief.checklist.scenario.replaceAll("_", " ")} · KAG {brief.kagVersion} · built{" "}
          {new Date(brief.generatedAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })}
          {brief.cached ? " (cached)" : ""}
        </p>
      </div>

      <div className="panel p-4">
        <h3 className="font-semibold">Summary</h3>
        {brief.summary.status === "ok" && brief.summary.text ? (
          <>
            <p className="mt-2 whitespace-pre-line">{brief.summary.text}</p>
            <p className="mt-2 text-xs text-fg-3">
              Written by {brief.summary.model ?? "Claude"} from the facts below; check against them.
            </p>
          </>
        ) : (
          <p className="mt-2 text-sm text-fg-3">
            {SUMMARY_NOTE[brief.summary.status] ?? "No summary."}
          </p>
        )}
      </div>

      <div>
        <h3 className="font-semibold">Companies and registrars</h3>
        {brief.companies.length === 0 && (
          <p className="mt-2 text-sm text-fg-3">No company named in the request matches our records.</p>
        )}
        <ul className="mt-2 grid gap-3">
          {brief.companies.map((c) => (
            <li key={c.id} className="panel p-4">
              <p className="font-medium">
                {c.name} <span className="text-sm text-fg-3">(typed “{c.typed}”)</span>
              </p>
              {c.otherMatches > 0 && (
                <p className="text-sm text-pending">
                  The typed name also matches {c.otherMatches} other{" "}
                  {c.otherMatches === 1 ? "company" : "companies"}: confirm the right one.
                </p>
              )}
              <p className="mt-1 font-mono text-sm">
                {[
                  c.identifiers.isin && `ISIN ${c.identifiers.isin}`,
                  c.identifiers.legacyIsins.length > 0 && `legacy ${c.identifiers.legacyIsins.join(", ")}`,
                  c.identifiers.nseSymbol && `NSE ${c.identifiers.nseSymbol}`,
                  c.identifiers.bseCode && `BSE ${c.identifiers.bseCode}`,
                ]
                  .filter(Boolean)
                  .join(" · ") || "No identifiers on record"}
              </p>
              <p className="mt-1 text-sm">
                Registrar:{" "}
                {c.rta.unknown ? (
                  <StatusBadge tone="pending" live={false}>
                    Not on record: find it before filing
                  </StatusBadge>
                ) : (
                  <>
                    {c.rta.displayName ?? c.rta.label}
                    {c.rta.website && /^https?:\/\//i.test(c.rta.website) && (
                      <>
                        {" · "}
                        <a href={c.rta.website} className="link" rel="noreferrer" target="_blank">
                          {c.rta.website}
                        </a>
                      </>
                    )}
                    {c.rta.register &&
                      ` · register: ${c.rta.register.registrar}${c.rta.register.basis ? ` (${c.rta.register.basis})` : ""}`}
                  </>
                )}
              </p>
            </li>
          ))}
        </ul>
        {brief.unmatchedCompanies.length > 0 && (
          <p className="mt-2 text-sm text-fg-3">
            Not in our records: {brief.unmatchedCompanies.join(", ")}.
          </p>
        )}
      </div>

      <div>
        <h3 className="font-semibold">Document checklist</h3>
        <ul className="mt-2 grid gap-2">
          {brief.checklist.items.map((i) => (
            <li key={i.docType} className="panel p-3">
              <p className="font-medium">
                {i.label}{" "}
                {i.beforeFiling && (
                  <StatusBadge tone="iepf" live={false}>
                    Before filing
                  </StatusBadge>
                )}
              </p>
              <p className="text-sm text-fg-2">{i.reason}</p>
            </li>
          ))}
        </ul>
        {brief.checklist.notes.map((n) => (
          <p key={n.text} className="mt-2 text-sm text-fg-2">
            {n.text}{" "}
            <span className="text-fg-3">
              [{n.cites.map((id) => cite.get(id)?.clause ?? id).join("; ")}]
            </span>
          </p>
        ))}
      </div>

      {brief.sop.length > 0 && (
        <div>
          <h3 className="font-semibold">From our SOPs</h3>
          <ul className="mt-2 grid gap-2">
            {brief.sop.map((s) => (
              <li key={s.cite} className="panel p-3">
                <p className="font-medium">{s.heading}</p>
                <p className="text-sm text-fg-2">{s.excerpt}</p>
                <p className="mt-1 font-mono text-xs text-fg-3">{s.cite}</p>
              </li>
            ))}
          </ul>
        </div>
      )}

      <details>
        <summary className="cursor-pointer font-semibold">Citations</summary>
        <ul className="mt-2 grid gap-2 text-sm">
          {brief.citations.map((c) => (
            <li key={c.id}>
              <span className="font-medium">
                {c.source}, {c.clause}
              </span>
              : {c.summary}
            </li>
          ))}
        </ul>
        <p className="mt-2 text-xs text-fg-3">Check the current text of each clause before filing.</p>
      </details>
    </section>
  );
}

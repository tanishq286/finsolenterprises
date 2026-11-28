/** One label per intent, used everywhere the check is offered. */
export const CHECK_CTA = "Start Recovery Trace";

/** The one entry point: Stage 1 (instant trace) and Stage 2 (Deeper Trace) on one page. */
export const TRACE_PATH = "/recovery-trace";
/** The Stage 2 section of that page, opened even before a search has run. */
export const DEEPER_TRACE_HREF = `${TRACE_PATH}?stage=deeper#deeper-trace`;

/** A link straight to Stage 2, pre-filled with non-sensitive fields only (never a folio or PAN). */
export function deeperTraceHref(prefill: { name?: string; state?: string; company?: string }) {
  const qs = new URLSearchParams({ stage: "deeper" });
  for (const [k, v] of Object.entries(prefill)) if (v) qs.set(k, v);
  return `${TRACE_PATH}?${qs}#deeper-trace`;
}

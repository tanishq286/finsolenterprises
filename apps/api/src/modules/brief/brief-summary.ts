import Anthropic from "@anthropic-ai/sdk";

/**
 * The optional generated half of the brief: a short plain-language summary
 * for the analyst, written by Claude from the deterministic facts only. The
 * facts sent are redacted (no holder name, PAN, contact, address or folio),
 * and every answer passes validateSummary before anyone sees it: a summary
 * with a number, code or identifier that is not in the facts is thrown away,
 * never repaired. Without ANTHROPIC_API_KEY the brief simply has no summary.
 */

export const SUMMARY_MODEL = "claude-opus-5-5";
const MAX_SUMMARY_CHARS = 1500;

/** What the model is shown: deterministic, redacted, JSON-serialisable. */
export type SummaryFacts = Record<string, unknown>;

export type SummaryStatus = "ok" | "disabled" | "rejected" | "refused" | "error";

export interface BriefSummary {
  status: SummaryStatus;
  /** Only when status is "ok". */
  text: string | null;
  /** Why there is no text: the validator's reason, or the failure. Never the rejected text. */
  reason: string | null;
  /** The model that answered (a server-side fallback can answer for the requested one). */
  model: string | null;
}

export interface AskResult {
  text: string;
  stopReason: string | null;
  model: string;
}

/** One model call; injected so tests never reach the network. */
export type AskClaude = (system: string, user: string) => Promise<AskResult>;

const SYSTEM = [
  "You brief a Finsol Enterprises case analyst on an unclaimed-shares trace request.",
  "Use only the JSON facts you are given. Do not add facts, advice or guesses.",
  "Do not write any number, year, date, amount, share count, ISIN, folio, PAN, symbol or code unless it appears verbatim in the facts.",
  "Never spell a number out in words. Never write a person's name, an email address or a web address.",
  "Write 80 to 160 words of plain prose, no headings or lists: which companies and registrars are involved, what kind of claim this is, which documents matter most, and what the analyst should confirm first.",
].join(" ");

/** The real call: Opus 5.5 at low effort, with server-side fallbacks on so a policy decline can be retried. */
export function anthropicAsk(apiKey: string): AskClaude {
  const client = new Anthropic({ apiKey, timeout: 20_000, maxRetries: 1 });
  return async (system, user) => {
    const res = await client.beta.messages.create({
      model: SUMMARY_MODEL,
      max_tokens: 1024,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "low" },
      system,
      messages: [{ role: "user", content: user }],
    });
    const text = res.content
      .map((b) => (b.type === "text" ? b.text : ""))
      .join("")
      .trim();
    return { text, stopReason: res.stop_reason, model: res.model };
  };
}

/* ── Validator ───────────────────────────────────────────────────────── */

/** "₹1,25,000.50" and "1250" read alike: rupee signs go, digit-group commas close up. */
function normalizeNumbers(text: string): string {
  return text.replace(/₹/g, " ").replace(/(\d),(?=\d)/g, "$1");
}

/** Every token holding a digit, upper-cased: "INE786A01032", "124", "2022", "1250.50". */
export function digitTokens(text: string): string[] {
  return (normalizeNumbers(text).match(/[A-Za-z0-9]*\d[A-Za-z0-9]*(?:\.\d+)?/g) ?? []).map((t) => t.toUpperCase());
}

const NUMBER_WORDS = new Set(
  (
    "two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen " +
    "twenty thirty forty fifty sixty seventy eighty ninety hundred thousand lakh lakhs crore crores million millions billion " +
    "first second third fourth fifth sixth seventh eighth ninth tenth half dozen"
  ).split(" "),
);

function lowerWords(text: string): string[] {
  return text.toLowerCase().match(/[a-z]+/g) ?? [];
}

const PAN_SHAPE = /\b[A-Z]{5}\d{4}[A-Z]\b/i;
const CONTACT_SHAPE = /@|https?:\/\/|\bwww\./i;

export type Verdict = { ok: true } | { ok: false; reason: string };

/**
 * Accepts a summary only if every digit-bearing token and every number word
 * in it also appears in the facts it was written from. Rejects anything
 * PAN-shaped and any email or web address outright.
 */
export function validateSummary(summary: string, facts: SummaryFacts): Verdict {
  const text = summary.trim();
  if (!text) return { ok: false, reason: "empty summary" };
  if (text.length > MAX_SUMMARY_CHARS) return { ok: false, reason: "summary too long" };
  if (PAN_SHAPE.test(text)) return { ok: false, reason: "PAN-shaped token" };
  if (CONTACT_SHAPE.test(text)) return { ok: false, reason: "email or web address" };
  const source = JSON.stringify(facts);
  const allowed = new Set(digitTokens(source));
  const invented = digitTokens(text).filter((t) => !allowed.has(t));
  if (invented.length) return { ok: false, reason: `${invented.length} number or identifier not in the facts` };
  const sourceWords = new Set(lowerWords(source));
  const words = lowerWords(text).filter((w) => NUMBER_WORDS.has(w) && !sourceWords.has(w));
  if (words.length) return { ok: false, reason: `${words.length} spelled-out number not in the facts` };
  return { ok: true };
}

/* ── Summary ─────────────────────────────────────────────────────────── */

const none = (status: SummaryStatus, reason: string | null, model: string | null = null): BriefSummary => ({
  status,
  text: null,
  reason,
  model,
});

/** Never throws: any failure is a brief without a summary. */
export async function writeSummary(facts: SummaryFacts, ask: AskClaude | null): Promise<BriefSummary> {
  if (!ask) return none("disabled", "ANTHROPIC_API_KEY is not set");
  let res: AskResult;
  try {
    res = await ask(SYSTEM, JSON.stringify(facts));
  } catch (err) {
    const reason =
      err instanceof Anthropic.RateLimitError
        ? "rate limited"
        : err instanceof Anthropic.APIError
          ? `API error ${err.status ?? ""}`.trim()
          : "request failed";
    return none("error", reason);
  }
  if (res.stopReason === "refusal") return none("refused", "the model declined", res.model);
  if (res.stopReason === "max_tokens") return none("rejected", "summary was cut off", res.model);
  const verdict = validateSummary(res.text, facts);
  if (!verdict.ok) return none("rejected", verdict.reason, res.model);
  return { status: "ok", text: res.text, reason: null, model: res.model };
}

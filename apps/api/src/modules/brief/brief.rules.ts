import {
  DOC_TYPE_LABELS,
  documentChecklist,
  kagEntityFor,
  RTA_DIRECTORY,
  RTA_LABELS,
  type DocType,
  type PhysicalCertStatus,
  type RtaName,
  type ScenarioType,
} from "@finsol/shared";

/**
 * The deterministic half of the staff trace brief: which documents a case
 * needs, who the registrar is, and the company's identifiers. Everything
 * here comes from our own rows, the KAG map and fixed rules; nothing is
 * generated. Staff-only: the brief may name statutory routes.
 */

export type CitationId = "CA2013_S124_5" | "CA2013_S124_6" | "CA2013_S125" | "IEPF_R6" | "IEPF_R7" | "SEBI_LOC_2022";

export interface Citation {
  id: CitationId;
  source: string;
  clause: string;
  /** What the clause says, in plain words. */
  summary: string;
}

/** Statutory sources the brief cites until written SOPs exist. Check the current text before filing. */
export const CITATIONS: Record<CitationId, Citation> = {
  CA2013_S124_5: {
    id: "CA2013_S124_5",
    source: "Companies Act, 2013",
    clause: "Section 124(5)",
    summary: "Dividend left unpaid or unclaimed for seven years in the Unpaid Dividend Account moves to the IEPF.",
  },
  CA2013_S124_6: {
    id: "CA2013_S124_6",
    source: "Companies Act, 2013",
    clause: "Section 124(6)",
    summary:
      "Shares whose dividend went unpaid or unclaimed for seven consecutive years move to the IEPF; the holder can claim them back.",
  },
  CA2013_S125: {
    id: "CA2013_S125",
    source: "Companies Act, 2013",
    clause: "Section 125",
    summary: "Sets up the Investor Education and Protection Fund, from which claimants are refunded.",
  },
  IEPF_R6: {
    id: "IEPF_R6",
    source: "IEPF Authority (Accounting, Audit, Transfer and Refund) Rules, 2016",
    clause: "Rule 6",
    summary: "How a company transfers shares to the IEPF Authority's demat account.",
  },
  IEPF_R7: {
    id: "IEPF_R7",
    source: "IEPF Authority (Accounting, Audit, Transfer and Refund) Rules, 2016",
    clause: "Rule 7",
    summary: "Refund of shares and dividends from the IEPF: the claim in Form IEPF-5, verified by the company.",
  },
  SEBI_LOC_2022: {
    id: "SEBI_LOC_2022",
    source: "SEBI circular SEBI/HO/MIRSD/MIRSD_RTAMB/P/CIR/2022/8 (25 January 2022)",
    clause: "Issuance of securities in dematerialized form in case of investor service requests",
    summary:
      "Duplicate certificates, transmission and similar requests are met with a Letter of Confirmation, credited in demat form only.",
  },
};

export const RELATIONSHIPS = ["SELF", "FAMILY", "AUTHORISED_REPRESENTATIVE", "LEGAL_HEIR"] as const;
export type TraceRelationship = (typeof RELATIONSHIPS)[number];
export type TraceCertificateStatus = "AVAILABLE" | "LOST" | "PARTIAL" | "UNKNOWN";

/** The parts of a trace's decrypted details the rules read. */
export interface TraceFacts {
  relationship: TraceRelationship;
  certificateStatus?: TraceCertificateStatus;
  companies?: string;
}

export interface BriefChecklistItem {
  docType: DocType;
  label: string;
  reason: string;
  beforeFiling: boolean;
}

export interface BriefNote {
  text: string;
  cites: CitationId[];
}

export interface BriefChecklist {
  scenario: ScenarioType;
  items: BriefChecklistItem[];
  notes: BriefNote[];
}

/** An heir's claim is a transmission; everyone else claims as, or for, the living holder. */
export function traceScenario(relationship: TraceRelationship): ScenarioType {
  return relationship === "LEGAL_HEIR" ? "DECEASED_TRANSMISSION" : "STANDARD_IEPF5";
}

/** UNKNOWN or missing plans for certificates in hand, with a note to ask. */
function certStatus(s: TraceCertificateStatus | undefined): PhysicalCertStatus {
  return s === "LOST" || s === "PARTIAL" ? s : "AVAILABLE";
}

export function briefChecklist(facts: TraceFacts): BriefChecklist {
  const scenario = traceScenario(facts.relationship);
  const items = documentChecklist({ scenario, certStatus: certStatus(facts.certificateStatus) }).map((i) => ({
    ...i,
    label: DOC_TYPE_LABELS[i.docType],
  }));
  const notes: BriefNote[] = [
    {
      text: "If the shares or dividends already moved to the IEPF, the claim is filed in Form IEPF-5 and verified by the company.",
      cites: ["CA2013_S124_5", "CA2013_S124_6", "IEPF_R7"],
    },
  ];
  if (facts.certificateStatus === "LOST" || facts.certificateStatus === "PARTIAL")
    notes.push({
      text: "Missing certificates are replaced by a Letter of Confirmation, credited to a demat account, not by new paper.",
      cites: ["SEBI_LOC_2022"],
    });
  if (!facts.certificateStatus || facts.certificateStatus === "UNKNOWN")
    notes.push({ text: "Ask whether the certificates are in hand: this checklist assumes they are.", cites: [] });
  if (facts.relationship === "LEGAL_HEIR")
    notes.push({ text: "Heirs claim by transmission: shares are credited in demat form.", cites: ["SEBI_LOC_2022"] });
  if (facts.relationship === "FAMILY")
    notes.push({
      text: "A living holder claims in their own name. Confirm whether the holder is alive; if not, this is an heir's claim.",
      cites: [],
    });
  if (facts.relationship === "AUTHORISED_REPRESENTATIVE")
    notes.push({
      text: "Get the holder's signed authorisation. The claim and the demat account stay in the holder's name.",
      cites: [],
    });
  return { scenario, items, notes };
}

const MAX_NAMED_COMPANIES = 10;

/** The companies the visitor typed, one per entry. Commas, semicolons, slashes and new lines separate them. */
export function splitCompanies(text: string | undefined): string[] {
  if (!text) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of text.split(/[,;/\n]+/)) {
    const name = part.replace(/\s+/g, " ").trim();
    const key = name.toLowerCase();
    if (name.length < 2 || seen.has(key)) continue;
    seen.add(key);
    out.push(name);
    if (out.length === MAX_NAMED_COMPANIES) break;
  }
  return out;
}

/** A company row with the registrar fields the brief reads. */
export interface CompanyRow {
  id: string;
  slug: string;
  name: string;
  isin: string | null;
  legacyIsins: string[];
  tickerNse: string | null;
  tickerBse: string | null;
  rtaName: RtaName;
  rtaDisplayName: string | null;
  rtaWebsite: string | null;
  registers: { registrar: string | null; registrarBasis: string | null }[];
}

export interface BriefCompany {
  id: string;
  slug: string;
  name: string;
  identifiers: {
    isin: string | null;
    legacyIsins: string[];
    nseSymbol: string | null;
    bseCode: string | null;
    /** Exchange codes from the KAG map. */
    kagCodes: string[];
  };
  rta: {
    code: RtaName;
    label: string;
    /** As the company names its registrar. */
    displayName: string | null;
    website: string | null;
    /** The registrar a source register read from the issuer's page, and where. */
    register: { registrar: string; basis: string | null } | null;
    /** True when no registrar is on record: find it before filing. */
    unknown: boolean;
  };
  kag: { legalName: string; aliases: string[] } | null;
}

export function briefCompany(c: CompanyRow): BriefCompany {
  const kag = kagEntityFor([c.isin, ...c.legacyIsins]);
  const reg = c.registers.find((r) => r.registrar);
  return {
    id: c.id,
    slug: c.slug,
    name: c.name,
    identifiers: {
      isin: c.isin,
      legacyIsins: c.legacyIsins,
      nseSymbol: c.tickerNse,
      bseCode: c.tickerBse,
      kagCodes: kag ? [...kag.codes] : [],
    },
    rta: {
      code: c.rtaName,
      label: RTA_LABELS[c.rtaName],
      displayName: c.rtaDisplayName,
      website: c.rtaWebsite ?? RTA_DIRECTORY[c.rtaName]?.website ?? null,
      register: reg?.registrar ? { registrar: reg.registrar, basis: reg.registrarBasis } : null,
      unknown: c.rtaName === "OTHER" && !c.rtaDisplayName && !reg,
    },
    kag: kag ? { legalName: kag.legalName, aliases: [...kag.aliases] } : null,
  };
}

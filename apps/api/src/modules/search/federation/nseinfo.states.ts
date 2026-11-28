import { isIndianState, STATE_LABELS, type IndianState } from "@finsol/shared";

/**
 * nseinfo.me takes the legacy IEPF state names that `GET /v1/states` lists
 * ("ORISSA", "PONDICHERRY", "OUT OF INDIA"), not our codes. Each of our states
 * maps to one or more groups of names; nseinfo is asked once per group, using
 * the first name of the group that the live list holds. A merged territory
 * has a group for each old name, and a newer state falls back to the state it
 * was filed under before. States not listed here are sent by their name.
 */
const LEGACY: Partial<Record<IndianState, string[][]>> = {
  ODISHA: [["ORISSA", "ODISHA"]],
  PUDUCHERRY: [["PONDICHERRY", "PUDUCHERRY"]],
  UTTARAKHAND: [["UTTARAKHAND", "UTTARANCHAL"]],
  DADRA_AND_NAGAR_HAVELI_AND_DAMAN_AND_DIU: [["DADRA AND NAGAR HAVELI"], ["DAMAN AND DIU"]],
  ANDAMAN_AND_NICOBAR_ISLANDS: [["ANDAMAN AND NICOBAR ISLANDS", "ANDAMAN AND NICOBAR"]],
  DELHI: [["DELHI", "NCT OF DELHI"]],
  TELANGANA: [["TELANGANA", "ANDHRA PRADESH"]],
  LADAKH: [["LADAKH", "JAMMU AND KASHMIR"]],
  OUT_OF_INDIA: [["OUT OF INDIA"]],
};

/**
 * The nseinfo state names to ask for one of our states. `valid` is the live
 * `/v1/states` list; when it is unknown, each group's first name is used.
 * Empty when nseinfo lists none of the names (it is then not asked).
 */
export function nseinfoStates(state: string, valid: ReadonlySet<string> | null): string[] {
  const groups = isIndianState(state)
    ? (LEGACY[state] ?? [[STATE_LABELS[state].toUpperCase()]])
    : [[state.replace(/_/g, " ").trim().toUpperCase()]];
  return groups
    .map((g) => (valid ? g.find((n) => valid.has(n)) : g[0]))
    .filter((n): n is string => Boolean(n));
}

/**
 * The state names in a `/v1/states` answer, whatever its envelope: every
 * string value found in it (a bare list, `{ "states": [...] }`, or objects
 * with a name field). Null when none is found.
 */
export function parseStateList(body: unknown): Set<string> | null {
  const out = new Set<string>();
  const walk = (v: unknown, depth: number) => {
    if (typeof v === "string") {
      const s = v.replace(/\s+/g, " ").trim().toUpperCase();
      if (s && s.length <= 60) out.add(s);
    } else if (depth < 3 && Array.isArray(v)) v.forEach((x) => walk(x, depth + 1));
    else if (depth < 3 && v && typeof v === "object") Object.values(v).forEach((x) => walk(x, depth + 1));
  };
  walk(body, 0);
  return out.size ? out : null;
}

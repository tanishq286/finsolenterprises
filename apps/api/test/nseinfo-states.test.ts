import { describe, expect, it } from "vitest";

import { nseinfoStates, parseStateList } from "../src/modules/search/federation/nseinfo.states.js";

describe("nseinfo state names", () => {
  it("maps our states to nseinfo's legacy names, using the live list when it is known", () => {
    expect(nseinfoStates("ODISHA", null)).toEqual(["ORISSA"]);
    expect(nseinfoStates("PUDUCHERRY", null)).toEqual(["PONDICHERRY"]);
    expect(nseinfoStates("OUT_OF_INDIA", null)).toEqual(["OUT OF INDIA"]);
    expect(nseinfoStates("MAHARASHTRA", null)).toEqual(["MAHARASHTRA"]);
    expect(nseinfoStates("DADRA_AND_NAGAR_HAVELI_AND_DAMAN_AND_DIU", null)).toEqual(["DADRA AND NAGAR HAVELI", "DAMAN AND DIU"]);
    const live = new Set(["ANDHRA PRADESH", "ORISSA", "DAMAN AND DIU"]);
    expect(nseinfoStates("TELANGANA", live)).toEqual(["ANDHRA PRADESH"]);
    expect(nseinfoStates("DADRA_AND_NAGAR_HAVELI_AND_DAMAN_AND_DIU", live)).toEqual(["DAMAN AND DIU"]);
    expect(nseinfoStates("MAHARASHTRA", live)).toEqual([]);
  });

  it("reads the state list from a bare list or an envelope", () => {
    expect(parseStateList(["Orissa", " out of  india "])).toEqual(new Set(["ORISSA", "OUT OF INDIA"]));
    expect(parseStateList({ states: [{ name: "ORISSA" }] })).toEqual(new Set(["ORISSA"]));
    expect(parseStateList({ states: [] })).toBeNull();
  });
});

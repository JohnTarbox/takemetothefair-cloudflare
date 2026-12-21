/**
 * OPE-1884 — the shared ingest venue-mint policy: New England only, and never
 * a bare town name. The specimens are the rows OPE-1882 removed by hand.
 */
import { describe, expect, it } from "vitest";
import { isTownOnlyText, newEnglandStateCode, venueMintPolicyRefusal } from "../venue-mint-policy";

describe("newEnglandStateCode", () => {
  it.each([
    ["ME", "ME"],
    [" ma ", "MA"],
    ["Maine", "ME"],
    ["new  hampshire", "NH"],
    ["Rhode Island", "RI"],
  ])("%s → %s", (input, code) => expect(newEnglandStateCode(input)).toBe(code));

  it.each(["NY", "PA", "IN", "New York", "", "   ", null, undefined, "M"])("%s → null", (input) =>
    expect(newEnglandStateCode(input as string)).toBeNull()
  );
});

describe("venueMintPolicyRefusal — rule 1, New England only", () => {
  it.each([
    ["Former Toys R Us Building", "Clarksville", "IN"],
    ["National Museum of Mathematics", "New York", "NY"],
    ["The Allentown Agri-Plex", "Allentown", "PA"],
  ])("refuses the OPE-1882 specimen %s (%s %s)", (name, city, state) => {
    expect(venueMintPolicyRefusal({ name, city, state })).toBe("state-outside-new-england");
  });

  it("refuses a blank state", () => {
    expect(venueMintPolicyRefusal({ name: "Some Hall", city: "Somewhere", state: "" })).toBe(
      "state-outside-new-england"
    );
  });

  it.each(["ME", "NH", "VT", "MA", "RI", "CT", "Connecticut"])("allows %s", (state) => {
    expect(venueMintPolicyRefusal({ name: "Grange Hall", city: "Union", state })).toBeNull();
  });
});

describe("venueMintPolicyRefusal — rule 2, no town-name venues", () => {
  it.each([
    "Mystic",
    "mystic",
    "Mystic, CT",
    "Mystic CT",
    "Mystic, CT, USA",
    "Mystic, Connecticut",
    "Mystic, Connecticut, United States",
  ])("refuses the name %j in Mystic, CT", (name) => {
    expect(venueMintPolicyRefusal({ name, city: "Mystic", state: "CT" })).toBe("name-is-town-name");
  });

  it("refuses the `newburyport` specimen: address is only the town", () => {
    expect(
      venueMintPolicyRefusal({
        name: "Newburyport Riverfront",
        address: "Newburyport, MA, USA",
        city: "Newburyport",
        state: "MA",
      })
    ).toBe("address-is-town-name");
  });

  it("refuses the `newburyport` row as it was stored (name AND address the town)", () => {
    expect(
      venueMintPolicyRefusal({
        name: "Newburyport",
        address: "Newburyport, MA, USA",
        city: "Newburyport",
        state: "MA",
      })
    ).toBe("name-is-town-name");
  });

  it.each([
    ["Downtown Mystic", "", "Mystic", "CT"],
    ["Downtown Mystic", "Main Street", "Mystic", "CT"],
    ["Newburyport Community Center", "", "Newburyport", "MA"],
    ["Newburyport Community Center", "331 High Street", "Newburyport", "MA"],
    ["Mystic Seaport Museum", "75 Greenmanville Ave", "Mystic", "CT"],
    ["Union Fairgrounds", null, "Union", "ME"],
  ])("KEEPS %s (address %j)", (name, address, city, state) => {
    expect(venueMintPolicyRefusal({ name, address, city, state })).toBeNull();
  });

  it("a blank city cannot make anything town-only", () => {
    expect(isTownOnlyText("Mystic", "", "CT")).toBe(false);
  });
});

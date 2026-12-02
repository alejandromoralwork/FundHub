/**
 * FILE: services/engine/test/name-search.test.ts
 * WHAT IT TESTS: packages/engine-db/src/core/name-search.ts — finding the RCS number of a CSSF / GLEIF-only company
 *   on an LBR results page: core names, branch wordings, strict matching (real names from the register).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { coreName, matchName, searchTermFor } from "@fundhub/engine-db/core/name-search";

test("core names ignore legal forms, (Luxembourg) and punctuation", () => {
  assert.equal(coreName("OGIER GLOBAL (LUXEMBOURG)").core, coreName("Ogier Global (Luxembourg)").core);
  assert.equal(coreName("DINAMIK S.A.").core, "dinamik");
  assert.equal(coreName("ONE CORPORATE S.A R.L.").core, "one corporate");
  assert.equal(coreName("Rothschild & Co Wealth Management").core, "rothschild and co wealth management");
  assert.equal(coreName("NSI LUXEMBOURG PSF S.A.").core, "nsi luxembourg");
});

test("branch wordings are recognised (CSSF, LBR and our parser)", () => {
  for (const n of [
    "Banca March, S.A., Luxembourg Branch",
    "Deutsche Bank A.G., succursale de Luxembourg",
    "DONNER & REUSCHEL AG, Zweigniederlassung Luxemburg",
    "PRIME CAPITAL AG, NIEDERLASSUNG LUXEMBURG",
    "Cecabank, S.A., Branch in Luxembourg",
    "Succursale(s) luxembourgeoise(s) de CEDRUS PARTNERS",
    "CEDRUS PARTNERS – SUCCURSALE LUXEMBOURG",
    "Apex Fund Services (Malta) Limited (Luxembourg branch)",
  ])
    assert.equal(coreName(n).branch, true, n);
  assert.equal(coreName("Banca March Luxembourg S.A.").branch, false);
  assert.equal(coreName("Succursale(s) luxembourgeoise(s) de CEDRUS PARTNERS").core, coreName("CEDRUS PARTNERS – SUCCURSALE LUXEMBOURG").core);
});

test("search text: the core words", () => {
  assert.equal(searchTermFor("Banca March, S.A., Luxembourg Branch"), "banca march");
  assert.equal(searchTermFor("PALMER FUND SERVICES (LUXEMBOURG) S.A."), "palmer fund services");
});

test("matching is strict: same core name and same branch flag, exactly one", () => {
  const page = [
    { rcs: "B286760", name: "Banca March Luxembourg S.A." },
    { rcs: "B999001", name: "Banca March, S.A., Luxembourg Branch" },
  ];
  assert.deepEqual(matchName("Banca March, S.A., Luxembourg Branch", page).rcs, "B999001");
  assert.equal(matchName("Banca March Luxembourg S.A.", page).rcs, "B286760");
  // Similar is not the same.
  assert.equal(matchName("ACCENTURE (LUXEMBOURG) S.à r.l.", [{ rcs: "B79874", name: "Accenture SCA" }]).status, "no_match");
  assert.equal(matchName("CITCO FUND SERVICES (LUXEMBOURG) S.A.", [{ rcs: "B28918", name: "Ci Fund Services S.A." }]).status, "no_match");
  // Two live twins → review; a struck-off twin gives way to the live one.
  assert.equal(matchName("INFLOW", [{ rcs: "B1", name: "Inflow S.A." }, { rcs: "B2", name: "INFLOW S.à r.l." }]).status, "ambiguous");
  const m = matchName("INFLOW", [{ rcs: "B1", name: "Inflow S.A.", status: "struck_off" }, { rcs: "B2", name: "INFLOW S.à r.l." }]);
  assert.equal(m.rcs, "B2");
  assert.ok(m.candidates.length === 2 && m.candidates[0].same);
});

test("a branch matches its parent's bare name on LBR, but never a Luxembourg-only company or a subsidiary", () => {
  assert.equal(matchName("WAYSTONE MANAGEMENT COMPANY (IE) LIMITED - LUXEMBOURG BRANCH", [{ rcs: "B211711", name: "WAYSTONE MANAGEMENT COMPANY (IE) LIMITED" }, { rcs: "B96744", name: "Waystone Management Company (Lux) S.A." }]).rcs, "B211711");
  assert.equal(matchName("BANQUE POPULAIRE ALSACE LORRAINE CHAMPAGNE, Succursale du Luxembourg", [{ rcs: "B271764", name: "BANQUE POPULAIRE ALSACE LORRAINE CHAMPAGNE" }]).rcs, "B271764");
  assert.equal(matchName("Banca March, S.A., Luxembourg Branch", [{ rcs: "B286760", name: "Banca March Luxembourg S.A." }]).status, "no_match");
  assert.equal(matchName("ACME CAPITAL, Luxembourg Branch", [{ rcs: "B1", name: "ACME CAPITAL S.à r.l." }]).status, "no_match");
  assert.equal(matchName("STONEX FINANCIAL EUROPE GMBH-LUXEMBOURG BRANCH", [{ rcs: "B10821", name: "StoneX Financial Europe S.A." }]).status, "no_match");
  assert.equal(matchName("BNP Paribas, succursale de Luxembourg", [{ rcs: "B231078", name: "BNP PARIBAS RAIF" }]).status, "no_match");
  assert.equal(matchName("Agricultural Bank of China, Luxembourg Branch", [{ rcs: "B192273", name: "Agricultural Bank of China (Luxembourg) S.A." }]).status, "no_match");
});

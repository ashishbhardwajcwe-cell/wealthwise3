#!/usr/bin/env node
/**
 * Self-test for the parts of the monthly PMS pipeline that fail silently.
 *
 *   node scripts/pms-pipeline.test.mjs      (or: npm run test:pms)
 *
 * No dependencies, no network, no Sanity. Four things are covered, all of
 * them invisible in a normal run and expensive to get wrong:
 *
 *  - Document identity (./pms-matching.mjs). Re-running the import must not
 *    change the _id of a document that already matches. A changed id doesn't
 *    error — it quietly forks a second copy of ~1,700 documents.
 *  - Month-end dates (./import-shared.mjs). A hardcoded day of 30 imports
 *    perfectly happily and puts the wrong date on the whole site.
 *  - The pins file (./pms-pins.mjs). A pin that silently fails to load takes
 *    the import down with an ambiguity abort a month later.
 *  - The category keyword table (./enrich-pms-categories.mjs). A rule in the
 *    wrong order publishes a WRONG category on the comparison page, which is
 *    worse than the blank it replaced — and nothing about it looks broken.
 *
 * The manager names below are the shape APMI actually publishes: full legal
 * names carrying a "(formerly known as …)" suffix, long enough on their own
 * to fill the old 96-character id budget.
 */

import { strict as assert } from "node:assert";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildExistingIndex,
  legacyStrategyId,
  newStrategyId,
  resolveImportTarget,
  pairKey,
  withFormerName,
} from "./pms-matching.mjs";
import { lastDayOfMonth, monthEndIso } from "./import-shared.mjs";
import { loadPins, applyPins, exactKey } from "./pms-pins.mjs";
import { parseIaReportHtml } from "./apmi-html.mjs";
import {
  AMBIGUOUS,
  CANONICAL_CATEGORIES,
  RULES,
  SCHEMA_CATEGORIES,
  loadOverrides,
  planEnrichment,
  proposeCategory,
} from "./enrich-pms-categories.mjs";

let passed = 0;
const failures = [];
const test = (name, fn) => {
  try {
    fn();
    passed++;
  } catch (err) {
    failures.push({ name, err });
  }
};

const LONG_MANAGER =
  "360 ONE PORTFOLIO MANAGERS LIMITED (FORMERLY KNOWN AS IIFL WEALTH PORTFOLIO MANAGERS LIMITED)";
const row = (manager, strategyName) => ({ manager, strategyName });
const resolve = (r, docs) => resolveImportTarget(r, buildExistingIndex(docs));

/* ---------- the bug ---------- */

test("legacy ids collide once the manager name fills the slug budget", () => {
  const a = legacyStrategyId(LONG_MANAGER, "Multicap Advantage");
  const b = legacyStrategyId(LONG_MANAGER, "Multicap Opportunities");
  assert.equal(a, b, "expected the old scheme to collide (this test documents the bug)");

  // Only the first few characters of the strategy name survive the manager's
  // 93 characters, so any two strategies sharing a short prefix are one id.
  const managerOnly = legacyStrategyId(LONG_MANAGER, "");
  const surviving = a.slice(managerOnly.length).replace(/^-/, "");
  assert.ok(surviving.length <= 5, `expected the strategy to be all but erased, got "${surviving}"`);
});

/* ---------- the new id ---------- */

test("new ids stay distinct for the same colliding strategies", () => {
  const ids = new Set(
    ["Multicap Advantage", "Multicap Opportunities", "Phoenix Portfolio"].map((s) =>
      newStrategyId(LONG_MANAGER, s),
    ),
  );
  assert.equal(ids.size, 3);
});

test("new ids carry both fields and fit Sanity's 128-character id limit", () => {
  const id = newStrategyId(LONG_MANAGER, "Multicap Advantage Growth Approach Series Two");
  assert.ok(id.length <= 128, `id is ${id.length} chars: ${id}`);
  assert.ok(id.includes("360-one"), `manager missing from ${id}`);
  assert.ok(id.includes("multicap"), `strategy missing from ${id}`);
  assert.ok(/-[0-9a-f]{8}$/.test(id), `no hash suffix on ${id}`);
});

test("new ids are deterministic — re-running the same CSV creates the document once", () => {
  assert.equal(
    newStrategyId(LONG_MANAGER, "Multicap Advantage"),
    newStrategyId(LONG_MANAGER, "Multicap Advantage"),
  );
});

test("a strategy name is never truncated away entirely", () => {
  const short = newStrategyId(LONG_MANAGER, "A");
  const other = newStrategyId(LONG_MANAGER, "B");
  assert.notEqual(short, other);
});

/* ---------- the constraint: existing ids must not move ---------- */

test("a row matching an existing document keeps that document's _id, whatever its shape", () => {
  const existing = [
    { _id: "pmsStrategy-hand-made-in-the-studio", manager: "Stallion Asset", strategyName: "Core Fund" },
    { _id: newStrategyId("Neo Asset Management", "Alpha"), manager: "Neo Asset Management", strategyName: "Alpha" },
    {
      _id: legacyStrategyId("Motilal Oswal Asset Management", "Value Migration"),
      manager: "Motilal Oswal Asset Management",
      strategyName: "Value Migration",
    },
  ];
  for (const doc of existing) {
    const target = resolve(row(doc.manager, doc.strategyName), existing);
    assert.equal(target.matchType, "exact", `${doc._id} did not match exactly`);
    assert.equal(target.id, doc._id, `${doc._id} would have been re-pointed to ${target.id}`);
  }
});

test("a whole existing universe resolves to itself — no id moves, nothing is created", () => {
  const managers = [LONG_MANAGER, "Spark Private Wealth Management Limited", "HDFC Asset Management Company Limited"];
  const strategies = ["Multicap Advantage", "Multicap Opportunities", "Phoenix Portfolio", "Contra PMS"];
  // Seeded the way a healthy dataset looks: one document per (manager, strategy).
  const existing = managers.flatMap((m) =>
    strategies.map((s) => ({ _id: newStrategyId(m, s), manager: m, strategyName: s })),
  );
  for (const doc of existing) {
    const target = resolve(row(doc.manager, doc.strategyName), existing);
    assert.equal(target.matchType, "exact");
    assert.equal(target.id, doc._id);
  }
});

test("cosmetic name drift still lands on the same document (no duplicate minted)", () => {
  const existing = [{ _id: "pmsStrategy-self-1234abcd", manager: "Sundaram Alternates", strategyName: "S.E.L.F" }];
  for (const [manager, strategy] of [
    ["Sundaram Alternate Asset Management", "SELF"],
    ["Sundaram Alternates", "PMS SELF Strategy"],
  ]) {
    const target = resolve(row(manager, strategy), existing);
    assert.ok(["exact", "renamed"].includes(target.matchType), `got ${target.matchType}`);
    assert.equal(target.id, existing[0]._id);
  }
});

/* ---------- collision victims ---------- */

test("the strategy holding a collided legacy document keeps it; its siblings get fresh ids", () => {
  // What earlier imports left behind: ONE document under the collided id,
  // holding whichever row was written last. Every one of these strategies
  // derives that same legacy id.
  const siblings = ["Multicap Advantage", "Multicap Opportunities", "Multicap Select"];
  const victimId = legacyStrategyId(LONG_MANAGER, siblings[1]);
  for (const s of siblings) assert.equal(legacyStrategyId(LONG_MANAGER, s), victimId);
  const existing = [{ _id: victimId, manager: LONG_MANAGER, strategyName: siblings[1] }];

  const keeps = resolve(row(LONG_MANAGER, siblings[1]), existing);
  assert.equal(keeps.matchType, "exact");
  assert.equal(keeps.id, victimId, "the strategy the document actually holds must keep it");

  const ids = new Set([victimId]);
  for (const strategy of [siblings[0], siblings[2]]) {
    const target = resolve(row(LONG_MANAGER, strategy), existing);
    assert.equal(target.matchType, "new", `${strategy} should not claim someone else's document`);
    assert.notEqual(target.id, victimId);
    assert.ok(!ids.has(target.id), `${strategy} collided with an id already taken`);
    ids.add(target.id);
  }
});

/* ---------- the ambiguity backstop ---------- */

test("two existing near-duplicates and no exact pair still abort as ambiguous", () => {
  // A pluralised copy and a typo'd copy of the same strategy: both are close
  // enough to the CSV row to be plausible, neither is the row's exact name.
  const existing = [
    { _id: "pmsStrategy-a", manager: "Motilal Oswal Asset Management", strategyName: "Value Migrations" },
    { _id: "pmsStrategy-b", manager: "Motilal Oswal AMC", strategyName: "Value Migraton" },
  ];
  const target = resolve(row("Motilal Oswal Asset Management", "Value Migration"), existing);
  assert.equal(target.matchType, "ambiguous");
  assert.equal(target.candidates.length, 2);
});

test("an exact name pair wins over a merely-similar sibling instead of aborting", () => {
  const existing = [
    { _id: "pmsStrategy-exact", manager: "Trivantage Capital Management India Private Limited", strategyName: "Financial Services Fund" },
    { _id: "pmsStrategy-similar", manager: "Trivantage Capital", strategyName: "Financial Services" },
  ];
  const target = resolve(row("Trivantage Capital Management India Private Limited", "Financial Services Fund"), existing);
  assert.equal(target.matchType, "exact");
  assert.equal(target.id, "pmsStrategy-exact");
});

test("duplicate documents under one name pair are reported, never picked at random", () => {
  const existing = [
    { _id: "pmsStrategy-one", manager: "Neo Asset Management", strategyName: "Alpha" },
    { _id: "pmsStrategy-two", manager: "Neo Asset Management", strategyName: "Alpha" },
  ];
  const target = resolve(row("Neo Asset Management", "Alpha"), existing);
  assert.equal(target.matchType, "ambiguous");
});

/* ---------- pair key ---------- */

test("the pair key cannot be confused across the manager/strategy boundary", () => {
  assert.notEqual(pairKey("Alpha Beta", "Gamma"), pairKey("Alpha", "Beta Gamma"));
});

test("an unmatched row is created under a new id, never the legacy one", () => {
  const target = resolve(row(LONG_MANAGER, "Multicap Advantage"), []);
  assert.equal(target.matchType, "new");
  assert.notEqual(target.id, legacyStrategyId(LONG_MANAGER, "Multicap Advantage"));
});

/* ---------- month-end dates ---------- */

test("month-end is the real last day, in every month and every February", () => {
  const expected = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  expected.forEach((d, i) => assert.equal(lastDayOfMonth(2026, i + 1), d, `month ${i + 1}`));
  assert.equal(lastDayOfMonth(2024, 2), 29, "leap year");
  assert.equal(lastDayOfMonth(2000, 2), 29, "400-year leap rule");
  assert.equal(lastDayOfMonth(1900, 2), 28, "100-year non-leap rule");
});

test("the CSV date is always zero-padded YYYY-MM-DD", () => {
  // The two the old hardcoded `-30` got wrong, and the padding the importer
  // rejects the run over.
  assert.equal(monthEndIso(2026, 7), "2026-07-31");
  assert.equal(monthEndIso(2026, 2), "2026-02-28");
  assert.equal(monthEndIso(2026, 6), "2026-06-30");
  for (let m = 1; m <= 12; m++) assert.match(monthEndIso(2026, m), /^\d{4}-\d{2}-\d{2}$/);
  // argv gives strings, not numbers
  assert.equal(monthEndIso("2026", "7"), "2026-07-31");
});

/* ---------- pins ---------- */

const withPinsFile = (contents, fn) => {
  const dir = mkdtempSync(join(tmpdir(), "pms-pins-"));
  const path = join(dir, "pins.json");
  writeFileSync(path, typeof contents === "string" ? contents : JSON.stringify(contents));
  return fn(loadPins(new URL(`file://${path}`)));
};

test("a pin is found by the normalised name pair, through drift", () => {
  withPinsFile(
    { pins: [{ manager: "Neo Asset Management Private Limited", strategyName: "Club Moderately Conservative", sanityId: "pmsStrategy-neo-cmc" }] },
    (pins) => {
      assert.equal(pins.errors.length, 0);
      assert.equal(pins.resolved.length, 1);
      // Same strategy as APMI might spell it next month.
      const drifted = pairKey("Neo Asset Management Private Limited", "PMS Club Moderately Conservative Strategy");
      assert.equal(pins.byKey.get(drifted)?.sanityId, "pmsStrategy-neo-cmc");
    },
  );
});

test("a pin with no sanityId is reported, never applied", () => {
  withPinsFile(
    { pins: [{ manager: "HDFC Asset Management Company Limited", strategyName: "MF Select", sanityId: "" }] },
    (pins) => {
      assert.equal(pins.resolved.length, 0, "an empty id must not become a pin");
      assert.equal(pins.unresolved.length, 1);
      assert.equal(pins.byKey.size, 0);
    },
  );
});

test("two pins claiming one exact strategy is an error, not a silent last-wins", () => {
  withPinsFile(
    { pins: [
      { manager: "Neo Asset Management", strategyName: "Club Moderate", sanityId: "pmsStrategy-a" },
      { manager: "NEO ASSET  MANAGEMENT", strategyName: " club moderate ", sanityId: "pmsStrategy-b" },
    ] },
    (pins) => {
      assert.equal(pins.errors.length, 1);
      assert.match(pins.errors[0], /duplicates pins\[0\]/);
    },
  );
});

test("two pins pointing at one document is an error", () => {
  withPinsFile(
    { pins: [
      { manager: "DV", strategyName: "Bespoke-Dynamic Debt", sanityId: "pmsStrategy-same" },
      { manager: "DV", strategyName: "Bespoke Dynamic Debt", sanityId: "pmsStrategy-same" },
    ] },
    (pins) => {
      assert.equal(pins.errors.length, 1);
      assert.match(pins.errors[0], /pins\[0\] already claims/);
    },
  );
});

test("the exact key keeps the words and punctuation the pair key strips", () => {
  const pairs = [
    ["Neo Club - Multi Asset Structure Investment Product", "Neo Club - Multi Asset Structure Investment Strategy"],
    ["DVIA Bespoke-Dynamic Debt Portfolio", "DVIA Bespoke Dynamic Debt Portfolio"],
    ["DVIA Bespoke All Weather Portfolio", "DVIA Bespoke All-Weather Portfolio"],
  ];
  for (const [a, b] of pairs) {
    assert.equal(pairKey("M", a), pairKey("M", b), `expected "${a}" / "${b}" to share a pairKey (this test documents the bug)`);
    assert.notEqual(exactKey("M", a), exactKey("M", b), `"${a}" / "${b}" must stay distinct`);
  }
  // Only case and whitespace are forgiven.
  assert.equal(exactKey("DV  Investment", " DVIA  Bespoke\tAll-Weather "), exactKey("dv investment", "dvia bespoke all-weather"));
});

test("sibling pins on one pair key load cleanly and match by exact name only", () => {
  withPinsFile(
    { pins: [
      { manager: "Neo Alt", strategyName: "Club - MAS Investment Product", sanityId: "pmsStrategy-product" },
      { manager: "Neo Alt", strategyName: "Club - MAS Investment Strategy", sanityId: "pmsStrategy-strategy" },
      { manager: "Neo Alt", strategyName: "Core Income", sanityId: "pmsStrategy-core" },
    ] },
    (pins) => {
      assert.deepEqual(pins.errors, []);
      assert.equal(pins.byExact.size, 3);
      assert.ok(!pins.byKey.has(pairKey("Neo Alt", "Club - MAS Investment Product")), "a shared pairKey must not be in byKey");
      assert.equal(pins.byKey.get(pairKey("Neo Alt", "Core Income"))?.sanityId, "pmsStrategy-core", "a lone pin keeps the pair fallback");

      const docs = [row("Neo Alt", "Club - MAS Investment Strategy"), row("Neo Alt", "Club - MAS Investment Product")];
      applyPins(docs, pins);
      assert.equal(docs[0].__pinnedId, "pmsStrategy-strategy");
      assert.equal(docs[1].__pinnedId, "pmsStrategy-product");
    },
  );
});

test("an unpinned sibling is not dragged onto its pinned sibling's document", () => {
  withPinsFile(
    { pins: [{ manager: "DV", strategyName: "DVIA Bespoke All Weather Portfolio", sanityId: "pmsStrategy-allweather" }] },
    (pins) => {
      const pinned = row("DV", "DVIA Bespoke All Weather Portfolio");
      const sibling = row("DV", "DVIA Bespoke All-Weather Portfolio");
      applyPins([sibling, pinned], pins); // sibling first: order must not matter
      assert.equal(pinned.__pinnedId, "pmsStrategy-allweather");
      assert.equal(sibling.__pinnedId, undefined, "the sibling must fall through to the normal matcher");
      assert.equal(pins.resolved[0].matched, 1);
    },
  );
});

test("a lone pin still follows its strategy through drift when nothing matches exactly", () => {
  withPinsFile(
    { pins: [{ manager: "Neo Asset Management Private Limited", strategyName: "Club Moderately Conservative", sanityId: "pmsStrategy-neo-cmc" }] },
    (pins) => {
      const drifted = row("Neo Asset Management Private Limited", "PMS Club Moderately Conservative Strategy");
      applyPins([drifted], pins);
      assert.equal(drifted.__pinnedId, "pmsStrategy-neo-cmc");
      assert.equal(drifted.__pinnedBy, "pins-file");
    },
  );
});

test("a pair-fallback pin catching two rows is counted, so TOO BROAD still fires", () => {
  withPinsFile(
    { pins: [{ manager: "M", strategyName: "Core", sanityId: "pmsStrategy-core" }] },
    (pins) => {
      applyPins([row("M", "Core Fund"), row("M", "Core Strategy")], pins);
      assert.equal(pins.resolved[0].matched, 2);
    },
  );
});

test("a CSV sanityId wins, and its pin neither re-pins it nor drags a sibling", () => {
  withPinsFile(
    { pins: [{ manager: "DV", strategyName: "Bespoke-Dynamic Debt", sanityId: "pmsStrategy-from-file" }] },
    (pins) => {
      const csvPinned = { ...row("DV", "Bespoke-Dynamic Debt"), __pinnedId: "pmsStrategy-from-csv", __pinnedBy: "csv" };
      const sibling = row("DV", "Bespoke Dynamic Debt");
      applyPins([csvPinned, sibling], pins);
      assert.equal(csvPinned.__pinnedId, "pmsStrategy-from-csv");
      assert.equal(csvPinned.__pinnedBy, "csv");
      assert.equal(sibling.__pinnedId, undefined);
      assert.equal(pins.resolved[0].matched, 0);
      assert.equal(pins.resolved[0].overridden, 1, "reported as overridden, not as an unmatched rename");
    },
  );
});

test("a malformed pins file fails loudly instead of importing unpinned", () => {
  withPinsFile("{ not json", (pins) => {
    assert.equal(pins.errors.length, 1);
    assert.match(pins.errors[0], /not valid JSON/);
  });
  withPinsFile({ pins: "nope" }, (pins) => assert.match(pins.errors[0], /must have a "pins" array/));
  withPinsFile({ pins: [{ manager: "Only A Manager", sanityId: "x" }] }, (pins) => {
    assert.match(pins.errors[0], /both required/);
  });
});

test("a missing pins file is fine — not every project has ambiguous rows", () => {
  const pins = loadPins(new URL("file:///nonexistent/pms-pins.json"));
  assert.equal(pins.errors.length, 0);
  assert.equal(pins.resolved.length, 0);
});

test("the committed pins file parses and every entry is well-formed", () => {
  const pins = loadPins();
  assert.deepEqual(pins.errors, [], "scripts/pms-pins.json is broken");
  for (const p of [...pins.resolved, ...pins.unresolved]) {
    assert.ok(p.manager && p.strategyName, "every entry needs both names");
  }
});

test("October 2026: the committed pins resolve every once-ambiguous row to its own document", () => {
  // The rows that aborted the 2026-10-31 dry run with "ambiguous 11", against
  // the documents September's import left in Sanity (Neo still under its old
  // manager name). Every row is pinned, and no two rows share a document.
  const OLD_NEO = "Neo Asset Management Private Limited";
  const NEO = "Neo Alternatives Asset Managers Private Limited";
  const DV = "DV INVESTMENT ADVISORS LLP";
  const ONE = "360 One Portfolio Managers Limited (Formerly Known As Iifl Wealth Portfolio Managers Limited)";
  const neoNames = [
    "Neo Club - Multi Asset Structure Investment Product",
    "Neo Club - Multi Asset Structure Investment Strategy",
    "Neo Club - Multi Asset Structure Investment Strategy - Moderately Conservative Portfolio",
    "Neo Club - Multi Asset Structure Investment Strategy - Neo Eka Arista (Conservative) PMS",
    "Neo Club - Multi Asset Structure Investment Strategy - Moderately Aggressive portfolio",
    "Neo Club - Multi Asset Structure Investment Strategy - Moderate Portfolio",
    "Neo Club - Multi Asset Structure Investment Strategy - Aggressive portfolio",
    "Neo - Club Multi Asset Structure Investment Strategy - Debt (Moderate)",
  ];
  const pins = loadPins();
  assert.deepEqual(pins.errors, []);
  const idFor = (m, s) => pins.byExact.get(exactKey(m, s))?.sanityId;

  const existing = [
    ...neoNames.map((s) => ({ _id: idFor(NEO, s), manager: OLD_NEO, strategyName: s })),
    { _id: idFor(DV, "DVIA Bespoke-Dynamic Debt Portfolio"), manager: DV, strategyName: "DVIA Bespoke-Dynamic Debt Portfolio" },
    { _id: idFor(DV, "DVIA Bespoke All Weather Portfolio"), manager: DV, strategyName: "DVIA Bespoke All Weather Portfolio" },
    { _id: idFor(ONE, "360 ONE Open - Enhancer Series - Hybrid Enhancer"), manager: ONE, strategyName: "360 ONE Open - Enhancer Series - Hybrid Enhancer" },
  ];
  for (const d of existing) assert.ok(d._id, `no committed pin for ${d.strategyName}`);
  const docs = [
    ...neoNames.map((s) => row(NEO, s)),
    row(DV, "DVIA Bespoke-Dynamic Debt Portfolio"),
    row(DV, "DVIA Bespoke Dynamic Debt Portfolio"),
    row(DV, "DVIA Bespoke All Weather Portfolio"),
    row(DV, "DVIA Bespoke All-Weather Portfolio"),
    row(ONE, "360 ONE Open - Enhancer Series - Hybrid Enhancer"),
    row(ONE, "360 ONE Open - Enhancer Series - Liquid Enhancer"),
  ];
  applyPins(docs, pins);
  const claimed = new Map();
  for (const d of docs) {
    assert.ok(d.__pinnedId, `${d.strategyName} is unpinned`);
    assert.ok(!claimed.has(d.__pinnedId), `${d.strategyName} and ${claimed.get(d.__pinnedId)} both write ${d.__pinnedId}`);
    claimed.set(d.__pinnedId, d.strategyName);
  }
  // Every existing document is still owned by the row carrying its exact name.
  for (const e of existing) assert.equal(claimed.get(e._id), e.strategyName);
  // And the three October newcomers each get a document of their own.
  assert.equal(claimed.size, existing.length + 3);
});

/* ---------- APMI table parsing ---------- */

const apmiTable = (headers, rows) =>
  `<table><thead><tr>${headers.map((h) => (h.startsWith("<!--") ? h : `<th>${h}</th>`)).join("")}</tr></thead><tbody>` +
  rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("") + "</tbody></table>";
const APMI_HEAD = ["PMS Provider Name", "IA Name", "AUM <br>(in INR Cr.)", "1 Month ", "3 Months ", "6 Months "];
const APMI_TAIL = ["1 Year", "2 Years", "3 Years", "4 Years", "5 Years", "Since <br> Inception"];

test("APMI: the commented-out 9 Months column is ignored, every window lands in its own column", () => {
  const html = apmiTable([...APMI_HEAD, "<!-- <th>9 Months </th>-->", ...APMI_TAIL], [
    ["Stallion Asset Private Limited", "STALLION ASSET CORE FUND", "10,673.62", "-4.36", "0.97", "13.71", "11.20", "8.57", "29.83", "30.62", "22.89", "27.26"],
    ["Growthfiniti Wealth Pvt Ltd", "GROWTHFINITI FOCUS 10", "2.13", "5.28", "2.26", "NA", "NA", "NA", "NA", "NA", "NA", "6.79"],
  ]);
  const { records, errors } = parseIaReportHtml(html);
  assert.deepEqual(errors, []);
  assert.equal(records.length, 2);
  assert.deepEqual(
    [records[0].aumCr, records[0].m1, records[0].m3, records[0].m6, records[0].y1, records[0].y3, records[0].y5, records[0].si],
    ["10673.62", "-4.36", "0.97", "13.71", "11.20", "29.83", "22.89", "27.26"],
  );
  assert.equal(records[1].m6, "", "APMI's NA is no figure");
  assert.equal(records[1].si, "6.79");
});

test("APMI: if the 9 Months column comes back, 1Y still reads 1 Year (no silent shift)", () => {
  const html = apmiTable([...APMI_HEAD, "9 Months ", ...APMI_TAIL], [
    ["M", "S", "100", "1", "3", "6", "9", "12", "24", "36", "48", "60", "99"],
  ]);
  const { records, errors } = parseIaReportHtml(html);
  assert.deepEqual(errors, []);
  assert.equal(records[0].m6, "6");
  assert.equal(records[0].y1, "12", "1Y must not pick up the 9-month figure");
  assert.equal(records[0].si, "99");
});

test("APMI: an unrecognised header or a short row stops the read instead of shifting columns", () => {
  const renamed = apmiTable([...APMI_HEAD.slice(0, 3), "One Month", ...APMI_HEAD.slice(4), ...APMI_TAIL], []);
  assert.match(parseIaReportHtml(renamed).errors.join(), /column m1 matched 0/);
  const short = apmiTable([...APMI_HEAD, ...APMI_TAIL], [["M", "S", "100", "1", "3", "6", "12", "24", "36", "48", "99"]]);
  assert.match(parseIaReportHtml(short).errors.join(), /row has 11 cells, header has 12/);
});

/* ---------- category enrichment ---------- */

const cat = (name) => proposeCategory(name).category;

test("cap bands are read off the name in every spelling APMI uses", () => {
  for (const n of ["Small Cap Portfolio", "Smallcap Opportunities", "Small-Cap Fund"]) {
    assert.equal(cat(n), "Smallcap", n);
  }
  assert.equal(cat("Mid Cap Strategy"), "Midcap");
  assert.equal(cat("Large Cap Fund"), "Largecap");
  assert.equal(cat("Flexi Cap Approach"), "Flexicap");
  assert.equal(cat("Multi Cap Advantage"), "Multicap");
  assert.equal(cat("Multi Asset Allocation Fund"), "Multi-Asset");
});

test("'Mid & Small' is ambiguous, never Smallcap", () => {
  // The whole reason this rule is first: without it these match " small cap "
  // and get published as smallcap strategies, which they are not.
  for (const n of ["Mid & Small Cap Approach", "Mid and Small Cap Portfolio", "SMID Fund"]) {
    assert.equal(cat(n), AMBIGUOUS, n);
  }
});

test("word boundaries hold — Quantum is not Quant, Values is not Value", () => {
  assert.equal(cat("Quantum Long Term Equity"), null);
  assert.equal(cat("Quant Fund"), "Quant");
  assert.equal(cat("Our Values Portfolio"), null);
  assert.equal(cat("Deep Value Portfolio"), "Value");
});

test("cap bands outrank the style labels that sit last", () => {
  // "Small Cap Value" is a smallcap strategy. Ordering these the other way
  // round is the single easiest way to mislabel a large slice of the feed.
  assert.equal(cat("Small Cap Value Fund"), "Smallcap");
  assert.equal(cat("Quant Growth Fund"), "Quant");
  assert.equal(cat("Multi Asset Growth Strategy"), "Multi-Asset");
  assert.equal(cat("Equity & Debt Portfolio"), "Hybrid", "hybrid must outrank debt");
});

test("an unmatched name proposes nothing at all", () => {
  for (const n of ["India Opportunities", "Core Fund", "Bluechip Portfolio", "Banking Leaders"]) {
    assert.equal(cat(n), null, n);
  }
});

test("every rule proposes a canonical value", () => {
  for (const rule of RULES) {
    assert.ok(
      rule.category === AMBIGUOUS || CANONICAL_CATEGORIES.includes(rule.category),
      `${rule.category} is not canonical`,
    );
  }
  for (const value of SCHEMA_CATEGORIES) {
    assert.ok(CANONICAL_CATEGORIES.includes(value), `${value} is in the schema but not canonical`);
  }
});

test("planEnrichment never proposes over an existing category", () => {
  const overrides = { byKey: new Map() };
  const docs = [
    { _id: "a", _rev: "1", manager: "M", strategyName: "Small Cap Fund", category: "Largecap" },
    { _id: "b", _rev: "1", manager: "M", strategyName: "Small Cap Fund II" },
  ];
  const rows = planEnrichment(docs, overrides);
  assert.equal(rows[0].outcome, "already-categorised");
  assert.equal(rows[1].outcome, "would-set");
  assert.equal(rows[1].proposed, "Smallcap");
});

test("a value outside the Sanity option list is blocked, not written", () => {
  const overrides = { byKey: new Map() };
  const docs = [{ _id: "a", _rev: "1", manager: "M", strategyName: "Flexi Cap Fund" }];
  assert.equal(planEnrichment(docs, overrides)[0].outcome, "blocked-by-schema");
  assert.equal(
    planEnrichment(docs, overrides, { allowNewCategories: true })[0].outcome,
    "would-set",
  );
});

test("an override beats the keyword table", () => {
  const overrides = { byKey: new Map([[pairKey("M", "Small Cap Fund"), { category: "Thematic" }]]) };
  const docs = [{ _id: "a", _rev: "1", manager: "M", strategyName: "Small Cap Fund" }];
  const [row] = planEnrichment(docs, overrides);
  assert.equal(row.proposed, "Thematic");
  assert.equal(row.token, "override");
});

test("the committed overrides file parses and every entry is well-formed", () => {
  const o = loadOverrides();
  assert.deepEqual(o.errors, [], "scripts/pms-category-overrides.json is broken");
  for (const e of [...o.resolved, ...o.unresolved]) {
    assert.ok(e.manager && e.strategyName, "every entry needs both names");
  }
});

/* ---------- former names (old /pms URLs redirect) ---------- */

test("a rename records the old name, once, and never the current one", () => {
  assert.deepEqual(withFormerName(undefined, "Reverse Research", "Prodigy Growth Strategy"), ["Reverse Research"]);
  assert.deepEqual(withFormerName(["Reverse Research"], "Reverse Research", "Prodigy Growth Strategy"), ["Reverse Research"]);
  assert.deepEqual(withFormerName([], "Same Name", " Same Name "), []);
});

test("earlier names are carried forward and never dropped", () => {
  // A second rename keeps the first one: links to either old URL must still land.
  assert.deepEqual(withFormerName(["A"], "B", "C"), ["A", "B"]);
  // No previous name (not a deliberate match): the list still survives the createOrReplace.
  assert.deepEqual(withFormerName(["A"], null, "C"), ["A"]);
  // A strategy renamed BACK to an old name doesn't keep that name as an alias of itself.
  assert.deepEqual(withFormerName(["A", "B"], "B", "A"), ["B"]);
});

/* ---------- report ---------- */

for (const f of failures) {
  console.error(`  ✗ ${f.name}`);
  console.error(`      ${f.err.message.split("\n")[0]}`);
}
console.log(`${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);

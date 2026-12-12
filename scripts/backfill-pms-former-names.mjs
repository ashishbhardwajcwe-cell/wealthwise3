#!/usr/bin/env node
/**
 * One-time backfill: record the earlier names of strategies that were renamed
 * BEFORE the importer started keeping them (formerNames / formerManagers), so
 * their old /pms/<slug> and /pms/amc/<slug> URLs redirect instead of 404ing.
 *
 *   node scripts/backfill-pms-former-names.mjs            # dry run, writes nothing
 *   node scripts/backfill-pms-former-names.mjs --apply    # patch Sanity
 *
 * Evidence, deliberately narrow: only pins in scripts/pms-pins.json whose note
 * records a rename ("renamed"), and the old name is the NEWEST listing of that
 * document id in the monthly archives (scripts/archive/pms-*.csv) under a name
 * different from today's. The
 * archives alone are not trusted: before the collision fix some ids held a
 * different strategy's data in earlier months, and an alias built from that
 * would redirect a visitor to the wrong strategy.
 *
 * Idempotent: names already on the document are kept, nothing is removed.
 * From the next import on, scripts/import-pms.mjs records renames itself.
 */

import { readFileSync, readdirSync } from "node:fs";
import { parseCsv, requireSanityEnv, sanityQuery, sanityMutate } from "./import-shared.mjs";
import { withFormerName } from "./pms-matching.mjs";

const apply = process.argv.includes("--apply");
const env = requireSanityEnv({ write: apply });

const pins = JSON.parse(readFileSync(new URL("./pms-pins.json", import.meta.url), "utf8")).pins ?? [];
const renamePins = pins.filter((p) => p?.sanityId && /renamed/i.test(p.note ?? ""));

// id → every { manager, strategyName, file } the archives hold for it, oldest first.
const archiveDir = new URL("./archive/", import.meta.url);
const archives = readdirSync(archiveDir).filter((f) => /^pms-\d{4}-\d{2}-\d{2}\.csv$/.test(f)).sort();
const seen = new Map();
for (const f of archives) {
  const [header, ...rows] = parseCsv(readFileSync(new URL(f, archiveDir), "utf8"));
  const col = (name) => header.indexOf(name);
  for (const r of rows) {
    const row = { sanityId: r[col("sanityId")], manager: r[col("manager")], strategyName: r[col("strategyName")] };
    if (!row.sanityId) continue;
    if (!seen.has(row.sanityId)) seen.set(row.sanityId, []);
    seen.get(row.sanityId).push({ manager: row.manager, strategyName: row.strategyName, file: f });
  }
}

const ids = renamePins.map((p) => p.sanityId);
const docs = await sanityQuery(env, `*[_id in ${JSON.stringify(ids)}]{ _id, strategyName, manager, formerNames, formerManagers }`);
const byId = new Map(docs.map((d) => [d._id, d]));

const patches = [];
for (const pin of renamePins) {
  const doc = byId.get(pin.sanityId);
  // The newest archived listing under a different name — the name it had
  // just before the rename (a rename landed in October is already the new
  // name in October's own archive, so "newest archive" alone would miss it).
  const old = (seen.get(pin.sanityId) ?? [])
    .filter((r) => r.manager !== doc?.manager || r.strategyName !== doc?.strategyName)
    .at(-1);
  if (!doc || !old) continue;
  const formerNames = withFormerName(doc.formerNames, old.strategyName, doc.strategyName);
  const formerManagers = withFormerName(doc.formerManagers, old.manager, doc.manager);
  const same = (a = [], b = []) => a.length === b.length && a.every((x, i) => x === b[i]);
  if (same(formerNames, doc.formerNames ?? []) && same(formerManagers, doc.formerManagers ?? [])) continue;
  patches.push({ doc, old, formerNames, formerManagers });
}

console.log(`${renamePins.length} rename pins · ${patches.length} document(s) to patch${apply ? "" : " (dry run)"}:`);
for (const p of patches) {
  console.log(`  • ${p.doc.manager} — ${p.doc.strategyName}  [${p.doc._id}]`);
  if (p.formerNames.length) console.log(`      formerNames    ${JSON.stringify(p.formerNames)}`);
  if (p.formerManagers.length) console.log(`      formerManagers ${JSON.stringify(p.formerManagers)}`);
  console.log(`      from ${p.old.file}`);
}

if (!apply) {
  console.log("\nDry run — nothing written. Re-run with --apply to patch Sanity.");
  process.exit(0);
}
if (patches.length) {
  await sanityMutate(env, patches.map((p) => ({
    patch: {
      id: p.doc._id,
      set: {
        ...(p.formerNames.length ? { formerNames: p.formerNames } : {}),
        ...(p.formerManagers.length ? { formerManagers: p.formerManagers } : {}),
      },
    },
  })));
}
console.log(`\nPatched ${patches.length} document(s) in ${env.projectId}/${env.dataset}.`);

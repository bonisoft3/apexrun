import { suite } from "./battery.ts";
const testCase = suite({ id: "retained-edge", host: "pglite", origin: "authored" });

import assert from "node:assert/strict";
import { edgeDatabase } from "@bonisoft3/mecha/packages/machine-test/workerd.ts";
import { pljsTier } from "@bonisoft3/mecha/packages/mecha-browser/fence.ts";
import { applyScripts, ChangedScript, digest, recordScripts } from "@bonisoft3/mecha/packages/pglite-workerd/scripts.ts";

testCase("a retained edge directory carries its baseline and actors through the engine upgrade", async () => {
  const { migrations } = JSON.parse(await Deno.readTextFile(new URL("../.pronto/shell/index.json", import.meta.url))) as { migrations: string[] };
  const root = new URL("../", import.meta.url);
  const scripts = migrations
    .map((rel) => ({ name: rel.split("/").pop()!, url: new URL(rel, root) }))
    .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const byName = new Map(scripts.map((s) => [s.name, s.url]));
  const baseline = await Promise.all(["003_rls.sql", "004_types.sql", "016_mecha_actors.sql"].map(async (name) => ({ name, sql: await Deno.readTextFile(byName.get(name)!) })));
  assert.equal(await digest(baseline[1].sql), "264ee1fabf9b00574b7ed8b475b2d6cf86e184a38de62ae110663f02e16f9697", "even a comment rename in 004_types.sql invalidates retained directories before forward migrations run");
  const upgrade = { name: "017_xstate_engines", sql: await Deno.readTextFile(new URL("../services/database/sql/017_xstate_engines.sql", import.meta.url)) };
  const mecha = { name: "018_mecha_engines", sql: await Deno.readTextFile(new URL("../services/database/sql/018_mecha_engines.sql", import.meta.url)) };
  const rule = { name: "019_rule_argument_engines", sql: await Deno.readTextFile(new URL("../services/database/sql/019_rule_argument_engines.sql", import.meta.url)) };
  const transition = { name: "020_transition_engines", sql: await Deno.readTextFile(new URL("../services/database/sql/020_transition_engines.sql", import.meta.url)) };
  const afterTimers = { name: "021_after_timers", sql: await Deno.readTextFile(new URL("../services/database/sql/021_after_timers.sql", import.meta.url)) };
  const strict = { name: "022_strict_engines", sql: await Deno.readTextFile(new URL("../services/database/sql/022_strict_engines.sql", import.meta.url)) };
  const sesEngines = { name: "023_ses_engines", sql: await Deno.readTextFile(new URL("../services/database/sql/023_ses_engines.sql", import.meta.url)) };
  const current = { name: "024_cached_engines", sql: await Deno.readTextFile(new URL("../services/database/sql/024_cached_engines.sql", import.meta.url)) };
  const db = await edgeDatabase();
  try {
    for (const s of scripts) await db.exec(pljsTier(await Deno.readTextFile(s.url)));
    const id = "00000000-0000-0000-0000-000000000096";
    await db.query("INSERT INTO hybrid_apexrun_presence.instance (id, version, revision, state) VALUES ($1, 1, 4, $2::jsonb)", [id, JSON.stringify({phase: "visible", name: "RACER", leases: [], until: 0})]);
    await db.query("INSERT INTO hybrid_apexrun_presence.member (instance_id, actor, seat) VALUES ($1, $1, 'owner')", [id]);
    await db.query("INSERT INTO hybrid_apexrun_presence.receipt (instance_id, actor, command_id, request, result, now) VALUES ($1, $1, 'kept', '{}'::jsonb, '{}'::jsonb, 12)", [id]);
    // The upgrades keep the retained instance as it was, but for the deadline
    // field the visible state's timer replaced.
    const snapshot = () => db.query("SELECT (SELECT jsonb_agg(to_jsonb(i) #- '{state,until}') FROM hybrid_apexrun_presence.instance i) AS instances, (SELECT jsonb_agg(to_jsonb(m)) FROM hybrid_apexrun_presence.member m) AS members, (SELECT jsonb_agg(to_jsonb(r)) FROM hybrid_apexrun_presence.receipt r) AS receipts");
    const before = (await snapshot()).rows;
    await recordScripts(db, baseline);
    await assert.rejects(() => applyScripts(db, [baseline[0], { ...baseline[1], sql: baseline[1].sql + "\n" }, baseline[2], upgrade], () => {}), ChangedScript);
    assert.deepEqual(await applyScripts(db, [...baseline, upgrade], () => {}), [upgrade.name]);
    assert.deepEqual((await snapshot()).rows, before);
    assert.deepEqual(await applyScripts(db, [...baseline, upgrade, mecha], () => {}), [mecha.name]);
    assert.deepEqual((await snapshot()).rows, before);
    assert.deepEqual(await applyScripts(db, [...baseline, upgrade, mecha, rule], () => {}), [rule.name]);
    assert.deepEqual((await snapshot()).rows, before);
    assert.deepEqual(await applyScripts(db, [...baseline, upgrade, mecha, rule, transition], () => {}), [transition.name]);
    assert.deepEqual((await snapshot()).rows, before);
    assert.deepEqual(await applyScripts(db, [...baseline, upgrade, mecha, rule, transition, afterTimers], () => {}), [afterTimers.name]);
    assert.deepEqual((await snapshot()).rows, before);
    assert.deepEqual(await applyScripts(db, [...baseline, upgrade, mecha, rule, transition, afterTimers, strict], () => {}), [strict.name]);
    assert.deepEqual((await snapshot()).rows, before);
    assert.deepEqual(await applyScripts(db, [...baseline, upgrade, mecha, rule, transition, afterTimers, strict, sesEngines], () => {}), [sesEngines.name]);
    assert.deepEqual((await snapshot()).rows, before);
    assert.deepEqual(await applyScripts(db, [...baseline, upgrade, mecha, rule, transition, afterTimers, strict, sesEngines, current], () => {}), [current.name]);
    assert.deepEqual((await snapshot()).rows, before);
    assert.deepEqual(await applyScripts(db, [...baseline, upgrade, mecha, rule, transition, afterTimers, strict, sesEngines, current], () => {}), []);
    assert.deepEqual((await db.query("SELECT lanname AS engine FROM pg_proc JOIN pg_language ON prolang = pg_language.oid WHERE pg_proc.oid = 'hybrid_apexrun_presence.engine(jsonb)'::regprocedure")).rows, [{ engine: "plv8" }]);
  } finally { await db.close(); }
});

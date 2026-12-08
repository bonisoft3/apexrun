import { suite } from "./battery.ts";
const testCase = suite({ id: "retained-native.integration", host: "postgres-docker", origin: "authored", isolation: "shared" });

import { assertEquals } from "@std/assert";
import { DATABASE, run, uuid } from "./mecha-database.ts";

testCase({ name: "retained native actors and engine behavior survive the runtime upgrade", sanitizeOps: false, sanitizeResources: false, fn: async () => {
  const container = `apexrun-upgrade-${crypto.randomUUID().slice(0, 8)}`;
  const started = await run("docker", ["run", "-d", "--rm", "--name", container, "-e", "POSTGRES_PASSWORD=proof", DATABASE]);
  if (!started.ok) throw new Error(started.err);
  const sql = async (source: string) => {
    const result = await run("docker", ["exec", "-i", container, "psql", "-qtAX", "-v", "ON_ERROR_STOP=1", "-U", "postgres"], source);
    if (!result.ok) throw new Error(result.err);
    return result.out;
  };
  let bodyError: unknown;
  let hasBodyError = false;
  let stopError: unknown;
  try {
    for (let i = 0; ; i++) {
      if ((await run("docker", ["exec", container, "pg_isready", "-h", "127.0.0.1", "-qU", "postgres"])).ok) break;
      if (i >= 60) throw new Error("PostgreSQL did not start");
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const { migrations } = JSON.parse(await Deno.readTextFile(new URL("../.pronto/shell/index.json", import.meta.url))) as { migrations: string[] };
    const root = new URL("../", import.meta.url);
    const scripts = migrations
      .map((rel) => ({ name: rel.split("/").pop()!, url: new URL(rel, root) }))
      .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const s of scripts) await sql(await Deno.readTextFile(s.url));
    const id = uuid(96);
    const state = {phase: "visible", name: "RACER", leases: [{id, until: 40000}], until: 40000};
    await sql(`INSERT INTO hybrid_apexrun_presence.instance (id, version, revision, state) VALUES ('${id}', 1, 4, '${JSON.stringify(state)}');
      INSERT INTO hybrid_apexrun_presence.member (instance_id, actor, seat) VALUES ('${id}', '${id}', 'owner');
      INSERT INTO hybrid_apexrun_presence.receipt (instance_id, actor, command_id, request, result, now) VALUES ('${id}', '${id}', 'kept', '{}', '{}', 12);
      SELECT hybrid_apexrun_presence.arm(i) FROM hybrid_apexrun_presence.instance i WHERE id = '${id}';`);
    const snapshot = () => sql(`SELECT jsonb_build_object(
      'instance', (SELECT to_jsonb(i) FROM hybrid_apexrun_presence.instance i WHERE id = '${id}'),
      'members', (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.actor) FROM hybrid_apexrun_presence.member m WHERE instance_id = '${id}'),
      'receipts', (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.command_id) FROM hybrid_apexrun_presence.receipt r WHERE instance_id = '${id}'),
      'schedules', (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.name) FROM schedule s WHERE s.emits_entity = 'machine_timer_tick' AND s.emits_values @> jsonb_build_object('machine', 'apexrun_presence', 'row', jsonb_build_object('id', '${id}')))
    )::text`);
    const input = {state, event: {kind: "hide", payload: {}}, viewers: ["owner"], context: {actor: "owner", tier: "omnishell", now: 1000}};
    const step = () => sql(`SELECT hybrid_apexrun_presence.engine('${JSON.stringify(input)}'::jsonb)::text`);
    const before = await snapshot(), oldAnswer = await step();
    await sql(await Deno.readTextFile(new URL("../services/database/sql/017_xstate_engines.sql", import.meta.url)));
    assertEquals(await snapshot(), before);
    assertEquals(await step(), oldAnswer);
    await sql(await Deno.readTextFile(new URL("../services/database/sql/018_mecha_engines.sql", import.meta.url)));
    assertEquals(await snapshot(), before);
    assertEquals(await step(), oldAnswer);
    await sql(await Deno.readTextFile(new URL("../services/database/sql/019_rule_argument_engines.sql", import.meta.url)));
    assertEquals(await snapshot(), before);
    assertEquals(await step(), oldAnswer);
    await sql(await Deno.readTextFile(new URL("../services/database/sql/020_transition_engines.sql", import.meta.url)));
    assertEquals(await snapshot(), before);
    assertEquals(await step(), oldAnswer);
    // The timers become XState's after: the instance keeps all but the
    // deadline the ticker followed, and its timer the instant that named.
    await sql(await Deno.readTextFile(new URL("../services/database/sql/021_after_timers.sql", import.meta.url)));
    type Snapshot = { instance: { state: Record<string, unknown> }; schedules: { due_at: string; emits_values: Record<string, unknown> }[] };
    const kept = JSON.parse(before) as Snapshot, moved = JSON.parse(await snapshot()) as Snapshot;
    const { until: _, ...rest } = kept.instance.state;
    assertEquals(moved.instance, { ...kept.instance, state: rest });
    assertEquals(moved.schedules.map((s) => [s.due_at, s.emits_values]), [[kept.schedules[0].due_at, { machine: "apexrun_presence", row: { id }, state: "visible", delay: "30000" }]]);
    const hidden = JSON.parse(await sql(`SELECT hybrid_apexrun_presence.engine('${JSON.stringify({ ...input, state: rest })}'::jsonb)::text`));
    assertEquals([hidden.kind, hidden.state.phase, hidden.actions], ["accepted", "hidden", [{ type: "xstate.cancel", params: { sendId: "xstate.after.30000.visible" } }]]);
    const timedSnapshot = await snapshot();
    await sql(await Deno.readTextFile(new URL("../services/database/sql/022_strict_engines.sql", import.meta.url)));
    assertEquals(await snapshot(), timedSnapshot);
    assertEquals(JSON.parse(await sql(`SELECT hybrid_apexrun_presence.engine('${JSON.stringify({ ...input, state: rest })}'::jsonb)::text`)), hidden);
    await sql(await Deno.readTextFile(new URL("../services/database/sql/023_ses_engines.sql", import.meta.url)));
    assertEquals(await snapshot(), timedSnapshot);
    assertEquals(JSON.parse(await sql(`SELECT hybrid_apexrun_presence.engine('${JSON.stringify({ ...input, state: rest })}'::jsonb)::text`)), hidden);
    await sql(await Deno.readTextFile(new URL("../services/database/sql/024_cached_engines.sql", import.meta.url)));
    assertEquals(await snapshot(), timedSnapshot);
    assertEquals(JSON.parse(await sql(`SELECT hybrid_apexrun_presence.engine('${JSON.stringify({ ...input, state: rest })}'::jsonb)::text`)), hidden);
    // The migrate step ends with the emitted engines, whichever upgrade ran last.
    await sql(await Deno.readTextFile(new URL("../.pronto/database/pgroll/engines.sql", import.meta.url)));
    assertEquals(JSON.parse(await snapshot()), moved);
    const tracedHidden = JSON.parse(await sql(`SELECT hybrid_apexrun_presence.engine('${JSON.stringify({ ...input, state: rest })}'::jsonb)::text`));
    assertEquals([tracedHidden.kind, tracedHidden.state.phase, tracedHidden.actions], ["accepted", "hidden", [{ type: "xstate.cancel", params: { sendId: "xstate.after.30000.visible" } }]]);
  } catch (err) {
    bodyError = err;
    hasBodyError = true;
  }
  const stopped = await run("docker", ["stop", container]);
  if (!stopped.ok) stopError = new Error(stopped.err);
  if (hasBodyError && stopError !== undefined) {
    throw new AggregateError([bodyError, stopError], "retained native check and container stop both failed");
  }
  if (hasBodyError) throw bodyError;
  if (stopError !== undefined) throw stopError;
}});

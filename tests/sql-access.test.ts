import { suite } from "./battery.ts";
const testCase = suite({ id: "sql-access", host: "pglite", origin: "authored" });

import { assert, assertEquals } from "@std/assert";
import { edgeDatabase } from "@bonisoft3/mecha/packages/machine-test/workerd.ts";
import { pljsTier } from "@bonisoft3/mecha/packages/mecha-browser/fence.ts";

const INSUFFICIENT_PRIVILEGE = "42501";
const CHECK_VIOLATION = "23514";

testCase({ name: "Apex Run lobby, duel and high-score single-session SQL policies hold in PGlite", sanitizeOps: false, sanitizeResources: false, fn: async (t) => {
  const db = await edgeDatabase();
  const fmt = (v: unknown) => v == null ? "" : v === true ? "t" : v === false ? "f" : String(v);
  const query = async (script: string) => {
    const results = await db.exec(script);
    return results.flatMap((res) =>
      (res.rows as Record<string, unknown>[]).map((row) => Object.values(row).map(fmt).join("|"))
    ).join("\n");
  };
  const refusal = async (script: string) => {
    try {
      await db.transaction(async (tx) => {
        await tx.exec(script);
      });
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code) return code;
      throw error;
    }
    throw new Error(`accepted, and should have been refused:\n${script}`);
  };
  const guest = async (): Promise<string> => {
    const id = crypto.randomUUID();
    await query(`INSERT INTO app_user(id,handle) VALUES ('${id}','guest-${id}')`);
    return id;
  };
  const lit = (value: unknown) => `'${(typeof value === "string" ? value : JSON.stringify(value)).replaceAll("'", "''")}'`;
  const as = (id: string, script: string) =>
    `SET LOCAL app.scopes='public:,user:${id}'; SET LOCAL request.jwt.claims='{"sub":"${id}","role":"app_user","acr":"0","auth_time":1}'; SET LOCAL ROLE app_user; ${script}`;
  const queryAs = async (id: string, script: string) =>
    await db.transaction(async (tx) => {
      const results = await tx.exec(as(id, script));
      return results.flatMap((res) =>
        (res.rows as Record<string, unknown>[]).map((row) => Object.values(row).map(fmt).join("|"))
      ).join("\n");
    });

  type Receipt = { kind: string; reason: string };
  const insert = async (actor: string, table: string, row: Record<string, unknown>): Promise<Receipt> => {
    const out = await queryAs(actor, `INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.values(row).map(lit).join(", ")}) ON CONFLICT DO NOTHING;
      SELECT jsonb_build_object('kind', outcome, 'reason', coalesce(reason, ''))::text FROM ${table} WHERE id = ${lit(String(row.id))}`);
    return JSON.parse(out);
  };
  const seatOf = async (actor: string, machine: string, instance: string) => {
    const out = await queryAs(actor, `SELECT jsonb_build_object('revision', revision::text, 'phase', phase, 'seat', seat, 'view', view::jsonb)::text FROM ${machine}_seat WHERE instance_id = ${lit(instance)}`);
    return out ? JSON.parse(out) as { revision: string; phase: string; seat: string; view: Record<string, unknown> } : null;
  };
  const command = async (actor: string, machine: string, instance: string, kind: string, payload: unknown = {}, key?: string) => {
    const at = (await seatOf(actor, machine, instance))!;
    return await insert(actor, `${machine}_command`, {
      id: key ?? `${instance}/${at.revision}/${at.seat}/${kind}`,
      instance_id: instance,
      request: { version: 1, expected_revision: at.revision, event: { kind, payload } },
    });
  };
  const online = async (name: string): Promise<string> => {
    const me = await guest();
    await queryAs(me, `INSERT INTO apexrun_presence_lease (id, beat) VALUES ('${crypto.randomUUID()}', 0)`);
    assertEquals((await command(me, "apexrun_presence", me, "show", { name })).kind, "accepted");
    return me;
  };
  const listed = async (reader: string, racer: string) => (await queryAs(reader, `SELECT count(*) FROM apexrun_presence_public WHERE id = '${racer}'`)) === "1";
  const challenge = (inviter: string, target: string, id = crypto.randomUUID(), stage = "alpine-peaks") =>
    insert(inviter, "apexrun_challenge_open", { id, instance_id: id, kind: "create", input: { target, stage, seed: "424242" } }).then((r) => ({ id, ...r }));
  const tick = (machine: string, instance: string) =>
    query(`INSERT INTO machine_timer_tick (id, schedule, tick_at, late, machine, "row", state, delay)
      SELECT gen_random_uuid(), s.name, s.due_at, false, s.emits_values->>'machine', s.emits_values->'row', s.emits_values->>'state', s.emits_values->>'delay'
      FROM schedule s WHERE s.emits_values @> jsonb_build_object('machine', '${machine}', 'row', jsonb_build_object('id', '${instance}'));`);
  const lapse = async (schema: string, instance: string, machine: string, state?: string) => {
    if (state !== undefined) await query(`UPDATE ${schema}.instance SET state = ${state} WHERE id = '${instance}'`);
    await tick(machine, instance);
  };
  const accepted = async () => {
    const [ana, bia] = [await online("RACER ANA"), await online("RACER BIA")];
    const offer = await challenge(ana, bia);
    assertEquals((await command(bia, "apexrun_challenge", offer.id, "accept")).kind, "accepted");
    const duel = (await seatOf(ana, "apexrun_challenge", offer.id))!.view.duel as string;
    return { ana, bia, duel };
  };
  const lifted = (frame: number, kind: string, extra: Record<string, unknown> = {}) =>
    ({ frame, kind, checksum: `c${frame}`, inputs: "AAAA", winner: "", goal_a: -1, goal_b: -1, ...extra });
  const lift = async (actor: string, duel: string, row: Record<string, unknown>): Promise<Receipt> => {
    for (let attempt = 0; ; attempt++) {
      const receipt = await command(actor, "apexrun_duel", duel, "lift", row);
      if (receipt.reason !== "stale_revision" || attempt >= 10) return receipt;
    }
  };
  const raced = async () => {
    const seats = await accepted();
    assertEquals((await command(seats.ana, "apexrun_duel", seats.duel, "describe", { description: "offer-sdp" })).kind, "accepted");
    assertEquals((await command(seats.bia, "apexrun_duel", seats.duel, "describe", { description: "answer-sdp" })).kind, "accepted");
    return seats;
  };
  const scoreRow = (fields: Record<string, string | number> = {}) => {
    const r = { initials: "ACE", score: 1000, outcome: "A", stage: 5, run_ms: 200000, ...fields };
    const cols = Object.keys(r);
    const vals = Object.values(r).map((v) => typeof v === "number" ? String(v) : `'${v}'`);
    return `INSERT INTO high_score(${cols.join(",")}) VALUES (${vals.join(",")})`;
  };

  try {
    const { migrations } = JSON.parse(await Deno.readTextFile(new URL("../.pronto/shell/index.json", import.meta.url))) as { migrations: string[] };
    const root = new URL("../", import.meta.url);
    const scripts = migrations
      .map((rel) => ({ name: rel.split("/").pop()!, url: new URL(rel, root) }))
      .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const s of scripts) await db.exec(pljsTier(await Deno.readTextFile(s.url)));
    const upgradeDir = new URL("../services/database/sql/", import.meta.url);
    const names: string[] = [];
    for await (const entry of Deno.readDir(upgradeDir)) if (entry.name.endsWith(".sql") && entry.name > "016_") names.push(entry.name);
    for (const name of names.sort()) await db.exec(pljsTier(await Deno.readTextFile(new URL(name, upgradeDir))));
    await db.exec(pljsTier(await Deno.readTextFile(new URL("../.pronto/database/pgroll/engines.sql", import.meta.url))));

    await t.step("a racer is listed while visible with a tab open, and the ticker drops a lapsed one", async () => {
      const [ana, bia] = [await online("RACER ANA"), await online("RACER BIA")];
      assert(await listed(bia, ana));
      assertEquals(await queryAs(bia, `SELECT name FROM apexrun_presence_public WHERE id = '${ana}'`), "RACER ANA");
      assertEquals((await command(ana, "apexrun_presence", ana, "hide")).kind, "accepted");
      assertEquals(await listed(bia, ana), false);
      await command(ana, "apexrun_presence", ana, "show", { name: "RACER ANA" });
      await lapse("hybrid_apexrun_presence", ana, "apexrun_presence",
        `jsonb_set(state, '{leases}', (SELECT jsonb_agg(l || '{"until": 1}') FROM jsonb_array_elements(state->'leases') l))`);
      assertEquals(await listed(bia, ana), false, "a racer whose tabs went away is unlisted without them");
      assertEquals(await refusal(as(bia, `INSERT INTO apexrun_presence_command (id, instance_id, request) VALUES ('forged', '${ana}', ${lit({ version: 1, expected_revision: "1", event: { kind: "hide", payload: {} } })})`)), INSUFFICIENT_PRIVILEGE);
    });

    await t.step("a challenge names its stage and seed; once cancelled it refuses acceptance", async () => {
      const [ana, bia] = [await online("RACER ANA"), await online("RACER BIA")];
      const offer = await challenge(ana, bia);
      assertEquals(offer.kind, "accepted");
      assertEquals(await challenge(ana, bia, offer.id).then(({ kind }) => kind), "accepted", "the same challenge twice is one row");
      const seen = (await seatOf(bia, "apexrun_challenge", offer.id))!;
      assertEquals([seen.seat, seen.view.stage, seen.view.seed, seen.view.inviter_name], ["target", "alpine-peaks", 424242, "RACER ANA"]);
      assertEquals((await challenge(ana, await online("RACER CAU"))).reason, "outgoing_challenge_pending");
      assertEquals((await command(ana, "apexrun_challenge", offer.id, "cancel")).kind, "accepted");
      assertEquals((await command(bia, "apexrun_challenge", offer.id, "accept")).reason, "illegal_event");
      assertEquals((await seatOf(ana, "apexrun_challenge", offer.id))!.phase, "cancelled");
    });

    await t.step("a challenge to a racer not in the lobby is refused, and an unanswered one expires on the ticker", async () => {
      const [ana, bia] = [await online("RACER ANA"), await online("RACER BIA")];
      assertEquals((await challenge(ana, await guest())).reason, "racer_unavailable");
      const offer = await challenge(ana, bia);
      await lapse("hybrid_apexrun_challenge", offer.id, "apexrun_challenge");
      assertEquals((await seatOf(bia, "apexrun_challenge", offer.id))!.phase, "expired");
      assertEquals((await command(bia, "apexrun_challenge", offer.id, "accept")).reason, "illegal_event");
    });

    await t.step("an accepted challenge opens the duel on its stage and seed, and its racers are busy until it ends", async () => {
      const { ana, bia, duel } = await accepted();
      const [a, b] = [(await seatOf(ana, "apexrun_duel", duel))!, (await seatOf(bia, "apexrun_duel", duel))!];
      assertEquals([a.seat, a.phase, a.view.stage, a.view.seed, b.seat], ["a", "signalling", "alpine-peaks", 424242, "b"]);
      assertEquals((await challenge(ana, await online("RACER CAU"))).reason, "racer_unavailable", "a racer in a duel takes no challenge");
      assertEquals(await seatOf(await guest(), "apexrun_duel", duel), null, "a duel is its racers' alone");
    });

    await t.step("the duel's rows carry each description to the other racer, and both racers' finish is its result", async () => {
      const { ana, bia, duel } = await raced();
      assertEquals((await seatOf(ana, "apexrun_duel", duel))!.view.peer, "answer-sdp");
      assertEquals((await seatOf(bia, "apexrun_duel", duel))!.view.peer, "offer-sdp");
      assertEquals((await lift(ana, duel, lifted(1, "grid"))).kind, "accepted");
      assertEquals((await lift(bia, duel, lifted(1, "grid"))).kind, "accepted");
      const finish = lifted(4100, "duel-finish", { winner: "b", goal_a: -1, goal_b: 3790 });
      assertEquals((await lift(ana, duel, finish)).kind, "accepted");
      assertEquals((await lift(bia, duel, finish)).kind, "accepted");
      for (const racer of [ana, bia]) {
        const seat = (await seatOf(racer, "apexrun_duel", duel))!;
        assertEquals([seat.phase, seat.view.winner, seat.view.goal_b], ["finished", "b", 3790]);
      }
      assertEquals(await query(`SELECT winner FROM apexrun_duel_seat WHERE instance_id = '${duel}' ORDER BY seat`), "b\nb", "the result is a row of each racer's");
      assertEquals((await challenge(ana, bia)).kind, "accepted", "a finished duel frees its racers");
    });

    await t.step("two racers' rows that disagree are the duel's recorded dispute", async () => {
      const { ana, bia, duel } = await raced();
      await lift(ana, duel, lifted(4100, "duel-finish", { winner: "a", goal_a: 3784 }));
      await lift(bia, duel, lifted(4100, "duel-finish", { winner: "a", goal_a: 3784, checksum: "forged" }));
      const seat = (await seatOf(ana, "apexrun_duel", duel))!;
      assertEquals([seat.phase, seat.view.dispute, seat.view.winner], ["disputed", "4100:duel-finish", ""]);
    });

    await t.step("the ticker abandons a duel whose racer fell silent", async () => {
      const { ana, bia, duel } = await raced();
      await lift(ana, duel, lifted(4100, "duel-finish", { winner: "a", goal_a: 3784 }));
      await lapse("hybrid_apexrun_duel", duel, "apexrun_duel");
      const seat = (await seatOf(bia, "apexrun_duel", duel))!;
      assertEquals([seat.phase, seat.view.silent, seat.view.winner], ["abandoned", ["b"], ""]);
    });

    await t.step("a challenge link opens a waiting duel without listing in the lobby, and a second guest joining it starts signalling", async () => {
      const [ana, bia, cau] = [await guest(), await guest(), await guest()];
      const duel = crypto.randomUUID();
      assertEquals((await insert(ana, "apexrun_duel_open", { id: duel, instance_id: duel, kind: "create", input: { stage: "sunset-highway", seed: "777777" } })).kind, "accepted");
      const waiting = (await seatOf(ana, "apexrun_duel", duel))!;
      assertEquals([waiting.seat, waiting.phase, waiting.view.stage, waiting.view.seed], ["a", "waiting", "sunset-highway", 777777]);
      assertEquals((await insert(ana, "apexrun_duel_open", { id: crypto.randomUUID(), instance_id: crypto.randomUUID(), kind: "create", input: { stage: "sunset-highway", seed: "1" } })).reason, "racer_unavailable");
      const other = crypto.randomUUID();
      assertEquals((await insert(cau, "apexrun_duel_open", { id: other, instance_id: other, kind: "create", input: { stage: "alpine-peaks", seed: "2" } })).kind, "accepted");
      assertEquals(await refusal(as(ana, `INSERT INTO apexrun_duel_open (id, instance_id, kind, input) VALUES ('join/${other}/ana', '${other}', 'join', '{}')`)), CHECK_VIOLATION);
      assertEquals(await seatOf(ana, "apexrun_duel", other), null);
      assertEquals((await command(cau, "apexrun_duel", other, "cancel")).kind, "accepted");
      assertEquals((await insert(bia, "apexrun_duel_open", { id: `join/${duel}/1`, instance_id: duel, kind: "join", input: {} })).kind, "accepted");
      const [a, b] = [(await seatOf(ana, "apexrun_duel", duel))!, (await seatOf(bia, "apexrun_duel", duel))!];
      assertEquals([a.seat, a.phase, b.seat, b.phase], ["a", "signalling", "b", "signalling"]);
      assertEquals((await insert(cau, "apexrun_duel_open", { id: `join/${duel}/2`, instance_id: duel, kind: "join", input: {} })).reason, "room_unavailable");
      const cancelled = crypto.randomUUID();
      assertEquals((await insert(cau, "apexrun_duel_open", { id: cancelled, instance_id: cancelled, kind: "create", input: { stage: "alpine-peaks", seed: "123" } })).kind, "accepted");
      assertEquals((await command(cau, "apexrun_duel", cancelled, "cancel")).kind, "accepted");
      assertEquals((await seatOf(cau, "apexrun_duel", cancelled))!.phase, "abandoned");
      assertEquals((await insert(ana, "apexrun_duel_open", { id: `join/${cancelled}/1`, instance_id: cancelled, kind: "join", input: {} })).reason, "room_unavailable");
    });

    await t.step("a failed connection releases both racers for another challenge immediately", async () => {
      const { ana, bia, duel } = await raced();
      assertEquals((await command(bia, "apexrun_duel", duel, "cancel")).kind, "accepted");
      for (const racer of [ana, bia]) {
        assertEquals((await seatOf(racer, "apexrun_duel", duel))!.phase, "abandoned");
        const next = crypto.randomUUID();
        assertEquals((await insert(racer, "apexrun_duel_open", {
          id: next,
          instance_id: next,
          kind: "create",
          input: { stage: "alpine-peaks", seed: "42" },
        })).kind, "accepted");
      }
    });

    await t.step("a guest inserts a row of their own, on the server's clock", async () => {
      const me = await guest();
      const stamped = await queryAs(me, `${scoreRow({ created_at: "2000-01-01T00:00:00Z" })} RETURNING player_id = '${me}' AS same_player, created_at = now() AS server_time;`);
      assertEquals(stamped, "t|t");
    });

    await t.step("a row naming another player is refused", async () => {
      const [me, other] = [await guest(), await guest()];
      assertEquals(await refusal(as(me, scoreRow({ player_id: other }))), INSUFFICIENT_PRIVILEGE);
    });

    await t.step("a score is never edited or removed, even by its player", async () => {
      const me = await guest();
      const id = crypto.randomUUID();
      await queryAs(me, scoreRow({ id }));
      assertEquals(await refusal(as(me, `UPDATE high_score SET score = 999999 WHERE id = '${id}';`)), INSUFFICIENT_PRIVILEGE);
      assertEquals(await refusal(as(me, `DELETE FROM high_score WHERE id = '${id}';`)), INSUFFICIENT_PRIVILEGE);
      assertEquals(await query(`SELECT score FROM high_score WHERE id = '${id}'`), "1000");
    });

    await t.step("a reader with no session cannot insert", async () => {
      const me = await guest();
      assertEquals(await refusal(`SET LOCAL app.scopes='public:'; SET LOCAL ROLE anon; ${scoreRow({ player_id: me })};`), INSUFFICIENT_PRIVILEGE);
    });

    await t.step("rows no run produces are refused", async () => {
      const me = await guest();
      const impossible: Record<string, Record<string, string | number>> = {
        "lowercase initials": { initials: "ace" },
        "four initials": { initials: "ACES" },
        "denied initials": { initials: "ASS" },
        "a score past the ceiling": { score: 7422147 },
        "a negative score": { score: -1 },
        "an unknown outcome": { outcome: "F" },
        "a goal before the final stage": { outcome: "B", stage: 4 },
        "a goal on an empty clock": { outcome: "C", run_ms: 255000 },
        "a time over off its stage's budget": { outcome: "time_over", stage: 2, run_ms: 119000 },
        "a time over at a later stage's budget": { outcome: "time_over", stage: 1, run_ms: 120000 },
      };
      for (const [what, fields] of Object.entries(impossible)) {
        assertEquals(await refusal(as(me, scoreRow(fields))), CHECK_VIOLATION, what);
      }
      const possible = await queryAs(me, `${scoreRow({ outcome: "time_over", stage: 3, run_ms: 165000 })} RETURNING stage;`);
      assertEquals(possible, "3");
    });

    await t.step("a second row inside 75 s is refused, and admitted after", async () => {
      const me = await guest();
      assertEquals(await refusal(as(me, `${scoreRow()}; ${scoreRow({ score: 2000 })};`)), CHECK_VIOLATION);
      const later = await db.transaction(async (tx) => {
        await tx.exec(as(me, scoreRow()));
        await tx.exec(`RESET ROLE; UPDATE high_score SET created_at = now() - interval '76 seconds' WHERE player_id = '${me}';`);
        const res = await tx.exec(as(me, `${scoreRow({ score: 2000 })} RETURNING score;`));
        return res.flatMap((r) => (r.rows as Record<string, unknown>[]).map((row) => Object.values(row).map(fmt).join("|"))).join("\n");
      });
      assertEquals(later, "2000");
    });
  } finally {
    await db.close();
  }
} });

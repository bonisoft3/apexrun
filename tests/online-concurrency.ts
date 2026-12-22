// Multi-connection PostgreSQL concurrency races for Apex Run's lobby,
// challenge, and duel machines. Each query() opens an independent PG session
// against the compose postgres service; single-session SQL checks run on PGlite
// in tests/sql-access.test.ts.

import { assert, assertEquals } from "jsr:@std/assert@1.0.19";
import { query } from "./db.ts";

async function guest(): Promise<string> {
  const id = crypto.randomUUID();
  await query(`INSERT INTO app_user(id,handle) VALUES ('${id}','guest-${id}')`);
  return id;
}

const lit = (value: unknown) => `'${(typeof value === "string" ? value : JSON.stringify(value)).replaceAll("'", "''")}'`;
const as = (id: string, script: string) =>
  `BEGIN ISOLATION LEVEL READ COMMITTED; SET LOCAL app.scopes='public:,user:${id}'; SET LOCAL request.jwt.claims='{"sub":"${id}","role":"app_user","acr":"0","auth_time":1}'; SET LOCAL ROLE app_user; ${script}; COMMIT;`;

type Receipt = { kind: string; reason: string };
async function insert(actor: string, table: string, row: Record<string, unknown>): Promise<Receipt> {
  const out = await query(as(actor, `INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.values(row).map(lit).join(", ")}) ON CONFLICT DO NOTHING;
    SELECT jsonb_build_object('kind', outcome, 'reason', coalesce(reason, '')) FROM ${table} WHERE id = ${lit(String(row.id))}`));
  return JSON.parse(out);
}

const seatOf = async (actor: string, machine: string, instance: string) => {
  const out = await query(as(actor, `SELECT jsonb_build_object('revision', revision::text, 'phase', phase, 'seat', seat, 'view', view::jsonb) FROM ${machine}_seat WHERE instance_id = ${lit(instance)}`));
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

async function online(name: string): Promise<string> {
  const me = await guest();
  await query(as(me, `INSERT INTO apexrun_presence_lease (id, beat) VALUES ('${crypto.randomUUID()}', 0)`));
  assertEquals((await command(me, "apexrun_presence", me, "show", { name })).kind, "accepted");
  return me;
}

const challenge = (inviter: string, target: string, id = crypto.randomUUID(), stage = "alpine-peaks") =>
  insert(inviter, "apexrun_challenge_open", { id, instance_id: id, kind: "create", input: { target, stage, seed: "424242" } }).then((r) => ({ id, ...r }));

const lifted = (frame: number, kind: string, extra: Record<string, unknown> = {}) =>
  ({ frame, kind, checksum: `c${frame}`, inputs: "AAAA", winner: "", goal_a: -1, goal_b: -1, ...extra });

async function lift(actor: string, duel: string, row: Record<string, unknown>): Promise<Receipt> {
  for (let attempt = 0; ; attempt++) {
    const receipt = await command(actor, "apexrun_duel", duel, "lift", row);
    if (receipt.reason !== "stale_revision" || attempt >= 10) return receipt;
  }
}

Deno.test("a challenge accept and cancel race across PostgreSQL sessions, and one wins", async () => {
  const [ana, bia] = [await online("RACER ANA"), await online("RACER BIA")];
  const offer = await challenge(ana, bia);
  assertEquals(offer.kind, "accepted");
  const race = await Promise.all([
    command(bia, "apexrun_challenge", offer.id, "accept"),
    command(ana, "apexrun_challenge", offer.id, "cancel"),
  ]);
  assertEquals(race.map((r) => r.kind).sort(), ["accepted", "rejected"]);
  const phase = (await seatOf(ana, "apexrun_challenge", offer.id))!.phase;
  assert(phase === "accepted" || phase === "cancelled", phase);
});

Deno.test("simultaneous duel grid and finish lifts serialize across PostgreSQL sessions", async () => {
  const [ana, bia] = [await online("RACER ANA"), await online("RACER BIA")];
  const offer = await challenge(ana, bia);
  assertEquals((await command(bia, "apexrun_challenge", offer.id, "accept")).kind, "accepted");
  const duel = (await seatOf(ana, "apexrun_challenge", offer.id))!.view.duel as string;
  assertEquals((await command(ana, "apexrun_duel", duel, "describe", { description: "offer-sdp" })).kind, "accepted");
  assertEquals((await command(bia, "apexrun_duel", duel, "describe", { description: "answer-sdp" })).kind, "accepted");
  const both = await Promise.all([lift(ana, duel, lifted(1, "grid")), lift(bia, duel, lifted(1, "grid"))]);
  assertEquals(both.map((r) => r.kind), ["accepted", "accepted"]);
  const finish = lifted(4100, "duel-finish", { winner: "b", goal_a: -1, goal_b: 3790 });
  const ends = await Promise.all([lift(ana, duel, finish), lift(bia, duel, finish)]);
  assertEquals(ends.map((r) => r.kind), ["accepted", "accepted"]);
  for (const racer of [ana, bia]) {
    const seat = (await seatOf(racer, "apexrun_duel", duel))!;
    assertEquals([seat.phase, seat.view.winner, seat.view.goal_b], ["finished", "b", 3790]);
  }
});

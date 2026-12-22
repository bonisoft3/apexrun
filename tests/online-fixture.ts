import { verification } from "@bonisoft3/pronto/verification-files.ts";
// Apex Run's Mecha machines as pronto emitted them, stepped in the executor
// PLV8 runs, as Truco's online tests step its own.
import { executeMecha, type Machine } from "./platform.ts";

const APP = new URL("../", import.meta.url);
const files = verification(APP);

export const uuid = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;

export type Answer<T> = { kind: string; reason?: string; state: T; views: { viewer: string; value: Record<string, unknown> }[]; public?: unknown; actions?: { type: string; params: { id?: string; sendId?: string; delay?: number; event?: unknown } }[] };

/** `apexrun_<name>`'s step: `state` taking `kind` from `actor` at `now`, or its first state from `input`. */
export async function machine<T>(name: string, viewers: string[]) {
  const { declaration: spec, compiled: { source } } = await (await files).reducer<Machine>(`apexrun_${name}`);
  // A timer's event, `xstate.after.<delay>.<state>`, is the machine's own.
  const tier = (kind: string) => spec.events[kind]?.tier ?? "mecha";
  return {
    spec,
    source,
    step: async (state: T, kind: string, payload: unknown = {}, now = 1000, actor = viewers[0]) =>
      await executeMecha(source, spec.fuel, {
        state, event: { kind, payload }, viewers, context: { actor: tier(kind) === "mecha" ? "" : actor, tier: tier(kind), now },
      }) as Answer<T>,
    init: async (input: unknown, now = 1000) =>
      await executeMecha(source, spec.fuel, {
        initialize: true, payload: input, viewers, context: { tier: "mecha", now },
      }) as Answer<T>,
  };
}


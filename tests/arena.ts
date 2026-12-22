// The arena in a browser, for the stack's browser checks: opened, its race
// started from the title as a player starts it, and a recorded run replayed
// on the kinetic child's own host, whose milestones reach the run machine as
// a played race's do.

import { until } from "@bonisoft3/omnishell/test/browser-wait.ts";

// deno-lint-ignore no-explicit-any
type Page = any;

// Keep the desktop layout while two software renderers share a runner.
export const racerContext = (headed = false) => ({
  ignoreHTTPSErrors: true,
  viewport: { width: 1280, height: 720 },
  deviceScaleFactor: headed ? 1 : 0.5,
});

/** The arena, its race drawing frames. */
export async function openArena(page: Page, base: string, options: { challenge?: string; manual?: boolean } = {}) {
  const url = new URL(options.challenge ?? "", `${base}/`);
  if (options.manual) url.searchParams.set("clock", "manual");
  await page.goto(url.href, { waitUntil: "domcontentloaded" });
  await until(page, () => page.evaluate(() =>
    !!document.querySelector("[data-kinetic][data-kinetic-ready]:not([data-kinetic-loading])")
  ), { label: "kinetic renderer", attributes: ["data-kinetic-ready", "data-kinetic-loading"], timeout: 120_000 });
  await page.evaluate(() => {
    // deno-lint-ignore no-explicit-any
    const child = (document.querySelector("[data-kinetic]") as any)._prontoKinetic;
    return child.whenDrawn(31, AbortSignal.timeout(120_000));
  });
}

/** The run row's phase, as the arena wears it. */
export const phase = (page: Page) => page.evaluate(() => document.querySelector(".arena-run")?.getAttribute("data-phase"));

export async function untilPhase(page: Page, want: string[], timeout = 15_000) {
  await until(page, async () => want.includes(await phase(page)), {
    label: want.join(" or "), attributes: ["data-phase"], timeout,
  }).catch(async (err: Error) => {
    throw new Error(`${err.message} (phase=${await phase(page)})`, { cause: err });
  });
}

/** From the title, a race: Enter starts a run. */
export async function start(page: Page, key = "Enter") {
  await page.keyboard.press(key);
  await untilPhase(page, ["race"], 30_000);
}

/**
 * Replays `tests/runs/<name>.json` on the running race: its seed and options,
 * then its commands a frame at a time, as fast as the host steps. The race
 * keeps the seed the run row handed it, so what it lifts is this run's.
 */
export async function replay(page: Page, name: string) {
  const run = JSON.parse(await Deno.readTextFile(new URL(`runs/${name}.json`, import.meta.url)));
  await page.evaluate((run: { seed: number; initOptions: Record<string, unknown>; inputs: [number, Record<string, unknown>][] }) => {
    // deno-lint-ignore no-explicit-any
    const host = (document.querySelector("[data-kinetic]") as any)._prontoKinetic.host;
    host.reset(run.seed, run.initOptions);
    const total = run.inputs.reduce((n, [count]) => n + count, 0);
    let done = 0;
    for (const [count, input] of run.inputs) {
      for (let i = 0; i < count; i++) host.stepTick(input, { render: ++done === total });
    }
  }, run);
}

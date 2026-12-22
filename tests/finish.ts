// The end of a run, in the browser against the stack: a run that ranks asks
// the run machine for initials, typed on the kinetic child's keys, and the
// save reaches a second player's live board; what the table refuses is said
// on the panel rather than lost when it closes.

import { until } from "@bonisoft3/omnishell/test/browser-wait.ts";
import { baseUrl } from "./platform.ts";
import { openArena, phase, racerContext, replay, start, untilPhase } from "./arena.ts";
import type { Page } from "@playwright/test";

const APP = Deno.args[0] ?? ".";

const assert = (ok: boolean, msg: string) => {
  if (!ok) throw new Error(msg);
};

// Only the handler delay is virtual. Rendering, writes and the server's
// per-player rate limit all keep their own clocks.
async function finishReplay(page: Page, run: string) {
  await replay(page, run);
  await until(page, () => page.evaluate(() => {
    const runtime = globalThis as unknown as {
      __prontoBusy(): { regions: number };
      __prontoClock: { due(): { in: number; label: { kind: string; type?: string } }[]; advance(ms: number): void };
    };
    const phase = document.querySelector(".arena-run")?.getAttribute("data-phase");
    if (phase !== "ended" && phase !== "arrival") return false;
    if (runtime.__prontoBusy().regions) return false;
    const clock = runtime.__prontoClock;
    const hold = clock.due().find(({ label }) => label.kind === "then" && label.type === "settled");
    if (!hold) return false;
    clock.advance(hold.in);
    return true;
  }), { label: `${run} finish hold`, attributes: ["data-phase"] });
}

async function endRun(page: Page, run: string) {
  await start(page);
  // A natural replay end reaches the same card as Enter.
  const completion = await page.evaluateHandle(() => {
    const controller = new AbortController();
    let ended = false;
    document.addEventListener("replayed", () => ended = true, { capture: true, signal: controller.signal });
    return { get ended() { return ended; }, close: () => controller.abort() };
  });
  try {
    await finishReplay(page, run);
    await untilPhase(page, ["replay"], 30_000);
    await page.keyboard.press("Enter");
    await untilPhase(page, ["initials", "result"]);
    assert(!await completion.evaluate((watch) => watch.ended), "the replay ended without Enter skipping it");
  } finally {
    await completion.evaluate((watch) => watch.close());
    await completion.dispose();
  }
}

/** The next race, from the results card. */
async function again(page: Page) {
  const before = await page.evaluate(() => document.querySelector("[data-kinetic]")?.getAttribute("data-prop-seed"));
  if (!before) throw new Error("the finished race has no seed");
  await page.click("#stk-res-restart");
  await until(page, () => page.evaluate((prev: string) => {
    const phase = document.querySelector(".arena-run")?.getAttribute("data-phase");
    const seed = document.querySelector("[data-kinetic]")?.getAttribute("data-prop-seed");
    return phase === "race" && !!seed && seed !== prev;
  }, before), { label: "new race seed", attributes: ["data-phase", "data-prop-seed"] });
}

async function main(): Promise<number> {
  const { chromium } = await import("npm:playwright@1.65.1");
  const base = await baseUrl(APP);
  // Both players' races draw: a page in the background would get no
  // animation frames, and its race would never reach the board.
  const launch = () => chromium.launch({
    args: [
      "--ignore-certificate-errors",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      "--disable-background-timer-throttling",
    ],
  });
  const browsers: Awaited<ReturnType<typeof launch>>[] = [];
  let failed = 0;
  const check = async (id: string, run: () => Promise<void>) => {
    try {
      await run();
      console.log(`PASS  ${id}`);
    } catch (err) {
      failed++;
      console.log(`FAIL  ${id}\n      ${err instanceof Error ? err.message : err}`);
    }
  };

  try {
    const errors: string[] = [];
    const player = async (manual: boolean) => {
      const browser = await launch();
      browsers.push(browser);
      const page = await browser.newPage(racerContext());
      page.on("pageerror", (err: Error) => errors.push(err.message));
      await openArena(page, base, { manual });
      return page;
    };
    const one = await player(true);
    const two = await player(false);
    await one.bringToFront();
    let score = "";
    let held = 0;
    // The rows player two's board holds with this score: a recorded run
    // scores alike every time it is replayed.
    const rows = (page: Page) => page.locator(".arena-board-row", { hasText: score }).count();

    await check("denied initials hold the panel open with a reason", async () => {
      await endRun(one, "castle-ending");
      assert(await phase(one) === "initials", "a top-ten run shows no initials");
      assert(await one.locator(".arena-finish-save").isVisible(), "the initials have no save");
      await one.keyboard.type("kkk");
      await one.keyboard.press("Enter");
      await one.locator(".arena-finish .invalid").waitFor({ state: "visible" });
      assert(await one.locator(".arena-finish-save").isVisible(), "denied initials closed the panel");
    });

    await check("a ranking run asks for initials, typed on the race's keys, and saves them", async () => {
      assert(await phase(one) === "initials", "the panel did not stay on initials after a denied word");
      score = (await one.locator(".stk-res-value.stk-res-total").innerText()).replaceAll(",", "");
      held = await rows(two);
      await one.keyboard.press("Backspace");
      await one.keyboard.press("Backspace");
      await one.keyboard.type("ace");
      await one.keyboard.press("Enter");
      const mine = one.locator('.arena-board-row[data-mine-score="true"][data-mine-initials="true"]').first();
      await mine.waitFor({ state: "visible", timeout: 15_000 });
      assert(await mine.locator(".arena-board-initials").innerText() === "ACE", "the highlighted row is not the saved initials");
      assert(await mine.locator(".arena-board-outcome").innerText() === "GOAL C", "the ending is not named");
      assert(/^\d:\d\d\.\d$/.test(await mine.locator(".arena-board-time").innerText()), "the run's time is not on the board");
      assert(await mine.locator(".arena-board-score").innerText() === score, "the highlighted row is not the run's score");
      assert(await one.locator(".arena-finish-saved").isVisible(), "the panel does not say the run was saved");
    });

    // Player two is on the title, the board in the closed panel: the row
    // arriving in it is what makes it current when their run ends.
    await check("a second player's board gets the saved run live", async () => {
      await until(two, async () => await rows(two) > held, { label: "player two’s live score", timeout: 15_000 });
    });

    // A run takes at least 75 s; the table admits one row per player per 75 s.
    await check("a save the table refuses says so and stays shown", async () => {
      await again(one);
      await finishReplay(one, "right-fork-time-over");
      await untilPhase(one, ["initials"], 30_000);
      await one.keyboard.type("bob");
      await one.keyboard.press("Enter");
      await one.locator(".arena-finish .store-error").waitFor({ state: "visible", timeout: 15_000 });
      assert(!(await one.locator(".arena-finish-saved").isVisible()), "a refused run still reads as saved");
      assert(await one.locator(".arena-finish").isVisible(), "the refusal closed the panel");
    });

    await check("no page error on the way", () => {
      assert(errors.length === 0, errors.join(" | "));
      return Promise.resolve();
    });
  } finally {
    await Promise.all(browsers.map((browser) => browser.close()));
  }
  return failed === 0 ? 0 : 1;
}

if (import.meta.main) Deno.exit(await main());

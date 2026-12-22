// Apex Run by touch alone, in the browser against the stack (DESIGN.md
// "Touch"): a phone held flat, the same phone upright and a tablet, each an
// emulated touch device, start a run from the title, drive it on the pad and
// pedals, pause and resume it, and end it; the initials are edited on the
// keypad and saved, and the board shows them. A desktop shows none of it.
//
// The fingers are Chromium's own touch points (CDP Input.dispatchTouchEvent),
// so the race reads them through the pointer events a phone raises. SHOTS
// names a directory for a screenshot of each phase.

import { until as observe } from "@bonisoft3/omnishell/test/browser-wait.ts";
import { baseUrl } from "./platform.ts";
import { openArena, phase, replay, untilPhase as until } from "./arena.ts";

// deno-lint-ignore no-explicit-any
type Page = any;
type Cmd = { up: boolean; down: boolean; left: boolean; right: boolean; nitro: boolean };

const APP = Deno.args[0] ?? ".";
const SHOTS = Deno.env.get("SHOTS");

const assert = (ok: boolean, msg: string) => {
  if (!ok) throw new Error(msg);
};

/** Fingers on the screen: each `down` adds a touch point, `move` slides one,
 * `up` lifts one. A start or a move carries every point down; an end, the one
 * point lifted, which is how Chromium tells which finger left. */
async function fingers(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  // Each touch a fresh point id, as each new finger on a phone is.
  let touches = 0;
  const down = new Map<number, { x: number; y: number; point: number }>();
  const points = () => [...down].map(([id, p]) => ({ id: p.point, finger: id, x: p.x, y: p.y, radiusX: 8, radiusY: 8, force: 1 }));
  const send = (type: string, touched = points()) =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints: touched.map(({ finger: _, ...p }) => p) });
  const center = async (selector: string) => {
    const box = await page.locator(selector).first().boundingBox();
    assert(box !== null, `${selector} is not on screen`);
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };
  const press = (id: number, at: { x: number; y: number }) => {
    down.set(id, { ...at, point: ++touches });
    return send("touchStart");
  };
  return {
    async down(id: number, selector: string) {
      await press(id, await center(selector));
    },
    async move(id: number, selector: string) {
      await this.moveTo(id, await center(selector));
    },
    async moveTo(id: number, at: { x: number; y: number }) {
      down.set(id, { ...at, point: down.get(id)!.point });
      await send("touchMove");
    },
    async up(id: number) {
      const lifted = points().filter((p) => p.finger === id);
      down.delete(id);
      await send("touchEnd", lifted);
    },
    async tap(selector: string) {
      const id = 90;
      // Short landscape viewports scroll .stk-modal-scrim (arena.css max-height: 540px);
      // without scrolling first, CDP touchPoints land below the viewport bottom.
      const at = await observe<{ x: number; y: number }>(page, () => page.evaluate((selector: string) => {
        const target = document.querySelector(selector);
        if (!target) return false;
        target.scrollIntoView({ behavior: "instant", block: "nearest", inline: "nearest" });
        const box = target.getBoundingClientRect();
        const x = box.left + box.width / 2;
        const y = box.top + box.height / 2;
        return target.contains(document.elementFromPoint(x, y)) ? { x, y } : false;
      }, selector), { label: `touch target ${selector}` });
      await press(id, at);
      await page.waitForTimeout(80);
      await this.up(id);
    },
  };
}

/** The commands the race took over the last `frames` frames. */
const commands = (page: Page, frames: number): Promise<Cmd[]> =>
  page.evaluate((frames: number) => {
    // deno-lint-ignore no-explicit-any
    const host = (document.querySelector("[data-kinetic]") as any)._prontoKinetic.host;
    const now = host.getCurrentTick();
    const out = [];
    for (let t = Math.max(1, now - frames + 1); t <= now; t++) out.push(host.getInputLog(t));
    return out;
  }, frames);

/** Waits for the race to step `n` frames: an emulated phone may draw slower
 * than the race's clock, so wall time is no measure of frames taken. */
const frames = (page: Page, n: number) =>
  page.evaluate((n: number) => {
    // deno-lint-ignore no-explicit-any
    const child = (document.querySelector("[data-kinetic]") as any)._prontoKinetic;
    return child.whenTick(child.host.getCurrentTick() + n, AbortSignal.timeout(15_000));
  }, n);

const visible = (page: Page, selector: string) => page.locator(selector).first().isVisible();
/** That `selector` shows (or not) on the phase the run is in. */
async function shows(page: Page, selector: string, want: boolean, msg: string) {
  const seen = await visible(page, selector);
  if (seen !== want) console.log(await page.evaluate((sel: string) => [...document.querySelectorAll(sel)].map((e) => `${e.className} ${getComputedStyle(e).display} ${(e as HTMLElement).offsetHeight} ${JSON.stringify(e.getBoundingClientRect())}`), selector));
  assert(seen === want, `${msg} (in ${await phase(page)})`);
}

async function shot(page: Page, device: string, moment: string) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${device}-${moment}.png` });
}

/** From the title, a run driven by touch: steer, slide across, nitro, brake. */
async function drive(page: Page, device: string) {
  const f = await fingers(page);
  await shows(page, ".stk-title-touch", true, "the title says nothing of the touch controls");
  await shows(page, ".stk-title-keys.keys-only", false, "the title still teaches the keyboard");
  await shot(page, device, "title");
  await f.tap("#stk-btn-start");
  await until(page, ["race"]);
  assert(await visible(page, ".touch-pad"), "no pad in the race");
  assert(!(await visible(page, "#stk-pause-btn")), "the keyboard's pause button shows on a touch screen");
  // The swoop and the count, then the thumb on the pad's left half.
  await observe(page, () => page.evaluate(() => document.querySelector(".arena-run")?.getAttribute("data-racing") === "yes"),
    { label: "race start", attributes: ["data-racing"], timeout: 20_000 });
  await f.down(1, '[data-touch-zone="drive left"]');
  await frames(page, 12);
  let taken = await commands(page, 5);
  assert(taken.every((c) => c.up && c.left && !c.right), `the pad's left half is not throttle and left: ${JSON.stringify(taken.at(-1))}`);
  // Regression: the pad's rounded end was no zone, and a thumb that drifted
  // off the pad was forgotten until lifted.
  const pad = (await page.locator(".touch-seat[data-seat='1'] .touch-pad").boundingBox())!;
  await f.moveTo(1, { x: pad.x + 3, y: pad.y + 4 });
  await frames(page, 12);
  taken = await commands(page, 5);
  assert(taken.every((c) => c.up && c.left), `the pad's rounded end does not drive: ${JSON.stringify(taken.at(-1))}`);
  await f.moveTo(1, { x: pad.x + pad.width / 2, y: pad.y - 60 });
  await frames(page, 12);
  assert((await commands(page, 5)).every((c) => !c.up && !c.left), "a thumb off the pad still drives");
  await f.move(1, ".touch-pause");
  await frames(page, 12);
  assert(await phase(page) === "race", "a thumb sliding onto the pause button paused the race");
  await f.move(1, '[data-touch-zone="drive left"]');
  await frames(page, 12);
  taken = await commands(page, 5);
  assert(taken.every((c) => c.up && c.left), `a thumb back on the pad does not drive again: ${JSON.stringify(taken.at(-1))}`);
  await f.move(1, '[data-touch-zone="drive right"]');
  await f.down(2, '[data-touch-zone="nitro"]');
  await frames(page, 12);
  await shot(page, device, "race");
  taken = await commands(page, 5);
  assert(taken.every((c) => c.up && c.right && !c.left && c.nitro), `a slide right with nitro under the other thumb: ${JSON.stringify(taken.at(-1))}`);
  await f.up(2);
  await f.move(1, '[data-touch-zone="drive"]');
  await f.down(2, '[data-touch-zone="brake"]');
  await frames(page, 12);
  taken = await commands(page, 5);
  assert(taken.every((c) => c.down && !c.left && !c.right && !c.nitro), `the notch goes straight and the brake brakes: ${JSON.stringify(taken.at(-1))}`);
  await f.up(2);
  await frames(page, 12);
  assert((await commands(page, 5)).every((c) => c.up && !c.down), "a lifted brake still brakes");
  return f;
}

/** The glass pause holds the race; the card's RESUME plays it again. The
 * pause is the steering thumb's, which leaves the pad to reach it, so no
 * finger is down when RESUME is tapped: a browser makes no click of a tap
 * while another finger is held. */
async function pauseAndResume(page: Page, device: string, f: Awaited<ReturnType<typeof fingers>>) {
  await f.up(1);
  await f.tap(".touch-pause");
  await until(page, ["paused"]);
  await shot(page, device, "paused");
  await f.tap("#stk-pause-resume");
  await until(page, ["race"]);
}

// The final milestone must reach the run machine before its score-card
// hold starts. Observe that handoff separately from waiting for the keypad.
async function finishRecordedRun(page: Page) {
  await replay(page, "right-fork-time-over");
  await until(page, ["ended", "initials", "result"]);
}

/** On the keypad: ▲ ▲ makes C, ▶ moves, ▲ makes B, ▶, ▼ makes Z: CBZ. */
async function initials(page: Page, device: string, f: Awaited<ReturnType<typeof fingers>>) {
  await until(page, ["initials"], 20_000);
  assert(await visible(page, ".arena-key-up"), "the initials have no keypad");
  for (const [key, letters, cursor] of [
    ["up", "BAA", "0"], ["up", "CAA", "0"], ["right", "CAA", "1"],
    ["up", "CBA", "1"], ["right", "CBA", "2"], ["down", "CBZ", "2"],
  ]) {
    await f.tap(`.arena-key-${key}`);
    await observe(page, () => page.evaluate(([letters, cursor]: string[]) =>
      document.querySelector(".arena-run")?.getAttribute("data-cursor") === cursor &&
      Array.from(document.querySelectorAll(".arena-initial"), (el) => el.textContent).join("") === letters,
      [letters, cursor]), { label: `keypad ${letters} at ${cursor}`, attributes: ["data-cursor"] });
  }
  await shot(page, device, "initials");
  await f.tap("#arena-finish-save");
  const mine = page.locator('.arena-board-row[data-mine-score="true"][data-mine-initials="true"]').first();
  await mine.waitFor({ state: "visible", timeout: 15_000 });
  assert(await mine.locator(".arena-board-initials").innerText() === "CBZ", "the board's highlighted row is not the saved initials");
  await shot(page, device, "saved");
}

async function main(): Promise<number> {
  const { chromium, devices } = await import("npm:playwright@1.65.1");
  const base = await baseUrl(APP);
  const browser = await chromium.launch({
    args: ["--ignore-certificate-errors", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows", "--disable-background-timer-throttling"],
  });
  let failed = 0;
  const errors: string[] = [];
  const check = async (id: string, run: () => Promise<void>) => {
    try {
      await run();
      console.log(`PASS  ${id}`);
    } catch (err) {
      failed++;
      console.log(`FAIL  ${id}\n      ${err instanceof Error ? err.message : err}`);
    }
  };
  // Each device its own context, closed whatever its check came to.
  const on = (device: Record<string, unknown>, play: (page: Page) => Promise<void>) => async () => {
    const context = await browser.newContext({ ...device, ignoreHTTPSErrors: true });
    try {
      const page = await context.newPage();
      page.on("pageerror", (err: Error) => errors.push(err.message));
      await openArena(page, base);
      await play(page);
    } finally {
      await context.close();
    }
  };

  try {
    await check("a desktop shows no touch controls and keeps its keys", on({ viewport: { width: 1440, height: 900 } }, async (page) => {
      assert(await page.locator(".screen[data-kinetic-touch]").count() === 0, "a fine pointer's screen reads as touch");
      await shows(page, ".stk-title-touch", false, "the title teaches touch on a desktop");
      await shows(page, ".stk-title-keys.keys-only", true, "the title lost its keys");
      await page.keyboard.press("Enter");
      await until(page, ["race"]);
      assert(!(await visible(page, ".touch-pad")), "a pad on a desktop");
      assert(await visible(page, "#stk-pause-btn"), "the keyboard's pause button is gone");
    }));

    await check("a phone held flat drives, pauses, and ends a run on the pad, and saves initials on the keypad", on(devices["iPhone 15 Pro landscape"], async (page) => {
      const f = await drive(page, "phone");
      await pauseAndResume(page, "phone", f);
      await finishRecordedRun(page);
      await shot(page, "phone", "time-over");
      await initials(page, "phone", f);
    }));

    await check("a phone held upright drives, pauses, and ends a run by touch", on(devices["iPhone 15 Pro"], async (page) => {
      const f = await drive(page, "portrait");
      await pauseAndResume(page, "portrait", f);
      await finishRecordedRun(page);
      await initials(page, "portrait", f);
    }));

    await check("a tablet drives on its wider clusters, the lobby opens by touch, and a run ends by touch", on(devices["iPad Pro 11 landscape"], async (page) => {
      const f = await fingers(page);
      await f.tap("#stk-btn-lobby");
      await page.locator(".stk-lobby-card").waitFor({ state: "visible" });
      await shot(page, "tablet", "lobby");
      await f.tap("#btn-lobby-close");
      await page.locator(".stk-lobby-card").waitFor({ state: "hidden" });
      // A hidden lobby is not yet proof that the title has been presented.
      await page.locator(".stk-title-touch").waitFor({ state: "visible" });
      const g = await drive(page, "tablet");
      await pauseAndResume(page, "tablet", g);
      await finishRecordedRun(page);
      await initials(page, "tablet", g);
    }));

    await check("no page error on the way", () => {
      assert(errors.length === 0, errors.join(" | "));
      return Promise.resolve();
    });
  } finally {
    await browser.close();
  }
  return failed === 0 ? 0 : 1;
}

if (import.meta.main) Deno.exit(await main());

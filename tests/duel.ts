// An online duel in the browser against the stack: two racers, each a guest
// in a browser of their own; a fresh guest follows the challenge URL.
// The duel machine's rows carry their descriptions, and
// the race runs over a real data channel to its end card, whose result is the
// machine's. Both races lift the same milestones with the same checksums.
//
// PW_BROWSER picks the engine. WebKit offers mDNS names as its host
// candidates, which a second context does not resolve without STUN (pronto's
// kinetic-machine record), so it is skipped and says so.

import { until } from "@bonisoft3/omnishell/test/browser-wait.ts";
import { baseUrl } from "./platform.ts";
import { openArena, racerContext, untilPhase } from "./arena.ts";

// deno-lint-ignore no-explicit-any
type Page = any;
type Lift = { race: string; frame: number; kind: string; checksum: number; inputs: string; detail: { winner?: number | null; goal?: (number | null)[] } };

const APP = Deno.args[0] ?? ".";
const SHOTS = Deno.env.get("DUEL_SHOTS");

const assert = (ok: boolean, msg: string) => {
  if (!ok) throw new Error(msg);
};
const attr = (page: Page, name: string) => page.evaluate((n: string) => document.querySelector(".arena-run")!.getAttribute(n), name);

async function main(): Promise<number> {
  const engines = await import("npm:playwright@1.65.1");
  const name = Deno.env.get("PW_BROWSER") ?? "chromium";
  if (name === "webkit") {
    console.log("SKIP  duel: WebKit's host candidates are mDNS names another context resolves only through STUN");
    return 0;
  }
  const engine = ({ chromium: engines.chromium, firefox: engines.firefox })[name];
  if (!engine) throw new Error(`PW_BROWSER=${name}: not chromium, firefox or webkit`);
  const base = await baseUrl(APP);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(new URL(base).hostname);
  const headed = Deno.env.get("PW_HEADED") === "1";
  // Both racers' tabs play: one in the background would get no animation
  // frames, and its peer would wait on it.
  const launch = () => engine.launch({
    headless: !headed,
    ...(name === "chromium"
      ? { args: ["--ignore-certificate-errors", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows", "--disable-background-timer-throttling",
        // Isolated local browsers cannot rely on multicast name resolution.
        ...(local ? ["--disable-features=WebRtcHideLocalIpsWithMdns"] : []),
        ...(Deno.env.get("PW_ARGS") ?? "").split(" ").filter(Boolean)] }
      : {}),
  });
  const browsers: Awaited<ReturnType<typeof launch>>[] = [];
  const errors: string[] = [];
  const diagnostics: string[] = [];
  const pages: Page[] = [];
  const shot = async (page: Page, label: string) => {
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/${label}.png` });
  };
  try {
    browsers.push(await launch());
    browsers.push(await launch());
    const racer = async (browser: typeof browsers[number], challenge?: string) => {
      const context = await browser.newContext(racerContext(headed));
      // The race's lifted milestones, as the mount raises them.
      await context.addInitScript(() => {
        // deno-lint-ignore no-explicit-any
        const w = globalThis as any;
        w.__lifted = [];
        document.addEventListener("milestone", (e) => w.__lifted.push((e as CustomEvent).detail), true);
      });
      const page = await context.newPage();
      pages.push(page);
      page.on("pageerror", (err: Error) => errors.push(err.message));
      page.on("console", (message: { type(): string; text(): string }) => {
        if (message.type() === "error") diagnostics.push(message.text());
      });
      page.on("requestfailed", (request: { url(): string; failure(): { errorText: string } | null }) => {
        diagnostics.push(`${request.url()}: ${request.failure()?.errorText}`);
      });
      // A fresh guest must boot the renderer before the duel's online wait starts.
      await openArena(page, base, { challenge });
      if (!challenge) {
        await page.click("#stk-btn-lobby");
        await page.waitForSelector('.stk-lobby-card[data-shown="show"]');
      }
      return page;
    };
    const ana = await racer(browsers[0]);
    await ana.click("#stage-alpine-peaks");
    // A challenge link can be opened and cancelled before challenging from the list.
    await ana.click("#btn-challenge-link");
    const linkCode = ana.locator(".stk-lobby-code");
    await linkCode.waitFor({ timeout: 30_000 });
    const linkText = await linkCode.innerText();
    assert(/^\?challenge=[0-9a-f-]{36}$/i.test(linkText), `expected ?challenge=<uuid>, got ${linkText}`);
    await ana.locator('[id^="cancel-duel-"]').click();
    await linkCode.waitFor({ state: "hidden", timeout: 30_000 });
    console.log("PASS  duel: a racer opens and cancels a challenge link in the lobby");

    // Boot the second renderer only once there is a peer to find.
    let bia = await racer(browsers[1]);
    const callsign = (page: Page) => page.locator(".stk-lobby-you b").innerText();
    const biaName = await callsign(bia);
    await ana.bringToFront();
    const listed = ana.locator(".stk-lobby-racer", { hasText: biaName });
    await listed.waitFor({ timeout: 30_000 });
    await shot(ana, "1-lobby");
    // Playwright samples consecutive animation frames before clicking.
    const lobbyClick = { timeout: 90_000 };
    // Offers expire after 30 s. The second browser can answer while the
    // challenger is still waiting for its click to finish.
    const decline = bia.locator('[id^="decline-"]');
    await Promise.all([
      listed.locator("button").click(lobbyClick),
      (async () => {
        await decline.waitFor(lobbyClick);
        await shot(bia, "2-challenged");
        // The live list can replace the button between pointer stability
        // frames. Keyboard activation still goes through the lobby click handler.
        await decline.press("Enter", lobbyClick);
        await decline.waitFor({ state: "hidden", timeout: 15_000 });
      })(),
    ]);
    await ana.click("#btn-challenge-link", lobbyClick);
    await linkCode.waitFor({ timeout: 30_000 });
    const sharedLink = await linkCode.innerText();
    await bia.context().close();
    bia = await racer(browsers[1], sharedLink);
    console.log("PASS  duel: a fresh guest opens the shared challenge URL");

    // The duel's rows carry both descriptions; the start lifts once GGRS has
    // both racers' inputs for its frame.
    const racers = [ana, bia];
    await Promise.all(racers.map(async (page) => {
      await until(page, async () => await attr(page, "data-mode") === "online", { label: "online duel", attributes: ["data-mode"] });
      await until(page, () => page.evaluate(() => {
        const run = document.querySelector(".arena-run");
        const verdict = run?.getAttribute("data-verdict");
        if (run?.getAttribute("data-mode") !== "online") throw new Error("duel returned to an offline screen before racing");
        if (verdict === "disputed" || verdict === "abandoned") throw new Error(`duel ended before racing: ${verdict}`);
        return run?.getAttribute("data-racing") === "yes";
      }), { label: "duel start", attributes: ["data-racing", "data-mode", "data-verdict"], timeout: 90_000 });
    }));
    assert(await attr(ana, "data-stage") === "alpine-peaks", "the duel races the challenger's stage");
    console.log("PASS  duel: both races start over the data channel the duel machine signalled");
    await Promise.all(racers.map((page) => page.keyboard.down("ArrowUp")));
    await Promise.all([shot(ana, "3-racing-ana"), shot(bia, "3-racing-bia")]);
    await Promise.all(racers.map((page) => untilPhase(page, ["result"], 150_000)));
    await Promise.all(racers.map((page) => page.keyboard.up("ArrowUp")));
    await Promise.all(racers.map((page) => until(page, async () =>
      !["", "pending"].includes(await attr(page, "data-verdict") ?? ""),
      { label: "duel verdict", attributes: ["data-verdict"] }
    )));
    await shot(ana, "4-result-ana");
    await shot(bia, "4-result-bia");
    const verdicts = [await attr(ana, "data-verdict"), await attr(bia, "data-verdict")];
    const titles = [await ana.locator(".stk-res-title").innerText(), await bia.locator(".stk-res-title").innerText()];
    const agreed = (verdicts[0] === "draw" && verdicts[1] === "draw") || (verdicts.includes("won") && verdicts.includes("lost"));
    const race = await ana.evaluate(() => document.querySelector("[data-kinetic]")!.getAttribute("data-prop-seed"));
    const kinetic = (page: Page): Promise<{ frames: number; events: string[] }> =>
      page.evaluate(() => {
        // deno-lint-ignore no-explicit-any
        const k = (document.querySelector("[data-kinetic]") as any)?._prontoKinetic;
        return { frames: k?.frames ?? 0, events: k?.events ?? [] };
      });
    // deno-lint-ignore no-explicit-any
    const lifted = async (page: Page): Promise<Lift[]> => (await page.evaluate(() => (globalThis as any).__lifted)).filter((l: Lift) => l.race === race);
    const [a, b] = [await lifted(ana), await lifted(bia)];
    const rows = (ls: Lift[]) => ls.map((l) => `${l.frame}:${l.kind}:${l.checksum}`).join(" ");
    if (!agreed) {
      const [ak, bk] = [await kinetic(ana), await kinetic(bia)];
      const fields = (l: Lift) => ({
        frame: l.frame, kind: l.kind, checksum: l.checksum, inputs: l.inputs,
        winner: l.detail.winner, goal: l.detail.goal,
      });
      const index = Array.from({ length: Math.max(a.length, b.length) }, (_, i) => i)
        .find((i) => !a[i] || !b[i] || JSON.stringify(fields(a[i])) !== JSON.stringify(fields(b[i])));
      const summary = (l?: Lift) => l ? JSON.stringify({ ...fields(l), inputs: undefined }) : "missing";
      const difference = index === undefined ? "identical lifted rows" :
        `lift ${index}: ${summary(a[index])} / ${summary(b[index])}, inputs equal: ${a[index]?.inputs === b[index]?.inputs}`;
      throw new Error(`the racers' verdicts disagree: ${verdicts.join(" / ")} (${difference}, events: ${JSON.stringify(ak.events)} / ${JSON.stringify(bk.events)})`);
    }
    const resultTitles: Record<string, string> = { won: "YOU WIN!", lost: "YOU LOSE", draw: "DRAW" };
    assert(titles.every((t, i) => t === resultTitles[verdicts[i]!]), `the cards read ${titles.join(" / ")} against ${verdicts.join(" / ")}`);
    console.log(`PASS  duel: both end cards show the machine's result (${verdicts.join(" / ")})`);

    assert(a.some((l) => l.kind === "duel-finish"), `the race lifted no finish: ${rows(a)}`);
    assert(rows(a) === rows(b), `the races lifted different rows:\n  ${rows(a)}\n  ${rows(b)}`);
    console.log(`PASS  duel: both races lifted the same milestones and checksums (${rows(a)})`);
    assert(errors.length === 0, `page errors: ${errors.join(" | ")}`);
    console.log("PASS  duel: no page error on the way");
    return 0;
  } catch (err) {
    for (const error of errors) console.log(`      page error: ${error}`);
    for (const message of diagnostics) console.log(`      diagnostic: ${message}`);
    const snapshots = await Promise.allSettled(pages.filter((page) => !page.isClosed()).map(async (page, i) => {
      const k = await page.evaluate(() => {
        // deno-lint-ignore no-explicit-any
        const child = (document.querySelector("[data-kinetic]") as any)?._prontoKinetic;
        return { frames: child?.frames ?? 0, events: child?.events ?? [] };
      });
      console.log(`      browser ${i}: kinetic frames=${k.frames} events=${JSON.stringify(k.events)}`);
      console.log(`      browser ${i}: ${await page.locator("body").innerText({ timeout: 5000 })}`);
      await shot(page, `failure-${i}`);
    }));
    for (const result of snapshots) if (result.status === "rejected") console.log(`      diagnostics failed: ${result.reason}`);
    console.log(`FAIL  duel\n      ${err instanceof Error ? err.stack : err}`);
    return 1;
  } finally {
    await Promise.all(browsers.map((browser) => browser.close()));
  }
}

Deno.exit(await main());

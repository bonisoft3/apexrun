# Test batteries

Apex Run uses [[../../../libraries/mecha/docs/machine-testing|Mecha's machine-test contract]] for generated, authored, SQL, and browser cases. An authored case has a stable identity, host, isolation declaration, and required oracle. Generated arrow coverage never replaces that oracle.

## Profiles and evidence

Checks are organized across standard `lint`, `test`, and `integrate` verbs rather than custom verbs:

- `./saytw lint` runs read-only static checks with no runtime I/O, including `test-lint` (`deno lint` on the test and battery helpers).
- `./saytw test` runs fast, offline, deterministic checks with no `--allow-net` and no `--allow-write` (`assets`, `scenery`, `renderer`, `run`, `online_machine`, `audio`, and `mechaCoverage`).
- `./saytw integrate` adds shared report output (`BATTERY_REPORT_DIR=.pronto/development/batteries`), Docker, PGlite/native SQL, native desktop/Android, and cluster/Chromium suites (`mechaSqlCoverage`, `retained_native`, `native`, `replay`, `check-boot`, `check-duel`, `check-finish`, `check-leaderboard-access`, `check-online`, `check-touch`, and `visual`).

When `BATTERY_REPORT_DIR` is set (under `./saytw integrate`), battery reports live in `.pronto/development/batteries/`. They retain case histories, obligations, evidence, failures, and advisory timing.

## Machine roots and SQL coverage

`tests/mecha-roots.json` supplies valid initial witnesses for all three Mecha reducers (`apexrun_presence`, `apexrun_challenge`, `apexrun_duel`):

- `mechaCoverage` (`tests/mecha-coverage.test.ts`) exercises all three reducers in-memory against their pure charts and replays every generated `TestCase` from its initializer.
- `mechaSqlCoverage` runs `tests/mecha-coverage.integration.test.ts` on PGlite (seeded from the in-process JS reducers under PostgREST-style role switching and timer triggers), writes `.pronto/development/mecha-sql-coverage.json`, and replays the minimal arrow and rejection witnesses through Mecha's `check-sql.ts --native --replay` on Docker PostgreSQL + PLV8. Cross-machine SQL guards such as `apexrun_challenge.mayAccept` require multi-machine presence/duel rows, so they remain documented SQL gaps under isolated single-machine coverage rather than execution failures.

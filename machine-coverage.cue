package apexrun

import pronto "github.com/bonisoft3/pronto"

_batteryPlatforms: pronto.#Platforms.check

_battery: pronto.#Platforms.battery & {configs: ["$pronto deno.json", "$omnishell test deno.json", "$mecha packages mecha-edge deno.json", "$mecha packages mecha-browser cluster.deno.json", "$mecha packages machine-test deno.json", "tests deno.json"]}
_batteryImports: _battery.imports
_platformFlags:  _battery.flags

loop: surface: sayYaml: say: test: jobs: 8
loop: surface: sayYaml: say: integrate: jobs: 2

loop: surface: checks: "test-lint": {
	verb: "lint"
	cmds: ["mise exec -- deno lint tests/battery.ts tests/mecha-coverage.test.ts tests/mecha-coverage.integration.test.ts tests/online-machine.test.ts tests/lobby.test.ts tests/retained-edge.test.ts tests/retained-native.integration.test.ts"]
	note: "test infrastructure and battery helpers stay lint-clean without runtime I/O"
}

loop: surface: checks: "mechaCoverage": {
	verb: "test"
	cmds: ["\(pronto.#Platforms.rule); deno test \(_platformFlags) --unstable-raw-imports --allow-read --allow-env tests/mecha-coverage.test.ts"]
	note: "all three Mecha reducers tour their declared charts and replay concrete cases from their initializers"
}

loop: surface: checks: "mechaSqlCoverage": {
	verb:     "integrate"
	priority: -1
	cmds: [
		"\(pronto.#Platforms.rule); with-env {BATTERY_REPORT_DIR: '.pronto/development/batteries', MECHA_SQL_REPORT: '.pronto/development/mecha-sql-coverage.json'} { deno test \(_platformFlags) --allow-write=.pronto/development --allow-read --allow-env --allow-run=docker tests/mecha-coverage.integration.test.ts }",
		_,
	]
	note: "migrated PGlite proof checks Apex Run reducers under SQL policies and timers, then native PostgreSQL/PLV8 replays minimal arrow and rejection witnesses"
}

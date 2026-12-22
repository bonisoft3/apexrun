package apexrun

import pronto "github.com/bonisoft3/pronto"

_battery: pronto.#Battery & {configs: ["$pronto deno.json", "$omnishell test deno.json", "$mecha packages mecha-edge deno.json", "$mecha packages mecha-browser cluster.deno.json", "$mecha packages machine-test deno.json", "tests deno.json"]}
loop: surface: sayYaml: say: test: jobs: 8
loop: surface: sayYaml: say: integrate: jobs: 2

loop: surface: checks: "test-lint": {
	verb: "lint"
	cmds: ["mise exec -- deno lint tests/battery.ts tests/mecha-coverage.test.ts tests/mecha-coverage.integration.test.ts tests/online-machine.test.ts tests/lobby.test.ts tests/retained-edge.test.ts tests/retained-native.integration.test.ts tests/sql-access.test.ts"]
	note: "test infrastructure and battery helpers stay lint-clean without runtime I/O"
}

loop: surface: checks: "mechaCoverage": {
	verb: "test"
	cmds: [_, "\(_battery.rule); with-env {MECHA_COVERAGE_SOURCE: '.pronto/development/mecha-coverage.json'} { \(pronto.#DenoGate) test test \(_battery.flags) --unstable-raw-imports tests/mecha-coverage.test.ts }"]
	note: "all three Mecha reducers tour their declared charts and replay concrete cases from their initializers"
}

loop: surface: sayYaml: say: setup: rulemap: "battery-dependencies": cmds: [{
	do: "mise exec -- deno install --frozen --config tests/deno.json --lock tests/deno.lock"
}]

loop: surface: checks: "mechaLocalCoverage": {
	verb:     "test"
	priority: -1
	cmds: [
		_,
		"\(_battery.rule); let z3 = (run-mise which z3 --tool github:Z3Prover/z3@z3-4.15.4 | str trim); with-env {MECHA_Z3_EXECUTABLE: $z3, MECHA_SQL_SOURCE: '.pronto/development/mecha-local-coverage.json'} { \(pronto.#DenoGate) test test \(_battery.flags) $'--allow-run=cue,($z3)' tests/mecha-coverage.integration.test.ts }",
	]
}

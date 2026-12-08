import { suite } from "./battery.ts";
const testCase = suite({ id: "mecha-coverage", host: "reducer", origin: "generated" });

import { reportJson } from "@bonisoft3/mecha/packages/machine-test/history.ts";
import assert from "node:assert/strict";
import { coverAppReducer, readRootWitnesses } from "@bonisoft3/mecha/packages/machine-test/app.ts";
import { replay } from "@bonisoft3/mecha/packages/machine-test/cases.ts";
import { ReducerSession } from "@bonisoft3/mecha/packages/machine-test/reducer-session.ts";
import { executeMecha } from "@bonisoft3/omnishell/test/mecha-local.ts";
import { fileURLToPath } from "node:url";

const EXPECTED: Record<string, { covered: number; gaps: string[] }> = {
	apexrun_challenge: { covered: 4, gaps: [] },
	// Single-machine exploration lets seat b agree on (0, "grid") before mutating checksum/winner; online-machine.test.ts covers desynced.
	apexrun_duel: { covered: 13, gaps: ['["racing","always",0]'] },
	apexrun_presence: { covered: 9, gaps: [] },
};

testCase("Apex Run reducers tour their declared charts and replay from initializers", async (battery) => {
	const app = fileURLToPath(new URL("../", import.meta.url));
	const { reducers } = JSON.parse(await Deno.readTextFile(`${app}/.pronto/check-inputs.json`));
	const artifacts = JSON.parse(await Deno.readTextFile(`${app}/.pronto/mecha-reducers.json`));
	const roots = await readRootWitnesses(app);
	const reports = [];
	for (const name of Object.keys(reducers).sort()) {
		const spec = reducers[name], artifact = artifacts[name];
		const execute = (input: unknown) => executeMecha(artifact.source, spec.fuel, input);
		const report = await coverAppReducer(spec, artifact, execute, { roots: roots[name] });
		reports.push(report);
		assert.deepEqual(report.errors, [], name);
		for (const { witness, coverage } of report.roots) {
			assert.deepEqual(coverage.failures, [], name);
			const root = await ReducerSession.initialize(spec, execute, witness.payload, { viewers: witness.seats });
			try {
				for (const test of coverage.cases) {
					const session = await root.fork();
					try {
						await replay(test, session, { machine: spec.name, code: artifact.engine.sha256 });
					} finally {
						await session.close();
					}
				}
			} finally {
				await root.close();
			}
		}
		assert.equal(report.covered.length, EXPECTED[name].covered, name);
		assert.deepEqual(report.gaps, EXPECTED[name].gaps, name);
	}
	battery.evidence("generated machine histories", JSON.parse(reportJson({ version: 1, host: "reducer", reports })));
});

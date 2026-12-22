import { verification } from "@bonisoft3/pronto/verification-files.ts";
import { suite } from "./battery.ts";
const testCase = suite({ id: "mecha-coverage", host: "reducer", origin: "generated" });

import { parseReportJson, reportJson } from "@bonisoft3/mecha/packages/machine-test/history.ts";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { type AppReducer, coverAppReducer, type MachineCoverage, readRootWitnesses } from "@bonisoft3/mecha/packages/machine-test/app.ts";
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
	const source = Deno.env.get("MECHA_COVERAGE_SOURCE");
	let reports: MachineCoverage[];
	if (source) {
		reports = parseReportJson<{ reports: MachineCoverage[] }>(await Deno.readTextFile(resolve(app, source))).reports;
	} else {
		const reducers = await (await verification(app)).reducers<AppReducer>();
		const roots = await readRootWitnesses(app);
		reports = [];
		for (const name of Object.keys(reducers).sort()) {
			const { declaration: spec, compiled: artifact } = reducers[name];
			const execute = (input: unknown) => executeMecha(artifact.source, spec.fuel, input);
			// This duel tour leaves racing.closing before its timer fires.
			const seed = name === "apexrun_duel" ? "calibration2" : undefined;
			const report = await coverAppReducer(spec, artifact, execute, { roots: roots[name], seed });
			reports.push(report);
			for (const { witness, coverage } of report.roots) {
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
		}
	}
	assert.equal(reports.length, Object.keys(EXPECTED).length);
	for (const report of reports) {
		assert.deepEqual(report.errors, [], report.machine);
		for (const { coverage } of report.roots) assert.deepEqual(coverage.failures, [], report.machine);
		assert(report.covered.length >= EXPECTED[report.machine].covered, report.machine);
		assert.deepEqual(report.gaps.filter(id => !EXPECTED[report.machine].gaps.includes(id)), [], report.machine);
	}
	battery.evidence("generated machine histories", JSON.parse(reportJson({ version: 1, host: "reducer", reports })));
});

import { suite } from "./battery.ts";
const testCase = suite({ id: "mecha-coverage.integration", host: "pglite", origin: "generated" });

import { parseReportJson, reportJson } from "@bonisoft3/mecha/packages/machine-test/history.ts";
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readRootWitnesses } from "@bonisoft3/mecha/packages/machine-test/app.ts";
import { checkSqlApp, type SqlAppReport } from "@bonisoft3/mecha/packages/machine-test/check-sql.ts";

const EXPECTED: Record<string, { covered: number; gaps: string[] }> = {
	// Cross-machine mayAccept SQL guard requires seeded presence rows.
	apexrun_challenge: { covered: 3, gaps: ['["offered","accept",0]'] },
	apexrun_duel: { covered: 13, gaps: ['["racing","always",0]'] },
	apexrun_presence: { covered: 9, gaps: [] },
};

testCase("migrated PGlite proof verifies Apex Run reducers under SQL policies and timers", async (battery) => {
	const app = fileURLToPath(new URL("../", import.meta.url));
	const source = Deno.env.get("MECHA_SQL_SOURCE");
	const report = source ? parseReportJson<SqlAppReport>(await Deno.readTextFile(resolve(app, source))) : await checkSqlApp(
		app,
		fileURLToPath(import.meta.resolve("@bonisoft3/pronto/")),
		fileURLToPath(import.meta.resolve("@bonisoft3/omnishell/")),
		await readRootWitnesses(app),
	);
	const serialized = reportJson(report);
	const sqlReport = Deno.env.get("MECHA_SQL_REPORT");
	if (sqlReport) {
		const target = resolve(app, sqlReport);
		await Deno.mkdir(dirname(target), { recursive: true });
		await Deno.writeTextFile(target, serialized);
	}
	battery.evidence("generated machine histories", JSON.parse(serialized));
	assert.equal(report.reports.length, 3);
	for (const machine of [...report.reports, ...report.rowReports]) {
		assert.deepEqual(machine.errors, [], machine.machine);
		for (const root of machine.roots) assert.deepEqual(root.coverage.failures, [], machine.machine);
		assert(machine.covered.length >= EXPECTED[machine.machine].covered, machine.machine);
		assert.deepEqual(machine.gaps.filter(id => !EXPECTED[machine.machine].gaps.includes(id)), [], machine.machine);
	}
});

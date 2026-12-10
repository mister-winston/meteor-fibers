/// <reference types="mocha" />

import assert from "node:assert/strict";
import type { FiberStats } from "@mrwinston/fibers";
import { Meteor } from "meteor/meteor";
import {
	attachFiberMetrics,
	montiSettings,
	startMontiFiberMetrics,
} from "../src/monti";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A fake `Kadira` of montiapm:agent 3.x: `buildPayload` returns `{ systemMetrics: [metrics] }`. */
function fakeKadira(
	payload: () => unknown = () => ({
		systemMetrics: [{ sessions: 3, memory: 120, pcpu: 5 }],
	}),
) {
	return { models: { system: { buildPayload: payload } } };
}

function fakeStats(values: Partial<FiberStats>) {
	const stats: FiberStats = {
		live: 0,
		fibersCreated: 0,
		pooled: 0,
		released: 0,
		poolSize: 120,
		stackSize: 0,
		switches: 0,
		...values,
	};

	return { stats, read: () => ({ ...stats }) };
}

type SystemPayload = { systemMetrics: Record<string, unknown>[] };

function silenceWarnings() {
	const warn = console.warn;
	const warnings: unknown[][] = [];

	console.warn = (...args: unknown[]) => void warnings.push(args);

	return {
		warnings,
		restore: () => {
			console.warn = warn;
		},
	};
}

describe("MontiAPM fiber metrics", () => {
	it("are on by default", () => {
		assert.deepEqual(montiSettings(undefined), {});
		assert.deepEqual(montiSettings({}), {});
		assert.deepEqual(montiSettings({ packages: {} }), {});
		assert.deepEqual(
			montiSettings({ packages: { "winstonpos:fibers": {} } }),
			{},
		);
		assert.deepEqual(montiSettings(Meteor.settings), {});
	});

	it("are off with monti: false or enabled: false", () => {
		assert.equal(
			montiSettings({ packages: { "winstonpos:fibers": { monti: false } } }),
			undefined,
		);
		assert.equal(
			montiSettings({
				packages: { "winstonpos:fibers": { monti: { enabled: false } } },
			}),
			undefined,
		);
	});

	it("are on with monti: true or an options object", () => {
		assert.deepEqual(
			montiSettings({ packages: { "winstonpos:fibers": { monti: true } } }),
			{},
		);
		assert.deepEqual(
			montiSettings({
				packages: { "winstonpos:fibers": { monti: { sampleInterval: 500 } } },
			}),
			{ sampleInterval: 500 },
		);
	});

	it("add the created delta, the average of the samples and the pool size", async () => {
		const kadira = fakeKadira();
		const { stats, read } = fakeStats({ fibersCreated: 10, poolSize: 200 });
		// Each read gives the next `live`, so the samples are known exactly: the first read is at attach, the last one
		// of a period at the payload, the reads in between are the 1 s samples.
		const reads: number[] = [];
		const detach = attachFiberMetrics(
			kadira,
			() => {
				stats.live = reads.length + 1;
				reads.push(stats.live);
				return read();
			},
			{ sampleInterval: 10 },
		);
		const average = (values: number[]) =>
			values.reduce((a, b) => a + b, 0) / values.length;

		try {
			assert.ok(detach);
			await wait(60);
			stats.fibersCreated = 15;

			const first = (kadira.models.system.buildPayload() as SystemPayload)
				.systemMetrics[0];
			const firstSamples = reads.slice(1, -1);
			const firstEnd = reads.length;

			assert.ok(firstSamples.length >= 2);
			assert.deepEqual(first, {
				sessions: 3,
				memory: 120,
				pcpu: 5,
				createdFibers: 5,
				activeFibers: average(firstSamples),
				fiberPoolSize: 200,
			});

			// The next period starts at the payload: only its own samples and fibers count.
			stats.fibersCreated = 22;
			stats.poolSize = 260;
			await wait(60);

			const second = (kadira.models.system.buildPayload() as SystemPayload)
				.systemMetrics[0];
			const secondSamples = reads.slice(firstEnd, -1);

			assert.ok(secondSamples.length >= 2);
			assert.equal(second.createdFibers, 7);
			assert.equal(second.activeFibers, average(secondSamples));
			assert.equal(second.fiberPoolSize, 260);
		} finally {
			detach?.();
		}
	});

	it("give the current live count before the first sample", () => {
		const kadira = fakeKadira();
		const { stats, read } = fakeStats({ live: 7, fibersCreated: 4 });
		const detach = attachFiberMetrics(kadira, read, { sampleInterval: 60000 });

		try {
			stats.fibersCreated = 9;

			const metrics = (kadira.models.system.buildPayload() as SystemPayload)
				.systemMetrics[0];

			assert.deepEqual(metrics, {
				sessions: 3,
				memory: 120,
				pcpu: 5,
				createdFibers: 5,
				activeFibers: 7,
				fiberPoolSize: 120,
			});
		} finally {
			detach?.();
		}
	});

	it("leave a field the agent sends itself as it is", () => {
		const kadira = fakeKadira(() => ({
			systemMetrics: [{ createdFibers: 42 }],
		}));
		const detach = attachFiberMetrics(kadira, fakeStats({ live: 2 }).read);

		try {
			assert.deepEqual(kadira.models.system.buildPayload(), {
				systemMetrics: [
					{ createdFibers: 42, activeFibers: 2, fiberPoolSize: 120 },
				],
			});
		} finally {
			detach?.();
		}
	});

	it("leave an odd payload untouched, with one warning", () => {
		const payloads: unknown[] = [
			undefined,
			null,
			{},
			{ systemMetrics: [] },
			{ systemMetrics: "x" },
			{ systemMetrics: [null] },
			{ other: [{ a: 1 }] },
		];
		let index = 0;
		const kadira = fakeKadira(() => payloads[index]);
		const { warnings, restore } = silenceWarnings();
		const detach = attachFiberMetrics(kadira, fakeStats({}).read);

		try {
			for (index = 0; index < payloads.length; index++) {
				const before = JSON.stringify(payloads[index]);
				const payload = kadira.models.system.buildPayload();

				assert.equal(payload, payloads[index]);
				assert.equal(JSON.stringify(payload), before);
			}

			assert.equal(warnings.length, 1);
		} finally {
			restore();
			detach?.();
		}
	});

	it("never throw from the wrapper when the stats throw", () => {
		const kadira = fakeKadira();
		let fail = false;
		const { warnings, restore } = silenceWarnings();
		const detach = attachFiberMetrics(kadira, () => {
			if (fail) {
				throw new Error("no stats");
			}
			return fakeStats({}).read();
		});

		try {
			fail = true;

			assert.deepEqual(kadira.models.system.buildPayload(), {
				systemMetrics: [{ sessions: 3, memory: 120, pcpu: 5 }],
			});
			assert.equal(warnings.length, 1);
		} finally {
			restore();
			detach?.();
		}
	});

	it("do nothing, with one warning, when the agent does not look as expected", () => {
		const { warnings, restore } = silenceWarnings();

		try {
			for (const kadira of [
				undefined,
				{},
				{ models: {} },
				{ models: { system: {} } },
				{ models: { system: { buildPayload: 1 } } },
			]) {
				assert.equal(attachFiberMetrics(kadira, fakeStats({}).read), undefined);
			}

			assert.equal(warnings.length, 5);
		} finally {
			restore();
		}
	});

	it("wrap once, and detach restores the agent's method", () => {
		const kadira = fakeKadira();
		const original = kadira.models.system.buildPayload;
		const detach = attachFiberMetrics(kadira, fakeStats({}).read);

		assert.notEqual(kadira.models.system.buildPayload, original);
		assert.equal(attachFiberMetrics(kadira, fakeStats({}).read), undefined);

		detach?.();

		assert.equal(kadira.models.system.buildPayload, original);
	});

	describe("at startup", () => {
		const packages = (
			globalThis as unknown as { Package: Record<string, unknown> }
		).Package;
		const settings = Meteor.settings as Record<string, unknown>;
		let savedPackages: unknown;

		beforeEach(() => {
			savedPackages = settings.packages;
		});

		afterEach(() => {
			settings.packages = savedPackages;
			delete packages["montiapm:agent"];
		});

		it("do nothing without montiapm:agent", async () => {
			assert.equal(packages["montiapm:agent"], undefined);
			settings.packages = undefined;

			startMontiFiberMetrics({ stats: () => fakeStats({}).read() });
			await wait(10);
		});

		it("leave the agent alone when off", async () => {
			const Kadira = fakeKadira();
			const original = Kadira.models.system.buildPayload;

			packages["montiapm:agent"] = { Kadira, Monti: Kadira };
			settings.packages = { "winstonpos:fibers": { monti: false } };
			startMontiFiberMetrics({ stats: () => fakeStats({}).read() });
			await wait(10);

			assert.equal(Kadira.models.system.buildPayload, original);
		});

		it("wrap the agent's system model when on", async () => {
			const Kadira = fakeKadira();

			packages["montiapm:agent"] = { Kadira, Monti: Kadira };
			settings.packages = {
				"winstonpos:fibers": { monti: { sampleInterval: 60000 } },
			};
			startMontiFiberMetrics({
				stats: () => fakeStats({ live: 3, poolSize: 90 }).read(),
			});
			await wait(10);

			assert.deepEqual(Kadira.models.system.buildPayload(), {
				systemMetrics: [
					{
						sessions: 3,
						memory: 120,
						pcpu: 5,
						createdFibers: 0,
						activeFibers: 3,
						fiberPoolSize: 90,
					},
				],
			});
		});
	});
});

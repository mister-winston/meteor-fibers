// Puts the fiber metrics back into the system payload of montiapm:agent. On by default; off with:
//
//   "packages": { "winstonpos:fibers": { "monti": false } }
//
// Under Meteor 2 the agent sent `createdFibers`, `activeFibers` and `fiberPoolSize` in each system payload, for the
// Fibers charts of Monti's System dashboard. Its fiberless 3.x versions send none of them. With the setting on, this
// module wraps `Kadira.models.system.buildPayload` and adds the three fields, with their Meteor 2 meaning:
//
// - createdFibers: fibers created since the previous payload (`Fiber.stats().fibersCreated`, as a delta);
// - activeFibers: the average of `Fiber.stats().live`, sampled once a second since the previous payload;
// - fiberPoolSize: `Fiber.stats().poolSize`.
//
// It never changes the other fields, and never throws into the agent. When the agent is not there, it does nothing;
// when the agent does not look as expected, it logs one warning and does nothing.

import type { FiberStats } from "@mrwinston/fibers";
import { Meteor } from "meteor/meteor";

type BuildPayload = (this: unknown, ...args: unknown[]) => unknown;

type SystemModel = { buildPayload: BuildPayload };

type MontiOptions = {
	/** How often `live` is sampled, in ms (default 1000, as the agent did under Meteor 2). */
	sampleInterval?: number;
};

/** The three fields montiapm:agent sent under Meteor 2. */
export type FiberMetrics = {
	createdFibers: number;
	activeFibers: number;
	fiberPoolSize: number;
};

const WRAPPED = Symbol("winstonpos:fibers monti");

function warn(message: string): void {
	console.warn(`winstonpos:fibers: MontiAPM fiber metrics are off: ${message}`);
}

/** The MontiAPM settings; undefined when off (`monti: false` or `monti: { enabled: false }`). On by default. */
export function montiSettings(settings: unknown): MontiOptions | undefined {
	const monti = (
		settings as
			| { packages?: Record<string, { monti?: unknown } | undefined> }
			| undefined
	)?.packages?.["winstonpos:fibers"]?.monti;

	if (monti === undefined || monti === true) {
		return {};
	}

	return monti &&
		typeof monti === "object" &&
		(monti as { enabled?: unknown }).enabled !== false
		? (monti as MontiOptions)
		: undefined;
}

/** `Kadira.models.system` of the agent, or undefined (with a warning) when it does not look as expected. */
function systemModel(kadira: unknown): SystemModel | undefined {
	const system = (kadira as { models?: { system?: unknown } } | undefined)
		?.models?.system as SystemModel | undefined;

	if (!system || typeof system.buildPayload !== "function") {
		warn("montiapm:agent has no Kadira.models.system.buildPayload");
		return undefined;
	}

	return system;
}

/**
 * Wraps `kadira.models.system.buildPayload` so that its system metrics get the fiber metrics. Returns a function that
 * undoes it, or undefined when the agent does not look as expected.
 */
export function attachFiberMetrics(
	agent: unknown,
	stats: () => FiberStats,
	options: MontiOptions = {},
): (() => void) | undefined {
	try {
		const system = systemModel(agent);

		if (!system) {
			return undefined;
		}

		if ((system.buildPayload as { [WRAPPED]?: true })[WRAPPED]) {
			return undefined;
		}

		let previousCreated = stats().fibersCreated;
		let liveTotal = 0;
		let samples = 0;

		const interval = setInterval(
			() => {
				try {
					liveTotal += stats().live;
					samples += 1;
				} catch {
					// A sample is skipped; the next one may work.
				}
			},
			options.sampleInterval && options.sampleInterval > 0
				? options.sampleInterval
				: 1000,
		);
		interval.unref();

		/** The metrics since the previous call; starts the next period. */
		const take = (): FiberMetrics => {
			const now = stats();
			const metrics = {
				createdFibers: now.fibersCreated - previousCreated,
				// No sample yet (a payload within the first second): the current value.
				activeFibers: samples > 0 ? liveTotal / samples : now.live,
				fiberPoolSize: now.poolSize,
			};

			previousCreated = now.fibersCreated;
			liveTotal = 0;
			samples = 0;

			return metrics;
		};

		const original = system.buildPayload;
		let warned = false;

		const wrapper: BuildPayload = function (this: unknown, ...args) {
			const payload = original.apply(this, args);

			try {
				const entry = (payload as { systemMetrics?: unknown } | undefined)
					?.systemMetrics;
				const metrics = Array.isArray(entry) ? entry[0] : undefined;

				if (!metrics || typeof metrics !== "object") {
					if (!warned) {
						warned = true;
						console.warn(
							"winstonpos:fibers: the system payload of montiapm:agent has no systemMetrics[0]; fiber metrics are not added",
						);
					}
					return payload;
				}

				const fiberMetrics = take();

				for (const [name, value] of Object.entries(fiberMetrics)) {
					// A field the agent sends itself stays as it is.
					if (!(name in metrics) && Number.isFinite(value)) {
						(metrics as Record<string, unknown>)[name] = value;
					}
				}
			} catch (error) {
				if (!warned) {
					warned = true;
					console.warn(
						"winstonpos:fibers: could not add fiber metrics to the MontiAPM payload",
						error,
					);
				}
			}

			return payload;
		};

		Object.defineProperty(wrapper, WRAPPED, { value: true });
		system.buildPayload = wrapper;

		return () => {
			clearInterval(interval);

			if (system.buildPayload === wrapper) {
				system.buildPayload = original;
			}
		};
	} catch (error) {
		warn(String(error));
		return undefined;
	}
}

/** The agent's `Kadira`, when the app has montiapm:agent. */
function montiAgent(): unknown {
	const agent = (
		globalThis as unknown as {
			Package: Record<
				string,
				{ Kadira?: unknown; Monti?: unknown } | undefined
			>;
		}
	).Package["montiapm:agent"];

	return agent?.Kadira ?? agent?.Monti;
}

/** Attaches the fiber metrics at startup, when the settings switch them on and the app has montiapm:agent. */
export function startMontiFiberMetrics(fiber: { stats(): FiberStats }): void {
	try {
		const options = montiSettings(Meteor.settings);

		if (!options) {
			return;
		}

		// After startup every package has loaded, also montiapm:agent when it is listed below this package.
		Meteor.startup(() => {
			try {
				const agent = montiAgent();

				if (agent) {
					attachFiberMetrics(agent, () => fiber.stats(), options);
				}
			} catch (error) {
				warn(String(error));
			}
		});
	} catch (error) {
		warn(String(error));
	}
}

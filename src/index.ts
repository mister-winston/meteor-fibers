import { createAsyncRuntime } from "./async-runtime";
import { isSupportedPlatform } from "./lib";
import { startMontiFiberMetrics } from "./monti";

export const Fiber = await (async () => {
	if (isSupportedPlatform()) {
		const [{ Fiber }] = await Promise.all([
			import("@mrwinston/fibers"),
			import("./collections"),
			import("./promise"),
			import("./ddp"),
			import("./collection-hooks"),
			import("./http"),
		]);

		startMontiFiberMetrics(Fiber);

		return Fiber;
	} else {
		const { Fiber } = await import("./fiber-stub");

		console.error(
			`Fibers not loaded because platform is not Linux on x64 (${process.platform} ${process.arch}). Server will likely still start, but running code with Fibers will throw.`,
		);

		return Fiber;
	}
})();

/** For async functions compiled by babel-plugin.js; not meant to be called directly. */
export const _asyncRuntime = createAsyncRuntime(Fiber);

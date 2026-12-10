import type { FiberApi } from "@mrwinston/fibers";

export const Fiber: FiberApi = {
	_tlsLayout: () => "",
	inFiber: () => false,
	run: async (cb) => cb(),
	setPoolSize: () => {},
	setRefusedAwaitHandler: () => {},
	setStackSize: () => {},
	stats: () => ({
		fibersCreated: 0,
		live: 0,
		poolSize: 0,
		pooled: 0,
		released: 0,
		switches: 0,
	}),
	await: () => {
		throw new Error("Fibers implementation not available");
	},
	wrap: () => {
		throw new Error("Fibers implementation not available");
	},
};

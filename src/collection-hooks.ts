// Runs the hooks of matb33:collection-hooks in fibers, so they can make synchronous collection
// calls. The wrappers of collection-hooks are async functions: after their first `await` (and on
// the server, the driver's insertAsync runs after redis-oplog's awaits already) a hook runs
// outside any fiber. Each hook is wrapped when it is registered: on collections created later,
// through CollectionHooks.extendCollectionInstance, and on collections that exist already, such
// as Meteor.users.

import { Fiber } from "@mrwinston/fibers";
import { Meteor } from "meteor/meteor";
import { Mongo } from "meteor/mongo";
import { isThenable } from "./async-runtime";

type Hook = (this: unknown, ...args: unknown[]) => unknown;

type HookController = {
	replace(this: HookController, hook: Hook, options?: unknown): HookController;
	remove(): boolean;
};

type Register = (hook: Hook, options?: unknown) => HookController;

type HookedCollection = Record<
	(typeof TIMINGS)[number],
	Partial<Record<(typeof METHODS)[number], Register>> | undefined
> & {
	_hooks?: Partial<
		Record<
			(typeof METHODS)[number],
			Partial<Record<(typeof TIMINGS)[number], { fn: Hook }[]>>
		>
	>;
};

type CollectionHooksApi = {
	extendCollectionInstance(
		this: unknown,
		collection: HookedCollection,
		...rest: unknown[]
	): unknown;
};

// The wrappers of these methods await every hook. Not `find`: collection-hooks calls the
// before.find hooks synchronously in the caller's context and refuses async ones, and it does
// not await a synchronous after.find hook, so a promise from a wrapper would be lost.
const METHODS = ["insert", "update", "upsert", "remove", "findOne"] as const;
const TIMINGS = ["before", "after"] as const;

const wrappers = new WeakSet<Hook>();

/**
 * `hook`, run in a fiber. In a fiber already (the first before hook of a call made in a fiber),
 * it runs in that fiber, as without this package. collection-hooks awaits what a hook returns,
 * so the promise of a new fiber is awaited too, and `false` still cancels the operation.
 */
function inFiber(hook: Hook): Hook {
	if (typeof hook !== "function" || wrappers.has(hook)) {
		return hook;
	}

	const wrapper: Hook = function (this: unknown, ...args: unknown[]) {
		if (Fiber.inFiber()) {
			return hook.apply(this, args);
		}

		return Fiber.run(() => {
			const result = hook.apply(this, args);

			return isThenable(result) ? Fiber.await(result) : result;
		});
	};

	wrappers.add(wrapper);

	return wrapper;
}

const patched = new WeakSet<object>();

/** Wraps the hooks of `collection`: those it has, and those registered or replaced later. */
function patchCollection(collection: HookedCollection): void {
	if (patched.has(collection)) {
		return;
	}

	patched.add(collection);

	for (const timing of TIMINGS) {
		const registry = collection[timing];

		for (const method of METHODS) {
			const register = registry?.[method];

			// There is no after.upsert.
			if (!registry || typeof register !== "function") {
				continue;
			}

			// Hooks registered before this package loaded. The entry objects stay the same: the
			// controller of a hook finds its entry by identity.
			for (const entry of collection._hooks?.[method]?.[timing] ?? []) {
				entry.fn = inFiber(entry.fn);
			}

			registry[method] = function (hook, options) {
				const controller = register.call(this, inFiber(hook), options);
				const { replace } = controller;

				controller.replace = function (newHook, newOptions) {
					return replace.call(this, inFiber(newHook), newOptions);
				};

				return controller;
			};
		}
	}
}

// A weak dependency (package.js): when the app uses collection-hooks, it loads before this file.
const CollectionHooks = (
	globalThis as unknown as {
		Package: Record<
			string,
			{ CollectionHooks?: CollectionHooksApi } | undefined
		>;
	}
).Package["matb33:collection-hooks"]?.CollectionHooks;

if (CollectionHooks) {
	// Called through the CollectionHooks object for every new collection.
	const extend = CollectionHooks.extendCollectionInstance;
	CollectionHooks.extendCollectionInstance = function (collection, ...rest) {
		const result = extend.call(this, collection, ...rest);

		patchCollection(collection);

		return result;
	};

	// Collections created before this package loaded.
	const existing = [
		...(
			Mongo as unknown as { _collections: Map<string, HookedCollection> }
		)._collections.values(),
		Meteor.users as unknown as HookedCollection | undefined,
	];

	for (const collection of existing) {
		if (collection?._hooks) {
			patchCollection(collection);
		}
	}
}

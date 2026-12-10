import { Fiber } from "@mrwinston/fibers";
import { Meteor } from "meteor/meteor";
import { LocalCollection } from "meteor/minimongo";
import {
	ASYNC_CURSOR_METHODS,
	CLIENT_ONLY_METHODS,
	getAsyncMethodName,
} from "meteor/minimongo/constants";
import { Mongo, MongoInternals } from "meteor/mongo";
import { Cursor } from "meteor/mongo/cursor";
import { isThenable } from "./async-runtime";

const { RemoteCollectionDriver } = MongoInternals;

Fiber.setRefusedAwaitHandler((reason, refusal) => {
	if (refusal instanceof Error) {
		const { code } = refusal as Error & { code?: string };
		console.error(`Promise unhandled: ${refusal.message} [${code}]`);
	} else {
		console.error(refusal);
	}

	console.error(reason);
});

const fiberify = <This, Args extends unknown[], R>(
	method: (this: This, ...args: Args) => R,
	fiberMethod: (this: This, ...args: Args) => R | PromiseLike<R> = method,
) =>
	function (this: This, ...args: Args): R {
		if (!Fiber.inFiber()) {
			return method.apply(this, args);
		}

		const result = fiberMethod.apply(this, args);

		return isThenable(result) ? Fiber.await(result) : result;
	};

type WriteCallback = (error: unknown, result?: unknown) => void;

/**
 * A write with a callback in a fiber, as Meteor 2 took it: `insert(doc, cb)`, `update(selector, modifier[, options], cb)`
 * and `remove(selector, cb)`. The *Async method gets no callback (Meteor 3 ignores one, and an app-level guard may throw on
 * one). The write returns once it is done, and an error goes to the callback, not
 * to the caller, as on Meteor 2. The callback runs after the write returns, in a fiber of its own with the caller's
 * environment, so `const id = insert(doc, () => use(id))` works and the callback can make synchronous calls. An
 * exception in the callback is logged, as on Meteor 2.
 */
function callAfterWrite(write: () => unknown, callback: WriteCallback) {
	const callLater = (...callbackArgs: [unknown, unknown?]) =>
		Promise.resolve()
			.then(() => Fiber.run(() => callback(...callbackArgs)))
			.catch((error) =>
				Meteor._debug("Exception in callback of async function:", error),
			);
	let result: unknown;

	try {
		result = Fiber.await(Promise.resolve(write()));
	} catch (error) {
		callLater(error);
		return undefined;
	}

	callLater(null, result);
	return result;
}

type DriverCollection = Record<string, (...args: unknown[]) => unknown>;

const patched = new WeakSet<DriverCollection>();

/** Gives the collection object of RemoteCollectionDriver#open its synchronous methods. */
function patchDriverCollection(collection: DriverCollection): void {
	if (patched.has(collection)) {
		return;
	}

	patched.add(collection);

	for (const methodName of CLIENT_ONLY_METHODS) {
		const asyncMethodName = getAsyncMethodName(methodName);
		const prevMethod = collection[methodName];

		if (!collection[asyncMethodName] || !prevMethod) {
			console.error(`Unable to wrap '${methodName}' in a Fiber`);
			continue;
		}

		let method = wrapDriverMethod(asyncMethodName, prevMethod);

		// An accessor, as on Mongo.Collection.prototype below: montiapm:agent replaces the methods of this object with
		// its own after open() returns, when its open() runs after this one (for a collection created after it loaded).
		// Each replacement is wrapped as well, so it still runs synchronously in a fiber.
		Object.defineProperty(collection, methodName, {
			configurable: true,
			enumerable: true,
			get: () => method,
			set: (replacement: DriverCollection[string]) => {
				method = wrapDriverMethod(asyncMethodName, replacement);
			},
		});
	}
}

/** A method of the driver's collection object, synchronous in a fiber. */
function wrapDriverMethod(
	asyncMethodName: string,
	replacement: DriverCollection[string],
): DriverCollection[string] {
	// Looked up at each call: some packages replace the async methods of this
	// object after open() returns, and the hooks must run for the synchronous calls too.
	return fiberify(
		replacement,
		function (this: DriverCollection, ...methodArgs: unknown[]) {
			return this[asyncMethodName]?.(...methodArgs);
		},
	);
}

const prev = RemoteCollectionDriver.prototype.open;
RemoteCollectionDriver.prototype.open = function (...args) {
	const collection = prev.apply(this, args);

	patchDriverCollection(collection);

	return collection;
};

// Collections created before this package loaded (by packages that load earlier) got their
// collection object from open() before it was patched. Local collections (no name, or another
// DDP connection) use minimongo, whose methods are synchronous already.
for (const existing of (
	Mongo as unknown as {
		_collections: Map<string, { _collection?: DriverCollection }>;
	}
)._collections.values()) {
	const collection = existing._collection;

	if (collection && !(collection instanceof LocalCollection)) {
		patchDriverCollection(collection);
	}
}

// Local collections. minimongo's synchronous methods work as they are, but collection-hooks 2 only
// wraps the async methods (on the instance), so a synchronous write would skip the hooks. In a
// fiber they run the async method of the instance, as the methods of a server collection do above.
// Outside a fiber they stay synchronous. minimongo's async methods never call the synchronous ones.
for (const methodName of CLIENT_ONLY_METHODS) {
	const prototype = LocalCollection.prototype as unknown as DriverCollection;
	const asyncMethodName = getAsyncMethodName(methodName);
	const prevMethod = prototype[methodName];

	if (!prototype[asyncMethodName] || !prevMethod) {
		console.error(`Unable to wrap 'LocalCollection#${methodName}' in a Fiber`);
		continue;
	}

	prototype[methodName] = fiberify(
		prevMethod,
		function (this: DriverCollection, ...methodArgs: unknown[]) {
			return this[asyncMethodName](...methodArgs);
		},
	);
}

// Mongo.Collection's own write methods. In a fiber each one runs its async method (insertAsync, updateAsync,
// upsertAsync, removeAsync) and waits for it: packages replace the async methods, or wrap both (aldeed:collection2). Outside a fiber each one runs as it is,
// also a replacement made before or after this package loads, so Meteor's own throws as on Meteor 3. An assignment to one collection instance gives that instance its own method,
// as without the accessor.
for (const methodName of ["insert", "update", "upsert", "remove"] as const) {
	const prototype = Mongo.Collection.prototype as unknown as Record<
		string,
		(...args: unknown[]) => unknown
	>;

	const descriptor = Object.getOwnPropertyDescriptor(prototype, methodName);
	const original = descriptor?.value as
		| (typeof prototype)[keyof typeof prototype]
		| undefined;

	if (typeof original !== "function") {
		console.error(`Unable to wrap 'Mongo.Collection#${methodName}' in a Fiber`);
		continue;
	}

	const asyncMethodName = getAsyncMethodName(methodName);

	// The async method, as it is: for upsert, Meteor's upsert goes through update, so collection-hooks would run the
	// update hooks instead of the upsert hooks (those are on the instance's upsertAsync). Like Meteor's own upsert,
	// upsert doesn't take a callback. The others take theirs off and call it once the write is done (callAfterWrite).
	function inFiber(
		this: Record<string, (...args: unknown[]) => unknown>,
		...args: unknown[]
	) {
		if (methodName === "upsert") {
			const [selector, modifier, options] = args;

			return this.upsertAsync?.(
				selector,
				modifier,
				typeof options === "function" ? {} : options,
			);
		}

		const callback = args.at(-1);

		if (typeof callback !== "function") {
			return this[asyncMethodName]?.(...args);
		}

		return callAfterWrite(
			() => this[asyncMethodName]?.(...args.slice(0, -1)),
			callback as WriteCallback,
		);
	}

	const wrap = (replacement: typeof original) => fiberify(replacement, inFiber);

	let method = wrap(original);
	Object.defineProperty(prototype, methodName, {
		configurable: true,
		enumerable: descriptor?.enumerable,
		get: () => method,
		set(this: object, replacement: typeof original) {
			if (this !== prototype) {
				Object.defineProperty(this, methodName, {
					configurable: true,
					enumerable: true,
					writable: true,
					value: replacement,
				});
				return;
			}

			method = wrap(replacement);
		},
	});
}

for (const methodName of ASYNC_CURSOR_METHODS) {
	const prevMethod = Cursor.prototype[methodName];

	// Meteor just returns promises for these, supposedly, sync function.
	// However, for some reason, `count` is handled separately.
	const asyncMethod =
		methodName === "count"
			? Cursor.prototype[getAsyncMethodName(methodName)]
			: prevMethod;

	if (!asyncMethod || !prevMethod) {
		console.error(`Unable to wrap '${methodName}' in a Fiber`);
		continue;
	}

	let method = fiberify(prevMethod, asyncMethod);

	// Packages that load later, such as montiapm:agent, replace cursor methods with async
	// wrappers. Wrap each replacement as well, so it still returns a value inside a fiber.
	Object.defineProperty(Cursor.prototype, methodName, {
		configurable: true,
		get: () => method,
		set: (replacement: typeof prevMethod) => {
			method = fiberify(replacement);
		},
	});
}

Cursor.prototype[Symbol.iterator] = function* (...args) {
	const asyncIterator = Cursor.prototype[Symbol.asyncIterator].apply(
		this,
		args,
	);

	while (true) {
		const value = Fiber.await(asyncIterator.next());

		if (value.done) {
			return;
		}

		yield value.value;
	}
};

// The runtime of async functions compiled by babel-plugin.js. Compiled code imports it as
// `_asyncRuntime` from "meteor/winstonpos:fibers".

import type { FiberApi } from "@mrwinston/fibers";

export const isThenable = <T>(
	value: T | PromiseLike<T>,
): value is PromiseLike<T> =>
	value !== null &&
	(typeof value === "object" || typeof value === "function") &&
	typeof (value as { then?: unknown }).then === "function";

// What babel-plugin.js makes of every async function it compiles: a plain function whose body
// is `{ return _fibers.run(...) }` (the runtime's local name is `_fibers`, `_fibers2`, ...).
const COMPILED_BODY = /^[^{]*\{\s*return\s+_fibers\d*\.run\(/;

/**
 * Whether `fn` is an async function compiled by babel-plugin.js: it starts a fiber of its own
 * for each call, so a caller doesn't need to start one for it.
 */
export const isCompiledAsync = (fn: unknown): boolean =>
	typeof fn === "function" &&
	COMPILED_BODY.test(Function.prototype.toString.call(fn));

export type AsyncRuntime = {
	/** Runs an async function's body in a new fiber. */
	run<T>(fn: () => T): Promise<T>;
	/** `await x` */
	await<T>(value: T | PromiseLike<T>): T;
	/** `return x`: Fiber.run refuses a function that returns a promise, so wait for it. */
	return<T>(value: T): Awaited<T>;
	/** `for await (... of iterable)`: a sync iterator that waits for each step. */
	iterate(iterable: unknown): Iterable<unknown>;
};

type AnyIterable = {
	[Symbol.asyncIterator]?: () => Iterator<unknown>;
	[Symbol.iterator]?: () => Iterator<unknown>;
};

export function createAsyncRuntime(Fiber: FiberApi): AsyncRuntime {
	function syncIterator(iterable: AnyIterable): IterableIterator<unknown> {
		const asyncMethod = iterable?.[Symbol.asyncIterator];
		// As for await does: an async iterator's results are awaited, a sync one's values.
		const isAsync = asyncMethod != null;
		const method = isAsync ? asyncMethod : iterable?.[Symbol.iterator];

		if (typeof method !== "function") {
			throw new TypeError("for await: value is not async iterable");
		}

		const iterator = method.call(iterable);
		const step = (result: unknown): IteratorResult<unknown> => {
			const settled = isAsync ? Fiber.await(result) : result;

			if (settled === null || typeof settled !== "object") {
				throw new TypeError(
					`Iterator result ${String(settled)} is not an object`,
				);
			}

			const { done, value } = settled as IteratorResult<unknown>;
			return {
				done: Boolean(done),
				value: isAsync ? value : Fiber.await(value),
			};
		};

		return {
			[Symbol.iterator]() {
				return this;
			},
			next: (value?: unknown) => step(iterator.next(value)),
			// for-of calls return() on break, return and throw.
			return: (value?: unknown) =>
				typeof iterator.return === "function"
					? step(iterator.return(value))
					: { done: true, value },
		};
	}

	return Object.freeze({
		run: <T>(fn: () => T) => Fiber.run(fn),
		await: <T>(value: T | PromiseLike<T>) => Fiber.await(value),
		return: <T>(value: T) =>
			(isThenable(value) ? Fiber.await(value) : value) as Awaited<T>,
		iterate: (iterable: unknown) => syncIterator(iterable as AnyIterable),
	});
}

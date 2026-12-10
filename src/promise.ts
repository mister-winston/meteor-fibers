import { Fiber } from "@mrwinston/fibers";
import { Promise as MeteorPromise } from "meteor/promise";

MeteorPromise.await = Fiber.await;

MeteorPromise.awaitAll = <T>(
	values: Iterable<T | PromiseLike<T>>,
): Awaited<T>[] => Fiber.await(Promise.all(values));

MeteorPromise.prototype.await = function () {
	return Fiber.await(this);
};

/**
 * Calls `fn` in a new fiber and returns a promise of its result. With
 * `allowReuseOfCurrentFiber`, a caller already in a fiber runs `fn`
 * synchronously in that fiber instead.
 */
MeteorPromise.asyncApply = <
	Fn extends (this: This, ...args: Args) => unknown,
	This,
	Args extends unknown[],
>(
	fn: Fn,
	context: This,
	args: Args,
	allowReuseOfCurrentFiber?: boolean,
): MeteorPromise<ReturnType<Fn>> => {
	if (allowReuseOfCurrentFiber && Fiber.inFiber()) {
		return new MeteorPromise<ReturnType<Fn>>((resolve) =>
			resolve(fn.apply(context, args) as ReturnType<Fn>),
		);
	}

	return Fiber.run(() => ({
		result: fn.apply(context, args) as ReturnType<Fn>,
	})).then(({ result }) => result) as MeteorPromise<ReturnType<Fn>>;
};

/** Turns `fn` into a function that runs it in a fiber and returns a promise. */
MeteorPromise.async = <
	Fn extends (this: This, ...args: Args) => unknown,
	This,
	Args extends unknown[],
>(
	fn: Fn,
	allowReuseOfCurrentFiber?: boolean,
) =>
	function (this: This, ...args: Args) {
		return MeteorPromise.asyncApply(fn, this, args, allowReuseOfCurrentFiber);
	};

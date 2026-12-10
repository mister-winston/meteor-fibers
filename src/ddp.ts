// Runs every method and publication handler in a fiber, so it can make synchronous collection
// calls. Handlers registered before this package loaded are wrapped in place; later ones are
// wrapped when they are registered.

import { types } from "node:util";
import { Fiber } from "@mrwinston/fibers";
import { Meteor } from "meteor/meteor";
import { isCompiledAsync, isThenable } from "./async-runtime";

type Handler<T = unknown, A = unknown, R = unknown> = (
	this: T,
	...args: A[]
) => R;

const wrappers = new WeakSet<object>();

/**
 * `handler`, run in a fiber of its own for each call. An async function compiled by
 * babel-plugin.js starts one itself, so it is left as it is, and so is a wrapper.
 */
function inFiber<T, A, R>(
	handler: Handler<T, A, R>,
): (this: T, ...args: A[]) => Promise<R> | R {
	if (
		typeof handler !== "function" ||
		wrappers.has(handler) ||
		isCompiledAsync(handler)
	) {
		return handler;
	}

	const original = handler;
	const wrapper = function (this: T, ...args: A[]) {
		return Fiber.run(() => {
			const result = original.apply(this, args);

			return isThenable(result) ? Fiber.await(result) : result;
		});
	};

	wrappers.add(wrapper);

	return wrapper;
}

type Server = typeof Meteor.server;

/**
 * The handler tables of `server` that a package that loaded before this one replaced with a
 * Proxy (montiapm:agent does, to wrap each handler on every read). Wrapping the handlers behind
 * it would store its wrapper and run it twice per call.
 */
export function proxiedHandlerTables(server: Server): string[] {
	return [
		types.isProxy(server.method_handlers) && "Meteor.server.method_handlers",
		types.isProxy(server.publish_handlers) && "Meteor.server.publish_handlers",
	].filter((name): name is string => typeof name === "string");
}

/**
 * Runs the method and publication handlers of `server` in fibers: those it has now, and those
 * registered later through `server` or `meteor` (Meteor.methods and Meteor.publish).
 */
export function runHandlersInFibers(
	server: Server,
	meteor: Pick<typeof Meteor, "methods" | "publish">,
): void {
	// Handlers that exist already, from packages that loaded before this one.
	for (const handlers of [server.method_handlers, server.publish_handlers]) {
		for (const [name, handler] of Object.entries(handlers)) {
			handlers[name] = inFiber(handler);
		}
	}

	for (let i = 0; i < server.universal_publish_handlers.length; i++) {
		server.universal_publish_handlers[i] = inFiber(
			server.universal_publish_handlers[i],
		);
	}

	// Methods
	const prevMethods = server.methods;
	server.methods = function (this: Server, ...args) {
		const [handlers] = args;

		if (typeof handlers !== "object" || !handlers) {
			return Reflect.apply(prevMethods, this, args);
		}

		return Reflect.apply(prevMethods, this, [
			Object.fromEntries(
				Object.entries(handlers).map(([name, handler]) => [
					name,
					inFiber(handler),
				]),
			),
			...args.slice(1),
		]);
	};

	// Meteor.methods and Meteor.publish wrap the handlers and go on to the ones that were there, so
	// the wrapper of a package that loaded before this one stays (matb33:collection-hooks wraps
	// Meteor.publish, and loads first: it is a weak dependency). Meteor's own are bound to
	// Server.prototype's, so they don't go through server.methods and server.publish above.
	const prevMeteorMethods = meteor.methods ?? server.methods.bind(server);
	meteor.methods = function (this: unknown, ...args) {
		const [handlers] = args;

		return Reflect.apply(prevMeteorMethods, this, [
			typeof handlers === "object" && handlers
				? Object.fromEntries(
						Object.entries(handlers).map(([name, handler]) => [
							name,
							inFiber(handler),
						]),
					)
				: handlers,
			...args.slice(1),
		]);
	} as typeof meteor.methods;

	// Publications
	const prevPublish = server.publish;
	server.publish = function (this: Server, ...args) {
		const [name, handler, ...rest] = args;

		if (typeof handler !== "function") {
			return Reflect.apply(prevPublish, this, args);
		}

		return Reflect.apply(prevPublish, this, [name, inFiber(handler), ...rest]);
	};

	const prevMeteorPublish = meteor.publish ?? server.publish.bind(server);
	meteor.publish = function (this: unknown, ...args: unknown[]) {
		const [name, handler, ...rest] = args;

		// publish(name, handler[, options]), publish(null, handler) or publish({ name: handler, ... })
		return Reflect.apply(
			prevMeteorPublish,
			this,
			typeof handler === "function"
				? [name, inFiber(handler as Handler), ...rest]
				: [
						typeof name === "object" && name
							? Object.fromEntries(
									Object.entries(name).map(([key, value]) => [
										key,
										inFiber(value),
									]),
								)
							: name,
						handler,
						...rest,
					],
		);
	} as typeof Meteor.publish;
}

const proxied = proxiedHandlerTables(Meteor.server);

// Fails the start of the server, instead of running montiapm:agent's wrappers twice per call.
if (proxied.length) {
	throw new Error(
		`winstonpos:fibers must load before the package that replaced ${proxied.join(" and ")} ` +
			"with a Proxy (montiapm:agent): list it above that package in .meteor/packages",
	);
}

runHandlersInFibers(Meteor.server, Meteor);

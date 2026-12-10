/// <reference types="mocha" />

import assert from "node:assert/strict";
import { DDP } from "meteor/ddp-client";
import { Meteor, type Subscription } from "meteor/meteor";
import { Mongo } from "meteor/mongo";
import { Random } from "meteor/random";
import { _asyncRuntime as _fibers, Fiber } from "../src";
import { proxiedHandlerTables, runHandlersInFibers } from "../src/ddp";

type Handler = (...args: never[]) => unknown;
/** Meteor.methods and Meteor.publish, typed for every form they take. */
type Registration = {
	methods(methods: Record<string, Handler>): void;
	publish(
		name: string | null | Record<string, Handler>,
		handler?: Handler,
		options?: object,
	): void;
};

// Shaped like an async function compiled by babel-plugin.js: it starts its own fiber.
function compiledHandler() {
	return _fibers.run(() => Fiber.inFiber());
}

/** A stand-in for ddp-server's Server, with the same registration logic. */
function fakeServer() {
	const server = {
		method_handlers: {
			early: () => Fiber.inFiber(),
		} as Record<string, Handler>,
		publish_handlers: {
			earlyPublication: () => Fiber.inFiber(),
		} as Record<string, Handler>,
		universal_publish_handlers: [() => Fiber.inFiber()] as Handler[],
		publishOptions: [] as unknown[],
		methods(methods: Record<string, Handler>) {
			Object.assign(server.method_handlers, methods);
		},
		publish(
			name: string | null | Record<string, Handler>,
			handler?: Handler,
			options?: object,
		) {
			if (name && typeof name === "object") {
				for (const [key, value] of Object.entries(name)) {
					server.publish(key, value, {});
				}
				return;
			}

			server.publishOptions.push(options);

			if (name) {
				server.publish_handlers[name] = handler as Handler;
			} else {
				server.universal_publish_handlers.push(handler as Handler);
			}
		},
	};

	return server;
}

describe("DDP", () => {
	// The fake server's handler types are looser than Meteor.server's.
	const run = (server: ReturnType<typeof fakeServer>, meteor: object) =>
		runHandlersInFibers(
			server as unknown as typeof Meteor.server,
			meteor as typeof Meteor,
		);

	describe("proxiedHandlerTables", () => {
		it("finds the handler tables that a package replaced with a Proxy (montiapm:agent)", () => {
			const server = fakeServer();
			const check = () =>
				proxiedHandlerTables(server as unknown as typeof Meteor.server);

			assert.deepEqual(check(), []);

			server.publish_handlers = new Proxy(server.publish_handlers, {});
			assert.deepEqual(check(), ["Meteor.server.publish_handlers"]);

			server.method_handlers = new Proxy(server.method_handlers, {});
			assert.deepEqual(check(), [
				"Meteor.server.method_handlers",
				"Meteor.server.publish_handlers",
			]);
		});
	});

	describe("runHandlersInFibers", () => {
		it("wraps the handlers that exist before it runs", async () => {
			const server = fakeServer();

			run(server, {});

			assert.equal(await server.method_handlers.early?.(), true);
			assert.equal(await server.publish_handlers.earlyPublication?.(), true);
			assert.equal(await server.universal_publish_handlers[0]?.(), true);
		});

		it("wraps methods registered through Meteor.methods and server.methods", async () => {
			const server = fakeServer();
			const meteor = {} as Registration;

			run(server, meteor);
			meteor.methods({ viaMeteor: () => Fiber.inFiber() });
			server.methods({ viaServer: () => Fiber.inFiber() });

			assert.equal(await server.method_handlers.viaMeteor?.(), true);
			assert.equal(await server.method_handlers.viaServer?.(), true);
		});

		it("wraps publish(name, fn, options), publish(null, fn) and publish({ ... }), and passes the options on", async () => {
			const server = fakeServer();
			const meteor = {} as Registration;
			const options = { is_auto: true };

			run(server, meteor);
			meteor.publish("named", () => Fiber.inFiber(), options);
			meteor.publish(null, () => Fiber.inFiber());
			meteor.publish({ fromObject: () => Fiber.inFiber() });
			server.publish("viaServer", () => Fiber.inFiber());

			assert.equal(server.publishOptions[0], options);
			assert.equal(await server.publish_handlers.named?.(), true);
			assert.equal(await server.universal_publish_handlers.at(-1)?.(), true);
			assert.equal(await server.publish_handlers.fromObject?.(), true);
			assert.equal(await server.publish_handlers.viaServer?.(), true);
		});

		// matb33:collection-hooks wraps Meteor.publish (to give hooks the userId) and loads before
		// this package; montiapm:agent wraps Meteor.methods when it loads first.
		it("keeps a Meteor.methods and Meteor.publish override installed before it, and runs the handlers in fibers", async () => {
			const server = fakeServer();
			const unpatchedMethods = server.methods.bind(server);
			const unpatchedPublish = server.publish.bind(server);
			const calls: string[] = [];
			const meteor = {
				methods(methods: Record<string, Handler>) {
					calls.push(...Object.keys(methods));
					unpatchedMethods(methods);
				},
				publish(name: string, handler: Handler) {
					calls.push(name);
					unpatchedPublish(name, handler);
				},
			} as unknown as Registration;

			run(server, meteor);
			meteor.methods({ method: () => Fiber.inFiber() });
			meteor.publish("publication", () => Fiber.inFiber());

			assert.deepEqual(calls, ["method", "publication"]);
			assert.equal(await server.method_handlers.method?.(), true);
			assert.equal(await server.publish_handlers.publication?.(), true);
		});

		it("doesn't wrap a compiled async function or a wrapper again", async () => {
			const server = fakeServer();
			const meteor = {} as Registration;

			run(server, meteor);
			meteor.methods({ compiled: compiledHandler });
			const wrapper = server.method_handlers.early;
			meteor.methods({ again: wrapper as Handler });

			assert.equal(server.method_handlers.compiled, compiledHandler);
			assert.equal(server.method_handlers.again, wrapper);
			assert.equal(await server.method_handlers.compiled?.(), true);
		});
	});

	describe("Meteor.server", () => {
		const Items = new Mongo.Collection<{ _id: string }>(`ddp-${Random.id()}`);

		it("runs a method in a fiber, with synchronous collection calls", async () => {
			const name = `fibers.test.${Random.id()}`;
			const viaServer = `fibers.test.${Random.id()}`;

			Meteor.methods({
				[name](id: unknown) {
					Items.insert({ _id: id as string });
					return {
						inFiber: Fiber.inFiber(),
						found: Items.findOne(id as string),
					};
				},
			});
			Meteor.server.methods({ [viaServer]: () => Fiber.inFiber() });

			assert.deepEqual(await Meteor.callAsync(name, "m1"), {
				inFiber: true,
				found: { _id: "m1" },
			});
			assert.equal(await Meteor.callAsync(viaServer), true);
		});

		it("rejects the call when a method throws", async () => {
			const name = `fibers.test.${Random.id()}`;

			Meteor.methods({
				[name]() {
					Items.insert({ _id: "dup" });
					Items.insert({ _id: "dup" });
				},
			});

			await assert.rejects(Meteor.callAsync(name), /duplicate key/);
		});

		it("leaves a compiled async method as it is", async () => {
			const name = `fibers.test.${Random.id()}`;

			Meteor.methods({ [name]: compiledHandler });

			assert.equal(Meteor.server.method_handlers[name], compiledHandler);
			assert.equal(await Meteor.callAsync(name), true);
		});

		it("runs publications in a fiber: by name with options, null, and the object form", async () => {
			const collection = `ddp-client-${Random.id()}`;
			const named = `fibers.test.${Random.id()}`;
			const fromObject = `fibers.test.${Random.id()}`;
			const publishing = (id: string) =>
				function (this: Subscription) {
					Items.findOne("nothing");
					this.added(collection, id, { inFiber: Fiber.inFiber() });
					this.ready();
				};

			const publish = Meteor.publish as Registration["publish"];

			publish(named, publishing("named"), { is_auto: true });
			publish({ [fromObject]: publishing("fromObject") });
			publish(null, publishing(`universal-${collection}`));

			const connection = DDP.connect(Meteor.absoluteUrl());
			try {
				const Docs = new Mongo.Collection<{ _id: string; inFiber: boolean }>(
					collection,
					{ connection },
				);
				const subscribe = (name: string) =>
					new Promise<void>((resolve, reject) => {
						connection.subscribe(name, { onReady: resolve, onStop: reject });
					});

				await subscribe(named);
				await subscribe(fromObject);
				for (
					let i = 0;
					i < 100 && !(await Docs.findOneAsync(`universal-${collection}`));
					i++
				) {
					await new Promise((resolve) => setTimeout(resolve, 20));
				}

				assert.deepEqual(
					(await Docs.find({}, { sort: { _id: 1 } }).fetchAsync()).map(
						({ _id, inFiber }) => [_id, inFiber],
					),
					[
						["fromObject", true],
						["named", true],
						[`universal-${collection}`, true],
					],
				);
			} finally {
				connection.disconnect();
			}
		});
	});
});

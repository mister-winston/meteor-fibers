/// <reference types="mocha" />

import assert from "node:assert/strict";
import { RedisOplog } from "meteor/cultofcoders:redis-oplog";
import { Mongo } from "meteor/mongo";
import { Cursor } from "meteor/mongo/cursor";
import { Promise as MeteorPromise } from "meteor/promise";
import { Random } from "meteor/random";
import { Fiber } from "../src";
import { startFakeRedis } from "./fake-redis";
import { checkUpsertLikeUpsertAsync } from "./upsert-hooks";
import "./monti.test";
import "./collection-hooks.test";
import "./ddp.test";

describe("meteor-fibers", () => {
	describe("collections", () => {
		const Collection = new Mongo.Collection<{ _id: string; extraProp?: 1 }>(
			`test-${Random.id()}`,
		);

		describe("fiberified", () => {
			it("insert", () =>
				Fiber.run(() => {
					assert.equal(Collection.insert({ _id: "test" }), "test");
				}));

			it("update", () =>
				Fiber.run(() => {
					assert.equal(
						Collection.update({ _id: "test" }, { $set: { extraProp: 1 } }),
						1,
					);
				}));

			it("insert and update with a callback: the *Async method gets none, the callback runs after the write", async () => {
				const Guarded = new Mongo.Collection<{ _id: string; n?: number }>(
					`callback-${Random.id()}`,
				);
				const calls: unknown[][] = [];
				const record = (...args: unknown[]) =>
					calls.push([...args, Fiber.inFiber()]);
				const guard = (original: (...args: unknown[]) => unknown) =>
					function (this: unknown, ...args: unknown[]) {
						// as an app-level guard might: Meteor 3 ignores a callback on an *Async write
						assert.notEqual(typeof args.at(-1), "function");
						return original.apply(this, args);
					};
				const writes = Guarded as unknown as Record<
					string,
					(...args: unknown[]) => unknown
				>;
				writes.insertAsync = guard(Guarded.insertAsync);
				writes.updateAsync = guard(Guarded.updateAsync);

				await Fiber.run(() => {
					assert.equal(Guarded.insert({ _id: "a" }, record), "a");
					assert.equal(
						calls.length,
						0,
						"the callback runs after insert returns",
					);
					assert.equal(
						writes.update?.({ _id: "a" }, { $set: { n: 1 } }, record),
						1,
					);
					// an error goes to the callback, not to the caller
					assert.equal(Guarded.insert({ _id: "a" }, record), undefined);
				});
				await new Promise((resolve) => setTimeout(resolve, 50));

				assert.deepEqual(calls.slice(0, 2), [
					[null, "a", true],
					[null, 1, true],
				]);
				assert.match(
					String((calls[2]?.[0] as Error)?.message),
					/duplicate key/,
				);
				assert.equal(calls.length, 3, "each callback runs once");
			});

			it("findOne", () =>
				Fiber.run(() => {
					assert.deepEqual(Collection.findOne({ _id: "test" }), {
						_id: "test",
						extraProp: 1,
					});
				}));

			it("find", () =>
				Fiber.run(() => {
					const result = {
						_id: "test",
						extraProp: 1,
					};

					assert.equal(Collection.find({ _id: "test" }).count(), 1);
					assert.deepEqual(Collection.find({ _id: "test" }).fetch(), [result]);
					assert.deepEqual(
						Collection.find({ _id: "test" }).map((v) => v),
						[result],
					);
					assert.equal(
						Collection.find({ _id: "test" }).forEach(
							(v) => void assert.deepEqual(v, result),
						),
						undefined,
					);

					const iterator = Collection.find({ _id: "test" })[Symbol.iterator]();
					assert.deepEqual(iterator.next(), {
						value: result,
						done: false,
					});
					assert.deepEqual(iterator.next(), {
						value: undefined,
						done: true,
					});
				}));

			// APM agents such as montiapm:agent wrap cursor methods in async functions after startup.
			it("find with a cursor method wrapped later", async () => {
				const methodNames = ["fetch", "forEach", "map"] as const;
				const originals = methodNames.map(
					(methodName) => [methodName, Cursor.prototype[methodName]] as const,
				);

				for (const [methodName, original] of originals) {
					Cursor.prototype[methodName] = async function (...args: unknown[]) {
						return await original?.apply(this, args);
					};
				}

				try {
					await Fiber.run(() => {
						const result = {
							_id: "test",
							extraProp: 1,
						};

						assert.deepEqual(Collection.find({ _id: "test" }).fetch(), [
							result,
						]);
						assert.deepEqual(
							Collection.find({ _id: "test" }).map((v) => v),
							[result],
						);
						assert.equal(
							Collection.find({ _id: "test" }).forEach(
								(v) => void assert.deepEqual(v, result),
							),
							undefined,
						);
					});

					assert(Collection.find({ _id: "test" }).fetch() instanceof Promise);
				} finally {
					for (const [methodName, original] of originals) {
						Cursor.prototype[methodName] = original;
					}
				}
			});

			it("remove", () =>
				Fiber.run(() => {
					assert.equal(Collection.remove({ _id: "test" }), 1);
				}));
		});

		describe("non-fiberified throws", () => {
			it("insert", () =>
				assert.throws(() => Collection.insert({ _id: "test" })));
			it("update", () =>
				assert.throws(() =>
					Collection.update({ _id: "test" }, { $set: { extraProp: 1 } }),
				));
			it("findOne", () =>
				assert.throws(() => Collection.findOne({ _id: "test" })));
			it("find", () => {
				assert.throws(Collection.find({ _id: "test" }).count);
				// For some reason Meteor forgot to make this fail in the same way as the other methods.
				//  Instead it returns a promise.
				assert(Collection.find({ _id: "test" }).fetch() instanceof Promise);
			});
			it("remove", () =>
				assert.throws(() => Collection.remove({ _id: "test" })));
		});
	});

	describe("promise", () => {
		it("await", () =>
			Fiber.run(() => {
				assert.equal(MeteorPromise.await(Promise.resolve(1)), 1);
				assert.throws(() => MeteorPromise.await(Promise.reject(new Error())));
			}));

		it("awaitAll", () =>
			Fiber.run(() =>
				assert.deepEqual(
					MeteorPromise.awaitAll([
						Promise.resolve(1),
						Promise.resolve(2),
						Promise.resolve(3),
					]),
					[1, 2, 3],
				),
			));

		it("on prototype", () =>
			Fiber.run(() =>
				assert.equal(
					(MeteorPromise.resolve(1) as MeteorPromise<number>).await(),
					1,
				),
			));

		it("not wrapped", () =>
			assert.throws(() => MeteorPromise.await(Promise.resolve(1))));

		it("async", async () => {
			type Ctx = { base: number };

			const fn = MeteorPromise.async<
				(this: Ctx, a: number) => number,
				Ctx,
				[number]
			>(function (a) {
				return this.base + MeteorPromise.await(Promise.resolve(a));
			});

			assert.equal(await fn.call({ base: 1 }, 2), 3);
		});

		describe("asyncApply", () => {
			it("runs in a new fiber with context and args", async () => {
				const context = { base: 1 };
				const result = MeteorPromise.asyncApply(
					function (this: typeof context, a: number, b: number) {
						assert(Fiber.inFiber());
						return this.base + MeteorPromise.await(Promise.resolve(a)) + b;
					},
					context,
					[2, 3],
				);
				assert(result instanceof Promise);
				assert.equal(await result, 6);
			});

			it("resolves with the value of a returned promise", async () =>
				assert.equal(
					await MeteorPromise.asyncApply(async () => 1, undefined, []),
					1,
				));

			it("rejects when fn throws", () =>
				assert.rejects(
					MeteorPromise.asyncApply(
						() => {
							throw new Error("boom");
						},
						undefined,
						[],
					),
					/boom/,
				));

			it("reuses the current fiber when allowed", () =>
				Fiber.run(() => {
					let ran = false;
					const result = MeteorPromise.asyncApply(
						() => {
							ran = true;
							return MeteorPromise.await(Promise.resolve(1));
						},
						undefined,
						[],
						true,
					);
					assert(ran);
					assert.equal(result.await(), 1);
				}));

			it("reuse outside a fiber starts a fiber", async () =>
				assert.equal(
					await MeteorPromise.asyncApply(
						() => MeteorPromise.await(Promise.resolve(1)),
						undefined,
						[],
						true,
					),
					1,
				));
		});
	});
});

// Last: RedisOplog.init replaces Mongo.Collection's write methods for the rest of the process.
describe("cultofcoders:redis-oplog", () => {
	const Collection = new Mongo.Collection<{ _id: string; n?: number }>(
		`redis-oplog-${Random.id()}`,
	);
	let published: [string, string][] = [];

	before(async () => {
		const redis = await startFakeRedis();
		published = redis.published;
		RedisOplog.init({ redis: { host: "127.0.0.1", port: redis.port } });
	});

	it("makes the write methods async: outside a fiber they return promises", async () => {
		const result: unknown = Collection.insert({ _id: "outside" });

		assert(result instanceof Promise);
		assert.equal(await result, "outside");
		assert.equal(await Collection.removeAsync({ _id: "outside" }), 1);
	});

	it("insert, update, upsert and remove return their results in a fiber", async () => {
		const before = published.length;

		await Fiber.run(() => {
			assert.equal(Collection.insert({ _id: "a" }), "a");
			assert.equal(Collection.update({ _id: "a" }, { $set: { n: 1 } }), 1);
			assert.deepEqual(Collection.upsert({ _id: "b" }, { $set: { n: 2 } }), {
				numberAffected: 1,
				insertedId: "b",
			});
			assert.deepEqual(Collection.findOne({ _id: "a" }), { _id: "a", n: 1 });
			assert.equal(Collection.remove({}), 2);
		});

		// The writes went through redis-oplog, which published them.
		assert(published.length > before, "redis-oplog published the writes");
	});

	it("a synchronous upsert in a fiber runs the upsert hooks and returns what upsertAsync does", () =>
		checkUpsertLikeUpsertAsync());

	it("a failed write throws in the fiber", () =>
		Fiber.run(() => {
			Collection.insert({ _id: "dup" });
			assert.throws(() => Collection.insert({ _id: "dup" }), /duplicate key/);
			Collection.remove({ _id: "dup" });
		}));

	// In a fiber a write runs the async method (insertAsync), so a wrapper of the async method installed later
	// (aldeed:collection2 4.x wraps insertAsync and updateAsync) runs too, and its promise is awaited.
	it("a wrapper of the async method installed later (as aldeed:collection2 does) runs, and is awaited", async () => {
		const prototype = Mongo.Collection.prototype as unknown as Record<
			string,
			(...args: unknown[]) => unknown
		>;
		const original = prototype.insertAsync as (...args: unknown[]) => unknown;
		let calls = 0;

		prototype.insertAsync = function (this: unknown, ...args: unknown[]) {
			calls++;
			return original.apply(this, args);
		};

		try {
			await Fiber.run(() => {
				assert.equal(Collection.insert({ _id: "wrapped" }), "wrapped");
				assert.equal(Collection.remove({ _id: "wrapped" }), 1);
			});
			assert.equal(calls, 1);
		} finally {
			prototype.insertAsync = original;
		}
	});
});

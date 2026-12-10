// Shared by collection-hooks.test.ts and the redis-oplog tests in index.test.ts.

import assert from "node:assert/strict";
import { Mongo } from "meteor/mongo";
import { Random } from "meteor/random";
import { Fiber } from "../src";

type Hook = (...args: unknown[]) => void;
type Hooks = Record<"insert" | "update" | "upsert", (hook: Hook) => void>;
// collection-hooks has no after.upsert: an upsert runs after.insert or after.update.

/**
 * Upserts a new and then an existing document with upsertAsync, and again with a synchronous
 * upsert in a fiber: both must give the same results and fire the same hooks, upsert hooks
 * included.
 */
export async function checkUpsertLikeUpsertAsync(): Promise<void> {
	const Collection = new Mongo.Collection<{ _id: string; n?: number }>(
		`upsert-${Random.id()}`,
	);
	const { before, after } = Collection as unknown as {
		before: Hooks;
		after: Hooks;
	};
	const fired: string[] = [];

	before.upsert(() => void fired.push("before.upsert"));
	for (const method of ["insert", "update"] as const) {
		before[method](() => void fired.push(`before.${method}`));
		after[method](() => void fired.push(`after.${method}`));
	}

	const asyncResults = [
		await Collection.upsertAsync({ _id: "u" }, { $set: { n: 1 } }),
		await Collection.upsertAsync({ _id: "u" }, { $set: { n: 2 } }),
	];
	const asyncFired = fired.splice(0);

	await Collection.removeAsync({});

	const syncResults = await Fiber.run(() => [
		Collection.upsert({ _id: "u" }, { $set: { n: 1 } }),
		Collection.upsert({ _id: "u" }, { $set: { n: 2 } }),
	]);

	assert.deepEqual(asyncResults, [
		{ numberAffected: 1, insertedId: "u" },
		{ numberAffected: 1 },
	]);
	assert.deepEqual(syncResults, asyncResults);
	// The upsert hooks, and the update hooks only once (collection-hooks runs the upsert itself
	// with the hooks of insert and update off).
	assert.deepEqual(asyncFired, [
		"before.upsert",
		"after.insert",
		"before.upsert",
		"after.update",
	]);
	assert.deepEqual(fired, asyncFired);
	assert.deepEqual(await Collection.findOneAsync("u"), { _id: "u", n: 2 });
}

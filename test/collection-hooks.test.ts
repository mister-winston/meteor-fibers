/// <reference types="mocha" />

import assert from "node:assert/strict";
import { Meteor } from "meteor/meteor";
import { Mongo } from "meteor/mongo";
import { Random } from "meteor/random";
import { Fiber } from "../src";
import { checkUpsertLikeUpsertAsync } from "./upsert-hooks";

type Hook = (...args: unknown[]) => void;
type Hooks = Record<
	"insert" | "update" | "remove" | "findOne",
	(hook: Hook) => void
>;

describe("matb33:collection-hooks", () => {
	const Collection = new Mongo.Collection<{ _id: string; n?: number }>(
		`hooks-${Random.id()}`,
	);
	const { before, after } = Collection as unknown as {
		before: Hooks;
		after: Hooks;
	};
	const fired: string[] = [];

	for (const method of ["insert", "update", "remove", "findOne"] as const) {
		before[method](() => void fired.push(`before.${method}`));
		after[method](() => void fired.push(`after.${method}`));
	}

	beforeEach(() => {
		fired.length = 0;
	});

	it("runs the hooks of synchronous insert, update, findOne and remove in a fiber", async () => {
		await Fiber.run(() => {
			assert.equal(Collection.insert({ _id: "a" }), "a");
			assert.equal(Collection.update({ _id: "a" }, { $set: { n: 1 } }), 1);
			assert.deepEqual(Collection.findOne({ _id: "a" }), { _id: "a", n: 1 });
			assert.equal(Collection.remove({ _id: "a" }), 1);
		});

		assert.deepEqual(fired, [
			"before.insert",
			"after.insert",
			"before.update",
			"after.update",
			"before.findOne",
			"after.findOne",
			"before.remove",
			"after.remove",
		]);
	});

	it("runs the same hooks as the async methods", async () => {
		await Collection.insertAsync({ _id: "b" });
		await Collection.updateAsync({ _id: "b" }, { $set: { n: 2 } });
		await Collection.findOneAsync({ _id: "b" });
		await Collection.removeAsync({ _id: "b" });
		const asyncFired = [...fired];

		fired.length = 0;
		await Fiber.run(() => {
			Collection.insert({ _id: "b" });
			Collection.update({ _id: "b" }, { $set: { n: 2 } });
			Collection.findOne({ _id: "b" });
			Collection.remove({ _id: "b" });
		});

		assert.deepEqual(fired, asyncFired);
	});

	it("a synchronous upsert in a fiber runs the upsert hooks and returns what upsertAsync does", () =>
		checkUpsertLikeUpsertAsync());
});

describe("matb33:collection-hooks in fibers", () => {
	type Doc = { _id: string; n?: number; m?: number };
	type Controller = { replace(hook: Hook): Controller; remove(): boolean };
	type Registry = Record<
		"insert" | "update" | "remove" | "findOne",
		(hook: Hook) => Controller
	>;
	type Hooked = { before: Registry; after: Registry };

	const Ref = new Mongo.Collection<{ _id: string; n: number }>(
		`ref-${Random.id()}`,
	);
	// A synchronous read: it throws outside a fiber.
	const readRef = () => Ref.findOne("r")?.n;

	const create = () => {
		const Collection = new Mongo.Collection<Doc>(`fiber-hooks-${Random.id()}`);

		return { Collection, ...(Collection as unknown as Hooked) };
	};

	before(() => Ref.upsertAsync("r", { $set: { n: 42 } }));

	it("runs a later before.insert hook of insertAsync in a fiber", async () => {
		const { Collection, before } = create();
		let inFiber: boolean | undefined;

		// The first hook runs before the wrapper's first await; the second after it.
		before.insert(() => undefined);
		before.insert((_userId, doc) => {
			inFiber = Fiber.inFiber();
			(doc as Doc).n = readRef();
		});

		await Collection.insertAsync({ _id: "a" });

		assert.equal(inFiber, true);
		assert.deepEqual(await Collection.findOneAsync("a"), { _id: "a", n: 42 });
	});

	it("runs the before.update and after.insert hooks in a fiber", async () => {
		const { Collection, before, after } = create();
		const read: (number | undefined)[] = [];

		after.insert(() => void read.push(readRef()));
		before.update((_userId, _doc, _fieldNames, modifier) => {
			(modifier as { $set: Partial<Doc> }).$set.m = readRef();
		});

		await Collection.insertAsync({ _id: "b" });
		await Collection.updateAsync("b", { $set: { n: 1 } });

		assert.deepEqual(read, [42]);
		assert.deepEqual(await Collection.findOneAsync("b"), {
			_id: "b",
			n: 1,
			m: 42,
		});
	});

	it("runs the before.findOne hooks of findOneAsync in a fiber", async () => {
		const { Collection, before } = create();
		const read: (number | undefined)[] = [];

		await Collection.insertAsync({ _id: "c" });
		before.findOne(() => void read.push(readRef()));
		before.findOne(() => void read.push(readRef()));

		assert.deepEqual(await Collection.findOneAsync("c"), { _id: "c" });
		assert.deepEqual(read, [42, 42]);
	});

	it("still cancels the operation when a hook returns false", async () => {
		const { Collection, before } = create();

		await Collection.insertAsync({ _id: "d" });
		before.remove(() => readRef() !== 42);

		await Collection.removeAsync("d");

		assert.deepEqual(await Collection.findOneAsync("d"), { _id: "d" });
	});

	it("rejects with the error a hook throws", async () => {
		const { Collection, before } = create();
		const error = new Error("refused");

		before.insert(() => undefined);
		before.insert(() => {
			readRef();
			throw error;
		});

		await assert.rejects(Collection.insertAsync({ _id: "e" }), error);
		assert.equal(await Collection.findOneAsync("e"), undefined);
	});

	it("runs a hook set with replace in a fiber", async () => {
		const { Collection, before } = create();

		before.insert(() => undefined);
		before
			.insert(() => undefined)
			.replace((_userId, doc) => {
				(doc as Doc).n = readRef();
			});

		await Collection.insertAsync({ _id: "f" });

		assert.deepEqual(await Collection.findOneAsync("f"), { _id: "f", n: 42 });
	});

	it("runs the hooks of Meteor.users, created before this package loaded, in a fiber", async () => {
		const users = Meteor.users as unknown as Mongo.Collection<Doc> & Hooked;
		const _id = Random.id();
		const controllers = [
			users.before.insert(() => undefined),
			users.before.insert((_userId, doc) => {
				(doc as Doc).n = readRef();
			}),
		];

		try {
			await users.insertAsync({ _id });

			assert.equal((await users.findOneAsync(_id))?.n, 42);
		} finally {
			for (const controller of controllers) {
				controller.remove();
			}

			await users.removeAsync(_id);
		}
	});
});

// A local collection (no name) has minimongo's synchronous methods, which collection-hooks 2 does not wrap:
// it wraps only the async ones. In a fiber, the synchronous methods run the async ones, as on a server collection.
describe("matb33:collection-hooks on a local collection", () => {
	const Collection = new Mongo.Collection<{
		_id: string;
		n?: number;
		total?: number;
	}>(null);
	const { before, after } = Collection as unknown as {
		before: Hooks;
		after: Hooks;
	};
	const fired: string[] = [];

	for (const method of ["insert", "update", "remove", "findOne"] as const) {
		before[method](() => void fired.push(`before.${method}`));
		after[method](() => void fired.push(`after.${method}`));
	}

	// A before.update hook that adds to the modifier
	before.update(((...args: unknown[]) => {
		const modifier = args[3] as { $set?: Record<string, unknown> };

		if (modifier.$set && "n" in modifier.$set) {
			modifier.$set.total = (modifier.$set.n as number) * 10;
		}
	}) as Hook);

	beforeEach(() => {
		fired.length = 0;
	});

	it("runs the hooks of synchronous insert, update, findOne and remove in a fiber, and keeps what they change", async () => {
		await Fiber.run(() => {
			assert.equal(Collection.insert({ _id: "a" }), "a");
			assert.equal(Collection.update({ _id: "a" }, { $set: { n: 1 } }), 1);
			assert.deepEqual(Collection.findOne({ _id: "a" }), {
				_id: "a",
				n: 1,
				total: 10,
			});
			assert.equal(Collection.remove({ _id: "a" }), 1);
		});

		assert.deepEqual(fired, [
			"before.insert",
			"after.insert",
			"before.update",
			"after.update",
			"before.findOne",
			"after.findOne",
			"before.remove",
			"after.remove",
		]);
	});

	it("keeps the synchronous methods outside a fiber", () => {
		assert.equal(Fiber.inFiber(), false);
		assert.equal(Collection.insert({ _id: "b" }), "b");
		assert.equal(Collection.remove({ _id: "b" }), 1);
	});
});

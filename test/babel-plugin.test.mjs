// babel-plugin.js with the runtime of src/async-runtime.ts, in plain Node (npm run test:plugin).

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, before, describe, test } from "node:test";
import { transformAsync } from "@babel/core";
import { createAsyncRuntime, isCompiledAsync } from "../src/async-runtime.ts";

const plugin = createRequire(import.meta.url)("../babel-plugin.js");
const { Fiber } = createRequire(new URL("../.npm/package/", import.meta.url))(
	"@mrwinston/fibers",
);

const _asyncRuntime = createAsyncRuntime(Fiber);
const sleep = (ms, value) =>
	new Promise((resolve) => setTimeout(resolve, ms, value));

async function compile(source, sourceType = "script", caller = undefined) {
	const result = await transformAsync(source, {
		babelrc: false,
		configFile: false,
		sourceType,
		parserOpts: { allowReturnOutsideFunction: true },
		plugins: [plugin],
		...(caller && { caller }),
	});
	return result.code;
}

/** As Meteor would: the compiled code requires the runtime from this package. */
function fakeRequire(id) {
	assert.equal(id, "meteor/winstonpos:fibers");
	return { _asyncRuntime };
}

/** Compiles `source` (a function body) and runs it with `scope`'s entries as parameters. */
async function run(source, scope = {}) {
	const code = await compile(source);
	const names = ["require", ...Object.keys(scope)];
	return new Function(...names, code)(fakeRequire, ...Object.values(scope));
}

const scope = { Fiber, sleep };

describe("babel-plugin", () => {
	test("code after an await still runs in a fiber", async () => {
		const result = await run(
			`
			const find = () => Fiber.await(Promise.resolve(6));
			const func = async () => {
				const before = Fiber.inFiber();
				await sleep(1);
				const after = Fiber.inFiber();
				await sleep(1);
				return [before, after, find()];
			};
			return Fiber.run(() => Fiber.await(func()));
			`,
			scope,
		);
		assert.deepEqual(result, [true, true, 6]);
	});

	test("works outside a fiber: each call starts its own", async () => {
		const result = await run(
			`
			async function f(x) { await sleep(1); return [Fiber.inFiber(), Fiber.await(sleep(1, x))]; }
			return f(5);
			`,
			scope,
		);
		assert.deepEqual(result, [true, 5]);
	});

	test("returns a native promise; throws reject it, also before the first await", async () => {
		const { syncThrow, asyncThrow, promise } = await run(
			`
			const syncThrow = async () => { throw new RangeError("sync"); };
			const asyncThrow = async () => { await sleep(1); throw new TypeError("async"); };
			return { syncThrow, asyncThrow, promise: syncThrow() };
			`,
			scope,
		);
		assert.ok(promise instanceof Promise);
		await assert.rejects(promise, RangeError);
		await assert.rejects(asyncThrow(), TypeError);
		await assert.rejects(syncThrow(), RangeError);
	});

	test("parameter errors reject; simple parameters keep length", async () => {
		const { destructure, defaults, simple } = await run(
			`
			const destructure = async ({ a }) => a;
			const defaults = async (x = (() => { throw new RangeError("default"); })()) => x;
			async function simple(a, b, ...rest) { return [a, b, rest]; }
			return { destructure, defaults, simple };
			`,
		);
		const rejected = destructure();
		assert.ok(rejected instanceof Promise);
		await assert.rejects(rejected, TypeError);
		await assert.rejects(defaults(), RangeError);
		assert.equal(await destructure({ a: 1 }), 1);
		assert.equal(await defaults(2), 2);
		assert.equal(simple.length, 2);
		assert.equal(simple.name, "simple");
		assert.deepEqual(await simple(1, 2, 3, 4), [1, 2, [3, 4]]);
	});

	test("returning a promise waits for it, inside try", async () => {
		const result = await run(
			`
			const f = async (p) => { try { return p; } catch (e) { return "caught " + e.message; } };
			return Promise.all([f(sleep(1, "ok")), f(Promise.reject(new Error("no")))]);
			`,
			scope,
		);
		// A native async function returns the rejection; this one catches it (as `return await`).
		assert.deepEqual(result, ["ok", "caught no"]);
	});

	test("calls run concurrently", async () => {
		const order = await run(
			`
			const order = [];
			const f = async (name, ms) => { order.push(name + " start"); await sleep(ms); order.push(name + " end"); };
			const all = Promise.all([f("a", 20), f("b", 1)]);
			order.push("returned");
			return all.then(() => order);
			`,
			scope,
		);
		assert.deepEqual(order, [
			"a start",
			"b start",
			"returned",
			"b end",
			"a end",
		]);
	});

	test("keeps this, arguments and super", async () => {
		const result = await run(
			`
			class Base { value() { return "base"; } }
			class Child extends Base {
				constructor() { super(); this.x = 1; }
				async m() { await sleep(1); return [this.x, arguments.length, super.value()]; }
				static async s() { return this.name; }
			}
			const obj = { y: 2, async m(a) { await null; return [this.y, arguments[0]]; } };
			function outer() { return (async () => { await null; return [this.z, arguments[0]]; })(); }
			return Promise.all([new Child().m(7, 8), Child.s(), obj.m("a"), outer.call({ z: 3 }, "b")]);
			`,
			scope,
		);
		assert.deepEqual(result, [[1, 2, "base"], "Child", [2, "a"], [3, "b"]]);
	});

	test("nested functions: inner returns and awaits belong to the inner function", async () => {
		const result = await run(
			`
			async function outer() {
				const plain = [1, 2].map((x) => { return x * 2; });
				const inner = async () => { await sleep(1); return Fiber.await(sleep(1, "inner")); };
				return [plain, await inner(), Fiber.inFiber()];
			}
			return outer();
			`,
			scope,
		);
		assert.deepEqual(result, [[2, 4], "inner", true]);
	});

	test("for await: async iterables, sync iterables of promises, break closes", async () => {
		const result = await run(
			`
			const log = [];
			async function* gen() {
				try { yield 1; await sleep(1); yield 2; yield 3; } finally { log.push("closed"); }
			}
			async function f() {
				const seen = [];
				for await (const x of gen()) { seen.push([x, Fiber.inFiber()]); if (x === 2) break; }
				for await (const y of [sleep(1, "a"), "b"]) seen.push(y);
				return seen;
			}
			return f().then((seen) => [seen, log]);
			`,
			scope,
		);
		assert.deepEqual(result, [[[1, true], [2, true], "a", "b"], ["closed"]]);
	});

	test("imports the runtime in modules, requires it in scripts, once per file", async () => {
		const source =
			"async function f() { await x; }\nasync function g() { await y; }";
		const module = await compile(source, "module");
		assert.match(
			module,
			/^import \{ _asyncRuntime as _fibers \} from "meteor\/winstonpos:fibers";\n/,
		);
		assert.equal(module.match(/winstonpos:fibers/g).length, 1);
		assert.match(
			await compile(source),
			/^const _fibers = require\("meteor\/winstonpos:fibers"\)\._asyncRuntime;\n/,
		);
		// Without async functions, nothing is added.
		assert.equal(await compile("function f() {}", "module"), "function f() {}");
	});

	test("leaves async generators and top-level await alone", async () => {
		const code = await compile(
			"async function* g() { await x; }\nawait y;\n",
			"module",
		);
		assert.equal(code, "async function* g() {\n  await x;\n}\nawait y;");
	});

	test("keeps directives on the function", async () => {
		const code = await compile('async function f() { "use strict"; await x; }');
		assert.match(
			code,
			/function f\(\) \{\n\s+"use strict";\n\s+return _fibers\.run/,
		);
	});

	test("refuses await using", async () => {
		await assert.rejects(
			compile("async function f() { await using x = y; }", "module"),
			/`await using` is not supported/,
		);
	});

	test("compiles server code only, when Meteor names the architecture", async () => {
		const source = "async function f() { await x; }";
		for (const arch of ["web.browser", "web.browser.legacy", "web.cordova"]) {
			assert.equal(
				await compile(source, "script", { name: "meteor", arch }),
				"async function f() {\n  await x;\n}",
				arch,
			);
		}
		assert.match(
			await compile(source, "script", {
				name: "meteor",
				arch: "os.linux.x86_64",
			}),
			/_fibers\.run/,
		);
	});

	test("isCompiledAsync recognises every compiled form, and nothing else (src/ddp.ts)", async () => {
		const compiled = await run(
			`
			async function declaration(a) { await a; }
			const expression = async function () {};
			const arrow = async (a) => await a;
			const withDefaults = { async method(a = 1, { b } = {}) { await a; } }.method;
			class K { async method() {} static async staticMethod() {} }
			const _fibers = 0; // a second runtime name in the same scope
			const inner = async () => _fibers;
			return [declaration, expression, arrow, withDefaults, K.prototype.method, K.staticMethod, inner];
			`,
		);
		const notCompiled = [
			async () => {},
			async function native() {},
			function plain() {
				return 1;
			},
			({ a }) => a,
			() => ({ run() {} }),
		];

		assert.deepEqual(
			compiled.map(isCompiledAsync),
			compiled.map(() => true),
		);
		assert.deepEqual(
			notCompiled.map(isCompiledAsync),
			notCompiled.map(() => false),
		);
	});

	describe("on a platform without fibers", () => {
		const platform = Object.getOwnPropertyDescriptor(process, "platform");
		before(() =>
			Object.defineProperty(process, "platform", { value: "darwin" }),
		);
		after(() => Object.defineProperty(process, "platform", platform));

		test("compiles nothing: the package loads its stub Fiber there", async () => {
			assert.equal(
				await compile("async function f() { await x; }"),
				"async function f() {\n  await x;\n}",
			);
		});
	});
});

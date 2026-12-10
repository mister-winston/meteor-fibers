// rspack-loader.js, called as Rspack calls a loader (npm run test:plugin).

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, test } from "node:test";

const loader = createRequire(import.meta.url)("../rspack-loader.js");

/** Calls the loader with a loader context; `target` is the compiler's `target` option. */
function callLoader(source, { inputMap, target } = {}) {
	return new Promise((resolve, reject) => {
		loader.call(
			{
				resourcePath: "/app/server/file.js",
				sourceMap: true,
				_compiler: target === undefined ? undefined : { options: { target } },
				async: () => (error, code, map) =>
					error ? reject(error) : resolve({ code, map }),
			},
			source,
			inputMap,
		);
	});
}

const source = "export const f = async () => await x;";

describe("rspack-loader", () => {
	test("compiles async functions for a node target, with a source map", async () => {
		for (const target of ["node", ["node", "es2022"], undefined]) {
			const { code, map } = await callLoader(source, { target });
			assert.match(
				code,
				/^import \{ _asyncRuntime as _fibers \} from "meteor\/winstonpos:fibers";\n/,
			);
			assert.match(code, /_fibers\.run/);
			assert.deepEqual(map.sources, ["file.js"]);
		}
	});

	test("requires the runtime in CommonJS modules", async () => {
		const { code } = await callLoader("module.exports = async () => await x;", {
			target: "node",
		});
		assert.match(
			code,
			/^const _fibers = require\("meteor\/winstonpos:fibers"\)\._asyncRuntime;\n/,
		);
	});

	test("leaves code for a web target alone", async () => {
		const { code } = await callLoader(source, { target: "web" });
		assert.doesNotMatch(code, /_fibers/);
	});

	test("passes files without async through unchanged", async () => {
		const inputMap = { version: 3 };
		const plain = "export const f = () => 1;";
		const result = await callLoader(plain, { inputMap, target: "node" });
		assert.equal(result.code, plain);
		assert.equal(result.map, inputMap);
	});

	test("rspackRule: after the other loaders, outside node_modules, overridable", () => {
		const rule = loader.rspackRule();
		assert.equal(createRequire(import.meta.url)(rule.loader), loader);
		assert.equal(rule.enforce, "post");
		assert.ok(rule.test.test("server/main.ts"));
		assert.ok(rule.exclude.test("node_modules/x/index.js"));
		assert.ok(rule.exclude.test("/app/.meteor/local/build/entry.js"));
		// An include keeps @meteorjs/rspack's mergeSplitOverlap from replacing builtin:swc-loader
		assert.deepEqual(rule.include, [process.cwd()]);
		assert.equal(
			loader.rspackRule({ exclude: /vendor/ }).exclude.source,
			"vendor",
		);
	});
});

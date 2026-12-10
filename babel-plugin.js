// A Babel plugin (Babel 7 or 8) that compiles async functions in Meteor server code to fibers:
// their whole body runs in one fiber, so code after an `await` still runs in a fiber and can
// make synchronous collection calls, Fiber.await and Fiber.wrap'd calls. See README.md.
//
//   async function f(a) { const x = await g(a); return h(x); }
// becomes
//   import { _asyncRuntime as _fibers } from "meteor/winstonpos:fibers";
//   function f(a) { return _fibers.run(() => { const x = _fibers.await(g(a)); return _fibers.return(h(x)); }); }
//
// - `run` starts a fiber (Fiber.run) and returns its promise, as the async function would.
// - `await x` becomes Fiber.await(x); `return x` waits for x when it is a promise (Fiber.run
//   refuses a function that returns one).
// - `for await (... of x)` loops over a sync iterator whose next() and return() Fiber.await.
// - Parameters with defaults or destructuring move into the fiber, so their errors reject the
//   promise instead of throwing.
// - Left alone: async generators, top-level await (outside any function).
// - Only server code is compiled: Meteor passes caller { name: "meteor", arch }, and a .babelrc
//   applies to a package's client and server code alike. Nothing is compiled on a platform where
//   this package loads its stub Fiber (Babel runs on the machine that runs the server).
//
// It runs in Meteor's build tool, from a .babelrc, so it is plain CommonJS with no dependencies,
// and module.exports is the plugin itself.

const { isSupportedPlatform } = require("./src/lib");

const NAME = "winstonpos:fibers/babel-plugin";
const RUNTIME_MODULE = "meteor/winstonpos:fibers";

/**
 * @param {import("@babel/core").PluginAPI} api
 * @returns {import("@babel/core").PluginObject<import("@babel/core").PluginPass & { runtime?: import("@babel/types").Identifier }>}
 */
module.exports = function fibersAsync(api) {
	api.assertVersion("^7.0.0 || ^8.0.0");

	const t = api.types;
	const supported = api.cache.using(isSupportedPlatform);
	const arch = api.caller((caller) =>
		caller && "arch" in caller ? caller.arch : undefined,
	);

	if (!supported || (typeof arch === "string" && !arch.startsWith("os."))) {
		return { name: NAME, visitor: {} };
	}

	/**
	 * The runtime's local name in this file; the import is added when first needed.
	 * @param {any} state
	 * @param {import("@babel/core").NodePath} path
	 */
	function runtime(state, path) {
		if (state.runtime === undefined) {
			const program =
				/** @type {import("@babel/core").NodePath<import("@babel/types").Program>} */ (
					path.findParent((p) => p.isProgram())
				);
			const local = program.scope.generateUidIdentifier("fibers");
			state.runtime = local;
			program.unshiftContainer(
				"body",
				program.node.sourceType === "module"
					? // import { _asyncRuntime as _fibers } from "meteor/winstonpos:fibers";
						t.importDeclaration(
							[
								t.importSpecifier(
									t.cloneNode(local),
									t.identifier("_asyncRuntime"),
								),
							],
							t.stringLiteral(RUNTIME_MODULE),
						)
					: // const _fibers = require("meteor/winstonpos:fibers")._asyncRuntime;
						t.variableDeclaration("const", [
							t.variableDeclarator(
								t.cloneNode(local),
								t.memberExpression(
									t.callExpression(t.identifier("require"), [
										t.stringLiteral(RUNTIME_MODULE),
									]),
									t.identifier("_asyncRuntime"),
								),
							),
						]),
			);
		}
		return t.cloneNode(state.runtime);
	}

	/**
	 * `_fibers.method(...args)`
	 * @param {any} state
	 * @param {import("@babel/core").NodePath} path
	 * @param {string} method
	 * @param {import("@babel/types").Expression[]} args
	 */
	function call(state, path, method, args) {
		return t.callExpression(
			t.memberExpression(runtime(state, path), t.identifier(method)),
			args,
		);
	}

	/**
	 * @param {import("@babel/core").NodePath<import("@babel/types").Function>} path
	 * @param {any} state
	 */
	function compile(path, state) {
		const fn = path.node;

		if (!t.isBlockStatement(fn.body)) {
			fn.body = t.blockStatement([t.returnStatement(fn.body)]);
		}

		// The body's own awaits, returns and for-awaits; nested functions were compiled already
		// (Function exit runs inside out), and their awaits and returns are theirs.
		path.get("body").traverse({
			Function(inner) {
				inner.skip();
			},
			AwaitExpression(p) {
				p.replaceWith(call(state, p, "await", [p.node.argument]));
			},
			ReturnStatement(p) {
				// Mutated, not replaced: a replacement would be visited again.
				if (p.node.argument) {
					p.node.argument = call(state, p, "return", [p.node.argument]);
				}
			},
			ForOfStatement(p) {
				if (p.node.await) {
					p.node.await = false;
					p.node.right = call(state, p, "iterate", [p.node.right]);
				}
			},
			VariableDeclaration(p) {
				if (/** @type {string} */ (p.node.kind) === "await using") {
					throw p.buildCodeFrameError(
						`${NAME}: \`await using\` is not supported in async functions`,
					);
				}
			},
		});

		const body = /** @type {import("@babel/types").BlockStatement} */ (fn.body);
		// Directives ("use strict") stay on the function.
		const directives = body.directives;
		body.directives = [];
		let fiberBody;

		if (fn.params.every(isSimpleParam)) {
			fiberBody = t.arrowFunctionExpression([], body);
		} else {
			// (a = f(), { b }) => ...  becomes  (...args) => run(() => ((a = f(), { b }) => ...)(...args))
			const args = path.scope.generateUidIdentifier("args");
			// No TS parameter properties: they exist only in constructors, never async.
			const inner = t.arrowFunctionExpression(
				/** @type {any} */ (fn.params),
				body,
			);
			fn.params = [t.restElement(args)];
			fiberBody = t.arrowFunctionExpression(
				[],
				t.callExpression(inner, [t.spreadElement(t.cloneNode(args))]),
			);
		}

		fn.async = false;
		fn.body = t.blockStatement(
			[t.returnStatement(call(state, path, "run", [fiberBody]))],
			directives,
		);
	}

	return {
		name: NAME,
		visitor: {
			Function: {
				exit(path, state) {
					if (path.node.async && !path.node.generator) {
						compile(path, state);
					}
				},
			},
		},
	};
};

/**
 * Can't throw while the arguments are bound.
 * @param {import("@babel/types").Node} param
 */
function isSimpleParam(param) {
	return (
		param.type === "Identifier" ||
		(param.type === "RestElement" && param.argument.type === "Identifier")
	);
}

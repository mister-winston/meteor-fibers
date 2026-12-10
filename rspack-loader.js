// An Rspack (or webpack) loader that runs babel-plugin.js on app code built by Meteor's Rspack
// integration (`"modern": true`). See README.md.
//
// In rspack.config.js, with this package in <app>/packages/meteor-fibers/:
//
//   const { rspackRule } = require("./packages/meteor-fibers/rspack-loader.js");
//   module.exports = defineConfig((Meteor) => ({
//     ...(Meteor.isServer && { module: { rules: [rspackRule()] } }),
//   }));
//
// It needs @babel/core (7 or 8) in the app's node_modules. Like babel-plugin.js, it is plain
// CommonJS: rspack.config.js requires it as it is.

const plugin = require("./babel-plugin.js");

/** Quick filter: most modules have no async function, and need no parse. */
const MAY_HAVE_ASYNC = /\basync\b/;

/**
 * Meteor's caller metadata for the plugin: it compiles nothing for a web target, so a rule
 * added to the client config too leaves client code alone.
 * @param {unknown} target the compiler's `target` option
 */
function archOf(target) {
	const targets = Array.isArray(target) ? target : [target];
	return targets.some((t) => typeof t === "string" && t.startsWith("node"))
		? "os.node"
		: "web.browser";
}

/**
 * @this {{ resourcePath: string, sourceMap?: boolean, async(): (error: unknown, code?: string, map?: unknown) => void, _compiler?: { options?: { target?: unknown } } }}
 * @param {string} source
 * @param {unknown} [inputMap]
 */
function fibersLoader(source, inputMap) {
	const callback = this.async();

	if (!MAY_HAVE_ASYNC.test(source)) {
		callback(null, source, inputMap);
		return;
	}

	const target = this._compiler?.options?.target;
	// Babel 8 is ESM only: import() loads either version.
	import("@babel/core")
		.then(({ transformAsync }) =>
			transformAsync(source, {
				babelrc: false,
				configFile: false,
				filename: this.resourcePath,
				sourceType: "unambiguous",
				sourceMaps: this.sourceMap === true,
				inputSourceMap: /** @type {any} */ (inputMap) || undefined,
				plugins: [plugin],
				caller: {
					name: "winstonpos:fibers/rspack-loader",
					// No target (a loader called directly): compile.
					...(target !== undefined && { arch: archOf(target) }),
					supportsStaticESM: true,
				},
			}),
		)
		.then(
			(result) =>
				callback(null, result?.code ?? source, result?.map ?? inputMap),
			callback,
		);
}

/**
 * A rule that runs the loader on JS and TS modules outside node_modules, after the other loaders
 * (Meteor's builtin:swc-loader, which compiles TypeScript and JSX away first).
 *
 * The rule needs an `include`. `defineConfig` merges app rules with `mergeSplitOverlap` from
 * @meteorjs/rspack: an app rule that matches the same extensions as a built-in rule, with the
 * same `include`, replaces that rule. Without an `include` this rule would replace
 * builtin:swc-loader, and Babel would get TypeScript and JSX.
 * @param {Record<string, unknown>} [overrides]
 */
function rspackRule(overrides = {}) {
	return {
		test: /\.(?:[mc]?js|jsx|[mc]?ts|tsx)$/i,
		include: [process.cwd()],
		exclude: /node_modules|\.meteor[\\/]local/,
		enforce: /** @type {const} */ ("post"),
		loader: __filename,
		...overrides,
	};
}

module.exports = fibersLoader;
module.exports.rspackRule = rspackRule;

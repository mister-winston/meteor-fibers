# winstonpos:fibers

Brings back synchronous MongoDB collection calls on the Meteor 3 server, using fibers from
[`@mrwinston/fibers`](https://www.npmjs.com/package/@mrwinston/fibers).

Meteor 3 removed fibers, so server-side `Collection.findOne()`, `insert()`, `cursor.fetch()` and
friends either throw or return promises. This package patches those methods so that, **when
called inside a fiber**, they run the matching `*Async` method and wait for it with
`Fiber.await`. Only the calling fiber waits; the event loop keeps running. Outside a fiber
the original Meteor behavior is unchanged.

Use it to keep legacy synchronous code (for example, code shared between client and server)
working on Meteor 3 while you migrate to `async`/`await`.

## Requirements

- Meteor 3.5.4 or later
- Server only
- x64 Linux with glibc, plus the other requirements of
  [`@mrwinston/fibers`](https://www.npmjs.com/package/@mrwinston/fibers) (Node.js 24 or 26, an
  unstripped `node` binary). On any other platform the package loads a stub; see
  [Unsupported platforms](#unsupported-platforms).

## Installation

```sh
meteor add winstonpos:fibers
```

## Usage

Wrap synchronous code in `Fiber.run`. It returns a promise of the callback's result.

```ts
import { Fiber } from "meteor/winstonpos:fibers";
import { Mongo } from "meteor/mongo";

const Orders = new Mongo.Collection<{ _id: string; total: number }>("orders");

function closeOrder(id: string) {
	// Plain synchronous code, no async/await
	const order = Orders.findOne({ _id: id });
	if (!order) throw new Error("Order not found");

	Orders.update({ _id: id }, { $set: { closed: true } });
	return order.total;
}

Meteor.methods({
	async "orders.close"(id: string) {
		return Fiber.run(() => closeOrder(id));
	},
});
```

You can also call `Fiber.await(promise)` directly inside a fiber to wait for any other promise.
`Fiber` is the API from `@mrwinston/fibers`; see its README for the full reference.

## What gets patched

**Collection methods**, on every server-side collection: `insert`, `update`, `upsert`,
`remove` and `findOne` (Meteor's `CLIENT_ONLY_METHODS`). Inside a fiber each one calls its
`*Async` counterpart and waits for it. The `*Async` method is looked up at each call, so hooks
that `matb33:collection-hooks` adds to it run for the synchronous call too. Collections that
existed before the package loaded are patched when it loads.

**`Mongo.Collection.prototype` write methods**: `insert`, `update`, `upsert` and `remove`.
Inside a fiber each one runs its `*Async` method (`insertAsync`, …) and waits for it; a rejection
is thrown. Packages replace the `*Async` methods, or wrap both (`aldeed:collection2` 4.x); a wrapper
of the `*Async` method runs, one of the synchronous method alone does not. Outside a fiber each
one runs as it is, also a replacement made before or after this package loads, so Meteor's own
throws "… is not available on the server".
An assignment to one collection instance replaces the method of that instance only, unwrapped.
`upsert` in a fiber runs `upsertAsync`, so it fires the same `matb33:collection-hooks` hooks
(`before.upsert`) and returns the same `{ numberAffected, insertedId }`; like Meteor's own
`upsert` it takes no callback. The others take a callback as on Meteor 2: the `*Async` method runs
without it, and the callback runs once, after the write returns, in a fiber of its own:
`cb(null, result)`, or `cb(error)` instead of a throw.

**Methods and publications**: every handler of `Meteor.methods`, `Meteor.server.methods`,
`Meteor.publish` and `Meteor.server.publish` (by name, with `null`, or as an object of
publications) runs in a fiber of its own, and so do the handlers that packages registered before
this package loaded. An async function compiled by `babel-plugin.js` starts its own fiber, so it
is registered as it is. `Meteor.methods` and `Meteor.publish` wrap the handlers and then call the
`Meteor.methods` and `Meteor.publish` that were there, so the wrapper of a package that loaded
before this one stays (`matb33:collection-hooks` wraps `Meteor.publish`). If a package that loaded
before this one replaced `Meteor.server.method_handlers` or `publish_handlers` with a `Proxy`
(`montiapm:agent` does), the server does not start: list this package above it in
`.meteor/packages`.

**`matb33:collection-hooks` hooks**: every `before` and `after` hook of `insert`, `update`,
`upsert`, `remove` and `findOne` runs in a fiber. The wrappers of collection-hooks are async
functions, so without this a hook runs outside any fiber after their first `await`: all `update`
and `remove` hooks, all `after` hooks, and every `before.insert` hook but the first. A hook that
is called in a fiber already runs in that fiber; any other call starts a fiber of its own, so hooks
of one call do not share a fiber. Hooks are wrapped when they are registered (also with
`replace`), on new collections and on collections that existed before this package loaded, such as
`Meteor.users`. `find` hooks are left as they are: collection-hooks calls `before.find`
synchronously and does not await a synchronous `after.find`. collection-hooks is a weak
dependency, so it loads before this package when the app uses it.

**Cursor methods**: `count`, `fetch`, `map` and `forEach` (Meteor's `ASYNC_CURSOR_METHODS`).
Inside a fiber they return values instead of promises.

**Cursor iteration**: `for (const doc of cursor)` works inside a fiber. This one is not
conditional: iterating a cursor synchronously outside a fiber throws.

Outside a fiber the patched methods fall through to Meteor's original implementation, which
throws for the collection methods and `count`, and returns a promise for `fetch`, `map` and
`forEach`.

## Async functions

An `await` leaves the fiber: native async functions continue on the microtask queue, outside
any fiber, so after the first `await` synchronous collection calls throw again.

```js
async function closeOrder(id) {
	Orders.findOne({ _id: id }); // works: still in the caller's fiber
	await somethingElse();
	Orders.findOne({ _id: id }); // throws: no longer in a fiber
}

Fiber.run(() => Fiber.await(closeOrder(id)));
```

Without a build step, start a fiber again after an `await`: `return Fiber.run(() => ...)`.

`babel-plugin.js` instead compiles every `async` function in server code so that its whole body
runs in one fiber, as `Promise.asyncApply` did before Meteor 3:

```js
async function f(a) {
	const x = await g(a);
	return h(x);
}
// becomes, roughly:
import { _asyncRuntime as _fibers } from "meteor/winstonpos:fibers";
function f(a) {
	return _fibers.run(() => {
		const x = _fibers.await(g(a));
		return _fibers.return(h(x));
	});
}
```

- Each call starts a fiber (from the pool) and returns a native promise, so calls still run
  concurrently. A throw, also from a parameter default or destructuring, rejects it.
- `await x` is `Fiber.await(x)`. `return x` waits for `x` if it is a promise, inside any
  `try`, like `return await x`.
- `for await` works; `await using` is refused at compile time.
- Async generators and top-level `await` are left as they are.
- The compiled functions are plain functions: `util.types.isAsyncFunction(f)` is false.
- Only server code is compiled; client code keeps native async functions.
- On an [unsupported platform](#unsupported-platforms) nothing is compiled, so async functions
  behave as in stock Meteor 3 there.
- A call costs a fiber start (about 1.5 µs) on top of the function's own work.

### Packages and app code built by Meteor

Meteor applies a `.babelrc` only on its Babel path, not its SWC path (the default with
`"modern"`), and looks for it only in the root of the app or the package. To set it up:

1. Send the code through Babel, in the app's `package.json`. `excludeApp` takes regular
   expressions matched against app file paths, `excludePackages` package names:

   ```json
   "meteor": {
   	"modern": {
   		"transpiler": {
   			"excludeApp": ["^(server|lib)/"],
   			"excludePackages": ["me:my-package"]
   		}
   	}
   }
   ```

   Without this, SWC compiles the code and ignores the `.babelrc`, without a warning.

2. Add a `.babelrc` that names the plugin by its path, relative to the directory of the
   `.babelrc`. With this package in `<app>/packages/meteor-fibers/`, in the app's root:

   ```json
   { "plugins": ["./packages/meteor-fibers/babel-plugin.js"] }
   ```

   and in another package in `<app>/packages/`:

   ```json
   { "plugins": ["../meteor-fibers/babel-plugin.js"] }
   ```

   If nothing is at that path, the build fails with `Cannot read properties of null (reading 'id')`
   for every file the plugin would compile.

3. Compiled code imports `meteor/winstonpos:fibers`, so a package that uses the plugin needs
   it in its `package.js`. If the package is also used in apps without this package, make it
   weak, so that it is loaded first where it is present and not required elsewhere:

   ```js
   api.use("winstonpos:fibers", "server", { weak: true });
   ```

### App code built by Rspack

With `"modern": true`, Meteor builds app code with Rspack (not Babel or SWC) and reads no
`.babelrc` for it. `rspack-loader.js` runs the plugin there, after Meteor's `builtin:swc-loader`
has compiled TypeScript and JSX away. In `rspack.config.js`, with this package in
`<app>/packages/meteor-fibers/`:

```js
const { defineConfig } = require("@meteorjs/rspack");
const { rspackRule } = require("./packages/meteor-fibers/rspack-loader.js");

module.exports = defineConfig((Meteor) => ({
	...(Meteor.isServer && { module: { rules: [rspackRule()] } }),
}));
```

`rspackRule(overrides?)` runs the loader on JS and TS modules outside `node_modules`; pass
`test`, `exclude` or `include` to change that. The loader needs `@babel/core` (7 or 8) in the
app's `node_modules`, and leaves a module alone if it has no `async` or Rspack builds it for
the web.

## Unhandled rejections

The package registers a `Fiber.setRefusedAwaitHandler` that logs the refusal, including its
error `code`, and the reason to `console.error`. Call `Fiber.setRefusedAwaitHandler` yourself
after the package loads to replace it.

## MontiAPM fiber metrics

Under Meteor 2, `montiapm:agent` sent fiber metrics with each system payload, for the Fibers
charts of Monti's System dashboard. Its fiberless 3.x versions do not. This package adds them
back by default. Turn it off in the settings:

```json
{ "packages": { "winstonpos:fibers": { "monti": false } } }
```

or set `"monti": { "sampleInterval": 1000 }` (ms, the default) to change the sampling. With
`montiapm:agent` in the app, the package wraps `Kadira.models.system.buildPayload` of the agent at startup and adds
to `systemMetrics[0]`, with their Meteor 2 meaning:

- `createdFibers`: fibers created since the previous payload (`Fiber.stats().fibersCreated`)
- `activeFibers`: the average of `Fiber.stats().live`, sampled once a second since the previous
  payload
- `fiberPoolSize`: `Fiber.stats().poolSize`

The other fields of the payload stay as they are, and a field the agent sends itself is not
replaced. Without the agent nothing happens; when the agent does not look as expected (no
`Kadira.models.system.buildPayload`, or a payload without `systemMetrics[0]`), the package logs
one warning and adds nothing. This relies on an internal of the agent (checked against
`montiapm:agent@3.0.0-beta.20`), and the charts only show the fields while Monti's backend still
charts them for agents 3.x (see
[monti-apm/feedback#4](https://github.com/monti-apm/feedback/issues/4)).

## Unsupported platforms

On anything other than Linux x64 (for example a macOS development machine) the package does
not load the native addon, patch any collections or add MontiAPM fiber metrics. It logs a
warning at startup and exports a stub `Fiber`:

- `Fiber.run(fn)` just calls `fn` and returns a promise of its result
- `Fiber.inFiber()` returns `false`
- `Fiber.await` and `Fiber.wrap` throw `Fibers implementation not available`

The server still starts, but synchronous collection calls behave as in stock Meteor 3.

## Development

```sh
npm install           # type definitions for the editor, @babel/core for the plugin tests
npm test              # both of the below
npm run test:plugin   # the Babel plugin and Rspack loader, in plain Node
npm run test:meteor   # the server tests, once, with meteortesting:mocha
npm run test-watch
```

`test/index.test.ts` covers each patched method both inside and outside a fiber, and the
collection write methods with `cultofcoders:redis-oplog` (against a Redis stand-in,
`test/fake-redis.ts`). `test/collection-hooks.test.ts` checks the hooks of synchronous calls (also `upsert`, with
`test/upsert-hooks.ts`), `test/ddp.test.ts` methods and publications.
`test/babel-plugin.test.mjs` compiles code with the plugin and runs it with the runtime of
`src/async-runtime.ts`; `test/rspack-loader.test.mjs` calls the loader as Rspack does.

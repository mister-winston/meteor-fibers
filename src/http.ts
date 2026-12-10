// Runs HTTP.call of Meteor's http package synchronously in a fiber, as on Meteor 2. On Meteor 3 (http 3) HTTP.call
// without a callback returns a promise of the response, where Meteor 2 returned the response itself in a fiber. In a
// fiber the wrapper waits for that promise, so a synchronous caller gets the response, or the error as a throw, as
// before. Outside a fiber, and with a callback, HTTP.call stays as it is. HTTP.get, HTTP.post and the others call
// HTTP.call, so they get the same.

import { Fiber } from "@mrwinston/fibers";
import { isThenable } from "./async-runtime";

type HttpCall = (this: unknown, ...args: unknown[]) => unknown;

// A weak dependency (package.js): when the app uses the http package, it loads before this file.
const HTTP = (
	globalThis as unknown as {
		Package: Record<string, { HTTP?: { call: HttpCall } } | undefined>;
	}
).Package.http?.HTTP;

if (HTTP) {
	const call = HTTP.call;

	HTTP.call = function (this: unknown, ...args: unknown[]) {
		// http 3 takes the last argument as the callback. When that argument is undefined
		// (HTTP.call(method, url, options, undefined)), it puts it back in front of the callback of its promise, and the
		// promise never settles. Leave the undefined arguments at the end out.
		while (args.length > 0 && args[args.length - 1] === undefined) {
			args.pop();
		}

		const result = call.apply(this, args);

		return Fiber.inFiber() && isThenable(result) ? Fiber.await(result) : result;
	};
}

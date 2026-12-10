declare module "meteor/mongo" {
	namespace MongoInternals {
		class RemoteCollectionDriver {
			constructor(mongoUrl: string, options: { oplogUrl?: string });
			readonly mongo: MongoConnection;
			open(name: string): Record<string, (...args: unknown[]) => unknown>;
		}
	}
}

declare module "meteor/minimongo/constants" {
	type AsyncMethodName<M extends string> = M extends `_${infer R}`
		? `${R}Async`
		: `${M}Async`;

	export type AsyncCollectionMethod = string;
	export type AsyncCursorMethod = string;
	export type ClientOnlyMethod = string;

	export function getAsyncMethodName<M extends string>(
		method: M,
	): AsyncMethodName<M>;

	export const ASYNC_COLLECTION_METHODS: readonly AsyncCollectionMethod[];
	export const ASYNC_CURSOR_METHODS: readonly AsyncCursorMethod[];
	export const CLIENT_ONLY_METHODS: readonly ClientOnlyMethod[];
}

/**
 * The server-side cursor returned by `Collection.find()`. Not the same class as
 * `Mongo.Cursor`, which is minimongo's client cursor.
 */
declare module "meteor/mongo/cursor" {
	import type { Mongo } from "meteor/mongo";

	/** The public cursor API, inherited from @types/meteor. */
	export interface Cursor<T, U = T> extends Mongo.Cursor<T, U> {}

	type CursorMethod = (this: Cursor<unknown>, ...args: unknown[]) => unknown;

	export const Cursor: {
		readonly prototype: Record<string, CursorMethod | undefined> & {
			[Symbol.iterator](this: Cursor<unknown>): Iterator<unknown>;
			[Symbol.asyncIterator](this: Cursor<unknown>): AsyncIterator<unknown>;
		};
	};
}

/** ddp-server's Server instance (livedata_server.js); not in @types/meteor. */
declare module "meteor/meteor" {
	namespace Meteor {
		type DdpHandler = (this: unknown, ...args: unknown[]) => unknown;

		const server: {
			method_handlers: Record<string, DdpHandler>;
			publish_handlers: Record<string, DdpHandler>;
			universal_publish_handlers: DdpHandler[];
			methods(methods: Record<string, DdpHandler>): void;
			publish(
				name: string | null | Record<string, DdpHandler>,
				handler?: DdpHandler,
				options?: object,
			): void;
		};
	}
}

declare module "meteor/minimongo" {
	export class LocalCollection {}
}

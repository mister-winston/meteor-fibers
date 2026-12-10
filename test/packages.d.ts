declare module "meteor/cultofcoders:redis-oplog" {
	export const RedisOplog: {
		init(config: { redis?: { host?: string; port?: number } }): void;
	};
}

declare module "meteor/ddp-client" {
	export { DDP } from "meteor/ddp";
}

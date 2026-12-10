// A Redis stand-in for the redis-oplog tests, on a free port of 127.0.0.1: enough of the protocol
// (RESP 2) for ioredis and redis-oplog. INFO, PING, SUBSCRIBE, PSUBSCRIBE, UNSUBSCRIBE,
// PUNSUBSCRIBE and PUBLISH (delivered to SUBSCRIBE subscribers); every other command gets +OK.

import net from "node:net";

export type FakeRedis = {
	port: number;
	/** Each PUBLISH: [channel, message]. */
	published: [string, string][];
	close(): Promise<void>;
};

const bulk = (value: string) => `$${Buffer.byteLength(value)}\r\n${value}\r\n`;
const array = (...items: string[]) => `*${items.length}\r\n${items.join("")}`;

/** Parses the complete commands at the start of `buffer`; returns them and the rest. */
function parse(buffer: Buffer): { commands: string[][]; rest: Buffer } {
	const commands: string[][] = [];
	let offset = 0;

	for (;;) {
		const start = offset;
		const line = (from: number) => {
			const end = buffer.indexOf("\r\n", from);
			return end === -1
				? undefined
				: { text: buffer.toString("utf8", from, end), next: end + 2 };
		};
		const header = line(offset);

		if (header?.text[0] !== "*") {
			return { commands, rest: buffer.subarray(start) };
		}

		const args: string[] = [];
		let position = header.next;
		let complete = true;

		for (let i = 0; i < Number(header.text.slice(1)); i++) {
			const size = line(position);
			const length = size && Number(size.text.slice(1));

			if (
				!size ||
				length === undefined ||
				buffer.length < size.next + length + 2
			) {
				complete = false;
				break;
			}

			args.push(buffer.toString("utf8", size.next, size.next + length));
			position = size.next + length + 2;
		}

		if (!complete) {
			return { commands, rest: buffer.subarray(start) };
		}

		commands.push(args);
		offset = position;
	}
}

export function startFakeRedis(): Promise<FakeRedis> {
	const subscribers = new Map<net.Socket, Set<string>>();
	const published: [string, string][] = [];
	const sockets = new Set<net.Socket>();

	const server = net.createServer((socket) => {
		let pending: Buffer = Buffer.alloc(0);
		const channels = new Set<string>();

		sockets.add(socket);
		subscribers.set(socket, channels);
		socket.on("close", () => {
			sockets.delete(socket);
			subscribers.delete(socket);
		});
		socket.on("error", () => {});
		socket.on("data", (data) => {
			const { commands, rest } = parse(Buffer.concat([pending, data]));
			pending = rest;

			for (const [name = "", ...args] of commands) {
				const command = name.toLowerCase();

				switch (command) {
					case "info":
						socket.write(
							bulk("# Server\r\nredis_version:7.4.2\r\nloading:0\r\n"),
						);
						break;
					case "ping":
						socket.write(
							channels.size ? array(bulk("pong"), bulk("")) : "+PONG\r\n",
						);
						break;
					case "subscribe":
					case "psubscribe":
						for (const channel of args) {
							channels.add(channel);
							socket.write(
								array(bulk(command), bulk(channel), `:${channels.size}\r\n`),
							);
						}
						break;
					case "unsubscribe":
					case "punsubscribe":
						for (const channel of args) {
							channels.delete(channel);
							socket.write(
								array(bulk(command), bulk(channel), `:${channels.size}\r\n`),
							);
						}
						break;
					case "publish": {
						const [channel = "", message = ""] = args;
						let receivers = 0;

						published.push([channel, message]);

						for (const [subscriber, subscribed] of subscribers) {
							if (subscribed.has(channel)) {
								receivers++;
								subscriber.write(
									array(bulk("message"), bulk(channel), bulk(message)),
								);
							}
						}

						socket.write(`:${receivers}\r\n`);
						break;
					}
					default:
						socket.write("+OK\r\n");
				}
			}
		});
	});

	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as net.AddressInfo;

			resolve({
				port,
				published,
				close: () =>
					new Promise((done) => {
						for (const socket of sockets) {
							socket.destroy();
						}
						server.close(() => done());
					}),
			});
		});
	});
}

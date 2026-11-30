import { attachChannel, attachSession, Gateway } from "./gateway.ts";
import { decodeLine, readLineBatches } from "./protocol.ts";
import { type ByteChannel, currentCertificate, looksLikeTls, plainChannel, tlsChannel } from "./tls.ts";
import { webClientHtml } from "./webclient.ts";

export { IrcSession } from "./session.ts";
export { IrcChannel } from "./channel.ts";
export { NickRegistry, ChannelDirectory } from "./registry.ts";
export { Account } from "./accounts.ts";
export { NetworkState } from "./network.ts";
export { Certificates } from "./certs.ts";

const MAX_SENDQ_BYTES = 1024 * 1024;

export default {
	/**
	 * Raw TCP (IRC on 6667 and 6697, plaintext or TLS). The Worker keeps the
	 * socket and terminates TLS; the user's IrcSession Durable Object only
	 * wakes when there's something to do (see src/gateway.ts).
	 */
	async connect(socket: Socket, env: Env): Promise<void> {
		const { remoteAddress } = await socket.opened;
		const reader = socket.readable.getReader();
		const writer = socket.writable.getWriter();
		const first = await reader.read().catch(() => ({ done: true as const, value: undefined }));
		if (first.done || !first.value) return void (await socket.close().catch(() => {}));

		// A TLS connection always opens with a handshake record (0x16), which no
		// IRC command starts with, so every port takes both TLS and plaintext.
		let channel: ByteChannel;
		const tls = looksLikeTls(first.value);
		if (tls) {
			const cert = await currentCertificate(env).catch(() => null);
			if (!cert) return void (await socket.close().catch(() => {})); // no certificate yet
			try {
				channel = tlsChannel(reader, writer, first.value, cert);
			} catch (err) {
				console.error("TLS setup failed", err);
				return void (await socket.close().catch(() => {}));
			}
		} else {
			channel = plainChannel(reader, writer, first.value);
		}

		let session: Awaited<ReturnType<typeof attachSession>>;
		try {
			session = await attachSession(env, { remoteAddress, secure: tls ? "TLS" : undefined });
		} catch (err) {
			console.error("attach failed", err);
			await channel.close();
			return;
		}

		const encoder = new TextEncoder();
		let queued = 0;
		let closed = false;
		const gateway = new Gateway(
			env.SERVER_NAME,
			session.ws,
			{
				write: (lines) => {
					if (closed) return true;
					const bytes = encoder.encode(lines.map((l) => `${l}\r\n`).join(""));
					queued += bytes.byteLength;
					if (queued > MAX_SENDQ_BYTES) return false;
					channel.write(bytes).then(
						() => (queued -= bytes.byteLength),
						() => gateway.clientGone("Write error"),
					);
					return true;
				},
				close: async () => {
					closed = true;
					await channel.close();
					await socket.close().catch(() => {});
				},
			},
			() => session.stub.detached(),
			() => channel.cipher(),
			channelSockets(env, session.stub),
		);
		try {
			for await (const lines of readLineBatches(channel.readable)) gateway.fromClient(lines);
			gateway.clientGone("Connection closed");
		} catch (err) {
			gateway.clientGone(err instanceof Error ? err.message : "Read error");
		}
		await gateway.done;
	},

	/** Cron: issue or renew the TLS certificate when it's due. */
	async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
		ctx.waitUntil(env.CERTS.getByName("global").maintain().then((m) => console.log(`[certs] ${m}`)));
	},

	/** IRCv3 WebSocket transport at /ws, plus a tiny web client at /. */
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		const upgrade = request.headers.get("Upgrade")?.toLowerCase() === "websocket";
		// IRC over WebSocket is at /ws; a client that asks for an upgrade at / gets it there too.
		if (url.pathname === "/ws" || (url.pathname === "/" && upgrade)) {
			if (!upgrade) return new Response("Expected a WebSocket upgrade", { status: 426 });
			return webSocketClient(request, env, url);
		}
		if (url.pathname === "/") {
			return new Response(webClientHtml(env.NETWORK_NAME, env.SERVER_NAME), {
				headers: { "content-type": "text/html; charset=utf-8" },
			});
		}
		return new Response("Not found", { status: 404 });
	},
} satisfies ExportedHandler<Env>;

function channelSockets(env: Env, session: { id: DurableObjectId }) {
	const sessionId = session.id.toString();
	return { open: (channel: string, token: string) => attachChannel(env, sessionId, channel, token) };
}

/** IRCv3 WebSocket transport (https://ircv3.net/specs/extensions/websocket): one IRC line per message. */
async function webSocketClient(request: Request, env: Env, url: URL): Promise<Response> {
	const session = await attachSession(env, {
		remoteAddress: request.headers.get("CF-Connecting-IP"),
		secure: url.protocol === "https:" ? "WebSocket over TLS" : undefined,
	});
	const { 0: client, 1: ws } = new WebSocketPair();
	ws.binaryType = "arraybuffer";
	ws.accept();
	// The client picks the framing with a subprotocol: text messages (the default) or binary ones.
	const offered = request.headers.get("Sec-WebSocket-Protocol")?.split(",").map((p) => p.trim()) ?? [];
	const protocol = offered.find((p) => p === "text.ircv3.net" || p === "binary.ircv3.net");
	const binary = protocol === "binary.ircv3.net";
	const encoder = new TextEncoder();
	let closed = false;
	const gateway = new Gateway(
		env.SERVER_NAME,
		session.ws,
		{
			write: (lines) => {
				if (closed) return true;
				try {
					for (const l of lines) ws.send(binary ? encoder.encode(l) : l);
				} catch {
					gateway.clientGone("Write error");
				}
				return true;
			},
			close: async () => {
				closed = true;
				try {
					ws.close(1000, "Closing Link");
				} catch {
					// already closed
				}
			},
		},
		() => session.stub.detached(),
		undefined,
		channelSockets(env, session.stub),
	);
	ws.addEventListener("message", (ev) => {
		// A text message is UTF-8 by definition; a binary one is checked like a line from a TCP client.
		const data = typeof ev.data === "string" ? ev.data : decodeLine(new Uint8Array(ev.data as ArrayBuffer));
		gateway.fromClient(data.split(/\r?\n/).filter(Boolean));
	});
	ws.addEventListener("close", () => gateway.clientGone("Connection closed"));
	ws.addEventListener("error", () => gateway.clientGone("Connection error"));

	const headers = new Headers();
	if (protocol) headers.set("Sec-WebSocket-Protocol", protocol);
	return new Response(null, { status: 101, webSocket: client, headers });
}

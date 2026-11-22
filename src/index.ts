import { webClientHtml } from "./webclient.ts";

export { IrcSession } from "./session.ts";
export { IrcChannel } from "./channel.ts";
export { NickRegistry, ChannelDirectory } from "./registry.ts";
export { Account } from "./accounts.ts";
export { NetworkState } from "./network.ts";

export default {
	/**
	 * Raw TCP (IRC on 6667). Every connection gets its own IrcSession Durable
	 * Object, created next to the Worker that accepted it, and the bytes are
	 * piped straight through. The Worker itself holds no IRC state.
	 */
	async connect(socket: Socket, env: Env): Promise<void> {
		const { remoteAddress } = await socket.opened;
		const session = env.SESSIONS.get(env.SESSIONS.newUniqueId());
		await session.init({ remoteAddress });
		const upstream = session.connect("irc-session:6667", { allowHalfOpen: true });
		try {
			await upstream.opened;
			await Promise.all([
				socket.readable.pipeTo(upstream.writable),
				upstream.readable.pipeTo(socket.writable),
			]);
		} catch {
			// one side went away; fall through and close both
		} finally {
			await Promise.allSettled([socket.close(), upstream.close()]);
		}
	},

	/** IRCv3 WebSocket transport at /ws, plus a tiny web client at /. */
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname === "/ws") {
			if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
				return new Response("Expected a WebSocket upgrade", { status: 426 });
			}
			const session = env.SESSIONS.get(env.SESSIONS.newUniqueId());
			await session.init({ remoteAddress: request.headers.get("CF-Connecting-IP") });
			return session.fetch(request);
		}
		if (url.pathname === "/") {
			return new Response(webClientHtml(env.NETWORK_NAME, env.SERVER_NAME), {
				headers: { "content-type": "text/html; charset=utf-8" },
			});
		}
		return new Response("Not found", { status: 404 });
	},
} satisfies ExportedHandler<Env>;

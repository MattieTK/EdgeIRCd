// The gateway: the Worker side of every client connection.
//
// Durable Objects are billed for every second they're awake, and an object
// holding a socket or a timer can never sleep. A Worker is billed only for CPU
// time, however long it holds a connection. So the Worker keeps the client's
// socket (and terminates TLS), and talks to the user's IrcSession over a
// WebSocket that the session accepts with the Hibernation API. The session
// wakes only when a line arrives or something is delivered to it.
//
// The gateway also does the per-connection work that would otherwise need a
// timer in the session: PING/PONG keepalive, ping timeouts and flood control.
//
// Messages on the internal WebSocket are small JSON objects:
//   gateway → session  {l: lines}   client lines (with {c: cipher} once, for TLS)
//                      {q: reason}  the client is gone, or must be disconnected
//                      {p: 1}       keepalive, answered without waking the session
//   session → gateway  {l: lines}   lines for the client
//                      {o: 0|1}     flood-control exemption (IRC operators)
//                      {b: 1}       goodbye; the session closes the socket next

import { fmt } from "./protocol.ts";

export const KEEPALIVE = '{"p":1}';

const FLOOD_BURST = 20;
const FLOOD_RATE_PER_SEC = 4;
const MAX_RECVQ_LINES = 200;
const MAX_LINE = 8191;
const PING_IDLE_MS = 90_000;
const PING_TIMEOUT_MS = 120_000;
const TICK_MS = 15_000;
/** Keep the internal WebSocket from looking idle; answered by the session's auto-response. */
const UPSTREAM_KEEPALIVE_MS = 5 * 60_000;
/** How long to wait for the session's goodbye after asking it to disconnect the client. */
const CLOSE_GRACE_MS = 10_000;

const PING_PONG = /^(?:@\S+ +)?(?::\S+ +)?(PING|PONG)(?: +:?(.*))?$/i;

/** Where the gateway writes lines for the client. */
export interface ClientSink {
	/** Write lines. Returns false if the client's send queue is full. */
	write(lines: string[]): boolean;
	close(): Promise<void>;
}

export interface AttachOptions {
	remoteAddress?: string | null;
	/** Set for TLS and wss:// clients. */
	secure?: string;
}

/** Create a session and open the internal WebSocket to it. */
export async function attachSession(env: Env, opts: AttachOptions) {
	const stub = env.SESSIONS.get(env.SESSIONS.newUniqueId());
	const headers = new Headers({ Upgrade: "websocket", "X-Client-Address": opts.remoteAddress ?? "" });
	if (opts.secure) headers.set("X-Client-Secure", opts.secure);
	const res = await stub.fetch("https://session/attach", { headers });
	const ws = res.webSocket;
	if (!ws) throw new Error(`session refused the connection (${res.status})`);
	ws.accept();
	return { stub, ws };
}

export class Gateway {
	private queue: string[] = [];
	private tokens = FLOOD_BURST;
	private tokensAt = Date.now();
	private exempt = false;
	private drainTimer?: ReturnType<typeof setTimeout>;
	private lastActivity = Date.now();
	private lastUpstream = Date.now();
	private pingSentAt = 0;
	private heartbeat: ReturnType<typeof setInterval>;
	private cipherSent = false;
	/** No more client input is accepted (we're waiting for the session's goodbye). */
	private closing = false;
	private finished = false;
	private saidGoodbye = false;
	private resolveDone!: () => void;
	/** Resolves once both sides are closed. */
	readonly done = new Promise<void>((r) => (this.resolveDone = r));

	constructor(
		private readonly server: string,
		private readonly upstream: WebSocket,
		private readonly client: ClientSink,
		/** Called if the session's WebSocket closes without a goodbye (e.g. the object was reset). */
		private readonly onLost: () => Promise<unknown>,
		private readonly cipher: () => string | null = () => null,
	) {
		upstream.addEventListener("message", (ev) => this.fromSession(ev.data));
		upstream.addEventListener("close", () => this.sessionClosed());
		upstream.addEventListener("error", () => this.sessionClosed());
		this.heartbeat = setInterval(() => this.tick(), TICK_MS);
	}

	/** Lines read from the client (one network read's worth). */
	fromClient(lines: string[]) {
		if (this.closing || this.finished || !lines.length) return;
		this.lastActivity = Date.now();
		this.pingSentAt = 0;
		for (const l of lines) this.queue.push(l.length > MAX_LINE ? l.slice(0, MAX_LINE) : l);
		if (this.queue.length > MAX_RECVQ_LINES) return this.disconnect("Excess Flood");
		this.drain();
	}

	/** The client disconnected (or its socket failed). */
	clientGone(reason: string) {
		if (this.finished) return;
		// Lines still held back by flood control (often a QUIT) go through first.
		if (this.queue.length && !this.closing) this.sendUpstream({ l: this.queue.splice(0) });
		this.sendUpstream({ q: reason });
		this.finish();
	}

	// ── client → session ──────────────────────────────────────────────────────

	/** Release queued lines at the flood-control rate (burst 20, then 4 a second; opers exempt). */
	private drain() {
		if (this.drainTimer || this.finished) return;
		let take: string[];
		if (this.exempt) {
			take = this.queue.splice(0);
		} else {
			const now = Date.now();
			this.tokens = Math.min(FLOOD_BURST, this.tokens + ((now - this.tokensAt) / 1000) * FLOOD_RATE_PER_SEC);
			this.tokensAt = now;
			take = this.queue.splice(0, Math.floor(this.tokens));
			this.tokens -= take.length;
		}
		const forward: string[] = [];
		for (const line of take) {
			const m = PING_PONG.exec(line);
			if (!m) forward.push(line);
			// PING and PONG are answered here, so keepalive never wakes the session.
			else if (m[1].toUpperCase() === "PING") this.toClient([fmt(this.server, "PONG", this.server, m[2] ?? "")]);
		}
		if (forward.length) {
			const msg: { l: string[]; c?: string } = { l: forward };
			if (!this.cipherSent) {
				const c = this.cipher();
				if (c) msg.c = c;
				this.cipherSent = true;
			}
			this.sendUpstream(msg);
		}
		if (this.queue.length) {
			const wait = ((1 - (this.tokens % 1)) / FLOOD_RATE_PER_SEC) * 1000;
			this.drainTimer = setTimeout(() => {
				this.drainTimer = undefined;
				this.drain();
			}, Math.max(wait, 10));
		}
	}

	private sendUpstream(msg: object) {
		try {
			this.upstream.send(JSON.stringify(msg));
			this.lastUpstream = Date.now();
		} catch {
			// already closed
		}
	}

	// ── session → client ──────────────────────────────────────────────────────

	private fromSession(data: string | ArrayBuffer) {
		let msg: { l?: string[]; o?: number; b?: number };
		try {
			msg = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data));
		} catch {
			return;
		}
		if (msg.l) this.toClient(msg.l);
		if (msg.o !== undefined) {
			this.exempt = !!msg.o;
			this.drain();
		}
		if (msg.b) this.saidGoodbye = true;
	}

	private toClient(lines: string[]) {
		if (this.finished) return;
		if (!this.client.write(lines)) this.disconnect("SendQ exceeded");
	}

	private sessionClosed() {
		if (this.finished) return;
		// No goodbye means the session didn't tear down (its object was reset,
		// or it crashed): ask it to clean up its nick, channels and presence.
		if (!this.saidGoodbye) this.onLost().catch(() => {});
		this.finish();
	}

	// ── lifecycle ─────────────────────────────────────────────────────────────

	private tick() {
		const now = Date.now();
		if (this.pingSentAt) {
			if (now - this.pingSentAt > PING_TIMEOUT_MS) this.disconnect("Ping timeout");
		} else if (now - this.lastActivity > PING_IDLE_MS) {
			this.pingSentAt = now;
			this.toClient([fmt(undefined, "PING", this.server)]);
		}
		if (now - this.lastUpstream > UPSTREAM_KEEPALIVE_MS) {
			try {
				this.upstream.send(KEEPALIVE);
				this.lastUpstream = now;
			} catch {
				// closed
			}
		}
	}

	/** Ask the session to disconnect the client; it replies with ERROR and a goodbye, then closes. */
	private disconnect(reason: string) {
		if (this.closing || this.finished) return;
		this.closing = true;
		this.queue = [];
		this.sendUpstream({ q: reason });
		setTimeout(() => this.finish(), CLOSE_GRACE_MS);
	}

	private finish() {
		if (this.finished) return;
		this.finished = true;
		clearInterval(this.heartbeat);
		if (this.drainTimer) clearTimeout(this.drainTimer);
		try {
			this.upstream.close(1000, "closed");
		} catch {
			// already closed
		}
		this.client.close().finally(() => this.resolveDone());
	}
}

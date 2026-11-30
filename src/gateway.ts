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
// And it fits every line to its client: everyone is sent the same line, and the
// gateway keeps the tags (and the lines) its client negotiated (see `shape`).
//
// Channel traffic takes a shortcut. A Durable Object pays for every call it
// makes to another object but nothing for messages it sends down a WebSocket,
// so the gateway also opens a WebSocket to each channel its user is in, and
// the channel writes its lines straight to those. Sending to a thousand
// members costs the channel nothing, and wakes none of their sessions.
// These sockets are only a faster path: a channel that has no socket for a
// member calls the member's session instead, as it always did.
//
// Messages on the WebSocket to the session are small JSON objects:
//   gateway → session  {l: lines}        client lines (with {c: cipher} once, for TLS)
//                      {q: reason}       the client is gone, or must be disconnected
//                      {p: 1}            keepalive, answered without waking the session
//   session → gateway  {l: lines, e?}    lines for the client; e names an event to show only once
//                      {o: 0|1}          flood-control exemption (IRC operators)
//                      {f: "d"}          d: deaf (user mode +d)
//                      {c: "cap cap"}    the capabilities the client has negotiated (see `shape`)
//                      {j: channel}      joined: open a socket to this channel
//                      {x: channel}      parted: close it and drop anything still arriving
//                      {k: channel}      removed by the channel: read what it already sent, then close
//                      {s: [channel, token]}  everything the channel sent through the session
//                                        before its socket opened has now been written
//                      {a: 1}            finished one {l: lines} message (see `owed` below)
//                      {b: 1}            goodbye; the session closes the socket next
//
// and on a WebSocket from a channel:
//   channel → gateway  {l: lines, m?: 1, e?}  m marks channel PRIVMSG/NOTICE (deaf users skip them)
//   gateway → channel  {p: 1}                 keepalive, answered without waking the channel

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
/** The close code a channel uses when the member has left it (so don't reconnect). */
export const CHANNEL_LEFT = 4001;
/** Statuses that mean a channel won't take a socket: not a member, or sockets are off or all in use. */
const CHANNEL_REFUSED = [403, 404, 503];
/** QUIT and NICK reach a user once per shared channel; remember this many recent ones to show each once. */
const MAX_SEEN_EVENTS = 256;

/** How the gateway opens and looks after its WebSockets to channels. */
export interface ChannelSockets {
	/** Open a socket to a channel: the WebSocket (not yet accepted), or the HTTP status if refused. */
	open(channel: string, token: string): Promise<WebSocket | number>;
	/**
	 * Reconnects wait a random time up to this, doubling each failure up to
	 * retryMaxMs, so the members of a big channel that was reset don't all
	 * come back in the same second. Nothing is lost meanwhile.
	 */
	retryMs?: number;
	retryMaxMs?: number;
	/** How long to hold a new socket's lines while waiting for the session's go-ahead. */
	syncTimeoutMs?: number;
	/** How long a channel has to close its socket after it removed the user. */
	drainMs?: number;
	/** Check on a socket that has been silent this long, and give up on it this long after asking. */
	idleMs?: number;
	pongMs?: number;
}

interface ChannelFrame {
	l?: string[];
	m?: number;
	e?: string;
}

interface Subscription {
	ws?: WebSocket;
	/** Names this attempt; the session echoes it back once the socket is safe to read from. */
	token: string;
	synced: boolean;
	held: ChannelFrame[];
	syncTimer?: ReturnType<typeof setTimeout>;
	retryTimer?: ReturnType<typeof setTimeout>;
	drainTimer?: ReturnType<typeof setTimeout>;
	attempts: number;
	leaving: boolean;
	lastSeen: number;
	pingedAt: number;
}

/** A line held for more than this many frames is released anyway. */
const MAX_HELD_FRAMES = 500;

const PING_PONG = /^(?:@(\S+) +)?(?::\S+ +)?(PING|PONG)(?: +:?(.*))?$/i;

/** The capability a client must have negotiated to be sent each tag; any other tag needs message-tags. */
const TAG_CAPS: Record<string, string> = { time: "server-time", account: "account-tag", label: "labeled-response", batch: "batch" };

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

/** Open a WebSocket to a channel for one of its members. */
export async function attachChannel(env: Env, sessionId: string, channel: string, token: string): Promise<WebSocket | number> {
	const res = await env.CHANNELS.getByName(channel).fetch("https://channel/attach", {
		headers: { Upgrade: "websocket", "X-Session-Id": sessionId, "X-Sync-Token": token },
	});
	return res.webSocket ?? res.status;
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
	/** Messages of client lines sent to the session, and how many of them it has finished. */
	private sent = 0;
	private acked = 0;
	/**
	 * PONGs not sent yet. Clients use PING to find out when the server has answered everything
	 * before it, so a PONG must not overtake the replies to earlier commands: it waits here
	 * until the session has finished the messages sent before the PING.
	 */
	private owed: { after: number; pong: string }[] = [];
	private heartbeat: ReturnType<typeof setInterval>;
	private cipherSent = false;
	/** No more client input is accepted (we're waiting for the session's goodbye). */
	private closing = false;
	private finished = false;
	private saidGoodbye = false;
	private deaf = false;
	private caps = new Set<string>();
	/** Channel sockets, by casefolded channel name. */
	private subs = new Map<string, Subscription>();
	private seenEvents = new Set<string>();
	private resolveDone!: () => void;
	/** Resolves once both sides are closed. */
	readonly done = new Promise<void>((r) => (this.resolveDone = r));

	private readonly server: string;
	private readonly upstream: WebSocket;
	private readonly client: ClientSink;
	private readonly onLost: () => Promise<unknown>;
	private readonly cipher: () => string | null;
	private readonly channels?: ChannelSockets;

	constructor(
		server: string,
		upstream: WebSocket,
		client: ClientSink,
		/** Called if the session's WebSocket closes without a goodbye (e.g. the object was reset). */
		onLost: () => Promise<unknown>,
		cipher: () => string | null = () => null,
		/** Leave out to send all channel traffic through the session. */
		channels?: ChannelSockets,
	) {
		this.server = server;
		this.upstream = upstream;
		this.client = client;
		this.onLost = onLost;
		this.cipher = cipher;
		this.channels = channels;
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
		if (this.queue.length && !this.closing) this.forward(this.queue.splice(0));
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
		let forward: string[] = [];
		for (const line of take) {
			const m = PING_PONG.exec(line);
			if (!m) {
				forward.push(line);
				continue;
			}
			// PING and PONG are answered here, so keepalive never wakes the session.
			const label = /(?:^|;)label=([^;]*)/.exec(m[1] ?? "")?.[1];
			const ping = m[2].toUpperCase() === "PING";
			if (ping && !m[3]) {
				forward.push(line); // no token: the session answers with an error
				continue;
			}
			// A labelled command is always answered: a PONG gets a bare ACK (labeled-response).
			if (!ping && !(label && this.caps.has("labeled-response"))) continue;
			this.forward(forward);
			forward = [];
			const pong = (label ? `@label=${label} ` : "") + (ping ? fmt(this.server, "PONG", this.server, m[3]) : fmt(this.server, "ACK"));
			if (this.acked === this.sent) this.toClient([pong]);
			else this.owed.push({ after: this.sent, pong });
		}
		this.forward(forward);
		if (this.queue.length) {
			const wait = ((1 - (this.tokens % 1)) / FLOOD_RATE_PER_SEC) * 1000;
			this.drainTimer = setTimeout(() => {
				this.drainTimer = undefined;
				this.drain();
			}, Math.max(wait, 10));
		}
	}

	/** Send client lines to the session, which answers {a: 1} when it has finished them. */
	private forward(lines: string[]) {
		if (!lines.length) return;
		const msg: { l: string[]; c?: string } = { l: lines };
		if (!this.cipherSent) {
			const c = this.cipher();
			if (c) msg.c = c;
			this.cipherSent = true;
		}
		this.sent++;
		this.sendUpstream(msg);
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
		let msg: { l?: string[]; e?: string; a?: number; o?: number; f?: string; c?: string; j?: string; x?: string; k?: string; s?: [string, string]; b?: number };
		try {
			msg = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data));
		} catch {
			return;
		}
		if (msg.l) this.toClient(msg.l, msg.e);
		if (msg.a) {
			this.acked += msg.a;
			const due = this.owed.findIndex((o) => o.after > this.acked);
			this.toClient(this.owed.splice(0, due < 0 ? this.owed.length : due).map((o) => o.pong));
		}
		if (msg.o !== undefined) {
			this.exempt = !!msg.o;
			this.drain();
		}
		if (msg.f !== undefined) this.deaf = msg.f.includes("d");
		if (msg.c !== undefined) this.caps = new Set(msg.c.split(" "));
		if (msg.j) this.subscribe(msg.j);
		if (msg.x) this.unsubscribe(msg.x, false);
		if (msg.k) this.leaving(msg.k);
		if (msg.s) {
			const sub = this.subs.get(msg.s[0]);
			if (sub && sub.token === msg.s[1]) {
				sub.attempts = 0;
				this.release(sub);
			}
		}
		if (msg.b) this.saidGoodbye = true;
	}

	/**
	 * Write lines to the client. `event` names something that can arrive more than once
	 * (a QUIT seen through two channels): only the first copy this client is due is shown.
	 */
	private toClient(lines: string[], event?: string) {
		if (this.finished || !lines.length) return;
		const time = this.caps.has("server-time") ? `time=${new Date().toISOString()}` : "";
		const out: string[] = [];
		for (const line of lines) {
			const shaped = this.shape(line, time);
			if (shaped !== undefined) out.push(shaped);
		}
		if (!out.length || !this.firstSight(event)) return;
		if (!this.client.write(out)) this.disconnect("SendQ exceeded");
	}

	/**
	 * Fit a line to what this client negotiated. Everyone in a channel is sent the same
	 * line, carrying every tag anyone might want; each gateway keeps the tags its client
	 * asked for. Two tags are instructions to the gateway and never reach a client:
	 * `$c=cap,cap` drops the line unless the client has all of those capabilities, and
	 * `$n=cap,cap` drops it if the client has any of them (so a line can be sent in two
	 * forms, such as JOIN with and without extended-join).
	 * Returns undefined for a line this client doesn't get.
	 */
	private shape(line: string, time: string): string | undefined {
		if (line.charCodeAt(0) !== 64 /* @ */) return time ? `@${time} ${line}` : line;
		const sp = line.indexOf(" ");
		const keep: string[] = [];
		let timed = false;
		for (const tag of line.slice(1, sp).split(";")) {
			const eq = tag.indexOf("=");
			const key = eq === -1 ? tag : tag.slice(0, eq);
			if (key === "$c" || key === "$n") {
				const named = tag.slice(eq + 1).split(",");
				if (key === "$c" ? !named.every((c) => this.caps.has(c)) : named.some((c) => this.caps.has(c))) return undefined;
				continue;
			}
			if (!this.caps.has(TAG_CAPS[key] ?? "message-tags")) continue;
			if (key === "time") timed = true;
			keep.push(tag);
		}
		if (time && !timed) keep.unshift(time);
		const rest = line.slice(sp + 1);
		return keep.length ? `@${keep.join(";")} ${rest}` : rest;
	}

	/** False if a line with this event name was already shown. */
	private firstSight(event: string | undefined): boolean {
		if (!event) return true;
		if (this.seenEvents.has(event)) return false;
		this.seenEvents.add(event);
		if (this.seenEvents.size > MAX_SEEN_EVENTS) this.seenEvents.delete(this.seenEvents.values().next().value!);
		return true;
	}

	// ── channel → client ──────────────────────────────────────────────────────

	private subscribe(channel: string) {
		if (!this.channels || this.finished) return;
		this.unsubscribe(channel, true);
		const sub: Subscription = { token: "", synced: false, held: [], attempts: 0, leaving: false, lastSeen: 0, pingedAt: 0 };
		this.subs.set(channel, sub);
		this.openChannel(channel, sub);
	}

	private openChannel(channel: string, sub: Subscription) {
		sub.token = Math.random().toString(36).slice(2);
		sub.synced = false;
		const current = () => !this.finished && this.subs.get(channel) === sub;
		this.channels!.open(channel, sub.token).then(
			(res) => {
				if (typeof res === "number") {
					if (!current()) return;
					if (CHANNEL_REFUSED.includes(res)) this.subs.delete(channel);
					else this.retry(channel, sub);
					return;
				}
				res.addEventListener("message", (ev) => this.fromChannel(sub, res, ev.data));
				res.addEventListener("close", (ev) => this.channelClosed(channel, sub, res, ev.code));
				res.addEventListener("error", () => this.channelClosed(channel, sub, res, 1006));
				res.accept();
				if (!current()) return res.close(1000, "unsubscribed");
				sub.ws = res;
				sub.lastSeen = Date.now();
				sub.pingedAt = 0;
				// The channel switches to this socket the moment it accepts it, but lines it
				// sent just before, through the session, may still be on their way. Hold the
				// socket's lines until the session says those have all been written ({s}).
				sub.syncTimer = setTimeout(() => this.release(sub), this.channels!.syncTimeoutMs ?? 5000);
			},
			() => current() && this.retry(channel, sub),
		);
	}

	private retry(channel: string, sub: Subscription) {
		sub.ws = undefined;
		const ceiling = Math.min(this.channels!.retryMaxMs ?? 10 * 60_000, (this.channels!.retryMs ?? 30_000) * 2 ** sub.attempts++);
		sub.retryTimer = setTimeout(() => {
			sub.retryTimer = undefined;
			if (!this.finished && this.subs.get(channel) === sub) this.openChannel(channel, sub);
		}, Math.random() * ceiling);
	}

	private fromChannel(sub: Subscription, ws: WebSocket, data: string | ArrayBuffer) {
		if (sub.ws !== ws || this.finished) return;
		sub.lastSeen = Date.now();
		sub.pingedAt = 0;
		const text = typeof data === "string" ? data : new TextDecoder().decode(data);
		if (text === KEEPALIVE) return;
		let frame: ChannelFrame;
		try {
			frame = JSON.parse(text);
		} catch {
			return;
		}
		if (sub.synced) return this.channelLines(frame);
		sub.held.push(frame);
		if (sub.held.length > MAX_HELD_FRAMES) this.release(sub);
	}

	private channelLines(frame: ChannelFrame) {
		if (!frame.l || (frame.m && this.deaf)) return;
		this.toClient(frame.l, frame.e);
	}

	/** Start passing a channel socket's lines to the client, beginning with any that were held. */
	private release(sub: Subscription) {
		if (sub.syncTimer) clearTimeout(sub.syncTimer);
		sub.syncTimer = undefined;
		sub.synced = true;
		for (const frame of sub.held.splice(0)) this.channelLines(frame);
	}

	private channelClosed(channel: string, sub: Subscription, ws: WebSocket, code: number) {
		if (sub.ws !== ws) return;
		sub.ws = undefined;
		try {
			ws.close(1000, "closed");
		} catch {
			// already closed
		}
		this.release(sub); // whatever the channel sent before closing (a KICK, say) still counts
		if (this.finished || this.subs.get(channel) !== sub) return;
		if (code === CHANNEL_LEFT || sub.leaving) this.unsubscribe(channel, true);
		else this.retry(channel, sub); // the channel was reset; it reaches us through the session meanwhile
	}

	private unsubscribe(channel: string, keepHeld: boolean) {
		const sub = this.subs.get(channel);
		if (!sub) return;
		this.subs.delete(channel);
		if (keepHeld) this.release(sub);
		for (const t of [sub.syncTimer, sub.retryTimer, sub.drainTimer]) if (t) clearTimeout(t);
		sub.held = [];
		const ws = sub.ws;
		sub.ws = undefined;
		try {
			ws?.close(1000, "unsubscribed");
		} catch {
			// already closed
		}
	}

	/** The channel removed the user (a kick): let its last lines arrive, then close. */
	private leaving(channel: string) {
		const sub = this.subs.get(channel);
		if (!sub) return;
		sub.leaving = true;
		if (!sub.ws) return this.unsubscribe(channel, true);
		sub.drainTimer = setTimeout(() => this.subs.get(channel) === sub && this.unsubscribe(channel, true), this.channels!.drainMs ?? 5000);
	}

	/** A socket can die without either end hearing of it; ask quiet ones if they're still there. */
	private checkChannels(now: number) {
		const idle = this.channels?.idleMs ?? 5 * 60_000;
		const patience = this.channels?.pongMs ?? 60_000;
		for (const [channel, sub] of this.subs) {
			const ws = sub.ws;
			if (!ws) continue;
			if (sub.pingedAt) {
				if (now - sub.pingedAt > patience) this.channelClosed(channel, sub, ws, 1006);
			} else if (now - sub.lastSeen > idle) {
				try {
					ws.send(KEEPALIVE);
					sub.pingedAt = now;
				} catch {
					this.channelClosed(channel, sub, ws, 1006);
				}
			}
		}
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
		this.checkChannels(now);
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
		for (const channel of [...this.subs.keys()]) this.unsubscribe(channel, false);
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

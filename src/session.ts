import { DurableObject } from "cloudflare:workers";
import { type MailResult, safeEqual } from "./accounts.ts";
import { helpTopic, HELP } from "./help.ts";
import {
	CHANMODE_FLAGS,
	DEFAULT_SNOMASK,
	DEFAULT_UMODES,
	hasPriv,
	Level,
	levelOfPrefix,
	OPER_CLASSES,
	OPER_SETTABLE,
	type OperPriv,
	RANK_PREFIXES,
	RESERVED_NICKS,
	SNOMASK_HELP,
	USER_SETTABLE,
} from "./modes.ts";
import { mailEnabled, validEmail } from "./mail.ts";
import { KEEPALIVE } from "./gateway.ts";
import { XLINE_NAMES } from "./network.ts";
import {
	CHANNELLEN,
	clean,
	clientTags,
	clip,
	fmt,
	fold,
	formatDuration,
	isChannel,
	isCtcp,
	MAX_CHANNELS_PER_USER,
	MAX_CLIENT_TAGS,
	MAX_LIST_ENTRIES,
	MAX_MODES,
	MAX_SILENCE,
	MAX_TARGETS,
	MAX_WATCH,
	MAX_WHO_MASK,
	matchMask,
	NICKLEN,
	normalizeMask,
	onlyWith,
	onlyWithout,
	parse,
	parseDuration,
	parseWhox,
	requesterKey,
	TOPICLEN,
	validChannel,
	validNick,
	VERSION,
	whoLine,
	whoMatches,
	withTags,
	type IrcMessage,
} from "./protocol.ts";
import { nickShard, type Presence, type WatchKind } from "./registry.ts";
import type { Actor, MemberInfo, OnlineInfo, PrivateDelivery, SenderInfo, WhoisInfo, WhoRow, Xline } from "./types.ts";

interface ChannelView {
	name: string;
	prefix: string;
	secret: boolean;
}

/** Everything that must survive hibernation (see persist). */
interface SessionState {
	secure?: string;
	realIp: string;
	host: string;
	nick?: string;
	user?: string;
	realname: string;
	registered: boolean;
	capNegotiating: boolean;
	caps: string[];
	saslBuffer: string;
	saslMech?: string;
	saslScram?: ScramExchange;
	passArg?: string;
	umodes: string[];
	snomask: string;
	account?: string;
	accountId?: string;
	operClass?: string;
	operName?: string;
	away?: string;
	shunned: boolean;
	channels: [string, ChannelView][];
	watching: string[];
	monitoring: string[];
	silence: string[];
	signonAt: number;
	protectNick?: string;
	mailSends: number;
	invites?: string[];
}

/** A SCRAM-SHA-256 login in progress (RFC 5802). */
interface ScramExchange {
	user: string;
	/** The client's first message: its GS2 header, and the rest. */
	gs2: string;
	bare: string;
	serverFirst: string;
	nonce: string;
	/** Set once the client's proof checked out; the login completes when it acknowledges ours. */
	done?: { name: string; instance?: string };
}

interface OperBlock {
	name: string;
	password: string;
	class: string;
	mask?: string;
}

const NICK_PROTECT_MS = 60_000;
/** How long a connection has to finish registering (NICK, USER and any CAP/SASL exchange) before it's closed. */
const REGISTRATION_TIMEOUT_MS = 60_000;
const MIN_CLOAK_KEY = 32;
// Stand-ins for missing secrets under `cf dev` (LOCAL_DEV, set by cloudflare.config.ts), so a
// fresh clone runs and the tests can oper up with no setup. Never used on a deployed server.
const DEV_CLOAK_KEY = "local-development-cloak-key-0123456789";
const DEV_OPERS = "admin:change-me-please:netadmin";
/** WHOIS idle time is saved at most this often, so chatting doesn't write storage on every message. */
const IDLE_SAVE_MS = 60_000;
const MAX_MAIL_PER_SESSION = 5;

// IRCv3 capabilities (https://ircv3.net/irc/). Which lines and tags a client gets is decided
// per client by its gateway from this list (see Gateway.shape), not here.
const SUPPORTED_CAPS = [
	"account-notify", "account-tag", "away-notify", "batch", "cap-notify", "chghost", "echo-message", "extended-join",
	"extended-monitor", "invite-notify", "labeled-response", "message-tags", "multi-prefix", "sasl", "server-time",
	"setname", "standard-replies", "userhost-in-names",
];
/** How many channels a user is remembered as invited to (for INVITE with no parameters). */
const MAX_INVITES = 50;
/** How many channels one NAMES, or channels and nicks one KICK, may name (TARGMAX); also how many of a user's channels a WHO mask search asks. */
const MAX_NAMES_TARGETS = 10;
const MAX_LABEL = 64;
const SHUN_ALLOWED = ["PING", "PONG", "QUIT", "PART", "ADMIN"];
const PRE_REGISTRATION = ["CAP", "NICK", "USER", "PASS", "PING", "PONG", "QUIT", "AUTHENTICATE"];
const SASL_MECHANISMS = ["PLAIN", "SCRAM-SHA-256"];
/** The longest SASL response accepted, in base64 characters, across all its 400-character pieces. */
const MAX_SASL = 4000;
/** Put in front of a line by whatever read it from the client when its bytes weren't UTF-8 (see protocol.ts). */
const NOT_UTF8 = "\0";
const SERVICE_ALIASES: Record<string, string> = {
	NS: "NickServ", NICKSERV: "NickServ", CS: "ChanServ", CHANSERV: "ChanServ", OS: "OperServ", OPERSERV: "OperServ",
};

/**
 * One Durable Object per client connection.
 *
 * It speaks the IRC protocol, keeps the user's state, hosts the
 * NickServ/OperServ front-ends, and is the address other objects deliver
 * messages to (`deliver`). The client's socket stays in the Worker (see
 * src/gateway.ts), which talks to this object over a WebSocket accepted with
 * the Hibernation API. Between events the object holds no timers or pending
 * I/O, so it hibernates and isn't billed; its state lives in SQLite.
 */
export class IrcSession extends DurableObject<Env> {
	/** Set for TLS clients (and wss:// WebSockets); shown as user mode +z and WHOIS 671. */
	private secure?: string;
	/** True until a gateway attaches, and again after teardown (when storage is wiped). */
	private closed = true;
	private realIp = "unknown";
	private host = "unknown";
	private nick?: string;
	private user?: string;
	private realname = "";
	private registered = false;
	private capNegotiating = false;
	private caps = new Set<string>();
	private saslBuffer = "";
	private saslMech?: string;
	private saslScram?: ScramExchange;
	private passArg?: string;
	private umodes = new Set<string>();
	private snomask = "";
	private account?: string;
	/** Which registration of the account name this connection logged in to (see Account). */
	private accountId?: string;
	private operClass?: string;
	private operName?: string;
	private away?: string;
	private shunned = false;
	private channels = new Map<string, ChannelView>(); // folded -> view
	private watching = new Set<string>(); // WATCH entries (display form)
	private monitoring = new Set<string>(); // MONITOR entries
	private silence: string[] = [];
	private signonAt = Date.now();
	private lastMessageAt = Date.now();
	/** NickServ nick protection: the nick to rename when the alarm fires, unless its owner identifies. */
	private protectNick?: string;
	/** NickServ emails this connection has triggered (a per-connection cap on top of the account and address limits). */
	private mailSends = 0;
	/** Channels this user has been invited to and hasn't joined (display names). */
	private invites: string[] = [];

	// In memory only: rebuilt after hibernation.
	private stubs = new Map<string, DurableObjectStub<IrcSession>>();
	/** Lines waiting to go to the gateway, sent together at the end of the current turn. */
	private outbox: string[] = [];
	private flushQueued = false;
	/** Client lines are handled strictly in order, even while one awaits another object. */
	private chain: Promise<void> = Promise.resolve();
	private saved = "";
	private savedLastMessageAt = 0;
	/** What the gateway was last told about +d and the client's capabilities (see syncGateway). */
	private gatewayFlags = "";
	/**
	 * Set while a command sent with a label is being handled (labeled-response): its replies
	 * are collected here and sent together when it finishes, carrying the label.
	 */
	private capture?: { label: string; lines: string[]; after: object[] };

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		const sql = ctx.storage.sql;
		sql.exec("CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL, last_message_at INTEGER NOT NULL)");
		const row = sql.exec<{ data: string; last_message_at: number }>("SELECT data, last_message_at FROM state WHERE id = 1").toArray()[0];
		if (row) {
			this.restore(JSON.parse(row.data));
			this.lastMessageAt = row.last_message_at;
			this.saved = row.data;
			this.savedLastMessageAt = row.last_message_at;
		}
		// The gateway's keepalive is answered without waking the object.
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(KEEPALIVE, KEEPALIVE));
	}

	private get id() {
		return this.ctx.id.toString();
	}
	private get server() {
		return this.env.SERVER_NAME;
	}
	private get me() {
		return this.nick ?? "*";
	}
	private get prefix() {
		return `${this.nick}!${this.user}@${this.host}`;
	}
	private get network() {
		return this.env.NETWORK.getByName("global");
	}
	/** Who this client is for per-requester limits on logins and emailed codes. */
	private get requester() {
		return requesterKey(this.realIp);
	}

	// ── connection entry points ───────────────────────────────────────────────

	/** The gateway (src/gateway.ts) attaches with a WebSocket upgrade. */
	async fetch(request: Request): Promise<Response> {
		if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
			return new Response("Expected WebSocket", { status: 426 });
		}
		if (!this.closed || this.ctx.getWebSockets().length) return new Response("Already attached", { status: 409 });
		const realIp = stripPort(request.headers.get("X-Client-Address") ?? "") || "unknown";
		let host: string;
		try {
			const secret = (this.env as unknown as { CLOAK_KEY?: string }).CLOAK_KEY;
			host = await cloak(realIp, secret || (this.env.LOCAL_DEV ? DEV_CLOAK_KEY : undefined));
		} catch (err) {
			// Without the key there's no safe host to show, so nobody is let in.
			console.error("refusing connection:", err instanceof Error ? err.message : err);
			return new Response("Server is not configured", { status: 503 });
		}
		if (!this.closed || this.ctx.getWebSockets().length) return new Response("Already attached", { status: 409 });
		this.realIp = realIp;
		this.host = host;
		this.secure = request.headers.get("X-Client-Secure") || undefined;
		this.closed = false;
		this.signonAt = this.lastMessageAt = Date.now();
		const { 0: gateway, 1: ws } = new WebSocketPair();
		this.ctx.acceptWebSocket(ws);
		// Until the client registers, the alarm is its deadline for doing so (see alarm).
		await this.ctx.storage.setAlarm(Date.now() + REGISTRATION_TIMEOUT_MS);
		this.persist();
		return new Response(null, { status: 101, webSocket: gateway });
	}

	async webSocketMessage(_ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
		let msg: { l?: string[]; c?: string; q?: string };
		try {
			msg = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data));
		} catch {
			return;
		}
		if (msg.c) this.secure = msg.c;
		for (const line of msg.l ?? []) this.enqueue(() => this.handleLine(line));
		if (msg.q) {
			const reason = msg.q;
			this.enqueue(() => this.teardown(reason));
		}
		await this.chain;
		// Tell the gateway these lines are done, after their replies: it holds a client's PONG
		// until then, so the PONG can't arrive before the answer to an earlier command.
		if (msg.l) this.control({ a: 1 });
		this.persist();
	}

	async webSocketClose(): Promise<void> {
		await this.teardown("Connection closed");
	}

	async webSocketError(): Promise<void> {
		await this.teardown("Connection error");
	}

	/** The gateway lost its WebSocket to this object without a goodbye (e.g. the object was reset). */
	async detached(): Promise<void> {
		if (!this.closed && !this.ctx.getWebSockets().length) await this.teardown("Connection lost");
	}

	/**
	 * Before registration: the deadline for registering. A connection that only
	 * sends NICK would otherwise hold that nick for as long as it answers PING,
	 * without ever being checked against bans or nick protection.
	 * After registration: NickServ nick protection, which renames a user who
	 * didn't identify in time.
	 */
	async alarm(): Promise<void> {
		if (!this.registered) {
			await this.teardown("Registration timeout");
			return;
		}
		const nick = this.protectNick;
		this.protectNick = undefined;
		if (this.connected() && nick && this.nick === nick && !(this.account && fold(this.account) === fold(nick))) {
			const guest = `Guest${Math.floor(10000 + Math.random() * 89999)}`;
			this.svc("NickServ", `Your nickname is now being changed to ${guest}`);
			await this.changeNick(guest, true);
		}
		this.persist();
	}

	private enqueue(task: () => Promise<void>) {
		this.chain = this.chain.then(task).catch((err) => console.error("session task failed", err));
	}

	/**
	 * Whether the client is still attached. A session whose gateway vanished
	 * without a goodbye (its object was reset) tears itself down here, the
	 * next time anyone asks: that's what replaces a periodic liveness sweep.
	 */
	private connected(): boolean {
		if (this.closed) return false;
		if (this.ctx.getWebSockets().length) return true;
		void this.teardown("Connection lost");
		return false;
	}

	// ── persistence ───────────────────────────────────────────────────────────

	private snapshot(): SessionState {
		return {
			secure: this.secure, realIp: this.realIp, host: this.host, nick: this.nick, user: this.user, realname: this.realname,
			registered: this.registered, capNegotiating: this.capNegotiating, caps: [...this.caps], saslBuffer: this.saslBuffer,
			saslMech: this.saslMech, saslScram: this.saslScram, passArg: this.passArg, umodes: [...this.umodes], snomask: this.snomask, account: this.account,
			accountId: this.accountId, operClass: this.operClass, operName: this.operName, away: this.away, shunned: this.shunned,
			channels: [...this.channels], watching: [...this.watching], monitoring: [...this.monitoring], silence: this.silence,
			signonAt: this.signonAt, protectNick: this.protectNick, mailSends: this.mailSends, invites: this.invites,
		};
	}

	private restore(s: SessionState) {
		this.closed = false;
		this.secure = s.secure;
		this.realIp = s.realIp;
		this.host = s.host;
		this.nick = s.nick;
		this.user = s.user;
		this.realname = s.realname;
		this.registered = s.registered;
		this.capNegotiating = s.capNegotiating;
		this.caps = new Set(s.caps);
		this.saslBuffer = s.saslBuffer;
		this.saslMech = s.saslMech;
		this.saslScram = s.saslScram;
		this.passArg = s.passArg;
		this.umodes = new Set(s.umodes);
		this.snomask = s.snomask;
		this.account = s.account;
		this.accountId = s.accountId;
		this.operClass = s.operClass;
		this.operName = s.operName;
		this.away = s.away;
		this.shunned = s.shunned;
		this.channels = new Map(s.channels);
		this.watching = new Set(s.watching);
		this.monitoring = new Set(s.monitoring);
		this.silence = s.silence;
		this.signonAt = s.signonAt;
		this.protectNick = s.protectNick;
		this.mailSends = s.mailSends;
		this.invites = s.invites ?? [];
		this.gatewayFlags = this.flagsForGateway(); // it was told whenever they changed
	}

	/** Save state if it changed, so it survives hibernation. Cheap when nothing changed. */
	private persist() {
		if (this.closed) return;
		this.syncGateway();
		const data = JSON.stringify(this.snapshot());
		if (data === this.saved && this.lastMessageAt - this.savedLastMessageAt < IDLE_SAVE_MS) return;
		this.ctx.storage.sql.exec(
			"INSERT OR REPLACE INTO state (id, data, last_message_at) VALUES (1, ?, ?)",
			data, this.lastMessageAt,
		);
		this.saved = data;
		this.savedLastMessageAt = this.lastMessageAt;
	}

	// ── RPC API (called by channels, registries, the network and other sessions)

	/**
	 * Write lines to this client. Returns false if the connection is gone.
	 * `channelMessage` marks channel PRIVMSG/NOTICE lines (all of them, or per
	 * line when a channel batches several), which deaf users (+d) don't get.
	 */
	async deliver(lines: string[], channelMessage: boolean | boolean[] = false, event?: string): Promise<boolean> {
		// A connection that hasn't finished registering isn't a user: nothing is addressed to it.
		if (!this.connected() || !this.registered) return false;
		if (this.umodes.has("d")) {
			lines = Array.isArray(channelMessage) ? lines.filter((_, i) => !channelMessage[i]) : channelMessage ? [] : lines;
		}
		// `event` names a QUIT or NICK that may also reach the client through a
		// channel's socket; the gateway shows whichever copy arrives first.
		if (event) this.control({ l: lines, e: event });
		else this.emit(lines);
		return true;
	}

	/**
	 * Called by a channel when the gateway's socket to it opens: every line the
	 * channel sent through this session has been written, so the gateway can
	 * start reading the socket.
	 */
	async channelSynced(foldedChannel: string, token: string): Promise<void> {
		if (!this.connected()) return;
		const msg = { s: [foldedChannel, token] };
		// The reply to a labelled JOIN is still being collected: the go-ahead must follow it.
		if (this.capture) this.capture.after.push(msg);
		else this.control(msg);
	}

	/** Someone invited this user to a channel. */
	async invited(channel: string, line: string): Promise<boolean> {
		if (!this.connected() || !this.registered) return false;
		this.invites = [...this.invites.filter((c) => fold(c) !== fold(channel)), channel].slice(-MAX_INVITES);
		this.emit([line]);
		this.persist();
		return true;
	}

	/** A private PRIVMSG/NOTICE. Applies +D, +R, +T and SILENCE. */
	async deliverPrivate(line: string, sender: SenderInfo, privmsg: boolean, ctcp: boolean): Promise<PrivateDelivery> {
		// Not delivered to a connection still in its handshake: the sender gets "no such nick".
		if (!this.connected() || !this.registered) return { delivered: false };
		const senderNick = sender.prefix.split("!")[0];
		const refuse = (code: string, text: string) => ({
			delivered: true,
			error: privmsg ? fmt(this.server, code, senderNick, this.me, text) : undefined,
		});
		if (!sender.oper) {
			if (this.umodes.has("D")) return refuse("531", "You cannot send messages to this user (+D)");
			if (this.umodes.has("R") && !sender.account)
				return refuse("531", "You must identify to a registered nick to private message this user");
			if (ctcp && this.umodes.has("T")) return refuse("492", "User does not accept CTCPs (+T)");
			if (this.silence.some((m) => matchMask(m, sender.prefix))) return { delivered: true };
		}
		this.emit([line]);
		return { delivered: true, away: privmsg ? this.away : undefined };
	}

	/**
	 * Liveness probe used by the nick registry to reclaim stale nicks. With
	 * `asUser`, a connection that hasn't finished registering doesn't count.
	 */
	async holdsNick(folded: string, asUser = false): Promise<boolean> {
		return this.connected() && !!this.nick && fold(this.nick) === folded && (!asUser || this.registered);
	}

	/**
	 * Called by the network when an OperServ grant is removed or changed: a
	 * session that became an operator with that grant stops being one.
	 */
	async revokeOper(account: string): Promise<boolean> {
		if (!this.operClass || !this.operName || fold(this.operName) !== fold(account) || !this.connected()) return false;
		// An OPERS block wins over a grant of the same name (see onOper), so that login isn't from the grant.
		if (operBlocks(this.env).some((b) => fold(b.name) === fold(account))) return false;
		const lost = [..."osqHWI"].filter((m) => this.umodes.has(m)).join("");
		this.deoper();
		if (lost) this.send(fmt(this.prefix, "MODE", this.me, `-${lost}`));
		this.serverNoticeNow("Your IRC operator access has been removed.");
		this.persist();
		return true;
	}

	/** Called by the network when an account is dropped: a session logged in to that registration is logged out. */
	async accountDropped(account: string, accountId: string): Promise<boolean> {
		if (!this.account || fold(this.account) !== fold(account) || !this.connected()) return false;
		if (this.accountId && this.accountId !== accountId) return false; // logged in to a later registration of the name
		await this.logout();
		this.svc("NickServ", `The account ${account} has been dropped. You have been logged out.`);
		this.persist();
		return true;
	}

	async alive(): Promise<boolean> {
		return this.connected();
	}

	/** Called by a channel after this user was kicked. */
	async channelGone(foldedChannel: string): Promise<void> {
		if (!this.channels.delete(foldedChannel)) return;
		this.control({ k: foldedChannel });
		this.persist();
	}

	/** Called by a channel when this user's rank, or the channel's secrecy, changes. */
	async channelState(foldedChannel: string, patch: Partial<ChannelView>): Promise<void> {
		const v = this.channels.get(foldedChannel);
		if (v) Object.assign(v, patch);
		this.persist();
	}

	async whois(requester?: { prefix: string; oper: boolean }): Promise<WhoisInfo | null> {
		if (!this.registered || !this.connected() || !this.nick) return null;
		if (requester && this.umodes.has("W") && requester.prefix.split("!")[0] !== this.nick)
			this.emit([fmt(this.server, "NOTICE", this.me, `*** ${requester.prefix} did a /WHOIS on you.`)]);
		return {
			nick: this.nick,
			user: this.user ?? "",
			host: this.host,
			realHost: this.realIp,
			realname: this.realname,
			channels: [...this.channels.values()],
			away: this.away,
			account: this.account,
			operClass: this.operClass,
			operName: this.operName,
			umodes: this.umodeString(),
			secure: this.secure,
			signonAt: this.signonAt,
			idleSeconds: Math.floor((Date.now() - this.lastMessageAt) / 1000),
			sessionId: this.id,
		};
	}

	async serverNotice(text: string): Promise<boolean> {
		if (!this.connected()) return false;
		this.emit([fmt(this.server, "NOTICE", this.me, `*** ${text}`)]);
		return true;
	}

	/** KILL, G-line enforcement and NickServ GHOST. */
	async kill(reason: string, by: string, banned = false): Promise<void> {
		if (this.closed) return;
		if (banned) this.num("465", `You are banned from this network: ${reason}`);
		await this.teardown(banned ? reason : `Killed (${by} (${reason}))`);
	}

	async setShun(on: boolean): Promise<void> {
		this.shunned = on;
		this.persist();
	}

	/** WATCH/MONITOR presence notification from a nick registry shard. */
	async watchEvent(kind: WatchKind, online: boolean, p: Presence): Promise<boolean> {
		if (!this.connected()) return false;
		const line =
			kind === "watch"
				? fmt(this.server, online ? "600" : "601", this.me, p.nick, p.user || "*", p.host || "*", String(p.signonAt), online ? "logged online" : "logged offline")
				: fmt(this.server, online ? "730" : "731", this.me, online ? `${p.nick}!${p.user}@${p.host}` : p.nick);
		this.emit([line]);
		return true;
	}

	/** SAJOIN, SAPART, SANICK, CHGHOST, CHGIDENT, CHGNAME. Returns an error message or null. */
	async force(op: "join" | "part" | "nick" | "host" | "ident" | "name", args: string[], by: string): Promise<string | null> {
		const err = await this.applyForce(op, args, by);
		this.persist();
		return err;
	}

	private async applyForce(op: "join" | "part" | "nick" | "host" | "ident" | "name", args: string[], by: string): Promise<string | null> {
		if (!this.registered || !this.connected()) return "User is not connected";
		let line: string | undefined;
		switch (op) {
			case "join":
				for (const name of args[0].split(",")) {
					if (!validChannel(name)) continue;
					const f = fold(name);
					if (this.channels.has(f)) continue;
					const res = await this.channel(f).join(this.actor(), name, undefined, true);
					this.send(...res.lines);
					if (res.ok) this.joined(f, { name, prefix: rankSymbol(res.ranks), secret: !!res.secret });
				}
				this.serverNoticeNow(`You were forced to join ${args[0]}`);
				return null;
			case "part":
				await this.onPart(args[0], args[1] ?? `Forced by ${by}`);
				return null;
			case "nick": {
				const err = await this.changeNick(args[0], true);
				return err ?? null;
			}
			case "host":
			case "ident": {
				const before = this.prefix;
				if (op === "host") this.host = args[0];
				else this.user = args[0];
				if (op === "host") this.emit([fmt(this.server, "396", this.me, this.host, "is now your displayed host")]);
				line = onlyWith("chghost", fmt(before, "CHGHOST", this.user ?? "", this.host));
				break;
			}
			case "name":
				this.realname = args[0];
				line = onlyWith("setname", fmt(this.prefix, "SETNAME", this.realname));
				break;
		}
		if (line) this.emit([line]);
		await this.syncMember({ host: this.host, user: this.user, realname: this.realname }, line);
		void this.network.update(this.id, { host: this.host, user: this.user, realname: this.realname }).catch(() => {});
		return null;
	}

	// ── lifecycle ─────────────────────────────────────────────────────────────

	private async teardown(reason: string) {
		if (this.closed) return;
		if (this.capture) {
			this.emit(this.capture.lines);
			this.capture = undefined;
		}
		this.flush();
		this.closed = true;
		this.protectNick = undefined;

		const nick = this.nick;
		const chans = [...this.channels.keys()];
		this.channels.clear();

		if (this.registered && nick) {
			// Tell every peer exactly once, even if we share several channels.
			// Each channel tells the members it has sockets for and returns the rest.
			const peers = new Set<string>();
			const quitLine = fmt(this.prefix, "QUIT", reason);
			const event = crypto.randomUUID();
			const results = await Promise.allSettled(chans.map((c) => this.channel(c).quit(this.id, quitLine, event)));
			for (const r of results) if (r.status === "fulfilled") r.value.peers.forEach((p) => peers.add(p));
			await Promise.allSettled([...peers].map((p) => this.session(p).deliver([quitLine], false, event)));
			await Promise.allSettled([
				this.network.disconnect(this.id),
				...[...this.watching].map((n) => nickShard(this.env, n).watch(n, this.id, "watch", false)),
				...[...this.monitoring].map((n) => nickShard(this.env, n).watch(n, this.id, "monitor", false)),
			]);
			this.snotice("c", `Client exiting: ${nick} (${this.user}@${this.host}) [${this.realIp}] (${reason})`);
		}
		if (nick) {
			await nickShard(this.env, nick)
				.release(nick, this.id, this.registered ? { user: this.user ?? "", host: this.host, realname: this.realname } : undefined)
				.catch(() => {});
		}
		for (const ws of this.ctx.getWebSockets()) {
			try {
				ws.send(JSON.stringify({ l: [fmt(undefined, "ERROR", `Closing Link: ${this.host} (${reason})`)], b: 1 }));
				ws.close(1000, "Closing Link");
			} catch {
				// already gone
			}
		}
		// The session is over: free its storage (it's never reused; new connections get new objects).
		await this.ctx.storage.deleteAlarm();
		await this.ctx.storage.deleteAll();
	}

	// ── output helpers ────────────────────────────────────────────────────────

	private emit(lines: string[]) {
		if (this.closed || !lines.length) return;
		this.outbox.push(...lines);
		if (!this.flushQueued) {
			// Everything written in this turn goes to the gateway as one message.
			this.flushQueued = true;
			queueMicrotask(() => this.flush());
		}
	}

	private flush() {
		this.flushQueued = false;
		if (!this.outbox.length) return;
		const lines = this.outbox;
		this.outbox = [];
		this.toGateway({ l: lines });
	}

	/** Send the gateway something other than plain lines, after the lines already queued. */
	private control(msg: object) {
		if (this.closed) return;
		this.flush();
		this.toGateway(msg);
	}

	/** Record a joined channel and have the gateway open its socket to it. */
	private joined(folded: string, view: ChannelView) {
		this.channels.set(folded, view);
		this.control({ j: folded });
	}

	/** What the gateway applies to lines itself: +d (drop channel messages) and the client's capabilities. */
	private flagsForGateway() {
		return `${this.umodes.has("d") ? "d" : ""}|${[...this.caps].sort().join(" ")}`;
	}

	private syncGateway() {
		const flags = this.flagsForGateway();
		if (flags === this.gatewayFlags) return;
		this.gatewayFlags = flags;
		const [f, c] = flags.split("|");
		this.control({ f, c });
	}

	private toGateway(msg: object) {
		for (const ws of this.ctx.getWebSockets()) {
			try {
				ws.send(JSON.stringify(msg));
			} catch {
				// closed; webSocketClose tears the session down
			}
		}
	}

	/** A reply to the command being handled. Lines that arrive from elsewhere go through emit(). */
	private send(...lines: string[]) {
		if (this.capture) this.capture.lines.push(...lines);
		else this.emit(lines);
	}

	/**
	 * Send what a labelled command produced (https://ircv3.net/specs/extensions/labeled-response):
	 * one line carries the label itself, several go in a batch that carries it, and none at all
	 * becomes an ACK.
	 */
	private endCapture() {
		const c = this.capture;
		this.capture = undefined;
		if (!c || this.closed) return;
		const label = `label=${c.label}`;
		if (!c.lines.length) this.emit([withTags(label, fmt(this.server, "ACK"))]);
		else if (c.lines.length === 1) this.emit([withTags(label, c.lines[0])]);
		else if (!this.caps.has("batch")) this.emit(c.lines);
		else {
			const id = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
			this.emit([
				withTags(label, fmt(this.server, "BATCH", `+${id}`, "labeled-response")),
				...c.lines.map((l) => withTags(`batch=${id}`, l)),
				fmt(this.server, "BATCH", `-${id}`),
			]);
		}
		for (const msg of c.after) this.control(msg);
	}

	private num(code: string, ...params: string[]) {
		this.send(fmt(this.server, code, this.me, ...params));
	}

	private serverNoticeNow(text: string) {
		this.send(fmt(this.server, "NOTICE", this.me, `*** ${text}`));
	}

	private svc(service: string, text: string) {
		this.send(fmt(`${service}!services@${this.server}`, "NOTICE", this.me, text));
	}

	private snotice(letter: string, text: string) {
		void this.network.snotice(letter, text).catch(() => {});
	}

	private helpLines(topic: string, lines: string[]) {
		const t = topic.toUpperCase();
		this.num("704", t, lines[0] ?? "");
		for (const l of lines.slice(1)) this.num("705", t, l || " ");
		this.num("706", t, "End of /HELP");
	}

	// ── input ─────────────────────────────────────────────────────────────────

	// Flood control, PING/PONG keepalive and ping timeouts happen in the gateway.

	private async handleLine(line: string) {
		if (this.closed) return;
		const garbled = line.startsWith(NOT_UTF8);
		if (garbled) line = line.slice(1);
		if (line.startsWith("@")) {
			// More tag data than a client may send: refuse the line rather than act on part of it.
			const end = line.indexOf(" ") + 1;
			const bytes = end * 3 <= MAX_CLIENT_TAGS ? end : new TextEncoder().encode(line.slice(0, end)).length;
			if (!end || bytes > MAX_CLIENT_TAGS) return this.num("417", "Input line was too long");
		}
		const msg = parse(line.slice(0, 8191));
		if (!msg) return;

		const label = this.caps.has("labeled-response") ? msg.tags.label : undefined;
		if (label && label.length <= MAX_LABEL) this.capture = { label, lines: [], after: [] };
		try {
			// This network is UTF-8 only (UTF8ONLY): anything else is refused, not guessed at.
			if (garbled) return this.send(fmt(this.server, "FAIL", msg.command, "INVALID_UTF8", "Message rejected: it is not valid UTF-8"));
			if (!this.registered && !PRE_REGISTRATION.includes(msg.command)) return this.num("451", "You have not registered");
			if (this.shunned && !SHUN_ALLOWED.includes(msg.command)) return;
			await this.dispatch(msg);
		} catch (err) {
			console.error("command failed", msg.command, err);
			this.send(fmt(this.server, "NOTICE", this.me, `Internal error handling ${msg.command}`));
		} finally {
			this.endCapture();
		}
	}

	private async dispatch(msg: IrcMessage) {
		const p = msg.params;
		const need = (n: number) => {
			if (p.length >= n) return true;
			this.num("461", msg.command, "Not enough parameters");
			return false;
		};
		switch (msg.command) {
			// registration
			case "CAP":
				return this.onCap(p);
			case "AUTHENTICATE":
				return this.onAuthenticate(p[0]);
			case "PASS":
				if (this.registered) return this.num("462", "You may not reregister");
				this.passArg = p[0];
				return;
			case "NICK":
				await this.changeNick(p[0]);
				return;
			case "USER":
				return this.onUser(p);
			case "PING": // the gateway answers these, except one with no token
				return need(1) && this.send(fmt(this.server, "PONG", this.server, p[0]));
			case "PONG": // answered by the gateway
				return;
			case "QUIT":
				return this.teardown(p[0] ? `Quit: ${clean(p[0])}` : "Client Quit");

			// channels
			case "JOIN":
				return need(1) && this.onJoin(p[0], p[1]);
			case "PART":
				return need(1) && this.onPart(p[0], p[1] ?? "");
			case "CYCLE":
				if (!need(1)) return;
				for (const name of p[0].split(",")) {
					if (!this.channels.has(fold(name))) {
						this.num("442", name, "You're not on that channel");
						continue;
					}
					await this.onPart(name, "Cycling");
					await this.onJoin(name, undefined);
				}
				return;
			case "TOPIC":
				return need(1) && this.onTopic(p[0], p[1]);
			case "NAMES":
				return this.onNames(p[0]);
			case "KICK":
				return need(2) && this.onKick(p[0], p[1], p[2] ?? "");
			case "INVITE":
				if (!p.length) {
					for (const c of this.invites) this.num("336", c);
					return this.num("337", "End of /INVITE list.");
				}
				return need(2) && this.onInvite(p[0], p[1]);
			case "KNOCK":
				if (!need(1)) return;
				return this.send(...(await this.channel(fold(p[0])).knock(this.actor(), p[0], p[1] ?? "")).lines);
			case "LIST":
				return this.onList(p[0]);
			case "MODE":
				return need(1) && this.onMode(p[0], p[1], p.slice(2));

			// messaging
			case "PRIVMSG":
			case "NOTICE":
				return this.onMessage(msg.command, p[0], p[1], msg.tags);
			case "TAGMSG":
				// Only for clients that negotiated message-tags; to the rest the command doesn't exist.
				if (!this.caps.has("message-tags")) return this.num("421", msg.command, "Unknown command");
				return need(1) && this.onMessage("TAGMSG", p[0], "", msg.tags);
			case "NS":
			case "NICKSERV":
			case "CS":
			case "CHANSERV":
			case "OS":
			case "OPERSERV":
				return this.onService(SERVICE_ALIASES[msg.command], p.join(" "));

			// queries
			case "WHO":
				return this.onWho(p[0], p[1]);
			case "WHOIS":
				return need(1) && this.onWhois(p[p.length - 1]);
			case "WHOWAS":
				if (!p.length) return this.num("431", "No nickname given");
				return this.onWhowas(p[0], p[1]);
			case "USERHOST":
				return need(1) && this.onUserhost(p.slice(0, 5));
			case "ISON":
				return this.onIson(p.join(" ").split(" ").filter(Boolean));
			case "WATCH":
				return this.onWatch(p.join(" ").split(" ").filter(Boolean));
			case "MONITOR":
				return need(1) && this.onMonitor(p[0], p[1]);
			case "SILENCE":
				return this.onSilence(p[0]);
			case "AWAY": {
				this.away = p[0] ? clean(p[0]).slice(0, 307) : undefined;
				const line = this.away ? fmt(this.prefix, "AWAY", this.away) : fmt(this.prefix, "AWAY");
				await this.syncMember({ away: this.away ?? "" }, onlyWith("away-notify", line));
				return this.away ? this.num("306", "You have been marked as being away") : this.num("305", "You are no longer marked as being away");
			}
			case "SETNAME": {
				if (!need(1)) return;
				const name = clean(p[0]);
				if (!name.trim() || name.length > 100) return this.send(fmt(this.server, "FAIL", "SETNAME", "INVALID_REALNAME", "That real name is not valid"));
				this.realname = name;
				void this.network.update(this.id, { realname: name }).catch(() => {});
				// The SETNAME line for clients that negotiated it (setname); a notice for the rest.
				const line = onlyWith("setname", fmt(this.prefix, "SETNAME", name));
				this.send(line, onlyWithout("setname", fmt(this.server, "NOTICE", this.me, `*** Your "real name" is now set to be ${name} - you have to set it manually to undo it`)));
				return this.syncMember({ realname: name }, line);
			}

			// server info
			case "HELP":
			case "HELPOP": {
				const lines = helpTopic(p[0]);
				if (!lines) return this.num("524", p[0] ?? "", "No help available on this topic");
				return this.helpLines(p[0] ?? "index", lines);
			}
			case "MOTD":
				return this.sendMotd();
			case "LUSERS":
				return this.sendLusers();
			case "VERSION":
				return this.num("351", VERSION, this.server, "Cloudflare Workers + Durable Objects");
			case "TIME":
				return this.num("391", this.server, new Date().toUTCString());
			case "ADMIN":
				this.num("256", this.server, "Administrative info");
				for (const [i, l] of this.env.ADMIN_INFO.split("\n").entries()) this.num(i === 0 ? "257" : i === 1 ? "258" : "259", l);
				return;
			case "INFO":
				for (const l of [
					`${VERSION}: an IRC server built on Cloudflare Workers and Durable Objects.`,
					"Every connection and every channel is its own Durable Object.",
				])
					this.num("371", l);
				return this.num("374", "End of /INFO list.");
			case "LINKS":
				this.num("364", this.server, this.server, `0 ${this.env.SERVER_INFO}`);
				return this.num("365", "*", "End of /LINKS list.");
			case "MAP": {
				const l = await this.network.lusers();
				this.num("006", `${this.server} (${l.users}) [distributed across Cloudflare's network]`);
				return this.num("007", "End of /MAP");
			}
			case "RULES":
				this.num("308", `- ${this.server} Server Rules -`);
				for (const l of this.env.RULES.split("\n")) this.num("232", `- ${l}`);
				return this.num("309", "End of RULES command.");
			case "STATS":
				return this.onStats(p[0]);
			case "USERS":
				return this.num("446", "USERS has been disabled");

			// operator
			case "OPER":
				return need(2) && this.onOper(p[0], p[1]);
			case "KILL":
				return need(2) && this.priv("kill") && this.onKill(p[0], p.slice(1).join(" "));
			case "WALLOPS":
				if (!need(1) || !this.priv("wallops")) return;
				return void this.network.wallops(this.prefix, clean(p.join(" "))).catch(() => {});
			case "GLOBOPS":
			case "LOCOPS":
				if (!need(1) || !this.priv("globops")) return;
				return void this.network.operNotice(`Global -- from ${this.nick}: ${clean(p.join(" "))}`).catch(() => {});
			case "GLINE":
			case "KLINE":
			case "ZLINE":
			case "GZLINE":
			case "SHUN":
			case "QLINE":
				return this.priv("tkl") && this.onXline(msg.command, p);
			case "SAJOIN":
				return need(2) && this.priv("sa") && this.onForce("join", "SAJOIN", p[0], [p[1]]);
			case "SAPART":
				return need(2) && this.priv("sa") && this.onForce("part", "SAPART", p[0], [p[1], p[2] ?? ""]);
			case "SANICK":
				return need(2) && this.priv("sa") && this.onForce("nick", "SANICK", p[0], [p[1]]);
			case "SAMODE":
				if (!need(2) || !this.priv("sa")) return;
				if (!isChannel(p[0])) return this.num("403", p[0], "No such channel");
				this.snotice("e", `${this.nick} used SAMODE ${p.join(" ")}`);
				return this.send(...(await this.channel(fold(p[0])).mode(this.actor(), p[0], p[1], p.slice(2), { asServer: true, source: this.server })).lines);
			case "CHGHOST":
				return need(2) && this.priv("chg") && this.onForce("host", "CHGHOST", p[0], [p[1]]);
			case "CHGIDENT":
				return need(2) && this.priv("chg") && this.onForce("ident", "CHGIDENT", p[0], [p[1]]);
			case "CHGNAME":
				return need(2) && this.priv("chg") && this.onForce("name", "CHGNAME", p[0], [p.slice(1).join(" ")]);
			case "SETHOST":
				return need(1) && this.priv("chg") && this.force("host", [p[0]], this.me).then(() => {});
			case "SETIDENT":
				return need(1) && this.priv("chg") && this.force("ident", [p[0]], this.me).then(() => {});
			case "USERIP": {
				if (!need(1) || !this.priv("see")) return;
				const replies = await Promise.all(
					p.slice(0, 5).map(async (n) => {
						const w = await this.lookupWhois(n);
						return w ? `${w.nick}${w.operClass ? "*" : ""}=${w.away ? "-" : "+"}${w.user}@${w.realHost}` : null;
					}),
				);
				return this.num("340", replies.filter(Boolean).join(" "));
			}
			case "REHASH":
				if (!this.priv("kill")) return;
				this.num("382", "cloudflare.config.ts", "Rehashing");
				return this.serverNoticeNow("Configuration is deployed with the Worker; oper credentials are re-read on every OPER.");
			case "DIE":
			case "RESTART":
				if (!this.priv("operserv")) return;
				return this.serverNoticeNow("There is no single server to stop: this network runs across Cloudflare's network.");
			default:
				return this.num("421", msg.command, "Unknown command");
		}
	}

	/** Check an oper privilege, replying 481 if missing. */
	private priv(p: OperPriv): boolean {
		if (hasPriv(this.operClass, p)) return true;
		this.num("481", "Permission Denied - You do not have the correct IRC operator privileges");
		return false;
	}

	// ── registration ──────────────────────────────────────────────────────────

	private async onCap(p: string[]) {
		const sub = (p[0] ?? "").toUpperCase();
		const ls = (version302: boolean) => SUPPORTED_CAPS.map((c) => (c === "sasl" && version302 ? `sasl=${SASL_MECHANISMS.join(",")}` : c)).join(" ");
		switch (sub) {
			case "LS":
				if (!this.registered) this.capNegotiating = true;
				return this.send(fmt(this.server, "CAP", this.me, "LS", ls(Number(p[1] ?? 0) >= 302)));
			case "LIST":
				return this.send(fmt(this.server, "CAP", this.me, "LIST", [...this.caps].join(" ")));
			case "REQ": {
				if (!this.registered) this.capNegotiating = true;
				const wanted = (p[1] ?? "").split(" ").filter(Boolean);
				const ok = wanted.every((c) => SUPPORTED_CAPS.includes(c.replace(/^-/, "")));
				if (!ok) return this.send(fmt(this.server, "CAP", this.me, "NAK", p[1] ?? ""));
				for (const c of wanted) c.startsWith("-") ? this.caps.delete(c.slice(1)) : this.caps.add(c);
				this.send(fmt(this.server, "CAP", this.me, "ACK", p[1] ?? ""));
				// Tell the gateway now, not when this batch of lines is done: a client may send
				// CAP REQ, NICK, USER and CAP END together, and the welcome must already be shaped for it.
				if (!this.capture) this.syncGateway();
				return;
			}
			case "END":
				this.capNegotiating = false;
				return this.maybeRegister();
			default:
				return this.num("410", sub, "Invalid CAP command");
		}
	}

	/**
	 * SASL (https://ircv3.net/specs/extensions/sasl-3.2) with PLAIN and SCRAM-SHA-256.
	 * A client that is already logged in may authenticate again, as the same or another account.
	 */
	private async onAuthenticate(arg: string | undefined) {
		if (!this.caps.has("sasl")) return;
		if (arg === "*") {
			this.saslReset();
			return this.num("906", "SASL authentication aborted");
		}
		if (!this.saslMech) {
			const mech = arg?.toUpperCase() ?? "";
			if (!SASL_MECHANISMS.includes(mech)) {
				this.num("908", SASL_MECHANISMS.join(","), "are available SASL mechanisms");
				return this.num("904", "SASL authentication failed");
			}
			this.saslMech = mech;
			return this.send("AUTHENTICATE +");
		}
		// A response comes in pieces of at most 400 characters; a shorter piece (or "+") ends it.
		if (arg && arg.length > 400) {
			this.saslReset();
			return this.num("905", "SASL message too long");
		}
		if (arg && arg !== "+") this.saslBuffer += arg;
		if (this.saslBuffer.length > MAX_SASL) return this.saslFailed();
		if (arg && arg.length === 400) return;
		const buffer = this.saslBuffer;
		this.saslBuffer = "";
		let decoded: string;
		try {
			decoded = new TextDecoder().decode(Uint8Array.from(atob(buffer), (c) => c.charCodeAt(0)));
		} catch {
			return this.saslFailed();
		}
		if (this.saslMech === "SCRAM-SHA-256") return this.onScram(decoded);
		const [, authcid = "", password = ""] = decoded.split("\0");
		const res = await this.env.ACCOUNTS.getByName(fold(authcid)).verify(password, this.requester);
		if (!res.ok || !res.name) return this.saslFailed();
		return this.saslSucceeded(res.name, res.instance);
	}

	/** One step of SCRAM-SHA-256 (RFC 5802, RFC 7677). The account object holds the secret and checks the proof. */
	private async onScram(message: string) {
		const s = this.saslScram;
		if (s?.done) return this.saslSucceeded(s.done.name, s.done.instance); // the client has seen our signature
		if (!s) {
			// client-first-message: "n,," (no channel binding), then n=<user>,r=<client nonce>
			const m = /^([ny],(?:a=[^,]*)?,)(n=([^,]*),r=([^,]+).*)$/.exec(message);
			if (!m) return this.saslFailed();
			const user = m[3].replace(/=2C/g, ",").replace(/=3D/g, "=");
			const start = await this.env.ACCOUNTS.getByName(fold(user)).scramStart();
			if (!start) return this.saslFailed();
			const nonce = m[4] + btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(18))));
			const serverFirst = `r=${nonce},s=${start.salt},i=${start.iterations}`;
			this.saslScram = { user, gs2: m[1], bare: m[2], serverFirst, nonce };
			return this.send(`AUTHENTICATE ${btoa(serverFirst)}`);
		}
		// client-final-message: c=<the GS2 header again>,r=<nonce>,p=<proof>
		const m = /^(c=([^,]*),r=([^,]*)(?:,[^,]*)*?),p=([^,]+)$/.exec(message);
		if (!m || m[3] !== s.nonce || m[2] !== btoa(s.gs2)) return this.saslFailed();
		const res = await this.env.ACCOUNTS.getByName(fold(s.user)).scramFinish(`${s.bare},${s.serverFirst},${m[1]}`, m[4], this.requester);
		if (!res.ok || !res.name || !res.signature) return this.saslFailed();
		this.saslScram = { ...s, done: { name: res.name, instance: res.instance } };
		this.send(`AUTHENTICATE ${btoa(`v=${res.signature}`)}`);
	}

	private saslReset() {
		this.saslMech = undefined;
		this.saslScram = undefined;
		this.saslBuffer = "";
	}

	private saslFailed() {
		this.saslReset();
		this.num("904", "SASL authentication failed");
	}

	private async saslSucceeded(account: string, accountId: string | undefined) {
		this.saslReset();
		await this.login(account, accountId);
		this.num("903", "SASL authentication successful");
	}

	private async onUser(p: string[]) {
		if (this.registered) return this.num("462", "You may not reregister");
		if (p.length < 4 || !p[3]) return this.num("461", "USER", "Not enough parameters");
		this.user = "~" + (p[0].replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 10) || "user");
		this.realname = clean(p[3]).slice(0, 100);
		await this.maybeRegister();
	}

	private async maybeRegister() {
		if (this.registered || this.capNegotiating || !this.nick || !this.user) return;
		this.registered = true;
		for (const m of DEFAULT_UMODES) this.umodes.add(m);
		if (this.secure) this.umodes.add("z");
		if (this.account && fold(this.account) === fold(this.nick)) this.umodes.add("r");

		const { ban, shunned } = await this.network.register(this.id, this.onlineInfo());
		if (ban) {
			this.registered = false;
			this.num("465", `You are banned from this network: ${ban.reason}`);
			return this.teardown(`${XLINE_NAMES[ban.type]}: ${ban.reason}`);
		}
		this.shunned = shunned;
		await this.ctx.storage.deleteAlarm(); // registered in time

		const s = this.server;
		const n = this.nick;
		this.send(
			fmt(s, "001", n, `Welcome to the ${this.env.NETWORK_NAME} IRC Network ${this.prefix}`),
			fmt(s, "002", n, `Your host is ${s}, running version ${VERSION}`),
			fmt(s, "003", n, "This server runs on Cloudflare's network, one Durable Object per channel"),
			fmt(s, "004", n, s, VERSION, "BDHIRSTWdiopqrswxz", "CIKMNOPQRSTVabcehiklmnopqrstv", "IabehkloqvT"),
			...chunk(this.isupport(), 13).map((tokens) => fmt(s, "005", n, ...tokens, "are supported by this server")),
		);
		await this.sendLusers();
		this.sendMotd();
		this.send(fmt(this.prefix, "MODE", n, `+${this.umodeString()}`));

		// Awaited, so everyone watching the nick has been told by the time this client can do anything.
		await nickShard(this.env, n).announce(n, this.id, this.user ?? "", this.host).catch(() => {});
		this.snotice("c", `Client connecting: ${n} (${this.user}@${this.host}) [${this.realIp}]`);

		// PASS account:password (or PASS password for the current nick) logs in to NickServ.
		if (this.passArg && !this.account) {
			const [acct, pw] = this.passArg.includes(":") ? this.passArg.split(/:(.*)/s) : [n, this.passArg];
			const res = await this.env.ACCOUNTS.getByName(fold(acct)).verify(pw ?? "", this.requester);
			if (res.ok && res.name) await this.login(res.name, res.instance);
			else this.svc("NickServ", `PASS login failed: ${res.error ?? "invalid credentials"}`);
		}
		this.passArg = undefined;
		await this.checkNickProtection();
	}

	/** RPL_ISUPPORT tokens (https://modern.ircdocs.horse/#rplisupport-005). */
	private isupport(): string[] {
		const targets = `JOIN:,KICK:${MAX_NAMES_TARGETS},NAMES:${MAX_NAMES_TARGETS},NOTICE:${MAX_TARGETS},PART:,PRIVMSG:${MAX_TARGETS},TAGMSG:${MAX_TARGETS},WHOIS:1`;
		return [
			"ACCOUNTEXTBAN=a,account", "AWAYLEN=307", "BOT=B", "CASEMAPPING=rfc1459", `CHANLIMIT=#:${MAX_CHANNELS_PER_USER}`, `CHANMODES=beI,k,l,${CHANMODE_FLAGS}r`,
			`CHANNELLEN=${CHANNELLEN}`, "CHANTYPES=#", "DEAF=d", "ELIST=CMNTU", "EXCEPTS=e", "EXTBAN=~,arq", "INVEX=I", "KICKLEN=307",
			"KNOCK", `MAXLIST=beI:${MAX_LIST_ENTRIES}`, `MAXTARGETS=${MAX_TARGETS}`, `MODES=${MAX_MODES}`, `MONITOR=${MAX_WATCH}`,
			`NETWORK=${this.env.NETWORK_NAME}`, `NICKLEN=${NICKLEN}`, "PREFIX=(qaohv)~&@%+", "SAFELIST", `SILENCE=${MAX_SILENCE}`,
			`STATUSMSG=${RANK_PREFIXES}`, `TARGMAX=${targets}`, `TOPICLEN=${TOPICLEN}`, "USERIP", "UTF8ONLY", `WATCH=${MAX_WATCH}`, "WHOX",
		];
	}

	private onlineInfo(): OnlineInfo {
		return {
			nick: this.me,
			user: this.user ?? "",
			host: this.host,
			ip: this.realIp,
			realname: this.realname,
			umodes: this.umodeString(),
			operClass: this.operClass,
			snomask: this.umodes.has("s") ? this.snomask : undefined,
			account: this.account,
		};
	}

	private async sendLusers() {
		const [l, d] = await Promise.all([
			this.network.lusers().catch(() => ({ users: 0, invisible: 0, opers: 0, max: 0, bootAt: Date.now() })),
			this.env.DIRECTORY.getByName("global").stats().catch(() => ({ channels: 0 })),
		]);
		this.num("251", `There are ${l.users - l.invisible} users and ${l.invisible} invisible on 1 servers`);
		this.num("252", String(l.opers), "operator(s) online");
		this.num("254", String(d.channels), "channels formed");
		this.num("255", `I have ${l.users} clients and 1 servers`);
		this.num("265", String(l.users), String(l.max), `Current local users ${l.users}, max ${l.max}`);
		this.num("266", String(l.users), String(l.max), `Current global users ${l.users}, max ${l.max}`);
	}

	private sendMotd() {
		this.num("375", `- ${this.server} Message of the day -`);
		for (const l of this.env.MOTD.split("\n")) this.num("372", `- ${l}`);
		this.num("376", "End of /MOTD command.");
	}

	// ── nicks and accounts ────────────────────────────────────────────────────

	/** Handles NICK (and SANICK when forced). Returns an error message on failure. */
	private async changeNick(newNick: string | undefined, forced = false): Promise<string | undefined> {
		const err = (code: string, ...params: string[]) => {
			this.num(code, ...params);
			return params[params.length - 1];
		};
		if (!newNick) return err("431", "No nickname given");
		newNick = newNick.slice(0, NICKLEN);
		if (!validNick(newNick)) return err("432", newNick, "Erroneous Nickname");
		if (RESERVED_NICKS.includes(fold(newNick))) return err("432", newNick, "Erroneous Nickname: Reserved for network services");
		if (this.nick === newNick) return;
		if (!forced && !this.operClass) {
			// Before registration this also checks the address against Z-lines: the full ban
			// check only runs at registration, which a banned client could put off while holding a nick.
			const q = await this.network.checkNick(newNick, this.registered ? undefined : this.realIp).catch(() => null);
			if (q?.type === "Z") {
				this.num("465", `You are banned from this network: ${q.reason}`);
				await this.teardown(`${XLINE_NAMES.Z}: ${q.reason}`);
				return "Banned";
			}
			if (q) {
				this.snotice("G", `Forbidding Q-lined nick ${newNick} from ${this.prefix}`);
				return err("432", newNick, `Erroneous Nickname: ${q.reason}`);
			}
		}
		if (this.registered && !forced) {
			const refusals = await Promise.all([...this.channels.keys()].map((c) => this.channel(c).nickChangeAllowed(this.id)));
			const refusal = refusals.find(Boolean);
			if (refusal) return err("447", refusal);
		}
		const old = this.nick;
		const caseOnly = old !== undefined && fold(old) === fold(newNick);
		if (!(await nickShard(this.env, newNick).claim(newNick, this.id)) && !caseOnly) {
			return err("433", newNick, "Nickname is already in use.");
		}
		if (this.closed) {
			await nickShard(this.env, newNick).release(newNick, this.id);
			return "Disconnected";
		}
		const oldPrefix = this.nick ? this.prefix : undefined;
		this.nick = newNick;
		await this.stopNickProtection();

		if (!this.registered) {
			if (old && !caseOnly) void nickShard(this.env, old).release(old, this.id).catch(() => {});
			await this.maybeRegister();
			return;
		}

		const line = fmt(oldPrefix, "NICK", newNick);
		const peers = new Set<string>();
		const event = crypto.randomUUID();
		const results = await Promise.allSettled([...this.channels.keys()].map((c) => this.channel(c).rename(this.id, newNick!, line, event)));
		for (const r of results) if (r.status === "fulfilled") r.value.peers.forEach((p) => peers.add(p));
		this.send(line);
		for (const p of peers) this.session(p).deliver([line], false, event).catch(() => {});

		await Promise.allSettled([
			old && !caseOnly ? nickShard(this.env, old).release(old, this.id, { user: this.user ?? "", host: this.host, realname: this.realname }) : undefined,
			// A change of case only is the same nick: its new spelling is recorded, and nobody watching is told.
			nickShard(this.env, newNick).announce(newNick, this.id, this.user ?? "", this.host, !caseOnly),
		]);
		void this.network.update(this.id, { nick: newNick }).catch(() => {});
		this.snotice("n", `${old} (${this.user}@${this.host}) has changed their nickname to ${newNick}`);
		this.syncRegisteredMode();
		await this.checkNickProtection();
	}

	/** +r means "identified to the nick you are using". */
	private syncRegisteredMode() {
		const should = !!this.account && !!this.nick && fold(this.account) === fold(this.nick);
		if (should === this.umodes.has("r")) return;
		if (should) this.umodes.add("r");
		else this.umodes.delete("r");
		if (this.registered) this.send(fmt(this.server, "MODE", this.me, should ? "+r" : "-r"));
		void this.network.update(this.id, { umodes: this.umodeString() }).catch(() => {});
	}

	/** NickServ protection: rename users who take a registered nick without identifying. */
	private async checkNickProtection() {
		const nick = this.nick;
		if (!nick || !this.registered) return;
		if (this.account && fold(this.account) === fold(nick)) return;
		if (!(await this.env.ACCOUNTS.getByName(fold(nick)).exists())) return;
		this.svc("NickServ", "This nickname is registered and protected. If it is your nick, type /msg NickServ IDENTIFY <password>.");
		this.svc("NickServ", `Otherwise, please choose a different nick. If you do not change within ${NICK_PROTECT_MS / 1000} seconds, I will change it for you.`);
		// An alarm rather than a timer, so the object can hibernate while it waits.
		this.protectNick = nick;
		await this.ctx.storage.setAlarm(Date.now() + NICK_PROTECT_MS);
	}

	private async stopNickProtection() {
		if (!this.protectNick) return;
		this.protectNick = undefined;
		await this.ctx.storage.deleteAlarm();
	}

	private async login(account: string, accountId: string | undefined) {
		this.account = account;
		this.accountId = accountId;
		this.num("900", this.nick ? this.prefix : "*", account, `You are now logged in as ${account}`);
		if (this.nick && fold(this.nick) === fold(account)) await this.stopNickProtection();
		if (this.registered) {
			this.syncRegisteredMode();
			await this.syncMember({ account, accountId }, onlyWith("account-notify", fmt(this.prefix, "ACCOUNT", account)));
			void this.network.update(this.id, { account }).catch(() => {});
		}
		void this.env.ACCOUNTS.getByName(fold(account)).touch().catch(() => {});
	}

	private async logout() {
		this.account = undefined;
		this.accountId = undefined;
		this.num("901", this.prefix, "You are now logged out");
		this.syncRegisteredMode();
		await this.syncMember({ account: "", accountId: "" }, onlyWith("account-notify", fmt(this.prefix, "ACCOUNT", "*")));
		void this.network.update(this.id, { account: "" }).catch(() => {});
	}

	/** This connection's login was to a registration of the name that has since been dropped. */
	private async loginGone() {
		if (this.account) await this.logout();
		this.svc("NickServ", "The account you were logged in to no longer exists. You have been logged out.");
	}

	/** End what a dropped account was holding: its oper grant and the logins of other connections. */
	private async endAccount(name: string, accountId: string) {
		await Promise.allSettled([this.network.operRevoke(name), this.network.logoutAccount(name, accountId)]);
	}

	// ── channels ──────────────────────────────────────────────────────────────

	private async onJoin(target: string, keys: string | undefined) {
		if (target === "0") {
			for (const v of [...this.channels.values()]) await this.onPart(v.name, "Left all channels");
			return;
		}
		const keyList = (keys ?? "").split(",");
		await Promise.all(
			target.split(",").map(async (name, i) => {
				if (!validChannel(name)) return this.num("403", name, "No such channel");
				const f = fold(name);
				if (this.channels.has(f)) return;
				if (this.channels.size >= MAX_CHANNELS_PER_USER) return this.num("405", name, "You have joined too many channels");
				const res = await this.channel(f).join(this.actor(), name, keyList[i] || undefined);
				this.send(...res.lines);
				if (!res.ok) return;
				this.joined(f, { name, prefix: rankSymbol(res.ranks), secret: !!res.secret });
				this.invites = this.invites.filter((c) => fold(c) !== f);
			}),
		);
	}

	private async onPart(target: string, reason: string) {
		for (const name of target.split(",")) {
			const f = fold(name);
			const res = await this.channel(f).part(this.id, this.me, name, reason);
			this.send(...res.lines);
			if (this.channels.delete(f)) this.control({ x: f });
		}
	}

	private async onTopic(name: string, topic: string | undefined) {
		this.send(...(await this.channel(fold(name)).topic(this.actor(), name, topic)).lines);
	}

	private async onNames(target: string | undefined) {
		if (!target) return this.num("366", "*", "End of /NAMES list.");
		const names = target.split(",").slice(0, MAX_NAMES_TARGETS);
		const actor = this.actor();
		const lists = await Promise.all(names.map((name) => this.channel(fold(name)).names(actor, name)));
		if (names.length === 1) return this.send(...lists[0]);
		// Several channels: every list, then one end-of-names for the whole request.
		this.send(...lists.flat().filter((l) => !/^:\S+ 366 /.test(l)));
		this.num("366", target, "End of /NAMES list.");
	}

	private async onKick(chans: string, nicks: string, reason: string) {
		for (const chan of chans.split(",").slice(0, MAX_NAMES_TARGETS)) {
			for (const nick of nicks.split(",").slice(0, MAX_NAMES_TARGETS)) {
				this.send(...(await this.channel(fold(chan)).kick(this.actor(), chan, nick, reason)).lines);
			}
		}
	}

	private async onInvite(nick: string, chan: string) {
		const sid = await nickShard(this.env, nick).lookup(nick);
		// A connection that holds the nick but hasn't registered isn't a user yet.
		if (!sid || !(await this.session(sid).holdsNick(fold(nick), true).catch(() => false))) {
			return this.num("401", nick, "No such nick/channel");
		}
		const res = await this.channel(fold(chan)).invite(this.actor(), chan, nick);
		this.send(...res.lines);
		const tags = this.account ? `account=${this.account}` : "";
		if (res.ok) await this.session(sid).invited(chan, withTags(tags, fmt(this.prefix, "INVITE", nick, chan))).catch(() => {});
	}

	private async onList(filter: string | undefined) {
		const channels = await this.env.DIRECTORY.getByName("global").list();
		const see = hasPriv(this.operClass, "see");
		const filters = (filter ?? "").split(",").filter(Boolean);
		this.num("321", "Channel", "Users  Name");
		for (const c of channels) {
			if (c.secret && !see && !this.channels.has(fold(c.name))) continue;
			// ELIST: user counts (U), minutes since creation (C) or since the topic was set (T), and masks (M), negated with ! (N).
			const minutes = (at: number | undefined) => (at ? (Date.now() / 1000 - at) / 60 : undefined);
			const older = (age: number | undefined, f: string) => age !== undefined && (f[1] === ">" ? age > Number(f.slice(2)) : age < Number(f.slice(2)));
			const pass = filters.every((f) => {
				if (f.startsWith(">")) return c.users > Number(f.slice(1));
				if (f.startsWith("<")) return c.users < Number(f.slice(1));
				if (/^C[<>]\d+$/i.test(f)) return older(minutes(c.createdAt), f);
				if (/^T[<>]\d+$/i.test(f)) return older(minutes(c.topicAt), f);
				if (f.startsWith("!")) return !matchMask(f.slice(1), c.name);
				return matchMask(f, c.name);
			});
			if (!pass) continue;
			const modes = c.modes ? `[+${c.modes}] ` : "";
			this.num("322", c.name, String(c.users), modes + c.topic);
		}
		this.num("323", "End of /LIST");
	}

	private async onMode(target: string, modes: string | undefined, args: string[]) {
		if (isChannel(target)) {
			return this.send(...(await this.channel(fold(target)).mode(this.actor(), target, modes, args)).lines);
		}
		if (fold(target) !== fold(this.me)) {
			const exists = await nickShard(this.env, target).lookup(target);
			return exists ? this.num("502", "Can't change mode for other users") : this.num("401", target, "No such nick/channel");
		}
		if (modes === undefined) return this.num("221", `+${this.umodeString()}`);
		await this.applyUserModes(modes, args);
	}

	private async applyUserModes(modes: string, args: string[]) {
		let sign = "+";
		let added = "";
		let removed = "";
		let argi = 0;
		let snomaskChanged = false;
		for (const ch of modes) {
			if (ch === "+" || ch === "-") {
				sign = ch;
				continue;
			}
			const adding = sign === "+";
			if (ch === "o") {
				if (adding) continue; // only via OPER
				if (this.operClass) {
					this.deoper();
					removed += "o";
				}
				continue;
			}
			if (ch === "s") {
				if (!this.operClass) {
					this.num("481", "Permission Denied - Only IRC operators may receive server notices");
					continue;
				}
				if (adding) {
					const mask = args[argi]?.match(/^[+-]/) ? args[argi++] : undefined;
					this.snomask = mask ? applySnomask(this.snomask || "", mask) : this.snomask || DEFAULT_SNOMASK;
					if (!this.umodes.has("s")) {
						this.umodes.add("s");
						added += "s";
					}
				} else if (this.umodes.delete("s")) removed += "s";
				snomaskChanged = true;
				continue;
			}
			const userOk = USER_SETTABLE.includes(ch);
			const operOk = OPER_SETTABLE.includes(ch) && !!this.operClass;
			if (!userOk && !operOk) {
				if (OPER_SETTABLE.includes(ch)) this.num("481", `Permission Denied - Mode ${ch} is for IRC operators only`);
				else if (!"xrSz".includes(ch)) this.num("501", "Unknown MODE flag");
				continue;
			}
			if (adding && !this.umodes.has(ch)) {
				this.umodes.add(ch);
				added += ch;
			} else if (!adding && this.umodes.has(ch)) {
				this.umodes.delete(ch);
				removed += ch;
			}
		}
		if (added || removed) {
			this.send(fmt(this.prefix, "MODE", this.me, (added ? `+${added}` : "") + (removed ? `-${removed}` : "")));
			void this.network.update(this.id, { umodes: this.umodeString(), snomask: this.umodes.has("s") ? this.snomask : "" }).catch(() => {});
			void this.syncMember({ unkickable: this.umodes.has("q"), hideOper: this.umodes.has("H"), bot: this.umodes.has("B") });
		}
		if (snomaskChanged && this.umodes.has("s")) {
			this.num("008", `+${this.snomask}`, "Server notice mask");
			void this.network.update(this.id, { snomask: this.snomask }).catch(() => {});
		}
	}

	// ── messaging ─────────────────────────────────────────────────────────────

	private async onMessage(command: "PRIVMSG" | "NOTICE" | "TAGMSG", targets: string | undefined, text: string | undefined, tags: Record<string, string>) {
		const notice = command === "NOTICE";
		if (!targets) return notice ? undefined : this.num("411", `No recipient given (${command})`);
		if (!text && command !== "TAGMSG") return notice ? undefined : this.num("412", "No text to send");
		this.lastMessageAt = Date.now();
		const list = [...new Set(targets.split(","))].slice(0, MAX_TARGETS);
		// Tags a client added (+name) are passed on, but only from clients that negotiated message-tags.
		const fromClient = this.caps.has("message-tags") ? clientTags(tags) : "";
		await Promise.all(list.map((t) => this.messageOne(command, t, text ?? "", fromClient)));
	}

	private async messageOne(command: "PRIVMSG" | "NOTICE" | "TAGMSG", target: string, text: string, fromClient: string) {
		const notice = command === "NOTICE";
		// Every copy of a message carries the same tags; each recipient's gateway keeps the ones its client negotiated.
		const tags = [`msgid=${crypto.randomUUID()}`, this.account ? `account=${this.account}` : "", this.umodes.has("B") ? "bot" : "", fromClient]
			.filter(Boolean)
			.join(";");
		const echo = (line: string | undefined) => line && this.caps.has("echo-message") && this.send(line);

		// $mask: network-wide notice (opers)
		if (target.startsWith("$")) {
			if (command === "TAGMSG") return;
			if (!this.priv("globops")) return;
			const n = await this.network.globalNotice(this.prefix, `[Network notice] ${clean(text)}`);
			return this.serverNoticeNow(`Message sent to ${n} users`);
		}
		// STATUSMSG: @#chan, %#chan, ...
		let minLevel: number = Level.none;
		let chan = target;
		if (RANK_PREFIXES.includes(target[0]) && isChannel(target.slice(1))) {
			minLevel = levelOfPrefix(target[0]);
			chan = target.slice(1);
		}
		if (isChannel(chan)) {
			const res = await this.channel(fold(chan)).message(this.actor(), command, chan, text, minLevel, tags);
			this.send(...res.lines);
			if (res.ok) echo(res.echo);
			return;
		}
		// Services: /msg NickServ ..., also NickServ@server
		const svcName = serviceName(target.split("@")[0]);
		if (svcName) {
			if (command === "PRIVMSG") await this.onService(svcName, text);
			return;
		}
		const sid = await nickShard(this.env, target).lookup(target);
		const sender: SenderInfo = { prefix: this.prefix, account: this.account, oper: !!this.operClass };
		const line =
			command === "TAGMSG"
				? onlyWith("message-tags", withTags(tags, fmt(this.prefix, command, target)))
				: withTags(tags, clip(fmt(this.prefix, command, target, clean(text))));
		const res: PrivateDelivery = sid
			? await this.session(sid).deliverPrivate(line, sender, command === "PRIVMSG", isCtcp(text))
			: { delivered: false };
		if (!res.delivered) {
			if (!notice) this.num("401", target, "No such nick/channel");
			return;
		}
		if (res.error) return this.send(res.error);
		if (res.away) this.num("301", target, res.away);
		echo(line);
	}

	// ── services ──────────────────────────────────────────────────────────────

	private async onService(service: string, text: string) {
		const [rawCmd = "HELP", ...args] = text.trim().split(/\s+/);
		const cmd = rawCmd.toUpperCase() || "HELP";
		if (service === "NickServ") return this.nickserv(cmd, args);
		if (service === "OperServ") return this.operserv(cmd, args);
		// ChanServ
		if (cmd === "HELP") return HELP.CHANSERV.forEach((l) => this.svc("ChanServ", l));
		const chan = args[0];
		if (!chan || !isChannel(chan)) return this.svc("ChanServ", `Syntax: ${cmd} <#channel> ...  ("/msg ChanServ HELP" for help)`);
		const lines = await this.channel(fold(chan)).chanservCommand(this.actor(), cmd, args);
		this.send(...lines);
	}

	private async nickserv(cmd: string, args: string[]) {
		const say = (t: string) => this.svc("NickServ", t);
		const nick = this.me;
		const acct = (name: string) => this.env.ACCOUNTS.getByName(fold(name));
		switch (cmd) {
			case "HELP":
				return HELP.NICKSERV.forEach(say);
			case "REGISTER": {
				const [password, email = ""] = args;
				if (!password) return say("Syntax: REGISTER <password> [email]");
				if (this.account) return say(`You are already logged in as ${this.account}.`);
				if (password.length < 5 || fold(password) === fold(nick)) return say("Please choose a stronger password (at least 5 characters, not your nick).");
				if (email && !validEmail(email)) return say(`${email} is not a valid email address.`);
				const res = await acct(nick).register(nick, password, email, this.requester);
				if (!res.ok) return say(res.error ?? "Registration failed.");
				say(`Nickname ${nick} registered. Remember your password: you need it to IDENTIFY.`);
				this.snotice("j", `Nick ${nick} registered by ${this.prefix}`);
				await this.login(nick, res.instance);
				if (!mailEnabled(this.env)) return;
				if (!email) return say("Tip: add an email with SET EMAIL <address> so you can reset your password if you forget it.");
				return this.mailCode(nick, "verify", (to) => [
					`A confirmation code has been sent to ${to}.`,
					"Type /msg NickServ CONFIRM <code> to confirm it. Until then you can't reset your password by email.",
				]);
			}
			case "SAREGISTER": {
				// A services administrator registers an account for someone else. No password rules: that's on the administrator.
				if (!hasPriv(this.operClass, "services")) return say("Access denied.");
				const [name, password] = args;
				if (!name || !password) return say("Syntax: SAREGISTER <account> <password>");
				if (!validNick(name) || RESERVED_NICKS.includes(fold(name))) return say(`${name} is not a valid account name.`);
				const res = await acct(name).register(name, password, "", this.requester);
				if (!res.ok) return say(res.error ?? "Registration failed.");
				this.snotice("j", `Account ${name} registered by services admin ${nick}`);
				return say(`Account ${name} registered.`);
			}
			case "CONFIRM": {
				if (!this.account) return say("You must be identified to use CONFIRM.");
				if (!args[0]) return say("Syntax: CONFIRM <code>  (the code from your email)");
				const res = await acct(this.account).confirm(this.accountId, args[0], this.requester);
				if (!res.ok) return res.gone ? this.loginGone() : say(res.error);
				this.snotice("j", `Email for ${this.account} confirmed by ${this.prefix}`);
				return say(`Your email address ${res.email} is confirmed.`);
			}
			case "RESEND": {
				if (!this.account) return say("You must be identified to use RESEND.");
				return this.mailCode(this.account, "verify", (to) => [`A new confirmation code has been sent to ${to}.`]);
			}
			case "RESETPASS": {
				const [target, code, newPassword] = args;
				if (!target || (code && !newPassword)) {
					return say("Syntax: RESETPASS <account>  then  RESETPASS <account> <code> <new password>");
				}
				if (!mailEnabled(this.env)) return say("Password reset by email is not available on this network. Ask a network operator.");
				if (!code) {
					if (!(await acct(target).exists())) return say(`${target} is not registered.`);
					this.snotice("o", `RESETPASS requested for ${target} by ${this.prefix}`);
					return this.mailCode(target, "reset", (to) => [
						`A password reset code has been sent to ${to}. It expires in 1 hour.`,
						`Then type: /msg NickServ RESETPASS ${target} <code> <new password>`,
					]);
				}
				if (newPassword.length < 5 || fold(newPassword) === fold(target)) return say("Please choose a stronger password (at least 5 characters, not your nick).");
				const res = await acct(target).resetPassword(code, newPassword, this.requester);
				if (!res.ok) {
					this.snotice("o", `Failed RESETPASS for ${target} by ${this.prefix}`);
					return say(res.error);
				}
				this.snotice("o", `Password for ${res.name} reset by ${this.prefix}`);
				say(`Your password has been reset. You are now identified as ${res.name}.`);
				if (!this.account || fold(this.account) !== fold(res.name) || this.accountId !== res.instance) await this.login(res.name, res.instance);
				return;
			}
			case "IDENTIFY":
			case "ID":
			case "LOGIN": {
				const [account, password] = args.length >= 2 ? args : [nick, args[0]];
				if (!password) return say("Syntax: IDENTIFY [account] <password>");
				if (this.account && fold(this.account) === fold(account) && (await acct(account).holds(this.accountId))) {
					return say(`You are already identified as ${this.account}.`);
				}
				const res = await acct(account).verify(password, this.requester);
				if (!res.ok || !res.name) {
					this.snotice("o", `Failed IDENTIFY for ${account} by ${this.prefix}`);
					return say(res.error ?? "Invalid password.");
				}
				await this.login(res.name, res.instance);
				return say(`Password accepted - you are now recognized as ${res.name}.`);
			}
			case "LOGOUT":
				if (!this.account) return say("You are not logged in.");
				await this.logout();
				return say("You have been logged out.");
			case "INFO": {
				const target = args[0] ?? nick;
				const info = await acct(target).info();
				if (!info) return say(`${target} is not registered.`);
				const isSelf = !!this.account && fold(this.account) === fold(info.name);
				const sid = await nickShard(this.env, info.name).lookup(info.name);
				const online = sid ? await this.session(sid).whois().catch(() => null) : null;
				say(`${info.name} is ${online?.account && fold(online.account) === fold(info.name) ? "online and identified" : "registered"}`);
				say(`  Registered: ${new Date(info.registeredAt).toUTCString()}`);
				say(`   Last seen: ${new Date(info.lastSeenAt).toUTCString()}`);
				if (isSelf || hasPriv(this.operClass, "services")) {
					if (info.email) say(`       Email: ${info.email}${info.emailVerified || !mailEnabled(this.env) ? "" : " (unconfirmed)"}`);
					if (info.pendingEmail) say(`   New email: ${info.pendingEmail} (waiting for CONFIRM)`);
				}
				const grant = await this.network.operGrantFor(info.name);
				if (grant && grant.accountId === info.instance) say(`  Oper class: ${grant.class}`);
				return;
			}
			case "GHOST":
			case "RECOVER":
			case "RELEASE": {
				const [target, password] = args;
				if (!target) return say(`Syntax: ${cmd} <nick> [password]`);
				// Being logged in to the name only counts if it's still the same registration of it.
				const owns = !!this.account && fold(this.account) === fold(target) && (await acct(target).holds(this.accountId));
				if (!owns) {
					const res = password ? await acct(target).verify(password, this.requester) : { ok: false };
					if (!res.ok) return say("Access denied.");
				}
				const sid = await nickShard(this.env, target).lookup(target);
				if (!sid || sid === this.id) return say(`${target} is not in use.`);
				await this.session(sid).kill(`GHOST command used by ${nick}`, "NickServ").catch(() => {});
				say(`${target} has been ghosted.`);
				if (cmd === "RECOVER") await this.changeNick(target);
				return;
			}
			case "SET": {
				if (!this.account) return say("You must be identified to use SET.");
				const option = (args[0] ?? "").toUpperCase();
				if (option === "PASSWORD" && args[1]) {
					if (args[1].length < 5 || fold(args[1]) === fold(this.account)) return say("Please choose a stronger password (at least 5 characters, not your nick).");
					const res = await acct(this.account).setPassword(this.accountId, args[1]);
					return res.ok ? say("Password changed.") : this.loginGone();
				}
				if (option === "EMAIL" && args[1]) {
					const email = args[1].toUpperCase() === "NONE" ? "" : args[1];
					if (email && !validEmail(email)) return say(`${email} is not a valid email address.`);
					const res = await acct(this.account).setEmail(this.accountId, email);
					if (!res.ok) return this.loginGone();
					if (!email) return say("Your email address has been removed. You won't be able to reset your password by email.");
					if (!mailEnabled(this.env)) return say(`Email changed to ${email}.`);
					return this.mailCode(this.account, "verify", (to) => [
						res.pending
							? `A confirmation code has been sent to ${to}. Your current address stays in use until you CONFIRM the new one.`
							: `A confirmation code has been sent to ${to}. Type /msg NickServ CONFIRM <code> to confirm it.`,
					]);
				}
				return say("Syntax: SET PASSWORD <new> | SET EMAIL <address|NONE>");
			}
			case "DROP": {
				const servicesAdmin = hasPriv(this.operClass, "services");
				if (servicesAdmin && args[0] && !args[1] && fold(args[0]) !== fold(this.account ?? "")) {
					const res = await acct(args[0]).drop();
					if (!res.ok) return say(`${args[0]} is not registered.`);
					await this.endAccount(args[0], res.instance);
					this.snotice("j", `Nick ${args[0]} dropped by services admin ${nick}`);
					return say(`${args[0]} has been dropped.`);
				}
				if (!this.account) return say("You must be identified to drop your nick.");
				const dropped = this.account;
				const check = await acct(dropped).verify(args[0] ?? "", this.requester);
				if (!check.ok) return say("Syntax: DROP <password>  (password incorrect)");
				const res = await acct(dropped).drop(this.accountId ?? "");
				if (!res.ok) return this.loginGone();
				await this.logout();
				await this.endAccount(dropped, res.instance);
				this.snotice("j", `Nick ${dropped} dropped by ${this.prefix}`);
				return say(`${dropped} has been dropped.`);
			}
			default:
				return say(`Unknown command ${cmd}. "/msg NickServ HELP" for help.`);
		}
	}

	/** Ask an account to email one of its codes, with a per-connection cap, and report the outcome. */
	private async mailCode(account: string, purpose: "verify" | "reset", done: (to: string) => string[]) {
		const say = (t: string) => this.svc("NickServ", t);
		if (this.mailSends >= MAX_MAIL_PER_SESSION) return say("You have requested too many emails from this connection.");
		this.mailSends++;
		const mine = !!this.account && fold(this.account) === fold(account);
		const res: MailResult = await this.env.ACCOUNTS.getByName(fold(account)).sendCode(purpose, this.prefix, {
			requester: this.requester,
			instance: mine ? this.accountId : undefined,
		});
		if (!res.ok) return res.gone ? this.loginGone() : say(`No email was sent: ${res.error}`);
		// The account owner sees their own address; anyone else only a masked one.
		done(res.own ? res.to : res.masked).forEach(say);
	}

	private async operserv(cmd: string, args: string[]) {
		const say = (t: string) => this.svc("OperServ", t);
		if (!this.operClass) return say("Access denied. OperServ is for IRC operators.");
		switch (cmd) {
			case "HELP":
				return HELP.OPERSERV.forEach(say);
			case "CERT": {
				const certs = this.env.CERTS.getByName("global");
				const sub = (args[0] ?? "STATUS").toUpperCase();
				if (sub === "RENEW") {
					if (!hasPriv(this.operClass, "operserv")) return say("Access denied. Only network administrators may renew the certificate.");
					say("Requesting a certificate. This usually takes under a minute...");
					this.snotice("s", `${this.nick} requested a TLS certificate renewal`);
					return say(await certs.maintain(true));
				}
				if (sub !== "STATUS") return say("Syntax: CERT [STATUS|RENEW]");
				const s = await certs.status();
				say(`TLS certificate for ${s.hostname}:`);
				if (s.notAfter) {
					say(`  Valid ${new Date(s.notBefore!).toUTCString()} until ${new Date(s.notAfter).toUTCString()}`);
					say(`  Issued ${new Date(s.issuedAt!).toUTCString()}; renews after ${new Date(s.renewAt!).toUTCString()}`);
				} else say("  No certificate yet. TLS connections are refused until one is issued.");
				if (s.running) say("  A request is running now.");
				if (s.lastError) say(`  Last error: ${s.lastError}`);
				for (const l of s.log) say(`  ${l}`);
				return;
			}
			case "OPER": {
				const sub = (args[0] ?? "LIST").toUpperCase();
				if (sub === "LIST") {
					const grants = await this.network.operList();
					say(`Oper grants (${grants.length}):`);
					for (const g of grants) say(`  ${g.account.padEnd(16)} ${g.class.padEnd(15)} added by ${g.addedBy} on ${new Date(g.addedAt).toUTCString()}`);
					return;
				}
				if (!hasPriv(this.operClass, "operserv")) return say("Access denied. Only network administrators may change oper grants.");
				const [, account, operClass] = args;
				if (sub === "ADD") {
					if (!account || !operClass) return say(`Syntax: OPER ADD <account> <${Object.keys(OPER_CLASSES).join("|")}>`);
					// The grant is for this registration of the name: it ends if the account is dropped.
					const info = await this.env.ACCOUNTS.getByName(fold(account)).info();
					if (!info) return say(`${account} is not a registered account.`);
					if (!(await this.network.operGrant(info.name, info.instance, operClass.toLowerCase(), this.operName ?? this.me)))
						return say(`Unknown class ${operClass}. Classes: ${Object.keys(OPER_CLASSES).join(", ")}`);
					this.snotice("s", `${this.nick} granted ${operClass} to account ${account}`);
					return say(`${account} may now /OPER ${account} <their NickServ password> as ${operClass}.`);
				}
				if (sub === "DEL") {
					if (!account) return say("Syntax: OPER DEL <account>");
					const res = await this.network.operRevoke(account);
					if (!res.removed) return say(`${account} has no oper grant.`);
					this.snotice("s", `${this.nick} revoked oper from account ${account}`);
					say(`Oper grant for ${account} removed.`);
					if (res.deopered) say(`${res.deopered} connection${res.deopered === 1 ? " that was" : "s that were"} using it ${res.deopered === 1 ? "is" : "are"} no longer an operator.`);
					return;
				}
				return say("Syntax: OPER ADD|DEL|LIST");
			}
			case "GLOBAL": {
				if (!hasPriv(this.operClass, "services")) return say("Access denied.");
				const text = args.join(" ");
				if (!text) return say("Syntax: GLOBAL <message>");
				const n = await this.network.globalNotice(`Global!services@${this.server}`, `[${this.nick}] ${clean(text)}`);
				return say(`Global notice sent to ${n} users.`);
			}
			case "STATS": {
				const l = await this.network.lusers();
				const d = await this.env.DIRECTORY.getByName("global").stats();
				say(`Users online: ${l.users} (max ${l.max}), invisible ${l.invisible}, opers ${l.opers}`);
				say(`Channels: ${d.channels}`);
				say(`Network up since ${new Date(l.bootAt).toUTCString()}`);
				return;
			}
			default:
				return say(`Unknown command ${cmd}. "/msg OperServ HELP" for help.`);
		}
	}

	// ── operators ─────────────────────────────────────────────────────────────

	private async onOper(name: string, password: string) {
		if (this.operClass) return this.num("381", "You are already an IRC Operator");
		let operClass: string | undefined;
		const block = operBlocks(this.env).find((b) => fold(b.name) === fold(name));
		if (block) {
			const maskOk = !block.mask || matchMask(block.mask, `${this.user}@${this.host}`) || matchMask(block.mask, `${this.user}@${this.realIp}`);
			if (!maskOk) {
				this.snotice("o", `Failed OPER attempt by ${this.prefix} [${name}] (host mismatch)`);
				return this.num("491", "No O-lines for your host");
			}
			if (safeEqual(password, block.password)) operClass = block.class;
		} else {
			// Accounts granted oper via OperServ authenticate with their NickServ password.
			const granted = await this.network.operGrantFor(name);
			if (!granted) {
				this.snotice("o", `Failed OPER attempt by ${this.prefix} [${name}] (unknown oper)`);
				return this.num("491", "No O-lines for your host");
			}
			// The password must be that of the registration the grant was given to, not just of the name.
			const res = await this.env.ACCOUNTS.getByName(fold(name)).verify(password, this.requester);
			if (res.ok && res.instance === granted.accountId) operClass = granted.class;
		}
		if (!operClass || !OPER_CLASSES[operClass]) {
			this.snotice("o", `Failed OPER attempt by ${this.prefix} [${name}] (password incorrect)`);
			return this.num("464", "Password Incorrect");
		}
		this.operClass = operClass;
		this.operName = name;
		this.toGateway({ o: 1 }); // opers are exempt from flood control
		this.snomask = DEFAULT_SNOMASK;
		const added = ["o", "s", "w"].filter((m) => !this.umodes.has(m));
		for (const m of added) this.umodes.add(m);
		this.send(fmt(this.prefix, "MODE", this.me, `+${added.join("")}`));
		this.num("008", `+${this.snomask}`, "Server notice mask");
		this.num("381", `You are now ${OPER_CLASSES[operClass].title} (${operClass})`);
		void this.syncMember({ operClass });
		// Awaited: the network must know this is an operator before the notice goes out, and the new operator gets it too.
		await this.network.update(this.id, { operClass, umodes: this.umodeString(), snomask: this.snomask }).catch(() => {});
		await this.network.snotice("o", `${this.nick} (${this.user}@${this.host}) [${name}] is now an operator of class ${operClass}`).catch(() => {});
	}

	private deoper() {
		for (const m of "osqHWI") this.umodes.delete(m);
		this.snotice("o", `${this.nick} is no longer an IRC operator`);
		this.operClass = undefined;
		this.operName = undefined;
		this.toGateway({ o: 0 });
		void this.syncMember({ operClass: "", unkickable: false, hideOper: false });
		void this.network.update(this.id, { operClass: "", umodes: this.umodeString(), snomask: "" }).catch(() => {});
	}

	private async onKill(target: string, reason: string) {
		if (serviceName(target)) return this.num("483", "You can't kill a service!");
		const sid = await nickShard(this.env, target).lookup(target);
		if (!sid) return this.num("401", target, "No such nick/channel");
		const why = clean(reason) || "No reason";
		this.snotice("k", `Received KILL message for ${target} from ${this.nick} (${why})`);
		await this.session(sid).kill(why, this.me);
	}

	private async onForce(op: "join" | "part" | "nick" | "host" | "ident" | "name", label: string, target: string, args: string[]) {
		const sid = await nickShard(this.env, target).lookup(target);
		if (!sid) return this.num("401", target, "No such nick/channel");
		const err = await this.session(sid).force(op, args, this.me);
		if (err) return this.serverNoticeNow(`${label} failed: ${err}`);
		this.snotice(op === "host" || op === "ident" || op === "name" ? "s" : "e", `${this.nick} used ${label} on ${target} (${args.join(" ")})`);
		this.serverNoticeNow(`${label} ${target} ${args.join(" ")} done`);
	}

	private async onXline(command: string, p: string[]) {
		const type: Xline["type"] =
			command === "ZLINE" || command === "GZLINE" ? "Z" : command === "SHUN" ? "S" : command === "QLINE" ? "Q" : command === "KLINE" ? "K" : "G";
		const label = type === "S" ? "Shun" : `${type}-Line`;
		if (!p.length) return this.onStats(type);
		let raw = p[0];
		const removing = raw.startsWith("-");
		if (raw.startsWith("-") || raw.startsWith("+")) raw = raw.slice(1);

		// A nick resolves to that user's host (or IP for Z-lines).
		let mask = raw;
		if (type !== "Q" && !raw.includes("@") && !raw.includes("*") && !raw.includes(".") && !raw.includes(":")) {
			const w = await this.lookupWhois(raw);
			if (!w) return this.num("401", raw, "No such nick/channel");
			mask = type === "Z" ? w.realHost : `*@${w.host}`;
		} else if (type === "Z") {
			mask = raw.includes("@") ? raw.split("@")[1] : raw;
		} else if (type !== "Q" && !raw.includes("@")) {
			mask = `*@${raw}`;
		}

		if (removing) {
			const ok = await this.network.delXline(type, mask);
			if (!ok) return this.serverNoticeNow(`No such ${label} ${mask}`);
			this.snotice("G", `${this.nick} removed ${label} ${mask}`);
			return this.serverNoticeNow(`${label} ${mask} removed`);
		}
		if (/^[*?@.!]*$/.test(mask.replace(/^\*@/, ""))) return this.serverNoticeNow(`Mask ${mask} is too broad`);

		let rest = p.slice(1);
		let seconds = 0;
		if (rest.length > 1 && parseDuration(rest[0]) !== null) {
			seconds = parseDuration(rest[0])!;
			rest = rest.slice(1);
		}
		const reason = clean(rest.join(" ")) || "No reason";
		const now = Date.now();
		const { replaced, affected } = await this.network.addXline({
			type, mask, reason, setBy: `${this.nick}!${this.user}@${this.host}`, setAt: now, expiresAt: seconds ? now + seconds * 1000 : 0,
		});
		const expiry = seconds ? `expiring in ${formatDuration(seconds)}` : "permanent";
		this.snotice("G", `${this.nick} ${replaced ? "updated" : "added"} ${label} for ${mask} (${expiry}): ${reason}${affected ? ` [${affected} affected]` : ""}`);
		this.serverNoticeNow(`${label} for ${mask} ${replaced ? "updated" : "added"} (${expiry})${affected ? `, ${affected} user(s) affected` : ""}`);
	}

	private async onStats(letter: string | undefined) {
		const l = letter ?? "?";
		const code = l.toUpperCase();
		if ("GKZSQ".includes(code) && l.length === 1) {
			if (!this.priv("tkl")) return;
			for (const x of await this.network.listXlines(code)) {
				const expires = x.expiresAt ? String(Math.floor((x.expiresAt - Date.now()) / 1000)) : "0";
				this.num("223", x.type, x.mask, expires, String(Math.floor(x.setAt / 1000)), x.setBy, x.reason);
			}
		} else if (code === "O") {
			if (!this.priv("see")) return;
			for (const b of operBlocks(this.env)) this.num("243", "O", b.mask ?? "*", "*", b.name, b.class);
			for (const g of await this.network.operList()) this.num("243", "O", "account", "*", g.account, g.class);
		} else if (code === "U") {
			const l2 = await this.network.lusers();
			const up = Math.floor((Date.now() - l2.bootAt) / 1000);
			this.num("242", `Server Up ${Math.floor(up / 86400)} days, ${new Date((up % 86400) * 1000).toISOString().slice(11, 19)}`);
			this.num("250", `Highest connection count: ${l2.max}`);
		} else {
			for (const line of HELP.STATS) this.serverNoticeNow(line);
		}
		this.num("219", l, "End of /STATS report");
	}

	// ── queries ───────────────────────────────────────────────────────────────

	/** WHO, and WHOX when the second parameter is `%fields[,token]` (https://ircv3.net/specs/extensions/whox). */
	private async onWho(mask: string | undefined, options: string | undefined) {
		if (!mask) return this.num("315", "*", "End of /WHO list.");
		const whox = parseWhox(options);
		if (isChannel(mask)) return this.send(...(await this.channel(fold(mask)).who(this.actor(), mask, whox)));
		const see = hasPriv(this.operClass, "see");
		const flags = (u: { away?: string; umodes: string; operClass?: string }) =>
			(u.away ? "G" : "H") + (u.umodes.includes("B") ? "B" : "") + (u.operClass && (see || !u.umodes.includes("H")) ? "*" : "");
		const rows = new Map<string, WhoRow>();
		const add = (r: WhoRow) => rows.has(fold(r.nick)) || rows.set(fold(r.nick), r);
		if (!/[*?]/.test(mask)) {
			const info = await this.lookupWhois(mask);
			if (info) add({ channel: "*", user: info.user, host: info.host, nick: info.nick, flags: flags(info), account: info.account, realname: info.realname });
		} else if (mask.length <= MAX_WHO_MASK) {
			// A mask search scans everyone online inside the one network object, so what it's asked to match is kept short.
			// It leaves out invisible (+i) users, except the ones in a channel with the requester, which the channels report.
			const me = { nick: this.me, user: this.user ?? "", host: this.host, realname: this.realname, away: this.away, umodes: this.umodeString(), operClass: this.operClass };
			if (whoMatches(mask, me)) add({ channel: "*", user: me.user, host: me.host, nick: me.nick, flags: flags(me), account: this.account, realname: me.realname });
			const actor = this.actor();
			const mine = [...this.channels.keys()].slice(0, MAX_NAMES_TARGETS); // each is a call to that channel
			const shared = await Promise.all(mine.map((c) => this.channel(c).whoMatch(actor, mask).catch(() => [])));
			shared.flat().forEach(add);
			for (const u of await this.network.findOnline(mask, see)) {
				add({ channel: "*", user: u.user, host: u.host, nick: u.nick, flags: flags(u), account: u.account, realname: u.realname });
			}
		}
		for (const r of rows.values()) this.send(whoLine(this.server, this.me, r, whox));
		this.num("315", mask, "End of /WHO list.");
	}

	private async onWhois(target: string) {
		const svc = serviceName(target);
		if (svc) {
			this.num("311", svc, "services", this.server, "*", `${svc.replace("Serv", "")} Services`);
			this.num("312", svc, this.server, "Network services");
			this.num("313", svc, "is a Network Service");
			return this.num("318", svc, "End of /WHOIS list.");
		}
		const info = await this.lookupWhois(target, true);
		if (!info) {
			this.num("401", target, "No such nick/channel");
			return this.num("318", target, "End of /WHOIS list.");
		}
		const self = info.sessionId === this.id;
		const see = hasPriv(this.operClass, "see");
		const n = info.nick;
		this.num("311", n, info.user, info.host, "*", info.realname);
		if (self || see) {
			this.num("379", n, `is using modes +${info.umodes}`);
			this.num("378", n, `is connecting from *@${info.realHost} ${info.realHost}`);
		}
		if (info.umodes.includes("r")) this.num("307", n, "is identified for this nick");
		const showChannels = self || see || !info.umodes.includes("p");
		const chans = showChannels
			? info.channels.filter((c) => self || see || !c.secret || this.channels.has(fold(c.name))).map((c) => c.prefix + c.name)
			: [];
		if (chans.length) this.num("319", n, chans.join(" "));
		this.num("312", n, this.server, this.env.SERVER_INFO);
		if (info.operClass && (!info.umodes.includes("H") || see || self))
			this.num("313", n, `is ${OPER_CLASSES[info.operClass]?.title ?? "an IRC Operator"}`);
		if (info.umodes.includes("B")) this.num("335", n, `is a *Bot* on ${this.env.NETWORK_NAME}`);
		if (info.away) this.num("301", n, info.away);
		if (info.account) this.num("330", n, info.account, "is logged in as");
		if (info.secure) this.num("671", n, self || see ? `is using a Secure Connection [${info.secure}]` : "is using a Secure Connection");
		if (!info.umodes.includes("I") || see || self)
			this.num("317", n, String(info.idleSeconds), String(Math.floor(info.signonAt / 1000)), "seconds idle, signon time");
		this.num("318", n, "End of /WHOIS list.");
	}

	private async lookupWhois(nick: string, asRequester = false): Promise<WhoisInfo | null> {
		if (this.nick && fold(nick) === fold(this.nick)) return this.whois();
		const sid = await nickShard(this.env, nick).lookup(nick);
		if (!sid) return null;
		const requester = asRequester ? { prefix: this.prefix, oper: !!this.operClass } : undefined;
		return this.session(sid).whois(requester).catch(() => null);
	}

	private async onWhowas(nick: string, count: string | undefined) {
		const wanted = Number(count);
		const entries = await nickShard(this.env, nick).whowas(nick, wanted > 0 ? Math.min(wanted, 10) : 10);
		if (!entries.length) this.num("406", nick, "There was no such nickname");
		for (const e of entries) {
			this.num("314", e.nick, e.user, e.host, "*", e.realname);
			this.num("312", e.nick, this.server, new Date(e.at * 1000).toUTCString());
		}
		this.num("369", nick, "End of WHOWAS");
	}

	private async onUserhost(nicks: string[]) {
		const replies = await Promise.all(
			nicks.map(async (n) => {
				const w = await this.lookupWhois(n);
				if (!w) return null;
				const oper = w.operClass && !w.umodes.includes("H") ? "*" : "";
				return `${w.nick}${oper}=${w.away ? "-" : "+"}${w.user}@${w.host}`;
			}),
		);
		this.num("302", replies.filter(Boolean).join(" "));
	}

	private async onIson(nicks: string[]) {
		const online = await Promise.all(
			nicks.slice(0, 32).map(async (n) => {
				if (serviceName(n)) return n;
				const sid = await nickShard(this.env, n).lookup(n);
				return sid && (await this.session(sid).holdsNick(fold(n), true).catch(() => false)) ? n : null;
			}),
		);
		this.num("303", online.filter(Boolean).join(" "));
	}

	private async onWatch(items: string[]) {
		if (!items.length) items = ["l"];
		for (const item of items) {
			const op = item[0];
			const nick = item.slice(1);
			if (op === "+" && nick) {
				if (this.watching.size >= MAX_WATCH) {
					this.num("512", `Maximum size for WATCH-list is ${MAX_WATCH} entries`);
					continue;
				}
				this.watching.add(nick);
				const p = await nickShard(this.env, nick).watch(nick, this.id, "watch", true);
				if (p) this.num("604", p.nick, p.user, p.host, String(p.signonAt), "is online");
				else this.num("605", nick, "*", "*", "0", "is offline");
			} else if (op === "-" && nick) {
				this.watching.delete(nick);
				await nickShard(this.env, nick).watch(nick, this.id, "watch", false);
				this.num("602", nick, "*", "*", "0", "stopped watching");
			} else if (item.toUpperCase() === "C") {
				await Promise.all([...this.watching].map((n) => nickShard(this.env, n).watch(n, this.id, "watch", false)));
				this.watching.clear();
			} else if (item.toUpperCase() === "S") {
				this.num("603", `You have ${this.watching.size} and are on 0 WATCH entries`);
				this.num("606", [...this.watching].join(" "));
				this.num("607", "End of WATCH S");
			} else if (item.toUpperCase() === "L") {
				for (const n of this.watching) {
					const p = await nickShard(this.env, n).presence(n);
					if (p) this.num("604", p.nick, p.user, p.host, String(p.signonAt), "is online");
					else if (item === "L") this.num("605", n, "*", "*", "0", "is offline");
				}
				this.num("607", `End of WATCH ${item}`);
			}
		}
	}

	private async onMonitor(op: string, targets: string | undefined) {
		const list = (targets ?? "").split(",").filter(Boolean);
		const presence = async (nicks: string[]) => {
			const online: string[] = [];
			const offline: string[] = [];
			for (const n of nicks) {
				const p = await nickShard(this.env, n).presence(n);
				if (p) online.push(`${p.nick}!${p.user}@${p.host}`);
				else offline.push(n);
			}
			if (online.length) this.num("730", online.join(","));
			if (offline.length) this.num("731", offline.join(","));
		};
		switch (op.toUpperCase()) {
			case "+": {
				const added: string[] = [];
				for (const n of list) {
					if (this.monitoring.size >= MAX_WATCH) {
						this.num("734", String(MAX_WATCH), list.slice(list.indexOf(n)).join(","), "Monitor list is full.");
						break;
					}
					if (!validNick(n)) continue;
					this.monitoring.add(n);
					await nickShard(this.env, n).watch(n, this.id, "monitor", true);
					added.push(n);
				}
				return presence(added);
			}
			case "-":
				for (const n of list) {
					this.monitoring.delete(n);
					await nickShard(this.env, n).watch(n, this.id, "monitor", false);
				}
				return;
			case "C":
				await Promise.all([...this.monitoring].map((n) => nickShard(this.env, n).watch(n, this.id, "monitor", false)));
				this.monitoring.clear();
				return;
			case "L":
				if (this.monitoring.size) this.num("732", [...this.monitoring].join(","));
				return this.num("733", "End of MONITOR list");
			case "S":
				return presence([...this.monitoring]);
		}
	}

	private onSilence(arg: string | undefined) {
		if (!arg) {
			for (const m of this.silence) this.num("271", this.me, m);
			return this.num("272", "End of Silence List");
		}
		const removing = arg.startsWith("-");
		const mask = normalizeMask(arg.replace(/^[+-]/, ""));
		if (removing) {
			const before = this.silence.length;
			this.silence = this.silence.filter((m) => fold(m) !== fold(mask));
			if (before !== this.silence.length) this.send(fmt(this.prefix, "SILENCE", `-${mask}`));
			return;
		}
		if (this.silence.length >= MAX_SILENCE) return this.num("511", mask, "Your silence list is full");
		if (!this.silence.some((m) => fold(m) === fold(mask))) {
			this.silence.push(mask);
			this.send(fmt(this.prefix, "SILENCE", `+${mask}`));
		}
	}

	// ── helpers ───────────────────────────────────────────────────────────────

	private actor(): Actor {
		return {
			sessionId: this.id,
			nick: this.me,
			user: this.user ?? "~user",
			host: this.host,
			realname: this.realname,
			account: this.account,
			accountId: this.accountId,
			operClass: this.operClass,
			away: this.away,
			unkickable: this.umodes.has("q"),
			hideOper: this.umodes.has("H"),
			bot: this.umodes.has("B"),
			multiPrefix: this.caps.has("multi-prefix"),
			userhostInNames: this.caps.has("userhost-in-names"),
		};
	}

	/**
	 * Push member-visible changes (account, away, oper, host) to every joined channel.
	 * With `line` (AWAY, ACCOUNT, CHGHOST, SETNAME), everyone who shares a channel with this
	 * user, or has the nick on their MONITOR list, is shown it once.
	 */
	private async syncMember(patch: Partial<MemberInfo>, line?: string) {
		const chans = [...this.channels.keys()];
		if (!line) {
			for (const c of chans) this.channel(c).updateMember(this.id, patch).catch(() => {});
			return;
		}
		const event = crypto.randomUUID();
		const peers = new Set<string>();
		const results = await Promise.allSettled(chans.map((c) => this.channel(c).updateMember(this.id, patch, line, event)));
		for (const r of results) if (r.status === "fulfilled") r.value.peers.forEach((p) => peers.add(p));
		await Promise.allSettled([
			...[...peers].map((p) => this.session(p).deliver([line], false, event)),
			nickShard(this.env, this.me).tellMonitors(this.me, onlyWith("extended-monitor", line), event),
		]);
	}

	private umodeString() {
		const order = "BDHIRSTWdiopqrswxz";
		return [...order].filter((m) => this.umodes.has(m)).join("");
	}

	private channel(folded: string) {
		return this.env.CHANNELS.getByName(folded);
	}

	private session(id: string) {
		let stub = this.stubs.get(id);
		if (!stub) {
			stub = this.env.SESSIONS.get(this.env.SESSIONS.idFromString(id));
			this.stubs.set(id, stub);
		}
		return stub;
	}
}

function chunk<T>(items: T[], size: number): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
	return out;
}

function serviceName(target: string): string | undefined {
	const f = fold(target);
	return ["NickServ", "ChanServ", "OperServ"].find((s) => fold(s) === f);
}

function rankSymbol(ranks: string | undefined): string {
	if (!ranks) return "";
	for (const [m, p] of [["q", "~"], ["a", "&"], ["o", "@"], ["h", "%"], ["v", "+"]]) if (ranks.includes(m)) return p;
	return "";
}

function applySnomask(current: string, change: string): string {
	let sign = "+";
	let out = current;
	for (const ch of change) {
		if (ch === "+" || ch === "-") sign = ch;
		else if (ch in SNOMASK_HELP) out = sign === "+" ? (out.includes(ch) ? out : out + ch) : out.replace(ch, "");
	}
	return out;
}

/**
 * Operator logins from the OPERS secret. Accepts JSON
 * ([{"name":"admin","password":"...","class":"netadmin","mask":"*@*"}])
 * or one "name:password:class[:mask]" per line.
 */
function operBlocks(env: Env): OperBlock[] {
	const raw = (env as unknown as { OPERS?: string }).OPERS?.trim() || (env.LOCAL_DEV ? DEV_OPERS : "");
	if (!raw) return [];
	try {
		const parsed = JSON.parse(raw);
		if (Array.isArray(parsed)) return parsed.filter((b) => b?.name && b?.password && b?.class in OPER_CLASSES);
	} catch {
		// not JSON
	}
	return raw
		.split(/[\n,]/)
		.map((l) => l.trim().split(":"))
		.filter(([name, password, cls]) => name && password && cls in OPER_CLASSES)
		.map(([name, password, cls, mask]) => ({ name, password, class: cls, mask }));
}

function stripPort(addr: string): string {
	if (addr.startsWith("[")) return addr.slice(1, addr.indexOf("]")); // [v6]:port
	if (addr.split(":").length === 2) return addr.split(":")[0]; // v4:port
	return addr;
}

/**
 * Hide client IPs behind a stable hostname that only the server can compute:
 * an HMAC of the address under the CLOAK_KEY secret. (A plain hash of the
 * address can be undone by hashing every IPv4 address and comparing, and
 * every user sees their own address and cloak, so the key has to be long and random.)
 */
async function cloak(ip: string, secret: string | undefined): Promise<string> {
	if (typeof secret !== "string" || secret.length < MIN_CLOAK_KEY) {
		throw new Error(`the CLOAK_KEY secret is not set, or is shorter than ${MIN_CLOAK_KEY} characters`);
	}
	const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(ip));
	const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
	return `${hex.slice(0, 8)}.${hex.slice(8, 16)}.edge`;
}

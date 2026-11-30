import { DurableObject } from "cloudflare:workers";
import {
	ACCESS_LEVELS,
	type AccessName,
	accessName,
	autoRanks,
	CHANMODE_FLAGS,
	CHANMODE_LISTS,
	hasPriv,
	Level,
	levelOfMode,
	levelToSet,
	OPER_ONLY_CHANMODES,
	RANK_MODES,
	RANKS,
	rankLevel,
	rankPrefix,
	SERVER_CHANMODES,
} from "./modes.ts";
import {
	chunkWords,
	clean,
	clip,
	fmt,
	fold,
	hasFormatting,
	isCtcp,
	MAX_LIST_ENTRIES,
	MAX_MODES,
	matchMask,
	normalizeMask,
	onlyWith,
	onlyWithout,
	stripFormatting,
	TOPICLEN,
	whoLine,
	whoMatches,
	withTags,
} from "./protocol.ts";
import { CHANNEL_LEFT, KEEPALIVE } from "./gateway.ts";
import type { IrcSession } from "./session.ts";
import { type Actor, type MemberInfo, type PeersResult, type Reply, type WhoRow, type Whox, prefixOf } from "./types.ts";
import { nickShard } from "./registry.ts";

interface Member extends MemberInfo {
	/** Subset of "qaohv". */
	ranks: string;
}

interface Meta {
	name: string;
	createdAt: number;
	topic: string;
	topicBy: string;
	topicAt: number;
	/** Flag modes (CHANMODES type D), sorted. */
	flags: string;
	key: string;
	limit: number;
	// ChanServ registration
	founder: string;
	/**
	 * Which registration of the founder's account name holds the channel (see
	 * Account). "" on a channel registered before ids existed (see bindLegacy).
	 */
	founderId: string;
	registeredAt: number;
	desc: string;
	mlockOn: string;
	mlockOff: string;
	keeptopic: boolean;
	entrymsg: string;
}

const DEFAULT_META: Meta = {
	name: "",
	createdAt: 0,
	topic: "",
	topicBy: "",
	topicAt: 0,
	flags: "nt",
	key: "",
	limit: 0,
	founder: "",
	founderId: "",
	registeredAt: 0,
	desc: "",
	mlockOn: "",
	mlockOff: "",
	keeptopic: true,
	entrymsg: "",
};

type ListType = "b" | "e" | "I";
interface ListEntry {
	mask: string;
	setBy: string;
	setAt: number;
}

interface ModeOptions {
	/** Source prefix for the MODE line; defaults to the actor. */
	source?: string;
	/** Skip permission checks (ChanServ, SAMODE). */
	asServer?: boolean;
	/** Casefolded nicks among the arguments that nobody is using. */
	noSuchNick?: string[];
}

/** Stored as the id of a founder whose account no longer exists: it matches nobody. */
const NO_ACCOUNT = "-";

/** A channel with more members than this tells the directory (LIST) about its changes at most every DIRECTORY_COALESCE_MS. */
const SMALL_CHANNEL = 10;
const DIRECTORY_COALESCE_MS = 2000;
/** Batching window for deliveries in a busy channel. */
const COALESCE_MS = 50;
/**
 * The most member WebSockets one channel holds (see fetch). Members past
 * this are reached through their sessions. Cloudflare's own ceiling is higher;
 * this leaves room and hasn't been load-tested.
 */
const MAX_SOCKETS = 16_000;

const LIST_NUMERICS: Record<ListType, { item: string; end: string; endText: string }> = {
	b: { item: "367", end: "368", endText: "End of channel ban list" },
	e: { item: "348", end: "349", endText: "End of channel exception list" },
	I: { item: "346", end: "347", endText: "End of channel invite list" },
};

/**
 * One Durable Object per channel, addressed by the casefolded channel name.
 *
 * Holds members (with ranks ~&@%+), topic, modes, ban /
 * exception / invite lists, and the channel's ChanServ registration. All of
 * it lives in SQLite so the channel survives eviction; registered and +P
 * channels survive being empty.
 *
 * Lines reach members two ways. Each member's gateway (src/gateway.ts) opens
 * a WebSocket here, and writing to those is free and wakes nobody. A member
 * with no socket (it hasn't connected yet, the channel was reset, or the
 * channel is full) is reached by calling its session's deliver(), which is
 * billed per call. Which path a line takes changes nothing else: the roster
 * in SQLite is what says who's in the channel.
 */
export class IrcChannel extends DurableObject<Env> {
	private members = new Map<string, Member>(); // sessionId -> member
	private meta: Meta = { ...DEFAULT_META };
	private sessionStubs = new Map<string, DurableObjectStub<IrcSession>>();
	private directoryTimer: ReturnType<typeof setTimeout> | undefined;
	private lastDirectoryPush = 0;
	/** The update to the directory that is on its way, if any. */
	private directoryPush: Promise<void> = Promise.resolve();
	/** Lines waiting for each member's session, sent as one deliver() call per recipient. */
	private outbox = new Map<string, { lines: string[]; channelMessage: boolean[] }>();
	/** Members' gateway WebSockets, by session id. Rebuilt from the runtime after hibernation. */
	private sockets = new Map<string, WebSocket>();
	private flushTimer: ReturnType<typeof setTimeout> | undefined;
	private flushQueued = false;
	private lastFlush = 0;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		const sql = ctx.storage.sql;
		sql.exec(`CREATE TABLE IF NOT EXISTS roster (session_id TEXT PRIMARY KEY, data TEXT NOT NULL)`);
		sql.exec(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`);
		sql.exec(`CREATE TABLE IF NOT EXISTS invites (folded TEXT PRIMARY KEY)`);
		sql.exec(`CREATE TABLE IF NOT EXISTS lists (
			type TEXT NOT NULL, folded TEXT NOT NULL, mask TEXT NOT NULL, set_by TEXT NOT NULL, set_at INTEGER NOT NULL,
			PRIMARY KEY (type, folded))`);
		sql.exec(`CREATE TABLE IF NOT EXISTS access (
			folded TEXT PRIMARY KEY, account TEXT NOT NULL, level INTEGER NOT NULL, added_by TEXT NOT NULL, added_at INTEGER NOT NULL)`);
		try {
			// Which registration of the account name an entry is for. "" on entries from earlier versions.
			sql.exec("ALTER TABLE access ADD COLUMN account_id TEXT NOT NULL DEFAULT ''");
		} catch {
			// already present
		}
		for (const row of sql.exec<{ k: string; v: string }>("SELECT k, v FROM meta")) {
			(this.meta as unknown as Record<string, unknown>)[row.k] = JSON.parse(row.v);
		}
		for (const r of sql.exec<{ session_id: string; data: string }>("SELECT * FROM roster")) {
			this.members.set(r.session_id, JSON.parse(r.data));
		}
		for (const ws of ctx.getWebSockets()) {
			const id = ws.deserializeAttachment() as string | null;
			if (id && this.members.has(id)) this.sockets.set(id, ws);
			else ws.close(CHANNEL_LEFT, "Not a member");
		}
		// Gateways check on quiet sockets; answer without waking the channel.
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(KEEPALIVE, KEEPALIVE));
	}

	// ── member sockets ────────────────────────────────────────────────────────

	/** A member's gateway opens its WebSocket. */
	async fetch(request: Request): Promise<Response> {
		if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
			return new Response("Expected WebSocket", { status: 426 });
		}
		const id = request.headers.get("X-Session-Id") ?? "";
		if (!this.members.has(id)) return new Response("Not a member", { status: 403 });
		const old = this.sockets.get(id);
		if ((this.env.CHANNEL_SOCKETS as string) === "off" || (!old && this.sockets.size >= MAX_SOCKETS)) {
			return new Response("No sockets available", { status: 503 });
		}
		const { 0: gateway, 1: ws } = new WebSocketPair();
		this.ctx.acceptWebSocket(ws);
		ws.serializeAttachment(id);
		this.sockets.set(id, ws);
		old?.close(1000, "Replaced");
		// From here this member's lines go down the socket. Anything still queued
		// for its session goes first, followed by a marker; the gateway holds the
		// socket's lines until the marker comes through, which keeps them in order.
		this.flush();
		this.stub(id)
			.channelSynced(fold(this.meta.name), request.headers.get("X-Sync-Token") ?? "")
			.catch(() => {});
		return new Response(null, { status: 101, webSocket: gateway });
	}

	async webSocketMessage(): Promise<void> {
		// Gateways only send keepalives, which the auto-response answers.
	}

	async webSocketClose(ws: WebSocket): Promise<void> {
		this.dropSocket(ws);
	}

	async webSocketError(ws: WebSocket): Promise<void> {
		this.dropSocket(ws);
	}

	/** The member is still in the channel; it's reached through its session until its gateway reconnects. */
	private dropSocket(ws: WebSocket) {
		const id = ws.deserializeAttachment() as string | null;
		if (id && this.sockets.get(id) === ws) this.sockets.delete(id);
		try {
			ws.close(1000, "Closed");
		} catch {
			// already closed
		}
	}

	private get server() {
		return this.env.SERVER_NAME;
	}
	private get chanserv() {
		return `ChanServ!services@${this.env.SERVER_NAME}`;
	}
	private get registered() {
		return !!this.meta.founder;
	}
	private get exists() {
		return this.members.size > 0 || this.registered || this.meta.flags.includes("P");
	}
	private has(flag: string) {
		return this.meta.flags.includes(flag);
	}

	// ── membership ────────────────────────────────────────────────────────────

	async join(me: Actor, name: string, key: string | undefined, override = false): Promise<Reply> {
		await this.bindLegacy(); // first, so everything after it runs without interruption
		if (this.members.has(me.sessionId)) return { ok: true, lines: [] };
		const s = this.server;
		if (!this.exists) this.reset(name);
		const chan = this.meta.name;
		const n = me.nick;
		const invited =
			this.ctx.storage.sql.exec("SELECT 1 FROM invites WHERE folded = ?", fold(n)).toArray().length > 0;

		// ChanServ AOP and above walk past +i, +k, +l and bans, so founders can always get back in.
		const trusted = this.accessLevel(me.account, me.accountId) >= Level.op;
		if (!override && !trusted) {
			if (this.has("O") && !me.operClass) return fail(fmt(s, "520", n, chan, "Cannot join channel (IRCops only)"));
			if (this.has("R") && !me.account)
				return fail(fmt(s, "477", n, chan, "You need a registered nick to join that channel."));
			if (this.isBanned(me, true) && !invited) return fail(fmt(s, "474", n, chan, "Cannot join channel (+b)"));
			if (this.has("i") && !invited && !this.matchesList("I", me))
				return fail(fmt(s, "473", n, chan, "Cannot join channel (+i)"));
			if (this.meta.key && key !== this.meta.key) return fail(fmt(s, "475", n, chan, "Cannot join channel (+k)"));
			if (this.meta.limit && this.members.size >= this.meta.limit && !invited)
				return fail(fmt(s, "471", n, chan, "Cannot join channel (+l)"));
		}
		this.ctx.storage.sql.exec("DELETE FROM invites WHERE folded = ?", fold(n));

		// The nick registry guarantees uniqueness; a row with the same nick but a
		// different session is a leftover from a connection that died uncleanly.
		for (const m of this.members.values()) if (fold(m.nick) === fold(n)) this.removeMember(m.sessionId);

		// Only a join that creates the channel makes an operator. Registered and
		// permanent (+P) channels exist while empty, so their first joiner gets no rank.
		const creator = this.members.size === 0 && !this.registered && !this.has("P");
		const member: Member = { ...stripActor(me), ranks: creator ? "o" : "" };
		this.putMember(member);

		// Two forms of the JOIN line; each client gets the one it negotiated (extended-join).
		const joinLines = [
			onlyWithout("extended-join", fmt(prefixOf(me), "JOIN", chan)),
			onlyWith("extended-join", fmt(prefixOf(me), "JOIN", chan, me.account || "*", me.realname)),
		];
		const awayLine = me.away ? [onlyWith("away-notify", fmt(prefixOf(me), "AWAY", me.away))] : [];
		this.broadcast([...joinLines, ...awayLine], me.sessionId);
		const lines = [...joinLines];

		const auto = this.registered ? autoRanks(this.accessLevel(me.account, me.accountId)) : "";
		if (auto) {
			const res = this.applyModes(null, `+${auto}`, [...auto].map(() => n), { source: this.chanserv, asServer: true }, me.sessionId);
			lines.push(...res.lines);
		}
		if (this.meta.topic) lines.push(...this.topicLines(n));
		lines.push(...this.namesLines(me));
		if (this.meta.entrymsg) lines.push(fmt(this.chanserv, "NOTICE", n, `[${chan}] ${this.meta.entrymsg}`));
		if (override) this.snotice("e", `${n} was forced to join ${chan} (override)`);
		this.scheduleDirectoryUpdate();
		await this.directoryPush; // a new channel is in LIST by the time its creator has joined
		return { ok: true, lines, secret: this.isSecret(), ranks: this.members.get(me.sessionId)?.ranks ?? "" };
	}

	async part(sessionId: string, nick: string, name: string, reason: string): Promise<Reply> {
		const m = this.members.get(sessionId);
		if (!m) return fail(fmt(this.server, "442", nick, this.meta.name || name, "You're not on that channel"));
		const line = reason
			? fmt(prefixOf(m), "PART", this.meta.name, clean(reason))
			: fmt(prefixOf(m), "PART", this.meta.name);
		this.broadcast([line], sessionId);
		this.removeMember(sessionId);
		this.afterLeave();
		await this.directoryPush;
		return { ok: true, lines: [line] };
	}

	/** Called before a nick change; enforces +N. */
	async nickChangeAllowed(sessionId: string): Promise<string | null> {
		const m = this.members.get(sessionId);
		if (!m || !this.has("N") || rankLevel(m.ranks) >= Level.halfop || hasPriv(m.operClass, "override")) return null;
		return `Cannot change nickname while on ${this.meta.name} (+N)`;
	}

	/**
	 * A member changed nick. The NICK line goes to the other members' sockets;
	 * the ones without a socket are returned for the session to notify. Someone
	 * who shares several channels with this user is told once per channel, and
	 * their gateway shows only the first, matching them up by `event`.
	 */
	async rename(sessionId: string, newNick: string, line: string, event: string): Promise<PeersResult> {
		this.flush(); // earlier lines from this user must arrive before the session's NICK line
		const m = this.members.get(sessionId);
		if (!m) return { peers: [] };
		m.nick = newNick;
		this.putMember(m);
		return { peers: this.tellOnce(line, event, sessionId) };
	}

	/** A member disconnected. The QUIT line is handled like the NICK line in rename(). */
	async quit(sessionId: string, line: string, event: string): Promise<PeersResult> {
		this.flush(); // likewise for QUIT
		if (!this.members.has(sessionId)) return { peers: [] };
		this.removeMember(sessionId);
		const peers = this.tellOnce(line, event);
		this.afterLeave();
		return { peers };
	}

	/**
	 * Account, away, oper or host changes. Applies ChanServ auto-modes after IDENTIFY.
	 * `line` is what the other members are shown about the change (AWAY, ACCOUNT, CHGHOST,
	 * SETNAME); it is handled like the NICK line in rename().
	 */
	async updateMember(sessionId: string, patch: Partial<MemberInfo>, line?: string, event?: string): Promise<PeersResult> {
		if ("account" in patch) await this.bindLegacy();
		const m = this.members.get(sessionId);
		if (!m) return { peers: [] };
		const accountChanged = ("account" in patch && patch.account !== m.account) || ("accountId" in patch && patch.accountId !== m.accountId);
		Object.assign(m, patch);
		this.putMember(m);
		let peers: string[] = [];
		if (line && event) {
			this.flush();
			peers = this.tellOnce(line, event, sessionId);
		}
		if (accountChanged && this.registered && m.account) {
			const missing = [...autoRanks(this.accessLevel(m.account, m.accountId))].filter((r) => !m.ranks.includes(r)).join("");
			if (missing)
				this.applyModes(null, `+${missing}`, [...missing].map(() => m.nick), { source: this.chanserv, asServer: true }, null);
		}
		return { peers };
	}

	// ── messaging ─────────────────────────────────────────────────────────────

	/**
	 * PRIVMSG / NOTICE / TAGMSG to the channel, or to members at or above a rank with `@#chan`.
	 * `tags` are the message's tags (msgid, account, client-only tags), without the leading @.
	 */
	async message(
		sender: Actor,
		command: "PRIVMSG" | "NOTICE" | "TAGMSG",
		target: string,
		text: string,
		minLevel: number = Level.none,
		tags = "",
	): Promise<Reply> {
		const s = this.server;
		const m = this.members.get(sender.sessionId);
		const chan = this.meta.name || target;
		const notice = command !== "PRIVMSG";
		const deny = (why: string) => (notice ? fail() : fail(fmt(s, "404", sender.nick, chan, `Cannot send to channel (${why})`)));
		if (!this.exists || (this.members.size === 0 && !m)) {
			return notice ? fail() : fail(fmt(s, "403", sender.nick, target, "No such channel"));
		}
		const level = m ? rankLevel(m.ranks) : Level.none;
		const opers = !!sender.operClass && hasPriv(sender.operClass, "override");
		if (!opers) {
			if (!m && this.has("n")) return deny("no external messages");
			if (this.has("m") && level < Level.voice) return deny("+m");
			if (this.has("M") && level < Level.voice && !sender.account) return deny("You need to be identified (+M)");
			if (level < Level.voice && this.isBanned(sender, false)) return deny("You are banned");
			if (this.has("c") && hasFormatting(text)) return deny("Color is not permitted in this channel");
			if (this.has("C") && isCtcp(text)) return deny("CTCPs are not permitted in this channel");
			if (this.has("T") && command === "NOTICE") return deny("Notices are not permitted in this channel");
		}
		const body = this.has("S") ? stripFormatting(clean(text)) : clean(text);
		const prefixChar = minLevel ? (RANKS.find((r) => r.level === minLevel)?.prefix ?? "") : "";
		const line =
			command === "TAGMSG"
				? onlyWith("message-tags", withTags(tags, fmt(prefixOf(sender), command, prefixChar + chan)))
				: withTags(tags, clip(fmt(prefixOf(sender), command, prefixChar + chan, body)));
		const frame = this.frame([line], true);
		for (const [id, member] of this.members) {
			if (id === sender.sessionId || rankLevel(member.ranks) < minLevel) continue;
			this.send(id, [line], true, frame);
		}
		return { ok: true, lines: [], echo: line };
	}

	async topic(actor: Actor, name: string, newTopic: string | undefined): Promise<Reply> {
		const s = this.server;
		const n = actor.nick;
		const m = this.members.get(actor.sessionId);
		const chan = this.meta.name || name;
		if (!this.exists) return fail(fmt(s, "403", n, name, "No such channel"));
		if (newTopic === undefined) {
			if ((this.isSecret() && !m && !hasPriv(actor.operClass, "see")))
				return fail(fmt(s, "442", n, chan, "You're not on that channel"));
			if (!this.meta.topic) return { ok: true, lines: [fmt(s, "331", n, chan, "No topic is set.")] };
			return { ok: true, lines: this.topicLines(n) };
		}
		const override = hasPriv(actor.operClass, "override");
		if (!m && !override) return fail(fmt(s, "442", n, chan, "You're not on that channel"));
		if (this.has("t") && rankLevel(m?.ranks ?? "") < Level.halfop) {
			if (!override) return fail(fmt(s, "482", n, chan, "You must be at least half-operator to change the topic"));
			this.snotice("e", `${n} used OperOverride to change the topic of ${chan}`);
		}
		return { ok: true, lines: this.setTopic(prefixOf(actor), newTopic, actor.sessionId) };
	}

	async names(actor: Actor, name: string): Promise<string[]> {
		const s = this.server;
		const isMember = this.members.has(actor.sessionId);
		if (!this.exists || (!isMember && this.isSecret() && !hasPriv(actor.operClass, "see")))
			return [fmt(s, "366", actor.nick, name, "End of /NAMES list.")];
		return this.namesLines(actor);
	}

	async who(actor: Actor, name: string, whox?: Whox): Promise<string[]> {
		const s = this.server;
		const lines: string[] = [];
		const visible = this.members.has(actor.sessionId) || !this.isSecret() || hasPriv(actor.operClass, "see");
		if (this.exists && visible) {
			for (const m of this.members.values()) lines.push(whoLine(s, actor.nick, this.whoRow(m, actor, true), whox));
		}
		lines.push(fmt(s, "315", actor.nick, name, "End of /WHO list."));
		return lines;
	}

	/**
	 * The members matching a WHO mask, for a requester who is in the channel: sharing a
	 * channel is what lets someone see an invisible (+i) user in a mask search.
	 */
	async whoMatch(actor: Actor, mask: string): Promise<WhoRow[]> {
		if (!this.members.has(actor.sessionId)) return [];
		return [...this.members.values()].filter((m) => whoMatches(mask, m)).map((m) => this.whoRow(m, actor, false));
	}

	private whoRow(m: Member, actor: Actor, inChannel: boolean): WhoRow {
		const flags =
			(m.away ? "G" : "H") +
			(m.bot ? "B" : "") +
			(m.operClass && (!m.hideOper || hasPriv(actor.operClass, "see")) ? "*" : "") +
			(inChannel ? rankPrefix(m.ranks, actor.multiPrefix) : "");
		return { channel: inChannel ? this.meta.name : "*", user: m.user, host: m.host, nick: m.nick, flags, account: m.account, realname: m.realname };
	}

	async kick(actor: Actor, name: string, targetNick: string, reason: string, opts: ModeOptions = {}): Promise<Reply> {
		const s = this.server;
		const n = actor.nick;
		const chan = this.meta.name || name;
		if (!this.exists) return fail(fmt(s, "403", n, name, "No such channel"));
		const m = this.members.get(actor.sessionId);
		const target = this.findByNick(targetNick);
		if (!target) return fail(fmt(s, "441", n, targetNick, chan, "They aren't on that channel"));
		if (!opts.asServer) {
			const override = hasPriv(actor.operClass, "override");
			const lvl = rankLevel(m?.ranks ?? "");
			const tlvl = rankLevel(target.ranks);
			let refusal: string | undefined;
			if (!m) refusal = fmt(s, "442", n, chan, "You're not on that channel");
			else if (lvl < Level.halfop) refusal = fmt(s, "482", n, chan, "You must be at least half-operator to kick");
			else if (lvl >= Level.op ? lvl < tlvl : lvl <= tlvl)
				refusal = fmt(s, "482", n, chan, `You cannot kick ${target.nick}, who has a higher or equal rank`);
			else if (this.has("Q")) refusal = fmt(s, "404", n, chan, "No kicks allowed in this channel (+Q)");
			if (target.unkickable && !override)
				return fail(fmt(s, "972", n, "KICK", `${target.nick} is unkickable (user mode +q)`));
			if (refusal) {
				if (!override) return fail(refusal);
				this.snotice("e", `${n} used OperOverride to kick ${target.nick} from ${chan}`);
			}
		}
		const line = fmt(opts.source ?? prefixOf(actor), "KICK", chan, target.nick, clean(reason || n));
		this.broadcast([line], actor.sessionId);
		this.removeMember(target.sessionId);
		this.stub(target.sessionId).channelGone(fold(chan)).catch(() => {});
		this.afterLeave();
		return { ok: true, lines: [line] };
	}

	async invite(actor: Actor, name: string, targetNick: string): Promise<Reply> {
		const s = this.server;
		const n = actor.nick;
		const chan = this.meta.name || name;
		const m = this.members.get(actor.sessionId);
		const override = hasPriv(actor.operClass, "override");
		if (!this.exists) return fail(fmt(s, "403", n, name, "No such channel"));
		if (!m && !override) return fail(fmt(s, "442", n, chan, "You're not on that channel"));
		if (this.has("V") && !override) return fail(fmt(s, "518", n, chan, "Cannot invite (+V) at channel"));
		if (this.has("i") && rankLevel(m?.ranks ?? "") < Level.halfop && !override)
			return fail(fmt(s, "482", n, chan, "You must be at least half-operator to invite to an invite-only channel"));
		if (this.findByNick(targetNick)) return fail(fmt(s, "443", n, targetNick, chan, "is already on channel"));
		this.ctx.storage.sql.exec("INSERT OR REPLACE INTO invites (folded) VALUES (?)", fold(targetNick));
		// Half-operators and above are told: an INVITE line for those that asked for it (invite-notify), a notice for the rest.
		const told = fmt(s, "NOTICE", `%${chan}`, `${n} invited ${targetNick} into the channel.`);
		for (const [id, member] of this.members) {
			if (id === actor.sessionId || rankLevel(member.ranks) < Level.halfop) continue;
			this.send(id, [onlyWithout("invite-notify", told), onlyWith("invite-notify", fmt(prefixOf(actor), "INVITE", targetNick, chan))]);
		}
		return { ok: true, lines: [fmt(s, "341", n, targetNick, chan)] };
	}

	async knock(actor: Actor, name: string, reason: string): Promise<Reply> {
		const s = this.server;
		const n = actor.nick;
		const chan = this.meta.name || name;
		const no = (why: string) => fail(fmt(s, "480", n, `Cannot knock on ${chan} (${why})`));
		if (!this.exists) return fail(fmt(s, "403", n, name, "No such channel"));
		if (this.members.has(actor.sessionId)) return no("You're already there!");
		if (this.has("K")) return no("No knocks are allowed! (+K)");
		if (!this.has("i")) return no("Channel is not invite only!");
		if (this.isBanned(actor, true)) return no("You are banned!");
		this.toRank(
			Level.halfop,
			fmt(s, "NOTICE", `%${chan}`, `[Knock] by ${prefixOf(actor)} (${clean(reason) || "no reason specified"})`),
		);
		return { ok: true, lines: [fmt(s, "NOTICE", n, `Knocked on ${chan}`)] };
	}

	// ── modes ─────────────────────────────────────────────────────────────────

	async mode(actor: Actor, name: string, modestr: string | undefined, args: string[], opts: ModeOptions = {}): Promise<Reply> {
		const s = this.server;
		const n = actor.nick;
		const chan = this.meta.name || name;
		if (!this.exists) return fail(fmt(s, "403", n, name, "No such channel"));
		const isMember = this.members.has(actor.sessionId);
		if (modestr === undefined) {
			const showKey = isMember || hasPriv(actor.operClass, "see");
			const { str, params } = this.modeString(showKey);
			return {
				ok: true,
				lines: [fmt(s, "324", n, chan, str, ...params), fmt(s, "329", n, chan, String(Math.floor(this.meta.createdAt / 1000)))],
			};
		}
		// List queries: MODE #chan b / e / I
		const q = modestr.replace(/^[+-]/, "");
		if (/^[beI]$/.test(q) && args.length === 0) {
			const type = q as ListType;
			const lvl = rankLevel(this.members.get(actor.sessionId)?.ranks ?? "");
			if (type !== "b" && lvl < Level.halfop && !hasPriv(actor.operClass, "see"))
				return fail(fmt(s, "482", n, chan, "You must be at least half-operator to view that list"));
			const num = LIST_NUMERICS[type];
			return {
				ok: true,
				lines: [
					...this.listEntries(type).map((e) => fmt(s, num.item, n, chan, e.mask, e.setBy, String(e.setAt))),
					fmt(s, num.end, n, chan, num.endText),
				],
			};
		}
		// A rank for someone who isn't here: 441 if they're online somewhere, 401 if there's no such nick.
		const absent = [...new Set(args.filter((a) => /^[^#!@*?:.]+$/.test(a) && !this.findByNick(a)))].slice(0, MAX_MODES);
		if (absent.length && [...modestr].some((ch) => RANK_MODES.includes(ch))) {
			const found = await Promise.all(absent.map((a) => nickShard(this.env, a).lookup(a).catch(() => "unknown")));
			opts = { ...opts, noSuchNick: absent.filter((_, i) => !found[i]).map(fold) };
		}
		const res = this.applyModes(actor, modestr, args, opts);
		await this.directoryPush; // a channel made secret is out of LIST by the time the MODE is answered
		return res;
	}

	/**
	 * Parse and apply a mode string. Permission rules:
	 * +q/+a need owner, +o/+h need op, +v and flags/lists need half-op,
	 * +O/+P need an IRC operator, +r is server-only, and nobody may lower the
	 * rank of someone above them. Opers with the override privilege can bypass.
	 */
	/** `except`: session that gets the MODE line in the reply instead of via broadcast (null = broadcast to all). */
	private applyModes(actor: Actor | null, modestr: string, args: string[], opts: ModeOptions, except: string | null = actor?.sessionId ?? null): Reply {
		const s = this.server;
		const n = actor?.nick ?? "*";
		const chan = this.meta.name;
		const self = actor ? this.members.get(actor.sessionId) : undefined;
		const lvl = opts.asServer ? Level.owner + 1 : rankLevel(self?.ranks ?? "");
		const canOverride = !opts.asServer && hasPriv(actor?.operClass, "override");
		let overrideUsed = false;
		const errors: string[] = [];
		const applied: { sign: "+" | "-"; ch: string; arg?: string }[] = [];
		const allow = (need: number, why: string) => {
			if (lvl >= need) return true;
			if (canOverride) return (overrideUsed = true);
			errors.push(fmt(s, "482", n, chan, why));
			return false;
		};
		const mlocked = (sign: string, ch: string) => {
			if (opts.asServer || canOverride || !this.registered) return false;
			if ((sign === "+" && this.meta.mlockOff.includes(ch)) || (sign === "-" && this.meta.mlockOn.includes(ch))) {
				errors.push(fmt(s, "742", n, chan, ch, this.mlockString(), "MODE cannot be set due to channel having an active MLOCK restriction policy"));
				return true;
			}
			return false;
		};
		if (!opts.asServer && !self && !canOverride) {
			return fail(fmt(s, "442", n, chan, "You're not on that channel"));
		}

		let sign: "+" | "-" = "+";
		let argi = 0;
		let flags = this.meta.flags;
		const secretBefore = this.isSecret();
		const rankChanged = new Set<string>();

		for (const ch of modestr) {
			if (ch === "+" || ch === "-") {
				sign = ch;
				continue;
			}
			if (applied.length >= MAX_MODES) break;
			if (RANK_MODES.includes(ch)) {
				const targetNick = args[argi++];
				if (!targetNick) continue;
				const t = this.findByNick(targetNick);
				if (!t) {
					if (opts.noSuchNick?.includes(fold(targetNick))) errors.push(fmt(s, "401", n, targetNick, "No such nick/channel"));
					else errors.push(fmt(s, "441", n, targetNick, chan, "They aren't on that channel"));
					continue;
				}
				const isSelfRemoval = sign === "-" && t.sessionId === actor?.sessionId;
				if (!isSelfRemoval) {
					const rank = RANKS.find((r) => r.mode === ch)!;
					if (!allow(levelToSet(ch), `You must have ${lvl >= Level.halfop ? "higher" : "channel"} privileges to set ${sign}${ch} (${rank.name})`)) continue;
					if (sign === "-" && rankLevel(t.ranks) > lvl && !opts.asServer && !canOverride) {
						errors.push(fmt(s, "482", n, chan, `You cannot remove privileges from ${t.nick}, who outranks you`));
						continue;
					}
				}
				const on = sign === "+";
				if (t.ranks.includes(ch) === on) continue;
				t.ranks = on ? sortRanks(t.ranks + ch) : t.ranks.replace(ch, "");
				this.putMember(t);
				rankChanged.add(t.sessionId);
				applied.push({ sign, ch, arg: t.nick });
				continue;
			}
			if (CHANMODE_LISTS.includes(ch)) {
				const raw = args[argi++];
				if (!raw) continue;
				if (!allow(Level.halfop, `You must be at least half-operator to change +${ch}`)) continue;
				const mask = normalizeMask(raw);
				const type = ch as ListType;
				if (sign === "+") {
					if (this.listEntries(type).length >= MAX_LIST_ENTRIES) {
						errors.push(fmt(s, "478", n, chan, mask, "Channel list is full"));
						continue;
					}
					const res = this.ctx.storage.sql.exec(
						"INSERT OR IGNORE INTO lists (type, folded, mask, set_by, set_at) VALUES (?, ?, ?, ?, ?)",
						type, fold(mask), mask, actor ? prefixOf(actor) : (opts.source ?? s), Math.floor(Date.now() / 1000),
					);
					if (res.rowsWritten) applied.push({ sign, ch, arg: mask });
				} else {
					const res = this.ctx.storage.sql.exec("DELETE FROM lists WHERE type = ? AND folded = ?", type, fold(mask));
					if (res.rowsWritten) applied.push({ sign, ch, arg: mask });
				}
				continue;
			}
			if (ch === "k") {
				const arg = args[argi++];
				if (!allow(Level.halfop, "You must be at least half-operator to change the key") || mlocked(sign, ch)) continue;
				if (sign === "+") {
					if (!arg || /[\s,]/.test(arg)) continue;
					this.meta.key = arg.slice(0, 23);
					applied.push({ sign, ch, arg: this.meta.key });
				} else if (this.meta.key) {
					this.meta.key = "";
					applied.push({ sign, ch, arg: "*" });
				}
				continue;
			}
			if (ch === "l") {
				if (!allow(Level.halfop, "You must be at least half-operator to change the limit") || mlocked(sign, ch)) {
					if (sign === "+") argi++;
					continue;
				}
				if (sign === "+") {
					const lim = Number.parseInt(args[argi++] ?? "", 10);
					if (!(lim > 0)) continue;
					this.meta.limit = lim;
					applied.push({ sign, ch, arg: String(lim) });
				} else if (this.meta.limit) {
					this.meta.limit = 0;
					applied.push({ sign, ch });
				}
				continue;
			}
			if (CHANMODE_FLAGS.includes(ch) || SERVER_CHANMODES.includes(ch)) {
				if (SERVER_CHANMODES.includes(ch) && !opts.asServer) {
					errors.push(fmt(s, "974", n, ch, `Mode ${ch} can only be set by services`));
					continue;
				}
				if (OPER_ONLY_CHANMODES.includes(ch) && !opts.asServer && !actor?.operClass) {
					errors.push(fmt(s, "974", n, ch, `Only IRC operators may set mode ${ch}`));
					continue;
				}
				if (!allow(Level.halfop, `You must be at least half-operator to change +${ch}`) || mlocked(sign, ch)) continue;
				const has = flags.includes(ch);
				if (sign === "+" && !has) flags += ch;
				else if (sign === "-" && has) flags = flags.replace(ch, "");
				else continue;
				applied.push({ sign, ch });
				continue;
			}
			errors.push(fmt(s, "472", n, ch, "is unknown mode char to me"));
		}

		this.setMeta({ flags: [...flags].sort().join(""), key: this.meta.key, limit: this.meta.limit });
		if (!applied.length) return { ok: errors.length === 0, lines: errors };
		if (overrideUsed) this.snotice("e", `${n} used OperOverride on ${chan}: MODE ${modestr} ${args.join(" ")}`.trim());

		let str = "";
		let last = "";
		const params: string[] = [];
		for (const a of applied) {
			if (a.sign !== last) str += last = a.sign;
			str += a.ch;
			if (a.arg) params.push(a.arg);
		}
		const line = fmt(opts.source ?? (actor ? prefixOf(actor) : s), "MODE", chan, str, ...params);
		this.broadcast([line], except ?? undefined);

		// Keep each session's view (WHOIS channel list) in sync.
		for (const id of rankChanged) {
			const m = this.members.get(id);
			if (m) this.stub(id).channelState(fold(chan), { prefix: rankPrefix(m.ranks) }).catch(() => {});
		}
		if (secretBefore !== this.isSecret()) {
			for (const id of this.members.keys()) this.stub(id).channelState(fold(chan), { secret: this.isSecret() }).catch(() => {});
			this.scheduleDirectoryUpdate(true);
		}
		return { ok: true, lines: except ? [line, ...errors] : errors };
	}

	// ── ChanServ (per-channel commands; the session routes /msg ChanServ here) ─

	async chanservCommand(actor: Actor, command: string, args: string[]): Promise<string[]> {
		const out: string[] = [];
		const reply = (text: string) => out.push(fmt(this.chanserv, "NOTICE", actor.nick, text));
		await this.bindLegacy();
		const chan = this.meta.name || args[0] || "";
		const level = this.accessLevel(actor.account, actor.accountId);
		const servicesOper = hasPriv(actor.operClass, "services");
		const member = this.members.get(actor.sessionId);
		const need = (min: number) => {
			if (level >= min || servicesOper) return true;
			reply(`Access denied. You need ${accessName(min)} access on ${chan}.`);
			return false;
		};
		const mustBeRegistered = () => {
			if (this.registered) return true;
			reply(`Channel ${chan} isn't registered.`);
			return false;
		};
		const cmd = command.toUpperCase();

		switch (cmd) {
			case "REGISTER": {
				if (!actor.account || !actor.accountId) return reply("You must be identified to a registered nick (see /msg NickServ HELP)."), out;
				if (this.registered) return reply(`Channel ${chan} is already registered.`), out;
				if (!member) return reply(`You must be in ${args[0]} to register it.`), out;
				if (rankLevel(member.ranks) < Level.op) return reply(`You must be a channel operator in ${chan} to register it.`), out;
				this.setMeta({ founder: actor.account, founderId: actor.accountId, registeredAt: Date.now(), desc: clean(args.slice(1).join(" ")).slice(0, 200), mlockOn: "nt", mlockOff: "" });
				this.applyModes(null, member.ranks.includes("q") ? "+r" : "+rq", member.ranks.includes("q") ? [] : [actor.nick], { source: this.chanserv, asServer: true }, null);
				reply(`Channel ${chan} is now registered to ${actor.account}.`);
				this.snotice("j", `Channel ${chan} registered by ${actor.nick} (${actor.account})`);
				return out;
			}
			case "DROP": {
				if (!mustBeRegistered()) return out;
				if (level < Level.owner && !servicesOper)
					return reply(`Access denied. Only the founder of ${chan} may drop it.`), out;
				this.ctx.storage.sql.exec("DELETE FROM access");
				this.setMeta({ founder: "", founderId: "", registeredAt: 0, desc: "", mlockOn: "", mlockOff: "", entrymsg: "" });
				if (this.members.size) this.applyModes(null, "-r", [], { source: this.chanserv, asServer: true }, null);
				else this.afterLeave();
				reply(`Channel ${chan} has been dropped.`);
				this.snotice("j", `Channel ${chan} dropped by ${actor.nick}${servicesOper ? " (services admin)" : ""}`);
				return out;
			}
			case "INFO": {
				if (!mustBeRegistered()) return out;
				reply(`Information for channel ${chan}:`);
				reply(`        Founder: ${this.meta.founder}`);
				if (this.meta.desc) reply(`    Description: ${this.meta.desc}`);
				reply(`     Registered: ${new Date(this.meta.registeredAt).toUTCString()}`);
				if (this.meta.topic) reply(`     Last topic: ${this.meta.topic}`);
				reply(`      Mode lock: ${this.mlockString() || "(none)"}`);
				reply(`        Options: ${this.meta.keeptopic ? "Topic retention" : "None"}`);
				if (this.meta.entrymsg) reply(`  Entry message: ${this.meta.entrymsg}`);
				reply(`        Members: ${this.members.size} (${this.sockets.size} reached by direct socket)`);
				return out;
			}
			case "ACCESS":
			case "VOP":
			case "HOP":
			case "AOP":
			case "SOP": {
				if (!mustBeRegistered()) return out;
				const sub = (args[1] ?? "LIST").toUpperCase();
				const account = args[2];
				const levelName = (cmd === "ACCESS" ? args[3] : cmd)?.toUpperCase() as AccessName | undefined;
				if (sub === "LIST") {
					if (!need(Level.voice)) return out;
					const rows = this.ctx.storage.sql
						.exec<{ account: string; level: number; added_by: string }>("SELECT account, level, added_by FROM access ORDER BY level DESC, account")
						.toArray()
						.filter((r) => cmd === "ACCESS" || r.level === ACCESS_LEVELS[cmd as AccessName]);
					reply(`Access list for ${chan}:`);
					reply(`  ${"FOUNDER".padEnd(8)} ${this.meta.founder}`);
					for (const r of rows) reply(`  ${accessName(r.level).padEnd(8)} ${r.account} (added by ${r.added_by})`);
					reply(`End of access list (${rows.length} entr${rows.length === 1 ? "y" : "ies"}).`);
					return out;
				}
				if (sub === "ADD") {
					if (!account || !levelName || !(levelName in ACCESS_LEVELS))
						return reply(`Syntax: ACCESS ${chan} ADD <account> <VOP|HOP|AOP|SOP>`), out;
					const newLevel = ACCESS_LEVELS[levelName];
					if (level <= newLevel && !servicesOper)
						return reply(`Access denied. You can only add levels below your own (${accessName(level)}).`), out;
					// The entry is for the account that has the name now: it ends if that account is dropped.
					const info = await this.env.ACCOUNTS.getByName(fold(account)).info();
					if (!info) return reply(`${account} isn't registered.`), out;
					if (!this.registered) return reply(`Channel ${chan} isn't registered.`), out; // dropped while looking the account up
					const current = this.listedLevel(account);
					if (current >= level && !servicesOper) return reply(`Access denied. ${account} has equal or higher access.`), out;
					this.ctx.storage.sql.exec(
						"INSERT OR REPLACE INTO access (folded, account, level, added_by, added_at, account_id) VALUES (?, ?, ?, ?, ?, ?)",
						fold(account), account, newLevel, actor.account ?? actor.nick, Date.now(), info.instance,
					);
					reply(`${account} added to the ${chan} access list at level ${levelName}.`);
					// Apply immediately to anyone online and identified to that account.
					for (const m of this.members.values()) {
						if (m.account && fold(m.account) === fold(account) && m.accountId === info.instance) {
							const missing = [...autoRanks(newLevel)].filter((r) => !m.ranks.includes(r)).join("");
							if (missing) this.applyModes(null, `+${missing}`, [...missing].map(() => m.nick), { source: this.chanserv, asServer: true }, null);
						}
					}
					return out;
				}
				if (sub === "DEL") {
					if (!account) return reply(`Syntax: ACCESS ${chan} DEL <account>`), out;
					const current = this.listedLevel(account);
					const isSelf = level > Level.none && fold(account) === fold(actor.account ?? "");
					if (!isSelf && current >= level && !servicesOper) return reply("Access denied."), out;
					const res = this.ctx.storage.sql.exec("DELETE FROM access WHERE folded = ?", fold(account));
					reply(res.rowsWritten ? `${account} removed from the ${chan} access list.` : `${account} is not on the ${chan} access list.`);
					return out;
				}
				reply(`Unknown ACCESS subcommand ${sub}. Use ADD, DEL or LIST.`);
				return out;
			}
			case "OP":
			case "DEOP":
			case "HALFOP":
			case "DEHALFOP":
			case "VOICE":
			case "DEVOICE":
			case "PROTECT":
			case "DEPROTECT":
			case "OWNER":
			case "DEOWNER": {
				if (!mustBeRegistered()) return out;
				const map: Record<string, string> = { OP: "o", HALFOP: "h", VOICE: "v", PROTECT: "a", OWNER: "q" };
				const remove = cmd.startsWith("DE");
				const mode = map[remove ? cmd.slice(2) : cmd];
				const targetNick = args[1] ?? actor.nick;
				const isSelf = fold(targetNick) === fold(actor.nick);
				const modeLevel = levelOfMode(mode);
				const required = mode === "q" ? Level.owner : isSelf ? modeLevel : Math.max(modeLevel, Level.op);
				if (!need(required)) return out;
				const target = this.findByNick(targetNick);
				if (!target) return reply(`${targetNick} is not on ${chan}.`), out;
				if (remove && !isSelf && this.accessLevel(target.account, target.accountId) > level && !servicesOper)
					return reply(`Access denied. ${target.nick} has higher access than you.`), out;
				this.applyModes(null, `${remove ? "-" : "+"}${mode}`, [target.nick], { source: this.chanserv, asServer: true }, null);
				return out;
			}
			case "KICK": {
				if (!mustBeRegistered() || !need(Level.op)) return out;
				const target = args[1] && this.findByNick(args[1]);
				if (!target) return reply(`${args[1] ?? "?"} is not on ${chan}.`), out;
				if (this.accessLevel(target.account, target.accountId) >= level && !servicesOper) return reply("Access denied."), out;
				out.push(...(await this.kick(actor, chan, target.nick, `${args.slice(2).join(" ") || "Requested"} (${actor.nick})`, { source: this.chanserv, asServer: true })).lines);
				return out;
			}
			case "BAN": {
				if (!mustBeRegistered() || !need(Level.op)) return out;
				const arg = args[1];
				if (!arg) return reply(`Syntax: BAN ${chan} <nick|mask> [reason]`), out;
				const target = this.findByNick(arg);
				const mask = target ? `*!*@${target.host}` : normalizeMask(arg);
				this.applyModes(null, "+b", [mask], { source: this.chanserv, asServer: true }, null);
				if (target) out.push(...(await this.kick(actor, chan, target.nick, `${args.slice(2).join(" ") || "Banned"} (${actor.nick})`, { source: this.chanserv, asServer: true })).lines);
				reply(`${mask} banned from ${chan}.`);
				return out;
			}
			case "UNBAN": {
				if (!mustBeRegistered() || !need(args[1] ? Level.halfop : Level.voice)) return out;
				const who: MemberInfo = args[1]
					? (this.findByNick(args[1]) ?? { ...stripActor(actor), nick: args[1] })
					: stripActor(actor);
				const removed = this.listEntries("b").filter((e) => this.matchEntry(e.mask, who) || (args[1] && fold(e.mask) === fold(args[1])));
				if (removed.length)
					this.applyModes(null, `-${"b".repeat(removed.length)}`, removed.map((e) => e.mask), { source: this.chanserv, asServer: true }, null);
				reply(removed.length ? `Removed ${removed.length} ban(s) on ${chan}.` : `No bans matching ${who.nick} on ${chan}.`);
				return out;
			}
			case "INVITE": {
				if (!mustBeRegistered() || !need(Level.voice)) return out;
				this.ctx.storage.sql.exec("INSERT OR REPLACE INTO invites (folded) VALUES (?)", fold(actor.nick));
				out.push(fmt(this.chanserv, "INVITE", actor.nick, chan));
				return out;
			}
			case "TOPIC": {
				if (!mustBeRegistered() || !need(Level.op)) return out;
				this.setTopic(this.chanserv, args.slice(1).join(" "));
				return out;
			}
			case "STATUS": {
				if (!mustBeRegistered() || !need(Level.op)) return out;
				const t = args[1] ? this.findByNick(args[1]) : undefined;
				reply(t ? `${t.nick} (${t.account ?? "not identified"}) has ${accessName(this.accessLevel(t.account, t.accountId))} access on ${chan}.` : `${args[1] ?? "?"} is not on ${chan}.`);
				return out;
			}
			case "SET": {
				if (!mustBeRegistered()) return out;
				if (level < Level.owner && !servicesOper)
					return reply(`Access denied. Only the founder of ${chan} may change its settings.`), out;
				const option = (args[1] ?? "").toUpperCase();
				const value = args.slice(2).join(" ");
				switch (option) {
					case "FOUNDER": {
						const info = value ? await this.env.ACCOUNTS.getByName(fold(value)).info() : null;
						if (!info) return reply(`${value || "?"} isn't registered.`), out;
						if (!this.registered) return reply(`Channel ${chan} isn't registered.`), out; // dropped while looking the account up
						this.setMeta({ founder: info.name, founderId: info.instance });
						return reply(`Founder of ${chan} changed to ${info.name}.`), out;
					}
					case "DESC":
						this.setMeta({ desc: clean(value).slice(0, 200) });
						return reply(`Description of ${chan} changed.`), out;
					case "KEEPTOPIC": {
						const on = /^on$/i.test(value);
						this.setMeta({ keeptopic: on });
						return reply(`Topic retention for ${chan} is now ${on ? "ON" : "OFF"}.`), out;
					}
					case "ENTRYMSG": {
						const msg = /^off$/i.test(value) ? "" : clean(value).slice(0, 300);
						this.setMeta({ entrymsg: msg });
						return reply(msg ? `Entry message for ${chan} set.` : `Entry message for ${chan} cleared.`), out;
					}
					case "MLOCK": {
						let on = "";
						let off = "";
						let sign = "+";
						for (const ch of value.split(" ")[0] ?? "") {
							if (ch === "+" || ch === "-") sign = ch;
							else if (CHANMODE_FLAGS.includes(ch) && !OPER_ONLY_CHANMODES.includes(ch)) {
								if (sign === "+") on += ch;
								else off += ch;
							}
						}
						this.setMeta({ mlockOn: on, mlockOff: off });
						// Enforce right away.
						const fix = `${on ? `+${[...on].filter((c) => !this.has(c)).join("")}` : ""}${off ? `-${[...off].filter((c) => this.has(c)).join("")}` : ""}`;
						if (/[a-zA-Z]/.test(fix)) this.applyModes(null, fix, [], { source: this.chanserv, asServer: true }, null);
						return reply(`Mode lock for ${chan} is now ${this.mlockString() || "(none)"}.`), out;
					}
					default:
						reply(`Unknown option ${option || "(none)"}. Options: FOUNDER, DESC, KEEPTOPIC, ENTRYMSG, MLOCK.`);
						return out;
				}
			}
			default:
				reply(`Unknown command ${cmd}. "/msg ChanServ HELP" for help.`);
				return out;
		}
	}

	async info(): Promise<{ name: string; users: number; topic: string; secret: boolean; registered: boolean }> {
		return { name: this.meta.name, users: this.members.size, topic: this.meta.topic, secret: this.isSecret(), registered: this.registered };
	}

	// ── internals ─────────────────────────────────────────────────────────────

	/** Send lines to every member (see send). */
	private broadcast(lines: string[], exceptSessionId?: string) {
		const frame = this.frame(lines, false);
		for (const id of this.members.keys()) if (id !== exceptSessionId) this.send(id, lines, false, frame);
	}

	private toRank(minLevel: number, line: string, exceptSessionId?: string) {
		const frame = this.frame([line], false);
		for (const [id, m] of this.members) if (id !== exceptSessionId && rankLevel(m.ranks) >= minLevel) this.send(id, [line], false, frame);
	}

	/** What goes down a member's socket; built once for all the members a line goes to. */
	private frame(lines: string[], channelMessage: boolean, event?: string): string | undefined {
		if (!this.sockets.size) return undefined;
		return JSON.stringify({ l: lines, m: channelMessage ? 1 : undefined, e: event });
	}

	/** Write to a member's socket. False if it has none (or it just failed). */
	private toSocket(id: string, frame: string | undefined): boolean {
		const ws = this.sockets.get(id);
		if (!ws || !frame) return false;
		try {
			ws.send(frame);
			return true;
		} catch {
			this.sockets.delete(id);
			return false;
		}
	}

	/**
	 * Send a line that a user may receive through several channels (QUIT, NICK)
	 * to the members with sockets, tagged so their gateways show it once.
	 * Returns the members without one.
	 */
	private tellOnce(line: string, event: string, exceptSessionId?: string): string[] {
		const frame = this.frame([line], false, event);
		return [...this.members.keys()].filter((id) => id !== exceptSessionId && !this.toSocket(id, frame));
	}

	/**
	 * Send lines to a member: down its socket if it has one, which is free.
	 * Otherwise they're queued for its session. Each deliver() is a billed
	 * request, so lines for the same recipient are batched: everything from the
	 * current turn goes at once, and when the channel is busy (a flush within
	 * the last COALESCE_MS), the next flush waits out the rest of that window.
	 * Sessions that report they are gone are pruned (self-healing after crashes).
	 */
	private send(id: string, lines: string[], channelMessage = false, frame = this.frame(lines, channelMessage)) {
		if (this.toSocket(id, frame)) return;
		let box = this.outbox.get(id);
		if (!box) this.outbox.set(id, (box = { lines: [], channelMessage: [] }));
		for (const l of lines) {
			box.lines.push(l);
			box.channelMessage.push(channelMessage);
		}
		if (this.flushQueued) return;
		this.flushQueued = true;
		const wait = this.lastFlush + COALESCE_MS - Date.now();
		if (wait <= 0) queueMicrotask(() => this.flush());
		else this.flushTimer = setTimeout(() => this.flush(), wait);
	}

	/** Send every queued line now. Calls on the same stub arrive in order. */
	private flush() {
		if (this.flushTimer) clearTimeout(this.flushTimer);
		this.flushTimer = undefined;
		this.flushQueued = false;
		if (!this.outbox.size) return;
		this.lastFlush = Date.now();
		const boxes = this.outbox;
		this.outbox = new Map();
		for (const [id, box] of boxes) {
			const flags = box.channelMessage.every(Boolean) ? true : box.channelMessage.some(Boolean) ? box.channelMessage : false;
			this.stub(id)
				.deliver(box.lines, flags)
				.then(
					(alive) => !alive && this.prune(id),
					() => this.prune(id),
				);
		}
	}

	private prune(sessionId: string) {
		const m = this.members.get(sessionId);
		if (!m) return;
		this.removeMember(sessionId);
		this.broadcast([fmt(prefixOf(m), "QUIT", "Connection lost")]);
		this.afterLeave();
	}

	/** Set the topic; `except` gets the TOPIC line in the reply instead of via broadcast. */
	private setTopic(by: string, topic: string, except?: string): string[] {
		this.setMeta({ topic: clean(topic).slice(0, TOPICLEN), topicBy: by.split("!")[0], topicAt: Math.floor(Date.now() / 1000) });
		const line = fmt(by, "TOPIC", this.meta.name, this.meta.topic);
		this.broadcast([line], except);
		this.scheduleDirectoryUpdate();
		return except ? [line] : [];
	}

	/**
	 * The ChanServ level of a logged-in user. Access belongs to one registration
	 * of an account name (`accountId`), so if an account is dropped and someone
	 * else registers the name, they don't get what the old account had.
	 */
	private accessLevel(account: string | undefined, accountId: string | undefined): number {
		if (!account || !accountId || !this.registered) return Level.none;
		if (fold(account) === fold(this.meta.founder)) return accountId === this.meta.founderId ? Level.owner : Level.none;
		const row = this.ctx.storage.sql
			.exec<{ level: number }>("SELECT level FROM access WHERE folded = ? AND account_id = ?", fold(account), accountId)
			.toArray()[0];
		return row?.level ?? Level.none;
	}

	/** The level an account name is listed at, whoever holds the name now. Only for deciding who may edit the list. */
	private listedLevel(account: string): number {
		if (!this.registered) return Level.none;
		if (fold(account) === fold(this.meta.founder)) return Level.owner;
		const row = this.ctx.storage.sql.exec<{ level: number }>("SELECT level FROM access WHERE folded = ?", fold(account)).toArray()[0];
		return row?.level ?? Level.none;
	}

	/**
	 * A channel registered before accounts had registration ids stored only
	 * names. The first time it's used, its founder and access entries are tied
	 * to the accounts that hold those names now, unless that account was
	 * registered after the entry was made: then the entry was for an earlier,
	 * dropped registration of the name. Such an entry (or one whose account is
	 * gone) is removed, and such a founder matches nobody until a services
	 * admin uses SET FOUNDER. That also catches a founder who was set with SET
	 * FOUNDER to an account newer than the channel, which can't be told apart.
	 */
	private async bindLegacy(): Promise<void> {
		if (!this.registered || this.meta.founderId) return;
		const sql = this.ctx.storage.sql;
		const rows = sql
			.exec<{ folded: string; account: string; added_at: number }>("SELECT folded, account, added_at FROM access WHERE account_id = ''")
			.toArray();
		const accounts = [this.meta.founder, ...rows.map((r) => r.account)];
		let infos: ({ instance: string; registeredAt: number } | null)[];
		try {
			infos = await Promise.all(accounts.map((a) => this.env.ACCOUNTS.getByName(fold(a)).info()));
		} catch {
			return; // tried again on the next use; until then nobody has access
		}
		if (!this.registered || this.meta.founderId) return; // done, or dropped, while the accounts were being looked up
		rows.forEach((r, i) => {
			const info = infos[i + 1];
			if (info && info.registeredAt <= r.added_at) sql.exec("UPDATE access SET account_id = ? WHERE folded = ? AND account_id = ''", info.instance, r.folded);
			else sql.exec("DELETE FROM access WHERE folded = ? AND account_id = ''", r.folded);
		});
		const founder = infos[0];
		const kept = !!founder && founder.registeredAt <= this.meta.registeredAt;
		this.setMeta({ founderId: kept ? founder.instance : NO_ACCOUNT });
		if (!kept) {
			this.snotice(
				"j",
				`Channel ${this.meta.name} has no usable founder: the account ${this.meta.founder} ${founder ? "was registered after the channel" : "no longer exists"}. ` +
					`A services admin can /msg ChanServ SET ${this.meta.name} FOUNDER <account>, or DROP it.`,
			);
		}
	}

	private listEntries(type: ListType): ListEntry[] {
		return this.ctx.storage.sql
			.exec<{ mask: string; set_by: string; set_at: number }>("SELECT mask, set_by, set_at FROM lists WHERE type = ? ORDER BY set_at", type)
			.toArray()
			.map((r) => ({ mask: r.mask, setBy: r.set_by, setAt: r.set_at }));
	}

	/** Extbans: ~account:<mask> (~a:), ~realname:<mask> (~r:), ~quiet:<mask> (~q:, blocks speaking only). */
	private matchEntry(mask: string, m: MemberInfo, forJoin = false): boolean {
		if (mask.startsWith("~")) {
			const colon = mask.indexOf(":");
			const kind = mask.slice(1, colon);
			const value = mask.slice(colon + 1);
			switch (kind) {
				case "a":
				case "account":
					return !!m.account && matchMask(value, m.account);
				case "r":
				case "realname":
					return matchMask(value, m.realname);
				case "q":
				case "quiet":
					return !forJoin && this.matchEntry(normalizeMask(value), m);
				default:
					return false;
			}
		}
		return matchMask(mask, prefixOf(m));
	}

	private matchesList(type: ListType, m: MemberInfo, forJoin = false) {
		return this.listEntries(type).some((e) => this.matchEntry(e.mask, m, forJoin));
	}

	private isBanned(m: MemberInfo, forJoin: boolean) {
		return this.matchesList("b", m, forJoin) && !this.matchesList("e", m, forJoin);
	}

	private isSecret() {
		return this.has("s") || this.has("p");
	}

	private stub(sessionId: string) {
		let stub = this.sessionStubs.get(sessionId);
		if (!stub) {
			stub = this.env.SESSIONS.get(this.env.SESSIONS.idFromString(sessionId));
			this.sessionStubs.set(sessionId, stub);
		}
		return stub;
	}

	private findByNick(nick: string) {
		const f = fold(nick);
		for (const m of this.members.values()) if (fold(m.nick) === f) return m;
		return undefined;
	}

	private putMember(m: Member) {
		this.members.set(m.sessionId, m);
		this.ctx.storage.sql.exec("INSERT OR REPLACE INTO roster (session_id, data) VALUES (?, ?)", m.sessionId, JSON.stringify(m));
	}

	private removeMember(sessionId: string) {
		const ws = this.sockets.get(sessionId);
		if (ws) {
			this.sockets.delete(sessionId);
			// Lines already written (this member's own KICK, say) arrive before the close.
			ws.close(CHANNEL_LEFT, "Left");
		}
		this.members.delete(sessionId);
		this.sessionStubs.delete(sessionId);
		this.ctx.storage.sql.exec("DELETE FROM roster WHERE session_id = ?", sessionId);
	}

	/**
	 * When the last member leaves, an unregistered channel ceases to exist
	 * (classic IRC). Registered and +P channels keep their settings.
	 */
	private afterLeave() {
		if (this.members.size > 0) {
			this.scheduleDirectoryUpdate();
			return;
		}
		const name = this.meta.name;
		if (this.directoryTimer) clearTimeout(this.directoryTimer);
		this.directoryTimer = undefined;
		this.ctx.storage.sql.exec("DELETE FROM invites");
		if (this.registered || this.has("P")) {
			if (!this.meta.keeptopic && !this.has("P")) this.setMeta({ topic: "", topicBy: "", topicAt: 0 });
		} else {
			this.ctx.storage.sql.exec("DELETE FROM roster");
			this.ctx.storage.sql.exec("DELETE FROM meta");
			this.ctx.storage.sql.exec("DELETE FROM lists");
			this.ctx.storage.sql.exec("DELETE FROM access");
			this.meta = { ...DEFAULT_META };
		}
		this.env.DIRECTORY.getByName("global").remove(fold(name)).catch(() => {});
	}

	private reset(name: string) {
		this.meta = { ...DEFAULT_META };
		this.setMeta({ ...DEFAULT_META, name, createdAt: Date.now() });
	}

	private setMeta(patch: Partial<Meta>) {
		Object.assign(this.meta, patch);
		for (const [k, v] of Object.entries(patch)) {
			this.ctx.storage.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)", k, JSON.stringify(v));
		}
	}

	private snotice(mask: string, text: string) {
		this.env.NETWORK.getByName("global").snotice(mask, text).catch(() => {});
	}

	/**
	 * Tell the directory (LIST) about a change. A small channel does so every time, so its
	 * LIST entry is exact. In a bigger one the first change after a quiet spell goes at once
	 * and the ones that follow closely are coalesced, so a busy channel doesn't hammer the
	 * directory. `now` skips the wait, for a change that mustn't lag (the channel became secret).
	 */
	private scheduleDirectoryUpdate(now = false) {
		const push = () => {
			if (this.directoryTimer) clearTimeout(this.directoryTimer);
			this.directoryTimer = undefined;
			if (!this.members.size) return;
			this.lastDirectoryPush = Date.now();
			this.directoryPush = this.env.DIRECTORY.getByName("global")
				.upsert({
					name: this.meta.name, users: this.members.size, topic: this.meta.topic, modes: this.meta.flags, secret: this.isSecret(),
					createdAt: Math.floor(this.meta.createdAt / 1000), topicAt: this.meta.topicAt,
				})
				.catch(() => {});
		};
		const wait = this.lastDirectoryPush + DIRECTORY_COALESCE_MS - Date.now();
		if (now || wait <= 0 || this.members.size <= SMALL_CHANNEL) return push();
		this.directoryTimer ??= setTimeout(push, wait);
	}

	private modeString(showKey: boolean) {
		let str = "+" + this.meta.flags;
		const params: string[] = [];
		if (this.meta.key) {
			str += "k";
			params.push(showKey ? this.meta.key : "*");
		}
		if (this.meta.limit) {
			str += "l";
			params.push(String(this.meta.limit));
		}
		return { str, params };
	}

	private mlockString() {
		return (this.meta.mlockOn ? `+${this.meta.mlockOn}` : "") + (this.meta.mlockOff ? `-${this.meta.mlockOff}` : "");
	}

	private topicLines(nick: string) {
		const s = this.server;
		return [
			fmt(s, "332", nick, this.meta.name, this.meta.topic),
			fmt(s, "333", nick, this.meta.name, this.meta.topicBy, String(this.meta.topicAt)),
		];
	}

	private namesLines(actor: Actor) {
		const s = this.server;
		const symbol = this.has("s") ? "@" : this.has("p") ? "*" : "=";
		const names = [...this.members.values()].map(
			(m) => rankPrefix(m.ranks, actor.multiPrefix) + (actor.userhostInNames ? prefixOf(m) : m.nick),
		);
		return [
			...chunkWords(names).map((chunk) => fmt(s, "353", actor.nick, symbol, this.meta.name, chunk)),
			fmt(s, "366", actor.nick, this.meta.name, "End of /NAMES list."),
		];
	}
}

function fail(...lines: string[]): Reply {
	return { ok: false, lines };
}

function sortRanks(r: string) {
	return RANK_MODES.split("").filter((m) => r.includes(m)).join("");
}

function stripActor(a: Actor): MemberInfo {
	const { multiPrefix: _m, userhostInNames: _u, ...rest } = a;
	return rest;
}

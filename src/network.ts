import { DurableObject } from "cloudflare:workers";
import { OPER_CLASSES } from "./modes.ts";
import { fold, matchMask, MAX_WHO_MASK } from "./protocol.ts";
import type { OnlineInfo, Xline } from "./types.ts";

type OnlineRow = {
	session_id: string;
	nick: string;
	user: string;
	host: string;
	ip: string;
	realname: string;
	umodes: string;
	oper_class: string | null;
	snomask: string | null;
	account: string | null;
	connected_at: number;
}

/**
 * NickServ email limits, per rolling hour. Confirmation and reset emails are
 * counted apart: anyone can have a confirmation sent to any address (by
 * registering a nick with it), and that mustn't use up the allowance for
 * resets, which only ever go to an address its owner confirmed. The reset
 * allowance per address is above what strangers can trigger for one account
 * in a day (see Account), so they can't fill it.
 */
const MAIL_WINDOW_MS = 3600_000;
const MAIL_PER_ADDRESS: Record<MailKind, number> = { verify: 5, reset: 8 };
const MAIL_PER_NETWORK = 300;
type MailKind = "verify" | "reset";

/**
 * The network's control plane: one object for things that are inherently
 * global but rare compared with chat traffic. It tracks who is online (for
 * LUSERS, WHO masks and applying new bans), IRC operator grants,
 * server-side bans (G/K/Z-lines, shuns, Q-lines), and fans out server
 * notices and WALLOPS. Channel messages never pass through here.
 */
export class NetworkState extends DurableObject<Env> {
	private stubs = new Map<string, DurableObjectStub<import("./session.ts").IrcSession>>();

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		const sql = ctx.storage.sql;
		sql.exec(`CREATE TABLE IF NOT EXISTS online (
			session_id TEXT PRIMARY KEY, nick TEXT NOT NULL, user TEXT NOT NULL, host TEXT NOT NULL, ip TEXT NOT NULL,
			realname TEXT NOT NULL, umodes TEXT NOT NULL, oper_class TEXT, snomask TEXT, account TEXT, connected_at INTEGER NOT NULL)`);
		sql.exec("CREATE INDEX IF NOT EXISTS online_oper ON online (oper_class)");
		sql.exec(`CREATE TABLE IF NOT EXISTS opers (
			folded TEXT PRIMARY KEY, account TEXT NOT NULL, class TEXT NOT NULL, added_by TEXT NOT NULL, added_at INTEGER NOT NULL)`);
		try {
			// Which registration of the account name a grant is for (see Account). "" on grants from earlier versions.
			sql.exec("ALTER TABLE opers ADD COLUMN account_id TEXT NOT NULL DEFAULT ''");
		} catch {
			// already present
		}
		sql.exec(`CREATE TABLE IF NOT EXISTS xlines (
			type TEXT NOT NULL, folded TEXT NOT NULL, mask TEXT NOT NULL, reason TEXT NOT NULL,
			set_by TEXT NOT NULL, set_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY (type, folded))`);
		sql.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
		sql.exec("CREATE TABLE IF NOT EXISTS mail_log (address TEXT NOT NULL, at INTEGER NOT NULL)");
		sql.exec("CREATE INDEX IF NOT EXISTS mail_log_address ON mail_log (address, at)");
		try {
			sql.exec("ALTER TABLE mail_log ADD COLUMN kind TEXT NOT NULL DEFAULT 'verify'");
		} catch {
			// already present
		}
		if (!this.getMeta("boot")) this.setMeta("boot", String(Date.now()));
	}

	// ── outgoing email ────────────────────────────────────────────────────────

	/**
	 * Reserve one NickServ email to this address. Per-account limits live in
	 * each Account; this is the cross-account backstop so nobody can register
	 * a pile of nicks to flood someone's inbox, plus a network-wide ceiling.
	 */
	async mailQuota(address: string, kind: MailKind): Promise<boolean> {
		const sql = this.ctx.storage.sql;
		const now = Date.now();
		const folded = address.toLowerCase();
		sql.exec("DELETE FROM mail_log WHERE at < ?", now - MAIL_WINDOW_MS);
		const toAddress = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM mail_log WHERE address = ? AND kind = ?", folded, kind).one().n;
		const total = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM mail_log WHERE kind = ?", kind).one().n;
		if (toAddress >= MAIL_PER_ADDRESS[kind] || total >= MAIL_PER_NETWORK) return false;
		sql.exec("INSERT INTO mail_log (address, at, kind) VALUES (?, ?, ?)", folded, now, kind);
		return true;
	}

	// ── presence ──────────────────────────────────────────────────────────────

	/** Called when a client finishes registration. Returns a matching ban, if any. */
	async register(sessionId: string, info: OnlineInfo): Promise<{ ban?: Xline; shunned: boolean }> {
		const ban = this.findXline(["G", "K"], [`${info.user}@${info.host}`, `${info.user}@${info.ip}`]) ?? this.findXline(["Z"], [info.ip]);
		if (ban) return { ban, shunned: false };
		const shunned = !!this.findXline(["S"], [`${info.user}@${info.host}`, `${info.user}@${info.ip}`]);
		this.ctx.storage.sql.exec(
			`INSERT OR REPLACE INTO online (session_id, nick, user, host, ip, realname, umodes, oper_class, snomask, account, connected_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			sessionId, info.nick, info.user, info.host, info.ip, info.realname, info.umodes,
			info.operClass ?? null, info.snomask ?? null, info.account ?? null, Date.now(),
		);
		const users = this.count();
		if (users > Number(this.getMeta("max") ?? 0)) this.setMeta("max", String(users));
		return { shunned };
	}

	async disconnect(sessionId: string): Promise<void> {
		this.ctx.storage.sql.exec("DELETE FROM online WHERE session_id = ?", sessionId);
		this.stubs.delete(sessionId);
	}

	async update(sessionId: string, patch: Partial<OnlineInfo>): Promise<void> {
		const cols: Record<keyof OnlineInfo, string> = {
			nick: "nick", user: "user", host: "host", ip: "ip", realname: "realname", umodes: "umodes",
			operClass: "oper_class", snomask: "snomask", account: "account",
		};
		for (const [k, v] of Object.entries(patch)) {
			const col = cols[k as keyof OnlineInfo];
			if (col) this.ctx.storage.sql.exec(`UPDATE online SET ${col} = ? WHERE session_id = ?`, v || null, sessionId);
		}
	}

	async lusers(): Promise<{ users: number; invisible: number; opers: number; max: number; bootAt: number }> {
		const sql = this.ctx.storage.sql;
		const one = (q: string) => sql.exec<{ n: number }>(q).one().n;
		return {
			users: one("SELECT COUNT(*) AS n FROM online"),
			invisible: one("SELECT COUNT(*) AS n FROM online WHERE umodes LIKE '%i%'"),
			opers: one("SELECT COUNT(*) AS n FROM online WHERE oper_class IS NOT NULL AND umodes NOT LIKE '%H%'"),
			max: Number(this.getMeta("max") ?? 0),
			bootAt: Number(this.getMeta("boot")),
		};
	}

	/** WHO with a mask: matches nick, nick!user@host, host or realname. */
	async findOnline(mask: string, includeInvisible: boolean, limit = 100): Promise<(OnlineInfo & { sessionId: string })[]> {
		const out: (OnlineInfo & { sessionId: string })[] = [];
		if (mask.length > MAX_WHO_MASK) return out;
		for (const r of this.ctx.storage.sql.exec<OnlineRow>("SELECT * FROM online")) {
			if (!includeInvisible && r.umodes.includes("i")) continue;
			const full = `${r.nick}!${r.user}@${r.host}`;
			if (![r.nick, full, r.host, r.realname].some((v) => matchMask(mask, v))) continue;
			out.push(toInfo(r));
			if (out.length >= limit) break;
		}
		return out;
	}

	// ── operators ─────────────────────────────────────────────────────────────

	/**
	 * The oper grant for an account name, with the id of the registration it was
	 * given to. A grant only counts for that registration: if the account is
	 * dropped and the name registered again, the new owner doesn't inherit it.
	 */
	async operGrantFor(account: string): Promise<{ class: string; accountId: string } | null> {
		const sql = this.ctx.storage.sql;
		const row = sql
			.exec<{ class: string; account_id: string; added_at: number }>("SELECT class, account_id, added_at FROM opers WHERE folded = ?", fold(account))
			.toArray()[0];
		if (!row) return null;
		if (row.account_id) return { class: row.class, accountId: row.account_id };
		// A grant from before ids existed: tie it to the account that has the name now. If there is
		// none, or it was registered after the grant was made (so the grant was for an earlier,
		// dropped registration of the name), the grant is removed.
		const info = await this.env.ACCOUNTS.getByName(fold(account)).info();
		if (!info || info.registeredAt > row.added_at) {
			sql.exec("DELETE FROM opers WHERE folded = ? AND account_id = ''", fold(account));
			return null;
		}
		sql.exec("UPDATE opers SET account_id = ? WHERE folded = ? AND account_id = ''", info.instance, fold(account));
		return { class: row.class, accountId: info.instance };
	}

	async operGrant(account: string, accountId: string, operClass: string, by: string): Promise<boolean> {
		if (!(operClass in OPER_CLASSES) || !accountId) return false;
		const sql = this.ctx.storage.sql;
		const before = sql.exec<{ class: string; account_id: string }>("SELECT class, account_id FROM opers WHERE folded = ?", fold(account)).toArray()[0];
		sql.exec(
			"INSERT OR REPLACE INTO opers (folded, account, class, added_by, added_at, account_id) VALUES (?, ?, ?, ?, ?, ?)",
			fold(account), account, operClass, by, Date.now(), accountId,
		);
		// A changed grant doesn't leave the old class in a live session: they OPER again to get the new one.
		if (before && (before.class !== operClass || before.account_id !== accountId)) await this.dropLiveOper(account);
		return true;
	}

	/** Remove a grant, and take oper status away from every session that is using it. */
	async operRevoke(account: string): Promise<{ removed: boolean; deopered: number }> {
		const removed = this.ctx.storage.sql.exec("DELETE FROM opers WHERE folded = ?", fold(account)).rowsWritten > 0;
		return { removed, deopered: removed ? await this.dropLiveOper(account) : 0 };
	}

	/**
	 * Ask every online oper to give up a grant. The grant's name is in the
	 * session (operName), not in online.account: a client can OPER with a grant
	 * without being logged in to that account, so every oper is asked.
	 */
	private async dropLiveOper(account: string): Promise<number> {
		const rows = this.ctx.storage.sql.exec<OnlineRow>("SELECT * FROM online WHERE oper_class IS NOT NULL").toArray();
		const results = await Promise.allSettled(rows.map((r) => this.stub(r.session_id).revokeOper(account)));
		return results.filter((r) => r.status === "fulfilled" && r.value).length;
	}

	/** An account was dropped: log out the sessions that were identified to that registration of it. */
	async logoutAccount(account: string, accountId: string): Promise<number> {
		const folded = fold(account);
		const rows = this.ctx.storage.sql
			.exec<OnlineRow>("SELECT * FROM online WHERE account IS NOT NULL")
			.toArray()
			.filter((r) => fold(r.account ?? "") === folded);
		const results = await Promise.allSettled(rows.map((r) => this.stub(r.session_id).accountDropped(account, accountId)));
		return results.filter((r) => r.status === "fulfilled" && r.value).length;
	}

	async operList(): Promise<{ account: string; class: string; addedBy: string; addedAt: number }[]> {
		return this.ctx.storage.sql
			.exec<{ account: string; class: string; added_by: string; added_at: number }>("SELECT * FROM opers ORDER BY account")
			.toArray()
			.map((r) => ({ account: r.account, class: r.class, addedBy: r.added_by, addedAt: r.added_at }));
	}

	async opersOnline(): Promise<OnlineInfo[]> {
		return this.ctx.storage.sql.exec<OnlineRow>("SELECT * FROM online WHERE oper_class IS NOT NULL").toArray().map(toInfo);
	}

	// ── server bans ───────────────────────────────────────────────────────────

	/** Add or replace a ban and apply it to users already online. */
	async addXline(x: Xline): Promise<{ replaced: boolean; affected: number }> {
		const replaced =
			this.ctx.storage.sql.exec("SELECT 1 FROM xlines WHERE type = ? AND folded = ?", x.type, fold(x.mask)).toArray().length > 0;
		this.ctx.storage.sql.exec(
			"INSERT OR REPLACE INTO xlines (type, folded, mask, reason, set_by, set_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
			x.type, fold(x.mask), x.mask, x.reason, x.setBy, x.setAt, x.expiresAt,
		);
		let affected = 0;
		if (x.type !== "Q") {
			for (const r of this.ctx.storage.sql.exec<OnlineRow>("SELECT * FROM online").toArray()) {
				const subjects = x.type === "Z" ? [r.ip] : [`${r.user}@${r.host}`, `${r.user}@${r.ip}`];
				if (!subjects.some((s) => matchMask(x.mask, s))) continue;
				if (r.oper_class) continue; // never ban active opers by accident
				affected++;
				const stub = this.stub(r.session_id);
				if (x.type === "S") stub.setShun(true).catch(() => {});
				else stub.kill(`${XLINE_NAMES[x.type]}: ${x.reason}`, this.env.SERVER_NAME, true).catch(() => {});
			}
		}
		return { replaced, affected }; // bans expire lazily, whenever they're checked
	}

	async delXline(type: Xline["type"], mask: string): Promise<boolean> {
		const removed = this.ctx.storage.sql.exec("DELETE FROM xlines WHERE type = ? AND folded = ?", type, fold(mask)).rowsWritten > 0;
		if (removed && type === "S") {
			for (const r of this.ctx.storage.sql.exec<OnlineRow>("SELECT * FROM online").toArray()) {
				if ([`${r.user}@${r.host}`, `${r.user}@${r.ip}`].some((s) => matchMask(mask, s))) this.stub(r.session_id).setShun(false).catch(() => {});
			}
		}
		return removed;
	}

	async listXlines(types: string): Promise<Xline[]> {
		this.expireXlines();
		return this.ctx.storage.sql
			.exec<{ type: Xline["type"]; mask: string; reason: string; set_by: string; set_at: number; expires_at: number }>(
				"SELECT * FROM xlines ORDER BY type, set_at",
			)
			.toArray()
			.filter((r) => types.includes(r.type))
			.map((r) => ({ type: r.type, mask: r.mask, reason: r.reason, setBy: r.set_by, setAt: r.set_at, expiresAt: r.expires_at }));
	}

	/**
	 * Q-lines: forbidden nicks. With `ip` (a connection that hasn't registered
	 * yet), a Z-line on the address is reported as well, so a banned address
	 * can't hold a nick while it puts off registering.
	 */
	async checkNick(nick: string, ip?: string): Promise<Xline | null> {
		return (ip ? this.findXline(["Z"], [ip]) : undefined) ?? this.findXline(["Q"], [nick]) ?? null;
	}

	// ── notices ───────────────────────────────────────────────────────────────

	/** Server notice to opers whose snomask includes `letter`. */
	async snotice(letter: string, text: string): Promise<void> {
		const told: Promise<unknown>[] = [];
		for (const r of this.ctx.storage.sql.exec<OnlineRow>("SELECT * FROM online WHERE oper_class IS NOT NULL AND snomask IS NOT NULL").toArray()) {
			if (!r.snomask?.includes(letter)) continue;
			const sent = this.stub(r.session_id).serverNotice(text);
			this.prunePromise(r.session_id, sent);
			told.push(sent);
		}
		await Promise.allSettled(told);
	}

	/** GLOBOPS / LOCOPS: to every online oper. */
	async operNotice(text: string): Promise<void> {
		for (const r of this.ctx.storage.sql.exec<OnlineRow>("SELECT * FROM online WHERE oper_class IS NOT NULL").toArray()) {
			this.prunePromise(r.session_id, this.stub(r.session_id).serverNotice(text));
		}
	}

	/** WALLOPS: to every user with +w. */
	async wallops(prefix: string, text: string): Promise<void> {
		const line = `:${prefix} WALLOPS :${text}`;
		for (const r of this.ctx.storage.sql.exec<OnlineRow>("SELECT * FROM online WHERE umodes LIKE '%w%'").toArray()) {
			this.prunePromise(r.session_id, this.stub(r.session_id).deliver([line]));
		}
	}

	/** OperServ GLOBAL: a notice to everyone online. */
	async globalNotice(from: string, text: string): Promise<number> {
		const rows = this.ctx.storage.sql.exec<OnlineRow>("SELECT * FROM online").toArray();
		for (const r of rows) this.prunePromise(r.session_id, this.stub(r.session_id).deliver([`:${from} NOTICE ${r.nick} :${text}`]));
		return rows.length;
	}

	// ── housekeeping ──────────────────────────────────────────────────────────

	// There's no periodic liveness sweep: it would wake every hibernating
	// session every few minutes. Sessions remove themselves when they close,
	// a session whose gateway vanished tears itself down the next time it's
	// called (or when the gateway reports it), and any delivery that finds a
	// session gone removes its row here.

	/** Alarms scheduled by earlier versions: just expire bans, and don't reschedule. */
	async alarm(): Promise<void> {
		this.expireXlines();
	}

	private prunePromise(sessionId: string, delivery: Promise<boolean>) {
		delivery.then(
			async (alive) => {
				if (!alive) await this.disconnect(sessionId);
			},
			() => this.disconnect(sessionId),
		);
	}

	private expireXlines() {
		this.ctx.storage.sql.exec("DELETE FROM xlines WHERE expires_at > 0 AND expires_at < ?", Date.now());
	}

	private findXline(types: Xline["type"][], subjects: string[]): Xline | undefined {
		this.expireXlines();
		for (const r of this.ctx.storage.sql
			.exec<{ type: Xline["type"]; mask: string; reason: string; set_by: string; set_at: number; expires_at: number }>("SELECT * FROM xlines")
			.toArray()) {
			if (!types.includes(r.type)) continue;
			if (subjects.some((s) => s && matchMask(r.mask, s)))
				return { type: r.type, mask: r.mask, reason: r.reason, setBy: r.set_by, setAt: r.set_at, expiresAt: r.expires_at };
		}
		return undefined;
	}

	private count() {
		return this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM online").one().n;
	}

	private stub(sessionId: string) {
		let stub = this.stubs.get(sessionId);
		if (!stub) {
			stub = this.env.SESSIONS.get(this.env.SESSIONS.idFromString(sessionId));
			this.stubs.set(sessionId, stub);
		}
		return stub;
	}

	private getMeta(k: string) {
		return this.ctx.storage.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", k).toArray()[0]?.v;
	}

	private setMeta(k: string, v: string) {
		this.ctx.storage.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)", k, v);
	}
}

export const XLINE_NAMES: Record<Xline["type"], string> = { G: "G-Lined", K: "K-Lined", Z: "Z-Lined", S: "Shunned", Q: "Q-Lined" };

function toInfo(r: OnlineRow): OnlineInfo & { sessionId: string } {
	return {
		sessionId: r.session_id,
		nick: r.nick,
		user: r.user,
		host: r.host,
		ip: r.ip,
		realname: r.realname,
		umodes: r.umodes,
		operClass: r.oper_class ?? undefined,
		snomask: r.snomask ?? undefined,
		account: r.account ?? undefined,
	};
}

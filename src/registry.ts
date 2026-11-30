import { DurableObject } from "cloudflare:workers";
import { fold, hash32 } from "./protocol.ts";
import type { ChannelListing } from "./types.ts";

export const NICK_SHARDS = 32;

export function nickShard(env: Env, nick: string) {
	return env.NICKS.getByName(`shard-${hash32(fold(nick)) % NICK_SHARDS}`);
}

export type WhowasEntry = {
	nick: string;
	user: string;
	host: string;
	realname: string;
	at: number;
}

export interface Presence {
	nick: string;
	user: string;
	host: string;
	signonAt: number;
}

export type WatchKind = "watch" | "monitor";

/**
 * Maps casefolded nicks to the IrcSession that owns them. Sharded by hash so
 * nick traffic spreads across many objects instead of one global bottleneck.
 * Each shard also keeps WHOWAS history and WATCH/MONITOR subscriptions for
 * the nicks it owns, so presence notifications are sent from one place.
 */
export class NickRegistry extends DurableObject<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		const sql = ctx.storage.sql;
		sql.exec(`CREATE TABLE IF NOT EXISTS nicks (
			folded TEXT PRIMARY KEY, nick TEXT NOT NULL, session_id TEXT NOT NULL,
			user TEXT NOT NULL DEFAULT '', host TEXT NOT NULL DEFAULT '', signon_at INTEGER NOT NULL DEFAULT 0)`);
		for (const col of ["user TEXT NOT NULL DEFAULT ''", "host TEXT NOT NULL DEFAULT ''", "signon_at INTEGER NOT NULL DEFAULT 0"]) {
			try {
				sql.exec(`ALTER TABLE nicks ADD COLUMN ${col}`); // upgrade tables from earlier versions
			} catch {
				// already present
			}
		}
		sql.exec(`CREATE TABLE IF NOT EXISTS whowas (
			folded TEXT NOT NULL, nick TEXT NOT NULL, user TEXT NOT NULL, host TEXT NOT NULL, realname TEXT NOT NULL, at INTEGER NOT NULL)`);
		sql.exec("CREATE INDEX IF NOT EXISTS whowas_folded ON whowas (folded, at)");
		sql.exec(`CREATE TABLE IF NOT EXISTS watchers (
			folded TEXT NOT NULL, session_id TEXT NOT NULL, kind TEXT NOT NULL, PRIMARY KEY (folded, session_id, kind))`);
	}

	/**
	 * Claim a nick for a session. If someone else holds it, ask that session if
	 * it is still alive; stale claims from crashed connections are taken over.
	 */
	async claim(nick: string, sessionId: string): Promise<boolean> {
		const folded = fold(nick);
		const holder = this.lookupRow(folded);
		if (holder && holder.session_id !== sessionId) {
			let alive = false;
			try {
				alive = await this.session(holder.session_id).holdsNick(folded);
			} catch {
				alive = false;
			}
			// Re-check: another claim may have landed while we awaited the liveness probe.
			const now = this.lookupRow(folded);
			if (alive || (now && now.session_id !== holder.session_id && now.session_id !== sessionId)) return false;
		}
		this.ctx.storage.sql.exec(
			"INSERT OR REPLACE INTO nicks (folded, nick, session_id) VALUES (?, ?, ?)",
			folded, nick, sessionId,
		);
		return true;
	}

	/** The user is now visibly online under this nick: notify WATCH/MONITOR subscribers. */
	async announce(nick: string, sessionId: string, user: string, host: string, notify = true): Promise<void> {
		const folded = fold(nick);
		const now = Math.floor(Date.now() / 1000);
		this.ctx.storage.sql.exec(
			"UPDATE nicks SET nick = ?, user = ?, host = ?, signon_at = ? WHERE folded = ? AND session_id = ?",
			nick, user, host, now, folded, sessionId,
		);
		if (notify) await this.notifyWatchers(folded, true, { nick, user, host, signonAt: now });
	}

	async release(nick: string, sessionId: string, whowas?: Omit<WhowasEntry, "at" | "nick">): Promise<void> {
		const folded = fold(nick);
		const row = this.lookupRow(folded);
		if (!row || row.session_id !== sessionId) return;
		this.ctx.storage.sql.exec("DELETE FROM nicks WHERE folded = ? AND session_id = ?", folded, sessionId);
		if (whowas) {
			const sql = this.ctx.storage.sql;
			sql.exec(
				"INSERT INTO whowas (folded, nick, user, host, realname, at) VALUES (?, ?, ?, ?, ?, ?)",
				folded, row.nick, whowas.user, whowas.host, whowas.realname, Math.floor(Date.now() / 1000),
			);
			sql.exec(
				"DELETE FROM whowas WHERE folded = ? AND rowid NOT IN (SELECT rowid FROM whowas WHERE folded = ? ORDER BY at DESC LIMIT 10)",
				folded, folded,
			);
			await this.notifyWatchers(folded, false, { nick: row.nick, user: whowas.user, host: whowas.host, signonAt: Math.floor(Date.now() / 1000) });
		}
	}

	async lookup(nick: string): Promise<string | null> {
		return this.lookupRow(fold(nick))?.session_id ?? null;
	}

	async presence(nick: string): Promise<Presence | null> {
		const r = this.lookupRow(fold(nick));
		return r && r.signon_at ? { nick: r.nick, user: r.user, host: r.host, signonAt: r.signon_at } : null;
	}

	async whowas(nick: string, count = 10): Promise<WhowasEntry[]> {
		return this.ctx.storage.sql
			.exec<WhowasEntry>("SELECT nick, user, host, realname, at FROM whowas WHERE folded = ? ORDER BY at DESC LIMIT ?", fold(nick), count)
			.toArray();
	}

	/** Subscribe (or unsubscribe) a session to presence changes for a nick. Returns current presence. */
	async watch(nick: string, sessionId: string, kind: WatchKind, add: boolean): Promise<Presence | null> {
		const folded = fold(nick);
		if (add) this.ctx.storage.sql.exec("INSERT OR IGNORE INTO watchers (folded, session_id, kind) VALUES (?, ?, ?)", folded, sessionId, kind);
		else this.ctx.storage.sql.exec("DELETE FROM watchers WHERE folded = ? AND session_id = ? AND kind = ?", folded, sessionId, kind);
		return this.presence(nick);
	}

	/**
	 * Show a line about a nick (it went away, logged in, changed host or real name) to the
	 * sessions that MONITOR it. Their gateways drop it unless the client negotiated
	 * extended-monitor, and show it once if it also arrives through a shared channel.
	 */
	async tellMonitors(nick: string, line: string, event: string): Promise<void> {
		const rows = this.ctx.storage.sql
			.exec<{ session_id: string }>("SELECT session_id FROM watchers WHERE folded = ? AND kind = 'monitor'", fold(nick))
			.toArray();
		await Promise.allSettled(rows.map((r) => this.session(r.session_id).deliver([line], false, event)));
	}

	/** Tell the sessions watching a nick that it came or went. Waits until they have all been told. */
	private async notifyWatchers(folded: string, online: boolean, p: Presence) {
		const rows = this.ctx.storage.sql
			.exec<{ session_id: string; kind: WatchKind }>("SELECT session_id, kind FROM watchers WHERE folded = ?", folded)
			.toArray();
		await Promise.allSettled(
			rows.map((r) =>
				this.session(r.session_id)
					.watchEvent(r.kind, online, p)
					.then((alive) => {
						if (!alive) this.ctx.storage.sql.exec("DELETE FROM watchers WHERE session_id = ?", r.session_id);
					}),
			),
		);
	}

	private session(id: string) {
		return this.env.SESSIONS.get(this.env.SESSIONS.idFromString(id));
	}

	private lookupRow(folded: string) {
		return this.ctx.storage.sql
			.exec<{ nick: string; session_id: string; user: string; host: string; signon_at: number }>(
				"SELECT nick, session_id, user, host, signon_at FROM nicks WHERE folded = ?",
				folded,
			)
			.toArray()[0];
	}
}

/** Index of live channels for LIST. Channels push coalesced updates here. */
export class ChannelDirectory extends DurableObject<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS channels (
			folded TEXT PRIMARY KEY, name TEXT NOT NULL, users INTEGER NOT NULL, topic TEXT NOT NULL,
			modes TEXT NOT NULL DEFAULT '', secret INTEGER NOT NULL DEFAULT 0)`);
		// Upgrade tables created by earlier versions.
		for (const col of [
			"modes TEXT NOT NULL DEFAULT ''",
			"secret INTEGER NOT NULL DEFAULT 0",
			"created_at INTEGER NOT NULL DEFAULT 0",
			"topic_at INTEGER NOT NULL DEFAULT 0",
		]) {
			try {
				ctx.storage.sql.exec(`ALTER TABLE channels ADD COLUMN ${col}`);
			} catch {
				// already present
			}
		}
	}

	async upsert(c: ChannelListing): Promise<void> {
		this.ctx.storage.sql.exec(
			"INSERT OR REPLACE INTO channels (folded, name, users, topic, modes, secret, created_at, topic_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
			fold(c.name), c.name, c.users, c.topic, c.modes ?? "", c.secret ? 1 : 0, c.createdAt ?? 0, c.topicAt ?? 0,
		);
	}

	async remove(folded: string): Promise<void> {
		this.ctx.storage.sql.exec("DELETE FROM channels WHERE folded = ?", folded);
	}

	async list(limit = 1000): Promise<ChannelListing[]> {
		return this.ctx.storage.sql
			.exec<{ name: string; users: number; topic: string; modes: string; secret: number; created_at: number; topic_at: number }>(
				"SELECT name, users, topic, modes, secret, created_at, topic_at FROM channels ORDER BY users DESC LIMIT ?",
				limit,
			)
			.toArray()
			.map((r) => ({ name: r.name, users: r.users, topic: r.topic, modes: r.modes, secret: r.secret === 1, createdAt: r.created_at, topicAt: r.topic_at }));
	}

	async stats(): Promise<{ channels: number }> {
		return { channels: this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM channels").one().n };
	}
}

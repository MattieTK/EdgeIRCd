import { DurableObject } from "cloudflare:workers";
import {
	CODE_TTL_MS, type CodePurpose, emailChangedMail, hashCode, mailEnabled, MAX_CODE_ATTEMPTS, maskEmail, newCode,
	passwordChangedMail, resetMail, sendMail, verifyMail,
} from "./mail.ts";

const ITERATIONS = 100_000; // the Workers PBKDF2 maximum
/** Wrong passwords one requester may send before that requester (and nobody else) is locked out. */
const MAX_FAILURES = 8;
const LOCKOUT_MS = 5 * 60_000;
/**
 * Wrong passwords from all requesters together, within LOCKOUT_MS, after which the
 * account takes logins only from addresses that have logged in to it before.
 */
const GUARD_FAILURES = 40;
const KNOWN_REQUESTERS = 8;
/** A code is re-sent to the same address at most this often. */
const MAIL_COOLDOWN_MS = 60_000;
/** Confirmation emails an account sends a day (only its logged-in owner can ask for them). */
const MAIL_PER_DAY = 5;
/** Reset emails a day: for the account, and for any one requester. Anyone may ask for these. */
const RESET_MAIL_PER_DAY = 5;
const RESET_MAIL_PER_REQUESTER = 2;
/** Wrong codes are counted per requester for this long, in at most this many rows. */
const CODE_ATTEMPT_WINDOW_MS = 3600_000;
const MAX_ATTEMPT_ROWS = 500;

type AccountRow = {
	name: string;
	hash: string;
	email: string;
	email_verified: number;
	pending_email: string;
	registered_at: number;
	last_seen_at: number;
	mail_day: number;
	mail_count: number;
	reset_day: number;
	reset_count: number;
	instance: string;
}

type CodeRow = { purpose: string; hash: string; email: string; expires_at: number };

export interface AccountInfo {
	name: string;
	/** Identifies this registration of the name (see Account). Never shown to clients. */
	instance: string;
	email: string;
	emailVerified: boolean;
	pendingEmail: string;
	registeredAt: number;
	lastSeenAt: number;
}

/** The caller's login was to an earlier registration of this name, which has been dropped. */
export type Gone = { ok: false; gone: true; error: string };
const GONE: Gone = { ok: false, gone: true, error: "The account you were logged in to no longer exists." };

/** `own` is whether the caller is logged in to the account, and so may be shown the full address. */
export type MailResult = { ok: true; to: string; masked: string; own: boolean } | { ok: false; error: string; gone?: boolean };

/**
 * One Durable Object per NickServ account, addressed by the casefolded
 * account name (which is the nick it was registered with). Passwords are
 * stored as salted PBKDF2-SHA256 hashes.
 *
 * A name can be dropped and registered again by someone else, so each
 * registration gets a random `instance` id. Everything granted to an account
 * (a login, channel access, an oper grant) is tied to the id as well as the
 * name, and so ends when the account is dropped.
 *
 * Limits are counted per requester (the client's address, see requesterKey),
 * so one client can't lock the owner out or use up the owner's reset codes.
 * Wrong passwords lock out only the requester that sent them. If many
 * requesters fail in a short time, the account takes logins only from
 * addresses that have logged in before, until the failures age out.
 *
 * The account also owns its emailed codes (address confirmation and
 * password reset). Only a SHA-256 of each code is stored. A new code doesn't
 * replace the ones already sent, and wrong guesses don't cancel a code: they
 * count against the requester who made them.
 */
export class Account extends DurableObject<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		const sql = ctx.storage.sql;
		sql.exec(`CREATE TABLE IF NOT EXISTS account (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			name TEXT NOT NULL, hash TEXT NOT NULL, email TEXT NOT NULL,
			registered_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL,
			failures INTEGER NOT NULL DEFAULT 0, locked_until INTEGER NOT NULL DEFAULT 0)`);
		for (const col of [
			"email_verified INTEGER NOT NULL DEFAULT 0",
			"pending_email TEXT NOT NULL DEFAULT ''",
			"mail_day INTEGER NOT NULL DEFAULT 0",
			"mail_count INTEGER NOT NULL DEFAULT 0",
			"reset_day INTEGER NOT NULL DEFAULT 0",
			"reset_count INTEGER NOT NULL DEFAULT 0",
			"instance TEXT NOT NULL DEFAULT ''",
		]) {
			try {
				sql.exec(`ALTER TABLE account ADD COLUMN ${col}`); // upgrade accounts from earlier versions
			} catch {
				// already present
			}
		}
		// An account registered before instance ids existed gets one the first time it's loaded.
		sql.exec("UPDATE account SET instance = ? WHERE instance = ''", crypto.randomUUID());
		sql.exec(`CREATE TABLE IF NOT EXISTS mail_codes (
			purpose TEXT NOT NULL, hash TEXT NOT NULL, email TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY (purpose, hash))`);
		if (sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'codes'").toArray().length) {
			// Earlier versions kept one code per purpose.
			sql.exec("INSERT OR IGNORE INTO mail_codes (purpose, hash, email, expires_at) SELECT purpose, hash, email, expires_at FROM codes");
			sql.exec("DROP TABLE codes");
		}
		sql.exec("CREATE TABLE IF NOT EXISTS mail_cooldown (purpose TEXT PRIMARY KEY, address TEXT NOT NULL, at INTEGER NOT NULL)");
		sql.exec(`CREATE TABLE IF NOT EXISTS code_attempts (
			purpose TEXT NOT NULL, requester TEXT NOT NULL, attempts INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (purpose, requester))`);
		sql.exec("CREATE TABLE IF NOT EXISTS reset_requests (requester TEXT PRIMARY KEY, day INTEGER NOT NULL, count INTEGER NOT NULL)");
		sql.exec(`CREATE TABLE IF NOT EXISTS login_failures (
			requester TEXT PRIMARY KEY, failures INTEGER NOT NULL, first_at INTEGER NOT NULL, locked_until INTEGER NOT NULL DEFAULT 0)`);
		sql.exec("CREATE TABLE IF NOT EXISTS known_requesters (requester TEXT PRIMARY KEY, at INTEGER NOT NULL)");
	}

	private row(): AccountRow | undefined {
		return this.ctx.storage.sql.exec<AccountRow>("SELECT * FROM account WHERE id = 1").toArray()[0];
	}

	/** The row, but only for a caller that logged in to this registration of the name. */
	private held(instance: string | undefined): AccountRow | undefined {
		const row = this.row();
		return row && instance && row.instance === instance ? row : undefined;
	}

	async exists(): Promise<boolean> {
		return !!this.row();
	}

	/** Whether a login made with `instance` is still a login to this account. */
	async holds(instance: string | undefined): Promise<boolean> {
		return !!this.held(instance);
	}

	async register(name: string, password: string, email: string, requester = "unknown"): Promise<{ ok: boolean; instance?: string; error?: string }> {
		const taken = { ok: false, error: `Nickname ${name} is already registered.` };
		if (this.row()) return taken;
		const hash = await hashPassword(password);
		if (this.row()) return taken; // someone else registered it while the password was being hashed
		const now = Date.now();
		const instance = crypto.randomUUID(); // a later registration of the same name is a different account
		const sql = this.ctx.storage.sql;
		sql.exec(
			"INSERT INTO account (id, name, hash, email, registered_at, last_seen_at, instance) VALUES (1, ?, ?, ?, ?, ?, ?)",
			name, hash, email, now, now, instance,
		);
		this.clearState();
		this.remember(requester);
		return { ok: true, instance };
	}

	/** Check a password. `requester` is who is asking (see requesterKey): failures count against it alone. */
	async verify(password: string, requester = "unknown"): Promise<{ ok: boolean; name?: string; instance?: string; error?: string }> {
		const row = this.admit(requester);
		if ("error" in row) return { ok: false, error: row.error };
		if (!(await checkPassword(password, row.hash))) return { ok: false, error: "Invalid password." };
		return this.admitted(row, requester);
	}

	/**
	 * SCRAM-SHA-256 (RFC 5802, RFC 7677), first step: the salt and iteration count the client
	 * needs. The stored PBKDF2-SHA256 hash is exactly SCRAM's SaltedPassword, so the same
	 * stored value serves both PLAIN and SCRAM.
	 */
	async scramStart(): Promise<{ salt: string; iterations: number } | null> {
		const [algo, iterations, salt] = this.row()?.hash.split("$") ?? [];
		return algo === "pbkdf2-sha256" && salt ? { salt, iterations: Number(iterations) } : null;
	}

	/**
	 * SCRAM-SHA-256, last step: check the client's proof over `authMessage`. On success,
	 * `signature` is the server's proof that it knows the password too. Counts as a login
	 * attempt exactly like verify().
	 */
	async scramFinish(
		authMessage: string,
		proof: string,
		requester = "unknown",
	): Promise<{ ok: boolean; name?: string; instance?: string; signature?: string; error?: string }> {
		const row = this.admit(requester);
		if ("error" in row) return { ok: false, error: row.error };
		const wrong = { ok: false, error: "Invalid password." };
		const [algo, , , hash] = row.hash.split("$");
		if (algo !== "pbkdf2-sha256" || !hash) return wrong;
		const salted = unb64(hash);
		const storedKey = new Uint8Array(await crypto.subtle.digest("SHA-256", await hmac(salted, "Client Key")));
		const clientSignature = await hmac(storedKey, authMessage);
		let given: Uint8Array;
		try {
			given = unb64(proof);
		} catch {
			return wrong;
		}
		if (given.byteLength !== clientSignature.byteLength) return wrong;
		// The proof is the client's key XORed with the signature: undo that and compare what it hashes to.
		const clientKey = given.map((b, i) => b ^ clientSignature[i]);
		const hashed = new Uint8Array(await crypto.subtle.digest("SHA-256", clientKey));
		if (!crypto.subtle.timingSafeEqual(hashed, storedKey)) return wrong;
		const res = this.admitted(row, requester);
		if (!res.ok) return res;
		return { ...res, signature: b64(await hmac(await hmac(salted, "Server Key"), authMessage)) };
	}

	/** What a login attempt has to pass before its password is looked at. Counts the attempt. */
	private admit(requester: string): AccountRow | { error: string } {
		const row = this.row();
		if (!row) return { error: "That account is not registered." };
		const sql = this.ctx.storage.sql;
		const now = Date.now();
		sql.exec("DELETE FROM login_failures WHERE first_at < ? AND locked_until < ?", now - LOCKOUT_MS, now);
		const mine = sql.exec<{ locked_until: number }>("SELECT locked_until FROM login_failures WHERE requester = ?", requester).toArray()[0];
		if (mine && mine.locked_until > now) return { error: "Too many failed attempts. Try again in a few minutes." };
		if (!this.known(requester)) {
			const recent = sql.exec<{ n: number | null }>("SELECT SUM(failures) AS n FROM login_failures").one().n ?? 0;
			if (recent >= GUARD_FAILURES) {
				return {
					error: "After many failed logins, this account is only accepting logins from addresses it has seen before. Try again in a few minutes, or reset the password by email with RESETPASS.",
				};
			}
		}
		// Count the attempt before the slow hash, so attempts made in parallel can't all slip under the limit.
		sql.exec(
			`INSERT INTO login_failures (requester, failures, first_at) VALUES (?, 1, ?)
			 ON CONFLICT (requester) DO UPDATE SET failures = failures + 1`,
			requester, now,
		);
		sql.exec("UPDATE login_failures SET locked_until = ? WHERE requester = ? AND failures >= ?", now + LOCKOUT_MS, requester, MAX_FAILURES);
		return row;
	}

	/** A login attempt that got the password right: forget its failures and log the visit. */
	private admitted(row: AccountRow, requester: string): { ok: boolean; name?: string; instance?: string; error?: string } {
		const sql = this.ctx.storage.sql;
		const current = this.row();
		if (!current || current.instance !== row.instance) return { ok: false, error: "That account is not registered." }; // dropped meanwhile
		sql.exec("DELETE FROM login_failures WHERE requester = ?", requester);
		sql.exec("UPDATE account SET last_seen_at = ? WHERE id = 1", Date.now());
		this.remember(requester);
		return { ok: true, name: row.name, instance: row.instance };
	}

	async info(): Promise<AccountInfo | null> {
		const row = this.row();
		return row
			? {
					name: row.name,
					instance: row.instance,
					email: row.email,
					emailVerified: row.email_verified === 1,
					pendingEmail: row.pending_email,
					registeredAt: row.registered_at,
					lastSeenAt: row.last_seen_at,
				}
			: null;
	}

	async touch(): Promise<void> {
		this.ctx.storage.sql.exec("UPDATE account SET last_seen_at = ? WHERE id = 1", Date.now());
	}

	async setPassword(instance: string | undefined, password: string): Promise<{ ok: true } | Gone> {
		if (!this.held(instance)) return GONE;
		const hash = await hashPassword(password);
		if (!this.held(instance)) return GONE;
		this.ctx.storage.sql.exec("UPDATE account SET hash = ? WHERE id = 1", hash);
		this.ctx.storage.sql.exec("DELETE FROM mail_codes WHERE purpose = 'reset'");
		this.notify((row) => passwordChangedMail(this.env, row.name, "set"));
		return { ok: true };
	}

	/**
	 * Change (or with "" remove) the account's email. When email is enabled the
	 * new address has to be confirmed: an already-confirmed address stays in use
	 * until then, so a stolen session can't silently redirect password resets.
	 */
	async setEmail(instance: string | undefined, email: string): Promise<{ ok: true; pending: boolean } | Gone> {
		const row = this.held(instance);
		if (!row) return GONE;
		const sql = this.ctx.storage.sql;
		sql.exec("DELETE FROM mail_codes WHERE purpose = 'verify'");
		if (!email) {
			sql.exec("UPDATE account SET email = '', email_verified = 0, pending_email = '' WHERE id = 1");
			return { ok: true, pending: false };
		}
		if (mailEnabled(this.env) && row.email_verified === 1 && row.email.toLowerCase() !== email.toLowerCase()) {
			sql.exec("UPDATE account SET pending_email = ? WHERE id = 1", email);
			return { ok: true, pending: true };
		}
		sql.exec("UPDATE account SET email = ?, email_verified = 0, pending_email = '' WHERE id = 1", email);
		return { ok: true, pending: mailEnabled(this.env) };
	}

	/**
	 * Email a fresh code: "verify" goes to the address awaiting confirmation,
	 * "reset" to the confirmed one. Only the logged-in owner (`by.instance`) can
	 * ask for a "verify" code. Anyone can ask for a "reset" code, so those are
	 * limited per requester, and an earlier code stays valid when a new one is sent.
	 */
	async sendCode(purpose: CodePurpose, label: string, by: { requester: string; instance?: string }): Promise<MailResult> {
		const row = this.row();
		if (!row) return { ok: false, error: "That account is not registered." };
		if (purpose === "verify" && !this.held(by.instance)) return GONE;
		if (!mailEnabled(this.env)) return { ok: false, error: "Email is not enabled on this network." };
		const to =
			purpose === "verify"
				? row.pending_email || (row.email && row.email_verified !== 1 ? row.email : "")
				: row.email_verified === 1 ? row.email : "";
		if (!to) {
			return {
				ok: false,
				error: purpose === "verify"
					? "There is no email address waiting to be confirmed."
					: `${row.name} has no confirmed email address, so its password can't be reset by email. Ask a network operator for help.`,
			};
		}
		const now = Date.now();
		const day = Math.floor(now / 86_400_000);
		const sql = this.ctx.storage.sql;
		const prev = sql.exec<{ address: string; at: number }>("SELECT address, at FROM mail_cooldown WHERE purpose = ?", purpose).toArray()[0];
		const last = prev && prev.address === to.toLowerCase() ? prev.at : 0;
		if (now - last < MAIL_COOLDOWN_MS) {
			return { ok: false, error: `That email was sent less than a minute ago. Wait ${Math.ceil((MAIL_COOLDOWN_MS - (now - last)) / 1000)}s and try again.` };
		}
		const tooMany = { ok: false as const, error: "Too many emails have been sent for this account today. Try again tomorrow." };
		if (purpose === "verify") {
			if ((row.mail_day === day ? row.mail_count : 0) >= MAIL_PER_DAY) return tooMany;
		} else {
			sql.exec("DELETE FROM reset_requests WHERE day <> ?", day);
			const mine = sql.exec<{ count: number }>("SELECT count FROM reset_requests WHERE requester = ?", by.requester).toArray()[0]?.count ?? 0;
			if (mine >= RESET_MAIL_PER_REQUESTER) {
				return { ok: false, error: "You have asked for too many reset emails for this account today. Try again tomorrow." };
			}
			// Past the account's daily allowance, only addresses that have logged in before may still ask.
			if ((row.reset_day === day ? row.reset_count : 0) >= RESET_MAIL_PER_DAY && !this.known(by.requester)) return tooMany;
		}

		// Reserve the send before the first await, so requests made in parallel can't all pass the checks above.
		const column = purpose === "verify" ? "mail" : "reset";
		sql.exec(
			`UPDATE account SET ${column}_count = CASE WHEN ${column}_day = ? THEN ${column}_count + 1 ELSE 1 END, ${column}_day = ? WHERE id = 1`,
			day, day,
		);
		if (purpose === "reset") {
			sql.exec(
				"INSERT INTO reset_requests (requester, day, count) VALUES (?, ?, 1) ON CONFLICT (requester) DO UPDATE SET count = count + 1",
				by.requester, day,
			);
		}
		sql.exec("INSERT OR REPLACE INTO mail_cooldown (purpose, address, at) VALUES (?, ?, ?)", purpose, to.toLowerCase(), now);
		const release = () => {
			// Don't charge anyone for an email that wasn't sent.
			sql.exec(`UPDATE account SET ${column}_count = MAX(${column}_count - 1, 0) WHERE id = 1 AND ${column}_day = ?`, day);
			if (purpose === "reset") sql.exec("UPDATE reset_requests SET count = MAX(count - 1, 0) WHERE requester = ? AND day = ?", by.requester, day);
			sql.exec("DELETE FROM mail_cooldown WHERE purpose = ? AND at = ?", purpose, now);
		};

		if (!(await this.env.NETWORK.getByName("global").mailQuota(to, purpose).catch(() => false))) {
			release();
			return { ok: false, error: "Too many emails have been sent to that address recently. Try again later." };
		}
		const code = newCode();
		const hash = await hashCode(code);
		sql.exec("DELETE FROM mail_codes WHERE expires_at < ?", now);
		sql.exec(
			"INSERT OR REPLACE INTO mail_codes (purpose, hash, email, expires_at) VALUES (?, ?, ?, ?)",
			purpose, hash, to, now + CODE_TTL_MS[purpose],
		);
		const mail = purpose === "verify" ? verifyMail(this.env, row.name, code, label) : resetMail(this.env, row.name, code, label);
		const sent = await sendMail(this.env, to, mail);
		if (!sent.ok) {
			sql.exec("DELETE FROM mail_codes WHERE purpose = ? AND hash = ?", purpose, hash); // nobody received it
			release();
			return sent;
		}
		// Whoever asked for a new code gets a fresh set of guesses at it.
		sql.exec("DELETE FROM code_attempts WHERE purpose = ? AND requester = ?", purpose, by.requester);
		return { ok: true, to, masked: maskEmail(to), own: !!this.held(by.instance) };
	}

	/** Confirm the address a "verify" code was sent to. */
	async confirm(instance: string | undefined, code: string, requester = "unknown"): Promise<{ ok: true; email: string } | { ok: false; error: string; gone?: boolean }> {
		if (!this.held(instance)) return GONE;
		const check = await this.useCode("verify", code, requester);
		if (!check.ok) return check;
		const row = this.held(instance);
		if (!row) return GONE;
		const sql = this.ctx.storage.sql;
		if (check.email === row.pending_email) {
			const previous = row.email_verified === 1 ? row.email : "";
			sql.exec("UPDATE account SET email = ?, email_verified = 1, pending_email = '' WHERE id = 1", check.email);
			sql.exec("DELETE FROM mail_codes WHERE purpose = 'reset'");
			if (previous && previous.toLowerCase() !== check.email.toLowerCase()) {
				this.ctx.waitUntil(sendMail(this.env, previous, emailChangedMail(this.env, row.name, check.email)));
			}
		} else if (check.email === row.email) {
			sql.exec("UPDATE account SET email_verified = 1 WHERE id = 1");
		} else {
			return { ok: false, error: "That code is for an address that is no longer on this account." };
		}
		return { ok: true, email: check.email };
	}

	/** Set a new password using an emailed reset code. */
	async resetPassword(
		code: string,
		password: string,
		requester = "unknown",
	): Promise<{ ok: true; name: string; instance: string } | { ok: false; error: string }> {
		const before = this.row();
		if (!before) return { ok: false, error: "That account is not registered." };
		const check = await this.useCode("reset", code, requester);
		if (!check.ok) return check;
		const hash = await hashPassword(password); // after the code check, so a wrong guess doesn't cost a slow hash
		const row = this.row();
		if (!row || row.instance !== before.instance) return { ok: false, error: "That account is not registered." };
		if (row.email_verified !== 1 || check.email !== row.email) return { ok: false, error: "That code is no longer valid." };
		const sql = this.ctx.storage.sql;
		sql.exec("UPDATE account SET hash = ?, last_seen_at = ? WHERE id = 1", hash, Date.now());
		sql.exec("DELETE FROM login_failures WHERE requester = ?", requester);
		this.remember(requester);
		this.notify((r) => passwordChangedMail(this.env, r.name, "reset"));
		return { ok: true, name: row.name, instance: row.instance };
	}

	/**
	 * Delete the account. With `instance`, only if the caller is logged in to
	 * this registration. Returns the id of the registration that was dropped, so
	 * its logins and grants can be ended.
	 */
	async drop(instance?: string): Promise<{ ok: true; instance: string } | Gone> {
		const row = this.row();
		if (!row || (instance !== undefined && row.instance !== instance)) return GONE;
		this.ctx.storage.sql.exec("DELETE FROM account");
		this.clearState();
		return { ok: true, instance: row.instance };
	}

	/** Forget everything that belonged to an earlier registration of this name. */
	private clearState() {
		for (const table of ["mail_codes", "mail_cooldown", "code_attempts", "reset_requests", "login_failures", "known_requesters"]) {
			this.ctx.storage.sql.exec(`DELETE FROM ${table}`);
		}
	}

	private known(requester: string): boolean {
		return this.ctx.storage.sql.exec("SELECT 1 FROM known_requesters WHERE requester = ?", requester).toArray().length > 0;
	}

	/** Note an address that proved it owns the account (a correct password or reset code). */
	private remember(requester: string) {
		if (requester === "unknown") return;
		const sql = this.ctx.storage.sql;
		sql.exec("INSERT OR REPLACE INTO known_requesters (requester, at) VALUES (?, ?)", requester, Date.now());
		sql.exec(
			"DELETE FROM known_requesters WHERE requester NOT IN (SELECT requester FROM known_requesters ORDER BY at DESC, requester LIMIT ?)",
			KNOWN_REQUESTERS,
		);
	}

	/**
	 * Check an emailed code. Any unexpired code for the purpose is accepted.
	 * A wrong guess counts against the requester who made it and never cancels
	 * a code, so nobody can use up the owner's code for them.
	 */
	private async useCode(purpose: CodePurpose, code: string, requester: string): Promise<{ ok: true; email: string } | { ok: false; error: string }> {
		const hash = await hashCode(code);
		const sql = this.ctx.storage.sql;
		const now = Date.now();
		sql.exec("DELETE FROM mail_codes WHERE expires_at < ?", now);
		sql.exec("DELETE FROM code_attempts WHERE at < ?", now - CODE_ATTEMPT_WINDOW_MS);
		const live = sql.exec<CodeRow>("SELECT * FROM mail_codes WHERE purpose = ?", purpose).toArray();
		if (!live.length) return { ok: false, error: "There is no active code (codes expire). Request a new one." };
		const tried = sql.exec<{ attempts: number }>("SELECT attempts FROM code_attempts WHERE purpose = ? AND requester = ?", purpose, requester).toArray()[0];
		if (tried && tried.attempts >= MAX_CODE_ATTEMPTS) {
			return { ok: false, error: "Too many wrong codes. Request a new code, or try again in an hour." };
		}
		const hit = live.find((c) => safeEqual(hash, c.hash));
		if (!hit) {
			// The table is capped. Past the cap new requesters aren't counted, which is
			// safe because a code has too many possible values to guess at the rate lines are accepted.
			if (tried || sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM code_attempts").one().n < MAX_ATTEMPT_ROWS) {
				sql.exec(
					`INSERT INTO code_attempts (purpose, requester, attempts, at) VALUES (?, ?, 1, ?)
					 ON CONFLICT (purpose, requester) DO UPDATE SET attempts = attempts + 1`,
					purpose, requester, now,
				);
			}
			return { ok: false, error: "That code is not correct." };
		}
		sql.exec("DELETE FROM mail_codes WHERE purpose = ?", purpose);
		sql.exec("DELETE FROM code_attempts WHERE purpose = ?", purpose);
		return { ok: true, email: hit.email };
	}

	/** Best-effort security notice to the confirmed address. Not rate-limited: it only follows a real change. */
	private notify(build: (row: AccountRow) => import("./mail.ts").Mail) {
		const row = this.row();
		if (!row || row.email_verified !== 1 || !mailEnabled(this.env)) return;
		this.ctx.waitUntil(sendMail(this.env, row.email, build(row)));
	}
}

const b64 = (buf: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function hmac(key: Uint8Array, data: string): Promise<Uint8Array> {
	const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	return new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(data)));
}

async function derive(password: string, salt: Uint8Array, iterations: number): Promise<ArrayBuffer> {
	const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
	return crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256);
}

export async function hashPassword(password: string): Promise<string> {
	const salt = crypto.getRandomValues(new Uint8Array(16));
	return `pbkdf2-sha256$${ITERATIONS}$${b64(salt)}$${b64(await derive(password, salt, ITERATIONS))}`;
}

export async function checkPassword(password: string, stored: string): Promise<boolean> {
	const [algo, iter, salt, hash] = stored.split("$");
	if (algo !== "pbkdf2-sha256" || !iter || !salt || !hash) return false;
	const got = new Uint8Array(await derive(password, unb64(salt), Number(iter)));
	const want = unb64(hash);
	return got.byteLength === want.byteLength && crypto.subtle.timingSafeEqual(got, want);
}

/** Constant-time comparison for plain secrets (oper passwords from config). */
export function safeEqual(a: string, b: string): boolean {
	const ea = new TextEncoder().encode(a);
	const eb = new TextEncoder().encode(b);
	if (ea.byteLength !== eb.byteLength) {
		crypto.subtle.timingSafeEqual(ea, ea);
		return false;
	}
	return crypto.subtle.timingSafeEqual(ea, eb);
}

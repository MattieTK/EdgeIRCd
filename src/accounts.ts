import { DurableObject } from "cloudflare:workers";
import {
	CODE_TTL_MS, type CodePurpose, emailChangedMail, hashCode, mailEnabled, MAX_CODE_ATTEMPTS, maskEmail, newCode,
	passwordChangedMail, resetMail, sendMail, verifyMail,
} from "./mail.ts";

const ITERATIONS = 100_000; // the Workers PBKDF2 maximum
const MAX_FAILURES = 8;
const LOCKOUT_MS = 5 * 60_000;
/** A code is re-sent to the same address at most this often; an account sends at most this many emails a day. */
const MAIL_COOLDOWN_MS = 60_000;
const MAIL_PER_DAY = 5;

type AccountRow = {
	name: string;
	hash: string;
	email: string;
	email_verified: number;
	pending_email: string;
	registered_at: number;
	last_seen_at: number;
	failures: number;
	locked_until: number;
	mail_day: number;
	mail_count: number;
}

type CodeRow = { purpose: string; hash: string; email: string; expires_at: number; attempts: number };

export interface AccountInfo {
	name: string;
	email: string;
	emailVerified: boolean;
	pendingEmail: string;
	registeredAt: number;
	lastSeenAt: number;
}

export type MailResult = { ok: true; to: string; masked: string } | { ok: false; error: string };

/**
 * One Durable Object per NickServ account, addressed by the casefolded
 * account name (which is the nick it was registered with). Passwords are
 * stored as salted PBKDF2-SHA256 hashes, and repeated failures lock the
 * account for a few minutes.
 *
 * The account also owns its emailed codes (address confirmation and
 * password reset). Only a SHA-256 of each code is stored; codes expire,
 * allow a few wrong guesses, and are rate-limited per account and, through
 * NetworkState, per recipient address.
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
		]) {
			try {
				sql.exec(`ALTER TABLE account ADD COLUMN ${col}`); // upgrade accounts from earlier versions
			} catch {
				// already present
			}
		}
		sql.exec(`CREATE TABLE IF NOT EXISTS codes (
			purpose TEXT PRIMARY KEY, hash TEXT NOT NULL, email TEXT NOT NULL, expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0)`);
		sql.exec("CREATE TABLE IF NOT EXISTS mail_cooldown (purpose TEXT PRIMARY KEY, address TEXT NOT NULL, at INTEGER NOT NULL)");
	}

	private row(): AccountRow | undefined {
		return this.ctx.storage.sql.exec<AccountRow>("SELECT * FROM account WHERE id = 1").toArray()[0];
	}

	async exists(): Promise<boolean> {
		return !!this.row();
	}

	async register(name: string, password: string, email: string): Promise<{ ok: boolean; error?: string }> {
		if (this.row()) return { ok: false, error: `Nickname ${name} is already registered.` };
		const now = Date.now();
		this.ctx.storage.sql.exec(
			"INSERT INTO account (id, name, hash, email, registered_at, last_seen_at) VALUES (1, ?, ?, ?, ?, ?)",
			name, await hashPassword(password), email, now, now,
		);
		this.ctx.storage.sql.exec("DELETE FROM codes");
		this.ctx.storage.sql.exec("DELETE FROM mail_cooldown");
		return { ok: true };
	}

	async verify(password: string): Promise<{ ok: boolean; name?: string; error?: string }> {
		const row = this.row();
		if (!row) return { ok: false, error: "That account is not registered." };
		if (row.locked_until > Date.now()) return { ok: false, error: "Too many failed attempts. Try again in a few minutes." };
		if (await checkPassword(password, row.hash)) {
			this.ctx.storage.sql.exec("UPDATE account SET failures = 0, last_seen_at = ? WHERE id = 1", Date.now());
			return { ok: true, name: row.name };
		}
		const failures = row.failures + 1;
		const lockedUntil = failures >= MAX_FAILURES ? Date.now() + LOCKOUT_MS : 0;
		this.ctx.storage.sql.exec("UPDATE account SET failures = ?, locked_until = ? WHERE id = 1", lockedUntil ? 0 : failures, lockedUntil);
		return { ok: false, error: "Invalid password." };
	}

	async info(): Promise<AccountInfo | null> {
		const row = this.row();
		return row
			? {
					name: row.name,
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

	async setPassword(password: string): Promise<void> {
		this.ctx.storage.sql.exec("UPDATE account SET hash = ? WHERE id = 1", await hashPassword(password));
		this.ctx.storage.sql.exec("DELETE FROM codes WHERE purpose = 'reset'");
		this.notify((row) => passwordChangedMail(this.env, row.name, "set"));
	}

	/**
	 * Change (or with "" remove) the account's email. When email is enabled the
	 * new address has to be confirmed: an already-confirmed address stays in use
	 * until then, so a stolen session can't silently redirect password resets.
	 */
	async setEmail(email: string): Promise<{ pending: boolean }> {
		const row = this.row();
		if (!row) return { pending: false };
		const sql = this.ctx.storage.sql;
		sql.exec("DELETE FROM codes WHERE purpose = 'verify'");
		if (!email) {
			sql.exec("UPDATE account SET email = '', email_verified = 0, pending_email = '' WHERE id = 1");
			return { pending: false };
		}
		if (mailEnabled(this.env) && row.email_verified === 1 && row.email.toLowerCase() !== email.toLowerCase()) {
			sql.exec("UPDATE account SET pending_email = ? WHERE id = 1", email);
			return { pending: true };
		}
		sql.exec("UPDATE account SET email = ?, email_verified = 0, pending_email = '' WHERE id = 1", email);
		return { pending: mailEnabled(this.env) };
	}

	/** Email a fresh code: "verify" goes to the address awaiting confirmation, "reset" to the confirmed one. */
	async sendCode(purpose: CodePurpose, requester: string): Promise<MailResult> {
		const row = this.row();
		if (!row) return { ok: false, error: "That account is not registered." };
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
		const count = row.mail_day === day ? row.mail_count : 0;
		const sql = this.ctx.storage.sql;
		const prev = sql.exec<{ address: string; at: number }>("SELECT address, at FROM mail_cooldown WHERE purpose = ?", purpose).toArray()[0];
		const last = prev && prev.address === to.toLowerCase() ? prev.at : 0;
		if (now - last < MAIL_COOLDOWN_MS) {
			return { ok: false, error: `That email was sent less than a minute ago. Wait ${Math.ceil((MAIL_COOLDOWN_MS - (now - last)) / 1000)}s and try again.` };
		}
		if (count >= MAIL_PER_DAY) return { ok: false, error: "Too many emails have been sent for this account today. Try again tomorrow." };
		if (!(await this.env.NETWORK.getByName("global").mailQuota(to))) {
			return { ok: false, error: "Too many emails have been sent to that address recently. Try again later." };
		}

		const code = newCode();
		sql.exec(
			"INSERT OR REPLACE INTO codes (purpose, hash, email, expires_at, attempts) VALUES (?, ?, ?, ?, 0)",
			purpose, await hashCode(code), to, now + CODE_TTL_MS[purpose],
		);
		sql.exec("UPDATE account SET mail_day = ?, mail_count = ? WHERE id = 1", day, count + 1);
		sql.exec("INSERT OR REPLACE INTO mail_cooldown (purpose, address, at) VALUES (?, ?, ?)", purpose, to.toLowerCase(), now);
		const mail = purpose === "verify" ? verifyMail(this.env, row.name, code, requester) : resetMail(this.env, row.name, code, requester);
		const sent = await sendMail(this.env, to, mail);
		if (!sent.ok) {
			// Don't leave a code nobody received, and don't charge the cooldown for it.
			sql.exec("DELETE FROM codes WHERE purpose = ? AND hash = ?", purpose, await hashCode(code));
			sql.exec("DELETE FROM mail_cooldown WHERE purpose = ?", purpose);
			sql.exec("UPDATE account SET mail_count = ? WHERE id = 1", count);
			return sent;
		}
		return { ok: true, to, masked: maskEmail(to) };
	}

	/** Confirm the address a "verify" code was sent to. */
	async confirm(code: string): Promise<{ ok: true; email: string } | { ok: false; error: string }> {
		const row = this.row();
		if (!row) return { ok: false, error: "That account is not registered." };
		const check = await this.useCode("verify", code);
		if (!check.ok) return check;
		const sql = this.ctx.storage.sql;
		if (check.email === row.pending_email) {
			const previous = row.email_verified === 1 ? row.email : "";
			sql.exec("UPDATE account SET email = ?, email_verified = 1, pending_email = '' WHERE id = 1", check.email);
			sql.exec("DELETE FROM codes WHERE purpose = 'reset'");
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

	/** Set a new password using an emailed reset code. Also clears any IDENTIFY lockout. */
	async resetPassword(code: string, password: string): Promise<{ ok: true; name: string } | { ok: false; error: string }> {
		const row = this.row();
		if (!row) return { ok: false, error: "That account is not registered." };
		const check = await this.useCode("reset", code);
		if (!check.ok) return check;
		if (row.email_verified !== 1 || check.email !== row.email) return { ok: false, error: "That code is no longer valid." };
		this.ctx.storage.sql.exec(
			"UPDATE account SET hash = ?, failures = 0, locked_until = 0, last_seen_at = ? WHERE id = 1",
			await hashPassword(password), Date.now(),
		);
		this.notify((r) => passwordChangedMail(this.env, r.name, "reset"));
		return { ok: true, name: row.name };
	}

	async drop(): Promise<void> {
		this.ctx.storage.sql.exec("DELETE FROM account");
		this.ctx.storage.sql.exec("DELETE FROM codes");
		this.ctx.storage.sql.exec("DELETE FROM mail_cooldown");
	}

	private async useCode(purpose: CodePurpose, code: string): Promise<{ ok: true; email: string } | { ok: false; error: string }> {
		const sql = this.ctx.storage.sql;
		const c = sql.exec<CodeRow>("SELECT * FROM codes WHERE purpose = ?", purpose).toArray()[0];
		if (!c) return { ok: false, error: "There is no active code. Request a new one." };
		if (c.expires_at < Date.now()) {
			sql.exec("DELETE FROM codes WHERE purpose = ?", purpose);
			return { ok: false, error: "That code has expired. Request a new one." };
		}
		if (!safeEqual(await hashCode(code), c.hash)) {
			if (c.attempts + 1 >= MAX_CODE_ATTEMPTS) {
				sql.exec("DELETE FROM codes WHERE purpose = ?", purpose);
				return { ok: false, error: "Too many wrong codes. That code has been cancelled; request a new one." };
			}
			sql.exec("UPDATE codes SET attempts = attempts + 1 WHERE purpose = ?", purpose);
			return { ok: false, error: "That code is not correct." };
		}
		sql.exec("DELETE FROM codes WHERE purpose = ?", purpose);
		return { ok: true, email: c.email };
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

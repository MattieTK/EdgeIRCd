import { DurableObject } from "cloudflare:workers";
import { type AcmeAccount, issueCertificate } from "./acme.ts";
import type { Certificate } from "./tls.ts";

const LETS_ENCRYPT = "https://acme-v02.api.letsencrypt.org/directory";
/** Retry a failed issuance no sooner than this. */
const RETRY_AFTER_MS = 30 * 60_000;
const LOG_LINES = 30;

type CertRow = { hostname: string; chain: string; key: string; not_before: number; not_after: number; issued_at: number };

export interface CertStatus {
	hostname: string;
	notBefore?: number;
	notAfter?: number;
	issuedAt?: number;
	renewAt?: number;
	running: boolean;
	lastError?: string;
	log: string[];
}

/**
 * The TLS certificate for SERVER_NAME (one object, "global"). It gets the
 * certificate from Let's Encrypt over ACME with DNS-01 challenges, renews
 * it once two thirds of its lifetime has passed (driven by the Worker's
 * cron trigger), and hands it to IRC sessions, which cache it per isolate.
 */
export class Certificates extends DurableObject<Env> {
	private running?: Promise<string>;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		const sql = ctx.storage.sql;
		sql.exec(`CREATE TABLE IF NOT EXISTS cert (
			id INTEGER PRIMARY KEY CHECK (id = 1), hostname TEXT NOT NULL, chain TEXT NOT NULL, key TEXT NOT NULL,
			not_before INTEGER NOT NULL, not_after INTEGER NOT NULL, issued_at INTEGER NOT NULL)`);
		sql.exec("CREATE TABLE IF NOT EXISTS acme (id INTEGER PRIMARY KEY CHECK (id = 1), directory TEXT NOT NULL, account TEXT NOT NULL)");
		sql.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
		sql.exec("CREATE TABLE IF NOT EXISTS log (at INTEGER NOT NULL, message TEXT NOT NULL)");
	}

	private row(): CertRow | undefined {
		return this.ctx.storage.sql.exec<CertRow>("SELECT * FROM cert WHERE id = 1").toArray()[0];
	}

	async current(): Promise<Certificate | null> {
		const row = this.row();
		if (!row || row.hostname !== this.hostname) return null;
		return { hostname: row.hostname, chain: row.chain, key: row.key, notAfter: row.not_after };
	}

	async status(): Promise<CertStatus> {
		const row = this.row();
		const lastError = this.meta("last_error");
		return {
			hostname: this.hostname,
			notBefore: row?.not_before,
			notAfter: row?.not_after,
			issuedAt: row?.issued_at,
			renewAt: row ? renewTime(row) : undefined,
			running: !!this.running,
			lastError: lastError || undefined,
			log: this.ctx.storage.sql
				.exec<{ at: number; message: string }>("SELECT at, message FROM log ORDER BY rowid DESC LIMIT 10")
				.toArray()
				.reverse()
				.map((l) => `${new Date(l.at).toISOString().slice(0, 19)}Z ${l.message}`),
		};
	}

	/**
	 * Issue or renew the certificate if it's missing, for a different hostname,
	 * or due for renewal (or always, with `force`). Returns a one-line outcome.
	 */
	async maintain(force = false): Promise<string> {
		if (this.running) return "A certificate request is already running.";
		const row = this.row();
		const now = Date.now();
		const due = !row || row.hostname !== this.hostname || now >= renewTime(row);
		if (!force && !due) return `Certificate is valid until ${new Date(row!.not_after).toUTCString()}; nothing to do.`;
		const lastAttempt = Number(this.meta("last_attempt") ?? 0);
		if (!force && this.meta("last_error") && now - lastAttempt < RETRY_AFTER_MS) {
			return `Last attempt failed less than ${RETRY_AFTER_MS / 60_000} minutes ago; waiting before retrying.`;
		}
		if (!(this.env.CLOUDFLARE_DNS_TOKEN as string)) return "CLOUDFLARE_DNS_TOKEN is not set, so certificates can't be issued.";
		this.running = this.issue().finally(() => (this.running = undefined));
		return this.running;
	}

	private async issue(): Promise<string> {
		const directory = (this.env.ACME_DIRECTORY as string) || LETS_ENCRYPT;
		this.setMeta("last_attempt", String(Date.now()));
		this.log(`requesting a certificate for ${this.hostname} from ${new URL(directory).host}`);
		try {
			const saved = this.ctx.storage.sql
				.exec<{ directory: string; account: string }>("SELECT directory, account FROM acme WHERE id = 1")
				.toArray()[0];
			const cert = await issueCertificate({
				directory,
				hostname: this.hostname,
				dnsToken: this.env.CLOUDFLARE_DNS_TOKEN,
				// An account belongs to one CA; switching directories starts a new one.
				account: saved && saved.directory === directory ? (JSON.parse(saved.account) as AcmeAccount) : null,
				saveAccount: async (account) => {
					this.ctx.storage.sql.exec(
						"INSERT OR REPLACE INTO acme (id, directory, account) VALUES (1, ?, ?)",
						directory, JSON.stringify(account),
					);
				},
				log: (m) => this.log(m),
			});
			this.ctx.storage.sql.exec(
				"INSERT OR REPLACE INTO cert (id, hostname, chain, key, not_before, not_after, issued_at) VALUES (1, ?, ?, ?, ?, ?, ?)",
				this.hostname, cert.chain, cert.key, cert.notBefore, cert.notAfter, Date.now(),
			);
			this.setMeta("last_error", "");
			return `Certificate issued for ${this.hostname}, valid until ${new Date(cert.notAfter).toUTCString()}.`;
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			this.setMeta("last_error", message);
			this.log(`failed: ${message}`);
			return `Certificate request failed: ${message}`;
		}
	}

	private get hostname(): string {
		return this.env.SERVER_NAME;
	}

	private log(message: string) {
		console.log(`[certs] ${message}`);
		const sql = this.ctx.storage.sql;
		sql.exec("INSERT INTO log (at, message) VALUES (?, ?)", Date.now(), message);
		sql.exec("DELETE FROM log WHERE rowid NOT IN (SELECT rowid FROM log ORDER BY rowid DESC LIMIT ?)", LOG_LINES);
	}

	private meta(k: string): string | undefined {
		return this.ctx.storage.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", k).toArray()[0]?.v;
	}

	private setMeta(k: string, v: string) {
		this.ctx.storage.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)", k, v);
	}
}

/** Renew once two thirds of the lifetime has passed (day 60 of a 90-day certificate). */
function renewTime(row: CertRow): number {
	return row.not_before + ((row.not_after - row.not_before) * 2) / 3;
}

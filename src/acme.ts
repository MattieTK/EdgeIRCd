// A small ACME (RFC 8555) client for getting the IRC server's TLS
// certificate from Let's Encrypt, using DNS-01 challenges published through
// the Cloudflare DNS API. Everything is WebCrypto: ECDSA P-256 for both the
// ACME account key and the certificate key, and a hand-built PKCS#10 CSR.

export interface AcmeAccount {
	/** Private JWK of the account key. */
	jwk: JsonWebKey;
	/** Account URL ("kid"), once registered. */
	kid?: string;
}

export interface IssuedCertificate {
	chain: string;
	key: string;
	notBefore: number;
	notAfter: number;
}

export interface AcmeOptions {
	directory: string;
	hostname: string;
	dnsToken: string;
	account: AcmeAccount | null;
	/** Persist the account as soon as it's known, so retries reuse it. */
	saveAccount(account: AcmeAccount): Promise<void>;
	log(message: string): void;
}

const ECDSA = { name: "ECDSA", namedCurve: "P-256" } as const;
const SIGN = { name: "ECDSA", hash: "SHA-256" } as const;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function issueCertificate(opts: AcmeOptions): Promise<IssuedCertificate> {
	const acme = await AcmeClient.connect(opts);
	const order = await acme.post(acme.dir.newOrder, { identifiers: [{ type: "dns", value: opts.hostname }] });
	const orderUrl = order.headers.get("Location")!;
	let body = (await order.json()) as AcmeOrder;
	opts.log(`order created (${body.status})`);

	const dns = new CloudflareDns(opts.dnsToken);
	for (const authzUrl of body.authorizations) {
		const authz = (await (await acme.post(authzUrl, null)).json()) as AcmeAuthorization;
		if (authz.status === "valid") continue;
		const challenge = authz.challenges.find((c) => c.type === "dns-01");
		if (!challenge) throw new Error("the CA offered no dns-01 challenge");
		const name = `_acme-challenge.${authz.identifier.value}`;
		const value = b64url(await sha256(`${challenge.token}.${await acme.thumbprint()}`));
		const record = await dns.createTxt(name, value);
		try {
			opts.log(`published ${name}; waiting for it to resolve`);
			await waitForTxt(name, value);
			await acme.post(challenge.url, {});
			await poll(async () => {
				const a = (await (await acme.post(authzUrl, null)).json()) as AcmeAuthorization;
				if (a.status === "invalid") throw new Error(`challenge failed: ${JSON.stringify(a.challenges.find((c) => c.type === "dns-01")?.error ?? a)}`);
				return a.status === "valid";
			});
			opts.log(`${authz.identifier.value} validated`);
		} finally {
			await dns.deleteRecord(record).catch((e) => opts.log(`couldn't remove ${name}: ${e}`));
		}
	}

	const certKey = (await crypto.subtle.generateKey(ECDSA, true, ["sign", "verify"])) as CryptoKeyPair;
	const csr = await buildCsr(opts.hostname, certKey);
	await acme.post(body.finalize, { csr: b64url(csr) });
	body = await poll(async () => {
		const o = (await (await acme.post(orderUrl, null)).json()) as AcmeOrder;
		if (o.status === "invalid") throw new Error(`order failed: ${JSON.stringify(o.error ?? o)}`);
		return o.status === "valid" && o.certificate ? o : null;
	});
	const chain = await (await acme.post(body.certificate!, null, "application/pem-certificate-chain")).text();
	const pkcs8 = new Uint8Array((await crypto.subtle.exportKey("pkcs8", certKey.privateKey)) as ArrayBuffer);
	const { notBefore, notAfter } = certificateValidity(chain);
	opts.log(`certificate issued, valid until ${new Date(notAfter).toISOString()}`);
	return { chain, key: pem("PRIVATE KEY", pkcs8), notBefore, notAfter };
}

// ── ACME protocol ────────────────────────────────────────────────────────────

interface AcmeDirectory {
	newNonce: string;
	newAccount: string;
	newOrder: string;
}

interface AcmeOrder {
	status: string;
	authorizations: string[];
	finalize: string;
	certificate?: string;
	error?: unknown;
}

interface AcmeAuthorization {
	status: string;
	identifier: { type: string; value: string };
	challenges: { type: string; url: string; token: string; error?: unknown }[];
}

class AcmeClient {
	private nonce?: string;

	private constructor(
		readonly dir: AcmeDirectory,
		private readonly key: CryptoKey,
		private readonly publicJwk: JsonWebKey,
		private kid?: string,
	) {}

	static async connect(opts: AcmeOptions): Promise<AcmeClient> {
		const dir = (await (await fetch(opts.directory)).json()) as AcmeDirectory;
		let account: AcmeAccount;
		if (opts.account) account = opts.account;
		else {
			const pair = (await crypto.subtle.generateKey(ECDSA, true, ["sign", "verify"])) as CryptoKeyPair;
			account = { jwk: (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey };
			await opts.saveAccount(account);
		}
		const key = await crypto.subtle.importKey("jwk", account.jwk, ECDSA, false, ["sign"]);
		const { crv, kty, x, y } = account.jwk;
		const client = new AcmeClient(dir, key, { crv, kty, x, y }, account.kid);
		if (!client.kid) {
			const res = await client.post(dir.newAccount, { termsOfServiceAgreed: true });
			client.kid = res.headers.get("Location") ?? undefined;
			if (!client.kid) throw new Error("the CA returned no account URL");
			await opts.saveAccount({ ...account, kid: client.kid });
			opts.log("ACME account registered");
		}
		return client;
	}

	async thumbprint(): Promise<string> {
		const { crv, kty, x, y } = this.publicJwk; // RFC 7638: required members, lexicographic order
		return b64url(await sha256(JSON.stringify({ crv, kty, x, y })));
	}

	/** A signed POST; `payload` null means POST-as-GET. Retries once on badNonce. */
	async post(url: string, payload: unknown, accept = "application/json", retried = false): Promise<Response> {
		const nonce = this.nonce ?? (await this.newNonce());
		this.nonce = undefined;
		const header: Record<string, unknown> = { alg: "ES256", nonce, url };
		if (this.kid) header.kid = this.kid;
		else header.jwk = this.publicJwk;
		const protectedB64 = b64url(JSON.stringify(header));
		const payloadB64 = payload === null ? "" : b64url(JSON.stringify(payload));
		const signature = await crypto.subtle.sign(SIGN, this.key, new TextEncoder().encode(`${protectedB64}.${payloadB64}`));
		const res = await fetch(url, {
			method: "POST",
			headers: { "Content-Type": "application/jose+json", Accept: accept },
			body: JSON.stringify({ protected: protectedB64, payload: payloadB64, signature: b64url(new Uint8Array(signature)) }),
		});
		this.nonce = res.headers.get("Replay-Nonce") ?? undefined;
		if (res.ok) return res;
		const problem = (await res.json().catch(() => ({}))) as { type?: string; detail?: string };
		if (!retried && problem.type === "urn:ietf:params:acme:error:badNonce") return this.post(url, payload, accept, true);
		throw new Error(`ACME ${res.status} ${problem.type ?? ""}: ${problem.detail ?? "request failed"}`);
	}

	private async newNonce(): Promise<string> {
		const res = await fetch(this.dir.newNonce, { method: "HEAD" });
		const nonce = res.headers.get("Replay-Nonce");
		if (!nonce) throw new Error("the CA returned no nonce");
		return nonce;
	}
}

async function poll<T>(check: () => Promise<T | null | false>, timeoutMs = 120_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (let delay = 1000; Date.now() < deadline; delay = Math.min(delay * 1.5, 5000)) {
		const result = await check();
		if (result) return result as T;
		await sleep(delay);
	}
	throw new Error("timed out waiting for the CA");
}

// ── DNS-01 via the Cloudflare API ────────────────────────────────────────────

class CloudflareDns {
	constructor(private readonly token: string) {}

	private async api<T>(path: string, init: RequestInit = {}): Promise<T> {
		const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
			...init,
			headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
		});
		const body = (await res.json()) as { success: boolean; result: T; errors?: { message: string }[] };
		if (!body.success) throw new Error(`Cloudflare API: ${body.errors?.map((e) => e.message).join("; ") || res.status}`);
		return body.result;
	}

	/** Find the zone that contains `name` by trying each parent domain. */
	private async zoneFor(name: string): Promise<string> {
		const labels = name.split(".");
		for (let i = 0; i < labels.length - 1; i++) {
			const zones = await this.api<{ id: string }[]>(`/zones?name=${encodeURIComponent(labels.slice(i).join("."))}`);
			if (zones[0]) return zones[0].id;
		}
		throw new Error(`no Cloudflare zone found for ${name} (the DNS token needs Zone:Read)`);
	}

	async createTxt(name: string, content: string): Promise<{ zone: string; id: string }> {
		const zone = await this.zoneFor(name);
		const rec = await this.api<{ id: string }>(`/zones/${zone}/dns_records`, {
			method: "POST",
			body: JSON.stringify({ type: "TXT", name, content: `"${content}"`, ttl: 60, comment: "EdgeIRCd ACME challenge" }),
		});
		return { zone, id: rec.id };
	}

	async deleteRecord(rec: { zone: string; id: string }): Promise<void> {
		await this.api(`/zones/${rec.zone}/dns_records/${rec.id}`, { method: "DELETE" });
	}
}

async function waitForTxt(name: string, value: string): Promise<void> {
	await poll(async () => {
		const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=TXT`, {
			headers: { Accept: "application/dns-json" },
			cf: { cacheTtl: 0 },
		});
		const body = (await res.json().catch(() => ({}))) as { Answer?: { data: string }[] };
		return body.Answer?.some((a) => a.data.replaceAll('"', "") === value) ?? false;
	}, 90_000);
	await sleep(5000); // give the CA's resolvers a moment beyond ours
}

// ── DER / PEM helpers ────────────────────────────────────────────────────────

function concat(parts: Uint8Array[]): Uint8Array {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.byteLength;
	}
	return out;
}

function der(tag: number, ...parts: Uint8Array[]): Uint8Array {
	const body = concat(parts);
	const n = body.byteLength;
	const len = n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff];
	return concat([Uint8Array.of(tag, ...len), body]);
}

const SEQUENCE = 0x30, SET = 0x31, INTEGER = 0x02, BIT_STRING = 0x03, OCTET_STRING = 0x04, UTF8_STRING = 0x0c;
const OID_COMMON_NAME = Uint8Array.of(0x06, 0x03, 0x55, 0x04, 0x03);
const OID_EXTENSION_REQUEST = Uint8Array.of(0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x09, 0x0e);
const OID_SUBJECT_ALT_NAME = Uint8Array.of(0x06, 0x03, 0x55, 0x1d, 0x11);
const OID_ECDSA_SHA256 = Uint8Array.of(0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02);

function derInteger(bytes: Uint8Array): Uint8Array {
	let i = 0;
	while (i < bytes.length - 1 && bytes[i] === 0) i++;
	const trimmed = bytes.slice(i);
	return der(INTEGER, trimmed[0] & 0x80 ? concat([Uint8Array.of(0), trimmed]) : trimmed);
}

/** PKCS#10 certificate signing request for one DNS name. */
async function buildCsr(hostname: string, key: CryptoKeyPair): Promise<Uint8Array> {
	const name = new TextEncoder().encode(hostname);
	const spki = new Uint8Array((await crypto.subtle.exportKey("spki", key.publicKey)) as ArrayBuffer);
	const subject = der(SEQUENCE, der(SET, der(SEQUENCE, OID_COMMON_NAME, der(UTF8_STRING, name))));
	const san = der(SEQUENCE, OID_SUBJECT_ALT_NAME, der(OCTET_STRING, der(SEQUENCE, der(0x82, name))));
	const attributes = der(0xa0, der(SEQUENCE, OID_EXTENSION_REQUEST, der(SET, der(SEQUENCE, san))));
	const info = der(SEQUENCE, der(INTEGER, Uint8Array.of(0)), subject, spki, attributes);
	const raw = new Uint8Array(await crypto.subtle.sign(SIGN, key.privateKey, info)); // r || s
	const signature = der(SEQUENCE, derInteger(raw.slice(0, 32)), derInteger(raw.slice(32)));
	return der(SEQUENCE, info, der(SEQUENCE, OID_ECDSA_SHA256), der(BIT_STRING, Uint8Array.of(0), signature));
}

/** Read notBefore/notAfter from the first certificate in a PEM chain. */
export function certificateValidity(chainPem: string): { notBefore: number; notAfter: number } {
	const body = chainPem.match(/-----BEGIN CERTIFICATE-----([\s\S]+?)-----END CERTIFICATE-----/)?.[1];
	if (!body) throw new Error("no certificate in chain");
	const cert = Uint8Array.from(atob(body.replace(/\s+/g, "")), (c) => c.charCodeAt(0));
	// Certificate → TBSCertificate → [0] version, serial, signature, issuer, validity
	const read = (buf: Uint8Array, at: number) => {
		const tag = buf[at];
		let len = buf[at + 1];
		let start = at + 2;
		if (len & 0x80) {
			const n = len & 0x7f;
			len = 0;
			for (let i = 0; i < n; i++) len = (len << 8) | buf[start + i];
			start += n;
		}
		return { tag, start, end: start + len };
	};
	const tbs = read(cert, read(cert, 0).start);
	let at = tbs.start;
	if (cert[at] === 0xa0) at = read(cert, at).end; // version
	for (let i = 0; i < 3; i++) at = read(cert, at).end; // serial, signature, issuer
	const validity = read(cert, at);
	const notBefore = read(cert, validity.start);
	const notAfter = read(cert, notBefore.end);
	const time = (t: { tag: number; start: number; end: number }) => {
		const s = new TextDecoder().decode(cert.slice(t.start, t.end));
		const full = t.tag === 0x17 ? (Number(s.slice(0, 2)) >= 50 ? "19" : "20") + s : s; // UTCTime vs GeneralizedTime
		return Date.UTC(+full.slice(0, 4), +full.slice(4, 6) - 1, +full.slice(6, 8), +full.slice(8, 10), +full.slice(10, 12), +full.slice(12, 14));
	};
	return { notBefore: time(notBefore), notAfter: time(notAfter) };
}

function pem(label: string, der: Uint8Array): string {
	const b64 = btoa(String.fromCharCode(...der));
	return `-----BEGIN ${label}-----\n${b64.match(/.{1,64}/g)!.join("\n")}\n-----END ${label}-----\n`;
}

async function sha256(text: string): Promise<Uint8Array> {
	return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

function b64url(data: string | Uint8Array): string {
	const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
	return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

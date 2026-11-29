// End-to-end regression tests for fixes that came out of a security review:
// who gets operator in a permanent channel, mask matching cost, host cloaks,
// oper grant revocation, dropped accounts, login and reset-code limits, and
// connections that never finish registering.
//
// Runs against `cf dev` only. Several checks need clients from different
// addresses, which this script fakes by sending a CF-Connecting-IP header on
// its WebSocket connections; the local dev server accepts that from anyone.
// The last check waits out the 60-second registration deadline.
//
// Usage: node scripts/security.mjs [host] [tcpPort] [httpOrigin] [mailDir]
// Needs an oper block "admin:<password>:netadmin". The password comes from OPER_PASS,
// or for a local server from OPERS in .env (see scripts/oper.mjs).
import net from "node:net";
import { operPass } from "./oper.mjs";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

const [host = "127.0.0.1", port = "6667", origin = "http://127.0.0.1:5173", mailDir = ".cloudflare/tmp/email"] = process.argv.slice(2);
const OPER_PASS = operPass(host);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sfx = Math.random().toString(36).slice(2, 6);
// A different documentation-range address block on every run, so limits counted per address start clean.
const net24 = `203.0.${1 + Math.floor(Math.random() * 250)}`;
const ip = (n) => `${net24}.${n}`;

class Client {
	/** With `address`, connects over WebSocket and claims to be that address; otherwise over TCP from this machine. */
	constructor(nick, address) {
		this.nick = nick;
		this.address = address;
		this.lines = [];
		this.waiters = [];
		this.closed = false;
	}
	onLine(line) {
		if (line.startsWith("PING")) this.send("PONG" + line.slice(4));
		this.lines.push(line);
		this.waiters = this.waiters.filter((w) => !(w.re.test(line) && (w.resolve(line), true)));
	}
	open() {
		return new Promise((resolve, reject) => {
			if (this.address) {
				this.ws = new WebSocket(`${origin.replace(/^http/, "ws")}/ws`, { headers: { "CF-Connecting-IP": this.address } });
				this.ws.onopen = () => resolve(this);
				this.ws.onerror = () => reject(new Error(`${this.nick}: WebSocket error`));
				this.ws.onclose = () => (this.closed = true);
				this.ws.onmessage = (ev) => this.onLine(String(ev.data));
				return;
			}
			let buf = "";
			this.sock = net.connect({ host, port: Number(port) }, () => resolve(this));
			this.sock.on("error", reject);
			this.sock.on("close", () => (this.closed = true));
			this.sock.on("data", (d) => {
				buf += d.toString("utf8");
				let i;
				while ((i = buf.indexOf("\r\n")) !== -1) {
					this.onLine(buf.slice(0, i));
					buf = buf.slice(i + 2);
				}
			});
		});
	}
	async connect() {
		await this.open();
		this.send(`NICK ${this.nick}`);
		this.send(`USER ${this.nick.slice(0, 9)} 0 * :${this.nick} test`);
		await this.wait(/ 376 /);
		return this;
	}
	send(line) {
		if (this.ws) this.ws.send(line);
		else this.sock.write(line + "\r\n");
	}
	/** Wait for a line matching `re` that arrived after the last clear(). */
	wait(re, ms = 6000) {
		const hit = this.lines.find((l) => re.test(l));
		if (hit) return Promise.resolve(hit);
		return new Promise((resolve, reject) => {
			const t = setTimeout(
				() => reject(new Error(`${this.nick}: timed out waiting for ${re}\n    ${this.lines.slice(-12).join("\n    ")}`)),
				ms,
			);
			this.waiters.push({ re, resolve: (l) => (clearTimeout(t), resolve(l)) });
		});
	}
	/** Send a line and wait for the reply, looking only at lines that come after it. */
	ask(line, re, ms) {
		this.clear();
		this.send(line);
		return this.wait(re, ms);
	}
	async none(re, ms = 800) {
		await sleep(ms);
		const hit = this.lines.find((l) => re.test(l));
		if (hit) throw new Error(`${this.nick}: unexpected line ${hit}`);
	}
	clear() {
		this.lines = [];
	}
	close() {
		this.ws?.close();
		this.sock?.destroy();
	}
}

const all = [];
const make = (nick, address) => {
	const c = new Client(nick, address);
	all.push(c);
	return c;
};
const client = (nick, address) => make(nick, address).connect();
const step = (s) => console.log(`✓ ${s}`);
const expect = (ok, what) => {
	if (!ok) throw new Error(what);
};

/** Wait for a simulated email newer than `since` whose text matches `re`. */
async function mail(re, since, ms = 6000) {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		for (const dir of fs.existsSync(mailDir) ? fs.readdirSync(mailDir) : []) {
			const textDir = path.join(mailDir, dir, "email-text");
			if (!fs.existsSync(textDir)) continue;
			for (const f of fs.readdirSync(textDir)) {
				const file = path.join(textDir, f);
				if (fs.statSync(file).mtimeMs < since) continue;
				const text = fs.readFileSync(file, "utf8");
				if (re.test(text)) return text;
			}
		}
		await sleep(100);
	}
	throw new Error(`no email matching ${re} in ${mailDir}`);
}
const codeOf = (text) => text.match(/code is ([A-Z0-9]{10})/)[1];

/** SASL PLAIN on a connection that has asked for the capability. Resolves to "903" or "904". */
async function sasl(c, account, password) {
	c.clear();
	c.send("AUTHENTICATE PLAIN");
	await c.wait(/^AUTHENTICATE \+/);
	c.send(`AUTHENTICATE ${Buffer.from(`\0${account}\0${password}`).toString("base64")}`);
	return (await c.wait(/ 90[34] /)).includes(" 903 ") ? "903" : "904";
}

const PW = `pw-${sfx}-secret`;

try {
	const admin = await client(`adm${sfx}`);
	await admin.ask(`OPER admin ${OPER_PASS}`, / 381 /);

	// ── permanent channels ──
	const perm = `#perm-${sfx}`;
	admin.send(`JOIN ${perm}`);
	await admin.wait(new RegExp(` 366 \\S+ ${perm} `));
	await admin.ask(`MODE ${perm} +P`, new RegExp(`MODE ${perm} \\+P`));
	await admin.ask(`MODE ${perm} +b *!*@troll.example`, /MODE .* \+b /);
	await admin.ask(`PART ${perm}`, new RegExp(`PART ${perm}`));
	const mallory = await client(`mal${sfx}`, ip(10));
	mallory.send(`JOIN ${perm}`);
	const names = await mallory.wait(new RegExp(` 353 \\S+ . ${perm} :`));
	expect(!names.includes(`@${mallory.nick}`), `first joiner of an empty +P channel was made operator: ${names}`);
	await mallory.ask(`MODE ${perm} -b *!*@troll.example`, / 482 /);
	await mallory.ask(`TOPIC ${perm} :mine`, / 482 /);
	admin.send(`JOIN ${perm}`);
	await admin.wait(new RegExp(` 366 \\S+ ${perm} `));
	await admin.ask(`MODE ${perm} -P`, new RegExp(`MODE ${perm} -P`));
	admin.send(`PART ${perm}`);
	mallory.send(`PART ${perm}`);
	step("the first user into an empty permanent (+P) channel gets no rank, and can't change its bans or topic");

	// ── mask matching ──
	await mallory.ask(`SETNAME ${"x".repeat(100)}`, /real name/);
	await mallory.ask(`MODE ${mallory.nick} -i`, /MODE \S+ :?-i/);
	const started = Date.now();
	await mallory.ask("WHO x*x*x*x*x*x*x*x*x*y", / 315 /);
	await mallory.ask("WHO ?*?*?*?*?*?*?*?*?*?*?*?*#", / 315 /);
	const took = Date.now() - started;
	expect(took < 1000, `WHO with a many-wildcard mask took ${took} ms`);
	const found = await mallory.ask(`WHO ${mallory.nick.slice(0, 3)}*${sfx}`, / (352|315) /);
	expect(found.includes(" 352 "), "WHO with an ordinary mask found nobody");
	await mallory.ask(`WHO ${"a*".repeat(100)}`, / 315 /);
	await mallory.none(/ 352 /, 300);
	step(`WHO with many-wildcard masks answers at once (${took} ms for two that took seconds); an over-long mask matches nothing`);

	// ── host cloaks ──
	const serverName = (await admin.ask("VERSION", / 351 /)).split(" ")[0].slice(1);
	const where = await admin.ask(`WHOIS ${mallory.nick}`, / 311 /);
	const shown = where.split(" ")[5];
	const hex = createHash("sha256").update(`${serverName}:${ip(10)}`).digest("hex");
	expect(shown !== `${hex.slice(0, 8)}.${hex.slice(8, 16)}.edge`, "the cloak is still a plain hash of the server name and address");
	expect(/^[0-9a-f]{8}\.[0-9a-f]{8}\.edge$/.test(shown), `unexpected host ${shown}`);
	const twin = await client(`twin${sfx}`, ip(10));
	const other = await client(`othr${sfx}`, ip(11));
	expect((await admin.ask(`WHOIS ${twin.nick}`, / 311 /)).split(" ")[5] === shown, "two connections from one address have different cloaks");
	expect((await admin.ask(`WHOIS ${other.nick}`, / 311 /)).split(" ")[5] !== shown, "two addresses share a cloak");
	twin.close();
	other.close();
	step("the cloak can't be recomputed from the server name and address, and is the same for every connection from an address");

	// ── oper grant revocation ──
	const dave = await client(`dave${sfx}`, ip(20));
	await dave.ask(`NS REGISTER ${PW}`, /registered/i);
	await admin.ask(`OS OPER ADD ${dave.nick} netadmin`, /may now \/OPER/);
	await dave.ask("STATS G", / 481 /);
	await dave.ask(`OPER ${dave.nick} ${PW}`, / 381 /);
	await dave.ask("STATS G", / 219 /);
	// Someone who knows the password can OPER with the grant without logging in to the account.
	const hank = await client(`hank${sfx}`, ip(21));
	await hank.ask(`OPER ${dave.nick} ${PW}`, / 381 /);
	dave.clear();
	hank.clear();
	await admin.ask(`OS OPER DEL ${dave.nick}`, /2 connections that were using it are no longer an operator/);
	await dave.wait(/operator access has been removed/);
	await dave.wait(new RegExp(`MODE ${dave.nick} :?-\\w*o`));
	await hank.wait(/operator access has been removed/);
	await dave.ask("STATS G", / 481 /);
	await hank.ask("STATS G", / 481 /);
	await dave.ask(`OS OPER ADD ${dave.nick} netadmin`, /Access denied/);
	const whois = [];
	admin.clear();
	admin.send(`WHOIS ${dave.nick}`);
	await admin.wait(/ 318 /);
	whois.push(...admin.lines);
	expect(!whois.some((l) => / 313 /.test(l)), "WHOIS still shows the revoked user as an operator");
	await dave.ask(`OPER ${dave.nick} ${PW}`, / 491 /);
	hank.close();
	step("OperServ OPER DEL takes operator status from every live session using the grant, and they can't put it back");

	// ── dropped accounts ──
	const club = `#club-${sfx}`;
	const owner = await client(`own${sfx}`, ip(30));
	await owner.ask(`NS REGISTER ${PW}`, /registered/i);
	owner.send(`JOIN ${club}`);
	await owner.wait(new RegExp(` 366 \\S+ ${club} `));
	await owner.ask(`CS REGISTER ${club}`, /is now registered/);
	await owner.ask(`MODE ${club} +k sesame`, /MODE .* \+k/);
	await admin.ask(`OS OPER ADD ${owner.nick} locop`, /may now \/OPER/);
	const second = await client(`sec${sfx}`, ip(31)); // another connection logged in to the same account
	await second.ask(`NS IDENTIFY ${owner.nick} ${PW}`, /Password accepted/);
	second.clear();
	await owner.ask(`NS DROP ${PW}`, /has been dropped/);
	await second.wait(/has been dropped\. You have been logged out/);
	await second.ask("NS SET PASSWORD another-password", /must be identified/);
	const grants = [];
	admin.clear();
	admin.send("OS OPER LIST");
	await admin.wait(/Oper grants/);
	await sleep(300);
	grants.push(...admin.lines);
	expect(!grants.some((l) => l.includes(` ${owner.nick} `)), "the dropped account's oper grant is still listed");
	owner.send("QUIT");
	await sleep(500);
	const taker = make(owner.nick, ip(32)); // someone else takes the freed name
	await taker.connect();
	await taker.ask(`NS REGISTER other-${PW}`, /registered/i);
	await taker.ask(`JOIN ${club}`, / 475 /);
	await taker.ask(`OPER ${owner.nick} other-${PW}`, / 491 /);
	await taker.ask(`JOIN ${club} sesame`, new RegExp(` 366 \\S+ ${club} `));
	expect(!taker.lines.some((l) => /MODE .* \+\w*q/.test(l)), "the new holder of the name was given founder rank");
	await taker.ask(`CS SET ${club} DESC taken`, /Access denied/);
	await admin.ask(`CS DROP ${club}`, /has been dropped/);
	step("a dropped account's channel founder rights, oper grant and other logins don't pass to whoever registers the name next");

	// ── login lockout ──
	const frank = await client(`frnk${sfx}`, ip(40));
	await frank.ask(`NS REGISTER ${PW}`, /registered/i);
	await frank.ask("NS LOGOUT", /logged out/);
	const guesser = make(`gues${sfx}`, ip(41));
	await guesser.open();
	guesser.send("CAP REQ :sasl");
	await guesser.wait(/ACK :?sasl/);
	for (let i = 0; i < 8; i++) expect((await sasl(guesser, frank.nick, "wrong-password")) === "904", "a wrong password was accepted");
	expect((await sasl(guesser, frank.nick, PW)) === "904", "an address that sent 8 wrong passwords wasn't locked out");
	await frank.ask(`NS IDENTIFY ${PW}`, /Password accepted/);
	const elsewhere = await client(`else${sfx}`, ip(42));
	await elsewhere.ask(`NS IDENTIFY ${frank.nick} ${PW}`, /Password accepted/);
	guesser.close();
	step("8 wrong passwords lock out the address that sent them, not the account: its owner still logs in from elsewhere");

	// ── reset codes ──
	const erin = await client(`erin${sfx}`, ip(50));
	let t = Date.now();
	await erin.ask(`NS REGISTER ${PW} ${erin.nick}@example.com`, /confirmation code has been sent/);
	await erin.ask(`NS CONFIRM ${codeOf(await mail(new RegExp(`account ${erin.nick} on`), t))}`, /is confirmed/);
	await erin.ask("NS LOGOUT", /logged out/);
	t = Date.now();
	await erin.ask(`NS RESETPASS ${erin.nick}`, /reset code has been sent/);
	const erinCode = codeOf(await mail(new RegExp(`password reset was requested for the IRC account ${erin.nick}`), t));
	const pest = await client(`pest${sfx}`, ip(51));
	for (let i = 0; i < 5; i++) await pest.ask(`NS RESETPASS ${erin.nick} AAAAAAAAAA whatever-pass`, /That code is not correct/);
	await pest.ask(`NS RESETPASS ${erin.nick} AAAAAAAAAA whatever-pass`, /Too many wrong codes/);
	await erin.ask(`NS RESETPASS ${erin.nick} ${erinCode} new-${PW}`, /Your password has been reset/);
	step("someone else's wrong reset codes count against them, and the owner's code still works");

	// ── connections that don't register ──
	const lurker = make(`lurk${sfx}`, ip(60));
	await lurker.open();
	lurker.send(`NICK ${lurker.nick}`);
	const opened = Date.now();
	await sleep(500);
	await admin.ask(`PRIVMSG ${lurker.nick} :are you there`, / 401 /);
	await lurker.none(/PRIVMSG/, 300);
	await admin.ask(`ISON ${lurker.nick}`, / 303 \S+ :?$/);
	await admin.ask(`INVITE ${lurker.nick} ${perm}`, / 401 /);
	await admin.ask(`ZLINE ${ip(61)} 10m :test ban`, /Z-Line for .* added/);
	const banned = make(`bann${sfx}`, ip(61));
	await banned.open();
	banned.send(`NICK ${banned.nick}`);
	await banned.wait(/ 465 /);
	await sleep(300);
	expect(banned.closed, "a Z-lined address that only sent NICK stayed connected");
	await admin.ask(`ZLINE -${ip(61)}`, /removed/);
	step("a connection that only sends NICK gets no private messages or invites, and a Z-lined address can't take a nick at all");

	console.log("  (waiting out the 60-second registration deadline)");
	await lurker.wait(/ERROR :Closing Link: .*Registration timeout/, 70_000);
	const waited = Math.round((Date.now() - opened) / 1000);
	expect(waited >= 55 && waited <= 70, `closed after ${waited}s`);
	await sleep(500);
	const reuse = await client(lurker.nick, ip(62));
	await reuse.ask(`WHOIS ${lurker.nick}`, / 311 /);
	step(`a connection that never registers is closed after ${waited}s and its nick is free again`);

	console.log("\nAll security regression checks passed.");
} catch (err) {
	console.error("✗", err.message);
	process.exitCode = 1;
} finally {
	for (const c of all) c.close();
}

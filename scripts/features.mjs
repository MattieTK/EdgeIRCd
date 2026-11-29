// End-to-end test of the server features: HELP, ranks, bans, NickServ,
// ChanServ, SASL, opers, X-lines, SA* commands, WATCH, KNOCK, STATUSMSG, SILENCE.
// Usage: node scripts/features.mjs [host] [tcpPort]
// Needs an oper block "admin:<password>:netadmin". The password comes from OPER_PASS,
// or for a local server from OPERS in .env (see scripts/oper.mjs).
import net from "node:net";
import { operPass } from "./oper.mjs";

const [host = "127.0.0.1", port = "6667"] = process.argv.slice(2);
const OPER_PASS = operPass(host);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sfx = Math.random().toString(36).slice(2, 6);

class Client {
	constructor(nick, ident = nick) {
		this.nick = nick;
		this.ident = ident;
		this.lines = [];
		this.waiters = [];
		this.closed = false;
	}
	connect(register = true) {
		return new Promise((resolve, reject) => {
			let buf = "";
			this.sock = net.connect({ host, port: Number(port) }, async () => {
				if (register) {
					this.send(`NICK ${this.nick}`);
					this.send(`USER ${this.ident} 0 * :${this.nick} test`);
					try {
						await this.wait(/ 376 /);
					} catch (e) {
						return reject(e);
					}
				}
				resolve(this);
			});
			this.sock.on("error", reject);
			this.sock.on("close", () => (this.closed = true));
			this.sock.on("data", (d) => {
				buf += d.toString("utf8");
				let i;
				while ((i = buf.indexOf("\r\n")) !== -1) {
					const line = buf.slice(0, i);
					buf = buf.slice(i + 2);
					if (line.startsWith("PING")) this.send("PONG" + line.slice(4));
					this.lines.push(line);
					this.waiters = this.waiters.filter((w) => !(w.re.test(line) && (w.resolve(line), true)));
				}
			});
		});
	}
	send(line) {
		this.sock.write(line + "\r\n");
	}
	/** Wait for a line matching `re` that arrives after the last clear(). */
	wait(re, ms = 6000) {
		const hit = this.lines.find((l) => re.test(l));
		if (hit) return Promise.resolve(hit);
		return new Promise((resolve, reject) => {
			const t = setTimeout(
				() => reject(new Error(`${this.nick}: timed out waiting for ${re}\n    ${this.lines.slice(-15).join("\n    ")}`)),
				ms,
			);
			this.waiters.push({ re, resolve: (l) => (clearTimeout(t), resolve(l)) });
		});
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
		this.sock?.destroy();
	}
}

const all = [];
const client = async (nick, ident) => {
	const c = new Client(nick, ident);
	all.push(c);
	return c.connect();
};
const step = (s) => console.log(`✓ ${s}`);

const A = `alice${sfx}`, B = `bob${sfx}`, C = `carol${sfx}`, D = `dave${sfx}`, E = `erin${sfx}`;
const chan = `#feat-${sfx}`;
const PW = `pw-${sfx}-secret`;

try {
	const alice = await client(A);
	const bob = await client(B);
	const carol = await client(C);

	// ── HELP ──
	alice.send("HELP");
	await alice.wait(/ 704 \S+ INDEX :/);
	await alice.wait(/ 706 \S+ INDEX :End of \/HELP/);
	alice.send("HELPOP CHANMODES");
	await alice.wait(/ 705 \S+ CHANMODES :\s+Q\s+No kicks/);
	alice.send("HELP NOSUCHTHING");
	await alice.wait(/ 524 /);
	step("HELP / HELPOP index and topics (704/705/706, 524 for unknown)");

	// ── ISUPPORT ──
	await alice.wait(/ 005 .*PREFIX=\(qaohv\)~&@%\+/);
	await alice.wait(/ 005 .*CHANMODES=beI,k,l,/);
	step("ISUPPORT advertises PREFIX=(qaohv)~&@%+ and CHANMODES=beI,k,l,...");

	// ── NickServ ──
	alice.send(`PRIVMSG NickServ :REGISTER ${PW} alice@example.com`);
	await alice.wait(/ 900 .* :You are now logged in as/);
	await alice.wait(new RegExp(`MODE ${A} :?\\+r`));
	bob.send(`NS REGISTER ${PW}`);
	await bob.wait(/ 900 /);
	alice.send(`NS INFO ${A}`);
	await alice.wait(/NickServ!.*NOTICE .*Registered:/);
	step("NickServ REGISTER logs in (900) and sets +r; NS alias and INFO work");

	// Taking a registered nick triggers protection
	const imp = new Client(`imp${sfx}`);
	all.push(imp);
	await imp.connect();
	alice.send(`NS LOGOUT`);
	await alice.wait(/ 901 /);
	alice.send(`NICK ${A}_away`);
	await alice.wait(new RegExp(`NICK :?${A}_away`));
	imp.send(`NICK ${A}`);
	await imp.wait(/NickServ!.*registered and protected/);
	imp.send(`NICK imp${sfx}`);
	await imp.wait(new RegExp(`NICK :?imp${sfx}`));
	alice.send(`NICK ${A}`);
	alice.send(`NS IDENTIFY ${PW}`);
	await alice.wait(/Password accepted/);
	step("Registered nick protection warns impostors; LOGOUT / IDENTIFY work");

	// ── Ranks and ChanServ ──
	alice.send(`JOIN ${chan}`);
	await alice.wait(new RegExp(` 353 ${A} = ${chan} :@${A}`));
	alice.send(`CS REGISTER ${chan} Feature test channel`);
	await alice.wait(new RegExp(`:ChanServ!\\S+ MODE ${chan} \\+rq ${A}`));
	await alice.wait(/is now registered to/);
	alice.send(`CS ACCESS ${chan} ADD ${B} AOP`);
	await alice.wait(/added to the .* access list at level AOP/);
	bob.send(`JOIN ${chan}`);
	await bob.wait(new RegExp(`:ChanServ!\\S+ MODE ${chan} \\+o ${B}`));
	step("ChanServ REGISTER gives founder +q; ACCESS AOP auto-ops on join");

	carol.send(`JOIN ${chan}`);
	await carol.wait(/ 366 /);
	alice.send(`MODE ${chan} +h ${C}`);
	await carol.wait(new RegExp(`MODE ${chan} \\+h ${C}`));
	carol.send(`MODE ${chan} +o ${C}`);
	await carol.wait(/ 482 .*privileges to set \+o/);
	carol.send(`KICK ${chan} ${B} :try`);
	await carol.wait(/ 482 .*higher or equal rank/);
	bob.send(`MODE ${chan} -q ${A}`);
	await bob.wait(/ 482 /);
	alice.send(`NAMES ${chan}`);
	await alice.wait(new RegExp(` 353 .*~${A}`));
	await alice.wait(new RegExp(` 353 .*%${C}`));
	step("Ranks: ~ owner, @ op, % halfop; halfop can't +o or kick ops; op can't -q owner");

	// multi-prefix
	const dave = await client(D);
	dave.send("CAP REQ :multi-prefix");
	await dave.wait(/CAP .* ACK :?multi-prefix/);
	dave.send(`NAMES ${chan}`);
	await dave.wait(new RegExp(` 353 .*~@${A}`));
	step("multi-prefix shows all ranks (~@)");

	// ── Bans / exceptions / quiet ──
	alice.send(`MODE ${chan} +b ~quiet:${D}!*@*`);
	await alice.wait(/MODE .* \+b ~quiet:/);
	dave.send(`JOIN ${chan}`);
	await dave.wait(/ 366 /);
	dave.send(`PRIVMSG ${chan} :can you hear me`);
	await dave.wait(/ 404 .*You are banned/);
	alice.send(`MODE ${chan} -b ~quiet:${D}!*@*`);
	alice.send(`MODE ${chan} +b ${D}!*@*`);
	alice.send(`KICK ${chan} ${D} :out`);
	await dave.wait(new RegExp(`KICK ${chan} ${D}`));
	dave.clear();
	dave.send(`JOIN ${chan}`);
	await dave.wait(/ 474 /);
	alice.send(`MODE ${chan} +e ${D}!*@*`);
	await alice.wait(/MODE .* \+e /);
	dave.clear();
	dave.send(`JOIN ${chan}`);
	await dave.wait(/ 366 /);
	alice.send(`MODE ${chan} b`);
	await alice.wait(new RegExp(` 367 ${A} ${chan} ${D}!\\*@\\*`));
	await alice.wait(/ 368 /);
	step("Bans (+b, ~quiet extban), exceptions (+e) and ban list numerics (367/368)");

	// ── Channel flags ──
	alice.send(`MODE ${chan} +cT`);
	await alice.wait(/MODE .* \+cT/);
	dave.clear();
	dave.send(`PRIVMSG ${chan} :\x0304red\x03`);
	await dave.wait(/ 404 .*Color is not permitted/);
	dave.clear();
	dave.send(`NOTICE ${chan} :hello`);
	await dave.none(/ 404 /); // NOTICE refusals are silent
	alice.send(`MODE ${chan} -cT+N`);
	await alice.wait(/MODE .* -cT\+N/);
	dave.send(`NICK ${D}x`);
	await dave.wait(/ 447 .*\+N/);
	alice.send(`MODE ${chan} -N`);
	step("Channel flags +c, +T, +N enforced");

	// ── STATUSMSG ──
	bob.clear();
	carol.clear();
	dave.clear();
	alice.send(`PRIVMSG @${chan} :ops only`);
	await bob.wait(new RegExp(`PRIVMSG @${chan} :ops only`));
	await carol.none(/ops only/, 300);
	await dave.none(/ops only/, 300);
	step("STATUSMSG: PRIVMSG @#chan reaches only ops and above");

	// ── KNOCK / INVITE ──
	alice.send(`MODE ${chan} +i`);
	await alice.wait(/MODE .* \+i/);
	const erin = await client(E);
	erin.send(`JOIN ${chan}`);
	await erin.wait(/ 473 /);
	erin.send(`KNOCK ${chan} :let me in`);
	await alice.wait(/\[Knock\] by .*let me in/);
	alice.send(`INVITE ${E} ${chan}`);
	await erin.wait(new RegExp(`INVITE ${E} :?${chan}`));
	erin.send(`JOIN ${chan}`);
	await erin.wait(/ 366 /);
	step("KNOCK notifies ops of +i channels; INVITE lets the user in");

	// ── SASL ──
	const sasl = new Client(`sasl${sfx}`);
	all.push(sasl);
	await sasl.connect(false);
	sasl.send("CAP LS 302");
	await sasl.wait(/CAP \* LS :.*sasl=PLAIN/);
	sasl.send("CAP REQ :sasl");
	await sasl.wait(/ACK :?sasl/);
	sasl.send(`NICK ${B}_2`);
	sasl.send(`USER sasl 0 * :sasl`);
	sasl.send("AUTHENTICATE PLAIN");
	await sasl.wait(/^AUTHENTICATE \+/);
	sasl.send(`AUTHENTICATE ${Buffer.from(`\0${B}\0${PW}`).toString("base64")}`);
	await sasl.wait(/ 900 .* :You are now logged in as/);
	await sasl.wait(/ 903 /);
	sasl.send("CAP END");
	await sasl.wait(/ 001 /);
	sasl.send(`WHOIS ${sasl.nick.replace("sasl", "sasl")}`);
	step("SASL PLAIN authentication (903) before registration");

	// ── WATCH / MONITOR / WHOWAS ──
	carol.send(`WATCH +gone${sfx}`);
	await carol.wait(/ 605 /);
	carol.send(`MONITOR + gone${sfx}`);
	await carol.wait(/ 731 /);
	const gone = await client(`gone${sfx}`);
	await carol.wait(new RegExp(` 600 ${C} gone${sfx} `));
	await carol.wait(new RegExp(` 730 ${C} :gone${sfx}!`));
	gone.send("QUIT :bye");
	await carol.wait(new RegExp(` 601 ${C} gone${sfx} `));
	await sleep(300);
	carol.send(`WHOWAS gone${sfx}`);
	await carol.wait(new RegExp(` 314 ${C} gone${sfx} `));
	await carol.wait(/ 369 /);
	step("WATCH (600/601), MONITOR (730/731) and WHOWAS (314/369)");

	// ── SILENCE ──
	erin.send(`SILENCE +${D}!*@*`);
	await erin.wait(/SILENCE \+/);
	dave.send(`PRIVMSG ${E} :are you there`);
	await erin.none(/are you there/);
	step("SILENCE drops private messages from matching users");

	// ── User modes ──
	erin.send(`MODE ${E} +R`);
	await erin.wait(new RegExp(`MODE ${E} :?\\+R`));
	dave.clear();
	dave.send(`SILENCE -x`); // no-op
	erin.send(`SILENCE -${D}!*@*`);
	dave.send(`PRIVMSG ${E} :hi again`);
	await dave.wait(/ 531 .*identify/);
	erin.send(`MODE ${E} +o`);
	await erin.none(new RegExp(`MODE ${E} :?\\+o`), 300);
	step("User modes: +R blocks unidentified senders (531); +o can't be self-set");

	// ── Opers ──
	alice.send(`OPER admin wrong-password`);
	await alice.wait(/ 464 /);
	alice.send(`OPER admin ${OPER_PASS}`);
	await alice.wait(/ 381 .*Network Administrator/);
	await alice.wait(/ 008 /);
	alice.send(`WHOIS ${A}`);
	await alice.wait(/ 313 .*is a Network Administrator/);
	await alice.wait(/ 330 .* :is logged in as/);
	step("OPER with an oper block (381); WHOIS shows 313 and 330");

	// OperServ grant → account-based oper
	alice.send(`OS OPER ADD ${B} globop`);
	await alice.wait(/may now \/OPER/);
	bob.send(`OPER ${B} ${PW}`);
	await bob.wait(/ 381 .*globop/);
	bob.send(`SAJOIN ${D} #nope`);
	await bob.wait(/ 481 /); // globop lacks "sa"
	step("OperServ OPER ADD grants oper to an account; class privileges enforced");

	// Server notices: alice (+s) sees connects
	alice.clear();
	const watcher = await client(`snote${sfx}`);
	await alice.wait(new RegExp(`\\*\\*\\* Client connecting: snote${sfx}`));
	watcher.close();
	step("Server notices (+s snomask c) reach opers");

	// SA* and CHG*
	alice.send(`SAJOIN ${D} #sajoin-${sfx}`);
	await dave.wait(new RegExp(`JOIN :?#sajoin-${sfx}`));
	alice.send(`CHGHOST ${D} vhost.example`);
	await dave.wait(/ 396 .*vhost\.example/);
	alice.send(`SAMODE ${chan} +v ${D}`);
	await dave.wait(new RegExp(`:[^! ]+ MODE ${chan} \\+v ${D}`));
	step("SAJOIN, CHGHOST (396) and SAMODE");

	// G-line by ident, applies to online users and future connects
	const evil = await client(`evil${sfx}`, `evil${sfx}`);
	alice.send(`GLINE ~evil${sfx}@* 1h :testing glines`);
	await evil.wait(/ 465 .*testing glines/);
	await evil.wait(/ERROR :Closing Link/);
	await alice.wait(/added G-Line for ~evil/);
	const evil2 = new Client(`evil2${sfx}`, `evil${sfx}`);
	all.push(evil2);
	await evil2.connect(false);
	evil2.send(`NICK evil2${sfx}`);
	evil2.send(`USER evil${sfx} 0 * :again`);
	await evil2.wait(/ 465 /);
	alice.send("STATS G");
	await alice.wait(new RegExp(` 223 ${A} G ~evil${sfx}@\\* `));
	alice.send(`GLINE -~evil${sfx}@*`);
	await alice.wait(/removed/);
	step("GLINE kills matching users, blocks reconnects, shows in STATS G, and can be removed");

	// KILL and WALLOPS
	alice.send(`WALLOPS :network maintenance soon`);
	await carol.wait(/WALLOPS :network maintenance soon/);
	alice.send(`KILL ${D} :testing kill`);
	await dave.wait(/ERROR :Closing Link: .*Killed \(\S+ \(testing kill\)\)/);
	await carol.wait(new RegExp(`:${D}!\\S+ QUIT :Killed`));
	step("WALLOPS reaches +w users; KILL disconnects with a reason");

	// LUSERS / MAP / ADMIN / RULES
	carol.send("LUSERS");
	await carol.wait(/ 252 \S+ \d+ :operator\(s\) online/);
	carol.send("RULES");
	await carol.wait(/ 309 /);
	carol.send("ADMIN");
	await carol.wait(/ 259 /);
	carol.send("MAP");
	await carol.wait(/ 007 /);
	step("LUSERS, RULES, ADMIN, MAP");

	// Registered channel survives being empty
	for (const c of [alice, bob, carol, erin]) c.send(`PART ${chan}`);
	await sleep(500);
	alice.send(`JOIN ${chan}`);
	await alice.wait(new RegExp(`:ChanServ!\\S+ MODE ${chan} \\+qo ${A} ${A}`));
	alice.send(`CS INFO ${chan}`);
	await alice.wait(/Founder: /);
	alice.send(`CS DROP ${chan}`);
	await alice.wait(/has been dropped/);
	step("Registered channels persist when empty and re-op the founder; DROP works");

	console.log("\nAll feature checks passed.");
} catch (err) {
	console.error("✗", err.message);
	process.exitCode = 1;
} finally {
	for (const c of all) c.close();
}

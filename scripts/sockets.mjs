// End-to-end test of channel delivery over the gateways' WebSockets to
// channels (src/gateway.ts): that members are actually on sockets, that lines
// stay in order while a member moves onto one, and that QUIT, NICK, KICK,
// PART, deaf mode and server-time behave as they do through sessions.
// Usage: node scripts/sockets.mjs [host] [port]
// Run it with CHANNEL_SOCKETS="off" on the server too: everything but the
// first check should still pass (pass --off to skip that check).
import net from "node:net";

const args = process.argv.slice(2);
const off = args.includes("--off");
const [host = "127.0.0.1", port = "6667"] = args.filter((a) => !a.startsWith("--"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Client {
	constructor(nick) {
		Object.assign(this, { nick, lines: [], waiters: [] });
	}
	connect(caps = "") {
		return new Promise((resolve, reject) => {
			let buf = "";
			this.sock = net.connect({ host, port: Number(port) }, async () => {
				if (caps) this.send(`CAP REQ :${caps}`);
				this.send(`NICK ${this.nick}`);
				this.send(`USER ${this.nick} 0 * :${this.nick}`);
				if (caps) this.send("CAP END");
				this.wait(/ 376 /).then(() => resolve(this), reject);
			});
			this.sock.on("error", reject);
			this.sock.on("data", (d) => {
				buf += d.toString("utf8");
				let i;
				while ((i = buf.indexOf("\r\n")) !== -1) {
					const line = buf.slice(0, i);
					buf = buf.slice(i + 2);
					if (/^(@\S+ )?PING/.test(line)) this.send("PONG" + line.replace(/^(@\S+ )?PING/, ""));
					this.lines.push(line);
					this.waiters = this.waiters.filter((w) => !(w.re.test(line) && (w.resolve(line), true)));
				}
			});
		});
	}
	send(line) {
		this.sock.write(line + "\r\n");
	}
	wait(re, ms = 8000) {
		const hit = this.lines.find((l) => re.test(l));
		if (hit) return Promise.resolve(hit);
		return new Promise((resolve, reject) => {
			const t = setTimeout(() => reject(new Error(`${this.nick}: timed out waiting for ${re}\n    ${this.lines.slice(-12).join("\n    ")}`)), ms);
			this.waiters.push({ re, resolve: (l) => (clearTimeout(t), resolve(l)) });
		});
	}
	count(re) {
		return this.lines.filter((l) => re.test(l)).length;
	}
	clear() {
		this.lines = [];
	}
	async join(chan) {
		this.send(`JOIN ${chan}`);
		await this.wait(new RegExp(` 366 \\S+ ${chan} `));
	}
	close() {
		this.sock?.destroy();
	}
}

const s = Math.random().toString(36).slice(2, 6);
const chan = `#sock-${s}`;
const chan2 = `#sock2-${s}`;
const step = (m) => console.log(`✓ ${m}`);
const all = [];
const client = async (name, caps) => {
	const c = new Client(`${name}_${s}`);
	all.push(c);
	await c.connect(caps);
	return c;
};
/** The numbers in every "<tag> <n>" channel message a client has received, in arrival order. */
const numbers = (c, tag) => c.lines.map((l) => l.match(new RegExp(` PRIVMSG ${chan} :${tag} (\\d+)$`))).filter(Boolean).map((m) => Number(m[1]));

try {
	const a = await client("sa");
	a.send(`NS REGISTER secret-${s}`);
	await a.wait(/registered/i);
	await a.join(chan);
	a.send(`CS REGISTER ${chan} socket test`);
	await a.wait(new RegExp(`:ChanServ!\\S+ MODE ${chan} `));
	const b = await client("sb");
	const c = await client("sc");
	await Promise.all([b.join(chan), c.join(chan)]);

	// Members end up on sockets (ChanServ INFO reports how many).
	if (!off) {
		let line = "";
		for (let i = 0; i < 20; i++) {
			await sleep(500);
			a.clear();
			a.send(`CS INFO ${chan}`);
			line = await a.wait(/Members: \d+ \(\d+ reached by direct socket\)/);
			if (/Members: 3 \(3 reached/.test(line)) break;
		}
		if (!/Members: 3 \(3 reached/.test(line)) throw new Error(`members aren't on sockets: ${line}`);
		step("all three members are reached by direct socket");
	}

	// A burst arrives complete and in order.
	b.clear();
	for (let i = 0; i < 40; i++) a.send(`PRIVMSG ${chan} :burst ${i}`);
	a.send(`PRIVMSG ${chan} :burst-done`);
	await b.wait(/:burst-done$/, 20000);
	const burst = numbers(b, "burst");
	if (burst.length !== 40 || burst.some((n, i) => n !== i)) throw new Error(`burst wrong: ${burst}`);
	step("a burst of 40 messages arrives complete and in order");

	// Joining while the channel is busy: after the join, the newcomer sees an
	// unbroken run of messages (none lost, repeated or out of order as it moves
	// from being reached through its session to its socket).
	const sender = (async () => {
		for (let i = 0; i < 60; i++) {
			c.send(`PRIVMSG ${chan} :stream ${i}`);
			await sleep(40);
		}
		c.send(`PRIVMSG ${chan} :stream-done`);
	})();
	await sleep(400);
	const d = await client("sd");
	await d.join(chan);
	await sender;
	await d.wait(/:stream-done$/, 20000);
	const run = numbers(d, "stream");
	if (run.length < 10) throw new Error(`newcomer saw only ${run.length} messages`);
	if (run.some((n, i) => n !== run[0] + i) || run.at(-1) !== 59) throw new Error(`newcomer's messages aren't an unbroken run: ${run}`);
	const joinAt = d.lines.findIndex((l) => new RegExp(` 366 \\S+ ${chan} `).test(l));
	const firstMsg = d.lines.findIndex((l) => / :stream \d+$/.test(l));
	if (firstMsg < joinAt) throw new Error("a channel message arrived before the end of the join");
	step(`a user joining a busy channel sees an unbroken run of messages (${run[0]} to 59)`);

	// QUIT and NICK reach someone who shares two channels exactly once.
	await Promise.all([a.join(chan2), d.join(chan2)]);
	await sleep(1500);
	a.clear();
	d.send(`PRIVMSG ${chan} :before nick`);
	d.send(`NICK sn_${s}`);
	await a.wait(new RegExp(`:sd_${s}!\\S+ NICK :?sn_${s}`));
	d.send(`PRIVMSG ${chan} :after nick`);
	await a.wait(/:after nick$/);
	const order = a.lines.filter((l) => /before nick|after nick| NICK /.test(l)).map((l) => (/ NICK /.test(l) ? "nick" : l.includes("before") ? "before" : "after"));
	if (order.join() !== "before,nick,after") throw new Error(`nick change out of order or repeated: ${order}`);
	a.clear();
	d.send("QUIT :bye");
	await a.wait(new RegExp(`:sn_${s}!\\S+ QUIT :`));
	a.send(`PRIVMSG ${chan} :after quit`);
	b.clear();
	await sleep(1000);
	if (a.count(/ QUIT /) !== 1) throw new Error(`saw ${a.count(/ QUIT /)} QUIT lines`);
	step("NICK and QUIT are seen once by someone sharing two channels, in order with messages");

	// KICK: the victim is told, hears nothing more, and can come back.
	b.clear();
	c.clear();
	a.send(`KICK ${chan} sb_${s} :out`);
	await b.wait(new RegExp(`:sa_${s}!\\S+ KICK ${chan} sb_${s} :out`));
	await c.wait(/ KICK /);
	b.clear();
	a.send(`PRIVMSG ${chan} :after kick`);
	await c.wait(/:after kick$/);
	await sleep(700);
	if (b.count(/after kick/)) throw new Error("kicked user still gets channel messages");
	await b.join(chan);
	await sleep(1500);
	a.send(`PRIVMSG ${chan} :welcome back`);
	await b.wait(/:welcome back$/);
	step("a kicked user is told, gets nothing more, and can rejoin");

	// PART, then rejoin straight away.
	b.clear();
	b.send(`PART ${chan}`);
	await b.wait(new RegExp(`:sb_${s}!\\S+ PART ${chan}`));
	b.clear();
	a.send(`PRIVMSG ${chan} :after part`);
	await c.wait(/:after part$/);
	await sleep(700);
	if (b.count(/after part/)) throw new Error("parted user still gets channel messages");
	b.send(`PART ${chan}`); // not on it
	await b.join(chan);
	a.send(`PRIVMSG ${chan} :again`);
	await b.wait(/:again$/);
	step("a user who parts gets nothing more, and can rejoin");

	// Deaf mode and server-time are applied to lines from sockets too.
	const t = await client("st", "server-time");
	await t.join(chan);
	await sleep(1500);
	a.send(`PRIVMSG ${chan} :tagged?`);
	const tagged = await t.wait(/:tagged\?$/);
	if (!/^@time=\d{4}-\d\d-\d\dT[\d:.]+Z :/.test(tagged)) throw new Error(`no server-time tag: ${tagged}`);
	if (/^@time/.test(await c.wait(/:tagged\?$/))) throw new Error("server-time tag sent to a client that didn't ask");
	t.send(`MODE st_${s} +d`);
	await t.wait(/MODE st_\w+ :?\+d/);
	await sleep(300);
	t.clear();
	a.send(`PRIVMSG ${chan} :to the deaf`);
	a.send(`TOPIC ${chan} :topic-${s}`);
	await t.wait(/ TOPIC .* :topic-/);
	if (t.count(/to the deaf/)) throw new Error("deaf user got a channel message");
	t.send(`MODE st_${s} -d`);
	await t.wait(/MODE st_\w+ :?-d/);
	await sleep(300);
	a.send(`PRIVMSG ${chan} :hearing again`);
	await t.wait(/:hearing again$/);
	step("server-time tags and deaf mode (+d) apply to channel lines");

	// A quiet channel is put to sleep; its sockets must still be there when it wakes.
	await sleep(25_000);
	if (!off) {
		a.clear();
		a.send(`CS INFO ${chan}`);
		const info = await a.wait(/Members: \d+ \(\d+ reached by direct socket\)/);
		const [, members, sockets] = info.match(/Members: (\d+) \((\d+) /);
		if (members !== sockets) throw new Error(`sockets lost while idle: ${info}`);
	}
	b.clear();
	a.send(`PRIVMSG ${chan} :still here`);
	await b.wait(/:still here$/);
	step("after 25s idle, the channel still reaches its members");

	console.log(`\nAll channel socket checks passed${off ? " (sockets off)" : ""}.`);
} catch (err) {
	console.error("✗", err.message);
	process.exitCode = 1;
} finally {
	for (const c of all) c.close();
}

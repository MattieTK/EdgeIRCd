// End-to-end test of the gateway / hibernating-session design: TLS, flood
// control, keepalive, ping timeouts, deaf mode with batched channel delivery,
// abrupt disconnects, state surviving hibernation, and nick protection (an alarm).
// Takes about three minutes. Usage: node scripts/gateway.mjs [host] [port] [tlsServername]
import net from "node:net";
import tls from "node:tls";

const [host = "127.0.0.1", port = "6667", servername = "irc.tk.gg"] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Client {
	constructor(name, { secure = false, autoPong = true } = {}) {
		Object.assign(this, { name, secure, autoPong, lines: [], waiters: [] });
	}
	connect() {
		return new Promise((resolve, reject) => {
			let buf = "";
			const opts = { host, port: Number(port) };
			this.sock = this.secure
				? tls.connect({ ...opts, servername }, resolve)
				: net.connect(opts, resolve);
			this.sock.on("error", reject);
			this.sock.on("close", () => (this.closed = true));
			this.sock.on("data", (d) => {
				buf += d.toString("utf8");
				let i;
				while ((i = buf.indexOf("\r\n")) !== -1) {
					const line = buf.slice(0, i);
					buf = buf.slice(i + 2);
					if (this.autoPong && /^PING/.test(line)) this.send("PONG" + line.slice(4));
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
			const t = setTimeout(() => reject(new Error(`${this.name}: timed out waiting for ${re}\n    ${this.lines.slice(-10).join("\n    ")}`)), ms);
			this.waiters.push({ re, resolve: (l) => (clearTimeout(t), resolve(l)) });
		});
	}
	count(re) {
		return this.lines.filter((l) => re.test(l)).length;
	}
	clear() {
		this.lines = [];
	}
	close() {
		this.sock?.destroy();
	}
}

async function register(c, nick) {
	await c.connect();
	c.send(`NICK ${nick}`);
	c.send(`USER ${nick} 0 * :${nick}`);
	await c.wait(/ 376 /);
}

const s = Math.random().toString(36).slice(2, 6);
const chan = `#gw-${s}`;
const step = (m) => console.log(`✓ ${m}`);
const all = [];

try {
	// TLS: handshake, +z, WHOIS 671 with the negotiated cipher.
	const t = new Client("tls", { secure: true });
	all.push(t);
	await register(t, `tls_${s}`);
	if (!t.sock.getProtocol()) throw new Error("no TLS");
	await t.wait(/ MODE tls_\w+ :?\+\w*z/);
	t.send(`WHOIS tls_${s}`);
	await t.wait(/ 671 .* :is using a Secure Connection \[TLSv1_3 /);
	step(`TLS works (${t.sock.getProtocol()}), sets +z, and WHOIS shows the cipher`);

	// PING from the client is answered by the gateway.
	t.send("PING :lag-check-42");
	await t.wait(/PONG \S+ :?lag-check-42/);
	step("client PING is answered");

	// Channel fan-out with batching, and deaf (+d) users skipping only channel messages.
	const a = new Client("a"), b = new Client("b"), d = new Client("deaf");
	all.push(a, b, d);
	await Promise.all([register(a, `ga_${s}`), register(b, `gb_${s}`), register(d, `gd_${s}`)]);
	a.send(`JOIN ${chan}`); // first, so a is the channel operator and may set the topic
	await a.wait(/ 366 /);
	for (const c of [b, d]) c.send(`JOIN ${chan}`);
	await Promise.all([a, b, d].map((c) => c.wait(/ 366 /)));
	d.send(`MODE gd_${s} +d`);
	await d.wait(/MODE gd_\w+ :?\+d/);
	await sleep(300);
	b.clear();
	d.clear();
	for (let i = 0; i < 15; i++) a.send(`PRIVMSG ${chan} :burst ${i}`);
	a.send(`TOPIC ${chan} :topic-${s}`);
	await b.wait(/TOPIC .* :topic-/);
	await d.wait(/TOPIC .* :topic-/);
	const got = b.lines.filter((l) => / PRIVMSG .* :burst \d+/.test(l)).map((l) => Number(l.match(/burst (\d+)/)[1]));
	if (got.length !== 15 || got.some((n, i) => n !== i)) throw new Error(`burst out of order or incomplete: ${got}`);
	if (d.count(/ PRIVMSG /)) throw new Error("deaf user got channel messages");
	step("a burst of 15 messages arrives complete and in order; +d users get the TOPIC but no messages");

	// Flood control: past the burst of 20, lines are paced at 4/s, not dropped.
	b.clear();
	const t0 = Date.now();
	for (let i = 0; i < 32; i++) a.send(`PRIVMSG ${chan} :flood ${i}`);
	await b.wait(/:flood 31$/, 15000);
	const took = (Date.now() - t0) / 1000;
	if (b.count(/:flood \d+$/) !== 32) throw new Error("flood lines lost");
	if (took < 2) throw new Error(`no pacing: 32 lines took ${took}s`);
	step(`32 lines are all delivered, paced by flood control (${took.toFixed(1)}s)`);

	// More than 200 queued lines: Excess Flood.
	const f = new Client("flooder");
	all.push(f);
	await register(f, `gf_${s}`);
	f.sock.write(Array.from({ length: 260 }, (_, i) => `PRIVMSG gb_${s} :x${i}\r\n`).join(""));
	await f.wait(/^ERROR :Closing Link: .*\(Excess Flood\)/);
	step("over 200 queued lines disconnects with Excess Flood");

	// Abrupt disconnect: peers see the QUIT.
	a.clear();
	b.close();
	await a.wait(new RegExp(`:gb_${s}!\\S+ QUIT :`));
	step("an abrupt disconnect is seen by channel peers as a QUIT");

	// Long waits run together: hibernation, keepalive, ping timeout, nick protection.
	const owner = new Client("owner"), squatter = new Client("squatter"), silent = new Client("silent", { autoPong: false });
	all.push(owner, squatter, silent);
	const ownerNick = `gp_${s}`;
	await register(owner, ownerNick);
	owner.send(`NS REGISTER secret-${s}`);
	await owner.wait(/registered/);
	owner.send("QUIT");
	await owner.wait(/^ERROR/);
	await register(silent, `gs_${s}`);
	const before = await (async () => {
		a.send(`AWAY :gone fishing`);
		await a.wait(/ 306 /);
		a.send(`WHOIS ga_${s}`);
		return a.wait(/ 319 /);
	})();

	await Promise.all([
		(async () => {
			await sleep(70_000); // long enough for idle sessions to hibernate
			a.clear();
			d.clear();
			a.send(`WHOIS ga_${s}`);
			const after = await a.wait(/ 319 /);
			await a.wait(/ 301 .* :gone fishing/);
			if (after.split(" :")[1] !== before.split(" :")[1]) throw new Error(`channels changed: ${before} / ${after}`);
			a.send(`PRIVMSG gd_${s} :still there?`);
			await d.wait(/:still there\?/);
			step("after 70s idle, channels, away status and delivery all still work");
		})(),
		(async () => {
			await silent.wait(/^PING /, 130_000);
			step("an idle client gets a PING from the server");
			await silent.wait(/^ERROR :Closing Link: .*\(Ping timeout\)/, 150_000);
			step("a client that never answers is disconnected with Ping timeout");
		})(),
		(async () => {
			await register(squatter, ownerNick);
			await squatter.wait(/This nickname is registered and protected/);
			await squatter.wait(/now being changed to Guest\d+/, 75_000);
			await squatter.wait(new RegExp(`:${ownerNick}!\\S+ NICK :?Guest\\d+`));
			step("nick protection renames an unidentified user after 60s (alarm)");
		})(),
	]);

	console.log("\nAll gateway checks passed.");
} catch (err) {
	console.error("✗", err.message);
	process.exitCode = 1;
} finally {
	for (const c of all) c.close();
}

// End-to-end smoke test: two raw TCP IRC clients and one WebSocket client.
// Usage: node scripts/smoke.mjs [host] [tcpPort] [httpOrigin]
//   defaults: 127.0.0.1 6667 http://127.0.0.1:5173
import net from "node:net";
import assert from "node:assert/strict";

const [host = "127.0.0.1", port = "6667", origin = "http://127.0.0.1:5173"] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Client {
	constructor(name) {
		this.name = name;
		this.lines = [];
		this.waiters = [];
	}
	push(line) {
		if (line.startsWith("PING")) this.send("PONG" + line.slice(4));
		this.lines.push(line);
		this.waiters = this.waiters.filter((w) => !(w.re.test(line) && (w.resolve(line), true)));
	}
	wait(re, ms = 5000) {
		const hit = this.lines.find((l) => re.test(l));
		if (hit) return Promise.resolve(hit);
		return new Promise((resolve, reject) => {
			const t = setTimeout(() => reject(new Error(`${this.name}: timed out waiting for ${re}\n  got:\n    ${this.lines.join("\n    ")}`)), ms);
			this.waiters.push({ re, resolve: (l) => (clearTimeout(t), resolve(l)) });
		});
	}
	clear() {
		this.lines = [];
	}
}

class TcpClient extends Client {
	connect() {
		return new Promise((resolve, reject) => {
			let buf = "";
			this.sock = net.connect({ host, port: Number(port) }, resolve);
			this.sock.on("error", reject);
			this.sock.on("data", (d) => {
				buf += d.toString("utf8");
				let i;
				while ((i = buf.indexOf("\r\n")) !== -1) {
					this.push(buf.slice(0, i));
					buf = buf.slice(i + 2);
				}
			});
		});
	}
	send(line) {
		this.sock.write(line + "\r\n");
	}
	close() {
		this.sock.destroy();
	}
}

class WsClient extends Client {
	connect() {
		return new Promise((resolve, reject) => {
			this.ws = new WebSocket(origin.replace(/^http/, "ws") + "/ws", ["text.ircv3.net"]);
			this.ws.onopen = resolve;
			this.ws.onerror = reject;
			this.ws.onmessage = (e) => String(e.data).split(/\r?\n/).filter(Boolean).forEach((l) => this.push(l));
		});
	}
	send(line) {
		this.ws.send(line);
	}
	close() {
		this.ws.close();
	}
}

async function register(c, nick) {
	await c.connect();
	c.send(`NICK ${nick}`);
	c.send(`USER ${nick} 0 * :${nick} the tester`);
	await c.wait(/ 001 /);
	await c.wait(/ 376 /);
}

const suffix = Math.random().toString(36).slice(2, 6);
const chan = `#smoke-${suffix}`;
const alice = new TcpClient("alice");
const bob = new TcpClient("bob");
const carol = new WsClient("carol");
const A = `alice_${suffix}`, B = `bob_${suffix}`, C = `carol_${suffix}`;

const step = (s) => console.log(`✓ ${s}`);
try {
	await register(alice, A);
	step("alice registered over TCP");

	// Nick collision
	const dup = new TcpClient("dup");
	await dup.connect();
	dup.send(`NICK ${A.toUpperCase()}`);
	await dup.wait(/ 433 /);
	dup.close();
	step("duplicate nick (case-insensitive) rejected with 433");

	await register(bob, B);
	await register(carol, C);
	step("bob registered over TCP, carol over WebSocket");

	alice.send(`JOIN ${chan}`);
	await alice.wait(new RegExp(` 353 ${A} = ${chan} :@${A}`));
	await alice.wait(/ 366 /);
	step("alice created channel and is op");

	alice.send(`TOPIC ${chan} :Each channel a Durable Object`);
	await alice.wait(/ TOPIC /);
	bob.send(`JOIN ${chan}`);
	await bob.wait(/ 332 .*Each channel a Durable Object/);
	await bob.wait(new RegExp(` 353 .*@${A}.*${B}|${B}.*@${A}`));
	await alice.wait(new RegExp(`:${B}!.* JOIN ${chan}`));
	carol.send(`JOIN ${chan}`);
	await carol.wait(/ 366 /);
	await bob.wait(new RegExp(`:${C}!.* JOIN ${chan}`));
	step("bob and carol joined, saw topic and names; join was broadcast");

	alice.send(`PRIVMSG ${chan} :hello from tcp`);
	await bob.wait(new RegExp(`:${A}!.* PRIVMSG ${chan} :hello from tcp`));
	await carol.wait(new RegExp(`:${A}!.* PRIVMSG ${chan} :hello from tcp`));
	carol.send(`PRIVMSG ${chan} :hello from websocket`);
	await alice.wait(/hello from websocket/);
	await bob.wait(/hello from websocket/);
	step("channel messages fan out across TCP and WebSocket clients");

	// Ordering under a burst
	for (let i = 0; i < 15; i++) alice.send(`PRIVMSG ${chan} :seq ${i}`);
	await bob.wait(/seq 14/);
	const seq = bob.lines.filter((l) => / :seq \d+$/.test(l)).map((l) => Number(l.split("seq ")[1]));
	assert.deepEqual(seq, [...Array(15).keys()]);
	step("15-message burst arrived in order");

	bob.send(`PRIVMSG ${C} :psst`);
	await carol.wait(new RegExp(`:${B}!.* PRIVMSG ${C} :psst`));
	bob.send(`PRIVMSG nobody_${suffix} :hi`);
	await bob.wait(/ 401 /);
	step("private messages route via the nick registry; unknown nick gives 401");

	alice.send(`MODE ${chan} +v ${B}`);
	await carol.wait(new RegExp(`MODE ${chan} \\+v ${B}`));
	bob.send(`TOPIC ${chan} :bob tries`);
	await bob.wait(/ 482 /);
	step("MODE +v broadcast; +t blocks non-op TOPIC");

	alice.send(`WHOIS ${B}`);
	await alice.wait(new RegExp(` 319 ${A} ${B} :.*${chan}`));
	await alice.wait(/ 318 /);
	step("WHOIS lists channels");

	bob.send(`NICK ${B}_x`);
	await alice.wait(new RegExp(`:${B}!.* NICK :?${B}_x`));
	await carol.wait(new RegExp(`:${B}!.* NICK :?${B}_x`));
	step("nick change propagated to channel peers");

	alice.send(`KICK ${chan} ${C} :bye`);
	await carol.wait(new RegExp(`KICK ${chan} ${C} :bye`));
	await bob.wait(new RegExp(`KICK ${chan} ${C}`));
	step("KICK broadcast");

	await sleep(2500); // directory updates are coalesced
	alice.send("LIST");
	await alice.wait(new RegExp(` 322 ${A} ${chan} 2 :\\[\\+nt\\] Each channel`));
	step("LIST shows the channel via the directory DO");

	bob.send("QUIT :done");
	await alice.wait(new RegExp(`:${B}_x!.* QUIT :Quit: done`));
	step("QUIT broadcast to peers");

	console.log("\nAll smoke checks passed.");
} catch (err) {
	console.error("✗", err.message);
	process.exitCode = 1;
} finally {
	for (const c of [alice, bob, carol]) c.close?.();
}

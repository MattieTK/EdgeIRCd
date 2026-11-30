// Tests the gateway's handling of channel WebSockets (src/gateway.ts) against
// fake sockets: the cases that are hard to cause from outside, such as a
// channel being reset, refusing a socket, or going silent.
// Usage: node --experimental-transform-types scripts/gateway-unit.mjs
import assert from "node:assert/strict";
import { CHANNEL_LEFT, Gateway, KEEPALIVE } from "../src/gateway.ts";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class FakeSocket {
	listeners = { message: [], close: [], error: [] };
	sent = [];
	closed = undefined;
	addEventListener(type, fn) {
		this.listeners[type].push(fn);
	}
	accept() {}
	send(data) {
		if (this.closed !== undefined) throw new Error("closed");
		this.sent.push(data);
	}
	close(code) {
		this.closed ??= code;
	}
	/** The other end sends a message. */
	say(obj) {
		for (const fn of this.listeners.message) fn({ data: typeof obj === "string" ? obj : JSON.stringify(obj) });
	}
	/** The other end closes. */
	hangUp(code = 1006) {
		for (const fn of this.listeners.close) fn({ code });
	}
}

/** A gateway wired to a fake session, client and channels. */
function setup(timing = {}) {
	const session = new FakeSocket();
	const written = [];
	const opens = []; // {channel, token, socket}
	let answer = () => new FakeSocket();
	const gateway = new Gateway(
		"irc.test",
		session,
		{ write: (lines) => (written.push(...lines), true), close: async () => {} },
		async () => {},
		() => null,
		{
			open: async (channel, token) => {
				const res = answer(channel);
				if (res instanceof Error) throw res;
				opens.push({ channel, token, socket: res });
				return res;
			},
			retryMs: 20,
			retryMaxMs: 80,
			syncTimeoutMs: 60,
			drainMs: 40,
			idleMs: 50,
			pongMs: 50,
			...timing,
		},
	);
	return {
		gateway, session, written, opens,
		answerWith: (fn) => (answer = fn),
		/** Join a channel and wait for its socket; `sync` says whether the session's go-ahead has come. */
		async join(channel, sync = true) {
			session.say({ j: channel });
			await sleep(1);
			const open = opens.at(-1);
			if (sync) session.say({ s: [channel, open.token] });
			return open.socket;
		},
		end: () => gateway.clientGone("test over"),
	};
}

const tests = {
	async "lines from a new channel socket wait for the session's go-ahead"() {
		const t = setup();
		const chan = await t.join("#a", false);
		chan.say({ l: ["from socket 1"] });
		t.session.say({ l: ["sent earlier, through the session"] });
		chan.say({ l: ["from socket 2"] });
		assert.deepEqual(t.written, ["sent earlier, through the session"]);
		t.session.say({ s: ["#a", "a stale token"] });
		assert.equal(t.written.length, 1);
		t.session.say({ s: ["#a", t.opens[0].token] });
		assert.deepEqual(t.written, ["sent earlier, through the session", "from socket 1", "from socket 2"]);
		chan.say({ l: ["from socket 3"] });
		assert.equal(t.written.at(-1), "from socket 3");
		t.end();
	},

	async "held lines are released if the go-ahead never comes"() {
		const t = setup();
		const chan = await t.join("#a", false);
		chan.say({ l: ["held"] });
		assert.deepEqual(t.written, []);
		await sleep(90);
		assert.deepEqual(t.written, ["held"]);
		t.end();
	},

	async "deaf users skip channel messages; server-time tags every line"() {
		const t = setup();
		const chan = await t.join("#a");
		t.session.say({ f: "d" });
		chan.say({ l: [":x PRIVMSG #a :hi"], m: 1 });
		chan.say({ l: [":x TOPIC #a :t"] });
		assert.deepEqual(t.written, [":x TOPIC #a :t"]);
		t.session.say({ f: "", c: "server-time" });
		chan.say({ l: [":x PRIVMSG #a :hi"], m: 1 });
		t.session.say({ l: [":irc.test 001 me :hi", "@time=2020-01-01T00:00:00.000Z :already tagged"] });
		assert.match(t.written[1], /^@time=\d{4}-\d\d-\d\dT[\d:.]+Z :x PRIVMSG #a :hi$/);
		assert.match(t.written[2], /^@time=\S+ :irc\.test 001/);
		assert.equal(t.written[3], "@time=2020-01-01T00:00:00.000Z :already tagged");
		t.end();
	},

	async "a QUIT arriving by several routes is shown once"() {
		const t = setup();
		const a = await t.join("#a");
		const b = await t.join("#b");
		a.say({ l: [":x QUIT :bye"], e: "ev1" });
		b.say({ l: [":x QUIT :bye"], e: "ev1" });
		t.session.say({ l: [":x QUIT :bye"], e: "ev1" });
		t.session.say({ l: [":y QUIT :bye"], e: "ev2" });
		a.say({ l: [":y QUIT :bye"], e: "ev2" });
		assert.deepEqual(t.written, [":x QUIT :bye", ":y QUIT :bye"]);
		t.end();
	},

	async "a channel that was reset is reconnected to, and its lines held again"() {
		const t = setup();
		const first = await t.join("#a");
		first.hangUp(1006);
		first.say({ l: ["from the dead socket"] });
		assert.equal(t.opens.length, 1);
		await sleep(40);
		assert.equal(t.opens.length, 2, "reconnected");
		const second = t.opens[1].socket;
		assert.notEqual(t.opens[1].token, t.opens[0].token);
		second.say({ l: ["after reset"] });
		assert.deepEqual(t.written, []);
		t.session.say({ s: ["#a", t.opens[1].token] });
		assert.deepEqual(t.written, ["after reset"]);
		t.end();
	},

	async "reconnects back off while a channel keeps failing, then succeed"() {
		const t = setup();
		t.answerWith(() => new Error("overloaded"));
		t.session.say({ j: "#a" });
		let tries = 0;
		t.answerWith(() => (++tries, new Error("overloaded")));
		await sleep(150);
		assert.ok(tries >= 2 && tries <= 12, `${tries} retries in 150ms`);
		t.answerWith(() => new FakeSocket());
		await sleep(120);
		assert.equal(t.opens.length, 1);
		t.opens[0].socket.say({ l: ["hello"] });
		t.session.say({ s: ["#a", t.opens[0].token] });
		assert.deepEqual(t.written, ["hello"]);
		t.end();
	},

	async "a refused socket isn't retried"() {
		for (const status of [403, 503]) {
			const t = setup();
			let tries = 0;
			t.answerWith(() => (++tries, status));
			t.session.say({ j: "#a" });
			await sleep(100);
			assert.equal(tries, 1, `status ${status}`);
			t.end();
		}
	},

	async "after a PART nothing more from the channel is shown, and there's no reconnect"() {
		const t = setup();
		const chan = await t.join("#a");
		t.session.say({ l: [":me PART #a"], x: "#a" });
		chan.say({ l: ["chatter from before the part"] });
		chan.hangUp(CHANNEL_LEFT);
		await sleep(60);
		assert.deepEqual(t.written, [":me PART #a"]);
		assert.equal(chan.closed, 1000);
		assert.equal(t.opens.length, 1);
		t.end();
	},

	async "a kicked user still gets the KICK line the channel sent before closing"() {
		const t = setup();
		const chan = await t.join("#a");
		t.session.say({ k: "#a" }); // the session hears first
		chan.say({ l: [":op KICK #a me :out"] });
		chan.hangUp(CHANNEL_LEFT);
		await sleep(60);
		assert.deepEqual(t.written, [":op KICK #a me :out"]);
		assert.equal(t.opens.length, 1, "no reconnect");
		// The same when the channel never closes its end: the gateway does, after a short wait.
		const t2 = setup();
		const chan2 = await t2.join("#a");
		t2.session.say({ k: "#a" });
		chan2.say({ l: [":op KICK #a me :out"] });
		await sleep(70);
		assert.equal(chan2.closed, 1000);
		chan2.say({ l: ["too late"] });
		assert.deepEqual(t2.written, [":op KICK #a me :out"]);
		t.end();
		t2.end();
	},

	async "rejoining replaces the old socket"() {
		const t = setup();
		const first = await t.join("#a");
		t.session.say({ x: "#a" });
		const second = await t.join("#a");
		first.hangUp(CHANNEL_LEFT); // late news from the old socket changes nothing
		first.say({ l: ["old"] });
		second.say({ l: ["new"] });
		await sleep(40);
		assert.deepEqual(t.written, ["new"]);
		assert.equal(t.opens.length, 2);
		t.end();
	},

	async "a silent socket is checked on, and replaced if it doesn't answer"() {
		const t = setup();
		const chan = await t.join("#a");
		await sleep(60);
		t.gateway.tick();
		assert.deepEqual(chan.sent, [KEEPALIVE]);
		chan.say(KEEPALIVE); // it answered
		await sleep(60);
		t.gateway.tick();
		assert.equal(chan.sent.length, 2, "asked again after another quiet spell");
		await sleep(60);
		t.gateway.tick(); // no answer this time
		assert.notEqual(chan.closed, undefined);
		await sleep(40);
		assert.equal(t.opens.length, 2, "reconnected");
		assert.deepEqual(t.written, []);
		t.end();
	},

	async "a PING with nothing in flight is answered at once, without the session"() {
		const t = setup();
		t.gateway.fromClient(["PING :lag"]);
		assert.deepEqual(t.written, [":irc.test PONG irc.test :lag"]);
		assert.deepEqual(t.session.sent, [], "the session wasn't woken");
		t.end();
	},

	async "a PONG waits for the replies to the commands before it"() {
		const t = setup();
		t.gateway.fromClient(["AWAY :gone", "PING one", "WHOIS x", "PING two"]);
		assert.deepEqual(t.session.sent.map((m) => JSON.parse(m).l), [["AWAY :gone"], ["WHOIS x"]]);
		assert.deepEqual(t.written, [], "no PONG before the session has answered");
		t.session.say({ l: ["306 reply"] });
		t.session.say({ a: 1 });
		assert.deepEqual(t.written, ["306 reply", ":irc.test PONG irc.test :one"]);
		t.gateway.fromClient(["PING three"]);
		assert.equal(t.written.length, 2, "a later PING also waits for the WHOIS");
		t.session.say({ l: ["318 reply"] });
		t.session.say({ a: 1 });
		assert.deepEqual(t.written.slice(2), ["318 reply", ":irc.test PONG irc.test :two", ":irc.test PONG irc.test :three"]);
		t.gateway.fromClient(["PING four"]);
		assert.equal(t.written.at(-1), ":irc.test PONG irc.test :four");
		t.end();
	},

	async "each client gets the tags and lines it negotiated"() {
		const t = setup();
		const chan = await t.join("#a");
		const msg = "@msgid=1;account=al;+react=x :al PRIVMSG #a :hi";
		const lines = [msg, "@$c=message-tags;msgid=2 :al TAGMSG #a", "@$n=extended-join :al JOIN #a", "@$c=extended-join :al JOIN #a al :Al"];
		chan.say({ l: lines });
		assert.deepEqual(t.written, [":al PRIVMSG #a :hi", ":al JOIN #a"], "no capabilities: no tags, and the plain JOIN");
		t.written.length = 0;
		t.session.say({ c: "message-tags account-tag extended-join" });
		chan.say({ l: lines });
		assert.deepEqual(t.written, [msg, "@msgid=2 :al TAGMSG #a", ":al JOIN #a al :Al"]);
		t.written.length = 0;
		t.session.say({ c: "server-time" });
		chan.say({ l: [msg] });
		assert.match(t.written[0], /^@time=[^;]+ :al PRIVMSG #a :hi$/, "only the time tag");
		t.end();
	},

	async "a line a client isn't due doesn't use up its one showing"() {
		const t = setup();
		const chan = await t.join("#a");
		t.session.say({ c: "away-notify" });
		t.session.say({ l: ["@$c=extended-monitor;$c=away-notify :al AWAY :out"], e: "ev1" });
		assert.deepEqual(t.written, [], "not monitoring with extended-monitor");
		chan.say({ l: ["@$c=away-notify :al AWAY :out"], e: "ev1" });
		chan.say({ l: ["@$c=away-notify :al AWAY :out"], e: "ev1" });
		assert.deepEqual(t.written, [":al AWAY :out"]);
		t.end();
	},

	async "a labelled PING gets a labelled PONG, and a labelled PONG an ACK"() {
		const t = setup();
		t.session.say({ c: "labeled-response" });
		t.gateway.fromClient(["@label=a1 PING :x", "@label=a2 PONG :x", "PONG :y", "PING"]);
		assert.deepEqual(t.written, ["@label=a1 :irc.test PONG irc.test :x", "@label=a2 :irc.test ACK"]);
		assert.deepEqual(t.session.sent.map((m) => JSON.parse(m).l), [["PING"]], "a PING with no token goes to the session");
		t.end();
	},

	async "disconnecting closes every channel socket"() {
		const t = setup();
		const a = await t.join("#a");
		const b = await t.join("#b");
		t.end();
		assert.equal(a.closed, 1000);
		assert.equal(b.closed, 1000);
		a.hangUp(1006);
		await sleep(40);
		assert.equal(t.opens.length, 2, "no reconnect after the client has gone");
	},
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
	try {
		await fn();
		console.log(`✓ ${name}`);
	} catch (err) {
		failed++;
		console.error(`✗ ${name}\n    ${err.message.split("\n").join("\n    ")}`);
	}
}
console.log(failed ? `\n${failed} failed.` : "\nAll gateway unit checks passed.");
process.exit(failed ? 1 : 0);

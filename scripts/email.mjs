// End-to-end test of NickServ email: confirmation codes, email change and
// password reset. Runs against `cf dev`, whose simulated send_email binding
// writes every message to .cloudflare/tmp/email/*/email-text/*.txt.
// Usage: node scripts/email.mjs [host] [tcpPort] [mailDir]
import net from "node:net";
import fs from "node:fs";
import path from "node:path";

const [host = "127.0.0.1", port = "6667", mailDir = ".cloudflare/tmp/email"] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Client {
	constructor(name) {
		this.name = name;
		this.lines = [];
		this.waiters = [];
	}
	connect() {
		return new Promise((resolve, reject) => {
			let buf = "";
			this.sock = net.connect({ host, port: Number(port) }, resolve);
			this.sock.on("error", reject);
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
	wait(re, ms = 6000) {
		const hit = this.lines.find((l) => re.test(l));
		if (hit) return Promise.resolve(hit);
		return new Promise((resolve, reject) => {
			const t = setTimeout(() => reject(new Error(`${this.name}: timed out waiting for ${re}\n  got:\n    ${this.lines.slice(-15).join("\n    ")}`)), ms);
			this.waiters.push({ re, resolve: (l) => (clearTimeout(t), resolve(l)) });
		});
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

const suffix = Math.random().toString(36).slice(2, 6);
const A = `mail_a_${suffix}`, B = `mail_b_${suffix}`;
const PW = "first-password", PW2 = "second-password";
const alice = new Client("alice"), bob = new Client("bob");
const step = (s) => console.log(`✓ ${s}`);

try {
	await register(alice, A);
	let t = Date.now();
	alice.send(`NS REGISTER ${PW} ${A}@example.com`);
	await alice.wait(new RegExp(`NickServ!.*NOTICE ${A} :A confirmation code has been sent to ${A}@example.com`));
	const verify = await mail(new RegExp(`account ${A} on`), t);
	alice.send(`NS INFO`);
	await alice.wait(/Email: .*\(unconfirmed\)/);
	step("REGISTER with an email sends a confirmation code; INFO shows it unconfirmed");

	alice.send(`NS RESETPASS ${A}`);
	await alice.wait(/no confirmed email address/);
	alice.send(`NS CONFIRM ZZZZZZZZ`);
	await alice.wait(/That code is not correct/);
	alice.send(`NS CONFIRM ${codeOf(verify).toLowerCase()}`);
	await alice.wait(new RegExp(`Your email address ${A}@example.com is confirmed`));
	alice.clear();
	alice.send(`NS INFO`);
	await alice.wait(/Email: /);
	if (alice.lines.some((l) => /unconfirmed/.test(l))) throw new Error("email still unconfirmed");
	step("wrong codes are refused; CONFIRM (case-insensitive) confirms the address; reset needs a confirmed address");

	t = Date.now();
	alice.send(`NS SET EMAIL ${A}@new.example`);
	await alice.wait(/Your current address stays in use until you CONFIRM/);
	const change = await mail(new RegExp(`account ${A} on`), t);
	alice.send(`NS INFO`);
	await alice.wait(new RegExp(`New email: ${A}@new.example \\(waiting for CONFIRM\\)`));
	t = Date.now();
	alice.send(`NS CONFIRM ${codeOf(change)}`);
	await alice.wait(new RegExp(`Your email address ${A}@new.example is confirmed`));
	await mail(new RegExp(`account ${A} on .* was changed to m\\*\\*\\*.@new\\.example`), t);
	step("SET EMAIL keeps the old address until the new one is confirmed, then notifies the old address");

	await register(bob, B);
	t = Date.now();
	bob.send(`NS RESETPASS ${A}`);
	await bob.wait(/A password reset code has been sent to m\*\*\*.@new\.example/);
	const reset = await mail(new RegExp(`password reset was requested for the IRC account ${A}`), t);
	bob.send(`NS RESETPASS ${A}`);
	await bob.wait(/sent less than a minute ago/);
	step("RESETPASS emails a code to the confirmed address, masked for the requester, with a cooldown");

	bob.send(`NS RESETPASS ${A} WRONG123 ${PW2}`);
	await bob.wait(/That code is not correct/);
	t = Date.now();
	bob.send(`NS RESETPASS ${A} ${codeOf(reset)} ${PW2}`);
	await bob.wait(new RegExp(` 900 ${B} .* ${A} :You are now logged in as ${A}`));
	await bob.wait(/Your password has been reset/);
	await mail(new RegExp(`password for the IRC account ${A} .* reset with an emailed code`), t);
	bob.send(`NS RESETPASS ${A} ${codeOf(reset)} ${PW}`);
	await bob.wait(/no active code/);
	step("RESETPASS with the code sets the password, logs in, sends a notice, and the code is single-use");

	alice.clear();
	alice.send(`NS LOGOUT`);
	alice.send(`NS IDENTIFY ${A} ${PW}`);
	await alice.wait(/Invalid password/);
	alice.send(`NS IDENTIFY ${A} ${PW2}`);
	await alice.wait(/Password accepted/);
	step("old password no longer works; the new one does");

	t = Date.now();
	alice.send(`NS SET PASSWORD third-password`);
	await alice.wait(/Password changed/);
	await mail(new RegExp(`password for the IRC account ${A} .* was just changed`), t);
	alice.send(`NS SET EMAIL NONE`);
	await alice.wait(/email address has been removed/);
	step("SET PASSWORD sends a security notice; SET EMAIL NONE removes the address");

	console.log("\nAll email checks passed.");
} catch (err) {
	console.error("✗", err.message);
	process.exitCode = 1;
} finally {
	alice.close();
	bob.close();
}

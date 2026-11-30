// IRC wire format helpers (RFC 1459 / RFC 2812 / modern.ircdocs.horse).

import type { WhoRow, Whox } from "./types.ts";

export const VERSION = "EdgeIRCd-0.1.0";
export const NICKLEN = 30;
export const CHANNELLEN = 50;
export const TOPICLEN = 390;
export const MAX_CHANNELS_PER_USER = 50;
export const MAX_TARGETS = 4;
export const MAX_MODES = 12;
export const MAX_LIST_ENTRIES = 100;
export const MAX_WATCH = 128;
export const MAX_SILENCE = 15;
/** Longest mask WHO will search for: room for nick!user@host with wildcards. */
export const MAX_WHO_MASK = 128;

export interface IrcMessage {
	tags: Record<string, string>;
	prefix?: string;
	command: string;
	params: string[];
}

/** Parse one IRC line (without CRLF). Returns null for empty/garbage lines. */
export function parse(raw: string): IrcMessage | null {
	let line = raw;
	const tags: Record<string, string> = {};
	if (line.startsWith("@")) {
		const sp = line.indexOf(" ");
		if (sp === -1) return null;
		for (const tag of line.slice(1, sp).split(";")) {
			if (!tag) continue;
			const eq = tag.indexOf("=");
			if (eq === -1) tags[tag] = "";
			else tags[tag.slice(0, eq)] = tag.slice(eq + 1);
		}
		line = line.slice(sp + 1).trimStart();
	}
	let prefix: string | undefined;
	if (line.startsWith(":")) {
		const sp = line.indexOf(" ");
		if (sp === -1) return null;
		prefix = line.slice(1, sp);
		line = line.slice(sp + 1).trimStart();
	}
	const params: string[] = [];
	let command = "";
	while (line.length > 0) {
		if (command && line.startsWith(":")) {
			params.push(line.slice(1));
			break;
		}
		const sp = line.indexOf(" ");
		const word = sp === -1 ? line : line.slice(0, sp);
		if (!command) command = word.toUpperCase();
		else params.push(word);
		if (sp === -1) break;
		line = line.slice(sp + 1).replace(/^ +/, "");
	}
	if (!command) return null;
	return { tags, prefix, command, params };
}

// Commands whose final parameter is free text; like most servers, always send it as trailing.
const TEXT_ONLY = new Set(["QUIT", "ERROR", "NICK", "WALLOPS", "AWAY", "SETNAME"]);
const TEXT_LAST = new Set(["PRIVMSG", "NOTICE", "TOPIC", "PART", "KICK", "PONG"]);
const NO_TRAIL = new Set(["004", "005", "324", "329", "333", "341"]);

/** Serialize a message. The final parameter is made trailing when needed. */
export function fmt(prefix: string | undefined, command: string, ...params: string[]): string {
	let out = prefix ? `:${prefix} ${command}` : command;
	const alwaysTrail =
		TEXT_ONLY.has(command) ||
		(TEXT_LAST.has(command) && params.length >= 2) ||
		(/^\d{3}$/.test(command) && !NO_TRAIL.has(command));
	params.forEach((p, i) => {
		const last = i === params.length - 1;
		if (last && (alwaysTrail || p === "" || p.includes(" ") || p.startsWith(":"))) out += ` :${p}`;
		else out += ` ${p}`;
	});
	return out;
}

/** Put message tags (`tags`, without the leading @) on a line, ahead of any it already has. */
export function withTags(tags: string, line: string): string {
	if (!tags) return line;
	return line.startsWith("@") ? `@${tags};${line.slice(1)}` : `@${tags} ${line}`;
}

// Everyone a line goes to is sent the same text; each client's gateway decides whether its
// client gets it (see Gateway.shape). These mark a line for the gateway and never reach a client.
/** A line only for clients that negotiated all of these capabilities (comma-separated). */
export const onlyWith = (caps: string, line: string) => withTags(`$c=${caps}`, line);
/** A line only for clients that negotiated none of these capabilities. */
export const onlyWithout = (caps: string, line: string) => withTags(`$n=${caps}`, line);

/** The longest tag section a client may send, counting the leading @ and the space after it. */
export const MAX_CLIENT_TAGS = 4096;

/** The client-only tags (`+name`) of a message, as they were sent, ready to relay. */
export function clientTags(tags: Record<string, string>): string {
	const out: string[] = [];
	for (const [k, v] of Object.entries(tags)) if (k.startsWith("+") && k.length > 1) out.push(v === "" ? k : `${k}=${v}`);
	return out.join(";");
}

/** Parse the second parameter of a WHOX request, `%fields[,token]`. */
export function parseWhox(arg: string | undefined): Whox | undefined {
	if (!arg?.startsWith("%")) return undefined;
	const [fields, token = ""] = arg.slice(1).split(",");
	return { fields, token: /^\d{1,3}$/.test(token) ? token : "0" };
}

/** One WHO reply: 352, or 354 with the requested fields in WHOX's fixed order. */
export function whoLine(server: string, to: string, r: WhoRow, whox?: Whox): string {
	if (!whox) return fmt(server, "352", to, r.channel, r.user, r.host, server, r.nick, r.flags, `0 ${r.realname}`);
	const values: Record<string, string> = {
		t: whox.token, c: r.channel, u: r.user, i: "255.255.255.255", h: r.host, s: server, n: r.nick, f: r.flags,
		d: "0", l: "0", a: r.account || "0", o: "n/a", r: r.realname,
	};
	return fmt(server, "354", to, ...[..."tcuihsnfdlaor"].filter((f) => whox.fields.includes(f)).map((f) => values[f]));
}

/** Whether a WHO mask matches a user: against the nick, nick!user@host, host or real name. */
export function whoMatches(mask: string, u: { nick: string; user: string; host: string; realname: string }): boolean {
	return [u.nick, `${u.nick}!${u.user}@${u.host}`, u.host, u.realname].some((v) => matchMask(mask, v));
}

/**
 * Cut a line (without its tags or CRLF) to the 510 bytes IRC allows, between characters.
 * A message is cut when it is relayed, since that is when the sender's prefix is added.
 */
export function clip(line: string, max = 510): string {
	if (line.length * 3 <= max) return line;
	const bytes = new TextEncoder().encode(line);
	if (bytes.length <= max) return line;
	let end = max;
	while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--; // not in the middle of a character
	return new TextDecoder().decode(bytes.subarray(0, end));
}

/** RFC 1459 casemapping: A-Z[]\~ fold to a-z{}|^ */
export function fold(s: string): string {
	let out = "";
	for (const ch of s) {
		const c = ch.charCodeAt(0);
		if (c >= 65 && c <= 90) out += String.fromCharCode(c + 32);
		else if (ch === "[") out += "{";
		else if (ch === "]") out += "}";
		else if (ch === "\\") out += "|";
		else if (ch === "~") out += "^";
		else out += ch;
	}
	return out;
}

const NICK_RE = /^[A-Za-z\[\]\\`_^{|}][A-Za-z0-9\[\]\\`_^{|}-]*$/;
export function validNick(nick: string): boolean {
	return nick.length > 0 && nick.length <= NICKLEN && NICK_RE.test(nick);
}

// eslint-disable-next-line no-control-regex
const CHAN_RE = /^#[^\x00-\x20,:\x07]+$/;
export function validChannel(name: string): boolean {
	return name.length > 1 && name.length <= CHANNELLEN && CHAN_RE.test(name);
}

export const isChannel = (target: string) => target.startsWith("#");

/** Strip control characters that would let a client inject extra lines. */
export function clean(s: string): string {
	return s.replace(/[\r\n\0]/g, "");
}

/** FNV-1a, used to pick a registry shard. */
export function hash32(s: string): number {
	let h = 0x811c9dc5;
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return h >>> 0;
}

/** Split a list of words into lines that stay under the 512-byte limit. */
export function chunkWords(words: string[], budget = 400): string[] {
	const out: string[] = [];
	let cur = "";
	for (const w of words) {
		if (cur && cur.length + 1 + w.length > budget) {
			out.push(cur);
			cur = w;
		} else cur = cur ? `${cur} ${w}` : w;
	}
	if (cur) out.push(cur);
	return out;
}

/**
 * Decode one line from a client. The network is UTF-8 only (UTF8ONLY): a line that isn't
 * valid UTF-8 comes back starting with a NUL, which no real line can start with, so the
 * session can refuse it by name instead of passing on a mangled copy.
 */
export function decodeLine(bytes: Uint8Array): string {
	try {
		return strictUtf8.decode(bytes).replace(/^\0+/, "");
	} catch {
		return `\0${new TextDecoder().decode(bytes)}`;
	}
}
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

/**
 * Incrementally split a byte stream into lines, yielding every complete line
 * from each read together (so one network read becomes one batch).
 */
export async function* readLineBatches(
	stream: ReadableStream<Uint8Array>,
	maxLine = 16 * 1024,
): AsyncGenerator<string[]> {
	const reader = stream.getReader();
	let rest: Uint8Array = new Uint8Array(0);
	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			let data = value;
			if (rest.length) {
				data = new Uint8Array(rest.length + value.length);
				data.set(rest);
				data.set(value, rest.length);
			}
			const lines: string[] = [];
			let start = 0;
			for (let nl = data.indexOf(10, start); nl !== -1; nl = data.indexOf(10, start)) {
				const end = nl > start && data[nl - 1] === 13 ? nl - 1 : nl;
				if (end > start) lines.push(decodeLine(data.subarray(start, end)));
				start = nl + 1;
			}
			rest = data.slice(start);
			if (lines.length) yield lines.filter(Boolean);
			if (rest.length > maxLine) throw new Error("Line too long");
		}
		const tail = decodeLine(rest[rest.length - 1] === 13 ? rest.subarray(0, -1) : rest);
		if (tail) yield [tail];
	} finally {
		reader.releaseLock();
	}
}

/**
 * Glob match (`*`, `?`) under RFC 1459 casemapping. One pass that only ever
 * returns to the most recent `*`, so the cost is at most mask length times
 * subject length. (A regular expression built from the mask could take
 * seconds on a 20-byte mask.)
 */
export function matchMask(mask: string, subject: string): boolean {
	const m = fold(mask);
	const s = fold(subject);
	let mi = 0;
	let si = 0;
	let star = -1; // position of the most recent `*` in the mask
	let mark = 0; // subject position that `*` is currently assumed to end at
	while (si < s.length) {
		if (mi < m.length && m[mi] === "*") {
			star = mi++;
			mark = si;
		} else if (mi < m.length && (m[mi] === "?" || m[mi] === s[si])) {
			mi++;
			si++;
		} else if (star !== -1) {
			mi = star + 1;
			si = ++mark;
		} else return false;
	}
	while (m[mi] === "*") mi++;
	return mi === m.length;
}

/**
 * The key that per-requester limits (login failures, emailed codes) count
 * against: the client's address, with an IPv6 address reduced to its /64,
 * since one host usually has the whole /64 to pick from.
 */
export function requesterKey(ip: string): string {
	let a = ip.trim().toLowerCase();
	const zone = a.indexOf("%");
	if (zone !== -1) a = a.slice(0, zone);
	if (!a.includes(":")) return a || "unknown";
	const mapped = a.match(/^(?:0*:)*:?ffff:(\d+\.\d+\.\d+\.\d+)$/);
	if (mapped) return mapped[1];
	const [head, tail] = a.split("::");
	const left = head ? head.split(":") : [];
	const right = tail ? tail.split(":") : [];
	const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
	return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

/** Expand a partial ban mask: nick → nick!*@*, user@host → *!user@host. */
export function normalizeMask(mask: string): string {
	if (mask.startsWith("~")) return mask; // extban, e.g. ~account:name
	if (mask.includes("!")) return mask.includes("@") ? mask : `${mask}@*`;
	if (mask.includes("@")) return `*!${mask}`;
	if (mask.includes(".") || mask.includes(":")) return `*!*@${mask}`;
	return `${mask}!*@*`;
}

// eslint-disable-next-line no-control-regex
const COLOR_RE = /\x03(\d{1,2}(,\d{1,2})?)?|[\x02\x0f\x11\x16\x1d\x1e\x1f]/g;
export const hasFormatting = (s: string) => s.replace(COLOR_RE, "") !== s;
export const stripFormatting = (s: string) => s.replace(COLOR_RE, "");
export const isCtcp = (s: string) => s.startsWith("\x01") && !s.startsWith("\x01ACTION");

/** Parse durations like "1d2h30m", "3600" (seconds) or "0" (permanent). Returns seconds, or null. */
export function parseDuration(s: string): number | null {
	if (/^\d+$/.test(s)) return Number(s);
	const m = s.match(/^(?:(\d+)w)?(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
	if (!m || !s) return null;
	const [w, d, h, min, sec] = m.slice(1).map((x) => Number(x ?? 0));
	return w * 604800 + d * 86400 + h * 3600 + min * 60 + sec;
}

export function formatDuration(sec: number): string {
	if (sec <= 0) return "permanent";
	const parts: string[] = [];
	for (const [n, u] of [[86400, "d"], [3600, "h"], [60, "m"], [1, "s"]] as const) {
		if (sec >= n) {
			parts.push(`${Math.floor(sec / n)}${u}`);
			sec %= n;
		}
	}
	return parts.join("");
}

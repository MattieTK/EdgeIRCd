// IRC wire format helpers (RFC 1459 / RFC 2812 / modern.ircdocs.horse).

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
const TEXT_ONLY = new Set(["QUIT", "ERROR", "NICK", "WALLOPS"]);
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
 * Incrementally split a byte stream into lines, yielding every complete line
 * from each read together (so one network read becomes one batch).
 */
export async function* readLineBatches(
	stream: ReadableStream<Uint8Array>,
	maxLine = 16 * 1024,
): AsyncGenerator<string[]> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let buf = "";
	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			buf += decoder.decode(value, { stream: true });
			const parts = buf.split("\n");
			buf = parts.pop()!;
			const lines = parts.map((l) => l.replace(/\r$/, "")).filter(Boolean);
			if (lines.length) yield lines;
			if (buf.length > maxLine) throw new Error("Line too long");
		}
		const tail = (buf + decoder.decode()).replace(/\r$/, "");
		if (tail) yield [tail];
	} finally {
		reader.releaseLock();
	}
}

/** Glob match (`*`, `?`) under RFC 1459 casemapping. */
export function matchMask(mask: string, subject: string): boolean {
	const re = fold(mask).replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
	return new RegExp(`^${re}$`, "s").test(fold(subject));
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

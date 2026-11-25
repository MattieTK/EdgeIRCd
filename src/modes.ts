// Channel ranks, channel modes, user modes, snomasks and oper classes.
// The letters and semantics follow common IRC conventions so existing clients understand them.

// ── channel ranks ────────────────────────────────────────────────────────────

export const Level = { none: 0, voice: 1, halfop: 2, op: 3, admin: 4, owner: 5 } as const;

/** Highest rank first. */
export const RANKS = [
	{ mode: "q", prefix: "~", level: Level.owner, name: "owner" },
	{ mode: "a", prefix: "&", level: Level.admin, name: "admin" },
	{ mode: "o", prefix: "@", level: Level.op, name: "operator" },
	{ mode: "h", prefix: "%", level: Level.halfop, name: "half-operator" },
	{ mode: "v", prefix: "+", level: Level.voice, name: "voice" },
] as const;

export const RANK_MODES = RANKS.map((r) => r.mode).join(""); // "qaohv"
export const RANK_PREFIXES = RANKS.map((r) => r.prefix).join(""); // "~&@%+"

export function rankLevel(ranks: string): number {
	for (const r of RANKS) if (ranks.includes(r.mode)) return r.level;
	return Level.none;
}

export function rankPrefix(ranks: string, multi = false): string {
	let out = "";
	for (const r of RANKS) {
		if (!ranks.includes(r.mode)) continue;
		if (!multi) return r.prefix;
		out += r.prefix;
	}
	return out;
}

export const levelOfPrefix = (p: string) => RANKS.find((r) => r.prefix === p)?.level ?? Level.none;
export const levelOfMode = (m: string) => RANKS.find((r) => r.mode === m)?.level ?? Level.none;

// ── channel modes ────────────────────────────────────────────────────────────

/** CHANMODES=A,B,C,D (lists, always-param, param-when-set, flags) */
export const CHANMODE_LISTS = "beI";
export const CHANMODE_PARAM = "k";
export const CHANMODE_SETPARAM = "l";
export const CHANMODE_FLAGS = "cimnprstCKMNOPQRSTV";

export const CHANMODE_HELP: Record<string, string> = {
	q: "Channel owner (~). Set by the owner or ChanServ.",
	a: "Channel admin (&). Cannot be kicked by ops. Set by the owner.",
	o: "Channel operator (@). Set by ops and above.",
	h: "Half-operator (%). Can kick regular users, set +v and most flags.",
	v: "Voice (+). Can speak when the channel is moderated.",
	b: "Ban mask. Matching users cannot join or speak. Supports ~account:name.",
	e: "Ban exception. Matching users bypass +b.",
	I: "Invite exception. Matching users bypass +i.",
	k: "Channel key (password) needed to join.",
	l: "Limit on the number of users.",
	c: "Block messages containing color codes.",
	i: "Invite only.",
	m: "Moderated: only voiced users and above may speak.",
	n: "No messages from users outside the channel.",
	p: "Private: hidden from LIST and WHOIS.",
	r: "Channel is registered with ChanServ (server-set).",
	s: "Secret: hidden from LIST, WHOIS and NAMES for outsiders.",
	t: "Only half-operators and above may change the topic.",
	C: "Block CTCPs (except ACTION).",
	K: "Disable /KNOCK.",
	M: "Only registered (identified) users or voiced users may speak.",
	N: "No nick changes while in the channel.",
	O: "IRC operators only (only opers can set).",
	P: "Permanent: the channel persists when empty, and joining it empty gives no rank (only opers can set).",
	Q: "No kicks, except by ChanServ and opers with override.",
	R: "Only registered (identified) users may join.",
	S: "Strip color codes from messages.",
	T: "Block channel NOTICEs.",
	V: "Disable /INVITE.",
};

/** Minimum channel level needed to change a mode. Ranks are checked separately. */
export function levelToSet(mode: string): number {
	switch (mode) {
		case "q":
		case "a":
			return Level.owner;
		case "o":
		case "h":
			return Level.op;
		case "v":
			return Level.halfop;
		default:
			return Level.halfop;
	}
}

/** Channel flags only IRC operators may change. */
export const OPER_ONLY_CHANMODES = "OP";
/** Channel flags only the server/ChanServ may change. */
export const SERVER_CHANMODES = "r";

// ── user modes ───────────────────────────────────────────────────────────────

export const USERMODE_HELP: Record<string, string> = {
	i: "Invisible: hidden from WHO and NAMES unless you share a channel.",
	w: "Receive WALLOPS messages.",
	x: "Cloaked hostname (always on).",
	r: "Identified to the nick you are using (server-set).",
	B: "Marks you as a bot in WHOIS.",
	d: "Deaf: do not receive channel messages.",
	D: "Private deaf: do not receive private messages (opers excepted).",
	R: "Only users identified to NickServ may private message you.",
	T: "Block CTCPs sent to you.",
	p: "Hide your channels in WHOIS.",
	I: "Hide your idle time in WHOIS (oper only).",
	o: "IRC operator (set by /OPER, may be removed with -o).",
	s: "Receive server notices; takes a snomask, e.g. MODE nick +s +cko (oper only).",
	q: "Unkickable from channels (oper only).",
	H: "Hide IRC operator status from WHOIS (oper only).",
	W: "Notify when someone does /WHOIS on you (oper only).",
	S: "Network service (server-set).",
	z: "Connected over TLS (server-set).",
};

export const USER_SETTABLE = "iwBdDRTp";
export const OPER_SETTABLE = "IsqHW";
export const SERVER_SET = "xrSzo";
export const DEFAULT_UMODES = "iwx";

export const SNOMASK_HELP: Record<string, string> = {
	c: "Client connects and disconnects",
	k: "Kills",
	o: "Users becoming IRC operators, and failed OPER attempts",
	G: "G-line, K-line, Z-line, Shun and Q-line changes",
	n: "Nick changes",
	s: "General server notices and OperServ actions",
	e: "Channel overrides by IRC operators (OperOverride, SA* commands)",
	j: "Channel registrations and drops",
};
export const DEFAULT_SNOMASK = "cGkoes";

// ── oper classes ─────────────────────────────────────────────────────────────

export type OperPriv =
	| "kill"
	| "wallops"
	| "globops"
	| "see" // see real IPs, invisible users, secret channels
	| "tkl" // G/K/Z-lines, shun, Q-lines
	| "sa" // SAJOIN, SAPART, SANICK, SAMODE
	| "chg" // CHGHOST, CHGIDENT, CHGNAME
	| "override" // OperOverride in channels
	| "services" // NickServ/ChanServ admin actions
	| "operserv"; // grant and revoke oper

export interface OperClass {
	title: string;
	privs: OperPriv[];
}

const LOCOP: OperPriv[] = ["kill", "wallops", "globops", "see"];
const ADMIN: OperPriv[] = [...LOCOP, "tkl", "sa", "chg", "override"];

export const OPER_CLASSES: Record<string, OperClass> = {
	locop: { title: "an IRC Operator", privs: LOCOP },
	globop: { title: "an IRC Operator", privs: [...LOCOP, "tkl"] },
	admin: { title: "a Server Administrator", privs: ADMIN },
	"services-admin": { title: "a Services Administrator", privs: [...ADMIN, "services"] },
	netadmin: { title: "a Network Administrator", privs: [...ADMIN, "services", "operserv"] },
};

export const hasPriv = (operClass: string | undefined, priv: OperPriv) =>
	!!operClass && !!OPER_CLASSES[operClass]?.privs.includes(priv);

// ── ChanServ access levels ───────────────────────────────────────────────────

export const ACCESS_LEVELS = { VOP: Level.voice, HOP: Level.halfop, AOP: Level.op, SOP: Level.admin } as const;
export type AccessName = keyof typeof ACCESS_LEVELS;
export const accessName = (level: number) =>
	level >= Level.owner ? "FOUNDER" : (Object.entries(ACCESS_LEVELS).find(([, l]) => l === level)?.[0] ?? "NONE");
/** Ranks ChanServ grants automatically on join for an access level. */
export function autoRanks(level: number): string {
	if (level >= Level.owner) return "qo";
	if (level >= Level.admin) return "ao";
	if (level >= Level.op) return "o";
	if (level >= Level.halfop) return "h";
	if (level >= Level.voice) return "v";
	return "";
}

export const SERVICES = ["NickServ", "ChanServ", "OperServ"] as const;
export type ServiceName = (typeof SERVICES)[number];
export const RESERVED_NICKS = ["nickserv", "chanserv", "operserv", "memoserv", "botserv", "hostserv", "helpserv", "global", "services"];

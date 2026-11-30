/** What a session tells a channel about itself. */
export interface MemberInfo {
	sessionId: string;
	nick: string;
	user: string;
	host: string;
	realname: string;
	/** NickServ account the user is identified to. */
	account?: string;
	/** Which registration of that account name (see Account). Channel access is given to this, not to the name. */
	accountId?: string;
	/** IRC operator class, if opered. */
	operClass?: string;
	away?: string;
	/** Oper user mode +q. */
	unkickable?: boolean;
	/** Oper user mode +H. */
	hideOper?: boolean;
	/** User mode +B. */
	bot?: boolean;
}

/** A member plus per-request options. */
export interface Actor extends MemberInfo {
	multiPrefix?: boolean;
	userhostInNames?: boolean;
}

export const prefixOf = (m: Pick<MemberInfo, "nick" | "user" | "host">) => `${m.nick}!${m.user}@${m.host}`;

/** Lines to write back to the calling client, plus whether the op succeeded. */
export interface Reply {
	ok: boolean;
	lines: string[];
	/** JOIN only: whether the channel is +s/+p and the joiner's ranks. */
	secret?: boolean;
	ranks?: string;
	/** A message that was sent: the line as the members got it, for echo-message. */
	echo?: string;
}

/** Result of a membership change that other sessions must hear about once. */
export interface PeersResult {
	/** Session IDs of the other members of the channel. */
	peers: string[];
	/** Set when the change was refused (e.g. +N). */
	error?: string;
}

export interface WhoisInfo {
	nick: string;
	user: string;
	host: string;
	realHost: string;
	realname: string;
	/** Channel names with their rank prefix, and whether each is secret. */
	channels: { name: string; prefix: string; secret: boolean }[];
	away?: string;
	account?: string;
	operClass?: string;
	operName?: string;
	umodes: string;
	/** Cipher description for TLS clients. */
	secure?: string;
	signonAt: number;
	idleSeconds: number;
	sessionId: string;
}

/** One user in a WHO reply. */
export interface WhoRow {
	/** The channel the reply is about, or "*". */
	channel: string;
	user: string;
	host: string;
	nick: string;
	/** H or G (here or gone), then B for a bot, * for an operator, and channel rank prefixes. */
	flags: string;
	account?: string;
	realname: string;
}

/** A WHOX request: which fields to return, and the token to return with them. */
export interface Whox {
	fields: string;
	token: string;
}

export interface PrivateDelivery {
	delivered: boolean;
	away?: string;
	/** Numeric line to send back to the sender (e.g. +R, +D, +T refusals). */
	error?: string;
}

export interface ChannelListing {
	name: string;
	users: number;
	topic: string;
	modes?: string;
	secret?: boolean;
	/** When the channel was created and when its topic was set, in seconds (0 if unknown or unset). */
	createdAt?: number;
	topicAt?: number;
}

/** Sender details passed with private messages so the recipient can apply +R/+D/+T/SILENCE. */
export interface SenderInfo {
	prefix: string;
	account?: string;
	oper: boolean;
}

/** One server-side ban (G-line, K-line, Z-line, Shun, Q-line). */
export interface Xline {
	type: "G" | "K" | "Z" | "S" | "Q";
	mask: string;
	reason: string;
	setBy: string;
	setAt: number;
	expiresAt: number; // 0 = permanent
}

export interface OnlineInfo {
	nick: string;
	user: string;
	host: string;
	ip: string;
	realname: string;
	umodes: string;
	operClass?: string;
	snomask?: string;
	account?: string;
}

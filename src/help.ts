// /HELP and /HELPOP topics.
import { CHANMODE_HELP, OPER_CLASSES, RANKS, SNOMASK_HELP, USERMODE_HELP } from "./modes.ts";

const table = (entries: Record<string, string>) => Object.entries(entries).map(([k, v]) => `  ${k}  ${v}`);

const USER_COMMANDS = [
	"ADMIN", "AWAY", "CYCLE", "HELP", "INVITE", "ISON", "JOIN", "KICK", "KNOCK", "LINKS", "LIST", "LUSERS", "MAP",
	"MODE", "MONITOR", "MOTD", "NAMES", "NICK", "NOTICE", "OPER", "PART", "PRIVMSG", "QUIT", "RULES", "SETNAME",
	"SILENCE", "STATS", "TIME", "TOPIC", "USERHOST", "VERSION", "WATCH", "WHO", "WHOIS", "WHOWAS",
];
const OPER_COMMANDS = [
	"CHGHOST", "CHGIDENT", "CHGNAME", "GLINE", "GLOBOPS", "GZLINE", "KILL", "KLINE", "LOCOPS", "QLINE", "REHASH",
	"SAJOIN", "SAMODE", "SANICK", "SAPART", "SETHOST", "SETIDENT", "SHUN", "USERIP", "WALLOPS", "ZLINE",
];

const columns = (words: string[], per = 6) => {
	const out: string[] = [];
	for (let i = 0; i < words.length; i += per) out.push("  " + words.slice(i, i + per).map((w) => w.padEnd(10)).join(""));
	return out;
};

export const HELP: Record<string, string[]> = {
	INDEX: [
		"EdgeIRCd help. Use /HELP <topic>, for example /HELP JOIN or /HELP CHANMODES.",
		"",
		"User commands:",
		...columns(USER_COMMANDS),
		"",
		"Topics: USERMODES  CHANMODES  RANKS  EXTBANS  SNOMASKS  OPERCMDS  OPERCLASSES",
		"Services: NICKSERV  CHANSERV  OPERSERV  (or /msg NickServ HELP)",
	],
	ADMIN: ["ADMIN", "Shows who runs this network and how to reach them."],
	AWAY: ["AWAY [message]", "Marks you away with a message, or back if no message is given.", "People who message you are shown your away message."],
	CYCLE: ["CYCLE <#channel>[,<#channel>]", "Parts and immediately rejoins the channel(s)."],
	HELP: ["HELP [topic]  (alias: HELPOP)", "Shows this help. /HELP on its own lists all topics."],
	INVITE: [
		"INVITE <nick> <#channel>",
		"Invites a user. In +i channels you must be at least half-operator (%).",
		"Invites are disabled in +V channels.",
	],
	ISON: ["ISON <nick> [nick ...]", "Replies with the given nicks that are online."],
	JOIN: [
		"JOIN <#channel>[,<#channel>] [key[,key]]",
		"Joins channels, creating them if they don't exist. The creator becomes channel operator (@).",
		"JOIN 0 leaves every channel. Register a channel to keep it: /msg ChanServ HELP REGISTER",
	],
	KICK: [
		"KICK <#channel> <nick> [reason]",
		"Removes a user from the channel. Half-operators can kick users below them;",
		"operators and above can kick users at their own rank or below. Not allowed in +Q channels.",
	],
	KNOCK: ["KNOCK <#channel> [message]", "Asks the operators of an invite-only (+i) channel to invite you. Disabled by +K."],
	LINKS: ["LINKS", "Lists servers. EdgeIRCd runs as a single logical server spread across Cloudflare's network."],
	LIST: [
		"LIST [filters]",
		"Lists channels. Filters: >N (more than N users), <N (fewer than N users), or a mask like *linux*.",
		"Secret (+s) and private (+p) channels are hidden.",
	],
	LUSERS: ["LUSERS", "Shows user, operator and channel counts."],
	MAP: ["MAP", "Shows the server map."],
	MODE: [
		"MODE <#channel> [modes [params]]  or  MODE <nick> [modes]",
		"Shows or changes channel or user modes. Examples:",
		"  MODE #chan +o alice          make alice an operator",
		"  MODE #chan +b *!*@bad.host   ban a host",
		"  MODE #chan b                 show the ban list",
		"  MODE yournick +B             mark yourself as a bot",
		"See /HELP CHANMODES, /HELP USERMODES and /HELP RANKS.",
	],
	MONITOR: [
		"MONITOR <+|-> <nick>[,<nick>]  |  MONITOR C|L|S",
		"IRCv3 presence tracking: get notified when nicks come online or go offline.",
		"+ adds, - removes, C clears, L lists, S shows status.",
	],
	MOTD: ["MOTD", "Shows the message of the day."],
	NAMES: ["NAMES <#channel>", "Lists the users in a channel with their rank prefixes."],
	NICK: [
		"NICK <newnick>",
		"Changes your nickname. Registered nicks are protected by NickServ: identify within 60 seconds",
		"or you will be renamed. Not allowed while in a +N channel.",
	],
	NOTICE: ["NOTICE <target> <text>", "Like PRIVMSG, but automatic replies must never be sent in response."],
	OPER: ["OPER <name> <password>", "Logs you in as an IRC operator. See /HELP OPERCMDS and /HELP OPERCLASSES."],
	PART: ["PART <#channel>[,<#channel>] [reason]", "Leaves channels."],
	PRIVMSG: [
		"PRIVMSG <target>[,<target>] <text>",
		"Sends a message to a channel or nick. Prefix a channel with a rank symbol to reach only",
		"members at that rank or above, e.g. PRIVMSG @#chan :ops only (STATUSMSG).",
	],
	QUIT: ["QUIT [reason]", "Disconnects from the server."],
	RULES: ["RULES", "Shows the network rules."],
	SETNAME: ["SETNAME <new real name>", "Changes your real name (gecos)."],
	SILENCE: [
		"SILENCE [+|-<mask>]",
		"Server-side ignore for private messages. SILENCE alone lists entries.",
		"Example: SILENCE +*!*@annoying.host",
	],
	STATS: [
		"STATS <letter>",
		"  u  uptime          O  oper grants (opers)",
		"  G  G-lines         K  K-lines         Z  Z-lines",
		"  s  shuns           Q  Q-lines (forbidden nicks)",
	],
	TIME: ["TIME", "Shows the server time."],
	TOPIC: ["TOPIC <#channel> [new topic]", "Shows or sets the topic. In +t channels you must be half-operator or above."],
	USERHOST: ["USERHOST <nick> [nick ...]", "Shows user@host for up to 5 nicks. * marks opers, - marks away."],
	VERSION: ["VERSION", "Shows the server version."],
	WATCH: [
		"WATCH [+nick] [-nick] [C] [L] [S]",
		"Notifies you when nicks log on or off. +nick adds, -nick removes, C clears,",
		"L lists online entries, S shows status.",
	],
	WHO: ["WHO <#channel|mask>", "Lists users in a channel, or visible users matching a nick/host mask."],
	WHOIS: ["WHOIS <nick>", "Shows information about a user."],
	WHOWAS: ["WHOWAS <nick>", "Shows information about a nick that has recently left."],

	USERMODES: ["User modes (MODE yournick +x / -x):", ...table(USERMODE_HELP)],
	CHANMODES: ["Channel modes (MODE #chan +x / -x):", ...table(CHANMODE_HELP)],
	RANKS: [
		"Channel ranks, highest first:",
		...RANKS.map((r) => `  ${r.prefix}  +${r.mode}  ${r.name}`),
		"",
		"Owners set +q/+a; operators set +o/+h; half-operators set +v and most channel flags.",
		"Nobody can lower the rank of someone above them. ChanServ assigns ranks on join for",
		"registered channels (FOUNDER=~, SOP=&, AOP=@, HOP=%, VOP=+).",
	],
	EXTBANS: [
		"Extended bans for +b, +e and +I:",
		"  ~account:<mask>   (~a:) matches users identified to a matching account",
		"  ~realname:<mask>  (~r:) matches the real name (gecos)",
		"  ~quiet:<mask>     (~q:) lets matching users join but not speak",
		"Example: MODE #chan +b ~quiet:*!*@noisy.host",
	],
	SNOMASKS: ["Server notice masks (opers: MODE yournick +s +cko):", ...table(SNOMASK_HELP)],
	OPERCLASSES: [
		"Operator classes, lowest to highest:",
		...Object.entries(OPER_CLASSES).map(([name, c]) => `  ${name.padEnd(15)} ${c.privs.join(", ")}`),
	],
	OPERCMDS: [
		"IRC operator commands (see /HELP <command>):",
		...columns(OPER_COMMANDS),
		"Opers with the override privilege may also change modes, topics and kick without channel rank.",
	],
	CHGHOST: ["CHGHOST <nick> <host>", "Changes a user's visible hostname."],
	CHGIDENT: ["CHGIDENT <nick> <ident>", "Changes a user's ident (username)."],
	CHGNAME: ["CHGNAME <nick> <real name>", "Changes a user's real name."],
	GLINE: [
		"GLINE <user@host|nick> [duration] <reason>  |  GLINE -<user@host>  |  GLINE",
		"Network-wide ban on user@host. Duration like 1d, 2h30m or 0 for permanent (default).",
		"Users already connected that match are disconnected. GLINE alone lists G-lines.",
	],
	KLINE: ["KLINE <user@host|nick> [duration] <reason>", "Same as GLINE on this single-logical-server network."],
	ZLINE: ["ZLINE <ip|nick> [duration] <reason>", "Bans an IP address or mask (matched against the real IP)."],
	GZLINE: ["GZLINE <ip|nick> [duration] <reason>", "Same as ZLINE."],
	SHUN: [
		"SHUN <user@host|nick> [duration] <reason>  |  SHUN -<user@host>",
		"Shunned users stay connected but can only use PING, PONG, PART, QUIT and ADMIN.",
	],
	QLINE: ["QLINE <nickmask> [duration] <reason>  |  QLINE -<nickmask>", "Forbids nicks matching the mask (opers are exempt)."],
	GLOBOPS: ["GLOBOPS <message>", "Sends a message to all online IRC operators."],
	LOCOPS: ["LOCOPS <message>", "Same as GLOBOPS here."],
	KILL: ["KILL <nick> <reason>", "Disconnects a user."],
	REHASH: ["REHASH", "Configuration is deployed with the Worker; this acknowledges and reloads oper credentials."],
	SAJOIN: ["SAJOIN <nick> <#channel>[,<#channel>]", "Forces a user to join channels, bypassing bans, keys and limits."],
	SAPART: ["SAPART <nick> <#channel>[,<#channel>] [reason]", "Forces a user to leave channels."],
	SANICK: ["SANICK <nick> <newnick>", "Forces a nick change."],
	SAMODE: ["SAMODE <#channel> <modes> [params]", "Changes channel modes as the server, ignoring ranks and MLOCK."],
	SETHOST: ["SETHOST <host>", "Changes your own visible hostname."],
	SETIDENT: ["SETIDENT <ident>", "Changes your own ident."],
	USERIP: ["USERIP <nick>", "Shows a user's real IP address."],
	WALLOPS: ["WALLOPS <message>", "Sends a message to every user with user mode +w."],

	NICKSERV: [
		"NickServ registers nicknames as accounts. /msg NickServ <command> or /NS <command>:",
		"  REGISTER <password> [email]     register your current nick (we email a code to confirm the address)",
		"  CONFIRM <code>                  confirm your email with the emailed code",
		"  RESEND                          email a new confirmation code",
		"  IDENTIFY [account] <password>   log in (also: SASL PLAIN or SCRAM-SHA-256, or PASS account:password)",
		"  LOGOUT                          log out",
		"  INFO [nick]                     show registration details",
		"  GHOST <nick> [password]         disconnect a session using your nick (alias RECOVER)",
		"  RESETPASS <account>             forgot your password? emails a reset code to the confirmed address",
		"  RESETPASS <account> <code> <new password>   set a new password with that code",
		"  SET PASSWORD <new>              change your password (you'll get an email notice)",
		"  SET EMAIL <address|NONE>        change your email; the new address must be confirmed",
		"  DROP <password>                 delete your account",
		"Codes expire (24h to confirm, 1h to reset) and emails are rate-limited.",
		"Services administrators: SAREGISTER <account> <password> registers an account for someone, DROP <account> deletes one.",
	],
	CHANSERV: [
		"ChanServ registers channels and manages access. /msg ChanServ <command> or /CS <command>:",
		"  REGISTER <#chan> [description]  register a channel you operate (you become founder ~)",
		"  INFO <#chan>                    show registration details",
		"  ACCESS <#chan> ADD <account> <VOP|HOP|AOP|SOP>",
		"  ACCESS <#chan> DEL <account>  |  ACCESS <#chan> LIST",
		"  VOP|HOP|AOP|SOP <#chan> ADD|DEL|LIST [account]",
		"  OP|DEOP|HALFOP|DEHALFOP|VOICE|DEVOICE|PROTECT|DEPROTECT|OWNER|DEOWNER <#chan> [nick]",
		"  KICK <#chan> <nick> [reason]    BAN <#chan> <nick|mask> [reason]   UNBAN <#chan> [nick|mask]",
		"  INVITE <#chan>                  TOPIC <#chan> <topic>              STATUS <#chan> <nick>",
		"  SET <#chan> FOUNDER|DESC|KEEPTOPIC|ENTRYMSG|MLOCK <value>",
		"  DROP <#chan>                    unregister (founder only)",
	],
	OPERSERV: [
		"OperServ manages operators and network-wide actions. /msg OperServ <command> or /OS <command>:",
		"  OPER ADD <account> <class>      grant oper (netadmin only). The user then runs /OPER <account> <password>",
		"  OPER DEL <account>              revoke oper (also from connections using it now)",
		"  OPER LIST                       list oper grants",
		"  GLOBAL <message>                notice to every connected user",
		"  STATS                           network statistics",
		"  CERT [STATUS|RENEW]             TLS certificate status, or force a renewal (netadmin only)",
		`Classes: ${Object.keys(OPER_CLASSES).join(", ")}`,
	],
};

export function helpTopic(topic: string | undefined): string[] | undefined {
	return HELP[(topic ?? "INDEX").replace(/^[/?]/, "").toUpperCase() || "INDEX"];
}

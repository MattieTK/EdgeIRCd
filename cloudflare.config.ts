import { bindings, defineConfig, defineWorker, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Declared separately so the Durable Object bindings below can reference it
// and get typed RPC stubs (DurableObjectNamespace<IrcSession>, ...).
const self = defineWorker({
	name: "edgeircd",
	entrypoint,
	compatibilityDate: "2026-11-08",
	exports: {
		// One per client connection: the user's state. Hibernates between events; the
		// Worker holds the client's socket (src/gateway.ts).
		IrcSession: exports.durableObject({ storage: "sqlite" }),
		// One per channel ("each channel a DO"). Members, topic, modes, fanout.
		IrcChannel: exports.durableObject({ storage: "sqlite" }),
		// Nick ownership, sharded by hash of the casefolded nick.
		NickRegistry: exports.durableObject({ storage: "sqlite" }),
		// Channel index for LIST.
		ChannelDirectory: exports.durableObject({ storage: "sqlite" }),
		// One per NickServ account (PBKDF2 password hashes).
		Account: exports.durableObject({ storage: "sqlite" }),
		// Network control plane: who's online, oper grants, G/K/Z-lines, server notices.
		NetworkState: exports.durableObject({ storage: "sqlite" }),
		// The TLS certificate for SERVER_NAME, issued and renewed over ACME.
		Certificates: exports.durableObject({ storage: "sqlite" }),
	},
});

export default defineConfig({
	worker: {
		...self,
		observability: { enabled: true },
		// The Worker holds each client connection for its whole life (relaying lines
		// and doing TLS), so allow the maximum CPU time per invocation.
		// It also opens a WebSocket to each channel its user joins, and every open counts
		// as a subrequest; the default allowance would run out on a very long connection.
		limits: { cpuMs: 300_000, subrequests: 1_000_000 },
		// Web client and IRC-over-WebSocket, on both names. Raw TCP is on irc.tk.gg via Spectrum
		// (see README), which can't share a hostname with a Worker custom domain.
		domains: ["edgeirc.tk.gg", "webirc.tk.gg"],
		// Raw TCP: `cf dev` opens a local listener on this port; in production
		// a Spectrum app (traffic_type "worker") forwards TCP to this Worker.
		// Both ports accept plaintext and TLS: the Worker detects a TLS ClientHello and
		// terminates TLS itself (src/tls.ts). The cron renews the certificate.
		triggers: [
			triggers.connect({ protocol: "tcp", port: 6667 }),
			triggers.connect({ protocol: "tcp", port: 6697 }),
			triggers.scheduled({ schedule: "17 */6 * * *" }),
		],
		env: {
			SESSIONS: bindings.durableObject({ worker: self, exportName: "IrcSession" as const }),
			CHANNELS: bindings.durableObject({ worker: self, exportName: "IrcChannel" as const }),
			NICKS: bindings.durableObject({ worker: self, exportName: "NickRegistry" as const }),
			DIRECTORY: bindings.durableObject({ worker: self, exportName: "ChannelDirectory" as const }),
			ACCOUNTS: bindings.durableObject({ worker: self, exportName: "Account" as const }),
			NETWORK: bindings.durableObject({ worker: self, exportName: "NetworkState" as const }),
			CERTS: bindings.durableObject({ worker: self, exportName: "Certificates" as const }),
			// IRC operator logins ("oper blocks"). Set with `cf` secrets or .dev.vars:
			//   OPERS="admin:<password>:netadmin"   or JSON [{"name","password","class","mask"}]
			OPERS: bindings.secret(),
			// Key for host cloaks: users see a hash of each other's address made with this key
			// instead of the address. At least 32 random characters (`openssl rand -hex 32`).
			// Without it the server refuses connections. Changing it changes everyone's cloak,
			// so bans on cloaked hosts stop matching.
			CLOAK_KEY: bindings.secret(),
			// NickServ email (address confirmation, password resets) via Cloudflare Email Service.
			// EMAIL_FROM must be on a domain onboarded to Email Sending; set it to "" to turn email off.
			// Locally, `cf dev` simulates sending and prints each message to the console.
			EMAIL: bindings.sendEmail(),
			EMAIL_FROM: bindings.text("nickserv@irc.tk.gg"),
			// TLS certificate for SERVER_NAME from Let's Encrypt, via DNS-01 challenges.
			// The token needs Zone:Read and DNS:Edit on the zone that holds SERVER_NAME.
			CLOUDFLARE_DNS_TOKEN: bindings.secret(),
			// "" means Let's Encrypt production. For testing, use
			// https://acme-staging-v02.api.letsencrypt.org/directory (set it in .dev.vars).
			ACME_DIRECTORY: bindings.text(""),
			// "off" sends all channel traffic through members' sessions (one billed call per
			// member per message) instead of the gateways' WebSockets to channels.
			CHANNEL_SOCKETS: bindings.text("on"),
			SERVER_NAME: bindings.text("irc.tk.gg"),
			NETWORK_NAME: bindings.text("EdgeIRC"),
			MOTD: bindings.text(
				"Welcome to EdgeIRC, running EdgeIRCd: an IRC server built from Cloudflare Workers and Durable Objects.\n" +
					"Every connection is a Durable Object. Every channel is a Durable Object.\n" +
					"Try: /join #lobby  ·  /help  ·  /msg NickServ HELP  ·  /msg ChanServ HELP",
			),
			ADMIN_INFO: bindings.text("EdgeIRC on Cloudflare Workers (EdgeIRCd)\nOperated by the network administrators\nFor help, /join #help or message an IRC operator"),
			RULES: bindings.text(
				"1. Be kind. Harassment, hate speech and spam are not allowed.\n" +
					"2. No flooding or abuse of bots and services.\n" +
					"3. Follow channel operators' instructions in their channels.",
			),
		},
	},
});

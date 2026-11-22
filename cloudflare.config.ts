import { bindings, defineConfig, defineWorker, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Declared separately so the Durable Object bindings below can reference it
// and get typed RPC stubs (DurableObjectNamespace<IrcSession>, ...).
const self = defineWorker({
	name: "edgeircd",
	entrypoint,
	compatibilityDate: "2026-11-08",
	exports: {
		// One per client connection. Owns the socket and the user's state.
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
	},
});

export default defineConfig({
	worker: {
		...self,
		observability: { enabled: true },
		// Web client and IRC-over-WebSocket. Raw TCP is on irc.tk.gg via Spectrum (see README),
		// which can't share a hostname with a Worker custom domain.
		domains: ["webirc.tk.gg"],
		// Raw TCP: `cf dev` opens a local listener on this port; in production
		// a Spectrum app (traffic_type "worker") forwards TCP to this Worker.
		triggers: [triggers.connect({ protocol: "tcp", port: 6667 })],
		env: {
			SESSIONS: bindings.durableObject({ worker: self, exportName: "IrcSession" as const }),
			CHANNELS: bindings.durableObject({ worker: self, exportName: "IrcChannel" as const }),
			NICKS: bindings.durableObject({ worker: self, exportName: "NickRegistry" as const }),
			DIRECTORY: bindings.durableObject({ worker: self, exportName: "ChannelDirectory" as const }),
			ACCOUNTS: bindings.durableObject({ worker: self, exportName: "Account" as const }),
			NETWORK: bindings.durableObject({ worker: self, exportName: "NetworkState" as const }),
			// IRC operator logins ("oper blocks"). Set with `cf` secrets or .dev.vars:
			//   OPERS="admin:<password>:netadmin"   or JSON [{"name","password","class","mask"}]
			OPERS: bindings.secret(),
			// NickServ email (address confirmation, password resets) via Cloudflare Email Service.
			// EMAIL_FROM must be on a domain onboarded to Email Sending; set it to "" to turn email off.
			// Locally, `cf dev` simulates sending and prints each message to the console.
			EMAIL: bindings.sendEmail(),
			EMAIL_FROM: bindings.text("nickserv@irc.tk.gg"),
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

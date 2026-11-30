import { readFileSync } from "node:fs";
import { env as processEnv } from "node:process";
import { parseEnv } from "node:util";
import { bindings, defineConfig, defineWorker, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Nothing in this file belongs to one deployment. Hostnames, the network's name, the account
// and anything else of your own go in `.env` next to it, which git ignores: copy `.env.example`
// and edit it. With no `.env`, the defaults below give a working local server.
// The same file holds the secrets (OPERS, CLOAK_KEY, CLOUDFLARE_DNS_TOKEN). `cf dev` reads them
// from it, and `npm run deploy` (scripts/deploy.mjs) uploads those three and nothing else in it.
//
// A build with no `.env`, such as Workers Builds behind the Deploy to Cloudflare button, can
// set the same names as environment variables. Those win over the file.
const settings = readSettings();

function readSettings(): Record<string, string | undefined> {
	try {
		return parseEnv(readFileSync(new URL(".env", import.meta.url), "utf8"));
	} catch (err) {
		if ((err as { code?: string }).code === "ENOENT") return {};
		throw err;
	}
}

/** A setting from the environment or `.env`, or the default when it is missing or empty. */
function setting(name: string, fallback: string): string {
	return processEnv[name]?.trim() || settings[name]?.trim() || fallback;
}

/** A setting that may be set to "" on purpose, for example to turn a feature off. */
function optional(name: string, fallback: string): string {
	return processEnv[name] ?? settings[name] ?? fallback;
}

const network = setting("NETWORK_NAME", "ExampleNet");
const webDomains = setting("WEB_DOMAINS", "")
	.split(",")
	.map((d) => d.trim())
	.filter(Boolean);

// Declared separately so the Durable Object bindings below can reference it
// and get typed RPC stubs (DurableObjectNamespace<IrcSession>, ...).
const self = defineWorker({
	// Workers Builds deploys to the Worker it is connected to, whatever that was named.
	name: setting("WORKER_NAME", processEnv.CLOUDFLARE_CI_OVERRIDE_WORKER_NAME || processEnv.WRANGLER_CI_OVERRIDE_NAME || "edgeircd"),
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

const LETS_ENCRYPT_STAGING = "https://acme-staging-v02.api.letsencrypt.org/directory";

export default defineConfig(({ mode }) => {
	const local = mode === "development";
	// Email is simulated under `cf dev`, so it is on there without any setup.
	const emailFrom = optional("EMAIL_FROM", local ? "nickserv@irc.example.com" : "");
	return {
		// Unset means the account your `cf` login uses.
		accountId: setting("CLOUDFLARE_ACCOUNT_ID", "") || undefined,
		worker: {
			...self,
			observability: { enabled: true },
			// The Worker holds each client connection for its whole life (relaying lines
			// and doing TLS), so allow the maximum CPU time per invocation.
			// It also opens a WebSocket to each channel its user joins, and every open counts
			// as a subrequest; the default allowance would run out on a very long connection.
			limits: { cpuMs: 300_000, subrequests: 1_000_000 },
			// Web client and IRC-over-WebSocket: WEB_DOMAINS, a comma-separated list. Raw TCP reaches
			// SERVER_NAME through Spectrum (see README), which can't share a hostname with a Worker
			// custom domain, so SERVER_NAME must not be in this list.
			domains: webDomains.length ? webDomains : undefined,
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
				// IRC operator logins ("oper blocks"), a secret in `.env`:
				//   OPERS="admin:<password>:netadmin"   or JSON [{"name","password","class","mask"}]
				OPERS: bindings.secret(),
				// Key for host cloaks: users see a hash of each other's address made with this key
				// instead of the address. At least 32 random characters (`openssl rand -hex 32`).
				// Without it the server refuses connections. Changing it changes everyone's cloak,
				// so bans on cloaked hosts stop matching.
				CLOAK_KEY: bindings.secret(),
				// NickServ email (address confirmation, password resets) via Cloudflare Email Service.
				// EMAIL_FROM must be on a domain onboarded to Email Sending; "" (the default) turns email
				// off and leaves the binding out, so an account without Email Sending can still deploy.
				// Locally, `cf dev` simulates sending and prints each message to the console.
				EMAIL: emailFrom ? bindings.sendEmail() : undefined,
				EMAIL_FROM: bindings.text(emailFrom),
				// "1" under `cf dev` only. There, a missing OPERS or CLOAK_KEY falls back to a
				// well-known test value; anywhere else a missing secret stays missing.
				LOCAL_DEV: bindings.text(local ? "1" : ""),
				// TLS certificate for SERVER_NAME from Let's Encrypt, via DNS-01 challenges.
				// The token needs Zone:Read and DNS:Edit on the zone that holds SERVER_NAME.
				CLOUDFLARE_DNS_TOKEN: bindings.secret(),
				// "" means Let's Encrypt production. `cf dev` uses the staging directory, so local
				// testing doesn't use up production rate limits.
				ACME_DIRECTORY: bindings.text(optional("ACME_DIRECTORY", local ? LETS_ENCRYPT_STAGING : "")),
				// "off" sends all channel traffic through members' sessions (one billed call per
				// member per message) instead of the gateways' WebSockets to channels.
				CHANNEL_SOCKETS: bindings.text(setting("CHANNEL_SOCKETS", "on")),
				// The IRC server's name: the hostname IRC clients connect to, and the name on the
				// TLS certificate.
				SERVER_NAME: bindings.text(setting("SERVER_NAME", "irc.example.com")),
				NETWORK_NAME: bindings.text(network),
				// One line about the server, shown in WHOIS and LINKS.
				SERVER_INFO: bindings.text(setting("SERVER_INFO", `${network} on Cloudflare's network`)),
				// Each of these is several lines of text. In `.env`, put the value in double quotes
				// and either break the lines or write \n between them.
				MOTD: bindings.text(
					setting(
						"MOTD",
						`Welcome to ${network}, running EdgeIRCd: an IRC server built from Cloudflare Workers and Durable Objects.\n` +
							"Every connection is a Durable Object. Every channel is a Durable Object.\n" +
							"Try: /join #lobby  ·  /help  ·  /msg NickServ HELP  ·  /msg ChanServ HELP",
					),
				),
				ADMIN_INFO: bindings.text(
					setting(
						"ADMIN_INFO",
						`${network} on Cloudflare Workers (EdgeIRCd)\nOperated by the network administrators\nFor help, /join #help or message an IRC operator`,
					),
				),
				RULES: bindings.text(
					setting(
						"RULES",
						"1. Be kind. Harassment, hate speech and spam are not allowed.\n" +
							"2. No flooding or abuse of bots and services.\n" +
							"3. Follow channel operators' instructions in their channels.",
					),
				),
			},
		},
	};
});

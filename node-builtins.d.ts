// cloudflare.config.ts runs in Node: it reads `.env` and the environment. The Worker's own
// code must not see Node's types, so only what the config uses is declared here.
declare module "node:fs" {
	export function readFileSync(path: string | URL, encoding: "utf8"): string;
}
declare module "node:process" {
	export const env: Record<string, string | undefined>;
}
declare module "node:util" {
	export function parseEnv(content: string): Record<string, string | undefined>;
}
interface ImportMeta {
	/** The `file:` URL of the module. */
	readonly url: string;
}

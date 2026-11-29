// The oper password the tests log in with, as "admin".
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";

/**
 * OPER_PASS if set. Otherwise, for a local server, the "admin" entry of OPERS in .env.
 * A remote host never gets the password from .env, so the tests can't oper up on a
 * live network by accident.
 */
export function operPass(host) {
	if (process.env.OPER_PASS) return process.env.OPER_PASS;
	if (["127.0.0.1", "localhost", "::1"].includes(host)) {
		try {
			const opers = parseEnv(readFileSync(new URL("../.env", import.meta.url), "utf8")).OPERS ?? "";
			const blocks = opers.trim().startsWith("[")
				? JSON.parse(opers)
				: opers.split(/[,\n]/).map((e) => e.trim().split(":")).map(([name, password]) => ({ name, password }));
			const admin = blocks.find((b) => b.name === "admin");
			if (admin?.password) return admin.password;
		} catch {
			// No .env, or OPERS isn't readable: fall through to the example's password.
		}
	}
	return "change-me-please";
}

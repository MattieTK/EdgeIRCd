// Outgoing email for NickServ, sent with Cloudflare Email Service (the
// `EMAIL` send_email binding). Used for confirming addresses, password
// resets and security notices. Setting EMAIL_FROM to "" turns email off.

export type CodePurpose = "verify" | "reset";

export const CODE_TTL_MS: Record<CodePurpose, number> = { verify: 24 * 3600_000, reset: 3600_000 };
export const MAX_CODE_ATTEMPTS = 5;

/** No 0/O or 1/I, so codes survive being read aloud or retyped. 256 % 32 == 0, so no modulo bias. */
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/**
 * Ten characters is 50 bits. Wrong guesses don't cancel a code (that would let
 * anyone cancel someone else's), so the length alone has to make guessing hopeless.
 */
export function newCode(length = 10): string {
	return [...crypto.getRandomValues(new Uint8Array(length))].map((b) => ALPHABET[b % ALPHABET.length]).join("");
}

export async function hashCode(code: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(code.trim().toUpperCase()));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function mailEnabled(env: Env): boolean {
	return (env.EMAIL_FROM as string) !== "";
}

export function validEmail(email: string): boolean {
	return email.length <= 254 && /^[^@\s<>()",;:\\[\]]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,}$/i.test(email);
}

/** "alice@example.com" -> "a***e@example.com", for showing an address to someone who may not own it. */
export function maskEmail(email: string): string {
	const at = email.lastIndexOf("@");
	const user = email.slice(0, at);
	const shown = user.length <= 2 ? `${user[0] ?? ""}***` : `${user[0]}***${user[user.length - 1]}`;
	return `${shown}@${email.slice(at + 1)}`;
}

export interface Mail {
	subject: string;
	lines: string[];
	code?: string;
}

const ERRORS: Record<string, string> = {
	E_RATE_LIMIT_EXCEEDED: "The mail service is busy. Try again in a few minutes.",
	E_DAILY_LIMIT_EXCEEDED: "The network has reached its email limit for today. Try again tomorrow.",
	E_RECIPIENT_SUPPRESSED: "That address is not accepting email from this network.",
	E_RECIPIENT_NOT_ALLOWED: "This network is not allowed to send email to that address.",
	E_RECIPIENT_PLAN_RESTRICTED: "This network is not allowed to send email to that address.",
	E_VALIDATION_ERROR: "That email address was rejected.",
	E_DELIVERY_FAILED: "The receiving mail server rejected the message.",
};

export async function sendMail(env: Env, to: string, mail: Mail): Promise<{ ok: true } | { ok: false; error: string }> {
	// The binding is only declared when EMAIL_FROM is set (cloudflare.config.ts).
	const mailer = (env as { EMAIL?: SendEmail }).EMAIL;
	if (!mailEnabled(env) || !mailer) return { ok: false, error: "Email is not enabled on this network." };
	const network = env.NETWORK_NAME;
	const text = [...mail.lines, "", `-- ${network} NickServ (${env.SERVER_NAME})`].join("\n");
	const html =
		`<div style="font:15px/1.5 system-ui,sans-serif;color:#1d1c1a;max-width:560px">` +
		mail.lines
			.map((l) => (l === "" ? "<br>" : `<p style="margin:0 0 8px">${linkCode(escapeHtml(l), mail.code)}</p>`))
			.join("") +
		`<p style="margin:16px 0 0;color:#77736b;font-size:13px">${escapeHtml(network)} NickServ · ${escapeHtml(env.SERVER_NAME)}</p></div>`;
	try {
		await mailer.send({
			to,
			from: { email: env.EMAIL_FROM, name: `${network} NickServ` },
			subject: `[${network}] ${mail.subject}`,
			text,
			html,
		});
		return { ok: true };
	} catch (err) {
		const code = (err as { code?: string }).code ?? "";
		console.error("email send failed", code, (err as Error).message);
		return { ok: false, error: ERRORS[code] ?? "The email could not be sent right now. Try again later." };
	}
}

function linkCode(html: string, code?: string) {
	return code
		? html.replaceAll(code, `<code style="font-size:18px;letter-spacing:2px;background:#f3f0ea;padding:2px 6px;border-radius:4px">${code}</code>`)
		: html;
}

function escapeHtml(s: string) {
	return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

// ── message templates ─────────────────────────────────────────────────────────

export function verifyMail(env: Env, account: string, code: string, requester: string): Mail {
	return {
		subject: `Confirm your email for ${account}`,
		code,
		lines: [
			`Someone (hopefully you) linked this address to the IRC account ${account} on ${env.NETWORK_NAME}.`,
			"",
			`Your confirmation code is ${code}`,
			"",
			"To confirm, type this on IRC while identified:",
			`/msg NickServ CONFIRM ${code}`,
			"",
			`The code expires in 24 hours. Requested by ${requester}.`,
			"If this wasn't you, ignore this email. Nothing changes until the code is used.",
		],
	};
}

export function resetMail(env: Env, account: string, code: string, requester: string): Mail {
	return {
		subject: `Password reset for ${account}`,
		code,
		lines: [
			`A password reset was requested for the IRC account ${account} on ${env.NETWORK_NAME}.`,
			"",
			`Your reset code is ${code}`,
			"",
			"To choose a new password, type this on IRC:",
			`/msg NickServ RESETPASS ${account} ${code} <new password>`,
			"",
			`The code expires in 1 hour. Requested by ${requester}.`,
			"If this wasn't you, ignore this email. Your password has not been changed.",
		],
	};
}

export function passwordChangedMail(env: Env, account: string, how: "set" | "reset"): Mail {
	return {
		subject: `Your password for ${account} was changed`,
		lines: [
			`The password for the IRC account ${account} on ${env.NETWORK_NAME} was just ${how === "reset" ? "reset with an emailed code" : "changed"}.`,
			"",
			"If you did this, there's nothing else to do.",
			`If you didn't, reset it now: /msg NickServ RESETPASS ${account}`,
		],
	};
}

export function emailChangedMail(env: Env, account: string, newEmail: string): Mail {
	return {
		subject: `Email changed for ${account}`,
		lines: [
			`The email address for the IRC account ${account} on ${env.NETWORK_NAME} was changed to ${maskEmail(newEmail)}.`,
			"This address will no longer receive password reset codes.",
			"",
			"If you didn't do this, contact the network operators.",
		],
	};
}

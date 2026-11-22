// TLS for raw TCP clients. Spectrum hands the Worker the client's bytes
// untouched, and Workers can't start TLS on an inbound socket, so the Worker
// terminates TLS itself with rustls compiled to WebAssembly (tls/).
//
// Plaintext and TLS share every port: a TLS connection always opens with a
// handshake record (first byte 0x16), which no IRC command starts with.

import wasmModule from "./tls-wasm/tls_bg.wasm";
import { initSync, TlsServer } from "./tls-wasm/tls.js";

const TLS_HANDSHAKE = 0x16;
const FLAG_PEER_CLOSED = 1;

export interface Certificate {
	hostname: string;
	chain: string;
	key: string;
	notAfter: number;
}

/** A byte stream that may or may not be encrypted underneath. */
export interface ByteChannel {
	readable: ReadableStream<Uint8Array>;
	write(bytes: Uint8Array): Promise<void>;
	close(): Promise<void>;
	/** e.g. "TLSv1_3 TLS13_AES_128_GCM_SHA256", once the handshake is done. */
	cipher(): string | null;
}

export function looksLikeTls(first: Uint8Array): boolean {
	return first.byteLength > 0 && first[0] === TLS_HANDSHAKE;
}

/** Plain TCP: replay the sniffed first chunk, then pass bytes straight through. */
export function plainChannel(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	writer: WritableStreamDefaultWriter<Uint8Array>,
	first: Uint8Array,
): ByteChannel {
	let pending: Uint8Array | null = first;
	return {
		readable: new ReadableStream<Uint8Array>({
			async pull(controller) {
				if (pending) {
					controller.enqueue(pending);
					pending = null;
					return;
				}
				const { value, done } = await reader.read();
				if (done) controller.close();
				else controller.enqueue(value);
			},
			cancel: () => reader.cancel().catch(() => {}),
		}),
		write: (bytes) => writer.write(bytes),
		close: () => writer.close().catch(() => {}),
		cipher: () => null,
	};
}

let wasmReady = false;

/** Terminate TLS: ciphertext in from the socket, plaintext out to the session (and back). */
export function tlsChannel(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	writer: WritableStreamDefaultWriter<Uint8Array>,
	first: Uint8Array,
	cert: Certificate,
): ByteChannel {
	if (!wasmReady) {
		initSync({ module: wasmModule });
		wasmReady = true;
	}
	const encoder = new TextEncoder();
	const tls = new TlsServer(encoder.encode(cert.chain), encoder.encode(cert.key));
	let pending: Uint8Array | null = first;
	let handshakeDone = false;
	let freed = false;

	// Always take and write synchronously after touching the engine, so
	// records reach the socket in the order rustls produced them.
	const flush = () => {
		if (freed) return Promise.resolve();
		const out = tls.take_tls();
		return out.byteLength ? writer.write(out) : Promise.resolve();
	};
	const free = () => {
		if (!freed) {
			freed = true;
			tls.free();
		}
	};

	return {
		readable: new ReadableStream<Uint8Array>({
			async pull(controller) {
				while (true) {
					let chunk: Uint8Array;
					if (pending) {
						chunk = pending;
						pending = null;
					} else {
						const { value, done } = await reader.read();
						if (done || freed) {
							controller.close();
							return;
						}
						chunk = value;
					}
					let flags: number;
					try {
						flags = tls.feed(chunk);
					} catch (err) {
						await flush().catch(() => {}); // the alert explaining why
						throw new Error(`TLS error: ${err instanceof Error ? err.message : String(err)}`);
					}
					handshakeDone ||= (flags & 2) !== 0;
					const plain = tls.take_plain();
					await flush();
					if (plain.byteLength) controller.enqueue(plain);
					if (flags & FLAG_PEER_CLOSED) {
						controller.close();
						return;
					}
					if (plain.byteLength) return;
				}
			},
			cancel: () => reader.cancel().catch(() => {}),
		}),
		write: (bytes) => {
			if (freed) return Promise.reject(new Error("TLS connection closed"));
			tls.write(bytes);
			return flush();
		},
		close: async () => {
			if (!freed) {
				tls.close();
				await flush().catch(() => {});
				free();
			}
			await writer.close().catch(() => {});
		},
		cipher: () => (handshakeDone && !freed ? tls.cipher() : null),
	};
}

// ── certificate cache ────────────────────────────────────────────────────────

const CERT_CACHE_MS = 10 * 60_000;
let cached: { cert: Certificate | null; at: number } | null = null;

/** The current certificate, cached per isolate so connection storms don't all hit the Certificates object. */
export async function currentCertificate(env: Env): Promise<Certificate | null> {
	if (cached && Date.now() - cached.at < CERT_CACHE_MS && cached.cert) return cached.cert;
	const cert = await env.CERTS.getByName("global").current();
	cached = { cert, at: Date.now() };
	return cert;
}

/* tslint:disable */
/* eslint-disable */

export class TlsServer {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * The negotiated protocol and cipher suite, e.g. "TLSv1_3 TLS13_AES_128_GCM_SHA256".
     */
    cipher(): string;
    /**
     * Queue a close_notify alert.
     */
    close(): void;
    /**
     * Feed ciphertext from the socket. Returns status flags (1 = peer closed,
     * 2 = handshake done). On a fatal error, an alert for the peer may still
     * be waiting in `take_tls`.
     */
    feed(data: Uint8Array | number[]): number;
    /**
     * Start a server-side TLS connection with a PEM certificate chain and PEM private key.
     */
    constructor(cert_pem: Uint8Array | number[], key_pem: Uint8Array | number[]);
    /**
     * The SNI hostname the client asked for, if any.
     */
    server_name(): string | undefined;
    take_plain(): Uint8Array;
    take_tls(): Uint8Array;
    /**
     * Encrypt plaintext from the IRC session.
     */
    write(data: Uint8Array | number[]): void;
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_tlsserver_free: (a: number, b: number) => void;
    readonly tlsserver_cipher: (a: number) => [number, number];
    readonly tlsserver_close: (a: number) => void;
    readonly tlsserver_feed: (a: number, b: number, c: number) => [number, number, number];
    readonly tlsserver_new: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly tlsserver_server_name: (a: number) => [number, number];
    readonly tlsserver_take_plain: (a: number) => [number, number];
    readonly tlsserver_take_tls: (a: number) => [number, number];
    readonly tlsserver_write: (a: number, b: number, c: number) => [number, number];
    readonly ring_core_0_17_14__bn_mul_mont: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;

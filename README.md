# EdgeIRCd

EdgeIRCd is a horizontally scalable IRC server built from Cloudflare Workers and Durable Objects,
using the new **inbound TCP** support for Workers (public beta, Nov 2026).

> "someone should build a scalable IRC server with this - each channel a DO"
> — [@rough__sea](https://x.com/rough__sea/status/2124214603810996671), quoting the
> [inbound TCP changelog](https://developers.cloudflare.com/changelog/post/2026-11-19-inbound-tcp/)

**Live:** connect any IRC client to `irc.tk.gg` port 6667, with TLS or without (the same port takes
both), or open the web client at https://webirc.tk.gg (IRCv3 WebSocket at `wss://webirc.tk.gg/ws`).

No single process holds the whole network. Each connection is a Durable Object, and so is each channel.
Both kinds are created on demand near the people using them.

## Architecture

```
 IRC client ──TCP 6667──▶ Spectrum ──▶ Worker connect()      browser ──wss /ws──▶ Worker fetch()
                                       │ holds the socket, TLS,                    │ holds the WebSocket,
                                       │ keepalive, flood control                  │ keepalive, flood control
                                       ▼ hibernatable WebSocket                    ▼
                             ┌─────────────────────────┐                ┌─────────────────────────┐
                             │ IrcSession DO (1/conn)  │   deliver()    │ IrcSession DO (1/conn)  │
                             │ parses IRC, user state; │◀──────────────▶│ (sleeps between events) │
                             │ sleeps between events   │   (DMs, NICK,  └───────────┬─────────────┘
                             └──┬───────────┬──────────┘   QUIT fanout)             │
                   join/part/   │           │ claim/lookup                          ▼
                   msg/mode RPC ▼           ▼                              ┌──────────────────┐
                 ┌──────────────────┐  ┌──────────────────────┐            │ IrcChannel DO    │
                 │ IrcChannel DO    │  │ NickRegistry DO × 32 │            │ #another-channel │
                 │ (1 per channel)  │  │ (sharded by nick)    │            └──────────────────┘
                 │ members, topic,  │  └──────────────────────┘
                 │ modes in SQLite  │──batched deliver() to every member's session
                 └────────┬─────────┘
                          │ coalesced updates
                          ▼
                 ┌──────────────────┐
                 │ ChannelDirectory │  (LIST)
                 └──────────────────┘
```

| Object | Key | Responsibility |
| --- | --- | --- |
| **Worker** (`src/index.ts`, `src/gateway.ts`) | — | The gateway. `connect()` accepts a TCP socket, terminates TLS if the client starts a handshake, and opens a WebSocket to a fresh `IrcSession` (`newUniqueId()`). `fetch()` does the same for WebSocket clients at `/ws`, and serves a small web client at `/`. It answers PING/PONG, sends keepalive PINGs, enforces ping timeouts, flood control and the SendQ, so none of that needs a timer in the session. Holds no IRC state. |
| **IrcSession** (`src/session.ts`) | unique per connection | Speaks IRC: registration, commands, services front-ends. Keeps the user's nick, modes and joined channels in SQLite and accepts the gateway's WebSocket with the Hibernation API, so it sleeps (and isn't billed) between events. Other objects call its `deliver()` RPC to write to the client. |
| **IrcChannel** (`src/channel.ts`) | casefolded channel name | Stores members, ops and voice, topic, and modes (`+imntkl`) in SQLite, so it survives eviction. Sends messages to every member's session, batching lines per recipient. Deleted when the last member leaves. |
| **NickRegistry** (`src/registry.ts`) | `shard-N`, hash of nick | Enforces unique nicks and routes DMs and WHOIS. If a claimed nick's session is dead, the next claim takes it over. |
| **ChannelDirectory** (`src/registry.ts`) | `global` | Channel index for `LIST`. Channels send it at most one update every 2s. |
| **Account** (`src/accounts.ts`) | casefolded account name | One NickServ account: a PBKDF2 password hash, email (confirmed or not), hashed emailed codes, timestamps and a failed-login lockout. |
| **NetworkState** (`src/network.ts`) | `global` | The network's control plane. Tracks who is online (for LUSERS, WHO masks and applying new bans), oper grants and G/K/Z-lines, shuns and Q-lines. Sends server notices and WALLOPS, and enforces the per-address NickServ email limit. Chat messages never pass through it. |

### Design notes

- **Cost follows activity, not connection time.** Durable Objects are billed for every
  second they're awake, and an object holding a socket or a timer never sleeps. Workers are
  billed only for CPU time. So the Worker holds each connection, and the session object
  wakes only to handle a line or a delivery: an idle user costs almost nothing. The
  gateway's keepalive to the session is answered by `setWebSocketAutoResponse`, without
  waking it, and nick protection uses an alarm instead of a timer.
- **State survives hibernation.** A session saves its state to SQLite whenever it changes
  (WHOIS idle time at most once a minute) and reloads it in its constructor after waking.
  When the connection ends, it deletes its storage.
- **Delivery goes to sessions, not sockets.** A channel never touches a socket. It calls
  `deliver(lines)` on each member's session. Calls on the same stub arrive in order, so
  each recipient sees the channel's messages in order. Each call is a billed request, so a
  channel sends everything for one recipient from the same turn in one call, and in a busy
  channel collects lines for up to 50ms. It flushes before NICK and QUIT so those can't
  overtake earlier messages.
- **Peers hear about NICK and QUIT once.** A session asks each of its channels for the
  member list (`rename` / `quit` return `peers`), merges the lists, and notifies each peer
  once, even when you share many channels with them.
- **Self-healing, without a sweep.** If a session's object is reset (by a deploy, say), the
  gateway sees its WebSocket close without a goodbye and tells the session, which tears down
  its nick, channels and presence. Any call that finds a session without a gateway does the
  same, and a `deliver()` that returns `false` makes the caller drop that member. There's no
  periodic liveness check, which would wake every sleeping session.
- **Locality.** `newUniqueId()` places each session DO near the Worker that accepted the
  connection, which is near the user. A channel DO is created near whoever first joins it.
- **Privacy.** Client IPs are replaced with a stable hash, such as `f808c94d.b6efda35.edge`.

### Where the limits are

- **Very large channels.** Each message costs one RPC per member (fewer when batched). That
  is fine up to thousands of members. Beyond that, split a channel into sub-shards: a root
  channel DO that forwards to N fanout DOs.
- **Worker CPU per connection.** The gateway relays every line and does TLS in the Worker,
  so a connection's CPU time adds up over its life. The CPU limit is raised to the maximum
  (5 minutes, `limits.cpuMs`); a typical connection uses a few seconds a day. Connections
  are also restarted by Workers runtime updates.
- **Cost.** Roughly the $5 Workers Paid base for hundreds of always-connected users, and
  about $10–20 a month per 1,000, mostly `deliver()` requests. Spectrum bandwidth is extra.

## Run locally

```sh
npm install
npm run dev               # Vite + workerd: HTTP on :5173, raw IRC/TCP on :6667
cp .dev.vars.example .dev.vars   # oper login for local testing
npm run smoke             # end-to-end test: 2 TCP clients + 1 WebSocket client
npm run test:features     # ranks, bans, services, SASL, opers, G-lines, WATCH, ...
npm run test:email        # NickServ email: CONFIRM, SET EMAIL, RESETPASS
npm run test:gateway      # TLS, flood control, keepalive, ping timeout, hibernation (~3 min)
```

Locally, `cf dev` simulates the email binding: nothing is actually sent, and each message is
written to `.cloudflare/tmp/email/*/email-text/` (and `email-html/`), with its path printed in the dev log.
To send real email from `cf dev`, set `dev: { remote: true }` on the `EMAIL` binding.

Connect any IRC client to `localhost:6667`, for example `irssi -c localhost -p 6667`, or
`nc localhost 6667` and type `NICK me` / `USER me 0 * :me`. You can also open
http://localhost:5173 for the web client.

The smoke test takes arguments for another host: `node scripts/smoke.mjs <host> <tcpPort> <httpOrigin>`.

## Deploy

```sh
npx cf deploy
```

The first deploy needs the secrets: `npx cf deploy --secrets-file .env.production`, where the
gitignored file contains `OPERS=admin:<long random password>:netadmin` and, for TLS,
`CLOUDFLARE_DNS_TOKEN=<token>` (see [TLS](#tls)).

The web client and WebSocket endpoint are served on the Worker's custom domain (`domains` in
`cloudflare.config.ts`, `webirc.tk.gg` here). Raw TCP needs a **Spectrum app with a Worker origin**
on a zone you own:

```sh
# 1. Get the Worker's tag (a 32-char ID, not the name)
npx cf workers scripts search --name edgeircd

# 2. Route tcp/6667 on irc.example.com to the Worker
npx cf spectrum apps create --zone example.com --body '{
  "dns": { "type": "CNAME", "name": "irc.example.com" },
  "protocol": "tcp/6667",
  "traffic_type": "worker",
  "origin_worker_id": "<WORKER_TAG>"
}'
```

Spectrum constraints, per the docs:

- Worker-origin apps need a Pro, Business, or Enterprise zone.
- Pro and Business zones get one Worker-origin app on one TCP port.
- Port ranges (`tcp/6667-6697`) aren't available either, so production listens on 6667 only. That's
  enough, because every port accepts both TLS and plaintext.
- Spectrum's own TLS termination needs Spectrum Enterprise, and without it the API rejects the `tls`
  field. EdgeIRCd terminates TLS itself instead (see below).
- A Spectrum app can't share its hostname with a Worker custom domain or any other proxied record. Without
  Spectrum Enterprise, apps can only be `direct` or `worker`, so they can't serve HTTPS either. That's
  why TCP and the web client use different hostnames (`irc.tk.gg` and `webirc.tk.gg`).

To configure the server, edit `SERVER_NAME`, `NETWORK_NAME`, `MOTD`, `RULES` and `ADMIN_INFO` in
`cloudflare.config.ts`. Set the `OPERS` secret in production, for example `admin:<long random password>:netadmin`.

### TLS

Spectrum passes TCP bytes to the Worker without decrypting them, and Workers can't start TLS on an
inbound socket. So the Worker terminates TLS itself, using [rustls](https://github.com/rustls/rustls)
compiled to WebAssembly (`tls/`, built into `src/tls-wasm/` by `scripts/build-tls.sh`). This follows
the docs' advice for non-Enterprise zones: terminate TLS in the service behind the Worker. A TLS
connection always opens with a handshake record (first byte `0x16`), and no IRC command starts with
that byte. So every port takes both TLS and plaintext, and TLS users get user mode `+z` and WHOIS line 671.

The certificate comes from Let's Encrypt and is kept by the `Certificates` Durable Object, which uses
ACME with DNS-01 challenges through the Cloudflare API:

1. Create an API token with **Zone: Read** and **DNS: Edit** on the zone that holds `SERVER_NAME`,
   and put it in `.env.production` as `CLOUDFLARE_DNS_TOKEN`. If the zone has CAA records, they must
   allow `letsencrypt.org`.
2. Deploy, then issue the first certificate as an oper with `/msg OperServ CERT RENEW` (or wait for
   the cron trigger). `CERT STATUS` shows its expiry and the recent ACME log.
3. The cron trigger (`17 */6 * * *`) renews the certificate once two thirds of its lifetime has passed.

Locally, set `ACME_DIRECTORY` in `.dev.vars` to the Let's Encrypt staging directory, so tests don't
use up production rate limits. Rebuilding the WebAssembly needs Rust with the `wasm32-unknown-unknown`
target and `llvm-tools`, plus `wasm-bindgen-cli`. The built output is committed, so deploys don't need Rust.

### Email (NickServ)

NickServ sends email through [Cloudflare Email Service](https://developers.cloudflare.com/email-service/)
using the `EMAIL` send_email binding.

1. Onboard a sending domain: in the dashboard, go to **Email Service > Email Sending > Onboard Domain**,
   or run `npx cf email-sending subdomains create`. Onboarding adds the SPF, DKIM, DMARC and bounce records.
2. Set `EMAIL_FROM` in `cloudflare.config.ts` to an address on that domain, for example `nickserv@mail.example.com`.
3. Deploy. Check your quotas with `npx cf email-sending limits`.

Set `EMAIL_FROM` to `""` to turn email off. With email off, NickServ stores addresses without
confirming them, and RESETPASS isn't available.

## Features

Commands, modes and numerics follow common IRC conventions, so existing clients work unchanged.
NickServ, ChanServ and OperServ run inside the server, so you don't need a separate services package.
Type `/HELP` on the server for the full reference.

**Channel ranks**: `~` owner (+q), `&` admin (+a), `@` op (+o), `%` half-op (+h), `+` voice (+v)
- Owners set +q/+a, ops set +o/+h, and half-ops set +v and most flags.
- Nobody can lower the rank of someone above them. Half-ops can only kick users below them.
- `PRIVMSG @#chan` (STATUSMSG) reaches only members at that rank or above.
- The `multi-prefix` and `userhost-in-names` caps are supported.

**Channel modes**
- Lists: `+b` bans, `+e` exceptions, `+I` invite exceptions. Extbans: `~account:`, `~realname:`, `~quiet:`.
- Parameters: `+k` key, `+l` limit.
- Flags: `c i m n p s t C K M N O P Q R S T V`, plus `r` (registered, set by ChanServ). `/HELP CHANMODES` explains each one.

**User modes**: `i w x r B d D R T p`, plus oper-only `I s q H W` and `o`. `/HELP USERMODES` explains each one.

**Help**: `/HELP` and `/HELPOP` use numerics 704/705/706. Topics include each command,
USERMODES, CHANMODES, RANKS, EXTBANS, SNOMASKS, OPERCMDS, OPERCLASSES, NICKSERV, CHANSERV and OPERSERV.

**Registration (built-in services)**
- **NickServ** (`/msg NickServ` or `/NS`): REGISTER, CONFIRM, RESEND, IDENTIFY, LOGOUT, INFO, GHOST/RECOVER,
  RESETPASS, SET PASSWORD/EMAIL and DROP.
  - Each account is its own Durable Object, with salted PBKDF2-SHA256 passwords and a lockout after repeated failures.
  - **Email**, sent with Cloudflare Email Service:
    - REGISTER and SET EMAIL email an 8-character code, and `CONFIRM <code>` confirms the address.
    - A confirmed address stays in use until its replacement is confirmed. The old address then gets a notice.
    - `RESETPASS <account>` emails a reset code to the confirmed address, shown masked to the requester.
      `RESETPASS <account> <code> <new password>` sets the password, clears any lockout and logs you in.
    - Changing or resetting a password also sends a notice.
    - Codes are stored as SHA-256 hashes. They are single-use, expire after 24 hours (confirm) or 1 hour (reset),
      and are cancelled after 5 wrong guesses.
    - Sending is rate-limited at several levels:
      - per account: 1 minute before re-sending the same code to the same address, and 5 emails a day
      - per connection: 5 emails
      - per recipient address: 5 an hour, across all accounts
      - network-wide: 300 an hour
  - You can log in with SASL PLAIN, `PASS account:password`, or IDENTIFY.
  - Anyone who takes a registered nick without identifying gets a warning and is renamed to `Guest#####` after 60 seconds.
- **ChanServ** (`/msg ChanServ` or `/CS`): REGISTER, DROP, INFO, ACCESS ADD/DEL/LIST with levels VOP/HOP/AOP/SOP
  (also the VOP/HOP/AOP/SOP shortcut commands), OP/DEOP/HALFOP/VOICE/PROTECT/OWNER and their DE- forms,
  KICK, BAN, UNBAN, INVITE, TOPIC, STATUS, and SET FOUNDER/DESC/KEEPTOPIC/ENTRYMSG/MLOCK.
  - The registration lives in the channel's own Durable Object, so a registered channel keeps its settings when everyone leaves.
  - ChanServ sets ranks automatically on join: founder gets `~`, SOP `&`, AOP `@`, HOP `%`, VOP `+`.
  - AOP and above can always join, bypassing +i, +k, +l and bans.
- **OperServ** (`/msg OperServ` or `/OS`): OPER ADD/DEL/LIST, GLOBAL and STATS.

**IRC operators ("sysops")**
- Opers have a class, lowest to highest: `locop`, `globop`, `admin`, `services-admin`, `netadmin`. `/HELP OPERCLASSES` shows each class's privileges.
- There are two ways to become an oper:
  1. **Oper blocks** in the `OPERS` secret, for example `admin:<password>:netadmin[:user@host-mask]`.
     Locally this goes in `.dev.vars`; copy it from `.dev.vars.example`.
  2. **Registered sysops**: a netadmin runs `/OS OPER ADD <account> <class>`. That user can then
     `/OPER <account> <their NickServ password>`.
- Oper commands:
  - KILL, WALLOPS, GLOBOPS/LOCOPS
  - GLINE/KLINE/ZLINE/GZLINE/SHUN/QLINE, with durations; new bans apply to users already online
  - SAJOIN/SAPART/SANICK/SAMODE
  - CHGHOST/CHGIDENT/CHGNAME, SETHOST/SETIDENT
  - USERIP, STATS G/K/Z/S/Q/O/u, REHASH
- Opers with override privileges can act in channels without holding a rank.
- Server notices go to opers through snomasks `c k o G n s e j`. Real IPs are visible only to opers.

**Other commands**
- Channels and messaging: JOIN, PART, CYCLE, TOPIC, NAMES, KICK, INVITE, KNOCK, LIST (filters `>n`, `<n` and masks), PRIVMSG and NOTICE.
- Lookups: WHO (by channel or mask), WHOIS (with 307/313/330/335/378/379), WHOWAS, USERHOST, ISON.
- Presence and filtering: WATCH, MONITOR, SILENCE, AWAY, SETNAME.
- Server info: MOTD, RULES, ADMIN, INFO, LINKS, MAP, LUSERS, VERSION, TIME.
- IRCv3 caps: `sasl`, `server-time`, `echo-message`, `multi-prefix` and `userhost-in-names`.

**Server behaviour**: RFC 1459 casemapping, a full `ISUPPORT` (005), a token-bucket flood limit
(burst 20, 4 lines/s; opers are exempt), a 1 MiB SendQ cap and ping timeouts.

**Not implemented yet**: `+f`/`+j` flood modes, spamfilter, `+H` channel history, vhost blocks,
TLS-only mode `+z`, and server linking. A network built from Durable Objects has no separate servers to link.

## Layout

```
cloudflare.config.ts   cf project config: connect triggers on :6667/:6697, 7 Durable Object classes, cron, email
src/index.ts           Worker: TCP connect() + WebSocket /ws + web client
src/gateway.ts         Worker side of each connection: socket, keepalive, flood control, WebSocket to the session
src/session.ts         IrcSession DO: per-connection protocol handling (hibernates between events)
src/channel.ts         IrcChannel DO: per-channel state and fanout
src/registry.ts        NickRegistry (sharded; also WHOWAS + WATCH/MONITOR) + ChannelDirectory DOs
src/accounts.ts        Account DO: NickServ accounts (PBKDF2), emailed codes
src/mail.ts            NickServ email via Cloudflare Email Service: templates, codes, sending
src/tls.ts             TLS detection and termination for TCP sessions (wraps the WebAssembly engine)
src/acme.ts            ACME client (Let's Encrypt, DNS-01 through the Cloudflare API)
src/certs.ts           Certificates DO: stores, issues and renews the TLS certificate
tls/                   Rust crate: rustls TLS server engine, compiled to src/tls-wasm/
src/network.ts         NetworkState DO: presence, opers, X-lines, server notices
src/modes.ts           ranks, channel/user modes, snomasks, oper classes
src/help.ts            /HELP topics
src/protocol.ts        IRC parsing/formatting, casemapping, line reader
src/webclient.ts       tiny browser client
scripts/smoke.mjs      end-to-end test (core protocol)
scripts/features.mjs   end-to-end test (ranks, services, opers and other features)
scripts/email.mjs      end-to-end test (NickServ email, using cf dev's simulated sends)
scripts/gateway.mjs    end-to-end test (TLS, flood control, keepalive, hibernation, nick protection; ~3 min)
```

## License

[MIT](LICENSE).

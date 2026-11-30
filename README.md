# EdgeIRCd

EdgeIRCd is a horizontally scalable IRC server built from Cloudflare Workers and Durable Objects,
using the new **inbound TCP** support for Workers (public beta, Nov 2026).

> "someone should build a scalable IRC server with this - each channel a DO"
> — [@rough__sea](https://x.com/rough__sea/status/2124214603810996671), quoting the
> [inbound TCP changelog](https://developers.cloudflare.com/changelog/post/2026-11-19-inbound-tcp/)

**Live:** connect any IRC client to `irc.tk.gg` port 6667, with TLS or without (the same port takes
both), or open the web client at https://edgeirc.tk.gg (IRCv3 WebSocket at `wss://edgeirc.tk.gg/ws`).
https://webirc.tk.gg serves the same thing.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/MattieTK/EdgeIRCd)

The button deploys your own copy; see [Deploy with the button](#deploy-with-the-button).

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
                 │ modes in SQLite  │──lines──▶ each member's Worker, over a WebSocket it opened
                 └────────┬─────────┘           (or deliver() to the member's session, if it has none)
                          │ coalesced updates
                          ▼
                 ┌──────────────────┐
                 │ ChannelDirectory │  (LIST)
                 └──────────────────┘
```

| Object | Key | Responsibility |
| --- | --- | --- |
| **Worker** (`src/index.ts`, `src/gateway.ts`) | — | The gateway. `connect()` accepts a TCP socket, terminates TLS if the client starts a handshake, and opens a WebSocket to a fresh `IrcSession` (`newUniqueId()`). `fetch()` does the same for WebSocket clients at `/ws`, and serves a small web client at `/`. It answers PING/PONG, sends keepalive PINGs, enforces ping timeouts, flood control and the SendQ, so none of that needs a timer in the session. It also opens a WebSocket to each channel the user joins and writes what arrives on it to the client. Holds no IRC state. |
| **IrcSession** (`src/session.ts`) | unique per connection | Speaks IRC: registration, commands, services front-ends. Keeps the user's nick, modes and joined channels in SQLite and accepts the gateway's WebSocket with the Hibernation API, so it sleeps (and isn't billed) between events. Other objects call its `deliver()` RPC to write to the client. |
| **IrcChannel** (`src/channel.ts`) | casefolded channel name | Stores members, ops and voice, topic, and modes (`+imntkl`) in SQLite, so it survives eviction. Writes each line to its members' gateways over their WebSockets, and to the session of any member that has none. Deleted when the last member leaves. |
| **NickRegistry** (`src/registry.ts`) | `shard-N`, hash of nick | Enforces unique nicks and routes DMs and WHOIS. If a claimed nick's session is dead, the next claim takes it over. |
| **ChannelDirectory** (`src/registry.ts`) | `global` | Channel index for `LIST`. Channels send it at most one update every 2s. |
| **Account** (`src/accounts.ts`) | casefolded account name | One NickServ account: a PBKDF2 password hash, a registration id, email (confirmed or not), hashed emailed codes, timestamps and per-address login and code limits. |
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
- **Channels write straight to gateways.** A Durable Object pays for every call it makes
  to another object, but nothing for a message it sends down a WebSocket. So each gateway
  opens a WebSocket to every channel its user is in (accepted with the Hibernation API,
  like the session's), and the channel writes its lines to those. A message to a channel of
  a thousand costs the channel one request, not a thousand, and wakes none of the members'
  sessions. The gateway applies what the session used to: it drops channel messages for
  deaf users (`+d`) and adds `server-time` tags.
- **One line for everyone; each gateway fits it to its client.** Clients negotiate
  different IRCv3 capabilities, so the same event looks different to each: with or without
  tags, a JOIN with or without the account, an AWAY line or nothing. A channel doesn't
  track what its members negotiated. It sends everyone the same line carrying every tag,
  and each gateway keeps the tags, and the lines, its own client asked for.
- **Replies stay in order.** A gateway answers a client's PING itself, but only after the
  session has finished the commands sent before it, since clients use PING to tell when
  the server has caught up. An idle connection's PING still wakes nothing.
- **The sockets are a shortcut, not the source of truth.** Membership lives in the
  channel's SQLite roster. A member with no socket is reached by calling `deliver(lines)`
  on its session, batched per recipient (everything from one turn, and up to 50ms of lines
  in a busy channel). That covers the moment after a join, a channel that was reset, a
  channel at its socket limit (16,000), and `CHANNEL_SOCKETS="off"`, which turns the
  sockets off altogether.
- **Order is kept while a member moves onto its socket.** The channel switches to a
  socket the moment it accepts it, but lines it sent just before, through the session, may
  still be on their way. So the channel follows them with a marker, and the gateway holds
  the socket's lines until the marker arrives.
- **Reconnects are spread out.** When a channel is reset, every member's socket closes at
  once. Each gateway waits a random time, up to 30 seconds, before reconnecting, and
  doubles that on each failure, so a large channel isn't hit by all its members in the
  same second. Nothing is lost meanwhile: the channel reaches them through their sessions.
- **Peers hear about NICK and QUIT once.** Each channel the user is in writes the line to
  its members' sockets, tagged with an id for the event, and returns the members it has no
  socket for; the session notifies those. Someone who shares several channels with the
  user receives several copies, and their gateway shows the first. Within a channel the
  line can't overtake the user's earlier messages. Across channels it can, by a few
  milliseconds: a message sent in one channel just before a nick change may arrive after
  the NICK line that came through another.
- **Self-healing, without a sweep.** If a session's object is reset (by a deploy, say), the
  gateway sees its WebSocket close without a goodbye and tells the session, which tears down
  its nick, channels and presence. Any call that finds a session without a gateway does the
  same, and a `deliver()` that returns `false` makes the caller drop that member. There's no
  periodic liveness check, which would wake every sleeping session.
- **Locality.** `newUniqueId()` places each session DO near the Worker that accepted the
  connection, which is near the user. A channel DO is created near whoever first joins it.
- **Privacy.** Client IPs are replaced with a stable hash, such as `f808c94d.b6efda35.edge`.

### Where the limits are

- **Very large channels.** One object writes every line to every member, on one thread,
  and holds at most 16,000 of their sockets (members past that are reached through their
  sessions, at one billed call each). Thousands of members should be fine, but this hasn't
  been load-tested. Beyond that, split a channel: a root channel DO that forwards to N
  fanout DOs, each holding a share of the sockets.
- **Sockets per connection.** A gateway holds up to 51 WebSockets (50 channels and the
  session). Each one it opens counts against the Worker's subrequest limit, which is
  raised to 1,000,000 (`limits.subrequests`).
- **Worker CPU per connection.** The gateway relays every line and does TLS in the Worker,
  so a connection's CPU time adds up over its life. The CPU limit is raised to the maximum
  (5 minutes, `limits.cpuMs`); a typical connection uses a few seconds a day. Connections
  are also restarted by Workers runtime updates.
- **Cost.** Roughly the $5 Workers Paid base for hundreds of always-connected users, and
  a few dollars a month per 1,000 beyond that (an estimate from a model, not a measurement).
  Spectrum bandwidth is extra, and at scale it is most of the bill.

## Run locally

```sh
npm install
npm run dev               # Vite + workerd: HTTP on :5173, raw IRC/TCP on :6667 (no .env needed)
npm run smoke             # end-to-end test: 2 TCP clients + 1 WebSocket client
npm run test:features     # ranks, bans, services, SASL, opers, G-lines, WATCH, ...
npm run test:email        # NickServ email: CONFIRM, SET EMAIL, RESETPASS
npm run test:gateway      # TLS, flood control, keepalive, ping timeout, hibernation (~3 min)
npm run test:sockets      # channel delivery over the gateways' WebSockets to channels
npm run test:unit         # the gateway's handling of channel sockets, against fakes (no server needed)
npm run test:security     # regression tests for security fixes (~90 s; needs `cf dev`, see the script's header)
npm run test:irctest      # the irctest protocol suite, against a throwaway server it starts itself (~4 min)
```

`test:irctest` runs [irctest](https://github.com/progval/irctest), the test suite IRC servers
share, with a controller for EdgeIRCd (`scripts/irctest/edgeircd.py`). It doesn't use your dev
server or your `.env`: it copies the checkout into `.irctest/`, starts `cf dev` there with the
operator login and server name irctest expects, and stops it afterwards. It needs git, rsync
and uv (or Python 3.10+), and ports 6667 and 5199 free. The tests it skips are for IRCv3 drafts
the server doesn't implement, a server password, and ASCII casemapping.

### Continuous integration

`.github/workflows/ci.yml` runs on every push to `main` and every pull request, as three
jobs: the typecheck, the unit tests and a build; the end-to-end suites against `cf dev`
(all of the above except `test:gateway`, which needs a TLS certificate); and irctest.

The jobs run on [cf-actions](https://github.com/MattieTK/cf-actions) runners (`cf-2cpu`),
which are GitHub Actions jobs in Cloudflare Containers on your own account. They serve only
private repositories that have the cf-actions GitHub App installed. To run the jobs on
GitHub-hosted runners instead, set the repository variable `CI_RUNNER` to `ubuntu-latest`.

Locally, `cf dev` simulates the email binding: nothing is actually sent, and each message is
written to `.cloudflare/tmp/email/*/email-text/` (and `email-html/`), with its path printed in the dev log.
To send real email from `cf dev`, set `dev: { remote: true }` on the `EMAIL` binding.

Connect any IRC client to `localhost:6667`, for example `irssi -c localhost -p 6667`, or
`nc localhost 6667` and type `NICK me` / `USER me 0 * :me`. You can also open
http://localhost:5173 for the web client.

The smoke test takes arguments for another host: `node scripts/smoke.mjs <host> <tcpPort> <httpOrigin>`.

## Deploy

### Deploy with the button

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/MattieTK/EdgeIRCd)

The button copies this repository into your GitHub or GitLab account, then builds and deploys it
with Workers Builds. It asks for three secrets, the active lines of `.env.example`:

- `CLOAK_KEY`: required. Use the output of `openssl rand -hex 32`. The server refuses every
  connection without it.
- `OPERS`: optional, for example `admin:<long random password>:netadmin`.
- `CLOUDFLARE_DNS_TOKEN`: optional, only for TLS on raw IRC connections (see [TLS](#tls)).

What you get is the web client and the WebSocket endpoint on the Worker's `workers.dev` address,
with the default names (`ExampleNet`, `irc.example.com`) and email off. To change those, add the
settings in the table below as build variables (the Worker's **Settings > Build > Build variables
and secrets**) and deploy again. A build has no `.env`, so the config reads them from there.
Connections from IRC clients need a Spectrum app as well, described below.

The account needs the Workers Paid plan: the config raises the CPU time and subrequest limits,
which the Free plan doesn't allow.

### Deploy from your machine

```sh
cp .env.example .env    # then edit it
npm run deploy          # cf deploy, with the secrets from .env
```

`cloudflare.config.ts` holds nothing specific to one deployment. Everything that is yours goes in
one file, `.env`, which git ignores. The config reads these settings from it, or from environment
variables of the same names, which win:

| Setting | Meaning | Default |
| --- | --- | --- |
| `CLOUDFLARE_ACCOUNT_ID` | The account to deploy to | the account your `cf` login uses |
| `WORKER_NAME` | The Worker's name | `edgeircd` |
| `SERVER_NAME` | The IRC server's name: the hostname IRC clients connect to, and the name on the TLS certificate | `irc.example.com` |
| `WEB_DOMAINS` | Hostnames for the web client and WebSocket endpoint, separated by commas | none |
| `NETWORK_NAME` | The network's name | `ExampleNet` |
| `SERVER_INFO` | One line about the server, shown in `WHOIS` and `LINKS` | `<network> on Cloudflare's network` |
| `EMAIL_FROM` | The address NickServ sends from; empty turns email off | empty (under `cf dev`, a test address) |
| `MOTD`, `ADMIN_INFO`, `RULES` | Text for `MOTD`, `ADMIN` and `RULES`, several lines each | generic text that names the network |

The same file holds the secrets. `cf dev` reads them from it, and falls back to test values for
`OPERS` and `CLOAK_KEY` when they are missing; a deployed server never does. `npm run deploy`
(`scripts/deploy.mjs`) uploads them and nothing else from the file. Don't pass `.env` to
`cf deploy --secrets-file` yourself: that uploads every line of it as a secret. The secrets are:

- `OPERS=admin:<long random password>:netadmin`
- `CLOAK_KEY=<output of openssl rand -hex 32>`: the key for host cloaks. The server refuses
  every connection without it. Keep it secret, and don't change it casually: a new key gives
  everyone a new cloak, so bans set on cloaked hosts stop matching.
- for TLS, `CLOUDFLARE_DNS_TOKEN=<token>` (see [TLS](#tls))

The web client and WebSocket endpoint are served on the Worker's custom domains (`WEB_DOMAINS` in
`.env`; `edgeirc.tk.gg` and `webirc.tk.gg` on the live network). The client's `*about` window
(`src/about.txt`) explains the design to visitors and links to the source, so change the link in a fork. Raw TCP needs a **Spectrum app with a Worker origin**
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
  why TCP and the web client use different hostnames (`irc.tk.gg` and `edgeirc.tk.gg`).

To configure the server, set `SERVER_NAME`, `NETWORK_NAME`, `MOTD`, `RULES` and `ADMIN_INFO` in
`.env`. Set the `OPERS` secret in production, for example `admin:<long random password>:netadmin`.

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
   and put it in `.env` as `CLOUDFLARE_DNS_TOKEN`. If the zone has CAA records, they must
   allow `letsencrypt.org`.
2. Deploy, then issue the first certificate as an oper with `/msg OperServ CERT RENEW` (or wait for
   the cron trigger). `CERT STATUS` shows its expiry and the recent ACME log.
3. The cron trigger (`17 */6 * * *`) renews the certificate once two thirds of its lifetime has passed.

`cf dev` uses the Let's Encrypt staging directory, so local testing doesn't use up production
rate limits. `ACME_DIRECTORY` in `.env` overrides the directory for both. Rebuilding the WebAssembly needs Rust with the `wasm32-unknown-unknown`
target and `llvm-tools`, plus `wasm-bindgen-cli`. The built output is committed, so deploys don't need Rust.

### Email (NickServ)

NickServ sends email through [Cloudflare Email Service](https://developers.cloudflare.com/email-service/)
using the `EMAIL` send_email binding.

1. Onboard a sending domain: in the dashboard, go to **Email Service > Email Sending > Onboard Domain**,
   or run `npx cf email-sending subdomains create`. Onboarding adds the SPF, DKIM, DMARC and bounce records.
2. Set `EMAIL_FROM` in `.env` to an address on that domain, for example `nickserv@mail.example.com`.
3. Deploy. Check your quotas with `npx cf email-sending limits`.

Leave `EMAIL_FROM` empty to turn email off. With email off, NickServ stores addresses without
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
  - Each account is its own Durable Object, with salted PBKDF2-SHA256 passwords.
  - Wrong passwords are counted per client address (an IPv6 address counts as its /64):
    - 8 wrong passwords lock out that address for 5 minutes. Other addresses, including the owner's, can still log in.
    - After 40 wrong passwords from all addresses within 5 minutes, the account takes logins only from
      addresses that have logged in to it before, until the failures age out.
  - Each registration of a name has its own id. Logins, channel access and oper grants belong to the id,
    so when an account is dropped they end: its other connections are logged out, its oper grant is removed,
    and whoever registers the name next gets none of its channel access.
  - **Email**, sent with Cloudflare Email Service:
    - REGISTER and SET EMAIL email a 10-character code, and `CONFIRM <code>` confirms the address.
    - A confirmed address stays in use until its replacement is confirmed. The old address then gets a notice.
    - `RESETPASS <account>` emails a reset code to the confirmed address, shown masked to the requester.
      `RESETPASS <account> <code> <new password>` sets the password and logs you in.
    - Changing or resetting a password also sends a notice.
    - Codes are stored as SHA-256 hashes and expire after 24 hours (confirm) or 1 hour (reset).
      Asking for another code doesn't cancel the ones already sent; using one cancels the rest.
    - Wrong guesses never cancel a code, since anyone can send them. Each client address gets 5 wrong
      guesses an hour per account, and a fresh 5 when it asks for a new code.
    - Sending is rate-limited at several levels:
      - per account: 1 minute before re-sending to the same address; 5 confirmation emails a day; and
        5 reset emails a day, of which any one client address can ask for 2. An address that has
        logged in to the account before can still ask for its 2 after the 5 are used up.
      - per connection: 5 emails
      - per recipient address, across all accounts: 5 confirmation and 8 reset emails an hour
      - network-wide: 300 of each an hour
  - You can log in with SASL PLAIN, `PASS account:password`, or IDENTIFY.
  - Anyone who takes a registered nick without identifying gets a warning and is renamed to `Guest#####` after 60 seconds.
- **ChanServ** (`/msg ChanServ` or `/CS`): REGISTER, DROP, INFO, ACCESS ADD/DEL/LIST with levels VOP/HOP/AOP/SOP
  (also the VOP/HOP/AOP/SOP shortcut commands), OP/DEOP/HALFOP/VOICE/PROTECT/OWNER and their DE- forms,
  KICK, BAN, UNBAN, INVITE, TOPIC, STATUS, and SET FOUNDER/DESC/KEEPTOPIC/ENTRYMSG/MLOCK.
  - The registration lives in the channel's own Durable Object, so a registered channel keeps its settings when everyone leaves.
  - If the founder's account is dropped, nobody has founder access until a services admin runs `SET <#chan> FOUNDER <account>`.
  - ChanServ sets ranks automatically on join: founder gets `~`, SOP `&`, AOP `@`, HOP `%`, VOP `+`.
  - AOP and above can always join, bypassing +i, +k, +l and bans.
- **OperServ** (`/msg OperServ` or `/OS`): OPER ADD/DEL/LIST, GLOBAL and STATS.

**IRC operators ("sysops")**
- Opers have a class, lowest to highest: `locop`, `globop`, `admin`, `services-admin`, `netadmin`. `/HELP OPERCLASSES` shows each class's privileges.
- There are two ways to become an oper:
  1. **Oper blocks** in the `OPERS` secret, for example `admin:<password>:netadmin[:user@host-mask]`.
     It goes in `.env`. Without one, `cf dev` uses `admin:change-me-please:netadmin`.
  2. **Registered sysops**: a netadmin runs `/OS OPER ADD <account> <class>`. That user can then
     `/OPER <account> <their NickServ password>`. `/OS OPER DEL <account>` removes the grant and takes
     operator status from every connection that is using it. Changing a grant's class does the same.
- Oper commands:
  - KILL, WALLOPS, GLOBOPS/LOCOPS
  - GLINE/KLINE/ZLINE/GZLINE/SHUN/QLINE, with durations; new bans apply to users already online
  - SAJOIN/SAPART/SANICK/SAMODE
  - CHGHOST/CHGIDENT/CHGNAME, SETHOST/SETIDENT
  - USERIP, STATS G/K/Z/S/Q/O/u, REHASH
- Opers with override privileges can act in channels without holding a rank.
- Server notices go to opers through snomasks `c k o G n s e j`.
- Real IPs are visible only to opers. Everyone else sees a cloak: an HMAC of the address under the
  `CLOAK_KEY` secret, so it can't be worked back to the address.

**Other commands**
- Channels and messaging: JOIN, PART, CYCLE, TOPIC, NAMES, KICK, INVITE (with no parameters, lists your invitations), KNOCK, PRIVMSG, NOTICE and TAGMSG.
- LIST, filtered by user count (`>n`, `<n`), minutes since creation (`C<n`, `C>n`) or since the topic was set (`T<n`, `T>n`), and masks (`mask`, `!mask`).
- Lookups: WHO by channel or mask, with WHOX (`WHO #chan %tcuhnfar,42`); WHOIS (with 307/313/330/335/378/379); WHOWAS; USERHOST; ISON.
- Presence and filtering: WATCH, MONITOR, SILENCE, AWAY, SETNAME.
- Server info: MOTD, RULES, ADMIN, INFO, LINKS, MAP, LUSERS, VERSION, TIME.

**IRCv3**
- Capabilities: `account-notify`, `account-tag`, `away-notify`, `batch`, `cap-notify`, `chghost`,
  `echo-message`, `extended-join`, `extended-monitor`, `invite-notify`, `labeled-response`,
  `message-tags` (client-only tags, `msgid`, TAGMSG), `multi-prefix`, `sasl`, `server-time`,
  `setname`, `standard-replies` and `userhost-in-names`.
- SASL 3.2 with PLAIN and SCRAM-SHA-256, before or after registration, and re-authentication.
- `UTF8ONLY`: a line that isn't valid UTF-8 is refused with `FAIL <command> INVALID_UTF8`, not passed on mangled.
- Bot mode (`+B`, the `BOT` token, the `bot` tag), WHOX, `ACCOUNTEXTBAN` and `TARGMAX`.
- The WebSocket transport, with the `text.ircv3.net` and `binary.ircv3.net` subprotocols.

**Server behaviour**: RFC 1459 casemapping, a full `ISUPPORT` (005), a token-bucket flood limit
(burst 20, 4 lines/s; opers are exempt), a 1 MiB SendQ cap and ping timeouts. Messages are cut
to the 512 bytes IRC allows when they are relayed. A connection has
60 seconds to register (NICK and USER, plus any CAP/SASL exchange). Until it has, it can't be
messaged or invited, and a Z-lined address is refused as soon as it sends NICK.

**Not implemented yet**: `+f`/`+j` flood modes, spamfilter, `+H` channel history, vhost blocks,
TLS-only mode `+z`, a server password, and server linking. A network built from Durable Objects
has no separate servers to link. Of IRCv3, the specifications that are still drafts: chat
history, read markers, multiline messages, message redaction, metadata, channel rename and
account registration.

## Layout

```
cloudflare.config.ts   cf project config: connect triggers on :6667/:6697, 7 Durable Object classes, cron, email
.env.example           template for .env: this deployment's hostnames, network name, account and secrets
src/index.ts           Worker: TCP connect() + WebSocket /ws + web client
src/gateway.ts         Worker side of each connection: socket, keepalive, flood control, WebSockets to the session and channels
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
scripts/sockets.mjs    end-to-end test (channel sockets: ordering, NICK/QUIT, KICK, PART, deaf mode, server-time)
scripts/gateway-unit.mjs  unit test of the gateway (channel sockets, PING ordering, fitting lines to a client's capabilities)
scripts/irctest.sh     runs the irctest protocol suite against a throwaway server
scripts/irctest/edgeircd.py  the irctest controller for EdgeIRCd
.github/workflows/ci.yml  CI: typecheck, unit tests, build, end-to-end suites, irctest
```

## License

[MIT](LICENSE).

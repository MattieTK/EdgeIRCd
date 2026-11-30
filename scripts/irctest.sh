#!/bin/sh
# Runs irctest (https://github.com/progval/irctest), the IRC protocol test suite, against
# this checkout.
#
#   npm run test:irctest                     the whole server suite
#   npm run test:irctest -- -k WhoTestCase   extra arguments go to pytest
#
# irctest expects a server with its own operator login and server name, so this doesn't use
# your dev server or your .env: it copies the checkout into .irctest/server, gives the copy
# the settings below, and runs `cf dev` there for the length of the run. Needs git, rsync,
# and uv or Python 3.10+. Ports 6667 and IRCTEST_HTTP_PORT (5199) must be free.
#
# Environment:
#   IRCTEST_SLOW=1        also run the two LIST tests that wait three minutes each
#   IRCTEST_SYNC_SLEEP    seconds irctest waits before reading a client (default 0.01)
#   IRCTEST_REF           the irctest commit to test with
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
WORK="$ROOT/.irctest"
REF=${IRCTEST_REF:-7d5d761}
HTTP_PORT=${IRCTEST_HTTP_PORT:-5199}
SERVER_PID=""
# Python: become the leader of a new session, then run the command given as arguments.
OWN_SESSION='import os, sys
try:
    os.setsid()
except OSError:
    pass
os.execvp(sys.argv[1], sys.argv[1:])'

stop_server() {
	if [ -n "$SERVER_PID" ]; then
		# The whole process group: `cf dev` runs the server in child processes.
		# (`kill -s TERM`, not `kill -TERM`: dash doesn't take `--` after the short form.)
		kill -s TERM -- "-$SERVER_PID" 2>/dev/null || kill "$SERVER_PID" 2>/dev/null || true
		wait "$SERVER_PID" 2>/dev/null || true
		port_free || kill -s KILL -- "-$SERVER_PID" 2>/dev/null || true
		SERVER_PID=""
	fi
	port_free
}

# True when something accepts connections on port 6667.
listening() {
	node -e 'require("node:net").connect(6667, "127.0.0.1").once("connect", () => process.exit(0)).once("error", () => process.exit(1))'
}

# Wait for port 6667 to be free (a server that was just stopped takes a moment to let go of it).
port_free() {
	i=0
	while listening; do
		i=$((i + 1))
		[ "$i" -le 40 ] || return 1
		sleep 0.25
	done
}
trap 'stop_server || true' EXIT INT TERM

# Start a server with nothing left over from an earlier one.
start_server() {
	if ! stop_server; then
		echo "Port 6667 is in use. Stop the dev server that has it and run this again." >&2
		exit 1
	fi
	rm -rf "$WORK/server/.cloudflare"
	# On this machine only: the server has a well-known operator password.
	# It gets a session of its own, so that all of its processes can be stopped together.
	# (Not `set -m`: without a terminal, as in CI, some shells turn job control off.)
	(cd "$WORK/server" && exec "$WORK/venv/bin/python" -c "$OWN_SESSION" \
		npx cf dev -- --host 127.0.0.1 --port "$HTTP_PORT" --strictPort) >"$WORK/server.log" 2>&1 &
	SERVER_PID=$!
	i=0
	until listening; do
		i=$((i + 1))
		if [ "$i" -gt 120 ] || ! kill -0 "$SERVER_PID" 2>/dev/null; then
			echo "The server did not start. See $WORK/server.log" >&2
			exit 1
		fi
		sleep 0.5
	done
	sleep 1
}

run() {
	(cd "$WORK/irctest" && PYTHONPATH="$ROOT/scripts/irctest" \
		IRCTEST_SERVER_HOSTNAME=127.0.0.1 IRCTEST_SERVER_PORT=6667 IRCTEST_WEBSOCKET_PORT="$HTTP_PORT" \
		"$WORK/venv/bin/python" -m pytest --controller edgeircd -p no:cacheprovider -q --tb=short \
		-m 'not implementation-specific and not deprecated and not strict' "$@")
}

mkdir -p "$WORK"
if [ ! -d "$WORK/irctest/.git" ]; then
	git clone --quiet https://github.com/progval/irctest "$WORK/irctest"
fi
(cd "$WORK/irctest" && { git checkout --quiet "$REF" 2>/dev/null || { git fetch --quiet && git checkout --quiet "$REF"; }; })
if [ ! -x "$WORK/venv/bin/python" ]; then
	if command -v uv >/dev/null 2>&1; then
		uv venv --quiet --python 3.12 "$WORK/venv"
		uv pip install --quiet --python "$WORK/venv/bin/python" -r "$WORK/irctest/requirements.txt"
	else
		python3 -m venv "$WORK/venv"
		"$WORK/venv/bin/pip" install --quiet -r "$WORK/irctest/requirements.txt"
	fi
fi

# The copy of the checkout the test server runs from, with irctest's settings and no secrets.
mkdir -p "$WORK/server"
rsync -a --delete --exclude node_modules --exclude .git --exclude .cloudflare --exclude .env --exclude .irctest "$ROOT/" "$WORK/server/"
[ -e "$WORK/server/node_modules" ] || ln -s "$ROOT/node_modules" "$WORK/server/node_modules"
cat >"$WORK/server/.env" <<'EOF'
OPERS="operuser:operpassword:netadmin"
SERVER_NAME="My.Little.Server"
SERVER_INFO="test server"
CLOAK_KEY="irctest-only-cloak-key-0123456789abcdef"
EOF

# These pass only on a server nothing else has used: they count the users there have ever
# been, or read the history of a nick that other tests use too. They run last, each against
# a server of its own.
FRESH="
irctest/server_tests/lusers.py::BasicLusersTestCase::testLusersFull
irctest/server_tests/lusers.py::LusersUnregisteredTestCase::testLusersRfc2812
irctest/server_tests/lusers.py::LusersUnregisteredTestCase::testLusersFull
irctest/server_tests/lusers.py::LusersUnregisteredDefaultInvisibleTestCase::testLusersRfc2812
irctest/server_tests/lusers.py::LusersUnregisteredDefaultInvisibleTestCase::testLusersFull
irctest/server_tests/whowas.py::WhowasTestCase::testWhowasMultiple
irctest/server_tests/whowas.py::WhowasTestCase::testWhowasCountNegative
irctest/server_tests/whowas.py::WhowasTestCase::testWhowasCountZero
irctest/server_tests/whowas.py::WhowasTestCase::testWhowasNoSuchNick
"
# Not applicable: it expects services to be a second server, and here they are part of this one.
SKIP="irctest/server_tests/links.py::ServicesLinksTestCase::testLinksWithServices"

status=0
start_server
if [ "$#" -gt 0 ]; then
	# Arguments for pytest (particular tests, -k, ...): one run with those, on one server.
	case " $* " in *" irctest/"*) ;; *) set -- irctest/server_tests "$@" ;; esac
	run "$@" || status=$?
	exit "$status"
fi

set -- --deselect "$SKIP"
[ -n "${IRCTEST_SLOW:-}" ] || set -- "$@" --deselect irctest/server_tests/list.py::FaketimeListTestCase

deselect=""
for id in $FRESH; do deselect="$deselect --deselect $id"; done
# shellcheck disable=SC2086
run irctest/server_tests $deselect "$@" || status=$?

echo
echo "Tests that need a server of their own:"
for id in $FRESH; do
	start_server
	if run "$id" >"$WORK/fresh.log" 2>&1; then
		echo "  passed  ${id##*server_tests/}"
	else
		echo "  FAILED  ${id##*server_tests/}  (see $WORK/fresh.log)"
		status=1
	fi
done
exit "$status"

"""irctest controller for EdgeIRCd.

irctest (https://github.com/progval/irctest) normally starts the server it tests, once per
test. An EdgeIRCd server can't be started that way, so this controller talks to one that is
already running, such as `cf dev`, at IRCTEST_SERVER_HOSTNAME:IRCTEST_SERVER_PORT.

scripts/irctest.sh starts such a server and runs the suite. The server must be set up the
way irctest expects:

    OPERS="operuser:operpassword:netadmin"
    SERVER_NAME="My.Little.Server"

Because the one server is shared by every test, the controller cleans up between them: it
waits for the previous test's clients to be gone, and drops the accounts a test registered.
Tests that need the server configured differently (a server password, another casemapping)
can't run and are skipped.
"""

import os
import socket
import time
from typing import Any, List, Optional, Set, Tuple, Type

from irctest.basecontrollers import BaseServerController
from irctest.cases import BaseServerTestCase
from irctest.runner import NotImplementedByController
from irctest.specifications import OptionalBehaviors

OPER = "OPER operuser operpassword"


class Admin:
    """A plain IRC connection the controller uses for its own housekeeping."""

    def __init__(self, address: Tuple[str, int], nick: str) -> None:
        self.sock = socket.create_connection(address, timeout=5)
        self.buffer = b""
        self.send(f"NICK {nick}", "USER irctest 0 * :irctest controller")
        self.read_until(" 376 ")

    def send(self, *lines: str) -> None:
        self.sock.sendall("".join(line + "\r\n" for line in lines).encode())

    def read_until(self, marker: str) -> List[str]:
        """Read lines up to and including the first one that contains `marker`."""
        lines: List[str] = []
        while True:
            while b"\n" not in self.buffer:
                data = self.sock.recv(4096)
                if not data:
                    return lines
                self.buffer += data
            raw, self.buffer = self.buffer.split(b"\n", 1)
            line = raw.decode("utf-8", "replace").rstrip("\r")
            lines.append(line)
            if marker in line:
                return lines

    def command(self, line: str) -> List[str]:
        """Send a command and return everything the server said before it finished."""
        token = f"sync{time.monotonic_ns()}"
        self.send(line, f"PING {token}")
        return self.read_until(token)

    def close(self) -> None:
        try:
            self.send("QUIT")
            self.sock.close()
        except OSError:
            pass


class EdgeIrcdController(BaseServerController):
    software_name = "EdgeIRCd"
    supported_sasl_mechanisms = {"PLAIN", "SCRAM-SHA-256"}
    supports_sts = False
    extban_mute_char = "q"
    # Each connection is handled by its own object, so a line sent to one client isn't
    # ordered against another client's PING. Give it a moment to arrive.
    sync_sleep_time = float(os.environ.get("IRCTEST_SYNC_SLEEP", "0.01"))
    optional_behaviors = frozenset(
        [
            OptionalBehaviors.BAN_EXCEPTION_MODE,
            OptionalBehaviors.CAP_REQ_MINUS,
            OptionalBehaviors.INVITE_EXCEPTION_MODE,
            OptionalBehaviors.INVITE_LIST,
            OptionalBehaviors.INVITE_OVERRIDES_LIMIT,
            OptionalBehaviors.MULTI_JOIN,
            OptionalBehaviors.MULTI_KICK,
            OptionalBehaviors.MULTI_NAMES_COMMAND,
            OptionalBehaviors.MULTI_PRIVMSG,
            OptionalBehaviors.NO_CTCP,
            OptionalBehaviors.SASL_AFTER_REGISTRATION,
            OptionalBehaviors.SASL_REAUTHENTICATION,
            OptionalBehaviors.ELIST_M,
            OptionalBehaviors.ELIST_N,
            OptionalBehaviors.ELIST_U,
            # The server also has ELIST C and T (creation and topic time). Their tests wait three
            # minutes each on a server whose clock irctest can't speed up; set IRCTEST_SLOW=1 to run them.
            *([OptionalBehaviors.ELIST_C, OptionalBehaviors.ELIST_T] if os.environ.get("IRCTEST_SLOW") else []),
        ]
    )

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self.registered: Set[str] = set()
        self.asked = 0
        self.started = False

    def get_hostname_and_port(self) -> Tuple[str, int]:
        hostname = os.environ.get("IRCTEST_SERVER_HOSTNAME")
        port = os.environ.get("IRCTEST_SERVER_PORT")
        if not hostname or not port:
            raise RuntimeError("Please set IRCTEST_SERVER_HOSTNAME and IRCTEST_SERVER_PORT.")
        # A WebSocket test asks twice before it starts the server: for the IRC port, then for
        # the WebSocket one. For EdgeIRCd that is the HTTP port, a different one.
        self.asked += 1
        websocket_port = os.environ.get("IRCTEST_WEBSOCKET_PORT")
        if self.asked == 2 and not self.started and websocket_port:
            # Lines to a WebSocket client also cross the dev server's proxy: allow them longer.
            self.sync_sleep_time = max(self.sync_sleep_time, 0.05)
            return (hostname, int(websocket_port))
        return (hostname, int(port))

    def admin(self) -> Admin:
        return Admin(self.get_hostname_and_port(), f"irctest{time.monotonic_ns() % 10**9}")

    def run(
        self,
        hostname: str,
        port: int,
        *,
        password: Optional[str],
        ssl: bool,
        run_services: bool,
        faketime: Optional[str],
        websocket_hostname: Optional[str],
        websocket_port: Optional[int],
    ) -> None:
        self.started = True
        if password is not None:
            raise NotImplementedByController("server password")
        if ssl:
            raise NotImplementedByController("TLS")
        if websocket_port is not None and not os.environ.get("IRCTEST_WEBSOCKET_PORT"):
            raise NotImplementedByController("Websocket (set IRCTEST_WEBSOCKET_PORT to the server's HTTP port)")
        # Wait for the clients of the previous test to be gone: they would be counted by
        # LUSERS, listed by WHO, and might still hold the nicks this test wants.
        admin = self.admin()
        try:
            for _ in range(50):
                if any(" 255 " in line and " 1 clients " in line for line in admin.command("LUSERS")):
                    break
                time.sleep(0.1)
        finally:
            admin.close()

    def check_is_alive(self) -> None:
        pass

    def wait_for_port(self) -> None:
        pass

    def kill_proc(self) -> None:
        pass

    def wait_for_services(self) -> None:
        pass  # NickServ and ChanServ are part of the server

    def kill(self) -> None:
        """End of a test: drop the accounts it registered, so later tests start without them."""
        super().kill()
        if not self.registered:
            return
        admin = self.admin()
        try:
            admin.command(OPER)
            for username in self.registered:
                admin.command(f"NS DROP {username}")
        finally:
            admin.close()
            self.registered.clear()

    def registerUser(
        self,
        case: BaseServerTestCase,
        username: str,
        password: Optional[str] = None,
    ) -> None:
        if not case.run_services:
            raise ValueError("Attempted to register a nick, but `run_services` it not True.")
        assert password
        # A services administrator registers it, so that the tests' short passwords are accepted.
        admin = self.admin()
        try:
            admin.command(OPER)
            replies = admin.command(f"NS SAREGISTER {username} {password}")
            if not any(" registered." in line for line in replies):
                raise AssertionError(f"Could not register {username}: {replies}")
            self.registered.add(username)
        finally:
            admin.close()


def get_irctest_controller_class() -> Type[EdgeIrcdController]:
    return EdgeIrcdController

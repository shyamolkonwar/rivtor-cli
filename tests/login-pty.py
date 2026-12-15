"""Run after compiling the CLI: python packages/cli/tests/login-pty.py.

POSIX uses the standard library. Windows requires pywinpty for ConPTY.
An optional first argument points to a different compiled dist/bin.js.
"""

import json
import os
import secrets
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

WINDOWS = os.name == "nt"
if WINDOWS:
    from winpty import PtyProcess
else:
    import pty
    import select

BIN = Path(sys.argv[1] if len(sys.argv) > 1 else Path(__file__).parents[1] / "dist/bin.js").resolve()
TOKEN = "rvt_" + secrets.token_hex(20)
EXTRA = "rvt_" + secrets.token_hex(20)
SLOW = "rvt_" + secrets.token_hex(20)
REQUESTS = []
RELEASE_SLOW_REQUEST = threading.Event()


class API(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        REQUESTS.append((self.path, self.headers.get("Authorization")))
        authorization = self.headers.get("Authorization")
        if authorization == f"Bearer {SLOW}":
            RELEASE_SLOW_REQUEST.wait(10)
        rejected = authorization != f"Bearer {TOKEN}"
        reflected = (authorization or "")[:14] + "\x1b[?2004l" + (authorization or "")[14:]
        body = json.dumps({"message": f"Rejected {reflected}\x07"} if rejected else
                          {"email": "fixture@example.invalid", "plan": "pro"}).encode()
        self.send_response(403 if rejected else 200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionError):
            pass


@contextmanager
def terminal(args, env):
    chunks = []
    if WINDOWS:
        child = PtyProcess.spawn(args, env=env, dimensions=(35, 140))

        def read_output():
            try:
                while child.isalive():
                    chunks.append(child.read(4096))
            except (EOFError, OSError):
                pass

        reader = threading.Thread(target=read_output, daemon=True)
        reader.start()
        try:
            yield child.write, lambda: child.exitstatus if not child.isalive() else None, lambda: time.sleep(.02), chunks
        finally:
            child.close(force=True)
            reader.join(timeout=1)
    else:
        master, slave = pty.openpty()
        try:
            child = subprocess.Popen(args, env=env, stdin=slave, stdout=slave, stderr=slave)
        finally:
            os.close(slave)

        def read_output():
            if select.select([master], [], [], .03)[0]:
                try:
                    chunks.append(os.read(master, 4096).decode(errors="replace"))
                except OSError:
                    time.sleep(.02)

        try:
            yield lambda text: os.write(master, text.encode()), child.poll, read_output, chunks
        finally:
            os.close(master)
            if child.poll() is None:
                child.kill()
            child.wait(timeout=2)


def wait_for(condition, pump, description):
    deadline = time.monotonic() + 8
    while not condition():
        assert time.monotonic() < deadline, f"Timed out waiting for {description}"
        pump()


def conversation(name, steps, api_url, *, cancelled=False, exhausted=False, failures=0, requests=None, shell=None):
    if requests is None:
        requests = [] if cancelled else [TOKEN]
    handoff = cancelled or exhausted
    with tempfile.TemporaryDirectory() as root:
        env = dict(os.environ, TERM="xterm", NO_COLOR="1", RIVTOR_CONFIG_DIR=root,
                   LOGIN_TEST_BIN=str(BIN), LOGIN_TEST_URL=api_url)
        env.pop("RIVTOR_TOKEN", None)
        args = ["node", str(BIN), "login", "--api-url", api_url]
        if shell == "cmd":
            args = ["cmd.exe", "/d", "/c", "node", "%LOGIN_TEST_BIN%", "login", "--api-url", "%LOGIN_TEST_URL%"]
        elif handoff and WINDOWS:
            args = ["powershell.exe", "-NoProfile", "-Command",
                    '& node $env:LOGIN_TEST_BIN login --api-url $env:LOGIN_TEST_URL; $rc=$LASTEXITCODE; '
                    'Write-Output "PARENT READY"; if ((Read-Host) -eq "handoff-ok") { Write-Output "HANDOFF PASS" }; exit $rc']
        elif handoff:
            args = ["sh", "-c", 'node "$LOGIN_TEST_BIN" login --api-url "$LOGIN_TEST_URL"; rc=$?; '
                    'case " $(stty -a) " in *" -echo "*) exit 3;; esac; '
                    'echo "PARENT READY"; read -r line; [ "$line" = handoff-ok ] && echo "HANDOFF PASS"; exit "$rc"']
        REQUESTS.clear()
        with terminal(args, env) as (send, exit_code, pump, chunks):
            wait_for(lambda: "Token:" in "".join(chunks), pump, "token prompt")
            for action, value in steps:
                if action == "send":
                    send(value)
                elif action == "wait":
                    wait_for(lambda: value in "".join(chunks), pump, "expected terminal feedback")
                elif action == "request":
                    wait_for(lambda: len(REQUESTS) == value, pump, "mock API request")
                elif action == "assert_still_in_prompt":
                    deadline = time.monotonic() + value
                    while time.monotonic() < deadline:
                        pump()
                        assert "PARENT READY" not in "".join(chunks), "Returned to shell before paste ended"
                        assert exit_code() is None, "Exited before paste ended"
                else:
                    time.sleep(value)
            if handoff:
                wait_for(lambda: "PARENT READY" in "".join(chunks), pump, "parent shell")
                send("handoff-ok\r")
            wait_for(lambda: exit_code() is not None, pump, "CLI exit")
            for _ in range(4):
                pump()
            output = "".join(chunks)
            assert all(secret not in output for secret in (TOKEN, EXTRA, SLOW)), "Input appeared in terminal output"
            if not WINDOWS:
                assert output.count("\x1b[?2004h") == output.count("\x1b[?2004l") == 1, "Unexpected paste mode change"
            assert exit_code() == (1 if handoff else 0), f"Unexpected exit for {name}"
            for number in range(1, 4):
                assert output.count(f"Attempt {number}/3") == int(number <= failures), "Incorrect failed attempt count"
            if handoff:
                assert "HANDOFF PASS" in output
            if cancelled:
                assert "Cancelled." in output
            elif exhausted:
                assert "Maximum attempts reached. Run 'rivtor login' to try again." in output
                assert output.count("Token:") == 3 and "Logged in" not in output
            else:
                assert "Logged in as fixture@example.invalid (pro plan)" in output
        cfg = Path(root, "config.json")
        assert REQUESTS == [("/v1/me", f"Bearer {token}") for token in requests], "Incorrect authentication requests"
        if handoff:
            assert not cfg.exists(), "Unsuccessful login saved credentials"
        else:
            assert json.loads(cfg.read_text())["token"] == TOKEN, "Incorrect token saved"
            if not WINDOWS:
                assert cfg.stat().st_mode & 0o777 == 0o600
    print(f"PASS {name}", flush=True)


def main():
    with ThreadingHTTPServer(("127.0.0.1", 0), API) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        url = f"http://127.0.0.1:{server.server_port}"
        try:
            conversation("typing, masks and backspace", [("send", c) for c in TOKEN[:-1]] +
                         [("send", "z"), ("wait", "********"), ("send", "\b" + TOKEN[-1] + "\r")], url)
            conversation("split bracketed paste with CRLF", [("send", "\x1b[20"), ("delay", .05),
                         ("send", "0~\r\n" + TOKEN + "\r\n\x1b[201"), ("wait", "********"),
                         ("send", "~\r\n")], url)
            conversation("unframed CRLF", [("send", TOKEN + "\r\n")], url, shell="cmd" if WINDOWS else None)
            conversation("unframed surrounding CRLF", [("send", "\r\n" + TOKEN + "\r\n")], url)
            conversation("mixed failure types exhaust all three attempts and restore the shell",
                         [("send", "\r"), ("wait", "Attempt 1/3"), ("send", "bad\r"), ("wait", "Attempt 2/3"),
                          ("send", EXTRA + "\r"), ("wait", "Rejected Bearer [redacted]")],
                         url, exhausted=True, failures=3, requests=[EXTRA])
            conversation("success on attempt three after multiline input and API rejection",
                         [("send", "\x1b[200~" + TOKEN + "\n" + EXTRA + "\x1b[201~\r"), ("wait", "Attempt 1/3"),
                          ("send", EXTRA + "\r"), ("wait", "Attempt 2/3"), ("send", TOKEN + "\r")],
                         url, failures=2, requests=[EXTRA, TOKEN])
            conversation("three API rejections stop after three requests",
                         [("send", EXTRA + "\r"), ("wait", "Attempt 1/3"), ("send", EXTRA + "\r"),
                          ("wait", "Attempt 2/3"), ("send", EXTRA + "\r")],
                         url, exhausted=True, failures=3, requests=[EXTRA] * 3)
            conversation("trailing paste is drained before retry", [("send", TOKEN + "\r\n" + EXTRA + "\r\n"),
                         ("wait", "Attempt 1/3"), ("send", TOKEN + "\r")], url, failures=1)
            conversation("Ctrl+C discards queued input and restores parent shell", [("send", TOKEN[:12]),
                         ("wait", "********"), ("send", "\x03" + EXTRA + "\r")], url, cancelled=True)
            if not WINDOWS:
                # Some Windows ConPTY runtimes strip the frame markers. Test an observed frame on POSIX.
                conversation("Ctrl+C drains an open paste before shell handoff",
                             [("send", "\x1b[200~" + TOKEN[:12]), ("wait", "********"), ("send", "\x03"),
                              ("wait", "Waiting for paste to finish"), ("assert_still_in_prompt", .2),
                              ("send", EXTRA + "\x1b[201"), ("assert_still_in_prompt", .2), ("send", "~\r")],
                             url, cancelled=True)
            conversation("Ctrl+C during API verification stops the attempt and restores the shell",
                         [("send", "\r"), ("wait", "Attempt 1/3"), ("send", SLOW + "\r"), ("request", 1),
                          ("send", "\x03" + EXTRA + "\r")], url, cancelled=True, failures=1, requests=[SLOW])
            RELEASE_SLOW_REQUEST.set()
            with tempfile.TemporaryDirectory() as root:
                env = dict(os.environ, RIVTOR_CONFIG_DIR=root, NO_COLOR="1")
                args = ["node", str(BIN), "login", "--api-url", url]
                REQUESTS.clear()
                result = subprocess.run(args, env=env, input=(TOKEN + "\r\n").encode(), capture_output=True, timeout=8)
                assert result.returncode == 0 and REQUESTS == [("/v1/me", f"Bearer {TOKEN}")]
                assert b"Token:" not in result.stdout + result.stderr and TOKEN.encode() not in result.stdout + result.stderr
                print("PASS piped CRLF login", flush=True)
                REQUESTS.clear()
                result = subprocess.run(args, env=env, input=(EXTRA + "\r\n" + TOKEN + "\r\n").encode(),
                                        capture_output=True, timeout=8)
                assert result.returncode == 1 and REQUESTS == [("/v1/me", f"Bearer {EXTRA}")]
                assert b"Attempt" not in result.stdout + result.stderr and EXTRA.encode() not in result.stdout + result.stderr
                assert json.loads(Path(root, "config.json").read_text())["token"] == TOKEN
                print("PASS rejected piped input makes one request and retains saved credentials", flush=True)
        finally:
            RELEASE_SLOW_REQUEST.set()
            server.shutdown()
            thread.join(timeout=2)


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""Exercise the shipped proxy inside an isolated, network-free Caddy container.

An extra loopback-only echo listener observes exactly what the upstream receives.
Only a staged Caddyfile is mounted; deployment env files never enter the fixture.
Companion server/DB tests verify auth decisions, audit reasons and memory RLS.
"""
from pathlib import Path
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import uuid

ROOT = Path(__file__).resolve().parents[2]


def run(*args, check=True):
    return subprocess.run(args, text=True, capture_output=True, check=check, timeout=30)


def main():
    if not __debug__:
        raise RuntimeError("This fixture requires Python assertions")
    if len(sys.argv) != 2 or not re.fullmatch(r"sha256:[a-f0-9]{64}", sys.argv[1]):
        raise SystemExit("Pass the local image ID from docker build -q (see CONTRIBUTING.md)")
    image = sys.argv[1]
    container = "ob1-proxy-test-" + uuid.uuid4().hex
    scratch = Path(os.environ.get("TMPDIR", tempfile.gettempdir())) / f"ob1-tests-{os.getuid()}"
    scratch.mkdir(mode=0o700, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="proxy-", dir=scratch) as directory:
        config = Path(directory) / "Caddyfile"
        source = (ROOT / "deploy/compose-tailnet/Caddyfile").read_text()
        config.write_text(source)
        isolated = ["--pull=never", "--network", "none", "--read-only", "--cap-drop", "ALL",
                    "--security-opt", "no-new-privileges", "--tmpfs", "/data", "--tmpfs", "/config",
                    "--tmpfs", "/var/log/caddy", "-v", f"{config}:/etc/caddy/Caddyfile:ro,z"]
        # Validate the unmodified config before adding the loopback fixture.
        run("docker", "run", "--rm", *isolated, image, "caddy", "validate",
            "--config", "/etc/caddy/Caddyfile")
        config.write_text(source + '''
:18787 {
    bind 127.0.0.1
    log fixture {
        output file /var/log/caddy/upstream.log
        format json
    }
    respond "key={http.request.header.X-Brain-Key}|marker={http.request.header.X-OpenBrain-Tailnet}|auth={http.request.header.Authorization}"
}
''')
        try:
            run("docker", "run", "-d", "--name", container, *isolated,
                "-e", "MCP_UPSTREAM=127.0.0.1:18787", image)

            def request(headers=(), path="/mcp", check=True, length=None):
                args = ["docker", "exec", container, "wget", "-q", "-S", "-O", "-", "-T", "5"]
                if length is not None:
                    # BusyBox wget treats NUL-filled --post-file data as empty.
                    run("docker", "exec", container, "sh", "-ec",
                        r'head -c "$1" /dev/zero | tr "\000" A > /data/body', "sh", str(length))
                    args.append("--post-file=/data/body")
                for header in headers:
                    args.extend(["--header", header])
                return run(*args, f"http://127.0.0.1:9787{path}", check=check)

            for _ in range(40):
                if request(path="/caddy-health", check=False).returncode == 0:
                    break
                time.sleep(0.1)
            else:
                raise RuntimeError("Caddy did not become ready")

            native = "fixture-native-key"
            bearer = "Bearer fixture-oauth"
            base = [f"X-Brain-Key: {native}", f"Authorization: {bearer}"]
            for marker in [None, "spoofed", "1", "1, 1"]:
                headers = base + ([] if marker is None else [f"X-OpenBrain-Tailnet: {marker}"])
                assert request(headers).stdout == f"key={native}|marker=1|auth={bearer}", "tailnet must replace caller marker and preserve credentials"
            for funnel in ["?1", "unexpected", ""]:
                headers = base + ["x-openbrain-tailnet: 1", f"tailscale-funnel-request: {funnel}", "X-Forwarded-For: 160.79.104.5"]
                assert request(headers).stdout == f"key=|marker=|auth={bearer}", "public branch must strip key and marker, preserving OAuth"
                for path in ["/ready", "/api/v1/thoughts"]:
                    denied = request(headers, path, check=False)
                    assert denied.returncode != 0 and "404" in denied.stderr, "private routes must stay unavailable publicly"
            public = base + ["Tailscale-Funnel-Request: ?1", "Origin: https://claude.ai"]
            allowed = public + ["X-Forwarded-For: 160.79.104.5"]
            offlist = ["Tailscale-Funnel-Request: ?1", "X-Forwarded-For: 203.0.113.1"]
            cases = [
                # URI, headers, declared size, status, expected access log
                ("/mcp?bare", offlist, None, 403, "funnel"),
                # Invalid hosts fail before the door matchers can run.
                ("/mcp?host", offlist + ["Host: .."], None, 400, "funnel"),
                ("/mcp?private-host", ["Host: .."], None, 400, "funnel"),
                ("/mcp?limit", allowed, 1_000_000, 200, "funnel"),
                ("/mcp?over", allowed, 1_000_001, 413, "funnel"),
                ("/mcp?offlist", base + offlist, 1_000_001, 413, "funnel"),
                ("/ready?over", base + offlist, 1_000_001, 413, "funnel"),
                ("/api/v1/thoughts?over", base + offlist, 1_000_001, 413, "funnel"),
                ("/mcp?private", base, 1_000_001, 200, "tailnet"),
                ("/mcp?odd", ["Tailscale-Funnel-Request: unexpected",
                              "X-Forwarded-For: 203.0.113.1"], 1_000_001, 413, "funnel"),
                # The health path skips access logging. HTTP/1 header overflow
                # is rejected by the HTTP server before Caddy's access logger.
                ("/caddy-health?over", offlist, 1_000_001, 413, None),
                ("/mcp?headers", offlist + ["Authorization: Bearer " + "a" * 24576],
                 None, 431, None),
            ]
            for path, headers, length, status, _ in cases:
                result = request(headers, path, check=False, length=length)
                assert f" {status} " in result.stderr, (path, result.stderr)
                if path == "/mcp?limit":
                    assert "access-control-allow-origin: https://claude.ai" in result.stderr.lower(), path
                if status == 413:
                    assert "access-control-allow-origin:" not in result.stderr.lower(), path

            def events(name):
                data = run("docker", "exec", container, "cat", f"/var/log/caddy/{name}.log").stdout
                if name != "upstream":
                    assert native not in data and bearer not in data, "credentials in access log"
                return [json.loads(line) for line in data.splitlines()]

            access = [(door, e) for door in ("funnel", "tailnet") for e in events(door + "-access")]
            upstream = [e["request"]["uri"] for e in events("upstream")]
            for path, _, length, status, expected in cases:
                matches = [(door, e) for door, e in access if e["request"]["uri"] == path]
                assert upstream.count(path) == (1 if status == 200 else 0), (path, upstream)
                if expected is None:
                    assert not matches, (path, matches)
                    continue
                assert len(matches) == 1, (path, matches)
                door, event = matches[0]
                assert (door, event["status"]) == (expected, status), (path, door, event["status"])
                if length is not None:
                    assert event["request"]["headers"]["Content-Length"] == [str(length)], path
                if status == 403:
                    assert event["size"] == 0, "public denial must be empty"
            print("Caddy passed credential confinement, private routes, denial, body limits and access logs")
        except Exception:
            # Fixture-only diagnostics: no real tokens, env files, or services.
            print(run("docker", "logs", container, check=False).stderr[-4000:])
            raise
        finally:
            run("docker", "rm", "-f", "-v", container, check=False)


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""Install, inspect, or remove this project's per-user macOS LaunchAgents."""

import argparse
import os
from pathlib import Path
import plistlib
import re
import shutil
import subprocess
import sys
from tempfile import NamedTemporaryFile


ROOT = Path(__file__).resolve().parent.parent
PREFIX = "local.reeder-mcp"
NAMES = ("open-reeder", "server", "tunnel")
HOME = Path.home()
AGENTS = HOME / "Library/LaunchAgents"
LOGS = HOME / "Library/Logs/ReederMCP"
DATA = HOME / "Library/Application Support/ReederMCP"
DOMAIN = f"gui/{os.getuid()}"
LAUNCHCTL = "/bin/launchctl"
LAUNCHER = ROOT / "scripts/reeder-tunnel.sh"
OPENER = ROOT / "build/launch-reeder-hidden"
CREDENTIALS = ROOT / "build/reeder-credentials"
CONTROL = ROOT / "build/Reeder MCP Control.app/Contents/MacOS/ReederControl"


def call(*args, check=True, quiet=False):
    return subprocess.run(
        [LAUNCHCTL, *args], check=check,
        stdout=subprocess.DEVNULL if quiet else None,
        stderr=subprocess.DEVNULL if quiet else None,
    )


def label(name):
    return f"{PREFIX}.{name}"


def plist_path(name):
    return AGENTS / f"{label(name)}.plist"


def installed(name):
    return call("print", f"{DOMAIN}/{label(name)}", check=False, quiet=True).returncode == 0


def executable(name):
    path = shutil.which(name)
    if not path:
        raise RuntimeError(f"{name} is not on PATH")
    return str(Path(path).absolute())


def configuration(name, node, tunnel):
    command = [str(OPENER)] if name == "open-reeder" else [
        str(LAUNCHER), "serve" if name == "server" else "run"
    ]
    current = {
        "Label": label(name),
        "ProgramArguments": command,
        "WorkingDirectory": str(ROOT),
        "RunAtLoad": True,
        "LimitLoadToSessionType": "Aqua",
        "ProcessType": "Background",
        "Umask": 0o077,
        "StandardOutPath": str(LOGS / f"{name}.log"),
        "StandardErrorPath": str(LOGS / f"{name}.error.log"),
        "EnvironmentVariables": {
            "PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
            "REEDER_NODE": node,
            "REEDER_TUNNEL_CLIENT": tunnel,
            "REEDER_TUNNEL_LOG_LEVEL": "warn",
        },
    }
    if name != "open-reeder":
        current.update(KeepAlive=True, ThrottleInterval=15)
    return current


def atomic_write(path, data):
    with NamedTemporaryFile(dir=path.parent, prefix=f".{path.name}.", delete=False) as file:
        temporary = Path(file.name)
        file.write(data)
    try:
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def tunnel_id():
    stable = DATA / "tunnel-id"
    source = stable if stable.is_file() else ROOT / "build/reeder.tunnel-id"
    try:
        value = source.read_text().strip()
    except FileNotFoundError:
        raise RuntimeError("Run scripts/reeder-tunnel.sh configure to save your Reeder tunnel settings.") from None
    if not re.fullmatch(r"tunnel_[A-Za-z0-9_]+", value):
        raise RuntimeError("The saved Reeder tunnel ID has an invalid format.")
    return value


def ensure_requirements():
    call("print", DOMAIN, quiet=True)
    for path in (
        CREDENTIALS,
        OPENER,
        ROOT / "build/Reeder Snapshot Reader.app/Contents/MacOS/ReederSnapshotReader",
        ROOT / "node_modules/@modelcontextprotocol/server/package.json",
    ):
        if not path.is_file():
            raise RuntimeError(f"Required Reeder component is missing: {path}")
    subprocess.run([str(CREDENTIALS), "runtime"], stdout=subprocess.DEVNULL, check=True)
    subprocess.run([str(CREDENTIALS), "local"], stdout=subprocess.DEVNULL, check=True)
    return executable("node"), executable("tunnel-client"), tunnel_id()


def install():
    node, tunnel, identifier = ensure_requirements()
    AGENTS.mkdir(mode=0o700, parents=True, exist_ok=True)
    LOGS.mkdir(mode=0o700, parents=True, exist_ok=True)
    DATA.mkdir(mode=0o700, parents=True, exist_ok=True)
    atomic_write(DATA / "tunnel-id", f"{identifier}\n".encode())
    for name in NAMES:
        path = plist_path(name)
        desired = plistlib.dumps(configuration(name, node, tunnel), fmt=plistlib.FMT_XML)
        if path.is_file() and path.read_bytes() == desired and installed(name):
            print(f"Already installed: {label(name)}")
            continue
        if installed(name):
            call("bootout", f"{DOMAIN}/{label(name)}")
        atomic_write(path, desired)
        call("enable", f"{DOMAIN}/{label(name)}")
        call("bootstrap", DOMAIN, str(path))
        print(f"Installed: {label(name)}")


def uninstall():
    for name in reversed(NAMES):
        if installed(name):
            call("bootout", f"{DOMAIN}/{label(name)}")
        plist_path(name).unlink(missing_ok=True)
        print(f"Removed: {label(name)}")


def set_management(enabled):
    if not installed("server"):
        raise RuntimeError("Install the Reeder login services first.")
    marker = DATA / "management-enabled"
    if enabled:
        if not CONTROL.is_file():
            raise RuntimeError("Run native/control/build.sh and grant the helper control of Reeder first.")
        DATA.mkdir(mode=0o700, parents=True, exist_ok=True)
        atomic_write(marker, b"1\n")
    else:
        marker.unlink(missing_ok=True)
    call("kickstart", "-k", f"{DOMAIN}/{label('server')}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("install", "status", "restart", "uninstall", "enable-management", "disable-management"))
    args = parser.parse_args()
    if args.command == "install":
        install()
    elif args.command == "status":
        for name in NAMES:
            print(f"{label(name)}: {'loaded' if installed(name) else 'unloaded'}")
    elif args.command == "restart":
        for name in ("server", "tunnel"):
            call("kickstart", "-k", f"{DOMAIN}/{label(name)}")
    elif args.command in ("enable-management", "disable-management"):
        set_management(args.command == "enable-management")
    else:
        uninstall()


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, subprocess.CalledProcessError) as error:
        print(f"Reeder LaunchAgents: {error}", file=sys.stderr)
        sys.exit(1)

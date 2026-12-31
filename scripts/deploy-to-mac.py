#!/usr/bin/env python3
"""Preview or deploy this checkout to an existing Reeder MCP Mac over SSH."""

import argparse
import io
from pathlib import Path
import shlex
import subprocess
import sys
import tarfile


REMOTE = r'''
import fcntl
import json
import os
from pathlib import Path
import plistlib
import shutil
import socket
import subprocess
import sys
import tarfile
import tempfile
import time

home = Path.home()
label = "local.reeder-mcp.server"
domain = f"gui/{os.getuid()}"
job = f"{domain}/{label}"
plist = home / "Library/LaunchAgents" / f"{label}.plist"
config = plistlib.loads(plist.read_bytes())
root = Path(config["WorkingDirectory"]).resolve(strict=True)
env = config["EnvironmentVariables"]
node = Path(env["REEDER_NODE"])
port = env.get("REEDER_MCP_PORT", "38471")
build = root / "build"
credentials = build / "reeder-credentials"

probe = """
import { execFileSync } from 'node:child_process';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
const [credentials, port] = process.argv.slice(1);
const client = new Client({ name: 'reeder-deploy', version: '1' });
try {
  const bearer = execFileSync(credentials, ['local'], { encoding: 'utf8' }).trim();
  const transport = new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + port + '/mcp'), {
    requestInit: { headers: { Authorization: 'Bearer ' + bearer } }
  });
  await client.connect(transport);
  const { tools } = await client.listTools();
  const read = await client.callTool({ name: 'get_account_summary', arguments: {} });
  let error;
  let writes;
  if (read.isError || read.structuredContent?.snapshot?.stale !== false) {
    error = 'The remote MCP could not provide a fresh local snapshot.';
  } else if (tools.some(tool => tool.name === 'get_status')) {
    const status = await client.callTool({ name: 'get_status', arguments: {} });
    const value = status.structuredContent;
    writes = value?.writes;
    if (status.isError || value?.snapshot?.state !== 'available' || !value.reeder || !value.tunnel) {
      error = 'The remote MCP status check did not report an available local snapshot.';
    }
  }
  console.log(JSON.stringify(error ? { error } : {
    tools: tools.map(tool => tool.name).sort(), busy: writes?.busy === true,
    readiness: writes?.uiReadiness, sidebar: writes?.sidebar,
    writeListMatches: JSON.stringify(tools.filter(t => t.annotations?.readOnlyHint === false).map(t => t.name).sort()) ===
      JSON.stringify(writes?.tools?.sort())
  }));
} catch {
  console.log(JSON.stringify({ error: 'The desktop probe could not authenticate or discover MCP tools.' }));
} finally {
  await client.close();
}
"""

def check_service():
    for _ in range(8):
        try:
            with socket.create_connection(("127.0.0.1", int(port)), timeout=1):
                break
        except OSError:
            time.sleep(1)
    else:
        raise RuntimeError("The remote MCP is not listening on its configured localhost port.")

    # SSH sessions cannot access the desktop Keychain used by the server.
    with tempfile.TemporaryDirectory(prefix="probe-", dir=build) as directory:
        probe_dir = Path(directory)
        probe_label = f"local.reeder-mcp.deploy-{probe_dir.name}"
        plist = probe_dir / f"{probe_label}.plist"
        reply = probe_dir / "tools.json"
        plist.write_bytes(plistlib.dumps({
            "Label": probe_label,
            "ProgramArguments": [str(node), "--input-type=module", "-e", probe, str(credentials), port],
            "WorkingDirectory": str(root),
            "LimitLoadToSessionType": "Aqua",
            "RunAtLoad": True,
            "StandardOutPath": str(reply),
            "StandardErrorPath": "/dev/null",
        }))
        subprocess.run(["/bin/launchctl", "bootstrap", domain, plist], check=True)
        try:
            deadline = time.monotonic() + 30
            while time.monotonic() < deadline:
                if reply.exists():
                    result = reply.read_text()
                    if result.endswith("\n"):
                        reported = json.loads(result)
                        if "error" in reported:
                            raise RuntimeError(reported["error"])
                        return reported
                time.sleep(0.2)
        finally:
            subprocess.run(["/bin/launchctl", "bootout", f"{domain}/{probe_label}"], check=True)
    raise RuntimeError("The remote MCP did not return a fresh snapshot through its authenticated localhost endpoint.")

def restart():
    subprocess.run(["/bin/launchctl", "kickstart", "-k", job], check=True)

def put(source, destination, scratch):
    destination.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source, scratch)
    scratch.replace(destination)

def requested_helpers():
    helpers = []
    if "control" in sys.argv[2:]:
        helpers.append(("Reeder MCP Control.app", "ReederControl", "native/control/build.sh"))
    if "reader" in sys.argv[2:]:
        helpers.append(("Reeder Snapshot Reader.app", "ReederSnapshotReader", "native/build.sh"))
    return helpers

def check_helper(app):
    subprocess.run(["/usr/bin/codesign", "--verify", "--strict", app], check=True)
    details = subprocess.run(["/usr/bin/codesign", "-dv", app], text=True, capture_output=True, check=True)
    if "Signature=adhoc" not in details.stderr.splitlines():
        raise RuntimeError(f"{app.name} uses a signing identity. Rebuild with that identity on the server.")

def build_helpers(stage):
    changes = []
    for name, executable, script in requested_helpers():
        app = build / name
        candidate = stage / "build" / name
        binary = Path("build") / name / "Contents/MacOS" / executable
        if not (root / binary).is_file() or (root / binary).resolve() != root / binary:
            raise RuntimeError(f"Expected an installed, regular {name} executable before updating it.")
        check_helper(app)
        if script == "native/build.sh":
            # The reader build independently verifies the pinned source archive.
            cache = build / "realm-core-5.23.9.tar.gz"
            if cache.is_file() and not cache.is_symlink():
                candidate.parent.mkdir(exist_ok=True)
                shutil.copy2(cache, candidate.parent / cache.name)
            if (stage / "native/Reader.entitlements").read_bytes() != (root / "native/Reader.entitlements").read_bytes():
                raise RuntimeError("Reader entitlements changed. Review them on the server before replacing the helper.")
        subprocess.run(["/bin/bash", script], cwd=stage, check=True)
        check_helper(candidate)
        if (app / "Contents/Info.plist").read_bytes() != (candidate / "Contents/Info.plist").read_bytes():
            raise RuntimeError(f"{name} metadata changed. Review the new app on the server before installing it.")
        changes.append(binary)
    return changes

def verify_deployment(before, after):
    if set(before["tools"]) - set(after["tools"]):
        raise RuntimeError("The deployment lost previously installed MCP tools.")
    if not after["writeListMatches"]:
        raise RuntimeError("The server's reported writes differ from the tools available over MCP.")
    if before.get("readiness") not in (None, "disabled"):
        if after.get("readiness") in (None, "disabled", "unknown", "permission_required"):
            raise RuntimeError("Reeder control is no longer available. Check the installed helper and its permission.")
        if "control" in sys.argv[2:] and after.get("sidebar") not in ("available", "event_access_required"):
            raise RuntimeError("The updated Reeder helper did not answer its capability check.")
        if before.get("sidebar") == "available" and after.get("sidebar") != "available":
            raise RuntimeError("The updated helper lost its existing sidebar access.")

def deploy():
    with (build / "deploy.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError("Another Reeder MCP deployment is in progress.") from None
        with tempfile.TemporaryDirectory(prefix="deploy-", dir=build) as directory:
            work = Path(directory)
            stage = work / "source"
            stage.mkdir()
            changes = []
            with tarfile.open(fileobj=sys.stdin.buffer, mode="r|") as bundle:
                for item in bundle:
                    path = Path(item.name)
                    if path.is_absolute() or ".." in path.parts or not item.isfile():
                        raise RuntimeError("The deployment archive contains an invalid path.")
                    candidate = stage / path
                    candidate.parent.mkdir(parents=True, exist_ok=True)
                    with bundle.extractfile(item) as data, candidate.open("wb") as output:
                        shutil.copyfileobj(data, output)
                    candidate.chmod(item.mode & 0o755)
                    target = root / path
                    if target.resolve() != target or (target.exists() and not target.is_file()):
                        raise RuntimeError(f"Refusing to replace a non-regular deployment path: {path}")
                    if not target.exists() or candidate.read_bytes() != target.read_bytes() or (
                        candidate.stat().st_mode != target.stat().st_mode
                    ):
                        changes.append(path)

            if not changes and not requested_helpers():
                print("Remote source is already up to date.", flush=True)
                return
            print("Files to update:", *(str(path) for path in changes), sep="\n  ", flush=True)
            for name, _, _ in requested_helpers():
                print(f"Rebuild and verify {name}", flush=True)
            if sys.argv[1] != "apply":
                print("Preview only. Pass --apply to deploy.")
                return

            before = check_service()
            if before["busy"]:
                raise RuntimeError("A Reeder write is in progress. Wait for the active edit or batch to finish.")
            dependencies = any(path.name in {"package.json", "package-lock.json"} for path in changes)
            if dependencies:
                npm_env = {**os.environ, "PATH": str(node.parent) + ":/usr/bin:/bin:/usr/sbin:/sbin"}
                subprocess.run([node.parent / "npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"],
                               cwd=stage, env=npm_env, check=True)
            else:
                (stage / "node_modules").symlink_to(root / "node_modules", target_is_directory=True)
            subprocess.run([node, "--test", *sorted((stage / "test").glob("*.test.js"))], cwd=stage, check=True)
            changes.extend(build_helpers(stage))
            if check_service()["busy"]:
                raise RuntimeError("A Reeder write started during the build. No updates were installed.")

            backup = work / "previous"
            saved_modules = work / "node_modules"
            installed = []
            try:
                for path in changes:
                    target = root / path
                    if target.exists():
                        previous = backup / path
                        previous.parent.mkdir(parents=True, exist_ok=True)
                        shutil.copy2(target, previous)
                    put(stage / path, target, work / "install")
                    installed.append(path)
                for name, _, _ in requested_helpers():
                    check_helper(build / name)
                if dependencies:
                    (root / "node_modules").rename(saved_modules)
                    (stage / "node_modules").rename(root / "node_modules")
                restart()
                after = check_service()
                verify_deployment(before, after)
            except BaseException:
                try:
                    for path in reversed(installed):
                        if (backup / path).exists():
                            put(backup / path, root / path, work / "install")
                        else:
                            (root / path).unlink()
                    if saved_modules.exists():
                        if (root / "node_modules").exists():
                            (root / "node_modules").rename(work / "failed-modules")
                        saved_modules.rename(root / "node_modules")
                    restart()
                    restored = check_service()
                    if set(before["tools"]) != set(restored["tools"]):
                        raise RuntimeError("Restored tool discovery differs from the original service.")
                    for name, _, _ in requested_helpers():
                        check_helper(build / name)
                except (OSError, RuntimeError, subprocess.SubprocessError) as error:
                    recovery = Path(tempfile.mkdtemp(prefix="recovery-", dir=build))
                    for path in (backup, saved_modules):
                        if path.exists():
                            path.rename(recovery / path.name)
                    raise RuntimeError(f"Rollback could not be verified. Recovery files are in build/{recovery.name}: {error}") from error
                print("Deployment failed. Previous source and service restored.", file=sys.stderr)
                raise
            print("Deployed. Authenticated snapshot and tool discovery passed.")
            if "control" not in sys.argv[2:] and any(path.parts[:2] == ("native", "control") for path in changes):
                print("Control source updated. Use --with-control to rebuild the installed helper.")
            if "reader" not in sys.argv[2:] and any(path.parent == Path("native") and path.suffix in {".h", ".mm"} for path in changes):
                print("Reader source updated. Use --with-reader to rebuild the installed helper.")

try:
    deploy()
except (OSError, RuntimeError, KeyError, subprocess.SubprocessError) as error:
    print(f"Reeder deploy: {error}", file=sys.stderr)
    sys.exit(1)
'''


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("host", help="SSH destination, such as user@your-mac")
    parser.add_argument("--apply", action="store_true", help="Test and install; by default only preview changes")
    parser.add_argument("--with-control", action="store_true", help="Also update an existing ad-hoc signed Reeder control helper")
    parser.add_argument("--with-reader", action="store_true", help="Also update an existing ad-hoc signed snapshot reader")
    args = parser.parse_args()
    root = Path(__file__).resolve().parent.parent
    names = subprocess.check_output(
        ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], cwd=root
    ).decode().split("\0")
    archive = io.BytesIO()
    with tarfile.open(fileobj=archive, mode="w") as output:
        for name in sorted(set(names) - {""}):
            path = root / name
            source_file = path.parent.is_relative_to(root) and (
                name in {"package.json", "package-lock.json", "README.md", "LICENSE"}
                or (Path(name).parts[0] in {"src", "native", "scripts", "test"}
                    and path.suffix in {".js", ".json", ".py", ".sh", ".swift", ".h", ".mm", ".plist", ".entitlements"})
            )
            if source_file and path.is_file() and path.resolve() == path:
                output.add(path, arcname=name, recursive=False)
    command = "/usr/bin/python3 -c " + shlex.quote(REMOTE) + (" apply" if args.apply else " preview")
    if args.with_control:
        command += " control"
    if args.with_reader:
        command += " reader"
    return subprocess.run(
        ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "--", args.host, command],
        input=archive.getvalue()
    ).returncode


if __name__ == "__main__":
    sys.exit(main())

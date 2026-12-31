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
  if (read.isError || read.structuredContent?.snapshot?.stale !== false) {
    error = 'The remote MCP could not provide a fresh local snapshot.';
  } else if (tools.some(tool => tool.name === 'get_status')) {
    const status = await client.callTool({ name: 'get_status', arguments: {} });
    const value = status.structuredContent;
    if (status.isError || value?.snapshot?.state !== 'available' || !value.reeder || !value.tunnel) {
      error = 'The remote MCP status check did not report an available local snapshot.';
    }
  }
  console.log(JSON.stringify(error ? { error } : tools.map(tool => tool.name).sort()));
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
                        if isinstance(reported, dict):
                            raise RuntimeError(reported["error"])
                        return set(reported)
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

            if not changes:
                print("Remote source is already up to date.", flush=True)
                return
            print("Files to update:", *(str(path) for path in changes), sep="\n  ", flush=True)
            if sys.argv[1] != "apply":
                print("Preview only. Pass --apply to deploy.")
                return

            before = check_service()
            dependencies = any(path.name in {"package.json", "package-lock.json"} for path in changes)
            if dependencies:
                npm_env = {**os.environ, "PATH": str(node.parent) + ":/usr/bin:/bin:/usr/sbin:/sbin"}
                subprocess.run([node.parent / "npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"],
                               cwd=stage, env=npm_env, check=True)
            else:
                (stage / "node_modules").symlink_to(root / "node_modules", target_is_directory=True)
            subprocess.run([node, "--test", *sorted((stage / "test").glob("*.test.js"))], cwd=stage, check=True)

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
                if dependencies:
                    (root / "node_modules").rename(saved_modules)
                    (stage / "node_modules").rename(root / "node_modules")
                restart()
                after = check_service()
                article_writes = {"set_article_read", "set_article_starred", "set_article_read_later"}
                if (before & article_writes) != (after & article_writes):
                    raise RuntimeError("The deployment changed availability of the configured article write tools.")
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
                    check_service()
                except (OSError, RuntimeError, subprocess.SubprocessError) as error:
                    recovery = Path(tempfile.mkdtemp(prefix="recovery-", dir=build))
                    for path in (backup, saved_modules):
                        if path.exists():
                            path.rename(recovery / path.name)
                    raise RuntimeError(f"Rollback could not be verified. Recovery files are in build/{recovery.name}: {error}") from error
                print("Deployment failed. Previous source and service restored.", file=sys.stderr)
                raise
            print("Deployed. Authenticated snapshot and tool discovery passed.")
            if any(path.parts[0] == "native" for path in changes):
                print("Native source was copied. Rebuild the affected helper separately when ready.")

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
    return subprocess.run(
        ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "--", args.host, command],
        input=archive.getvalue()
    ).returncode


if __name__ == "__main__":
    sys.exit(main())

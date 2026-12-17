# Reeder Classic MCP

Ask ChatGPT about the feeds and articles already in **Reeder Classic** on your Mac. You can find unread stories, look through starred articles, search saved text, or count articles by their current read status.

Reeder keeps syncing on its usual schedule. This project reads a local copy of its database and leaves your subscriptions, reading state, and app settings alone.

## Before you start

- **Reeder Classic for Mac.** This has been tested with Reeder Classic 5.6 on Apple silicon. It needs the Classic app's Realm v9 database, with a library already set up. The newer app named Reeder uses a different data store.
- **Xcode.** Install it from the Mac App Store and open it once to finish setup.
- **Homebrew.** Follow the instructions on [brew.sh](https://brew.sh/) if you don't already have it. Open the **Terminal** app and run this to install Node.js and the official tunnel client:

  ```sh
  brew install node openai/tools/tunnel-client
  ```

- **ChatGPT and OpenAI Platform access.** Your ChatGPT workspace must allow custom MCP plugins. On Platform you need permission to create a Secure MCP Tunnel and use it. [OpenAI tunnel setup and permissions](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)

## Set up Reeder Classic MCP

### 1. Download the project and give it read access

On this GitHub page, click **Code → Download ZIP** and unzip it. Move the folder somewhere you plan to keep it, such as **Documents**. In Terminal, type `cd` followed by a space, drag the unzipped folder into Terminal, and press **Return**. Run:

```sh
./scripts/setup.sh
```

The first build can take a minute. When **Reeder Snapshot Reader** opens a folder picker:

1. Press **Command–Shift–G** and paste this path:

   ```text
   ~/Library/Containers/com.reederapp.5.macOS/Data/Library/
   ```

2. Select the **Application Support** folder, then click **Save Read-Only Grant**. The picker selects folders, so the database file itself is greyed out.

The reader opens only `default.realm`. Selecting its folder lets the permission survive when Reeder replaces the database. The picker is only needed during setup or if macOS asks you to renew access.

### 2. Create a private tunnel and a key

1. In [OpenAI Platform → Tunnels](https://platform.openai.com/settings/organization/tunnels), click **Create tunnel**. Name it **Reeder Classic** and associate it with the organization or ChatGPT workspace where you want to use it. Copy the full tunnel ID.
2. In [OpenAI Platform → API keys](https://platform.openai.com/settings/organization/api-keys), click **Create new secret key**. Select **Restricted**, enable **Read** and **Use** under **Tunnels**, and leave other API permissions off. Choose an expiration and save the key somewhere safe long enough to paste it in the next step.
3. Back in the same Terminal window, run:

   ```sh
   ./scripts/reeder-tunnel.sh configure
   ```

   Paste the tunnel ID when prompted, then paste the secret key and press **Return**. The key won't be shown as you type or paste it. The script saves it in macOS Keychain. Keep the secret out of chats, issues, and repository files.

### 3. Turn on automatic startup

Run these in the same Terminal window:

```sh
python3 scripts/launch-agents.py install
tunnel-client health --port 38472 --require-control-plane-poll
```

Wait for **Result: OK**. The first tunnel poll may take around 30 seconds. If the check runs too soon, run the second command again.

The install starts the reader server and tunnel in the background and starts them again at login. If Reeder Classic is closed at login, macOS opens it hidden. You can close Terminal after setup.

### 4. Connect in ChatGPT

1. Open [ChatGPT → Plugins](https://chatgpt.com/plugins) in the workspace you selected above. Click **Add → Add custom MCP server**.
2. Enter **Reeder Classic** for the name, select **Tunnel** under **Connection**, and choose your tunnel or paste its ID.
3. Under **Authentication**, select **No authentication**. The private tunnel controls workspace access, and the local server still checks a separate credential that the setup generates and stores in Keychain.
4. Review the warning and click **Create as a plugin**. If ChatGPT shows **Connect**, click it and complete the connection. In the plugin's settings, **Refresh tools** should report **Tools refreshed**.

Try: *“Using Reeder Classic, show me five recent unread articles with links.”* Or ask: *“Search my starred articles for product discovery.”*

## Troubleshooting and maintenance

| What you see | What to do |
| --- | --- |
| ChatGPT can't reach Reeder | Check that your Mac is awake and you're logged in. In Terminal, run `tunnel-client health --port 38472 --require-control-plane-poll`. |
| The tunnel is healthy, but ChatGPT can't find it | Check that the tunnel is associated with the same ChatGPT workspace and that your account has **Tunnels Read** and **Tunnels Use**. |
| The reader reports that its grant is missing or stale | Open **build → Reeder Snapshot Reader.app** in the project folder and select **Application Support** again. |
| The reader reports an unsupported database | Check that you're using **Reeder Classic**. This reader supports Realm file format v9 and Reeder application schema v1. |
| The answer says its snapshot is stale | Reeder may be updating its database or the folder permission may need attention. Wait briefly and try again. The result includes the last successful capture time. |
| The runtime key expired or was revoked | Create a replacement with the same Tunnels permissions, then run the two commands below. The plugin and tunnel ID stay the same. |

```sh
./scripts/reeder-tunnel.sh save-runtime-key
python3 scripts/launch-agents.py restart
```

To check the startup services, run `python3 scripts/launch-agents.py status`. Logs are in `~/Library/Logs/ReederMCP/`. To stop automatic startup, run `python3 scripts/launch-agents.py uninstall` **before** moving or deleting the project folder. For a full uninstall, also disconnect the ChatGPT plugin and remove any Reeder tunnel and Keychain entries you no longer use.

When updating the project, stop the services first. After updating, rerun `./scripts/setup.sh` and `python3 scripts/launch-agents.py install`. If an update changed the native reader, run `npm run build:native` before reopening the reader to renew its grant.

## What it can read

The server provides eight read-only tools for account totals, subscriptions and folders, unread and starred articles, article lookup, search, and reading statistics. Lists return excerpts. Full locally stored text is returned as plain text only when requested. Publication-date filters apply to the dates on the articles. Reeder's current read status for retained items doesn't say when you read them.

The server runs on your Mac. When you ask ChatGPT to use the plugin, the results of the requested tool calls travel through the Secure MCP Tunnel to ChatGPT. The tunnel doesn't expose your Mac's server as a public inbound URL. Article content is treated as untrusted data. The project doesn't fetch articles from their original websites.

## For developers

Run `npm test` for synthetic fixtures and a loopback Streamable HTTP client test. Alternatively, run `./scripts/reeder-tunnel.sh serve` without installing the startup services. The local endpoint is `http://127.0.0.1:38471/mcp`. A local client needs the bearer from `./build/reeder-credentials local`. Avoid pasting that bearer anywhere outside your local client.

The sandboxed Swift helper uses an APFS clone and a read-only Realm Core v5.23.9 reader. The Node.js server validates each capture, caches it briefly, and keeps the last good snapshot when a refresh fails. The native build pins the older Realm Core release for v9 compatibility. Xcode may report deprecation warnings from that upstream dependency. See [Realm Core](https://github.com/realm/realm-core/tree/v5.23.9) and the [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk).

This is an independent project.

## License

[MIT](LICENSE).

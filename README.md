# Reeder Classic MCP

Ask ChatGPT about the feeds and articles already in **Reeder Classic** on your Mac. You can find unread stories, look through starred articles, search saved text, or count articles by their current read status.

Reeder keeps syncing on its usual schedule. The default setup reads a local copy of its database. Optional article-management tools ask Reeder itself to apply changes using its native controls.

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

## Optional article management

The management tools set read or unread status, star or unstar articles, and add or remove Read Later items. They are disabled until you opt in. An explicit edit or sync request can start Reeder if it was quit and bring it to the foreground. Reading and searching still work in the background.

1. Run `./native/control/build.sh` and open **build → Reeder MCP Control.app**.
2. In macOS **System Settings → Privacy & Security → System & App Protection Override**, add **Reeder MCP Control** and allow it to control **Reeder**. This is one Reeder-specific app-control grant for the editing helper. The reader's separate folder grant remains in use.
3. Run `python3 scripts/launch-agents.py enable-management` and click **Refresh tools** in the ChatGPT plugin's settings. Run `python3 scripts/launch-agents.py disable-management` to return to the read-only tools.

The control helper opens the requested article by its Reeder ID and verifies its URL using Reeder's Copy Link command. It restores the clipboard after comparing the URL locally. For read or unread changes to a shared URL, it first verifies a different, already-read article in the account so a stale selection cannot pass the URL check. Star and Read Later changes require a distinct URL within the relevant collection. If opening an article marks it read during one of those changes, the helper restores the original read status. The MCP checks the requested state, existing tag associations and related article states against a fresh snapshot. If an action returns **unverified**, check the result before retrying. Read Later removal targets the saved item. A confirmed save includes `savedArticleId` when there is one matching saved copy.

## Organise the library

Ask “Show me my saved articles and their tags” to use `get_read_later_articles`. It lists the actual saved copies with their Reeder IDs and tag IDs. Use `list_tags` for names and counts, or `get_articles_by_tag` to see the articles in one tag.

Use `preview_library_edit` to check an assignment of tags, a tag creation, rename, merge or deletion, a folder creation, rename or empty-folder removal, or a subscription addition, removal or move. The preview checks the current snapshot, including tag membership, duplicate names and URLs, account boundaries, and whether a folder is empty. You can preview tags on a Feeds article or on a Read Later item. For Read Later tags, an original article ID can identify a single saved copy in the chosen account.

With management enabled on Reeder Classic 5.6 build 5060003, ask “Subscribe to this RSS feed in Reeder” with a direct HTTPS RSS or Atom URL. The `add_feed` tool adds it at the top level of the built-in Feeds account and verifies the result in a fresh snapshot. Use the website subscription preview to find the direct URL when starting from a website. The helper checks the built-in account, the exact search input, and the single-result dialog layout before pressing Subscribe. Unsubscribe, folder changes, feed moves, and tag changes are available as previews.

Ask “What would I lose if I unsubscribed from this feed?” to see its current folders, retained and unread article counts, and a sample of starred or saved items. The preview matches saved copies by article URL. Reeder's retention after an unsubscribe is unknown. Subscription lists and OPML exports use Reeder's active feed list.

Ask “Find the RSS feed for this website and show where it would go” to use `preview_website_subscription`. Give it a public HTTPS website or a direct feed URL. It checks up to five advertised feeds against the chosen account and folder and shows subscriptions that already exist. If several new feeds are available, choose the one you want.

Ask “Preview moving these feeds to a new folder and removing the duplicate” to use `preview_subscription_cleanup`. It simulates up to 40 ordered edits in one account, skips rejected steps, and shows the resulting folder layout. A move can reference a folder created earlier in the preview. For a duplicate removal, specify the subscription to keep so the preview can check both URLs and protect the keeper from later steps.

Use `preview_opml_import` to check feeds and folder destinations before importing an OPML file. The preview identifies existing folder IDs and flags repeated URLs, similar folder names, and nested folder paths that still need verification in Reeder.

A new subscription preview can include a single-feed OPML document. The document includes the selected folder when its name uniquely identifies it in the account. Import it through the `Import from OPML` button in Reeder’s Subscribe panel.

Preview a list of edits with `batch_article_edits`. Set `dryRun` to false to apply it, then use `get_article_batch` to check each outcome. Supply a `requestId` and reuse it with the same edits if the apply request times out. This retrieves the original batch. The server runs edits in order, verifies each against a fresh snapshot, and stops the batch if an outcome is unverified. Results survive server restarts. An interrupted edit is marked `unverified`, and subsequent edits are marked `not_started`. Verified read and star edits can return an undo input with an expected state so a later change is protected. The helper can confirm Read Later removal in the mapped Reeder Classic 5.6 dialog. Other layouts may still require native confirmation.

Use `request_feed_refresh` for an explicit Reeder sync request. The response confirms that Reeder accepted the native command. Use `refresh_snapshot` to capture local data without opening or syncing Reeder.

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

Read-only tools cover account totals, subscriptions and folders, unread and starred articles, article lookup, search, reading statistics, and service status. Lists return excerpts. Full locally stored text is returned as plain text only when requested. Publication-date filters apply to the dates on the articles. Reeder's current read status for retained items doesn't say when you read them.

Use `get_status` to check tunnel readiness, Reeder's process, the local snapshot, and which write tools the server advertises. When writes are enabled, it also reports if the Mac is locked, Reeder is quit or hidden, control permission is missing, or Reeder has a closed window, multiple windows, or a blocking dialog. This check does not activate Reeder. The capture time records the last verified local snapshot. Feed refresh and iCloud sync are reported as unknown because the snapshot doesn't verify when either last succeeded. If the tunnel cannot deliver the status call, check its local health command on the Mac that runs it.

Use `list_tags` and `get_articles_by_tag` to look through Reeder tags. `get_feed_health` reports locally retained dates and duplicate URLs within an account. `check_feed_url` checks a public HTTPS feed endpoint on request. Export an account with `export_opml` or check a proposed import with `preview_opml_import`.

Article lists include `firstObservedAt` and support discovery date filters from the time MCP tracking starts. `get_article_history` lists observed state changes, and `search_article_archive` finds titles and excerpts even after Reeder stops retaining an article. Event times are observations, and changes are attributed to the MCP only after a verified action. Follow article cursors within five minutes. The server keeps up to three paged snapshots so changes between pages do not reshuffle the results.

The server runs on your Mac. When you ask ChatGPT to use the plugin, the results of the requested tool calls travel through the Secure MCP Tunnel to ChatGPT. The tunnel doesn't expose your Mac's server as a public inbound URL. Article content is treated as untrusted data. The explicit full-text, feed-check and website subscription preview tools can contact public HTTPS sites. Full-text retrieval uses Reeder's full text when present, reports recognized access restrictions, and caches public text locally for up to seven days. History and cached text are stored in the MCP's private application support folder.

## For developers

### Deploy to an existing Mac over SSH

From your development checkout, preview the changes first, then apply them. Use the SSH destination for the Mac that already runs the Reeder MCP login services.

```sh
python3 scripts/deploy-to-mac.py user@server-mac
python3 scripts/deploy-to-mac.py user@server-mac --apply
```

The script finds the active deployment from its login service, copies project source and tests, runs the tests on that Mac, and restarts the MCP server. It checks that the server returns a fresh local snapshot after restart and attempts to restore the previous deployment if the check fails. Keep host-specific configuration on the server. The script leaves native binaries, Keychain credentials, folder grants, and the tunnel service in place. When native code changes, rebuild the affected helper on the server with its existing build command and verify its permissions and a live snapshot afterward.

Run `npm test` for synthetic fixtures and a loopback Streamable HTTP client test. Alternatively, run `./scripts/reeder-tunnel.sh serve` without installing the startup services. The local endpoint is `http://127.0.0.1:38471/mcp`. A local client needs the bearer from `./build/reeder-credentials local`. Avoid pasting that bearer anywhere outside your local client.

The sandboxed Swift helper uses an APFS clone and a read-only Realm Core v5.23.9 reader. The Node.js server validates each capture, caches it briefly, and keeps the last good snapshot when a refresh fails. The native build pins the older Realm Core release for v9 compatibility. Xcode may report deprecation warnings from that upstream dependency. See [Realm Core](https://github.com/realm/realm-core/tree/v5.23.9) and the [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk).

This is an independent project.

## License

[MIT](LICENSE).

# Reeder Classic MCP

Ask ChatGPT about the feeds and articles already in **Reeder Classic** on your Mac. You can find unread stories, look through starred articles, search saved text, or count articles by their current read status.

Reeder keeps syncing on its usual schedule. The default setup reads a local copy of its database. Turn on optional editing to mark stories as read, star them, save them for later, manage tags and subscribe to feeds. Reeder applies every change through its own controls.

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

## Turn on editing (optional)

Skip this section if you only want ChatGPT to read your library. Queries stay in the background, including when the display is asleep. An edit or explicit sync request can wake the display, start Reeder and bring its window to the front on the Mac running the server. Screen Sharing is optional. If macOS still requires a login after the wake request, the helper stops. It never enters a password or changes lock settings.

1. In the project folder, run `./native/control/build.sh`. Open **build → Reeder MCP Control.app** in Finder.
2. Allow **Reeder MCP Control** to control **Reeder**. On macOS 27.3, find the helper in **System Settings → Privacy & Security → System & App Protection Override**. The separate folder permission from step 1 stays in place. No Full Disk Access or Screen Recording is needed.
3. Run `python3 scripts/launch-agents.py enable-management`. In the Reeder Classic plugin's settings in ChatGPT, click **Refresh tools**.
4. Ask *“Check Reeder's status and tell me which edits are available.”* If you later want to switch off editing, run `python3 scripts/launch-agents.py disable-management` and refresh the plugin's tools again.

You don't need to select an article, feed or folder in Reeder first. Once configured, the server starts at login. ChatGPT can still ask for confirmation under your workspace's permission settings.

### Things to try

| Ask ChatGPT | What happens |
| --- | --- |
| *Refresh Reeder and tell me which feeds have errors.* | Reeder receives one sync request. The server checks whether the account times advanced and reports feed errors recorded by Reeder. |
| *Mark these stories read and leave my starred stories alone.* | The server can preview up to 40 article edits, apply them in order and verify each result. |
| *Star this story and save it for later.* | Reeder saves a separate Read Later copy. The helper checks the original reading state and restores it if navigation changed it. |
| *Tag these saved articles Research.* | The first article creates the tag. ChatGPT can add or remove several tags at once. Feeds and Read Later have separate tag lists. |
| *Merge Research into Notes.* | Reeder transfers the articles to Notes. Removing the last article from a tag hides the tag and keeps the article. |
| *Subscribe to this website in a new Design folder.* | The helper checks for one verified public HTTPS feed. If the site offers several, review the choices. A direct RSS or Atom URL also works. |
| *Preview this OPML file, then import the new feeds.* | The server can add feeds to top level or one level of folders. It skips existing feeds without moving them. |
| *What would I lose by unsubscribing?* | A preview lists affected folders and counts retained, unread, starred and saved items. Reeder can discard articles when you unsubscribe. |
| *Which feeds do I star most often?* | ChatGPT can compare retained articles by feed, with separate counts for unread, starred, tagged and saved items. |
| *When did my reading list change last week?* | The server groups observed changes by weekday and hour. Ask for your time zone if you prefer local time to UTC. |

### Existing subscriptions and folders

Adding a new subscription to a new or existing folder works with the Reeder-only grant. Reeder creates a folder with its first subscription and may hide it when the last feed leaves. The built-in Feeds account exposes one level of folders.

Moving or renaming a feed, unsubscribing, and renaming or deleting a folder all use Reeder's sidebar menu. This includes creating a folder by moving an existing subscription. The helper can return to the sidebar from an open article. It checks the visible rows before trying to open a menu.

**These edits are preview-only when Reeder status shows `event_access_required`.** On the Mac tested with the Reeder-only permission, macOS did not deliver the right-click that opens the menu. The editor and confirmation steps worked with the menu open. Automatic menu opening still needs end-to-end verification.

Ask ChatGPT to preview a change to see what would happen. For an enabled action that cannot proceed, `preview_library_edit` returns `writeAvailable: false` and explains the specific problem in `writeUnavailableReason`. A missing permission and two subscriptions with the same website require different fixes. A preview never opens a menu or changes your library.

An unsubscribe requires a confirmed feed ID and URL. The helper also checks the website shown by Reeder. It stops if multiple subscriptions can match. Folder deletion requires explicit confirmation that the feeds should stay subscribed. The helper accepts only Reeder's confirmation that the feeds will be kept.

### What to do when an edit stops

The server checks a fresh snapshot before and after each edit. **Verified** means the result matched. **Already set** means Reeder had the requested state. **Unverified** means the edit may have happened. Ask ChatGPT to check the latest state before requesting another change. A batch stops at the first uncertain result. A multi-article tag edit can finish partway through, so check both tags before resuming.

For an article edit, the helper opens the exact Reeder article ID and checks its link with Reeder's Copy Link command. It restores the clipboard after comparing the URL locally. For a read change on a shared URL, it first verifies a different already-read article so a stale selection cannot pass. Star, Read Later and tag changes need a unique URL in the selected collection. The mapped controls are for the English interface of Reeder Classic 5.6, build 5060003. The helper stops if the expected controls or target are missing.

## Troubleshooting and maintenance

| What you see | What to do |
| --- | --- |
| ChatGPT can't reach Reeder | Check that your Mac is awake and you're logged in. In Terminal, run `tunnel-client health --port 38472 --require-control-plane-poll`. |
| The tunnel is healthy, but ChatGPT can't find it | Check that the tunnel is associated with the same ChatGPT workspace and that your account has **Tunnels Read** and **Tunnels Use**. |
| The reader reports that its grant is missing or stale | Open **build → Reeder Snapshot Reader.app** in the project folder and select **Application Support** again. |
| The reader reports an unsupported database | Check that you're using **Reeder Classic**. This reader supports Realm file format v9 and Reeder application schema v1. |
| The answer says its snapshot is stale | Reeder may be updating its database or the folder permission may need attention. Wait briefly and try again. The result includes the last successful capture time. |
| A tool is missing in ChatGPT | Open the installed plugin's settings, click **Refresh tools** and check in a new chat. Compare the list with Reeder's status. |
| Status says the Mac is locked | Status checks leave the display asleep. An explicit edit requests a wake once. If macOS still reports a lock, unlock the desktop on the server. Reading and search still work in the background. |
| Reeder has an open dialog | Check the desktop on the Mac running Reeder. The helper leaves unrelated dialogs alone. |
| The runtime key expired or was revoked | Create a replacement with the same Tunnels permissions, then run the two commands below. The plugin and tunnel ID stay the same. |

```sh
./scripts/reeder-tunnel.sh save-runtime-key
python3 scripts/launch-agents.py restart
```

To check the startup services, run `python3 scripts/launch-agents.py status`. Logs are in `~/Library/Logs/ReederMCP/`. To stop automatic startup, run `python3 scripts/launch-agents.py uninstall` **before** moving or deleting the project folder. For a full uninstall, also disconnect the ChatGPT plugin and remove any Reeder tunnel and Keychain entries you no longer use.

When updating the project, stop the services first. After updating, rerun `./scripts/setup.sh` and `python3 scripts/launch-agents.py install`. If an update changed the native reader, run `npm run build:native` before reopening the reader to renew its grant.

## What it can read

Read-only tools cover account totals, subscriptions and folders, unread and starred articles, article lookup, search, reading statistics, and service status. Lists return excerpts. Full locally stored text is returned as plain text only when requested. Publication-date filters apply to the dates on the articles. Reeder's current read status for retained items doesn't say when you read them.

Use `get_status` to check tunnel readiness, Reeder's process, the local snapshot, and which write tools the server advertises. When writes are enabled, it also reports if the Mac is locked, Reeder is closed or hidden, control permission is missing, or a window or dialog is blocking an edit. This check leaves Reeder in the background. If the tunnel cannot deliver the status call, check its local health command on the Mac that runs it.

### How fresh is the library?

- **Snapshot time** tells you when the server last read a validated copy on the Mac. Ask it to run `refresh_snapshot` to reread the library in the background.
- **Account sync time** comes from Reeder. An explicit `request_feed_refresh` sends one sync request, then briefly checks whether those times advanced. When an account takes longer, `get_status` shows later changes under `reeder.feedRefresh.sinceRequest` until the server restarts or another refresh is requested. Set `waitForAccountSync` to false to skip the timestamp comparison.
- **Feed errors** come from Reeder's active subscriptions. Use `get_feed_health` to see which feeds have a recorded error, dates for retained articles and duplicate subscription URLs. An account timestamp can advance even when one feed fails. The last successful refresh time for each feed and the last successful iCloud sync remain unknown.

### Library, history and privacy

Use `get_reading_patterns` for observed changes and `get_feed_engagement` for current reading, star, tag and save rates. Use `list_tags` and `get_articles_by_tag` to look through Reeder tags. `check_feed_url` checks a public HTTPS feed endpoint on request. Export an account with `export_opml` or check a proposed import with `preview_opml_import`.

Article lists include `firstObservedAt` and support discovery date filters from the time MCP tracking starts. `get_article_history` lists observed state changes, and `search_article_archive` finds titles and excerpts even after Reeder stops retaining an article. Event times are observations, and changes are attributed to the MCP only after a verified action. Follow article cursors within five minutes. The server keeps up to three paged snapshots so changes between pages do not reshuffle the results.

The server runs on your Mac. When you ask ChatGPT to use the plugin, the results of the requested tool calls travel through the Secure MCP Tunnel to ChatGPT. The tunnel doesn't expose your Mac's server as a public inbound URL. Article content is treated as untrusted data. Full-text retrieval, feed checks, website discovery, subscriptions and OPML imports can contact public HTTPS sites. Full-text retrieval uses Reeder's full text when present, reports recognized access restrictions, and caches public text locally for up to seven days. History and cached text are stored in the MCP's private application support folder.

## For developers

### Verified writes and batches

- `preview_library_edit` resolves IDs and checks account and folder choices. `preview_website_subscription` checks up to five advertised feeds. `subscribe_website` chooses a feed only when all candidates resolve to one verified URL. Use `add_feed` for a specific feed and `create_folder` with a first feed URL or feed ID.
- `preview_subscription_cleanup` simulates up to 40 ordered changes, including moving feeds into a folder created earlier in the preview. Use the returned impact information before calling `remove_feed` with `confirm: true` and `confirmUrl`.
- `batch_article_edits` previews by default. Set `dryRun` to false to apply. Supply a stable `requestId` for retries. Read and star results can include undo inputs that protect against a later change.
- `import_opml` requires a `requestId`. Grouped tag tools (`rename_tag`, `merge_tags`, `delete_tag`) accept one to run in the background. Poll `get_reeder_batch` with the returned batch ID. `get_article_batch` also works for article batches. Reusing the same request ID and edits retrieves the original results after a timeout or restart. Interrupted edits are marked `unverified`, and subsequent edits are marked `not_started`.
- A successful Read Later save returns `savedArticleId` for one unique copy. A rename can produce a new tag or folder ID. Use `resultingTagId` or `resultingFolderId` in later requests.
- An uncertain result includes a `reason` when comparison failed, the final snapshot was stale or unavailable, or the observed state differed. The server never replays an uncertain edit. It can restore an incidental read change only on the same verified article. A failed final capture prevents recovery from an older snapshot.

### Deploy to an existing Mac over SSH

From your development checkout, preview the changes first, then apply them. Use the SSH destination for the Mac that already runs the Reeder MCP login services.

```sh
python3 scripts/deploy-to-mac.py user@server-mac
python3 scripts/deploy-to-mac.py user@server-mac --apply
```

The script finds the active deployment from its login service, copies project source and tests, runs the tests on that Mac, and restarts the MCP server. It checks that the server returns a fresh local snapshot after restart and attempts to restore the previous deployment if the check fails. Keep host-specific configuration on the server. The default copies source only. Add `--with-control` or `--with-reader` to both commands to rebuild the corresponding installed helper on the server. You can combine them. These flags support the default ad-hoc signatures and unchanged app metadata. If you use your own signing identity, rebuild with that identity on the server. The deployer checks signatures, tool availability and access, and keeps the Keychain credentials, folder grant and tunnel service in place. Refresh the ChatGPT plugin's tools after changing its tool list.

Run `npm test` for synthetic fixtures and a loopback Streamable HTTP client test. Alternatively, run `./scripts/reeder-tunnel.sh serve` without installing the startup services. The local endpoint is `http://127.0.0.1:38471/mcp`. A local client needs the bearer from `./build/reeder-credentials local`. Avoid pasting that bearer anywhere outside your local client.

The sandboxed Swift helper uses an APFS clone and a read-only Realm Core v5.23.9 reader. The Node.js server validates each capture, caches it briefly, and keeps the last good snapshot when a refresh fails. The native build pins the older Realm Core release for v9 compatibility. Xcode may report deprecation warnings from that upstream dependency. See [Realm Core](https://github.com/realm/realm-core/tree/v5.23.9) and the [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk).

This is an independent project.

## License

[MIT](LICENSE).

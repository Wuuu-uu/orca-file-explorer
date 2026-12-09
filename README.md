English | [简体中文](./README_zh.md)

# File Explorer

Browse local folders and SSH hosts in the Orca sidebar. Double-click a file to open it in an Orca tab. Press Space to preview it without leaving the tree.

![Local folders and an SSH host in one file tree beside train.py](./assets/cover.png)

## Install

Requires Orca **1.4.291 or later**. After the marketplace release, open Orca’s community plugin directory, search for **File Explorer** by **Wuuu-uu**, and review the requested access before installing.

To install from the published GitHub repository with the Orca CLI, run the command below. Orca displays the requested access and a confirmation command specific to that revision.

```sh
orca plugin install Wuuu-uu/orca-file-explorer
```

For remote folders, set up a host in Orca with an SSH alias that works without a password prompt. The client uses your system OpenSSH configuration. The remote host needs a Unix-like environment with `python3`.

## Browse and preview

- Use **Add local folder** to choose a folder. Open **Import an Orca project** to select an existing workspace or enter a path such as `~/Documents`. For an SSH path, choose the host first.
- Expand folders on demand. The toolbar refreshes the tree, toggles dotfiles, and collapses folders. Filename search covers mounted **local** folders.
- Right-click a local item to create, rename, reveal, copy a link, or move it to the trash. Confirm deletion in the same menu. Removing a mounted folder from the list keeps the files on disk.
- Open code, Markdown, HTML, JSON/JSONL, logs, or CSV/TSV in the panel. JSON and tables have a raw view. Table previews preserve quoted fields and newlines, align numeric columns on the right, and display a header and up to 499 data rows. The summary counts data rows. Text previews show up to 256 KiB.
- The tree uses the installed Material Icons theme when available and includes simple file and folder icons. On macOS, Space opens Quick Look, including for remote files up to 25 MiB. On Windows and Linux, Space opens the panel preview.

![Dark theme with train.py selected on gpu-cluster and open beside the file tree](./assets/screenshot-dark.png)

![Light theme with a Markdown README beside a 24-row CSV preview](./assets/screenshot-light.png)

| Shortcut | Action |
| --- | --- |
| ↑ / ↓ | Select the previous or next item |
| → / ← | Expand or enter a folder / collapse or select its parent |
| Enter or double-click | Open a file in an Orca tab |
| Space | Preview the selected file |
| F2 | Rename a local item |
| / or Cmd/Ctrl+F | Focus filename search |
| Esc | Close the current preview or menu, or clear a tree search |
| Cmd+S / Ctrl+S | Save from the editor and sync eligible remote text |

## Remote editing

Opening a regular remote file up to **15 MiB** downloads a local copy into one hidden Orca workspace. Subsequent opens check the remote version and local contents before reusing the copy. You can read images, PDFs, and Office documents using the corresponding Orca viewers.

To write back UTF-8 text, explicitly save in the editor. The saved contents can be up to **4 MiB**. Over the SSH connection, the plugin checks the current remote file’s SHA-256 digest against the version you opened. If it matches, the plugin writes a temporary file in the same directory, preserves permission bits, and atomically replaces the original. A **Saved to remote host** notification confirms that the server acknowledged the write. Autosave updates only the local copy.

If the connection is warming up, wait a few seconds and save again. If the file changed elsewhere or the server’s reply timed out, copy your edits before reopening the file from the explorer to compare the remote contents.

On macOS and Linux, copies live in `~/.cache/orca-file-explorer/remote-shadow/`. The sync index is `remote-shadow-index.json` alongside that folder. Windows uses the `orca-file-explorer` folder under `%LOCALAPPDATA%`. When the copies exceed 100 MiB, shutdown cleanup removes copies older than seven days that still match their saved baseline. Quick Look uses a separate temporary folder.

## Permissions and privacy

The plugin runs a trusted Node.js worker under your operating-system account. It uses the local filesystem, system utilities, and SSH. It has no telemetry or external web service. Network activity for remote browsing and saving goes to the SSH hosts configured in Orca. Previews and icons do not need a CDN. Clicking an external Markdown link asks Orca to open it in your browser.

| Orca permission or hook | How File Explorer uses it |
| --- | --- |
| `workspace:read` | List workspaces and projects for import and determine which workspace owns a file. |
| `workspace:write` | Open workspaces and editor tabs, register and hide folder workspaces when needed, and return to the previous Orca view. |
| `storage:own` | Save the plugin’s mounted folders, their order and pins, and expanded tree items. |
| `settings:own` | Read the five plugin settings, receive changes, and persist changes made from the panel. |
| `notifications:show` | Show the result of a remote save, including conflicts and reconnect instructions. |
| `editor.save.before` | Check explicit saves of files inside this plugin’s shadow workspace. Other files pass immediately, with no file reads, network requests, or changes to their save. |

## Settings

Changes take effect while the panel is open.

| Setting | Default | Effect |
| --- | --- | --- |
| `language` | `auto` | Follow the system language, or choose English (`en`) or Simplified Chinese (`zh-CN`). Chinese system locales use Simplified Chinese. Other locales use English. |
| `showHiddenFiles` | `false` | Show names beginning with a dot. Exclusions still apply. |
| `excludePatterns` | `.git,node_modules,__pycache__,.DS_Store,.venv,dist,build,.next,.cache` | Hide comma-separated names or patterns. Use `*` for any number of characters and `?` for one. |
| `iconThemePlugin` | `auto` | Discover installed icon themes, preferring `stablyai.orca-material-icons`, or specify a plugin directory name or absolute path. |
| `autoBridgeLocalFolders` | `true` | Register an unlisted local folder as a hidden workspace when opening its files. For a home directory or filesystem root, select a more specific subfolder. |

## Development

Orca loads the TypeScript source directly. From the repository root, run the following commands with Orca on your path. The test suite uses Node.js, Python 3, and Unix utilities such as `mkfifo`. On Linux, use `orca-ide` if that is the name of your Orca CLI.

```sh
orca plugin types . --json
orca plugin validate . --json
orca plugin check . --json
orca plugin test . --json
orca plugin release-entry . --json
```

The last command prints a catalog entry for the current Git commit. Tests cover file operations, SSH sessions, conflict-checked saves, previews, language changes, and JSON serialization for all 21 panel requests.

## License

File Explorer is distributed under the [MIT License](./LICENSE). The bundled CSV parser includes its [upstream license](./src/vendor/csv-parse/LICENSE).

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

- Click **+** and select **Choose a folder…**, an existing Orca workspace, or enter a path such as `~/Documents`. For an SSH path, choose the host first.
- Expand folders on demand. The toolbar refreshes the tree, toggles dotfiles, and collapses folders. Filename search covers mounted **local** folders.
- Right-click a local item to create, rename, reveal, copy a link, or move it to the trash. Confirm deletion in the same menu. Removing a mounted folder from the list keeps the files on disk.
- Open code, Markdown, HTML, JSON/JSONL, logs, or CSV/TSV in the panel. JSON and tables have a raw view. Table previews preserve quoted fields and newlines, align numeric columns on the right, and display a header and up to 499 data rows. The summary counts data rows in up to 2 MiB of source data. For larger files it shows a lower bound. Text previews show up to 256 KiB.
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

File Explorer opens local and SSH files in an existing Orca workspace when possible. For SSH files it resolves symbolic links first. If the real file lies outside the available workspaces, or the desktop cannot open it there, the plugin downloads a copy of a regular file up to **15 MiB** into a shared preview workspace. Reopening preserves an unsynced draft. A clean copy refreshes when the remote contents change. Images, PDFs, and Office documents open in their Orca viewers.

**Temporary workspaces.** Hidden local folder projects created by File Explorer become eligible for removal **15 minutes after you leave** by default. Returning resets the timer. If the plugin was asleep, it checks on wake. Cleanup removes the Orca registration and preserves files on disk. Unsynced remote drafts delay cleanup. Unhide the project, rename or pin its root workspace, add a comment or worktree, or open a terminal or agent in it to keep it permanently.

In Orca 1.4.301, repeating `orca repo add` on an already hidden folder leaves its metadata unchanged. To keep that project, unhide it in Orca’s hidden projects list or open a terminal there.

To sync a UTF-8 local preview copy, explicitly save it in the editor. The saved contents can be up to **4 MiB**. Over the SSH connection, the plugin checks the current remote file’s SHA-256 digest against the version you opened. If the displayed path still points to the same file, the digest matches, and the file has only one hard link, the plugin writes a temporary file in the same directory, preserves permission bits, and atomically replaces the original. A **Saved to remote host** notification confirms that the server acknowledged the write. Autosave updates only the local copy.

If the connection is warming up, wait a few seconds and save again. If the file changed elsewhere or the server’s reply timed out, use the panel preview to inspect the current remote contents alongside your local draft.

## Permissions and privacy

File Explorer runs a trusted Node.js worker under your operating-system account. It makes no external web requests and collects no telemetry or usage analytics. Clicking an external link in a Markdown preview hands it to your browser.

- **Local folders and icons.** The tree and previews read folders and files you browse. Create, rename, and trash actions change the local item you select. Icons come from the plugin or from an installed Orca icon theme on your machine.
- **SSH configuration.** The plugin reads explicit host aliases from `~/.ssh/config` to check configured names. It discovers the hosts and environments available in Orca through the `orca` command-line tool. The plugin does not read SSH private keys for authentication. System OpenSSH handles credentials and follows the host-key policy in your SSH configuration, including how it uses `~/.ssh/known_hosts`.
- **Remote file access.** Mounting or using a remote folder starts a system `ssh` connection to the configured host as needed. Remote `python3` runs a plain-text script. Its line-based JSON RPC protocol sends paths and contents over standard input and output, and matches each reply to its request by ID. No third-party service receives this data. [Remote script](./src/remote-ssh.ts)
- **Local copies and sync index.** The plugin reads and writes `~/.cache/orca-file-explorer/` on macOS and Linux, or `%LOCALAPPDATA%\orca-file-explorer\` on Windows (the system temporary directory if that variable is unset). The `remote-shadow/` subfolder holds editable copies. The adjacent `remote-shadow-index.json` records their host, paths, and saved versions. These persist across sessions. When copies exceed 100 MiB, shutdown cleanup removes unchanged copies last accessed at least seven days ago, until the total is within the limit or no eligible copies remain.
- **Quick Look and thumbnails.** On macOS, `qlmanage` opens Quick Look and generates PDF thumbnails, and `sips` resizes images. Remote Quick Look files go into a per-session `orca-file-explorer-ql-<id>/` folder in the system temporary directory. Only your account can access the cache directories (`0700`) and files (`0600`). The plugin closes the preview, waits for pending work, and removes this folder on shutdown. Thumbnail processing also uses temporary files and removes them after conversion. Windows and Linux can use installed `magick` or `ffmpeg`, and Linux can also use `convert`.
- **Orca workspaces.** The `orca` command-line tool discovers projects and workspaces, including those in connected Orca environments, and registers hidden folder workspaces so files can open in native tabs. The save hook only handles paths inside the remote-copy folder. It passes every other save through without reading, modifying, or intercepting the file.
- **Native dialogs and trash.** macOS uses `osascript` for the folder picker and Finder trash. Windows uses `powershell.exe` for the picker and Recycle Bin, passing the prompt or path in an environment variable. Linux uses `zenity` or `kdialog` for the picker and `gio` for trash. If the trash utility is unavailable, macOS uses `~/.Trash` and Linux uses `$XDG_DATA_HOME/Trash` (default `~/.local/share/Trash`).
- **Open and reveal.** When requested, the plugin calls `open` on macOS, `explorer.exe` on Windows, or `xdg-open` and `dbus-send` on Linux to open a file or show it in the file manager.

| Orca permission or hook | How File Explorer uses it |
| --- | --- |
| `workspace:read` | List workspaces and projects for import and determine which workspace owns a file. |
| `workspace:write` | Open workspaces and editor tabs, register and hide folder workspaces when needed, and return to the previous Orca view. |
| `storage:own` | Save mounted folders, pins, expanded tree items, and the identities and departure times of temporary projects. |
| `settings:own` | Read the six plugin settings, receive changes, and persist changes made from the panel. |
| `notifications:show` | Show the result of a remote save, including conflicts and reconnect instructions. |
| `editor.save.before` | Check explicit saves of files inside this plugin’s shadow workspace. Other files pass immediately, with no file reads, network requests, or changes to their save. |

## Settings

Open the gear in the toolbar to change the interface language, temporary project retention, or how unregistered local folders open. Changes are saved immediately and shared with **Orca Settings › Plugins › File Explorer**. In the retention field, press Enter or leave the field to apply a custom value.

| Setting | Default | Effect |
| --- | --- | --- |
| `language` | `auto` | Follow the system language, or choose English (`en`) or Simplified Chinese (`zh-CN`). Chinese system locales use Simplified Chinese. Other locales use English. |
| `tempProjectGraceMinutes` | `15` | Wait 1–1440 minutes after leaving a temporary project. Choose 0 to turn cleanup off. Changing this setting recalculates existing deadlines from the time you left. |
| `showHiddenFiles` | `false` | Show names beginning with a dot. Exclusions still apply. |
| `excludePatterns` | `.git,node_modules,__pycache__,.DS_Store,.venv,dist,build,.next,.cache` | Hide comma-separated names or patterns. Use `*` for any number of characters and `?` for one. |
| `iconThemePlugin` | `auto` | Discover installed icon themes, preferring `stablyai.orca-material-icons`, or specify a plugin directory name or absolute path. |
| `autoBridgeLocalFolders` | `true` | Register an unlisted local folder as a hidden workspace when opening its files. For a home directory or filesystem root, select a more specific subfolder. |

## Development

Orca loads the TypeScript source directly. From the repository root, run the following commands with Orca on your path. The test suite uses Node.js, Python 3, `sh`, `bash`, `zsh`, and Unix utilities such as `mkfifo`. On Linux, use `orca-ide` if that is the name of your Orca CLI.

```sh
orca plugin types . --json
orca plugin validate . --json
orca plugin check . --json
orca plugin test . --json
orca plugin release-entry . --json
```

The last command prints a catalog entry for the current Git commit. Tests cover file operations, SSH sessions, conflict-checked saves, previews, language changes, and JSON serialization for all 21 panel requests.

## License

File Explorer is distributed under the [MIT License](./LICENSE).

[English](./README.md) | 简体中文

# File Explorer 文件浏览器

在 Orca 侧栏浏览本机文件夹和 SSH 主机。双击文件可以在 Orca 标签页中打开，按空格可以直接预览。

![本地文件夹与 SSH 主机共用一棵文件树，旁边打开了 train.py](./assets/cover.png)

## 安装

需要 **Orca 1.4.291 或更高版本**。社区市场发布后，在 Orca 的社区插件目录搜索 **File Explorer**，确认作者为 **Wuuu-uu**，阅读权限说明后安装。

也可以通过 Orca 命令行从已发布的 GitHub 仓库安装。运行下面的命令后，Orca 会列出所需权限，并给出对应版本的确认命令。

```sh
orca plugin install Wuuu-uu/orca-file-explorer
```

要浏览远端文件，请在 Orca 中配置 SSH 主机，使用可以免交互登录的主机别名。插件使用本机的 OpenSSH 配置。远端主机需要提供类 Unix 环境，并已安装 `python3`。

## 浏览与预览

- 点击**添加本地文件夹**选择目录。点击**导入 Orca 项目**，可以选择已有工作区，也可以输入 `~/Documents` 等路径。输入远端路径前先选择对应主机。
- 展开目录时会加载该层内容。工具栏可以刷新、显示隐藏文件或折叠全部目录。按文件名搜索的范围是**已挂载的本地文件夹**。
- 右键点击本地项目可以新建、重命名、定位文件、复制链接或移到废纸篓。在同一菜单中再次点击即可确认删除。从列表移除已挂载的文件夹会保留磁盘文件。
- 面板可以预览代码、Markdown、HTML、JSON/JSONL、日志以及 CSV/TSV 表格。JSON 和表格支持查看原文。表格保留引号内的分隔符与换行，数值列靠右排列。预览显示表头和最多 499 行数据，摘要仅统计数据行。文本最多预览前 256 KiB。
- 文件树优先使用本机已安装的 Material Icons 图标主题，也提供内置文件和文件夹图标。在 macOS 上按空格会打开 Quick Look（快速查看），支持预览不超过 25 MiB 的远端文件。Windows 和 Linux 会在面板中预览。

![深色界面中选中了 gpu-cluster 上的 train.py，旁边的编辑器显示该文件的内容](./assets/screenshot-dark.png)

![浅色界面中，打开的 Markdown 文档旁边显示含 24 行数据的 CSV 表格](./assets/screenshot-light.png)

| 快捷键 | 操作 |
| --- | --- |
| ↑ / ↓ | 选择上一项或下一项 |
| → / ← | 展开或进入目录 / 折叠或选择上级目录 |
| 回车或双击 | 在 Orca 标签页中打开文件 |
| 空格 | 预览选中的文件 |
| F2 | 重命名本地项目 |
| / 或 Cmd/Ctrl+F | 将光标移入文件名搜索框 |
| Esc | 关闭当前预览或菜单，或者清空文件树中的搜索 |
| Cmd+S / Ctrl+S | 在编辑器中保存，符合条件的远端文本会同步回服务器 |

## 编辑远端文件

打开不超过 **15 MiB** 的远端普通文件时，插件会下载一份本地副本，放在同一个隐藏 Orca 工作区。再次打开时，会核对远端版本和本地内容，符合条件即可复用。图片、PDF 和 Office 文档可以使用 Orca 对应的查看器阅读。

要写回 UTF-8 文本，请在编辑器中手动保存，保存内容上限为 **4 MiB**。插件会通过 SSH 比较远端当前文件和打开时记录的 SHA-256 摘要，用它判断内容是否发生变化。摘要一致时，插件在远端同目录写入临时文件，保留权限位，再一次性替换原文件。看到**已同步回远端**，即表示服务器已经确认写入。Orca 的自动保存仅更新本地副本。

提示正在连接时，等待几秒后再次保存。遇到版本冲突或服务器回复超时，请先复制自己的修改，再从文件浏览器重新打开文件，核对远端内容。

## 权限与隐私

插件的 Node.js 后台进程以当前系统账号运行。插件不向外部网站发送请求，也不收集遥测数据或使用统计。在 Markdown 预览中主动点击外部链接时，Orca 会交给浏览器打开。

- **本地目录与图标。** 文件树与预览会读取你浏览的目录和文件。在菜单中新建、重命名或移到回收站时，插件会修改你选定的本地项目。图标来自插件自身或本机已安装的 Orca 图标主题。
- **SSH 配置。** 插件只读访问 `~/.ssh/config`，从中识别明确配置的主机别名并校验名称。Orca 中可用的主机和环境由 `orca` 命令行工具列出。插件不会为身份验证读取 SSH 私钥文件。认证由系统 OpenSSH 负责，它可能将新主机记录到 `~/.ssh/known_hosts`。
- **远端文件访问。** 挂载或操作远端目录时，插件按需通过系统 `ssh` 连接已配置的主机，并使用远端 `python3` 运行明文脚本。文件路径和内容通过这条连接传递。标准输入和标准输出每行传输一条 JSON 消息，请求和响应通过编号匹配。插件不会将这些数据发送给第三方服务。[查看远端脚本](./src/remote-ssh.ts)
- **远端副本与同步索引。** 插件在 macOS 和 Linux 上读写 `~/.cache/orca-file-explorer/`，在 Windows 上使用 `%LOCALAPPDATA%\orca-file-explorer\`（未设置该变量时使用系统临时目录）。`remote-shadow/` 存放可编辑副本，旁边的 `remote-shadow-index.json` 记录主机、路径和保存时的版本。两者都可以跨会话使用。副本合计超过 100 MiB 时，插件会在关闭时清理至少七天未访问、内容仍与保存版本一致的副本，直至回到容量上限内或没有符合条件的副本。
- **快速查看与缩略图。** 在 macOS 上，`qlmanage` 打开 Quick Look（快速查看）并生成 PDF 缩略图，`sips` 缩放图片。远端快速查看文件存放在系统临时目录下本次会话专用的 `orca-file-explorer-ql-<id>/` 中，插件关闭时会清理该目录。生成缩略图的临时文件在转换结束时清理。Windows 和 Linux 可调用已安装的 `magick` 或 `ffmpeg`，Linux 还可调用 `convert`。
- **Orca 工作区。** `orca` 命令行工具负责发现项目和工作区，包括已连接 Orca 环境中的工作区，并按需注册隐藏文件夹工作区，供原生标签页打开文件。保存钩子只处理远端副本目录内的文件。保存其他文件时，插件直接放行，不读取、修改或拦截该文件。
- **选择目录与回收站。** macOS 使用 `osascript` 选择目录或通过 Finder 移到废纸篓。Windows 使用 `powershell.exe` 选择目录或移到回收站，提示文字和目标路径分别通过环境变量传入。Linux 使用 `zenity` 或 `kdialog` 选择目录，使用 `gio` 移到回收站。系统回收站工具不可用时，macOS 使用 `~/.Trash`，Linux 使用 `$XDG_DATA_HOME/Trash`（默认为 `~/.local/share/Trash`）。
- **打开或定位文件。** 当你选择对应菜单操作时，插件在 macOS 上调用 `open`，在 Windows 上调用 `explorer.exe`，在 Linux 上调用 `xdg-open` 或 `dbus-send`，用默认程序打开文件或在文件管理器中定位。

| Orca 权限或钩子 | 实际用途 |
| --- | --- |
| `workspace:read` | 列出可导入的工作区和项目，确定文件所属的工作区。 |
| `workspace:write` | 打开工作区和编辑器标签页，按需注册并隐藏文件夹工作区，返回之前的 Orca 页面。 |
| `storage:own` | 保存插件的挂载目录、顺序、置顶和文件树展开状态。 |
| `settings:own` | 读取五项插件设置，接收变更，保存在面板中修改的选项。 |
| `notifications:show` | 显示远端保存结果、版本冲突或重新连接提示。 |
| `editor.save.before` | 在手动保存时检查本插件影子工作区内的文件。其他文件立即放行，不触发文件读取、网络请求或保存流程修改。 |

## 设置

在 Orca 设置中修改选项后，已打开的面板会自动更新。

| 设置 | 默认值 | 作用 |
| --- | --- | --- |
| `language` | `auto` | 自动跟随系统，也可以指定英文（`en`）或简体中文（`zh-CN`）。系统语言以 `zh` 开头时使用简体中文，其他语言使用英文。 |
| `showHiddenFiles` | `false` | 显示名称以点开头的文件和目录。排除规则仍然有效。 |
| `excludePatterns` | `.git,node_modules,__pycache__,.DS_Store,.venv,dist,build,.next,.cache` | 用逗号分隔需要隐藏的名称或模式。`*` 匹配任意数量的字符，`?` 匹配一个字符。 |
| `iconThemePlugin` | `auto` | 自动发现已安装的图标主题，优先使用 `stablyai.orca-material-icons`。也可以指定插件目录名或绝对路径。 |
| `autoBridgeLocalFolders` | `true` | 打开尚未注册的本地目录中的文件时，自动注册隐藏工作区。挂载主目录或磁盘根目录时，请选择更具体的子目录。 |

## 本地开发

Orca 直接加载 TypeScript 源码。确保终端可以运行 Orca 命令行，然后在仓库根目录执行以下命令。测试需要 Node.js、Python 3、`sh`、`bash`、`zsh` 和 `mkfifo` 等 Unix 工具。如果 Linux 上的命令名为 `orca-ide`，请使用该名称。

```sh
orca plugin types . --json
orca plugin validate . --json
orca plugin check . --json
orca plugin test . --json
orca plugin release-entry . --json
```

最后一条命令会为当前 Git 提交生成社区目录可用的发布条目。测试覆盖文件操作、SSH 会话、远端保存冲突、文件预览、语言切换，以及全部 21 个面板请求的严格 JSON 序列化。

## 许可证

本项目采用 [MIT 许可证](./LICENSE)。

import { isMessageKey, t } from './i18n.ts'
import { parseTableSummary } from './tabular.ts'
// SSH 目录浏览、文件拉取与带版本检查的文本写入。请求参数通过 stdin JSON 传递。
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  CODE_LANG_BY_EXT,
  DEFAULT_DIR_LIMIT,
  HTML_EXTS,
  IMAGE_MIME_BY_EXT,
  MAX_DIR_PAGE_LIMIT,
  MAX_INLINE_IMAGE_BYTES,
  MAX_TEXT_PREVIEW_BYTES,
  MAX_TABLE_READ_BYTES,
  tableExcerpt,
  MARKDOWN_EXTS,
  PDF_EXTS,
  TEXT_EXACT_NAMES,
  applyDirectoryByteBudget,
  buildTreeEntry,
  compareTreeEntries,
  createScaledJpegDataUriFromBuffer,
  isLikelyTextBuffer,
  isNameExcluded,
  matchWorkspaceForHost,
  normalizePosixPath,
  normalizeUserPosixInput,
  type ScaleImageOptions,
  type WorkspaceInfo
} from './fs-ops.ts'
import { IconThemeResolver, sanitizeSvgToDataUri } from './icon-theme.ts'
import { execOrcaCli, locateOrcaBinary } from './orca-bridge.ts'
import type { DirectoryListing, PreviewPayload, SshHostInfo, ThemeVariant, TreeEntry } from './protocol.ts'

export const MAX_REMOTE_IMAGE_BYTES = 12 * 1024 * 1024
export const MAX_REMOTE_QUICKLOOK_BYTES = 25 * 1024 * 1024
export const MAX_SHADOW_BYTES = 15 * 1024 * 1024
export const MAX_SHADOW_WRITE_BYTES = 4 * 1024 * 1024
const REMOTE_WORKTREE_LIST_TIMEOUT_MS = 12_000
const HOST_CACHE_TTL_MS = 60_000
const SSH_STARTUP_MS = 25_000
const FRAME_PREFIX = 'ORCA_FILE_EXPLORER_JSON:'

export const REMOTE_PYTHON_SCRIPT = `
import base64, errno, fcntl, fnmatch, hashlib, json, os, re, stat as stat_mod, sys, tempfile, time

def file_version(st):
    return (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns)

def file_meta(target, st):
    return {"realPath": target, "size": st.st_size, "mtimeMs": st.st_mtime_ns // 1000000,
            "mode": stat_mod.S_IMODE(st.st_mode)}

def handle_shadow(req, target):
    real = os.path.realpath(target)
    writing = req["action"] == "write_atomic"
    display = os.path.expanduser(req.get("displayPath", target))
    if writing and (real != target or os.path.realpath(display) != real or req.get("force", False) is not False):
        return {"ok": False, "conflict": True, "errorKey": "remotePathChanged"}
    if not stat_mod.S_ISREG(os.stat(real).st_mode):
        return {"ok": False, "errorKey": "regularOnly"}
    if not writing and req.get("workspaceRoots"):
        # 同时解析工作区与文件的真实路径。未命中时在同一次请求内继续读取文件。
        best = None
        for root in req["workspaceRoots"]:
            canonical = os.path.realpath(root)
            if os.path.commonpath([canonical, real]) == canonical and real != canonical:
                if best is None or len(canonical) > len(best[0]):
                    best = (canonical, root)
        if best:
            return {"ok": True, "workspaceRoot": best[1], "relativePath": os.path.relpath(real, best[0])}
    # O_NONBLOCK 防止读取时目标变成 FIFO 后一直等待。
    fd = os.open(real, (os.O_RDWR if writing else os.O_RDONLY) | os.O_NONBLOCK | os.O_NOFOLLOW)
    with os.fdopen(fd, "r+b" if writing else "rb") as source:
        if writing:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        st = os.fstat(fd)
        if not stat_mod.S_ISREG(st.st_mode):
            return {"ok": False, "errorKey": "regularOnly"}
        if writing and st.st_nlink > 1:
            return {"ok": False, "errorKey": "remoteHardLink"}
        if st.st_size > ${MAX_SHADOW_BYTES}:
            return {"ok": False, "errorKey": "shadowSizeLimit"}
        meta = file_meta(real, st)

        data = source.read(${MAX_SHADOW_BYTES} + 1)
        if len(data) != st.st_size or file_version(os.stat(real)) != file_version(st):
            return {"ok": False, "errorKey": "fileChanging"}
        digest = hashlib.sha256(data).hexdigest()
        if not writing and req.get("cached") == [real, digest]:
            return dict(meta, ok=True, isDir=False, isFile=True, unchanged=True)
        if not writing:
            return dict(meta, ok=True, isDir=False, isFile=True, sha256=digest,
                        dataBase64=base64.b64encode(data).decode("ascii"))
        if req["expectedSha256"] != digest:
            return {"ok": False, "conflict": True, "errorKey": "remoteChanged",
                    "curSha256": digest, "curMtimeMs": meta["mtimeMs"], "curSize": st.st_size}
        encoded = req["dataBase64"]
        if len(encoded) > 4 * ((${MAX_SHADOW_WRITE_BYTES} + 2) // 3):
            return {"ok": False, "errorKey": "remoteWriteLimit"}
        new_data = base64.b64decode(encoded, validate=True)
        if len(new_data) > ${MAX_SHADOW_WRITE_BYTES} or b"\\x00" in new_data:
            return {"ok": False, "errorKey": "utf8Limit"}
        new_data.decode("utf-8")
        new_digest = hashlib.sha256(new_data).hexdigest()
        tmp = None
        try:
            with tempfile.NamedTemporaryFile(dir=os.path.dirname(real), prefix=".orca-file-explorer-tmp-", delete=False) as out:
                tmp = out.name
                out.write(new_data)
                out.flush()
                os.fchmod(out.fileno(), meta["mode"])
                os.fsync(out.fileno())
                updated = file_meta(real, os.fstat(out.fileno()))
            if os.path.realpath(display) != real:
                return {"ok": False, "conflict": True, "errorKey": "remotePathChanged"}
            if file_version(os.stat(real)) != file_version(st):
                return {"ok": False, "conflict": True, "errorKey": "remoteChanged"}
            if "commitBeforeMs" in req and time.monotonic() * 1000 >= req["commitBeforeMs"]:
                return {"ok": False, "errorKey": "saveExpired"}
            os.replace(tmp, real)
            tmp = None
            return dict(updated, ok=True, sha256=new_digest)
        finally:
            if tmp is not None:
                os.unlink(tmp)

def is_inside(child, parent):
    c = os.path.normpath(child)
    p = os.path.normpath(parent)
    if c == p:
        return True
    if p == "/":
        return c.startswith("/")
    return c.startswith(p.rstrip("/") + "/")

def natural_key(name):
    parts = re.split(r"(\\d+)", name.lower())
    return [(0, int(p)) if p.isdecimal() else (1, p) for p in parts if p]

def find_symlink_root(target_path, real_path, mounted_root, prefix):
    cur_base = "/"
    rel_parts = []
    best = None
    if (prefix and is_inside(target_path, prefix["source"])
            and is_inside(real_path, prefix["target"])
            and os.path.realpath(prefix["source"]) == prefix["target"]):
        cur_base = prefix["source"]
        best = prefix
        rel_parts = os.path.relpath(target_path, cur_base).split("/")
    elif mounted_root:
        mr = os.path.normpath(mounted_root)
        if is_inside(target_path, mr):
            cur_base = mr
            rel = os.path.relpath(target_path, mr)
            rel_parts = [] if rel == "." else [p for p in rel.split("/") if p]
        else:
            rel_parts = [p for p in target_path.split("/") if p]
    else:
        rel_parts = [p for p in target_path.split("/") if p]

    candidates = []
    if cur_base != "/" and not best:
        candidates.append(cur_base)
    cur = cur_base
    for part in rel_parts:
        cur = "/" + part if cur == "/" else cur.rstrip("/") + "/" + part
        candidates.append(cur)

    for cand in candidates:
        try:
            if os.path.islink(cand):
                link_real = os.path.realpath(cand)
                if os.path.isdir(link_real) and is_inside(real_path, link_real):
                    best = {"source": cand, "target": link_real}
        except Exception:
            pass
    return best

def handle(req):
    action = req.get("action", "")
    raw_path = req.get("path", "")
    if not isinstance(raw_path, str) or not raw_path or "\\x00" in raw_path:
        return {"ok": False, "errorKey": "remoteDirInvalid"}
    expanded = os.path.expanduser(raw_path)
    if not os.path.isabs(expanded):
        return {"ok": False, "errorKey": "remoteAbsolute"}
    target = os.path.normpath(expanded)
    if action in ("read_shadow", "write_atomic"):
        return handle_shadow(req, target)
    if action == "check_dir":
        if not stat_mod.S_ISDIR(os.stat(target).st_mode):
            return {"ok": False, "errorKey": "remoteNotFolder"}
        return {"ok": True, "path": target}
    elif action == "stat":
        st = os.stat(target)
        is_dir = stat_mod.S_ISDIR(st.st_mode)
        is_file = stat_mod.S_ISREG(st.st_mode)
        return {
            "ok": True,
            "path": target,
            "isDir": is_dir,
            "isFile": is_file,
            "size": int(st.st_size),
            "mtimeMs": int(st.st_mtime * 1000)
        }
    elif action == "realpath":
        is_dir = stat_mod.S_ISDIR(os.stat(target).st_mode)
        real_path = os.path.realpath(target)
        home_dir = os.path.normpath(os.path.expanduser("~"))
        home_real_path = os.path.realpath(home_dir)
        raw_root = req.get("mountedRoot", "")
        mounted_root = ""
        mounted_root_real = ""
        if isinstance(raw_root, str) and raw_root and "\\x00" not in raw_root:
            exp_root = os.path.expanduser(raw_root)
            if os.path.isabs(exp_root):
                mounted_root = os.path.normpath(exp_root)
                try:
                    mounted_root_real = home_real_path if mounted_root == home_dir else os.path.realpath(mounted_root)
                except Exception:
                    mounted_root_real = ""
        symlink_root = find_symlink_root(target, real_path, mounted_root, req.get("symlinkPrefix"))
        res = {
            "ok": True,
            "path": target,
            "realPath": real_path,
            "homeDir": home_dir,
            "homeRealPath": home_real_path,
            "isDir": is_dir
        }
        if mounted_root_real:
            res["mountedRootRealPath"] = mounted_root_real
        if symlink_root:
            res["symlinkRootDir"] = symlink_root["target"]
            res["symlinkPrefix"] = symlink_root
        return res
    elif action == "list":
        show_hidden = bool(req.get("showHidden", False))
        excludes = [str(p).lower() for p in req.get("excludePatterns", []) if p]
        offset = max(0, int(req.get("offset", 0)))
        page_limit = max(1, min(int(req.get("limit", req.get("maxEntries", 400))), 1000))
        collected = []
        with os.scandir(target) as it:
            for de in it:
                name = de.name
                if not show_hidden and name.startswith("."):
                    continue
                lower = name.lower()
                skip = False
                for pat in excludes:
                    if ("*" in pat or "?" in pat):
                        if fnmatch.fnmatchcase(lower, pat):
                            skip = True
                            break
                    elif lower == pat:
                        skip = True
                        break
                if skip:
                    continue
                is_sym = de.is_symlink()
                is_dir = False
                try:
                    is_dir = de.is_dir(follow_symlinks=True)
                except Exception:
                    is_dir = False
                collected.append((0 if is_dir else 1, natural_key(name), name, is_dir, is_sym, de))
        collected.sort(key=lambda item: (item[0], item[1], item[2]))
        total_count = len(collected)
        page_slice = collected[offset:offset + page_limit]
        entries = []
        for _rank, _nk, name, is_dir, is_sym, de in page_slice:
            full = os.path.join(target, name)
            size = 0
            mtime_ms = 0
            try:
                st = de.stat(follow_symlinks=True)
                is_dir = stat_mod.S_ISDIR(st.st_mode)
                size = int(st.st_size)
                mtime_ms = int(st.st_mtime * 1000)
            except Exception:
                try:
                    lst = de.stat(follow_symlinks=False)
                    size = int(lst.st_size)
                    mtime_ms = int(lst.st_mtime * 1000)
                except Exception:
                    pass
            entries.append({
                "name": name,
                "path": full,
                "isDir": is_dir,
                "isSymlink": is_sym,
                "size": size,
                "mtimeMs": mtime_ms
            })
        return {"ok": True, "path": target, "entries": entries, "totalCount": total_count, "offset": offset}
    elif action == "preview":
        mode = req.get("mode", "text")
        max_bytes = max(1, min(int(req.get("maxBytes", 262144)), 12 * 1024 * 1024))
        st = os.stat(target)
        is_dir = stat_mod.S_ISDIR(st.st_mode)
        is_file = stat_mod.S_ISREG(st.st_mode)
        size = int(st.st_size)
        mtime_ms = int(st.st_mtime * 1000)
        if not is_dir and not is_file:
            return {"ok": False, "errorKey": "specialFile"}
        elif is_dir or mode == "stat":
            return {
                "ok": True,
                "path": target,
                "isDir": is_dir,
                "size": size,
                "mtimeMs": mtime_ms
            }
        elif mode == "image" and req.get("imageVersion") == [size, str(st.st_mtime_ns), str(st.st_ctime_ns)]:
            return {"ok": True, "size": size, "mtimeMs": mtime_ms, "unchanged": True}
        elif mode == "image" and size > max_bytes:
            return {
                "ok": True,
                "path": target,
                "isDir": False,
                "size": size,
                "mtimeMs": mtime_ms,
                "tooLarge": True
            }
        else:
            with open(target, "rb") as f:
                data = f.read(max_bytes)

            return {
                "ok": True,

                "path": target,
                "isDir": False,
                "size": size,
                "mtimeMs": mtime_ms,
                "imageVersion": [size, str(st.st_mtime_ns), str(st.st_ctime_ns)] if mode == "image" else None,
                "truncated": size > max_bytes,
                "dataBase64": base64.b64encode(data).decode("ascii")
            }
    elif action == "read_raw":
        max_bytes = max(1, min(int(req.get("maxBytes", 25 * 1024 * 1024)), 25 * 1024 * 1024))
        st = os.stat(target)
        is_dir = stat_mod.S_ISDIR(st.st_mode)
        is_file = stat_mod.S_ISREG(st.st_mode)
        size = int(st.st_size)
        mtime_ms = int(st.st_mtime * 1000)
        if is_dir:
            return {"ok": True, "path": target, "isDir": True, "size": 0, "mtimeMs": mtime_ms}
        elif not is_file:
            return {"ok": False, "errorKey": "specialFile"}
        elif size > max_bytes:
            return {"ok": True, "path": target, "isDir": False, "size": size, "mtimeMs": mtime_ms, "tooLarge": True}
        else:
            with open(target, "rb") as f:
                data = f.read(max_bytes)
            return {
                "ok": True,
                "path": target,
                "isDir": False,
                "size": size,
                "mtimeMs": mtime_ms,
                "dataBase64": base64.b64encode(data).decode("ascii")
            }
    else:
        return {"ok": False, "errorKey": "unknownOperation"}

# 有些登录提示没有换行，先结束该行，再写入带前缀的响应。
print(flush=True)
for line in sys.stdin.buffer:
    req_id = None
    try:
        req = json.loads(line)
        req_id = req["id"]
        result = handle(req)
    except OSError as e:
        if e.errno == errno.ENOENT:
            result = {"ok": False, "errorKey": "remoteMissing"}
        else:
            result = {"ok": False, "error": str(e)}
    except Exception as e:
        result = {"ok": False, "error": str(e)}
    result["id"] = req_id
    result["serverTimeMs"] = time.monotonic() * 1000
    print('${FRAME_PREFIX}' + json.dumps(result, separators=(",", ":")), flush=True)
`.trim()

// SSH 将命令交给远端 shell。每个单引号都需要结束引用、写入单引号，再恢复引用。
const REMOTE_BOOTSTRAP = `exec python3 -u -c '${REMOTE_PYTHON_SCRIPT.replaceAll("'", "'\\''")}'`

export const SSH_ALIAS_MISMATCH_HINT = () => t('aliasMismatch')

/** 解析 ~/.ssh/config 中显式定义的 Host 别名集合（跳过通配符与否定项）。 */
export function parseSshConfigHostAliases(content: string): Set<string> {
  const aliases = new Set<string>()
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim()
    if (!line) continue
    const match = line.match(/^Host(?:\s+|=)(.+)$/i)
    if (!match) continue
    const tokens = match[1].trim().match(/"[^"]+"|\S+/g) ?? []
    for (const rawToken of tokens) {
      const token = rawToken.replace(/^"(.*)"$/, '$1').trim()
      if (!token || token.includes('*') || token.includes('?') || token.startsWith('!')) continue
      aliases.add(token)
    }
  }
  return aliases
}

/** 读取本机 ~/.ssh/config 中已定义的 Host 别名集合（文件不存在或无权读取时返回空集合）。 */
export function readSshConfigHostAliases(configPath = path.join(os.homedir(), '.ssh', 'config')): Set<string> {
  try {
    const text = fs.readFileSync(configPath, 'utf8')
    return parseSshConfigHostAliases(text)
  } catch {
    return new Set()
  }
}

/**
 * 严格校验 SSH 主机别名，阻止 `-o...` 选项注入、空白字符与任何 shell 元字符：
 * 若主机名含空格/中文且在 `~/.ssh/config` 中无对应 `Host` 别名，给出清晰中文错误提示。
 */
export function validateSshAlias(
  alias: string,
  options: { sshConfigAliases?: ReadonlySet<string> } = {}
): { ok: true; alias: string } | { ok: false; error: string } {
  const trimmed = alias.trim()
  if (!trimmed || trimmed.length > 255) {
    return { ok: false, error: t('aliasInvalid') }
  }
  if (trimmed.startsWith('-')) {
    return { ok: false, error: t('aliasDash') }
  }
  if (/[;$`|&<>()'"\\\x00-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, error: t('aliasCharacters') }
  }
  if (/\s/.test(trimmed) || /[^\x21-\x7e]/.test(trimmed)) {
    const knownAliases = options.sshConfigAliases ?? readSshConfigHostAliases()
    if (!knownAliases.has(trimmed)) {
      return { ok: false, error: SSH_ALIAS_MISMATCH_HINT() }
    }
    if (/\s/.test(trimmed)) {
      return { ok: false, error: SSH_ALIAS_MISMATCH_HINT() }
    }
  }
  if (!/^[A-Za-z0-9._@:%+[\]-]+$/.test(trimmed)) {
    return { ok: false, error: t('aliasCharacters') }
  }
  return { ok: true, alias: trimmed }
}

/** 构造安全的 `ssh` 参数数组（仅含固定远程命令，绝不混入任何用户路径）。 */
export function buildSshExecArgs(sshAlias: string): string[] {
  return [
    '-T', '-o', 'BatchMode=yes', '-o', `ConnectTimeout=${SSH_STARTUP_MS / 1000}`,
    '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
    '--', sshAlias, REMOTE_BOOTSTRAP
  ]
}

type RemoteReply = Record<string, unknown> & { ok: boolean }

interface SessionOptions {
  start: (alias: string) => ChildProcessWithoutNullStreams
  idleMs: number
  maxLineBytes: number
  startupMs: number
  queueWaitMs: number
  requestMs: number
  rawMs: number
}

interface PendingRequest {
  id: number
  line: string
  executionMs: number
  waitTimer?: ReturnType<typeof setTimeout>
  deadline: number
  retried: boolean
  mayRetry: boolean
  cancelled: boolean
  finish: (reply: RemoteReply | Error) => void
}

class PersistentSshSession {
  private child?: ChildProcessWithoutNullStreams
  private closing?: Promise<void>
  private stopping = false
  private established = false
  private serverOffsetMs = 0
  private queue: PendingRequest[] = []
  private current?: PendingRequest
  private nextId = 0
  private executionTimer?: ReturnType<typeof setTimeout>
  private idleTimer?: ReturnType<typeof setTimeout>
  private disposed = false

  constructor(
    private alias: string,
    private options: SessionOptions,
    private onEmpty: () => void
  ) {}

  isWarm(): boolean {
    return this.established && !this.stopping && !this.disposed
  }

  request(payload: Record<string, unknown>, signal?: AbortSignal): Promise<RemoteReply> {
    if (signal?.aborted) return Promise.reject(new Error(t('requestCancelled')))
    if (!this.stopping) clearTimeout(this.idleTimer)
    const id = ++this.nextId
    const writing = payload.action === 'write_atomic'
    if (writing && !this.isWarm()) return Promise.reject(new Error(t('sshNotReady')))
    const budget = typeof payload.writeBudgetMs === 'number' ? Math.min(1550, payload.writeBudgetMs) : 1550
    const deadline = writing ? { commitBeforeMs: performance.now() + this.serverOffsetMs + budget } : {}
    const line = JSON.stringify({ ...payload, ...deadline, id }) + '\n'
    const executionMs = ['read_raw', 'read_shadow'].includes(String(payload.action)) ? this.options.rawMs : this.options.requestMs
    return new Promise((resolve, reject) => {
      const cancel = () => this.cancel(item, new Error(t('requestCancelled')))
      const item: PendingRequest = {
        id, line, executionMs, deadline: 0, retried: false, mayRetry: !writing, cancelled: false,
        finish: (result) => {
          clearTimeout(item.waitTimer)
          signal?.removeEventListener('abort', cancel)
          if (result instanceof Error) reject(result)
          else resolve(result)
        }
      }
      item.waitTimer = setTimeout(() => {
        this.cancel(item, new Error(t('queueTimeout', this.alias)))
      }, this.options.queueWaitMs)
      signal?.addEventListener('abort', cancel, { once: true })
      this.queue.push(item)
      this.pump()
    })
  }

  private cancel(item: PendingRequest, error: Error): void {
    if (this.current === item) {
      // 立即响应取消，继续用原执行时限等待在途响应，以便复用连接。
      item.cancelled = true
    } else {
      const index = this.queue.indexOf(item)
      if (index === -1) return
      this.queue.splice(index, 1)
    }
    item.finish(error)
  }

  private failCurrent(error: Error): void {
    clearTimeout(this.executionTimer)
    const item = this.current
    this.current = undefined
    if (item && !item.cancelled) item.finish(error)
    if (!this.established) this.queue.splice(0).forEach((queued) => queued.finish(error))
    if (this.child) this.stopChild()
    else this.pump()
  }

  private stopChild(): void {
    this.stopping = true
    this.child?.kill('SIGKILL')
  }

  private pump(): void {
    if (this.disposed || this.stopping || this.current) return
    const item = this.queue.shift()
    if (!item) {
      if (!this.child) this.onEmpty()
      else {
        this.idleTimer = setTimeout(() => {
          this.stopping = true
          this.child?.stdin.end()
          this.idleTimer = setTimeout(() => this.stopChild(), 1_000)
        }, this.options.idleMs)
      }
      return
    }
    this.current = item
    clearTimeout(item.waitTimer)
    if (!item.retried) {
      const timeout = this.established ? item.executionMs : this.options.startupMs
      item.deadline = Date.now() + timeout
    }
    // 重连继续使用本次执行的剩余时间。
    this.executionTimer = setTimeout(() => {
      const reason = this.established ? t('requestTimeout') : t('handshakeTimeout')
      this.failCurrent(new Error(t('hostError', this.alias, reason)))
    }, Math.max(0, item.deadline - Date.now()))
    try {
      if (!this.child) this.connect()
      this.child!.stdin.write(item.line)
    } catch (err) {
      this.failCurrent(new Error(formatSshError(this.alias, err)))
    }
  }

  private connect(): void {
    const child = this.options.start(this.alias)
    this.child = child
    let stderr = ''
    let failure: Error | undefined
    let chunks: Buffer[] = []
    let length = 0
    let firstByteAt = 0

    const protocolError = (message: string) => {
      failure = new Error(message)
      this.stopChild()
    }
    child.stderr.on('data', (data: Buffer) => {
      stderr = (stderr + data.toString()).slice(-4096)
    })
    child.on('error', (err) => { failure = new Error(formatSshError(this.alias, err)) })
    child.stdin.on('error', () => this.stopChild())
    child.stdout.on('error', () => this.stopChild())
    child.stdout.on('data', (data: Buffer) => {
      let offset = 0
      while (offset < data.length && !this.stopping) {
        if (!length) firstByteAt = performance.now()
        const end = data.indexOf(10, offset)
        const part = data.subarray(offset, end < 0 ? data.length : end)
        length += part.length
        if (length > this.options.maxLineBytes) {
          protocolError(t('replyTooLong'))
          return
        }
        chunks.push(part)
        if (end < 0) return
        const line = Buffer.concat(chunks, length).toString('utf8')
        chunks = []
        length = 0
        offset = end + 1
        if (!line.startsWith(FRAME_PREFIX)) continue
        let reply: RemoteReply
        try {
          reply = JSON.parse(line.slice(FRAME_PREFIX.length))
        } catch {
          protocolError(t('replyInvalid'))
          return
        }
        if (!this.current || reply?.id !== this.current.id || typeof reply.ok !== 'boolean') {
          protocolError(t('replyMismatch'))
          return
        }
        if (isMessageKey(reply.errorKey)) reply.error = t(reply.errorKey)
        this.established = true
        // 使用首字节到达时间，避免把大图片的完整下载时间计入下一次保存的预算。
        if (typeof reply.serverTimeMs === 'number') this.serverOffsetMs = reply.serverTimeMs - firstByteAt
        clearTimeout(this.executionTimer)
        if (!this.current.cancelled) this.current.finish(reply)
        this.current = undefined
        this.pump()
      }
    })
    child.stdout.on('end', () => {
      // 关闭输出后无法再收到结果；保留 stderr 直到 close，以便报告认证或 Python 错误。
      if (!this.stopping) this.stopChild()
    })
    this.closing = new Promise((resolve) => {
      child.once('close', () => {
        clearTimeout(this.idleTimer)
        clearTimeout(this.executionTimer)
        this.child = undefined
        this.stopping = false
        const wasEstablished = this.established
        this.established = false
        const item = this.current
        this.current = undefined
        const missingPython = /(?:python3[^\n]*(?:not found|找不到)|command not found:\s*python3)/i.test(stderr)
        const error = failure ?? new Error(missingPython
          ? t('pythonMissing', this.alias)
          : stderr.trim() ? formatSshError(this.alias, { stderr }) : t('sshDisconnected', this.alias))
        if (item && item.mayRetry && !item.cancelled && wasEstablished && !failure && !missingPython && !item.retried && Date.now() < item.deadline) {
          item.retried = true
          this.queue.unshift(item)
        } else if (item) {
          if (!item.cancelled) item.finish(error)
          if (!wasEstablished) this.queue.splice(0).forEach((queued) => queued.finish(error))
        }
        this.pump()
        resolve()
      })
    })
  }

  async dispose(): Promise<void> {
    this.disposed = true
    clearTimeout(this.executionTimer)
    clearTimeout(this.idleTimer)
    const error = new Error(t('sessionClosed'))
    this.queue.splice(0).forEach((item) => item.finish(error))
    this.current?.finish(error)
    this.current = undefined
    this.stopChild()
    await this.closing
  }
}

export class PersistentSshSessionPool {
  private sessions = new Map<string, PersistentSshSession>()
  private warming = new Set<string>()
  private disposed = false
  private options: SessionOptions

  constructor(options: Partial<SessionOptions> = {}) {
    this.options = {
      start: (alias) => spawn('ssh', buildSshExecArgs(alias), { stdio: 'pipe', windowsHide: true }),
      idleMs: 300_000, maxLineBytes: 40 * 1024 * 1024,
      startupMs: SSH_STARTUP_MS, queueWaitMs: 60_000, requestMs: 12_000, rawMs: 25_000, ...options
    }
  }

  async request(alias: string, payload: Record<string, unknown>, signal?: AbortSignal): Promise<RemoteReply> {
    if (this.disposed) throw new Error(t('sessionClosed'))
    if (signal?.aborted) throw new Error(t('requestCancelled'))
    const valid = validateSshAlias(alias)
    if (!valid.ok) throw new Error(valid.error)
    let session = this.sessions.get(valid.alias)
    if (!session) {
      session = new PersistentSshSession(valid.alias, this.options, () => this.sessions.delete(valid.alias))
      this.sessions.set(valid.alias, session)
    }
    return session.request(payload, signal)
  }

  isWarm(alias: string): boolean {
    return this.sessions.get(alias)?.isWarm() === true
  }

  warmup(alias: string): void {
    if (this.isWarm(alias) || this.warming.has(alias)) return
    this.warming.add(alias)
    void this.request(alias, { action: 'check_dir', path: '~' })
      .catch(() => {}).finally(() => this.warming.delete(alias))
  }

  async disposeAll(): Promise<void> {
    this.disposed = true
    await Promise.all(Array.from(this.sessions.values(), (session) => session.dispose()))
    this.sessions.clear()
  }
}

const defaultPool = new PersistentSshSessionPool()

export function formatSshError(sshAlias: string, err: unknown): string {
  const e = (err && typeof err === 'object' ? err : {}) as {
    stderr?: string
    message?: string
    killed?: boolean
    code?: number | string
  }
  const combined = `${e.stderr ?? ''} ${e.message ?? ''}`.toLowerCase()
  if (e.killed || combined.includes('timed out') || combined.includes('etimedout')) {
    return t('connectTimeout', sshAlias)
  }
  if (
    combined.includes('permission denied') ||
    combined.includes('host key verification failed') ||
    combined.includes('authentication')
  ) {
    return t('authFailed', sshAlias)
  }
  if (
    combined.includes('could not resolve hostname') ||
    combined.includes('connection refused') ||
    combined.includes('no route to host') ||
    combined.includes('network is unreachable')
  ) {
    return t('unreachable', sshAlias)
  }
  if (e.code === 'ENOENT') {
    return t('sshMissing')
  }
  const detail = (e.stderr || e.message || '').trim().split('\n').pop()?.slice(0, 240)
  return detail ? t('sshFailedDetail', sshAlias, detail) : t('sshFailed', sshAlias)
}

export function formatRemoteFsError(rawError: string | undefined, targetKind: 'dir' | 'file' = 'dir'): string {
  const msg = (rawError ?? '').trim()
  const lower = msg.toLowerCase()
  if (
    lower.includes('permission denied') ||
    lower.includes('errno 13') ||
    lower.includes('eacces') ||
    lower.includes('operation not permitted') ||
    /\berrno 1\b/.test(lower)
  ) {
    return targetKind === 'dir'
      ? t('folderDenied')
      : t('fileDenied')
  }
  if (lower.includes('no such file or directory') || lower.includes('errno 2') || lower.includes('enoent')) {
    return t('remoteMissing')
  }
  return msg || (targetKind === 'dir' ? t('remoteDirFailed') : t('remoteReadFailed'))
}

export interface DiscoverSshHostsOptions {
  locateOrcaBin?: () => string | null
  execOrca?: (bin: string, args: string[], options?: { timeout?: number }) => Promise<{ stdout: string; stderr: string }>
}

export interface SshEnvironmentBinding {
  sshTargetId: string
  sshHostId: string
  envId: string
  envName: string
  runtimeHostId: string
  updatedAt: number
}

/** 解析 `orca environment list --json`，建立 `ssh:<sshTargetId>` -> `{ envId, envName, runtimeHostId }` 关联。 */
export function parseOrcaEnvironmentListJson(rawJson: string): SshEnvironmentBinding[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch {
    return []
  }
  if (!parsed || typeof parsed !== 'object') return []
  const root = parsed as { result?: { environments?: unknown }; environments?: unknown }
  const rawEnvs = Array.isArray(root.result?.environments)
    ? root.result.environments
    : Array.isArray(root.environments)
      ? root.environments
      : []

  const bestByHostId = new Map<string, SshEnvironmentBinding>()
  for (const item of rawEnvs) {
    if (!item || typeof item !== 'object') continue
    const env = item as {
      id?: unknown
      name?: unknown
      updatedAt?: unknown
      lastUsedAt?: unknown
      orcadDeployment?: { sshTargetId?: unknown } | null
    }
    const envId = typeof env.id === 'string' ? env.id.trim() : ''
    const envName = typeof env.name === 'string' ? env.name.trim() : ''
    const rawTarget =
      env.orcadDeployment && typeof env.orcadDeployment === 'object' && typeof env.orcadDeployment.sshTargetId === 'string'
        ? env.orcadDeployment.sshTargetId.trim()
        : ''
    if (!envId || !envName || !rawTarget) continue

    const sshTargetId = rawTarget.startsWith('ssh:') ? rawTarget.slice(4) : rawTarget
    const sshHostId = rawTarget.startsWith('ssh:') ? rawTarget : `ssh:${rawTarget}`
    const updatedAt = Math.max(
      typeof env.updatedAt === 'number' && Number.isFinite(env.updatedAt) ? env.updatedAt : 0,
      typeof env.lastUsedAt === 'number' && Number.isFinite(env.lastUsedAt) ? env.lastUsedAt : 0
    )

    const prev = bestByHostId.get(sshHostId)
    if (!prev || updatedAt >= prev.updatedAt) {
      bestByHostId.set(sshHostId, {
        sshTargetId,
        sshHostId,
        envId,
        envName,
        runtimeHostId: `runtime:${envId}`,
        updatedAt
      })
    }
  }

  return Array.from(bestByHostId.values())
}

/** 将 `orca environment list` 的 `orcadDeployment.sshTargetId` 映射合并回 `SshHostInfo[]`。 */
export function mergeSshHostsWithEnvironments(
  hosts: readonly SshHostInfo[],
  bindings: readonly SshEnvironmentBinding[]
): SshHostInfo[] {
  const byHostId = new Map(bindings.map((b) => [b.sshHostId, b]))
  const byTargetId = new Map(bindings.map((b) => [b.sshTargetId, b]))

  return hosts.map((host) => {
    const binding = byHostId.get(host.hostId) ?? byTargetId.get(host.id)
    if (!binding) return { ...host }
    return {
      ...host,
      envId: binding.envId,
      envName: binding.envName,
      runtimeHostId: binding.runtimeHostId
    }
  })
}

/** 解析 `orca worktree list --environment <envName> --json`，归属至对应 `ssh:<sshTargetId>`。 */
export function parseRemoteWorktreeListJson(
  rawJson: string,
  sshHostId: string,
  envName: string
): WorkspaceInfo[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch {
    return []
  }
  if (!parsed || typeof parsed !== 'object') return []
  const root = parsed as { result?: { worktrees?: unknown }; worktrees?: unknown }
  const rawWorktrees = Array.isArray(root.result?.worktrees)
    ? root.result.worktrees
    : Array.isArray(root.worktrees)
      ? root.worktrees
      : []

  const results: WorkspaceInfo[] = []
  const seen = new Set<string>()
  for (const item of rawWorktrees) {
    if (!item || typeof item !== 'object') continue
    const wt = item as {
      id?: unknown
      path?: unknown
      displayName?: unknown
      branch?: unknown
      isArchived?: unknown
    }
    if (wt.isArchived === true) continue
    const id = typeof wt.id === 'string' ? wt.id.trim() : ''
    const rawPath = typeof wt.path === 'string' ? wt.path.trim() : ''
    if (!id || !rawPath) continue
    const normPath = normalizePosixPath(rawPath)
    if (!normPath.startsWith('/')) continue
    if (seen.has(normPath)) continue
    seen.add(normPath)

    const displayName =
      typeof wt.displayName === 'string' && wt.displayName.trim()
        ? wt.displayName.trim()
        : path.posix.basename(normPath) || normPath
    const branch = typeof wt.branch === 'string' && wt.branch.trim() ? wt.branch.trim() : null

    results.push({
      id,
      remoteWorktreeId: id,
      path: normPath,
      hostId: sshHostId,
      envName,
      name: displayName,
      branch,
      kind: branch ? 'worktree' : 'folder'
    })
  }

  return results
}

export interface FetchRemoteWorkspacesOptions {
  locateOrcaBin?: () => string | null
  execOrca?: (bin: string, args: string[], options?: { timeout?: number }) => Promise<{ stdout: string; stderr: string }>
  timeoutMs?: number
}

/** 对所有已关联且当前在线的 SSH environment 并行拉取远端工作区（单台超时/失败不影响其他主机）。 */
export async function fetchRemoteEnvironmentWorkspaces(
  hosts: readonly SshHostInfo[],
  options: FetchRemoteWorkspacesOptions = {}
): Promise<WorkspaceInfo[]> {
  const onlineBoundHosts = hosts.filter((h) => h.connected && Boolean(h.envName))
  if (onlineBoundHosts.length === 0) return []

  const bin = options.locateOrcaBin ? options.locateOrcaBin() : locateOrcaBinary()
  if (!bin) return []

  const timeoutMs = options.timeoutMs ?? REMOTE_WORKTREE_LIST_TIMEOUT_MS
  const runCli =
    options.execOrca ??
    ((b: string, a: string[], opts?: { timeout?: number }) =>
      execOrcaCli(b, a, { timeout: opts?.timeout ?? timeoutMs }))

  const settled = await Promise.all(
    onlineBoundHosts.map(async (host) => {
      const envName = host.envName!
      try {
        const { stdout } = await runCli(bin, ['worktree', 'list', '--environment', envName, '--json'], {
          timeout: timeoutMs
        })
        return parseRemoteWorktreeListJson(stdout, host.hostId, envName)
      } catch {
        return [] as WorkspaceInfo[]
      }
    })
  )

  return settled.flat()
}

/** 解析 `orca host list --json` 输出，提取所有 `kind === 'ssh'` 的主机映射。 */
export function parseOrcaHostListJson(rawJson: string): SshHostInfo[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch {
    return []
  }
  if (!parsed || typeof parsed !== 'object') return []
  const root = parsed as { result?: { hosts?: unknown }; hosts?: unknown }
  const rawHosts = Array.isArray(root.result?.hosts)
    ? root.result.hosts
    : Array.isArray(root.hosts)
      ? root.hosts
      : []

  const hosts: SshHostInfo[] = []
  const seen = new Set<string>()
  for (const item of rawHosts) {
    if (!item || typeof item !== 'object') continue
    const h = item as {
      kind?: unknown
      id?: unknown
      name?: unknown
      selector?: unknown
      connected?: unknown
    }
    if (h.kind !== 'ssh') continue
    if (typeof h.id !== 'string' || !h.id.trim()) continue
    if (typeof h.name !== 'string' || !h.name.trim()) continue

    const id = h.id.trim()
    const name = h.name.trim()
    const selector = typeof h.selector === 'string' ? h.selector.trim() : `--host ssh:${id}`
    let hostId: string
    if (id.startsWith('ssh:')) {
      hostId = id
    } else {
      const selMatch = selector.match(/\b(ssh:[^\s]+)/)
      hostId = selMatch ? selMatch[1] : `ssh:${id}`
    }
    if (seen.has(hostId)) continue
    seen.add(hostId)
    hosts.push({
      id,
      hostId,
      name,
      selector,
      connected: h.connected === true
    })
  }
  return hosts
}

export async function discoverSshHosts(options: DiscoverSshHostsOptions = {}): Promise<SshHostInfo[]> {
  const bin = options.locateOrcaBin ? options.locateOrcaBin() : locateOrcaBinary()
  if (!bin) return []
  const runCli =
    options.execOrca ??
    ((b: string, a: string[], opts?: { timeout?: number }) =>
      execOrcaCli(b, a, { timeout: opts?.timeout ?? 8_000 }))

  const [hostsRes, envsRes] = await Promise.all([
    runCli(bin, ['host', 'list', '--json'], { timeout: 8_000 }).catch(() => null),
    runCli(bin, ['environment', 'list', '--json'], { timeout: 6_000 }).catch(() => null)
  ])

  if (!hostsRes) return []
  const hosts = parseOrcaHostListJson(hostsRes.stdout)
  if (!envsRes) return hosts
  const bindings = parseOrcaEnvironmentListJson(envsRes.stdout)
  return mergeSshHostsWithEnvironments(hosts, bindings)
}

/** 带 60 秒短时缓存的 SSH 主机注册表。 */
export class SshHostRegistry {
  private cached: SshHostInfo[] = []
  private inFlight?: Promise<SshHostInfo[]>
  private fetchedAt = 0
  private ttlMs: number
  private loader: () => Promise<SshHostInfo[]>

  constructor(options: { ttlMs?: number; loader?: () => Promise<SshHostInfo[]> } = {}) {
    this.ttlMs = options.ttlMs ?? HOST_CACHE_TTL_MS
    this.loader = options.loader ?? (() => discoverSshHosts())
  }

  isFresh(): boolean {
    return this.fetchedAt > 0 && Date.now() - this.fetchedAt < this.ttlMs
  }

  async getHosts(force = false): Promise<SshHostInfo[]> {
    if (!force && this.isFresh()) {
      return [...this.cached]
    }
    this.inFlight ??= this.loader().then((hosts) => {
      this.cached = hosts
      this.fetchedAt = Date.now()
      return hosts
    }).finally(() => { this.inFlight = undefined })
    return [...await this.inFlight]
  }

  async findByHostId(hostId: string, force = false): Promise<SshHostInfo | null> {
    const hosts = await this.getHosts(force)
    return hosts.find((h) => h.hostId === hostId || h.id === hostId) ?? null
  }

  clear(): void {
    this.cached = []
    this.fetchedAt = 0
  }
}

type RemoteOptions = { pool?: Pick<PersistentSshSessionPool, 'request'>; signal?: AbortSignal }

async function runRemotePythonJson<T extends { ok: boolean; error?: string }>(
  sshAlias: string,
  payload: Record<string, unknown>,
  options: RemoteOptions
): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
  try {
    const data = await (options.pool ?? defaultPool).request(sshAlias, payload, options.signal)
    return { ok: true, data: data as T }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : formatSshError(sshAlias, err) }
  }
}

/** 通过 SSH 只读检查远端目录是否存在并展开 `~`（用户手输路径允许首尾空格与反斜杠容错）。 */
export async function checkRemoteDirectory(
  sshAlias: string,
  rawPath: string,
  options: RemoteOptions = {}
): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  const cleaned = normalizeUserPosixInput(rawPath)
  if (!cleaned || cleaned.includes('\0') || cleaned.includes('\n') || cleaned.includes('\r')) {
    return { ok: false, error: t('enterRemoteDir') }
  }
  if (!cleaned.startsWith('/') && cleaned !== '~' && !cleaned.startsWith('~/')) {
    return { ok: false, error: t('remoteAbsolute') }
  }

  const res = await runRemotePythonJson<{ ok: boolean; path?: string; error?: string }>(
    sshAlias,
    { action: 'check_dir', path: cleaned },
    options
  )

  if (res.ok) {
    if (!res.data.ok || !res.data.path) {
      return { ok: false, error: formatRemoteFsError(res.data.error, 'dir') }
    }
    return { ok: true, path: normalizePosixPath(res.data.path) }
  }

  return { ok: false, error: res.error }
}

export type RemoteStatResult =
  | {
      ok: true
      path: string
      isDir: boolean
      isFile: boolean
      size: number
      mtimeMs: number
    }
  | { ok: false; error: string }

/** 通过只读 SSH 脚本轻量查询远端文件的最新 size 与 mtimeMs，用于 Quick Look 缓存一致性校验。 */
export async function statRemoteFile(
  sshAlias: string,
  targetPath: string,
  options: RemoteOptions = {}
): Promise<RemoteStatResult> {
  const normPath = normalizePosixPath(targetPath)
  if (!normPath || !normPath.startsWith('/')) {
    return { ok: false, error: t('remoteFileInvalid') }
  }

  const res = await runRemotePythonJson<{
    ok: boolean
    path?: string
    isDir?: boolean
    isFile?: boolean
    size?: number
    mtimeMs?: number
    error?: string
  }>(sshAlias, { action: 'stat', path: normPath }, options)

  if (!res.ok) {
    return { ok: false, error: res.error }
  }
  if (!res.data.ok) {
    return { ok: false, error: formatRemoteFsError(res.data.error, 'file') }
  }

  return {
    ok: true,
    path: normalizePosixPath(res.data.path ?? normPath),
    isDir: Boolean(res.data.isDir),
    isFile: res.data.isFile !== false && !res.data.isDir,
    size: Number.isFinite(res.data.size) ? Number(res.data.size) : 0,
    mtimeMs: Number.isFinite(res.data.mtimeMs) ? Number(res.data.mtimeMs) : 0
  }
}

export type SymlinkPrefix = { source: string; target: string }

export type RemoteRealPathResult =
  | {
      ok: true
      path: string
      realPath: string
      homeDir: string
      homeRealPath?: string
      isDir: boolean
      mountedRootRealPath?: string
      symlinkPrefix?: SymlinkPrefix
      symlinkRootDir?: string
    }
  | { ok: false; error: string }

/** 通过只读 SSH 脚本解析远端路径的真实路径 realpath、远端 homeDir / homeRealPath 与软链接目标根目录。 */
export async function resolveRemoteRealPath(
  sshAlias: string,
  targetPath: string,
  options: RemoteOptions & { mountedRoot?: string | null; symlinkPrefix?: SymlinkPrefix } = {}
): Promise<RemoteRealPathResult> {
  const normPath = normalizePosixPath(targetPath)
  if (!normPath || (!normPath.startsWith('/') && normPath !== '~' && !normPath.startsWith('~/'))) {
    return { ok: false, error: t('remoteFileInvalid') }
  }

  const payload: Record<string, unknown> = { action: 'realpath', path: normPath }
  if (options.symlinkPrefix) payload.symlinkPrefix = options.symlinkPrefix
  if (options.mountedRoot) {
    payload.mountedRoot = normalizePosixPath(options.mountedRoot)
  }

  const res = await runRemotePythonJson<{
    ok: boolean
    path?: string
    realPath?: string
    homeDir?: string
    homeRealPath?: string
    isDir?: boolean
    mountedRootRealPath?: string
    symlinkPrefix?: SymlinkPrefix
    symlinkRootDir?: string
    error?: string
  }>(sshAlias, payload, options)

  if (!res.ok) {
    return { ok: false, error: res.error }
  }
  if (!res.data.ok || !res.data.realPath) {
    return { ok: false, error: formatRemoteFsError(res.data.error, 'file') }
  }

  const out: RemoteRealPathResult = {
    ok: true,
    path: normalizePosixPath(res.data.path ?? normPath),
    realPath: normalizePosixPath(res.data.realPath),
    homeDir: res.data.homeDir ? normalizePosixPath(res.data.homeDir) : '',
    isDir: Boolean(res.data.isDir)
  }
  if (res.data.homeRealPath) {
    out.homeRealPath = normalizePosixPath(res.data.homeRealPath)
  }
  if (res.data.mountedRootRealPath) {
    out.mountedRootRealPath = normalizePosixPath(res.data.mountedRootRealPath)
  }
  if (res.data.symlinkRootDir) {
    if (res.data.symlinkPrefix) out.symlinkPrefix = res.data.symlinkPrefix
    out.symlinkRootDir = normalizePosixPath(res.data.symlinkRootDir)
  }
  return out
}

export type ReadRemoteFileResult =
  | {
      ok: true
      path: string
      size: number
      mtimeMs: number
      data: Buffer
    }
  | {
      ok: false
      tooLarge?: boolean
      isDir?: boolean
      size?: number
      error: string
    }

/** 通过安全只读 SSH 脚本按需拉取远端原文件字节（默认限 25 MiB），供 macOS Quick Look 无损预览使用。 */
export async function readRemoteFileBuffer(
  sshAlias: string,
  targetPath: string,
  options: RemoteOptions & { maxBytes?: number } = {}
): Promise<ReadRemoteFileResult> {
  const normPath = normalizePosixPath(targetPath)
  if (!normPath || !normPath.startsWith('/')) {
    return { ok: false, error: t('remoteFileInvalid') }
  }
  const maxBytes = Math.max(1, Math.min(options.maxBytes ?? MAX_REMOTE_QUICKLOOK_BYTES, MAX_REMOTE_QUICKLOOK_BYTES))

  const res = await runRemotePythonJson<{
    ok: boolean
    path?: string
    isDir?: boolean
    size?: number
    mtimeMs?: number
    tooLarge?: boolean
    dataBase64?: string
    error?: string
  }>(
    sshAlias,
    { action: 'read_raw', path: normPath, maxBytes },
    options
  )

  if (!res.ok) {
    return { ok: false, error: res.error }
  }
  if (!res.data.ok) {
    return { ok: false, error: formatRemoteFsError(res.data.error, 'file') }
  }
  if (res.data.isDir) {
    return { ok: false, isDir: true, error: t('remoteFolderQuickLook') }
  }
  const size = Number.isFinite(res.data.size) ? Number(res.data.size) : 0
  const mtimeMs = Number.isFinite(res.data.mtimeMs) ? Number(res.data.mtimeMs) : 0
  if (res.data.tooLarge || size > maxBytes) {
    const limitMb = Math.round(maxBytes / (1024 * 1024))
    return {
      ok: false,
      tooLarge: true,
      size,
      error: t('downloadLimit', limitMb)
    }
  }
  const data = Buffer.from(res.data.dataBase64 ?? '', 'base64')
  return {
    ok: true,
    path: normalizePosixPath(res.data.path ?? normPath),
    size,
    mtimeMs,
    data
  }
}

interface RawRemoteDirEntry {
  name: string
  path: string
  isDir: boolean
  isSymlink: boolean
  size: number
  mtimeMs: number
}

/** 通过 SSH 只读列出一级远端目录，支持真实 `offset` + 512 KiB 字节预算分页，完整保留真实 POSIX 文件名。 */
export async function listRemoteDirectory(
  sshAlias: string,
  hostId: string,
  rootKey: string,
  dirPath: string,
  options: RemoteOptions & {
    variant: ThemeVariant
    showHidden: boolean
    excludePatterns: readonly string[]
    limit?: number
    offset?: number
    maxResponseBytes?: number
    iconResolver: IconThemeResolver
    workspaces: readonly WorkspaceInfo[]
  }
): Promise<DirectoryListing> {
  const normDir = normalizePosixPath(dirPath)
  const limit = Math.max(1, Math.min(Math.floor(options.limit ?? DEFAULT_DIR_LIMIT), MAX_DIR_PAGE_LIMIT))
  const offset = Math.max(0, Math.floor(options.offset ?? 0))

  const res = await runRemotePythonJson<{
    ok: boolean
    path?: string
    entries?: RawRemoteDirEntry[]
    totalCount?: number
    offset?: number
    error?: string
  }>(
    sshAlias,
    {
      action: 'list',
      path: normDir,
      showHidden: options.showHidden,
      excludePatterns: [...options.excludePatterns],
      offset,
      limit
    },
    options
  )

  if (!res.ok) {
    return {
      path: normDir,
      hostId,
      rootKey,
      entries: [],
      truncated: false,
      totalCount: 0,
      offset,
      nextOffset: offset,
      hasMore: false,
      error: res.error
    }
  }

  if (!res.data.ok) {
    return {
      path: normDir,
      hostId,
      rootKey,
      entries: [],
      truncated: false,
      totalCount: 0,
      offset,
      nextOffset: offset,
      hasMore: false,
      error: formatRemoteFsError(res.data.error, 'dir')
    }
  }

  const resolvedDir = res.data.path ? normalizePosixPath(res.data.path) : normDir
  const rawEntries = Array.isArray(res.data.entries) ? res.data.entries : []
  const built: TreeEntry[] = []

  for (const item of rawEntries) {
    if (!item || typeof item.name !== 'string' || !item.name) continue
    if (!options.showHidden && item.name.startsWith('.')) continue
    if (isNameExcluded(item.name, options.excludePatterns)) continue
    const fullPosix = normalizePosixPath(item.path || path.posix.join(resolvedDir, item.name))
    built.push(
      buildTreeEntry(
        fullPosix,
        item.name,
        Boolean(item.isDir),
        Boolean(item.isSymlink),
        Number.isFinite(item.size) ? item.size : 0,
        Number.isFinite(item.mtimeMs) ? item.mtimeMs : 0,
        options.iconResolver,
        options.variant,
        options.workspaces,
        { hostId, rootKey }
      )
    )
  }

  // 若远端脚本已按 offset 切片，直接使用远端排序结果；否则（如未返回 offset 的旧桩数据）本地排序并按 offset 切片
  const serverPaged = typeof res.data.offset === 'number' && res.data.offset === offset
  let pageSource: TreeEntry[]
  let totalCount: number
  if (serverPaged) {
    pageSource = built
    totalCount =
      typeof res.data.totalCount === 'number' && res.data.totalCount >= offset + built.length
        ? res.data.totalCount
        : offset + built.length
  } else {
    built.sort(compareTreeEntries)
    totalCount =
      typeof res.data.totalCount === 'number' && res.data.totalCount >= built.length
        ? res.data.totalCount
        : built.length
    pageSource = built.slice(offset, offset + limit)
  }

  const paged = applyDirectoryByteBudget(pageSource, {
    baseOffset: offset,
    totalCount,
    limit,
    maxResponseBytes: options.maxResponseBytes
  })

  return {
    path: resolvedDir,
    hostId,
    rootKey,
    entries: paged.entries,
    truncated: paged.truncated,
    totalCount: paged.totalCount,
    offset: paged.offset,
    nextOffset: paged.nextOffset,
    hasMore: paged.hasMore
  }
}

const lastScaledImage = new WeakMap<NonNullable<RemoteOptions['pool']>, {
  alias: string
  path: string
  version: [number, string, string]
  dataUri: string
}>()

export function forgetPreview(pool: NonNullable<RemoteOptions['pool']>, alias: string, remotePath: string): void {
  const cached = lastScaledImage.get(pool)
  if (cached?.alias === alias && cached.path === remotePath) lastScaledImage.delete(pool)
}

/** 通过 SSH 安全只读拉取远端文件预览（文本 ≤ 256 KB，图片 ≤ 12 MiB，大二进制仅读元信息）。 */
export async function readRemotePreviewPayload(
  sshAlias: string,
  hostId: string,
  targetPath: string,
  options: RemoteOptions & {
    hostLabel?: string
    variant: ThemeVariant
    iconResolver: IconThemeResolver
    workspaces: readonly WorkspaceInfo[]
    scaleImageOptions?: ScaleImageOptions
  }
): Promise<PreviewPayload> {
  const normPath = normalizePosixPath(targetPath)
  const name = path.posix.basename(normPath) || normPath
  const iconKey = options.iconResolver.resolveFileIconKey(name, options.variant)
  const matched = matchWorkspaceForHost(normPath, hostId, options.workspaces)

  const ext = path.posix.extname(name).toLowerCase()
  const lowerName = name.toLowerCase()
  const isImage = Boolean(IMAGE_MIME_BY_EXT[ext])
  const isPdf = PDF_EXTS.has(ext)
  const isMarkdown = MARKDOWN_EXTS.has(ext)
  const isHtml = HTML_EXTS.has(ext)
  const knownCodeLang = CODE_LANG_BY_EXT[ext] ?? (TEXT_EXACT_NAMES.has(lowerName) ? 'text' : undefined)

  const mode = isImage ? 'image' : isPdf ? 'stat' : 'text'
  const isTable = knownCodeLang === 'csv' || knownCodeLang === 'tsv'
  const maxBytes = isImage ? MAX_REMOTE_IMAGE_BYTES : isTable ? MAX_TABLE_READ_BYTES : MAX_TEXT_PREVIEW_BYTES

  const pool = options.pool ?? defaultPool
  const cached = isImage && !options.scaleImageOptions ? lastScaledImage.get(pool) : undefined
  const previous = cached?.alias === sshAlias && cached.path === normPath ? cached : undefined

  const res = await runRemotePythonJson<{
    ok: boolean
    path?: string
    isDir?: boolean
    size?: number
    mtimeMs?: number
    unchanged?: boolean
    imageVersion?: [number, string, string]
    tableSummary?: unknown
    truncated?: boolean
    tooLarge?: boolean
    dataBase64?: string
    error?: string
  }>(
    sshAlias,
    { action: 'preview', path: normPath, mode, maxBytes, imageVersion: previous?.version },
    options
  )

  const base = {
    path: normPath,
    hostId,
    hostLabel: options.hostLabel ?? sshAlias,
    sshTarget: sshAlias,
    name,
    size: 0,
    mtimeMs: 0,
    iconKey,
    workspaceId: matched?.workspaceId ?? null,
    relativeToWorkspace: matched?.relativePath ?? null
  }

  if (!res.ok) {
    return { ...base, kind: 'binary', error: res.error }
  }
  if (!res.data.ok) {
    return { ...base, kind: 'binary', error: formatRemoteFsError(res.data.error, 'file') }
  }

  const size = Number.isFinite(res.data.size) ? Number(res.data.size) : 0
  const mtimeMs = Number.isFinite(res.data.mtimeMs) ? Number(res.data.mtimeMs) : 0
  const metaBase = { ...base, size, mtimeMs }

  if (res.data.isDir) {
    return {
      ...metaBase,
      kind: 'binary',
      iconKey: options.iconResolver.resolveFolderIconKey(name, false, options.variant),
      error: t('remoteFolderInTree')
    }
  }

  // 1. 图片预览（≤ 12 MiB 拉取，超过 640 KiB 时在 macOS 多档自适应压缩以符合 1 MiB IPC 上限）
  if (isImage) {
    if (res.data.unchanged && previous) {
      return { ...metaBase, kind: 'image', mimeType: 'image/jpeg', dataUri: previous.dataUri, scaledPreview: true }
    }
    const mimeType = IMAGE_MIME_BY_EXT[ext]
    if (res.data.tooLarge || size > MAX_REMOTE_IMAGE_BYTES) {
      return {
        ...metaBase,
        kind: 'image',
        mimeType,
        tooLarge: true,
        tooLargeReason: t('remoteImageLarge')
      }
    }
    const buf = Buffer.from(res.data.dataBase64 ?? '', 'base64')
    if (ext === '.svg') {
      if (buf.length > MAX_INLINE_IMAGE_BYTES) {
        return {
          ...metaBase,
          kind: 'image',
          mimeType,
          tooLarge: true,
          tooLargeReason: t('remoteSvgLarge')
        }
      }
      return {
        ...metaBase,
        kind: 'image',
        mimeType,
        dataUri: sanitizeSvgToDataUri(buf.toString('utf8'))
      }
    }
    if (buf.length <= MAX_INLINE_IMAGE_BYTES) {
      return {
        ...metaBase,
        kind: 'image',
        mimeType,
        dataUri: `data:${mimeType};base64,${buf.toString('base64')}`
      }
    }
    const scaled = await createScaledJpegDataUriFromBuffer(buf, ext, { ...options.scaleImageOptions, signal: options.signal })
    options.signal?.throwIfAborted()
    if (scaled) {
      if (res.data.imageVersion && !options.scaleImageOptions) {
        lastScaledImage.set(pool, { alias: sshAlias, path: normPath, version: res.data.imageVersion, dataUri: scaled })
      }
      return {
        ...metaBase,
        kind: 'image',
        mimeType: 'image/jpeg',
        dataUri: scaled,
        scaledPreview: true
      }
    }
    return {
      ...metaBase,
      kind: 'image',
      mimeType,
      tooLarge: true,
      tooLargeReason: t('remoteImageLimit')
    }
  }

  // 2. PDF
  if (isPdf) {
    return {
      ...metaBase,
      kind: 'pdf',
      mimeType: 'application/pdf',
      pdfThumbAvailable: false
    }
  }

  if (isTable) {
    const bytes = Buffer.from((res.data.dataBase64 ?? '').slice(0, 4 * Math.ceil(maxBytes / 3)), 'base64').subarray(0, maxBytes)
    const preview = tableExcerpt(bytes, size, knownCodeLang)
    const reported = parseTableSummary(res.data.tableSummary)
    return { ...metaBase, kind: 'code', language: knownCodeLang, ...preview,
      ...(reported && size <= maxBytes && { tableSummary: reported }) }
  }

  // 3. Markdown / HTML / 代码 / 纯文本
  const buf = Buffer.from(res.data.dataBase64 ?? '', 'base64')
  const isText = isMarkdown || isHtml || Boolean(knownCodeLang) || isLikelyTextBuffer(buf)
  if (isText) {
    const text = buf.toString('utf8')
    const truncated = Boolean(res.data.truncated) || size > MAX_TEXT_PREVIEW_BYTES
    if (isMarkdown) {
      return { ...metaBase, kind: 'markdown', text, truncated, language: 'markdown' }
    }
    if (isHtml) {
      return { ...metaBase, kind: 'html', text, truncated, language: 'html' }
    }
    return {
      ...metaBase,
      kind: 'code',
      text,
      truncated,
      language: knownCodeLang ?? 'text'
    }
  }

  // 4. 二进制文件
  return {
    ...metaBase,
    kind: 'binary'
  }
}

import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";

/*
 * 共享 token cache 协议（bp CLI 与各语言 SDK 共用）：
 *
 *   - 刷新 OAuth token 不加锁；signin / SSO 刷新不会使旧 refresh_token 和已签发
 *     的 STS 失效，并发刷新只会多调用几次接口。
 *   - 主动刷新的写回持有 <cache>.lock（O_EXCL 原子创建，释放时只删除自己的锁）。
 *     锁已存在且不超过 TOKEN_CACHE_LOCK_STALE_MS（按锁文件 mtime）则跳过写回；
 *     超过则视为残留，删除后再尝试一次。两个进程同时删除残留锁时可能同时写回，
 *     每次写回都是完整文件的原子替换且凭证都有效，因此无害。
 *   - 持锁后重读 cache：文件已不存在（已 logout）则不重建；刷新前读到的基线字段
 *     已变化（其他进程已刷新或重新 login）则放弃写回。
 *   - 写回以磁盘上最新的 JSON 为基底，只覆盖本次更新的顶层字段，其余字段保留
 *     原始 JSON 文本（大整数等不经过浮点转换）；通过同目录临时文件 + rename
 *     原子替换。任何失败都只跳过写回。
 *   - rename 前再次确认锁文件仍存在且内容仍是本进程写入的，并且 cache 仍存在、内容与
 *     持锁重读时逐字节一致；否则（期间发生 login / logout 或锁被他人接管）放弃写回并
 *     删除临时文件，避免复活已 logout 的 cache 或覆盖新 login 的 cache。
 *   - login / logout 优先级最高：先删除 <cache>.lock，再写入或删除 cache，不等锁。
 */

const TOKEN_CACHE_LOCK_SUFFIX = ".lock";
/** 锁文件被视为残留的年龄（写回本身是毫秒级）。 */
const TOKEN_CACHE_LOCK_STALE_MS = 10_000;
/** Windows 下目标文件被临时占用时 rename 的重试上限。 */
const TOKEN_CACHE_RENAME_RETRY_MS = 1_000;
const TOKEN_CACHE_RETRY_PERIOD_MS = 10;
const IS_WINDOWS = process.platform === "win32";

/**
 * 保留原始 JSON 文本的 token cache 对象：key 为解码后的顶层字段名，
 * value 为该字段的原始键文本与原始值文本。
 */
export type RawJsonObject = Map<string, { rawKey: string; rawValue: string }>;

/** 读取到的 token cache：解析后的对象（用于读取字段）与保留原始文本的对象（用于写回）。 */
export interface TokenCacheDocument {
  data: any;
  raw: RawJsonObject;
}

/**
 * commitTokenCacheRefresh 未写回且不视为错误的原因；"superseded" 表示 rename 前发现锁或
 * cache 已被 login / logout 改动。
 */
export type TokenCacheSkipReason = "locked" | "gone" | "changed" | "superseded";

/**
 * 返回 console-login 模式下 loginSession 对应的 cache 路径，
 * 与 bp CLI 的命名规则一致：<cacheDir>/sha1(loginSession).json。
 */
export function loginTokenCachePath(
  cacheDir: string,
  loginSession: string,
): string {
  return path.join(
    cacheDir,
    `${crypto.createHash("sha1").update(loginSession).digest("hex")}.json`,
  );
}

/**
 * 返回 SSO 模式下 (startUrl, sessionName) 对应的 cache 路径，与 bp CLI 的命名规则一致：
 * <cacheDir>/sha1(JSON{"start_url","session_name"}).json。
 */
export function ssoTokenCachePath(
  cacheDir: string,
  startUrl: string,
  sessionName: string,
): string {
  const payload = JSON.stringify({
    start_url: startUrl,
    session_name: sessionName,
  });
  return path.join(
    cacheDir,
    `${crypto.createHash("sha1").update(payload).digest("hex")}.json`,
  );
}

/**
 * 写入 token cache（供 bp login 等写入场景使用）。login 优先级最高：先删除 cache 锁，
 * 再原子替换 cache 文件，不等待其他进程。data 必须是完整的 JSON 对象文本。
 */
export function saveTokenCacheFile(cachePath: string, data: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    parsed = undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(
      `token cache data for '${cachePath}' is not a valid JSON object`,
    );
  }
  fs.mkdirSync(path.dirname(cachePath), { recursive: true, mode: 0o700 });
  removeTokenCacheLock(cachePath);
  writeFileAtomic(cachePath, data);
}

/**
 * 删除 token cache（供 logout 使用）。logout 优先级最高：先删除 cache 锁，
 * 再删除 cache 文件；文件不存在时视为成功。
 */
export function removeTokenCacheFile(cachePath: string): void {
  removeTokenCacheLock(cachePath);
  try {
    fs.unlinkSync(cachePath);
  } catch (err: any) {
    if (err?.code !== "ENOENT") {
      throw err;
    }
  }
}

/**
 * 读取 token cache 文件。文件不存在时抛出 code 为 ENOENT 的原始错误；
 * 内容不是 JSON 对象时抛出解析错误。
 */
export function readTokenCacheDocument(cachePath: string): TokenCacheDocument {
  const text = fs.readFileSync(cachePath, { encoding: "utf-8" });
  return parseTokenCacheDocument(text);
}

export function parseTokenCacheDocument(text: string): TokenCacheDocument {
  const data = JSON.parse(text);
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new Error("token cache is not a JSON object");
  }
  return { data, raw: parseRawJsonObject(text) };
}

/**
 * 持锁把刷新结果写回 cache。
 *
 * baseline 是刷新前读到的 cache；baselineKeys 中任一字段在磁盘上已变化时返回
 * "changed" 且不写入；cache 不存在时返回 "gone"；锁被其他进程持有时返回 "locked"。
 * patch 的值是要写入的 JSON 文本。写入成功返回 undefined；真正的写入失败抛出异常。
 */
export function commitTokenCacheRefresh(
  cachePath: string,
  baseline: RawJsonObject,
  baselineKeys: string[],
  patch: Record<string, string>,
): TokenCacheSkipReason | undefined {
  const lock = acquireTokenCacheLock(cachePath);
  if (!lock) {
    return "locked";
  }
  try {
    let currentBytes: Buffer;
    let current: RawJsonObject;
    try {
      currentBytes = fs.readFileSync(cachePath);
      current = parseTokenCacheDocument(currentBytes.toString("utf-8")).raw;
    } catch (err: any) {
      if (err?.code === "ENOENT") {
        return "gone";
      }
      throw new Error(
        `failed to reload token cache '${cachePath}': ${err?.message}`,
      );
    }
    for (const key of baselineKeys) {
      if (
        !jsonValueEqual(baseline.get(key)?.rawValue, current.get(key)?.rawValue)
      ) {
        return "changed";
      }
    }
    for (const [key, rawValue] of Object.entries(patch)) {
      const existing = current.get(key);
      current.set(key, {
        rawKey: existing ? existing.rawKey : JSON.stringify(key),
        rawValue,
      });
    }
    // rename 前确认期间没有 login / logout：cache 仍是持锁重读时的内容，锁仍归本进程。
    // login / logout 都先删锁，因此锁放在最后检查，使检查到 rename 之间的窗口最小。
    const replaced = writeFileAtomic(
      cachePath,
      serializeRawJsonObject(current),
      () => cacheUnchanged(cachePath, currentBytes) && lock.isHeld(),
    );
    return replaced ? undefined : "superseded";
  } finally {
    lock.release();
  }
}

/** 以 RFC 3339（UTC，秒级精度）格式化时间，与 bp CLI 写入的格式一致。 */
export function formatRfc3339(timeMs: number): string {
  return new Date(timeMs).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * 按 bp CLI 的存储方式生成 access_token 的 JSON 文本：内容本身是 JSON 时原样保存，
 * 否则保存为 JSON 字符串。
 */
export function accessTokenToJson(accessToken: unknown): string {
  if (typeof accessToken === "string") {
    try {
      JSON.parse(accessToken);
      return accessToken;
    } catch {
      return JSON.stringify(accessToken);
    }
  }
  return JSON.stringify(accessToken);
}

interface TokenCacheLock {
  /** 锁文件仍存在且内容仍是本进程写入的。 */
  isHeld(): boolean;
  release(): void;
}

/** cache 文件仍存在且与 expected 逐字节一致。 */
function cacheUnchanged(cachePath: string, expected: Buffer): boolean {
  try {
    return fs.readFileSync(cachePath).equals(expected);
  } catch {
    return false;
  }
}

function tokenCacheLockPath(cachePath: string): string {
  return `${cachePath}${TOKEN_CACHE_LOCK_SUFFIX}`;
}

function removeTokenCacheLock(cachePath: string): void {
  try {
    fs.unlinkSync(tokenCacheLockPath(cachePath));
  } catch {
    // 锁不存在或无法删除都不影响 login / logout。
  }
}

/**
 * 以 O_EXCL 创建锁文件，不等待。锁已存在且未超过 TOKEN_CACHE_LOCK_STALE_MS 时返回
 * undefined；超过则删除残留锁后再试一次。其他创建失败抛出异常。
 */
function acquireTokenCacheLock(cachePath: string): TokenCacheLock | undefined {
  const lockPath = tokenCacheLockPath(cachePath);
  const lock = createTokenCacheLock(lockPath);
  if (lock) {
    return lock;
  }
  try {
    const stat = fs.statSync(lockPath);
    if (Date.now() - stat.mtimeMs <= TOKEN_CACHE_LOCK_STALE_MS) {
      return undefined;
    }
  } catch {
    // 锁刚被释放：直接再试一次。
  }
  // 残留锁（或刚被释放）：删除后再试一次；其他进程同时删除也无害。
  try {
    fs.unlinkSync(lockPath);
  } catch {
    // 忽略不存在等错误。
  }
  return createTokenCacheLock(lockPath);
}

function createTokenCacheLock(lockPath: string): TokenCacheLock | undefined {
  const token = crypto.randomBytes(16).toString("hex");
  const content = JSON.stringify({
    token,
    pid: process.pid,
    host: os.hostname(),
    created_at: formatRfc3339(Date.now()),
  });
  let fd: number;
  try {
    fd = fs.openSync(lockPath, "wx", 0o600);
  } catch (err: any) {
    // Windows 上删除中的锁文件可能短暂返回 EPERM / EACCES，也按占用处理。
    if (
      err?.code === "EEXIST" ||
      (IS_WINDOWS && (err?.code === "EPERM" || err?.code === "EACCES"))
    ) {
      return undefined;
    }
    throw new Error(
      `failed to create token cache lock '${lockPath}': ${err?.message}`,
    );
  }
  try {
    fs.writeSync(fd, content);
    fs.closeSync(fd);
  } catch (err: any) {
    try {
      fs.closeSync(fd);
    } catch {
      // 已关闭。
    }
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // 忽略。
    }
    throw new Error(
      `failed to write token cache lock '${lockPath}': ${err?.message}`,
    );
  }
  // content 含随机 token，锁文件内容与之完全一致即说明锁仍归本进程。
  const isHeld = (): boolean => {
    try {
      return fs.readFileSync(lockPath, { encoding: "utf-8" }) === content;
    } catch {
      return false;
    }
  };
  return {
    isHeld,
    // 仅删除自己创建的锁文件。
    release() {
      if (!isHeld()) {
        return;
      }
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // 锁已被删除。
      }
    },
  };
}

/**
 * 通过同目录临时文件 + rename 替换 targetPath，权限为 0600。
 * 不会先删除目标文件，避免出现 cache 缺失窗口；失败时删除自己的临时文件。
 * beforeRename 在临时文件写好、rename 之前调用；返回 false 时删除临时文件、不替换并返回
 * false。替换成功返回 true。
 */
function writeFileAtomic(
  targetPath: string,
  data: string,
  beforeRename?: () => boolean,
): boolean {
  const dir = path.dirname(targetPath);
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp-${crypto.randomBytes(8).toString("hex")}`,
  );
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmpPath, "wx", 0o600);
    if (!IS_WINDOWS) {
      fs.fchmodSync(fd, 0o600);
    }
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    if (beforeRename && !beforeRename()) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // 忽略。
      }
      return false;
    }
    renameReplace(tmpPath, targetPath);
  } catch (err: any) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // 忽略。
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // 临时文件可能未创建。
    }
    throw new Error(`failed to replace '${targetPath}': ${err?.message}`);
  }
  // rename 已生效；目录同步失败只影响掉电持久性，忽略。
  syncDir(dir);
  return true;
}

/** Windows 上对目标文件被其他进程短暂打开导致的失败做有界重试。 */
function renameReplace(from: string, to: string): void {
  const deadline = Date.now() + TOKEN_CACHE_RENAME_RETRY_MS;
  for (;;) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      if (!IS_WINDOWS || Date.now() >= deadline) {
        throw err;
      }
      Atomics.wait(
        new Int32Array(new SharedArrayBuffer(4)),
        0,
        0,
        TOKEN_CACHE_RETRY_PERIOD_MS,
      );
    }
  }
}

function syncDir(dir: string): void {
  if (IS_WINDOWS) {
    return;
  }
  try {
    const fd = fs.openSync(dir, "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // 忽略。
  }
}

/** 按 JSON 语义比较两段原始 JSON 文本（忽略字符串外的空白）。 */
function jsonValueEqual(a?: string, b?: string): boolean {
  if (a === undefined || b === undefined) {
    return a === b;
  }
  return compactJson(a) === compactJson(b);
}

function compactJson(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === "\\") {
        out += text[++i] ?? "";
      } else if (ch === '"') {
        inString = false;
      }
    } else if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r") {
      out += ch;
    }
  }
  return out;
}

/**
 * 把已通过 JSON.parse 校验的顶层 JSON 对象文本拆分为“字段名 → 原始文本”，
 * 不解析字段值本身，从而原样保留大整数等无法经 JS number 无损表示的内容。
 * 重复字段名按 JSON.parse 语义取最后一个值。
 */
function parseRawJsonObject(text: string): RawJsonObject {
  const result: RawJsonObject = new Map();
  let i = skipWhitespace(text, 0);
  if (text[i] !== "{") {
    throw new Error("token cache is not a JSON object");
  }
  i = skipWhitespace(text, i + 1);
  if (text[i] === "}") {
    return result;
  }
  for (;;) {
    const keyStart = i;
    i = scanString(text, i);
    const rawKey = text.slice(keyStart, i);
    i = skipWhitespace(text, i);
    if (text[i] !== ":") {
      throw new Error("token cache is not a JSON object");
    }
    i = skipWhitespace(text, i + 1);
    const valueStart = i;
    i = scanValue(text, i);
    result.set(JSON.parse(rawKey), {
      rawKey,
      rawValue: text.slice(valueStart, i),
    });
    i = skipWhitespace(text, i);
    if (text[i] === ",") {
      i = skipWhitespace(text, i + 1);
      continue;
    }
    if (text[i] === "}") {
      return result;
    }
    throw new Error("token cache is not a JSON object");
  }
}

function skipWhitespace(text: string, i: number): number {
  while (i < text.length && /\s/.test(text[i])) {
    i++;
  }
  return i;
}

/** text[i] 是开头的双引号，返回结尾双引号之后的位置。 */
function scanString(text: string, i: number): number {
  i++;
  while (i < text.length && text[i] !== '"') {
    i += text[i] === "\\" ? 2 : 1;
  }
  return i + 1;
}

function scanValue(text: string, i: number): number {
  const ch = text[i];
  if (ch === '"') {
    return scanString(text, i);
  }
  if (ch === "{" || ch === "[") {
    let depth = 0;
    while (i < text.length) {
      const c = text[i];
      if (c === '"') {
        i = scanString(text, i);
        continue;
      }
      if (c === "{" || c === "[") {
        depth++;
      } else if (c === "}" || c === "]") {
        depth--;
        if (depth === 0) {
          return i + 1;
        }
      }
      i++;
    }
    return i;
  }
  while (i < text.length && !/[\s,}\]]/.test(text[i])) {
    i++;
  }
  return i;
}

function serializeRawJsonObject(obj: RawJsonObject): string {
  const lines: string[] = [];
  for (const { rawKey, rawValue } of obj.values()) {
    lines.push(`  ${rawKey}: ${rawValue}`);
  }
  return lines.length === 0 ? "{}" : `{\n${lines.join(",\n")}\n}`;
}

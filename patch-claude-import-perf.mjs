/**
 * Speed up Claude Code session-import discovery:
 * 1. Disk-persisted fingerprint cache (~/.dsh/dsh-host/claude-import-index-v1.json)
 *    survives Host restarts and 15-min idle releases.
 * 2. Head+tail fast reader (64 KB + 64 KB) for large .jsonl files (> 256 KB),
 *    falling back to full streaming readCandidate only when metadata is incomplete.
 * 3. Concurrent stat + mtime-descending scan (concurrency 8), shared cwd validation
 *    cache, and 5s scan memoization for rapid pagination / tab switching.
 */
export function patchClaudeImportPerf(source, replace) {
  const helper = `
import * as dshClaudeImportFs from "node:fs/promises";
import * as dshClaudeImportOs from "node:os";
import * as dshClaudeImportPath from "node:path";

const DSH_CLAUDE_IMPORT_CACHE_VERSION = 1;
const DSH_CLAUDE_FAST_THRESHOLD_BYTES = 256 * 1024;
const DSH_CLAUDE_SLICE_BYTES = 64 * 1024;
const DSH_CLAUDE_SCAN_MEMO_MS = 5000;

function dshClaudeImportCachePath(environment) {
  const dataDir = environment?.CODEXHOST_DATA_DIR
    ? dshClaudeImportPath.resolve(environment.CODEXHOST_DATA_DIR)
    : dshClaudeImportPath.join(dshClaudeImportOs.homedir(), ".dsh", "dsh-host");
  return dshClaudeImportPath.join(dataDir, "claude-import-index-v1.json");
}

function dshSameClaudeDiskFingerprint(left, right) {
  return Boolean(
    left && right
    && left.size === right.size
    && Math.trunc(left.mtimeMs) === Math.trunc(right.mtimeMs)
  );
}
`;

  source = helper + '\n' + source

  const oldIndex = `var ClaudeSessionImportIndex = class {
  #directory;
  #cache = /* @__PURE__ */ new Map();
  #listing;
  constructor(environment) {
    this.#directory = claudeProjectsDirectory2(environment);
  }
  list(signal) {
    this.#listing ??= this.#scan(signal).finally(() => {
      this.#listing = void 0;
    });
    return this.#listing;
  }
  async #scan(signal) {
    const next = /* @__PURE__ */ new Map();
    const identities = /* @__PURE__ */ new Set();
    const sources = [];
    for (const file2 of await sessionFiles(this.#directory, signal)) {
      signal.throwIfAborted();
      try {
        const fingerprint = await stat2(file2);
        const cached2 = this.#cache.get(file2);
        const source = cached2 && sameFileFingerprint(cached2.fingerprint, fingerprint) ? cached2.source : await readCandidate(file2, signal);
        if (!source)
          continue;
        if (!(await stat2(source.candidate.cwd)).isDirectory())
          continue;
        if (identities.has(source.candidate.nativeSessionId)) {
          throw new Error("Claude Code Session identity is ambiguous across files");
        }
        identities.add(source.candidate.nativeSessionId);
        next.set(file2, { fingerprint, source });
        sources.push(source);
      } catch (error52) {
        if (!isMissingFileError(error52) && !(error52 instanceof SessionImportChangedError))
          throw error52;
      }
    }
    this.#cache = next;
    return structuredClone(sources.sort((left, right) => right.candidate.updatedAt - left.candidate.updatedAt));
  }`;

  const newIndex = `async function dshFastReadClaudeCandidate(file2, before, signal) {
  if (before.size <= DSH_CLAUDE_FAST_THRESHOLD_BYTES)
    return void 0;
  const nativeSessionId = path4.basename(file2, ".jsonl");
  if (!external_exports.uuid().safeParse(nativeSessionId).success)
    return null;
  let handle;
  let headText = "";
  let tailText = "";
  try {
    handle = await dshClaudeImportFs.open(file2, "r");
    const headBuf = Buffer.allocUnsafe(DSH_CLAUDE_SLICE_BYTES);
    const tailOffset = Math.max(0, before.size - DSH_CLAUDE_SLICE_BYTES);
    const tailBuf = Buffer.allocUnsafe(before.size - tailOffset);
    const [headRes, tailRes] = await Promise.all([
      handle.read(headBuf, 0, headBuf.length, 0),
      handle.read(tailBuf, 0, tailBuf.length, tailOffset),
    ]);
    headText = headBuf.subarray(0, headRes.bytesRead).toString("utf8");
    tailText = tailBuf.subarray(0, tailRes.bytesRead).toString("utf8");
  } catch {
    return void 0;
  } finally {
    await handle?.close().catch(() => {});
  }
  signal.throwIfAborted();
  const headLines = headText.split(/\\r?\\n/);
  if (headLines.length > 1) headLines.pop();
  const tailLines = tailText.split(/\\r?\\n/);
  if (tailLines.length > 1) tailLines.shift();
  let cwd = null;
  let customTitle = null;
  let generatedTitle = null;
  let firstPrompt = null;
  let hasConversation = false;
  const inspectLine = (line, captureFirstPrompt) => {
    if (!line || !line.trim()) return true;
    let entry;
    try { entry = JSON.parse(line); } catch { return true; }
    if (!isRecord5(entry)) return true;
    if (typeof entry.sessionId === "string" && entry.sessionId !== nativeSessionId) return false;
    if (entry.isSidechain === true) return true;
    if (typeof entry.cwd === "string" && path4.isAbsolute(entry.cwd)) cwd = entry.cwd;
    if (entry.type === "custom-title") customTitle = cleanText(entry.customTitle);
    else if (entry.type === "ai-title") generatedTitle = cleanText(entry.aiTitle);
    else if (entry.type === "summary") generatedTitle = cleanText(entry.summary) ?? generatedTitle;
    else if (entry.type === "user" || entry.type === "assistant") {
      hasConversation = true;
      if (captureFirstPrompt && !firstPrompt && entry.type === "user") firstPrompt = userText(entry.message);
    }
    return true;
  };
  for (const line of headLines) if (!inspectLine(line, true)) return null;
  for (const line of tailLines) if (!inspectLine(line, false)) return null;
  if (!hasConversation || !cwd || (!customTitle && !generatedTitle && !firstPrompt))
    return void 0;
  const after = await stat2(file2);
  if (!sameFileFingerprint(before, after))
    throw new SessionImportChangedError(CLAUDE_SESSION_CHANGED);
  const resolvedCwd = await realpath3(cwd);
  if (!(await stat2(resolvedCwd)).isDirectory())
    return null;
  const candidate = sessionImportCandidate({
    nativeSessionId,
    title: customTitle ?? generatedTitle ?? firstPrompt,
    updatedAt: before.mtimeMs,
    cwd: resolvedCwd,
  });
  const nativeRef = nativeSessionRefSchema.safeParse({
    harnessId: "claude-code",
    nativeSessionId,
    formatVersion: 1,
  });
  return candidate && nativeRef.success ? { candidate, nativeRef: nativeRef.data } : null;
}
var ClaudeSessionImportIndex = class {
  #directory;
  #environment;
  #cache = /* @__PURE__ */ new Map();
  #diskLoaded = false;
  #lastScanAt = 0;
  #lastResult = null;
  #listing;
  constructor(environment) {
    this.#environment = environment ?? process.env;
    this.#directory = claudeProjectsDirectory2(this.#environment);
  }
  async #loadDiskCache() {
    if (this.#diskLoaded) return;
    this.#diskLoaded = true;
    try {
      const raw = JSON.parse(await dshClaudeImportFs.readFile(dshClaudeImportCachePath(this.#environment), "utf8"));
      if (raw?.version !== DSH_CLAUDE_IMPORT_CACHE_VERSION || !raw.entries || typeof raw.entries !== "object") return;
      for (const [file2, entry] of Object.entries(raw.entries)) {
        if (!entry || typeof entry !== "object" || !entry.fingerprint || !entry.source?.candidate?.nativeSessionId) continue;
        this.#cache.set(file2, {
          fingerprint: { size: Number(entry.fingerprint.size), mtimeMs: Number(entry.fingerprint.mtimeMs) },
          source: entry.source,
        });
      }
    } catch {}
  }
  async #saveDiskCache(entriesMap) {
    try {
      const filePath = dshClaudeImportCachePath(this.#environment);
      await dshClaudeImportFs.mkdir(dshClaudeImportPath.dirname(filePath), { recursive: true });
      const entries = {};
      for (const [file2, item] of entriesMap.entries()) {
        if (!item?.source) continue;
        entries[file2] = {
          fingerprint: { size: item.fingerprint.size, mtimeMs: item.fingerprint.mtimeMs },
          source: item.source,
        };
      }
      const tmp = filePath + "." + process.pid + "." + Date.now() + ".tmp";
      await dshClaudeImportFs.writeFile(tmp, JSON.stringify({ version: DSH_CLAUDE_IMPORT_CACHE_VERSION, entries }), "utf8");
      await dshClaudeImportFs.rename(tmp, filePath);
    } catch {}
  }
  list(signal) {
    if (this.#lastResult && Date.now() - this.#lastScanAt < DSH_CLAUDE_SCAN_MEMO_MS) {
      return Promise.resolve(structuredClone(this.#lastResult));
    }
    this.#listing ??= this.#scan(signal).finally(() => {
      this.#listing = void 0;
    });
    return this.#listing;
  }
  async #scan(signal) {
    await this.#loadDiskCache();
    const files = await sessionFiles(this.#directory, signal);
    const statEntries = [];
    const statWorkers = Math.min(16, files.length);
    let statCursor = 0;
    await Promise.all(Array.from({ length: statWorkers }, async () => {
      while (statCursor < files.length) {
        signal.throwIfAborted();
        const file2 = files[statCursor++];
        try {
          const fingerprint = await stat2(file2);
          if (fingerprint.isFile() && fingerprint.size > 0) statEntries.push({ file2, fingerprint });
        } catch (error52) {
          if (!isMissingFileError(error52)) throw error52;
        }
      }
    }));
    statEntries.sort((left, right) => right.fingerprint.mtimeMs - left.fingerprint.mtimeMs);
    const cwdDirCache = /* @__PURE__ */ new Map();
    const hasValidCwd = async (cwd) => {
      if (cwdDirCache.has(cwd)) return cwdDirCache.get(cwd);
      const ok = await stat2(cwd).then((s) => s.isDirectory(), () => false);
      cwdDirCache.set(cwd, ok);
      return ok;
    };
    const results = new Array(statEntries.length);
    let dirty = statEntries.length !== this.#cache.size;
    let cursor = 0;
    const workers = Math.min(8, statEntries.length);
    await Promise.all(Array.from({ length: workers }, async () => {
      while (cursor < statEntries.length) {
        signal.throwIfAborted();
        const index = cursor++;
        const { file2, fingerprint } = statEntries[index];
        try {
          const cached2 = this.#cache.get(file2);
          let source;
          if (cached2 && dshSameClaudeDiskFingerprint(cached2.fingerprint, fingerprint)) {
            source = cached2.source;
          } else {
            dirty = true;
            const fast = await dshFastReadClaudeCandidate(file2, fingerprint, signal);
            source = fast !== void 0 ? fast : await readCandidate(file2, signal);
          }
          if (!source) continue;
          if (!(await hasValidCwd(source.candidate.cwd))) continue;
          results[index] = { file2, fingerprint, source };
        } catch (error52) {
          if (!isMissingFileError(error52) && !(error52 instanceof SessionImportChangedError))
            throw error52;
        }
      }
    }));
    const next = /* @__PURE__ */ new Map();
    const identities = /* @__PURE__ */ new Set();
    const sources = [];
    for (const item of results) {
      if (!item) continue;
      if (identities.has(item.source.candidate.nativeSessionId)) {
        throw new Error("Claude Code Session identity is ambiguous across files");
      }
      identities.add(item.source.candidate.nativeSessionId);
      next.set(item.file2, { fingerprint: item.fingerprint, source: item.source });
      sources.push(item.source);
    }
    this.#cache = next;
    sources.sort((left, right) => right.candidate.updatedAt - left.candidate.updatedAt);
    this.#lastResult = sources;
    this.#lastScanAt = Date.now();
    if (dirty) void this.#saveDiskCache(next);
    return structuredClone(sources);
  }`;

  return replace(source, oldIndex, newIndex, 'disk-cached concurrent head/tail Claude Code session import index')
}

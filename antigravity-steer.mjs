import { writeFileSync as dshAgySteerWriteFileSync, unlinkSync as dshAgySteerUnlinkSync } from 'node:fs';
import * as dshAgySteerFs from 'node:fs/promises';
import dshAgySteerPath from 'node:path';

export const DSH_AGY_STEER_HOOK_CLIENT = String.raw`
"use strict";
const fs = require("node:fs");
const http = require("node:http");

const event = process.argv[2] || "PreInvocation";
const endpoint = process.env.CODEXHOST_AGY_STEER_URL || "";
const token = process.env.CODEXHOST_AGY_QUESTION_TOKEN || "";
const flagPath = process.env.CODEXHOST_AGY_STEER_FLAG || "";

let responded = false;
function respond(obj) {
  if (responded) return;
  responded = true;
  process.stdout.write(JSON.stringify(obj));
}

// Fast path: skip HTTP round-trip on PreInvocation/PostInvocation when no steer is queued.
// On Stop we still notify the bridge so it marks the turn finalized and stops accepting late steers.
if (event !== "Stop" && flagPath && !fs.existsSync(flagPath)) {
  respond({});
  process.exit(0);
}

let raw = "";
let overflow = false;
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  if (overflow) return;
  raw += chunk;
  if (Buffer.byteLength(raw) > 131072) {
    overflow = true;
    raw = "";
  }
});

process.stdin.on("end", () => {
  let conversationId = "";
  if (!overflow && raw) {
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed?.conversationId === "string") conversationId = parsed.conversationId;
    } catch {}
  }
  let target;
  try {
    target = new URL(endpoint);
    if (target.protocol !== "http:" || target.hostname !== "127.0.0.1" || target.pathname !== "/steer/pop" || !token) {
      respond({});
      return;
    }
  } catch {
    respond({});
    return;
  }
  const body = Buffer.from(JSON.stringify({ event, conversationId }), "utf8");
  const req = http.request({
    hostname: "127.0.0.1",
    port: Number(target.port),
    path: "/steer/pop",
    method: "POST",
    timeout: 3000,
    headers: {
      "content-type": "application/json",
      "content-length": String(body.length),
      "authorization": "Bearer " + token,
      "connection": "close",
    },
  }, (res) => {
    const chunks = [];
    let size = 0;
    res.on("data", (chunk) => {
      size += chunk.length;
      if (size <= 262144) chunks.push(chunk);
    });
    res.on("end", () => {
      if (res.statusCode !== 200 || size > 262144) {
        respond({});
        return;
      }
      let messages = [];
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (Array.isArray(parsed?.messages)) {
          messages = parsed.messages.filter((m) => typeof m === "string" && m.trim().length > 0);
        }
      } catch {}
      if (messages.length === 0) {
        respond({});
        return;
      }
      if (event === "Stop") {
        respond({
          decision: "continue",
          reason: "[User follow-up message received while finishing turn]:\n" + messages.join("\n\n"),
        });
        return;
      }
      const injectSteps = messages.map((text) => ({ userMessage: text }));
      respond(event === "PostInvocation"
        ? { injectSteps, terminationBehavior: "force_continue" }
        : { injectSteps });
    });
  });
  req.on("timeout", () => { req.destroy(); respond({}); });
  req.on("error", () => respond({}));
  req.end(body);
});
`;

export class DshAntigravitySteerBridge {
  #directory;
  #flagPath;
  #clientPath;
  #queue = [];
  #stopped = false;
  #stopHookFinalized = false;

  constructor(directory) {
    this.#directory = directory;
    this.#flagPath = dshAgySteerPath.join(directory, 'steer-pending.flag');
    this.#clientPath = dshAgySteerPath.join(directory, 'steer-hook.cjs');
  }

  get canSteer() {
    return !this.#stopped && !this.#stopHookFinalized;
  }

  get flagPath() {
    return this.#flagPath;
  }

  get clientPath() {
    return this.#clientPath;
  }

  enqueue(text) {
    if (!this.canSteer) return false;
    if (typeof text !== 'string' || text.trim().length === 0) return false;
    this.#queue.push(text);
    try {
      dshAgySteerWriteFileSync(this.#flagPath, '1', 'utf8');
    } catch {}
    return true;
  }

  pop(event, conversationId, expectedConversationId) {
    if (this.#stopped) return { messages: [] };
    if (expectedConversationId && conversationId && conversationId !== expectedConversationId) {
      return { messages: [] };
    }
    if (this.#queue.length === 0) {
      if (event === 'Stop') this.#stopHookFinalized = true;
      try { dshAgySteerUnlinkSync(this.#flagPath); } catch {}
      return { messages: [] };
    }
    const messages = this.#queue.splice(0);
    try { dshAgySteerUnlinkSync(this.#flagPath); } catch {}
    return { messages };
  }

  stop() {
    this.#stopped = true;
    this.#queue.length = 0;
    try { dshAgySteerUnlinkSync(this.#flagPath); } catch {}
  }

  async dispose() {
    this.stop();
    await Promise.all([
      dshAgySteerFs.rm(this.#flagPath, { force: true }).catch(() => {}),
      dshAgySteerFs.rm(this.#clientPath, { force: true }).catch(() => {}),
    ]);
  }
}

export async function dshSetupAntigravitySteerBridge({
  directory,
  port,
  bridgeEnvironment,
  nodePath = process.execPath,
  platform = process.platform,
}) {
  const steer = new DshAntigravitySteerBridge(directory);
  await dshAgySteerFs.rm(steer.flagPath, { force: true }).catch(() => {});
  await dshAgySteerFs.writeFile(steer.clientPath, DSH_AGY_STEER_HOOK_CLIENT, { encoding: 'utf8', mode: 384 });
  if (bridgeEnvironment && typeof bridgeEnvironment === 'object') {
    bridgeEnvironment.CODEXHOST_AGY_STEER_URL = `http://127.0.0.1:${port}/steer/pop`;
    bridgeEnvironment.CODEXHOST_AGY_STEER_CLIENT = `"${steer.clientPath.replaceAll('\\', '/')}"`;
    bridgeEnvironment.CODEXHOST_AGY_STEER_FLAG = steer.flagPath;
  }
  const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
  const baseCommand = platform === 'win32' && bridgeEnvironment
    ? '%CODEXHOST_AGY_QUESTION_NODE% %CODEXHOST_AGY_STEER_CLIENT%'
    : `${quote(nodePath)} ${quote(steer.clientPath)}`;
  const hooks = {
    'dsh-antigravity-steer': {
      PreInvocation: [{ type: 'command', command: `${baseCommand} PreInvocation`, timeout: 10 }],
      PostInvocation: [{ type: 'command', command: `${baseCommand} PostInvocation`, timeout: 10 }],
      Stop: [{ type: 'command', command: `${baseCommand} Stop`, timeout: 10 }],
    },
  };
  return { steer, hooks };
}

export function patchAntigravitySteer(source, replace) {
  source = replace(
    source,
    `  #stopped = false;
  #disposal = null;
  #dshCollaboration = null;
  constructor(directory, options) {`,
    `  #stopped = false;
  #disposal = null;
  #dshCollaboration = null;
  #dshSteer = null;
  constructor(directory, options) {`,
    'track DSH steer bridge on AntigravityQuestionBridge',
  );

  source = replace(
    source,
    `      bridge.#dshCollaboration = await dshSetupAntigravityCollaborationBridge({
        directory,
        sessionEnvironment: options.sessionEnvironment,
        bridgeEnvironment: bridge.environment,
        nodePath: process.execPath
      });
      await writeFile3(path8.join(directory, ".agents", "hooks.json"), JSON.stringify({
        "codexhost-question-bridge": {
          PreToolUse: [
            {
              matcher: "^ask_question$",
              hooks: [
                {
                  type: "command",
                  command,
                  timeout: Math.ceil((options.timeoutMs ?? QUESTION_TIMEOUT_MS) / 1e3) + 15
                }
              ]
            }
          ]
        },
        ...bridge.#dshCollaboration.hooks
      }), "utf8");
      return bridge;`,
    `      bridge.#dshCollaboration = await dshSetupAntigravityCollaborationBridge({
        directory,
        sessionEnvironment: options.sessionEnvironment,
        bridgeEnvironment: bridge.environment,
        nodePath: process.execPath
      });
      const steerSetup = await dshSetupAntigravitySteerBridge({
        directory,
        port: address.port,
        bridgeEnvironment: bridge.environment,
        nodePath: process.execPath
      });
      bridge.#dshSteer = steerSetup.steer;
      await writeFile3(path8.join(directory, ".agents", "hooks.json"), JSON.stringify({
        "codexhost-question-bridge": {
          PreToolUse: [
            {
              matcher: "^ask_question$",
              hooks: [
                {
                  type: "command",
                  command,
                  timeout: Math.ceil((options.timeoutMs ?? QUESTION_TIMEOUT_MS) / 1e3) + 15
                }
              ]
            }
          ]
        },
        ...bridge.#dshCollaboration.hooks,
        ...steerSetup.hooks
      }), "utf8");
      return bridge;`,
    'mount per-turn Antigravity PreInvocation/PostInvocation/Stop steer hook',
  );

  source = replace(
    source,
    `  #receive(request, response) {
    const auth = Buffer.from(request.headers.authorization ?? "");
    const expected = Buffer.from(\`Bearer \${this.#token}\`);
    if (request.method !== "POST" || request.url !== "/question" || request.headers.origin || auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
      deny(response, "Invalid question bridge request", 403);
      request.resume();
      return;
    }`,
    `  get canSteer() {
    return !this.#stopped && this.#dshSteer?.canSteer === true;
  }
  enqueueSteer(text) {
    if (this.#stopped || !this.#dshSteer) return false;
    return this.#dshSteer.enqueue(text);
  }
  #receiveSteerPop(request, response) {
    let body = "";
    let tooLarge = false;
    request.setEncoding("utf8");
    request.on("error", () => response.destroy());
    request.on("data", (chunk) => {
      if (tooLarge) return;
      body += chunk;
      if (Buffer.byteLength(body) > MAX_BYTES) {
        tooLarge = true;
        body = "";
        response.writeHead(413, { "content-type": "application/json", "cache-control": "no-store", connection: "close" });
        response.end(JSON.stringify({ messages: [] }));
      }
    });
    request.on("end", () => {
      if (tooLarge || response.destroyed) return;
      let event = "PreInvocation";
      let conversationId = "";
      try {
        const parsed = JSON.parse(body || "{}");
        if (typeof parsed?.event === "string") event = parsed.event;
        if (typeof parsed?.conversationId === "string") conversationId = parsed.conversationId;
      } catch {}
      const result = this.#dshSteer
        ? this.#dshSteer.pop(event, conversationId, this.#options.nativeSessionId())
        : { messages: [] };
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", connection: "close" });
      response.end(JSON.stringify(result));
    });
  }
  #receive(request, response) {
    const auth = Buffer.from(request.headers.authorization ?? "");
    const expected = Buffer.from(\`Bearer \${this.#token}\`);
    if (request.method !== "POST" || (request.url !== "/question" && request.url !== "/steer/pop") || request.headers.origin || auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
      deny(response, "Invalid question bridge request", 403);
      request.resume();
      return;
    }
    if (request.url === "/steer/pop") {
      this.#receiveSteerPop(request, response);
      return;
    }`,
    'serve /steer/pop on AntigravityQuestionBridge HTTP server',
  );

  source = replace(
    source,
    `    this.#stopped = true;
    this.#dshCollaboration?.stop();`,
    `    this.#stopped = true;
    this.#dshSteer?.stop();
    this.#dshCollaboration?.stop();`,
    'stop Antigravity steer bridge on Turn completion',
  );

  source = replace(
    source,
    `    this.#disposal ??= (async () => {
      await this.#dshCollaboration?.dispose();`,
    `    this.#disposal ??= (async () => {
      await this.#dshSteer?.dispose();
      await this.#dshCollaboration?.dispose();`,
    'dispose Antigravity steer bridge artifacts on Turn cleanup',
  );

  source = replace(
    source,
    `var AntigravitySession = class {
  harnessId = antigravityHarnessId;
  capabilities = CAPABILITIES;`,
    `var AntigravitySession = class {
  harnessId = antigravityHarnessId;
  capabilities = ((session) => ({
    ...CAPABILITIES,
    get steer() {
      return session.#dshCanSteerActiveTurn();
    }
  }))(this);
  async readCapabilities() {
    return { ...CAPABILITIES, steer: this.#dshCanSteerActiveTurn() };
  }
  #dshCanSteerActiveTurn() {
    return !this.#closed && this.#active !== null && this.#active.cancellationRequested !== true && this.#active.questions?.canSteer === true;
  }
  async #steer(command) {
    const active = this.#active;
    if (!active || active.command.turnId !== command.turnId) {
      return { ok: false, error: invalidState("Antigravity steer target is not the active Turn") };
    }
    if (active.cancellationRequested) {
      return { ok: false, error: invalidState("Antigravity steer target is being cancelled") };
    }
    const text = (command.input ?? []).filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text).join("\\n").trim();
    if (!text) {
      return { ok: false, error: { code: "invalidRequest", message: "Antigravity steer text must not be empty", retryable: false } };
    }
    if (!active.questions?.enqueueSteer?.(text)) {
      return { ok: false, error: invalidState("Antigravity Turn is no longer accepting mid-turn steer") };
    }
    return { ok: true, value: { turnId: command.turnId } };
  }`,
    'expose dynamic steer capability, readCapabilities, and hook-backed turn.steer on AntigravitySession',
  );

  source = replace(
    source,
    `    if (command.type === "turn.steer")
      return unsupportedSteer("Antigravity");`,
    `    if (command.type === "turn.steer")
      return this.#steer(command);`,
    'dispatch Antigravity turn.steer to hook-backed #steer handler',
  );

  return source;
}

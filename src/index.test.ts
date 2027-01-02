import test from "node:test";
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import { getAgentDir, initTheme } from "@earendil-works/pi-coding-agent";
import extension, { __test } from "./index";
import {
  SubagentFleetComponent,
  type FleetAgentDetail,
  type FleetDataSource,
} from "./fleet";

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Fake children often never exit, so their fork files would be left behind.
const testTmpDir = mkdtempSync(join(tmpdir(), "pi-subagent-test-"));
process.env.TMPDIR = testTmpDir;
process.on("exit", () => rmSync(testTmpDir, { recursive: true, force: true }));

const unsavedSession = {
  getSessionFile: () => undefined,
  getSessionId: () => "unsaved",
};

function createFakeChildProcess() {
  const proc = new EventEmitter() as ChildProcess & EventEmitter;
  (proc as any).stdout = new EventEmitter();
  (proc as any).stderr = new EventEmitter();
  const writes: string[] = [];
  (proc as any).stdin = {
    destroyed: false,
    write(chunk: string) {
      writes.push(chunk);
    },
    end() {},
  };
  (proc as any).kill = () => {};
  return { proc, writes };
}

/** Drop the options that name a session, whose values differ on each run. */
function withoutSessionArgs(args: string[]): string[] {
  const options = ["--session-dir", "--session-id", "--name"];
  return args.filter(
    (arg, index) =>
      !options.includes(arg) && !options.includes(args[index - 1] ?? ""),
  );
}

function assistantMessage(
  text: string,
  stopReason: "stop" | "length" | "toolUse" | "error" | "aborted" = "stop",
  errorMessage?: string,
) {
  return {
    role: "assistant",
    content: text ? [{ type: "text", text }] : [],
    stopReason,
    errorMessage,
  };
}

function captureCompletions() {
  const sent: Array<{
    content: string;
    details?: Record<string, unknown>;
    options?: { triggerTurn?: boolean };
  }> = [];
  __test.setCompletionSender((content, details, options) =>
    sent.push({ content, details, options }),
  );
  return sent;
}

function settleAgentResult(
  agent: ReturnType<typeof __test.addMockAgent>,
  result: string,
) {
  __test.handleSubAgentEvent(agent, {
    type: "message_end",
    message: assistantMessage(result),
  });
  __test.handleSubAgentEvent(agent, { type: "agent_settled" });
}

function createProjectSettings(agents: Record<string, unknown>): string {
  const cwd = mkdtempSync(join(tmpdir(), "pi-subagent-test-"));
  mkdirSync(join(cwd, ".pi"));
  writeFileSync(
    join(cwd, ".pi", "settings.json"),
    JSON.stringify({ "pi-subagent": { agents } }),
  );
  return cwd;
}

function createAgentSettingsDir(settings: Record<string, unknown>): string {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-subagent-agent-"));
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify(settings));
  return agentDir;
}

test("deep merges global and trusted project sub-agent settings", () => {
  const agentDir = createAgentSettingsDir({
    "pi-subagent": {
      maxActiveSubagents: 5,
      agents: {
        global: {
          model: "provider/global",
          thinkingLevel: "high",
          whenToUse: "global guidance",
          extraContext: "global context",
          fork: "global-session",
        },
        retained: { model: "provider/retained" },
      },
    },
  });
  const cwd = createProjectSettings({
    global: {
      extraContext: "project context",
      fork: "project-session",
    },
    project: { model: "provider/project" },
  });
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  try {
    assert.deepEqual(__test.getPiSubagentSettings(cwd, true), {
      maxActiveSubagents: 5,
      maxIdleSubagents: undefined,
      defaultTimeoutSeconds: undefined,
      allowNestedSubagents: false,
      allowForkSubagent: true,
      hideDefaultSubagentFooter: false,
      hasAgentConfiguration: true,
      agents: {
        global: {
          model: "provider/global",
          thinkingLevel: "high",
          whenToUse: "global guidance",
          extraContext: "project context",
          fork: "project-session",
        },
        retained: { model: "provider/retained" },
        project: { model: "provider/project" },
      },
    });

    assert.deepEqual(__test.getPiSubagentSettings(cwd, false).agents, {
      global: {
        model: "provider/global",
        thinkingLevel: "high",
        whenToUse: "global guidance",
        extraContext: "global context",
        fork: "global-session",
      },
      retained: { model: "provider/retained" },
    });
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("rejects unknown configuration keys", () => {
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const dirs: string[] = [];
  const cases = [
    {
      settings: { "pi-subagent": { max_active_subagents: 5 } },
      error: /unknown key "max_active_subagents"/,
    },
    {
      settings: {
        "pi-subagent": {
          agents: {
            research: { model: "provider/research", exclude_tools: [] },
          },
        },
      },
      error: /for agent "research": unknown key "exclude_tools"/,
    },
    {
      settings: { "pi-subagent": { typoSetting: true } },
      error: /unknown key "typoSetting"/,
    },
  ];

  try {
    for (const { settings, error } of cases) {
      const agentDir = createAgentSettingsDir(settings);
      dirs.push(agentDir);
      process.env.PI_CODING_AGENT_DIR = agentDir;
      assert.throws(
        () => __test.getPiSubagentSettings("/tmp/no-project", true),
        error,
      );
    }
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
});

test("deepMergeRecords replaces non-record values and merges nested records", () => {
  assert.deepEqual(
    __test.deepMergeRecords(
      { nested: { inherited: true }, list: ["global"], value: "global" },
      { nested: { override: true }, list: ["project"], value: "project" },
    ),
    {
      nested: { inherited: true, override: true },
      list: ["project"],
      value: "project",
    },
  );
});

test("builds arguments for saved sessions", () => {
  assert.deepEqual(
    withoutSessionArgs(__test.buildSubAgentArgs("provider/model", "high")),
    ["--mode", "rpc", "--model", "provider/model", "--thinking", "high"],
  );
  assert.deepEqual(
    withoutSessionArgs(
      __test.buildSubAgentArgs(
        "provider/model",
        "high",
        "~/.pi/snapshot.jsonl",
      ),
    ),
    [
      "--mode",
      "rpc",
      "--fork",
      "~/.pi/snapshot.jsonl",
      "--model",
      "provider/model",
      "--thinking",
      "high",
    ],
  );
  assert.deepEqual(
    withoutSessionArgs(
      __test.buildSubAgentArgs(
        "provider/model",
        "low",
        undefined,
        ["read", "grep", "mcp__docs__*"],
        ["bash", "edit", "write"],
      ),
    ),
    [
      "--mode",
      "rpc",
      "--model",
      "provider/model",
      "--thinking",
      "low",
      "--tools",
      "read,grep,mcp__docs__*",
      "--exclude-tools",
      "bash,edit,write",
    ],
  );

  const named = (name: string) =>
    __test.buildSubAgentArgs(
      "m",
      "low",
      undefined,
      undefined,
      undefined,
      "the-id",
      "/sessions",
      name,
    );
  assert.deepEqual(named("-- Fix it").slice(2, 8), [
    "--session-dir",
    "/sessions",
    "--session-id",
    "the-id",
    "--name",
    "Fix it",
  ]);
  assert.ok(!named(" - ").includes("--name"));
});

test("normalizes supported thinking levels and preserves explicit off", () => {
  const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  for (const level of levels) {
    assert.equal(__test.normalizeThinkingLevel(level), level);
  }
  assert.equal(__test.normalizeThinkingLevel(" HIGH "), "high");
  assert.equal(__test.normalizeThinkingLevel("unsupported"), undefined);
  assert.equal(__test.normalizeThinkingLevel(42), undefined);
  assert.equal(
    __test.resolveThinkingLevel({ model: "provider/model" }, "medium"),
    "medium",
  );
  assert.equal(
    __test.resolveThinkingLevel(
      { model: "provider/model", thinkingLevel: "off" },
      "high",
    ),
    "off",
  );
});

test("spawns configured thinking levels and inherits the parent per spawn", async () => {
  __test.resetState();
  let parentThinkingLevel = "low";
  const cwd = createProjectSettings({
    configured: {
      model: "provider/configured",
      thinkingLevel: "high",
    },
    inherited: { model: "provider/inherited" },
    disabled: { model: "provider/disabled", thinkingLevel: "off" },
  });
  const spawnCalls: Array<{
    command: string;
    args: string[];
    options?: { cwd?: string };
  }> = [];
  const fakeProcess = {
    kill() {},
    on() {
      return this;
    },
    stdin: {
      destroyed: false,
      write() {},
      end() {},
    },
  } as unknown as ChildProcess;
  const tools: any[] = [];
  const extensionApi = {
    registerTool: (tool: any) => tools.push(tool),
    registerCommand() {},
    registerMessageRenderer() {},
    on() {},
    sendMessage() {},
    getThinkingLevel: () => parentThinkingLevel,
  };

  __test.setSpawnProcess(((
    command: string,
    args: string[],
    options?: { cwd?: string },
  ) => {
    spawnCalls.push({ command, args, options });
    return fakeProcess;
  }) as never);

  try {
    extension(extensionApi as any);
    const spawnTool = tools.find((tool) => tool.name === "subagent_spawn");
    assert.ok(spawnTool);

    const spawn = async (agent: string) =>
      spawnTool.execute(
        `call-${agent}`,
        { task: "test task", agent },
        undefined,
        undefined,
        { cwd },
      );

    const configuredResult = await spawn("configured");
    parentThinkingLevel = "medium";
    const inheritedResult = await spawn("inherited");
    parentThinkingLevel = "high";
    const disabledResult = await spawn("disabled");

    assert.deepEqual(
      spawnCalls.map(({ command, args }) => ({
        command,
        args: args.slice(-2),
      })),
      [
        { command: "pi", args: ["--thinking", "high"] },
        { command: "pi", args: ["--thinking", "medium"] },
        { command: "pi", args: ["--thinking", "off"] },
      ],
    );
    assert.equal(configuredResult.details.thinkingLevel, "high");
    assert.equal(inheritedResult.details.thinkingLevel, "medium");
    assert.equal(disabledResult.details.thinkingLevel, "off");
    assert.ok(spawnCalls.every(({ options }) => options?.cwd === cwd));
  } finally {
    __test.resetState();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("reserves the fork agent name and rejects obsolete boolean fork settings", () => {
  const agentDir = createAgentSettingsDir({});
  const reservedCwd = createProjectSettings({
    fork: { model: "provider/bad" },
  });
  const booleanForkCwd = createProjectSettings({
    worker: { model: "provider/worker", fork: true },
  });
  const disabledCwd = mkdtempSync(join(tmpdir(), "pi-subagent-disabled-"));
  mkdirSync(join(disabledCwd, ".pi"));
  writeFileSync(
    join(disabledCwd, ".pi", "settings.json"),
    JSON.stringify({
      "pi-subagent": {
        allowForkSubagent: false,
        agents: { worker: { model: "provider/worker" } },
      },
    }),
  );
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  try {
    assert.throws(
      () => __test.getPiSubagentSettings(reservedCwd, true),
      /agent name "fork" is reserved/,
    );
    assert.throws(
      () => __test.getPiSubagentSettings(booleanForkCwd, true),
      /boolean "fork" is not supported/,
    );
    assert.equal(
      __test.getPiSubagentSettings(disabledCwd, true).allowForkSubagent,
      false,
    );
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(reservedCwd, { recursive: true, force: true });
    rmSync(booleanForkCwd, { recursive: true, force: true });
    rmSync(disabledCwd, { recursive: true, force: true });
  }
});

test("forks the active branch of the current session and cleans up its source", async () => {
  __test.resetState();
  const agentDir = createAgentSettingsDir({});
  const cwd = createProjectSettings({
    worker: { model: "provider/worker" },
  });
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousChild = process.env.PI_SUBAGENT_CHILD;
  const previousDisable = process.env.PI_SUBAGENT_DISABLE_RECURSION;
  const previousFork = process.env.PI_SUBAGENT_FORK_CHILD;
  const previousForkParentSessionId =
    process.env.PI_SUBAGENT_FORK_PARENT_SESSION_ID;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  delete process.env.PI_SUBAGENT_CHILD;
  delete process.env.PI_SUBAGENT_DISABLE_RECURSION;
  delete process.env.PI_SUBAGENT_FORK_CHILD;
  delete process.env.PI_SUBAGENT_FORK_PARENT_SESSION_ID;

  const header = {
    type: "session",
    version: 3,
    id: "parent-session",
    timestamp: "2024-12-03T14:00:00.000Z",
    cwd,
  };
  const userEntry = {
    type: "message",
    id: "u1",
    parentId: null,
    timestamp: "2024-12-03T14:00:01.000Z",
    message: { role: "user", content: [{ type: "text", text: "hello" }] },
  };
  const toolCallEntry = {
    type: "message",
    id: "a1",
    parentId: "u1",
    timestamp: "2024-12-03T14:00:02.000Z",
    message: {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "call-1",
          name: "subagent_spawn",
          arguments: {},
        },
      ],
      stopReason: "toolUse",
    },
  };
  const abandonedEntry = {
    type: "message",
    id: "x1",
    parentId: "u1",
    timestamp: "2024-12-03T14:00:03.000Z",
    message: { role: "assistant", content: [{ type: "text", text: "old" }] },
  };
  const sessionFile = join(cwd, "parent.jsonl");
  const spawnCalls: Array<{
    command: string;
    args: string[];
    options?: { cwd?: string; env?: NodeJS.ProcessEnv };
  }> = [];
  const { proc, writes } = createFakeChildProcess();
  const tools: any[] = [];

  __test.setSpawnProcess(((
    command: string,
    args: string[],
    options?: { cwd?: string; env?: NodeJS.ProcessEnv },
  ) => {
    spawnCalls.push({ command, args, options });
    return proc;
  }) as never);

  try {
    extension({
      registerTool: (tool: any) => tools.push(tool),
      registerCommand() {},
      registerMessageRenderer() {},
      on() {},
      sendMessage() {},
      getThinkingLevel: () => "high",
    } as any);

    const spawnTool = tools.find((tool) => tool.name === "subagent_spawn");
    assert.ok(spawnTool);
    const result = await spawnTool.execute(
      "call-current-fork",
      { task: "inspect the current branch", agent: "fork" },
      undefined,
      undefined,
      {
        cwd,
        isProjectTrusted: () => true,
        model: { provider: "provider/current", id: "model-id" },
        sessionManager: {
          getSessionId: () => "parent-session",
          getSessionFile: () => sessionFile,
          getLeafId: () => "a1",
          getLeafEntry: () => toolCallEntry,
          getBranch: (leafId?: string) =>
            leafId === "u1"
              ? [userEntry]
              : [userEntry, toolCallEntry, abandonedEntry],
          getHeader: () => header,
        },
      },
    );

    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0]?.command, "pi");
    const args = spawnCalls[0]?.args ?? [];
    assert.deepEqual(args.slice(0, 2), ["--mode", "rpc"]);
    assert.ok(!args.includes("--no-session"));
    const forkIndex = args.indexOf("--fork");
    assert.ok(forkIndex >= 0);
    const forkSource = args[forkIndex + 1];
    assert.ok(forkSource?.includes("pi-subagent-fork-"));
    assert.equal(
      args[args.indexOf("--session-dir") + 1],
      join(getAgentDir(), "sessions", "subagents"),
    );
    assert.deepEqual(withoutSessionArgs(args).slice(forkIndex + 2), [
      "--model",
      "provider/current/model-id",
      "--thinking",
      "high",
    ]);
    assert.deepEqual(
      readFileSync(forkSource!, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
      [header, userEntry],
    );
    assert.equal(spawnCalls[0]?.options?.cwd, cwd);
    assert.equal(spawnCalls[0]?.options?.env?.PI_SUBAGENT_FORK_CHILD, "1");
    assert.equal(
      spawnCalls[0]?.options?.env?.PI_SUBAGENT_FORK_PARENT_SESSION_ID,
      "parent-session",
    );
    assert.equal(spawnCalls[0]?.options?.env?.PI_SUBAGENT_CHILD, undefined);
    assert.equal(
      spawnCalls[0]?.options?.env?.PI_SUBAGENT_DISABLE_RECURSION,
      undefined,
    );
    assert.equal(result.details.model, "provider/current/model-id");
    assert.equal(result.details.thinkingLevel, "high");

    const prompt = JSON.parse(writes[0] ?? "{}").message as string;
    assert.match(prompt, /parallel fork of the parent assistant/i);
    assert.match(prompt, /transcript above is background only/i);
    assert.match(prompt, /treat its last user message as your task/i);
    assert.match(prompt, /cannot use subagent tools/i);
    assert.match(prompt, /inspect the current branch/);
    assert.match(prompt, /return the full deliverable for the parent/i);
    assert.ok(!prompt.includes("subagent_complete"));
    assert.equal(result.details.defaultSubagent, false);
    assert.deepEqual(__test.checkinSubAgent(String(result.details.agentId)), {
      ok: false,
      reason: "unsupported",
    });

    proc.emit("exit", 0, null);
    assert.equal(existsSync(forkSource!), false);
  } finally {
    __test.resetState();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = previousChild;
    if (previousDisable === undefined)
      delete process.env.PI_SUBAGENT_DISABLE_RECURSION;
    else process.env.PI_SUBAGENT_DISABLE_RECURSION = previousDisable;
    if (previousFork === undefined) delete process.env.PI_SUBAGENT_FORK_CHILD;
    else process.env.PI_SUBAGENT_FORK_CHILD = previousFork;
    if (previousForkParentSessionId === undefined)
      delete process.env.PI_SUBAGENT_FORK_PARENT_SESSION_ID;
    else
      process.env.PI_SUBAGENT_FORK_PARENT_SESSION_ID =
        previousForkParentSessionId;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("current-session forks are reusable by default and continue in the same child", async () => {
  __test.resetState();
  const agentDir = createAgentSettingsDir({});
  const cwd = createProjectSettings({
    snapshot: { model: "provider/snapshot", fork: "session-id" },
  });
  const envKeys = [
    "PI_CODING_AGENT_DIR",
    "PI_SUBAGENT_CHILD",
    "PI_SUBAGENT_DISABLE_RECURSION",
    "PI_SUBAGENT_FORK_CHILD",
    "PI_SUBAGENT_KEEP_ALIVE",
  ];
  const previousEnv = envKeys.map((key) => [key, process.env[key]] as const);
  for (const key of envKeys) delete process.env[key];
  process.env.PI_CODING_AGENT_DIR = agentDir;

  const spawnCalls: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = [];
  const children: ReturnType<typeof createFakeChildProcess>[] = [];
  const tools: any[] = [];
  __test.setSpawnProcess(((
    _command: string,
    args: string[],
    options?: { env?: NodeJS.ProcessEnv },
  ) => {
    spawnCalls.push({ args, env: options?.env });
    const child = createFakeChildProcess();
    children.push(child);
    return child.proc;
  }) as never);

  const userEntry = {
    type: "message",
    id: "u1",
    parentId: null,
    message: { role: "user", content: [{ type: "text", text: "hello" }] },
  };
  const ctx = {
    cwd,
    isProjectTrusted: () => true,
    model: { provider: "provider/current", id: "model-id" },
    sessionManager: {
      getSessionId: () => "parent-session",
      getSessionFile: () => join(cwd, "parent.jsonl"),
      getLeafEntry: () => userEntry,
      getBranch: () => [userEntry],
      getHeader: () => ({ type: "session", version: 3, id: "parent-session" }),
    },
  };

  try {
    extension({
      registerTool: (tool: any) => tools.push(tool),
      registerCommand() {},
      registerMessageRenderer() {},
      on() {},
      sendMessage() {},
      getThinkingLevel: () => "high",
    } as any);
    const run = (name: string, params: Record<string, unknown>) =>
      tools
        .find((tool) => tool.name === name)
        .execute("call", params, undefined, undefined, ctx);

    const listed = await run("subagent_list_types", {});
    const listedReusable = Object.fromEntries(
      listed.details.agents.map((agent: any) => [agent.name, agent.reusable]),
    );
    assert.deepEqual(listedReusable, { snapshot: false, fork: true });

    const oneShot = await run("subagent_spawn", {
      task: "a",
      agent: "fork",
      reusable: false,
    });
    assert.equal(oneShot.details.reusable, false);
    assert.equal(spawnCalls[0]?.env?.PI_SUBAGENT_KEEP_ALIVE, undefined);
    children[0]!.proc.emit("exit", 0, null);

    const snapshot = await run("subagent_spawn", {
      task: "b",
      agent: "snapshot",
      reusable: true,
    });
    assert.equal(snapshot.details.reusable, false);
    assert.equal(spawnCalls[1]?.env?.PI_SUBAGENT_KEEP_ALIVE, undefined);

    const spawned = await run("subagent_spawn", {
      task: "first task",
      agent: "fork",
    });
    assert.equal(spawned.details.reusable, true);
    assert.equal(spawnCalls[2]?.env?.PI_SUBAGENT_KEEP_ALIVE, "1");
    assert.equal(
      spawnCalls[2]?.env?.PI_SUBAGENT_FORK_PARENT_SESSION_ID,
      "parent-session",
    );
    const args = spawnCalls[2]?.args ?? [];
    const forkSource = args[args.indexOf("--fork") + 1]!;
    assert.equal(existsSync(forkSource), true);

    const { proc, writes } = children[2]!;
    const emit = (event: unknown) =>
      proc.stdout!.emit("data", Buffer.from(`${JSON.stringify(event)}\n`));
    emit({ type: "agent_start" });
    emit({ type: "message_end", message: assistantMessage("first result") });
    emit({ type: "agent_settled" });

    const agentId = String(spawned.details.agentId);
    const source = __test.createFleetDataSource();
    assert.equal(source.getAgent(agentId)?.status, "idle");
    assert.equal(existsSync(forkSource), false);

    assert.equal(spawned.details.taskTitle, "first task");
    const continued = await run("subagent_continue", {
      agent_id: agentId,
      task: "second task",
      title: "Short subject",
    });
    assert.equal(continued.details.taskTitle, "Short subject");
    assert.equal(source.getAgent(agentId)?.taskTitle, "Short subject");
    assert.ok(!(writes[1] ?? "").includes("Short subject"));
    const plainTheme = {
      fg: (_color: string, text: string) => text,
      bg: (_color: string, text: string) => text,
      bold: (text: string) => text,
    };
    const continueTool = tools.find(
      (tool) => tool.name === "subagent_continue",
    );
    assert.equal(
      continueTool
        .renderResult(continued, { expanded: false }, plainTheme, {})
        .render(100)[0]
        .trimEnd(),
      `🤖🔁 Sub-agent ${agentId} continued | [fork] Short subject`,
    );
    assert.equal(continued.details.continued, true);
    assert.equal(spawnCalls.length, 3);
    const prompt = JSON.parse(writes[1] ?? "{}").message as string;
    assert.match(prompt, /second task/);
    assert.match(prompt, /as your final response/);
    assert.ok(!prompt.includes("subagent_complete"));

    // The setup reminder belongs to the spawn line only.
    const footerDetails = {
      ...continued.details,
      defaultSubagent: true,
      showDefaultSubagentFooter: true,
    };
    const spawnTool = tools.find((tool) => tool.name === "subagent_spawn");
    const renderLines = (tool: any) =>
      tool
        .renderResult(
          { content: [], details: footerDetails },
          { expanded: false },
          plainTheme,
          {},
        )
        .render(100).length;
    assert.ok(renderLines(spawnTool) > 1);
    assert.equal(renderLines(continueTool), 1);

    // A continuation without a title does not keep the previous one.
    emit({ type: "agent_start" });
    emit({ type: "message_end", message: assistantMessage("second result") });
    emit({ type: "agent_settled" });
    const untitled = await run("subagent_continue", {
      agent_id: agentId,
      task: "untitled task",
    });
    assert.equal(untitled.details.taskTitle, "untitled task");

    // Its work was done, so a process that ends later does not interrupt it.
    emit({ type: "agent_start" });
    emit({ type: "message_end", message: assistantMessage("third result") });
    emit({ type: "agent_settled" });
    assert.equal(source.getAgent(agentId)?.status, "idle");
    proc.emit("exit", null, "SIGKILL");
    assert.equal(source.getAgent(agentId)?.status, "completed");

    // Without a usable title, the task supplies it as before.
    for (const [title, expected] of [
      [undefined, "third task"],
      ["  \n", "third task"],
      [42, "third task"],
      ["x".repeat(100), `${"x".repeat(77)}...`],
    ]) {
      const titled = await run("subagent_spawn", {
        task: "third task",
        agent: "fork",
        title,
      });
      assert.equal(titled.details.taskTitle, expected);
      assert.equal(titled.details.task, "third task");
    }
    for (const name of ["subagent_spawn", "subagent_continue"]) {
      const { parameters } = tools.find((tool) => tool.name === name);
      assert.ok(parameters.properties.title);
      assert.ok(!parameters.required.includes("title"));
    }
  } finally {
    __test.resetState();
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("rejects current-session forks without a persisted session or active model", async () => {
  __test.resetState();
  const agentDir = createAgentSettingsDir({});
  const cwd = createProjectSettings({ worker: { model: "provider/worker" } });
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const spawnCalls: unknown[] = [];
  const tools: any[] = [];
  __test.setSpawnProcess((() => {
    spawnCalls.push(true);
    return createFakeChildProcess().proc;
  }) as never);

  try {
    extension({
      registerTool: (tool: any) => tools.push(tool),
      registerCommand() {},
      registerMessageRenderer() {},
      on() {},
      sendMessage() {},
      getThinkingLevel: () => "high",
    } as any);
    const spawnTool = tools.find((tool) => tool.name === "subagent_spawn");
    assert.ok(spawnTool);

    await assert.rejects(
      () =>
        spawnTool.execute(
          "call-unpersisted",
          { task: "fork", agent: "fork" },
          undefined,
          undefined,
          {
            cwd,
            model: { provider: "provider/current", id: "model-id" },
            sessionManager: { getSessionFile: () => undefined },
          },
        ),
      /not persisted to disk/,
    );

    await assert.rejects(
      () =>
        spawnTool.execute(
          "call-no-model",
          { task: "fork", agent: "fork" },
          undefined,
          undefined,
          {
            cwd,
            sessionManager: { getSessionFile: () => join(cwd, "parent.jsonl") },
          },
        ),
      /built-in `fork` sub-agent needs an active model/,
    );
    assert.equal(spawnCalls.length, 0);
  } finally {
    __test.resetState();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

for (const { name, settings, level, expected } of [
  {
    name: "lists configured agent types and the built-in fork",
    settings: {
      agents: {
        worker: {
          model: "provider/worker",
          thinkingLevel: "high",
          whenToUse: "Routine work",
        },
        blind: {},
      },
    },
    level: "info",
    expected:
      /:\nblind · inherit · thinking: inherit\nworker · provider\/worker · thinking: high\n  Routine work\nfork · provider\/current · thinking: inherit\n  \S/,
  },
  {
    name: "leaves a disabled fork out of the list",
    settings: {
      allowForkSubagent: false,
      agents: { worker: { model: "provider/worker" } },
    },
    level: "info",
    expected: /:\nworker · provider\/worker · thinking: inherit$/,
  },
  {
    name: "lists the default agent type when none are configured",
    settings: {},
    level: "info",
    expected: /:\ndefault · provider\/current · /,
  },
  {
    name: "warns when there are no agent types to list",
    settings: { allowForkSubagent: false, agents: { broken: "invalid" } },
    level: "warning",
    expected: /^No valid sub-agent types are configured/,
  },
]) {
  test(`/subagent list ${name}`, async () => {
    __test.resetState();
    const agentDir = createAgentSettingsDir({});
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({ "pi-subagent": settings }),
    );
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const commands: any[] = [];
    const notifications: Array<{ text: string; level: string }> = [];
    let sentMessages = 0;

    try {
      extension({
        registerTool() {},
        registerCommand: (name: string, command: any) =>
          commands.push({ name, command }),
        registerMessageRenderer() {},
        on() {},
        sendMessage: () => sentMessages++,
        getThinkingLevel: () => "medium",
      } as any);
      const { command } = commands.find((entry) => entry.name === "subagent");

      await command.handler("list", {
        cwd: agentDir,
        isProjectTrusted: () => true,
        sessionManager: unsavedSession,
        model: { provider: "provider", id: "current" },
        ui: {
          notify: (text: string, notifyLevel: string) =>
            notifications.push({ text, level: notifyLevel }),
        },
      });

      assert.equal(notifications.length, 1);
      assert.equal(notifications[0]!.level, level);
      assert.match(notifications[0]!.text, expected);
      // The list is only for the user: nothing enters the conversation.
      assert.equal(sentMessages, 0);
      assert.ok(
        command
          .getArgumentCompletions("li")
          .some((entry: any) => entry.value === "list"),
      );
    } finally {
      __test.resetState();
      if (previousAgentDir === undefined)
        delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      rmSync(agentDir, { recursive: true, force: true });
    }
  });
}

test("hides and rejects the built-in fork agent when disabled", async () => {
  __test.resetState();
  const agentDir = createAgentSettingsDir({});
  const cwd = mkdtempSync(join(tmpdir(), "pi-subagent-fork-disabled-"));
  mkdirSync(join(cwd, ".pi"));
  writeFileSync(
    join(cwd, ".pi", "settings.json"),
    JSON.stringify({
      "pi-subagent": {
        allowForkSubagent: false,
        agents: { worker: { model: "provider/worker" } },
      },
    }),
  );
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const tools: any[] = [];
  const commands: any[] = [];
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();

  try {
    extension({
      registerTool: (tool: any) => tools.push(tool),
      registerCommand: (name: string, command: any) =>
        commands.push({ name, command }),
      registerMessageRenderer() {},
      on: (event: string, handler: (event: any, ctx: any) => any) => {
        const existing = handlers.get(event) ?? [];
        existing.push(handler);
        handlers.set(event, existing);
      },
      sendMessage() {},
      getThinkingLevel: () => "medium",
    } as any);
    await handlers.get("session_start")?.[0]?.(
      { reason: "startup" },
      {
        cwd,
        isProjectTrusted: () => true,
        sessionManager: unsavedSession,
        model: { provider: "provider/current", id: "model-id" },
        ui: { setStatus() {} },
      },
    );

    const listTypesTool = tools.find(
      (tool) => tool.name === "subagent_list_types",
    );
    assert.ok(listTypesTool);
    const listed = await listTypesTool.execute(
      "call-list-disabled",
      {},
      undefined,
      undefined,
      {
        cwd,
        isProjectTrusted: () => true,
        sessionManager: unsavedSession,
        model: { provider: "provider/current", id: "model-id" },
      },
    );
    assert.ok(listed.content[0].text.includes("- worker"));
    assert.ok(!listed.content[0].text.includes("- fork\n"));

    const completions = commands
      .find((entry) => entry.name === "subagent")
      .command.getArgumentCompletions("");
    assert.ok(completions.some((entry: any) => entry.value === "spawn:worker"));
    assert.ok(!completions.some((entry: any) => entry.value === "spawn:fork"));

    const spawnTool = tools.find((tool) => tool.name === "subagent_spawn");
    assert.ok(spawnTool);
    await assert.rejects(
      () =>
        spawnTool.execute(
          "call-disabled-fork",
          { task: "fork", agent: "fork" },
          undefined,
          undefined,
          {
            cwd,
            isProjectTrusted: () => true,
            sessionManager: unsavedSession,
            model: { provider: "provider/current", id: "model-id" },
          },
        ),
      /built-in `fork` sub-agent is disabled/,
    );
  } finally {
    __test.resetState();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("forked children keep the parent tool set and block recursive spawning", async () => {
  __test.resetState();
  const previousChild = process.env.PI_SUBAGENT_CHILD;
  const previousDisable = process.env.PI_SUBAGENT_DISABLE_RECURSION;
  const previousFork = process.env.PI_SUBAGENT_FORK_CHILD;
  const previousForkParentSessionId =
    process.env.PI_SUBAGENT_FORK_PARENT_SESSION_ID;
  delete process.env.PI_SUBAGENT_CHILD;
  delete process.env.PI_SUBAGENT_DISABLE_RECURSION;
  delete process.env.PI_SUBAGENT_FORK_CHILD;
  delete process.env.PI_SUBAGENT_FORK_PARENT_SESSION_ID;

  const collect = () => {
    const tools: any[] = [];
    const handlers = new Map<string, Array<(...args: any[]) => any>>();
    extension({
      registerTool: (tool: any) => tools.push(tool),
      registerCommand() {},
      registerMessageRenderer() {},
      on: (event: string, handler: (event: any) => any) => {
        const existing = handlers.get(event) ?? [];
        existing.push(handler);
        handlers.set(event, existing);
      },
      sendMessage() {},
      getThinkingLevel: () => "medium",
    } as any);
    return { tools, handlers };
  };

  try {
    const parent = collect();
    const parentNames = parent.tools.map((tool) => tool.name);
    assert.ok(parentNames.includes("subagent_spawn"));
    assert.ok(!parentNames.includes("subagent_complete"));
    assert.equal(parent.handlers.get("before_provider_headers"), undefined);
    assert.equal(parent.handlers.get("before_provider_request"), undefined);

    process.env.PI_SUBAGENT_FORK_CHILD = "1";
    process.env.PI_SUBAGENT_FORK_PARENT_SESSION_ID = "parent-session";
    __test.resetState();
    const forked = collect();
    assert.deepEqual(
      forked.tools.map((tool) => tool.name),
      parentNames,
    );

    const handler = forked.handlers.get("tool_call")?.[0];
    assert.ok(handler);
    assert.deepEqual(await handler({ toolName: "subagent_spawn" }), {
      block: true,
      reason: "Forked sub-agents cannot spawn further sub-agents.",
    });
    assert.deepEqual(await handler({ toolName: "subagent_kill" }), {
      block: true,
      reason: "Forked sub-agents cannot use subagent tools.",
    });
    assert.deepEqual(await handler({ toolName: "subagent_status" }), {
      block: true,
      reason: "Forked sub-agents cannot use subagent tools.",
    });
    assert.equal(await handler({ toolName: "subagent_complete" }), undefined);
    assert.equal(await handler({ toolName: "read" }), undefined);

    const headersHandler = forked.handlers.get("before_provider_headers")?.[0];
    assert.ok(headersHandler);
    const childCtx = {
      sessionManager: { getSessionId: () => "child-session" },
    };
    const headers: Record<string, string> = {
      "x-opencode-session": "child-session",
      "x-session-affinity": "child-session",
      "x-client-request-id": "other-value",
      "x-custom": "child-session",
    };
    await headersHandler({ headers }, childCtx);
    assert.equal(headers["x-opencode-session"], "parent-session");
    assert.equal(headers["x-session-affinity"], "parent-session");
    assert.equal(headers["x-client-request-id"], "other-value");
    assert.equal(headers["x-custom"], "child-session");

    const requestHandler = forked.handlers.get("before_provider_request")?.[0];
    assert.ok(requestHandler);
    const replaced = await requestHandler(
      {
        payload: {
          model: "deepseek",
          messages: [],
          prompt_cache_key: "child-session",
        },
      },
      childCtx,
    );
    assert.deepEqual(replaced, {
      model: "deepseek",
      messages: [],
      prompt_cache_key: "parent-session",
    });
    assert.equal(
      await requestHandler(
        { payload: { prompt_cache_key: "other" } },
        childCtx,
      ),
      undefined,
    );
    assert.equal(await requestHandler({ payload: null }, childCtx), undefined);
  } finally {
    __test.resetState();
    if (previousChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = previousChild;
    if (previousDisable === undefined)
      delete process.env.PI_SUBAGENT_DISABLE_RECURSION;
    else process.env.PI_SUBAGENT_DISABLE_RECURSION = previousDisable;
    if (previousFork === undefined) delete process.env.PI_SUBAGENT_FORK_CHILD;
    else process.env.PI_SUBAGENT_FORK_CHILD = previousFork;
    if (previousForkParentSessionId === undefined)
      delete process.env.PI_SUBAGENT_FORK_PARENT_SESSION_ID;
    else
      process.env.PI_SUBAGENT_FORK_PARENT_SESSION_ID =
        previousForkParentSessionId;
  }
});

test("spawns configured fork sessions from the project cwd", async () => {
  __test.resetState();
  const agentDir = createAgentSettingsDir({});
  const cwd = createProjectSettings({
    worker: {
      model: "provider/worker",
      fork: "~/.pi/agent/pi-session-snapshot/baseline.jsonl",
    },
  });
  const spawnCalls: Array<{
    command: string;
    args: string[];
    options?: { cwd?: string };
  }> = [];
  const fakeProcess = {
    kill() {},
    on() {
      return this;
    },
    stdin: {
      destroyed: false,
      write() {},
      end() {},
    },
  } as unknown as ChildProcess;
  const tools: any[] = [];
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  __test.setSpawnProcess(((
    command: string,
    args: string[],
    options?: { cwd?: string },
  ) => {
    spawnCalls.push({ command, args, options });
    return fakeProcess;
  }) as never);

  try {
    extension({
      registerTool: (tool: any) => tools.push(tool),
      registerCommand() {},
      registerMessageRenderer() {},
      on() {},
      sendMessage() {},
      getThinkingLevel: () => "medium",
    } as any);

    const spawnTool = tools.find((tool) => tool.name === "subagent_spawn");
    assert.ok(spawnTool);
    assert.equal(
      Object.prototype.hasOwnProperty.call(
        spawnTool.parameters.properties,
        "fork",
      ),
      false,
    );

    await spawnTool.execute(
      "call-fork",
      { task: "use the snapshot context", agent: "worker" },
      undefined,
      undefined,
      { cwd, isProjectTrusted: () => true },
    );

    assert.equal(spawnCalls.length, 1);
    assert.deepEqual(
      {
        command: spawnCalls[0]?.command,
        args: withoutSessionArgs(spawnCalls[0]?.args ?? []),
      },
      {
        command: "pi",
        args: [
          "--mode",
          "rpc",
          "--fork",
          "~/.pi/agent/pi-session-snapshot/baseline.jsonl",
          "--model",
          "provider/worker",
          "--thinking",
          "medium",
        ],
      },
    );
    assert.equal(spawnCalls[0]?.options?.cwd, cwd);
  } finally {
    __test.resetState();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("uses the current model for the built-in default sub-agent", async () => {
  __test.resetState();
  const agentDir = createAgentSettingsDir({});
  const cwd = createProjectSettings({});
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const spawnCalls: Array<{ args: string[] }> = [];
  const fakeProcess = {
    kill() {},
    on() {
      return this;
    },
    stdin: {
      destroyed: false,
      write() {},
      end() {},
    },
  } as unknown as ChildProcess;
  const tools: any[] = [];
  const commands: any[] = [];

  __test.setSpawnProcess(((command: string, args: string[]) => {
    assert.equal(command, "pi");
    spawnCalls.push({ args });
    return fakeProcess;
  }) as never);

  try {
    extension({
      registerTool: (tool: any) => tools.push(tool),
      registerCommand: (name: string, command: any) =>
        commands.push({ name, command }),
      registerMessageRenderer() {},
      on() {},
      sendMessage() {},
      getThinkingLevel: () => "high",
    } as any);

    const spawnTool = tools.find((tool) => tool.name === "subagent_spawn");
    assert.ok(spawnTool);
    const completions = commands
      .find((entry) => entry.name === "subagent")
      .command.getArgumentCompletions("");
    assert.ok(
      completions.some((entry: any) => entry.value === "spawn:default"),
    );
    assert.ok(completions.some((entry: any) => entry.value === "spawn:fork"));

    const result = await spawnTool.execute(
      "call-default",
      { task: "use the current session", agent: "default" },
      undefined,
      undefined,
      {
        cwd,
        isProjectTrusted: () => true,
        sessionManager: unsavedSession,
        model: { provider: "provider/current", id: "model/current" },
      },
    );

    assert.deepEqual(spawnCalls[0]?.args.slice(-4), [
      "--model",
      "provider/current/model/current",
      "--thinking",
      "high",
    ]);
    assert.equal(result.details.defaultSubagent, true);
    assert.equal(result.details.showDefaultSubagentFooter, true);
    assert.ok(
      !result.content[0].text.includes("You're using the default sub-agent."),
    );
  } finally {
    __test.resetState();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("inherits the current model for configured agents without a model", async () => {
  __test.resetState();
  const agentDir = createAgentSettingsDir({});
  const cwd = createProjectSettings({
    blind: {
      whenToUse: "Blind review",
      reusable: true,
    },
  });
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const spawnCalls: Array<{ args: string[] }> = [];
  const { proc } = createFakeChildProcess();
  const tools: any[] = [];

  __test.setSpawnProcess(((command: string, args: string[]) => {
    assert.equal(command, "pi");
    spawnCalls.push({ args });
    return proc;
  }) as never);

  try {
    extension({
      registerTool: (tool: any) => tools.push(tool),
      registerCommand() {},
      registerMessageRenderer() {},
      on() {},
      sendMessage() {},
      getThinkingLevel: () => "medium",
    } as any);

    const ctx = {
      cwd,
      isProjectTrusted: () => true,
      sessionManager: unsavedSession,
      model: { provider: "provider/current", id: "model/current" },
    };
    const listTool = tools.find((tool) => tool.name === "subagent_list_types");
    assert.ok(listTool);
    const listed = await listTool.execute(
      "call-list-blind",
      {},
      undefined,
      undefined,
      ctx,
    );
    assert.match(
      listed.content[0].text,
      /- blind\n  model: inherit\n  thinkingLevel: inherit\n  reusable: true/,
    );
    assert.equal(
      listed.details.agents.find((agent: any) => agent.name === "blind").model,
      "inherit",
    );

    const spawnTool = tools.find((tool) => tool.name === "subagent_spawn");
    assert.ok(spawnTool);
    const result = await spawnTool.execute(
      "call-blind",
      { task: "review the changes", agent: "blind" },
      undefined,
      undefined,
      ctx,
    );
    assert.deepEqual(withoutSessionArgs(spawnCalls[0]?.args ?? []), [
      "--mode",
      "rpc",
      "--model",
      "provider/current/model/current",
      "--thinking",
      "medium",
    ]);
    assert.equal(result.details.model, "provider/current/model/current");
    assert.equal(result.details.thinkingLevel, "medium");
    assert.equal(result.details.reusable, true);

    await assert.rejects(
      () =>
        spawnTool.execute(
          "call-blind-no-model",
          { task: "review without a model", agent: "blind" },
          undefined,
          undefined,
          { cwd, isProjectTrusted: () => true },
        ),
      /no configured model and the current session has no active model/,
    );
  } finally {
    __test.resetState();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("keeps the default sub-agent disabled for broken configuration", async () => {
  __test.resetState();
  const agentDir = createAgentSettingsDir({});
  const cwd = createProjectSettings({ broken: true });
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const tools: any[] = [];

  try {
    extension({
      registerTool: (tool: any) => tools.push(tool),
      registerCommand() {},
      registerMessageRenderer() {},
      on() {},
    } as any);
    const spawnTool = tools.find((tool) => tool.name === "subagent_spawn");
    assert.ok(spawnTool);
    await assert.rejects(
      () =>
        spawnTool.execute(
          "call-broken-default",
          { task: "should fail", agent: "default" },
          undefined,
          undefined,
          {
            cwd,
            model: { provider: "provider/current", id: "model/current" },
          },
        ),
      /Unknown sub-agent type `default`/,
    );
  } finally {
    __test.resetState();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("renders the default footer only for user-facing spawn output", async () => {
  __test.resetState();
  const agentDir = createAgentSettingsDir({});
  const cwd = createProjectSettings({});
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const tools: any[] = [];
  const fakeProcess = {
    kill() {},
    on() {
      return this;
    },
    stdin: {
      destroyed: false,
      write() {},
      end() {},
    },
  } as unknown as ChildProcess;
  const theme = {
    fg: (_color: string, text: string) => text,
    bg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  } as never;
  __test.setSpawnProcess((() => fakeProcess) as never);

  try {
    extension({
      registerTool: (tool: any) => tools.push(tool),
      registerCommand() {},
      registerMessageRenderer() {},
      on() {},
      getThinkingLevel: () => "medium",
    } as any);
    const spawnTool = tools.find((tool) => tool.name === "subagent_spawn");
    assert.ok(spawnTool);
    const result = await spawnTool.execute(
      "call-default-footer",
      { task: "show the footer", agent: "default" },
      undefined,
      undefined,
      {
        cwd,
        model: { provider: "provider/current", id: "model/current" },
      },
    );

    const compact = spawnTool.renderResult(
      result,
      { expanded: false, isPartial: false },
      theme,
      { isError: false },
    );
    const compactText = compact.render(120).join("\n");
    assert.ok(compactText.includes("You're using the default sub-agent."));
    assert.ok(
      compactText.includes(
        "To set up custom sub-agents, see https://github.com/arcanemachine/pi-subagent#configuration",
      ),
    );

    const expanded = spawnTool.renderResult(
      result,
      { expanded: true, isPartial: false },
      theme,
      { isError: false },
    );
    const expandedText = expanded.render(120).join("\n");
    assert.ok(expandedText.includes("You're using the default sub-agent."));
    assert.ok(!result.content[0].text.includes("To set up custom sub-agents"));
  } finally {
    __test.resetState();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("hides the default footer when configured", async () => {
  __test.resetState();
  const agentDir = createAgentSettingsDir({});
  const cwd = createProjectSettings({});
  writeFileSync(
    join(cwd, ".pi", "settings.json"),
    JSON.stringify({
      "pi-subagent": {
        agents: {},
        hideDefaultSubagentFooter: true,
      },
    }),
  );
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const tools: any[] = [];
  const fakeProcess = {
    kill() {},
    on() {
      return this;
    },
    stdin: {
      destroyed: false,
      write() {},
      end() {},
    },
  } as unknown as ChildProcess;
  __test.setSpawnProcess((() => fakeProcess) as never);

  try {
    extension({
      registerTool: (tool: any) => tools.push(tool),
      registerCommand() {},
      registerMessageRenderer() {},
      on() {},
      getThinkingLevel: () => "medium",
    } as any);
    const spawnTool = tools.find((tool) => tool.name === "subagent_spawn");
    assert.ok(spawnTool);
    const result = await spawnTool.execute(
      "call-hidden-footer",
      { task: "hide the footer", agent: "default" },
      undefined,
      undefined,
      {
        cwd,
        model: { provider: "provider/current", id: "model/current" },
      },
    );
    assert.equal(result.details.showDefaultSubagentFooter, false);
  } finally {
    __test.resetState();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("active status includes the robot suffix and trailing space", () => {
  __test.resetState();
  __test.setMaxActiveSubagents(5);
  __test.addMockAgent("T-status");

  assert.equal(__test.getStatusText(), "Active subagents: 1/5 🤖 ");

  __test.resetState();
  __test.addMockAgent("T-status-unlimited");
  assert.equal(__test.getStatusText(), "Active subagents: 1 🤖 ");
});

test("formats spawn output for agents and users", async () => {
  __test.resetState();
  const cwd = createProjectSettings({
    worker: { model: "provider/worker" },
  });
  const tools: any[] = [];
  const commands: any[] = [];
  const renderers = new Map<string, any>();
  const sentMessages: any[] = [];
  const fakeProcess = {
    kill() {},
    on() {
      return this;
    },
    stdin: {
      destroyed: false,
      write() {},
      end() {},
    },
  } as unknown as ChildProcess;
  const theme = {
    fg: (_color: string, text: string) => text,
    bg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  } as never;

  __test.setSpawnProcess(((command: string, args: string[]) => {
    assert.equal(command, "pi");
    assert.deepEqual(args.slice(0, 3), ["--mode", "rpc", "--session-dir"]);
    return fakeProcess;
  }) as never);

  try {
    extension({
      registerTool: (tool: any) => tools.push(tool),
      registerCommand: (name: string, command: any) =>
        commands.push({ name, command }),
      registerMessageRenderer: (type: string, renderer: any) =>
        renderers.set(type, renderer),
      on() {},
      sendMessage: (message: any) => sentMessages.push(message),
      getThinkingLevel: () => "medium",
    } as any);

    const spawnTool = tools.find((tool) => tool.name === "subagent_spawn");
    assert.ok(spawnTool);
    assert.match(
      spawnTool.parameters.properties.task.description,
      /self-contained.*expected deliverable/i,
    );
    assert.match(
      spawnTool.promptGuidelines?.join("\n") ?? "",
      /subagent_list_types/,
    );
    assert.match(spawnTool.promptGuidelines?.join("\n") ?? "", /never poll/i);
    const listTypesTool = tools.find(
      (tool) => tool.name === "subagent_list_types",
    );
    assert.ok(listTypesTool);

    const result = await spawnTool.execute(
      "call-render",
      {
        agent: "worker",
        task: "Implement the adapter\n\n- Read the contract\n- Run the tests\n\nDeliverable: results.json",
        timeout_seconds: 600,
      },
      undefined,
      undefined,
      { cwd },
    );
    const parentText = result.content[0].text;
    assert.ok(parentText.startsWith("Sub-agent running in parallel;"));
    assert.ok(
      parentText.includes(
        "Never poll (no status checks, sleeps, or wait loops)",
      ),
    );
    assert.ok(!parentText.includes("subagent_status"));
    assert.ok(
      parentText.indexOf("Never poll") < parentText.indexOf("Agent ID:"),
    );
    assert.ok(!parentText.includes("Model:"));
    assert.ok(!parentText.includes("Thinking level:"));

    const compact = spawnTool.renderResult(
      result,
      { expanded: false, isPartial: false },
      theme,
      { isError: false },
    );
    const compactLines = compact.render(120);
    assert.equal(compactLines.length, 1);
    assert.equal(
      compactLines[0],
      "🤖🚀 Sub-agent 1 spawned | [worker] Implement the adapter",
    );
    const narrowCompact = compact.render(45);
    assert.equal(narrowCompact.length, 1);
    assert.ok(visibleWidth(narrowCompact[0] ?? "") <= 45);
    const narrowText = (narrowCompact[0] ?? "").replace(/\x1b\[[0-9;]*m/g, "");
    assert.ok(narrowText.endsWith("..."));
    // A full reset would also clear the background around the line.
    assert.ok(!narrowCompact[0]?.includes("\x1b[0m"));

    initTheme(undefined, false);
    const expanded = spawnTool.renderResult(
      result,
      { expanded: true, isPartial: false },
      theme,
      { isError: false },
    );
    const expandedText = expanded.render(120).join("\n");
    const expandedPlain = expandedText.replace(/\x1b\[[0-9;]*m/g, "");
    assert.ok(expandedPlain.includes("🤖🚀 Sub-agent spawned"));
    assert.ok(expandedPlain.includes("Agent ID: 1"));
    assert.ok(expandedPlain.includes("Agent type: worker"));
    assert.ok(expandedPlain.includes("Soft time budget: 600s"));
    assert.ok(expandedPlain.includes("- Read the contract"));
    assert.ok(expandedPlain.includes("- Run the tests"));
    assert.ok(expandedPlain.indexOf("Task:") < expandedPlain.indexOf("- Read"));
    assert.ok(!expandedPlain.includes("The sub-agent is now running"));
    assert.ok(!expandedPlain.includes("Model:"));
    assert.ok(!expandedPlain.includes("Thinking level:"));

    const subagentCommand = commands.find((entry) => entry.name === "subagent");
    assert.ok(subagentCommand);
    await subagentCommand.command.handler(
      "spawn:worker timeout:600 Review the adapter",
      {
        cwd,
        ui: { notify() {} },
      },
    );
    assert.equal(sentMessages.length, 1);
    assert.ok(
      sentMessages[0].content.startsWith("Sub-agent running in parallel;"),
    );
    assert.equal(sentMessages[0].details.task, "Review the adapter");

    const spawnRenderer = renderers.get("subagent-spawned");
    assert.ok(spawnRenderer);
    const messageCompact = spawnRenderer(
      { content: parentText, details: result.details },
      { expanded: false },
      theme,
    );
    assert.ok(messageCompact.render(120).join("\n").includes(compactLines[0]));
    const messageExpanded = spawnRenderer(
      { content: parentText, details: result.details },
      { expanded: true },
      theme,
    );
    assert.ok(messageExpanded.render(120).join("\n").includes("Agent ID: 1"));
    assert.ok(!messageExpanded.render(120).join("\n").includes("Do NOT call"));

    const callComponent = spawnTool.renderCall(
      { agent: "worker", task: "task" },
      theme,
      {} as never,
    );
    assert.deepEqual(callComponent.render(120), []);

    const completionRenderer = renderers.get("subagent-complete");
    assert.ok(completionRenderer);
    for (const [status, icon] of [
      ["completed", "🤖✅"],
      ["error", "🤖❌"],
      ["interrupted", "🤖⚠️"],
    ]) {
      const rendered = completionRenderer(
        {
          content: "completion",
          details: {
            agentId: "1",
            agentType: "worker",
            taskTitle: "task",
            status,
            durationSec: 1,
          },
        },
        { expanded: false },
        theme,
      );
      assert.ok(rendered.render(120).join("\n").includes(icon));
    }
  } finally {
    __test.resetState();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("extracts text from a finalized assistant message", () => {
  assert.equal(
    __test.extractAssistantMessageText({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "hidden" },
        { type: "text", text: "first" },
        { type: "text", text: " second" },
      ],
    }),
    "first second",
  );
});

test("uses the completion tool result as the authoritative deliverable", () => {
  __test.resetState();
  const sent = captureCompletions();
  const agent = __test.addMockAgent("T-tool", { processExited: true });

  __test.handleSubAgentEvent(agent, {
    type: "message_end",
    message: assistantMessage("I am about to finish.", "toolUse"),
  });
  __test.handleSubAgentEvent(agent, {
    type: "tool_execution_start",
    toolCallId: "completion-1",
    toolName: "subagent_complete",
    args: { result: "authoritative result" },
  });
  __test.handleSubAgentEvent(agent, {
    type: "tool_execution_end",
    toolCallId: "completion-1",
    toolName: "subagent_complete",
    isError: false,
  });
  __test.handleSubAgentEvent(agent, { type: "agent_settled" });

  assert.equal(agent.status, "completed");
  assert.equal(sent.length, 1);
  assert.ok(sent[0]?.content.startsWith("🤖✅"));
  assert.ok(!sent[0]?.content.includes("thinking="));
  assert.ok(!sent[0]?.content.includes("result:"));
  assert.ok(sent[0]?.content.includes("\n\nauthoritative result"));
  assert.equal(sent[0]?.details?.result, "authoritative result");
  assert.ok(sent[0]?.content.includes("authoritative result"));
  assert.ok(!sent[0]?.content.includes("report validation"));
});

test("rejected completion calls can be corrected and retried", () => {
  __test.resetState();
  const sent = captureCompletions();
  const agent = __test.addMockAgent("T-tool-retry", { processExited: true });

  __test.handleSubAgentEvent(agent, {
    type: "tool_execution_start",
    toolCallId: "completion-1",
    toolName: "subagent_complete",
    args: { result: "rejected result" },
  });
  __test.handleSubAgentEvent(agent, {
    type: "tool_execution_end",
    toolCallId: "completion-1",
    toolName: "subagent_complete",
    isError: true,
  });

  assert.equal(agent.completionResult, undefined);
  assert.ok(agent.activity.some((entry) => entry.includes("retry required")));

  __test.handleSubAgentEvent(agent, {
    type: "tool_execution_start",
    toolCallId: "completion-2",
    toolName: "subagent_complete",
    args: { result: "corrected result" },
  });
  __test.handleSubAgentEvent(agent, {
    type: "tool_execution_end",
    toolCallId: "completion-2",
    toolName: "subagent_complete",
    isError: false,
  });
  __test.handleSubAgentEvent(agent, { type: "agent_settled" });

  assert.equal(agent.status, "completed");
  assert.equal(sent[0]?.details?.result, "corrected result");
});

test("accepts ordinary final assistant text when the completion tool is omitted", () => {
  __test.resetState();
  const sent = captureCompletions();
  const agent = __test.addMockAgent("T-fallback", { processExited: true });

  __test.handleSubAgentEvent(agent, {
    type: "message_end",
    message: assistantMessage("plain final response"),
  });
  __test.handleSubAgentEvent(agent, { type: "agent_end", willRetry: false });

  assert.equal(
    agent.status,
    "running",
    "agent_end must not complete the child",
  );

  __test.handleSubAgentEvent(agent, { type: "agent_settled" });

  assert.equal(agent.status, "completed");
  assert.equal(sent[0]?.details?.result, "plain final response");
});

test("missing results fail with narrower-task guidance", () => {
  __test.resetState();
  const sent = captureCompletions();
  const agent = __test.addMockAgent("T-missing", { processExited: true });

  __test.handleSubAgentEvent(agent, { type: "agent_settled" });

  assert.equal(agent.status, "error");
  assert.equal(agent.failureReason, "missing_result");
  assert.ok(sent[0]?.content.startsWith("🤖❌"));
  assert.ok(sent[0]?.content.includes("simpler or more narrowly scoped task"));
});

test("truncated responses preserve partial text and fail", () => {
  __test.resetState();
  const sent = captureCompletions();
  const agent = __test.addMockAgent("T-length", { processExited: true });

  __test.handleSubAgentEvent(agent, {
    type: "message_end",
    message: assistantMessage("partial answer", "length"),
  });
  __test.handleSubAgentEvent(agent, { type: "agent_settled" });

  assert.equal(agent.status, "error");
  assert.equal(agent.failureReason, "incomplete_result");
  assert.equal(sent[0]?.details?.partialResult, "partial answer");
  assert.ok(sent[0]?.content.includes("partial answer"));
});

test("assistant usage updates context tokens", () => {
  __test.resetState();
  const agent = __test.addMockAgent("T-usage");

  __test.handleSubAgentEvent(agent, {
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "working" }],
      stopReason: "stop",
      usage: {
        input: 50000,
        output: 1200,
        cacheRead: 100000,
        cacheWrite: 0,
        totalTokens: 151200,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    },
  });

  assert.equal(agent.contextTokens, 151200);
});

test("formatContextTokens formats zero-padded millions", () => {
  assert.equal(__test.formatContextTokens(72000), "0.072Mt");
  assert.equal(__test.formatContextTokens(151200), "0.151Mt");
  assert.equal(__test.formatContextTokens(1000), "0.001Mt");
  assert.equal(__test.formatContextTokens(1_500_000), "1.500Mt");
  assert.equal(__test.formatContextTokens(undefined), undefined);
  assert.equal(__test.formatContextTokens(0), undefined);
});

test("completions and check-ins show the size of the context", () => {
  __test.resetState();
  const sent = captureCompletions();
  const report = (agent: any): void => {
    __test.handleSubAgentEvent(agent, {
      type: "tool_execution_end",
      toolName: "subagent_report",
      result: { details: { result: "halfway" } },
    });
  };

  const agent = __test.addMockAgent("T-size", {
    contextTokens: 151_200,
    pendingCheckin: true,
    taskTitle: "Title",
  });
  report(agent);
  __test.settleSubAgent(agent, "finished");
  assert.equal(sent[1]!.details?.contextTokens, 151_200);
  const unknown = __test.addMockAgent("T-no-size", {
    contextTokens: 180_000,
    pendingCheckin: true,
  });
  // A canceled compaction changes nothing, a finished one makes it unknown.
  __test.handleSubAgentEvent(unknown, { type: "compaction_end" });
  assert.equal(unknown.contextTokens, 180_000);
  __test.handleSubAgentEvent(unknown, { type: "compaction_end", result: {} });
  report(unknown);
  unknown.contextTokens = 180_000;
  __test.handleSubAgentEvent(unknown, {
    type: "entry_appended",
    entry: { type: "context_edit" },
  });
  assert.equal(unknown.contextTokens, undefined);

  assert.match(
    sent[0]!.content,
    /^🤖📣 Sub-agent T-size check-in, 151k tokens of context \| \[/,
  );
  assert.match(
    sent[1]!.content,
    /^\S+ Sub-agent T-size \S+ in \d+s, 151k tokens of context \| \[/,
  );
  assert.match(sent[2]!.content, /^🤖📣 Sub-agent T-no-size check-in \| \[/);
});

test("process failures do not suggest changing task scope", () => {
  __test.resetState();
  const sent = captureCompletions();
  const agent = __test.addMockAgent("T-process", {
    status: "error",
    endTime: Date.now(),
    failureReason: "process_error",
    exitCode: 1,
    processExited: true,
  });

  __test.notifyAgentCompletion(agent);

  assert.ok(sent[0]?.content.includes("process exited unexpectedly"));
  assert.ok(!sent[0]?.content.includes("narrowly scoped"));
});

test("preserves active agents and restores status across reload", async () => {
  __test.resetState();
  const agentDir = createAgentSettingsDir({});
  const cwd = createProjectSettings({});
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const handlers1 = new Map<string, Array<(event: any, ctx: any) => any>>();
  const handlers2 = new Map<string, Array<(event: any, ctx: any) => any>>();
  let killCalls = 0;

  try {
    const register = (
      handlers: Map<string, Array<(event: any, ctx: any) => any>>,
    ) =>
      extension({
        registerTool() {},
        registerCommand() {},
        registerMessageRenderer() {},
        on(event: string, handler: (event: any, ctx: any) => any) {
          const existing = handlers.get(event) ?? [];
          existing.push(handler);
          handlers.set(event, existing);
        },
        sendMessage() {},
        getThinkingLevel: () => "medium",
      } as any);

    register(handlers1);
    const statuses: Array<string | undefined> = [];
    const makeCtx = (statusTarget = statuses) => ({
      cwd,
      isProjectTrusted: () => true,
      sessionManager: unsavedSession,
      model: { provider: "provider/current", id: "model-id" },
      ui: {
        setStatus(_key: string, value?: string) {
          statusTarget.push(value);
        },
      },
      isIdle: () => true,
      hasPendingMessages: () => false,
    });
    await handlers1.get("session_start")?.[0]?.(
      { reason: "startup" },
      makeCtx(),
    );
    const agent = __test.addMockAgent("1", {
      process: {
        kill() {
          killCalls++;
        },
        stdin: { destroyed: false, write() {}, end() {} },
      } as unknown as ChildProcess,
      status: "running",
    });
    statuses.length = 0;
    await handlers1.get("session_shutdown")?.[0]?.({ reason: "reload" }, {});
    assert.equal(killCalls, 0, "reload must not kill running children");
    assert.equal(__test.getActiveAgentCount(), 1);
    assert.equal(agent.processExited, undefined);

    register(handlers2);
    const newStatuses: Array<string | undefined> = [];
    await handlers2.get("session_start")?.[0]?.(
      { reason: "reload" },
      makeCtx(newStatuses),
    );
    assert.equal(killCalls, 0);
    assert.equal(__test.getActiveAgentCount(), 1);
    assert.ok(
      newStatuses.some((value) => value?.includes("Active subagents: 1")),
    );
    await handlers2.get("resources_discover")?.[0]?.({ reason: "reload" }, {});
    await wait(10);
  } finally {
    __test.resetState();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("queues completions during reload and flushes them after resources_discover", async () => {
  __test.resetState();
  const agentDir = createAgentSettingsDir({});
  const cwd = createProjectSettings({});
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const handlers1 = new Map<string, Array<(event: any, ctx: any) => any>>();
  const handlers2 = new Map<string, Array<(event: any, ctx: any) => any>>();
  const sent1: any[] = [];
  const sent2: Array<{ message: any; options: any }> = [];

  try {
    extension({
      registerTool() {},
      registerCommand() {},
      registerMessageRenderer() {},
      on(event: string, handler: (event: any, ctx: any) => any) {
        const existing = handlers1.get(event) ?? [];
        existing.push(handler);
        handlers1.set(event, existing);
      },
      sendMessage(message: any) {
        sent1.push(message);
      },
      getThinkingLevel: () => "medium",
    } as any);
    const makeCtx = () => ({
      cwd,
      isProjectTrusted: () => true,
      sessionManager: unsavedSession,
      model: { provider: "provider/current", id: "model-id" },
      ui: { setStatus() {} },
      isIdle: () => true,
      hasPendingMessages: () => false,
    });
    await handlers1.get("session_start")?.[0]?.(
      { reason: "startup" },
      makeCtx(),
    );
    const agent = __test.addMockAgent("1", {
      process: {
        kill() {},
        stdin: { destroyed: false, write() {}, end() {} },
      } as unknown as ChildProcess,
      status: "completed",
      completionResult: "finished in gap",
      processExited: true,
      exitCode: 0,
    });
    await handlers1.get("session_shutdown")?.[0]?.({ reason: "reload" }, {});

    __test.notifyAgentCompletion(agent);
    assert.equal(sent1.length, 0, "old runtime must not receive gap sends");

    extension({
      registerTool() {},
      registerCommand() {},
      registerMessageRenderer() {},
      on(event: string, handler: (event: any, ctx: any) => any) {
        const existing = handlers2.get(event) ?? [];
        existing.push(handler);
        handlers2.set(event, existing);
      },
      sendMessage(message: any, options: any) {
        sent2.push({ message, options });
      },
      getThinkingLevel: () => "medium",
    } as any);
    await handlers2.get("session_start")?.[0]?.(
      { reason: "reload" },
      makeCtx(),
    );
    assert.equal(sent2.length, 0, "startup must finish before flushing");

    await handlers2.get("resources_discover")?.[0]?.({ reason: "reload" }, {});
    await wait(10);
    assert.equal(sent2.length, 1);
    assert.match(sent2[0].message.content, /finished in gap/);
    assert.deepEqual(sent2[0].options, {
      triggerTurn: true,
      deliverAs: "followUp",
    });
  } finally {
    __test.resetState();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("quiet fallback flushes queued completions without starting a turn", async () => {
  __test.resetState();
  __test.setReloadFlushFallbackMs(10);
  const agentDir = createAgentSettingsDir({});
  const cwd = createProjectSettings({});
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const handlers1 = new Map<string, Array<(event: any, ctx: any) => any>>();
  const handlers2 = new Map<string, Array<(event: any, ctx: any) => any>>();
  const sent2: Array<{ message: any; options: any }> = [];

  try {
    extension({
      registerTool() {},
      registerCommand() {},
      registerMessageRenderer() {},
      on(event: string, handler: (event: any, ctx: any) => any) {
        const existing = handlers1.get(event) ?? [];
        existing.push(handler);
        handlers1.set(event, existing);
      },
      sendMessage() {},
      getThinkingLevel: () => "medium",
    } as any);
    const makeCtx = () => ({
      cwd,
      isProjectTrusted: () => true,
      sessionManager: unsavedSession,
      model: { provider: "provider/current", id: "model-id" },
      ui: { setStatus() {} },
      isIdle: () => true,
      hasPendingMessages: () => false,
    });
    await handlers1.get("session_start")?.[0]?.(
      { reason: "startup" },
      makeCtx(),
    );
    const agent = __test.addMockAgent("1", {
      process: {
        kill() {},
        stdin: { destroyed: false, write() {}, end() {} },
      } as unknown as ChildProcess,
      status: "completed",
      completionResult: "quiet result",
      processExited: true,
      exitCode: 0,
    });
    await handlers1.get("session_shutdown")?.[0]?.({ reason: "reload" }, {});
    __test.notifyAgentCompletion(agent);

    extension({
      registerTool() {},
      registerCommand() {},
      registerMessageRenderer() {},
      on(event: string, handler: (event: any, ctx: any) => any) {
        const existing = handlers2.get(event) ?? [];
        existing.push(handler);
        handlers2.set(event, existing);
      },
      sendMessage(message: any, options: any) {
        sent2.push({ message, options });
      },
      getThinkingLevel: () => "medium",
    } as any);
    await handlers2.get("session_start")?.[0]?.(
      { reason: "reload" },
      makeCtx(),
    );
    assert.equal(sent2.length, 0);
    await wait(35);
    assert.equal(sent2.length, 1);
    assert.match(sent2[0].message.content, /quiet result/);
    assert.equal(sent2[0].options, undefined);
  } finally {
    __test.resetState();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("non-reload shutdown and session starts clear persisted state", async () => {
  __test.resetState();
  let killCalls = 0;
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const agent = __test.addMockAgent("1", {
    process: {
      kill() {
        killCalls++;
      },
      stdin: { destroyed: false, write() {}, end() {} },
    } as unknown as ChildProcess,
  });
  assert.equal(__test.getActiveAgentCount(), 1);

  const agentDir = createAgentSettingsDir({});
  const cwd = createProjectSettings({});
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    extension({
      registerTool() {},
      registerCommand() {},
      registerMessageRenderer() {},
      on(event: string, handler: (event: any, ctx: any) => any) {
        const existing = handlers.get(event) ?? [];
        existing.push(handler);
        handlers.set(event, existing);
      },
      sendMessage() {},
      getThinkingLevel: () => "medium",
    } as any);
    const ctx = {
      cwd,
      isProjectTrusted: () => true,
      sessionManager: unsavedSession,
      model: { provider: "provider/current", id: "model-id" },
      ui: { setStatus() {} },
      isIdle: () => true,
      hasPendingMessages: () => false,
    };
    await handlers.get("session_start")?.[0]?.({ reason: "startup" }, ctx);
    await handlers.get("session_shutdown")?.[0]?.({ reason: "reload" }, {});
    assert.equal(killCalls, 0);
    assert.equal(__test.getActiveAgentCount(), 1);

    await handlers.get("session_start")?.[0]?.({ reason: "new" }, ctx);
    assert.equal(killCalls, 1);
    assert.equal(__test.getActiveAgentCount(), 0);
    assert.equal(agent.status, "interrupted");
    const fleet = __test.createFleetDataSource();
    assert.equal(fleet.listAgents().length, 0);

    const second = __test.addMockAgent("2", {
      process: {
        kill() {
          killCalls++;
        },
        stdin: { destroyed: false, write() {}, end() {} },
      } as unknown as ChildProcess,
    });
    await handlers.get("session_before_switch")?.[0]?.({ reason: "new" }, {});
    assert.equal(killCalls, 2);
    assert.equal(second.status, "interrupted");
    assert.equal(__test.getActiveAgentCount(), 0);
    assert.equal(fleet.listAgents().length, 0);

    const third = __test.addMockAgent("3", {
      process: {
        kill() {
          killCalls++;
        },
        stdin: { destroyed: false, write() {}, end() {} },
      } as unknown as ChildProcess,
    });
    await handlers.get("session_shutdown")?.[0]?.({ reason: "quit" }, {});
    assert.equal(killCalls, 3);
    assert.equal(third.status, "interrupted");
    assert.equal(fleet.listAgents().length, 0);
  } finally {
    __test.resetState();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("watchdog cleans up orphaned agents after a failed reload", async () => {
  __test.resetState();
  __test.setReloadWatchdogMs(150);
  const agentDir = createAgentSettingsDir({});
  const cwd = createProjectSettings({});
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  let killCalls = 0;

  try {
    extension({
      registerTool() {},
      registerCommand() {},
      registerMessageRenderer() {},
      on(event: string, handler: (event: any, ctx: any) => any) {
        const existing = handlers.get(event) ?? [];
        existing.push(handler);
        handlers.set(event, existing);
      },
      sendMessage() {},
      getThinkingLevel: () => "medium",
    } as any);
    const ctx = {
      cwd,
      isProjectTrusted: () => true,
      sessionManager: unsavedSession,
      model: { provider: "provider/current", id: "model-id" },
      ui: { setStatus() {} },
    };
    await handlers.get("session_start")?.[0]?.({ reason: "startup" }, ctx);
    const agent = __test.addMockAgent("1", {
      process: {
        kill() {
          killCalls++;
        },
        stdin: { destroyed: false, write() {}, end() {} },
      } as unknown as ChildProcess,
    });
    await handlers.get("session_shutdown")?.[0]?.({ reason: "reload" }, {});
    assert.equal(killCalls, 0);
    await wait(50);
    await handlers.get("session_shutdown")?.[0]?.({ reason: "reload" }, {});
    await wait(120);
    assert.equal(killCalls, 0, "a second reload must reset the watchdog");
    await wait(60);
    assert.equal(killCalls, 1);
    assert.equal(__test.getActiveAgentCount(), 0);
    assert.equal(agent.status, "interrupted");
    const agents = __test.createFleetDataSource().listAgents();
    assert.equal(agents.length, 1);
    assert.equal(agents[0]?.status, "interrupted");
  } finally {
    __test.resetState();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("reusable idle agent survives reload and accepts continuation", async () => {
  __test.resetState();
  const agentDir = createAgentSettingsDir({});
  const cwd = createProjectSettings({});
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const writes: string[] = [];

  try {
    extension({
      registerTool() {},
      registerCommand() {},
      registerMessageRenderer() {},
      on(event: string, handler: (event: any, ctx: any) => any) {
        const existing = handlers.get(event) ?? [];
        existing.push(handler);
        handlers.set(event, existing);
      },
      sendMessage() {},
      getThinkingLevel: () => "medium",
    } as any);
    const ctx = {
      cwd,
      isProjectTrusted: () => true,
      sessionManager: unsavedSession,
      model: { provider: "provider/current", id: "model-id" },
      ui: { setStatus() {} },
    };
    await handlers.get("session_start")?.[0]?.({ reason: "startup" }, ctx);
    __test.addMockAgent("1", {
      reusable: true,
      status: "idle",
      process: {
        kill() {},
        stdin: {
          destroyed: false,
          write(chunk: string) {
            writes.push(chunk);
          },
          end() {},
        },
      } as unknown as ChildProcess,
    });
    await handlers.get("session_shutdown")?.[0]?.({ reason: "reload" }, {});
    await handlers.get("session_start")?.[0]?.({ reason: "reload" }, ctx);
    const result = __test.continueSubAgent("1", "follow up");
    assert.equal(result.ok, true);
    assert.ok(writes.some((write) => write.includes("follow up")));
  } finally {
    __test.resetState();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("preserves next agent id across reload", async () => {
  __test.resetState();
  const agentDir = createAgentSettingsDir({});
  const cwd = createProjectSettings({ worker: { model: "provider/worker" } });
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const handlers1 = new Map<string, Array<(event: any, ctx: any) => any>>();
  const handlers2 = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools1: any[] = [];
  const tools2: any[] = [];
  const createFakeProcess = () =>
    ({
      kill() {},
      on() {
        return this;
      },
      stdin: { destroyed: false, write() {}, end() {} },
    }) as unknown as ChildProcess;
  __test.setSpawnProcess((() => createFakeProcess()) as never);

  const register = (
    tools: any[],
    handlers: Map<string, Array<(event: any, ctx: any) => any>>,
  ) =>
    extension({
      registerTool: (tool: any) => tools.push(tool),
      registerCommand() {},
      registerMessageRenderer() {},
      on(event: string, handler: (event: any, ctx: any) => any) {
        const existing = handlers.get(event) ?? [];
        existing.push(handler);
        handlers.set(event, existing);
      },
      sendMessage() {},
      getThinkingLevel: () => "medium",
    } as any);

  try {
    register(tools1, handlers1);
    const ctx = {
      cwd,
      isProjectTrusted: () => true,
      sessionManager: unsavedSession,
      model: { provider: "provider/current", id: "model-id" },
      ui: { setStatus() {} },
    };
    await handlers1.get("session_start")?.[0]?.({ reason: "startup" }, ctx);
    const spawn1 = tools1.find((tool) => tool.name === "subagent_spawn");
    const first = await spawn1.execute(
      "c1",
      { task: "first", agent: "worker" },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(first.details.agentId, "1");
    await handlers1.get("session_shutdown")?.[0]?.({ reason: "reload" }, {});

    register(tools2, handlers2);
    await handlers2.get("session_start")?.[0]?.({ reason: "reload" }, ctx);
    const spawn2 = tools2.find((tool) => tool.name === "subagent_spawn");
    const second = await spawn2.execute(
      "c2",
      { task: "second", agent: "worker" },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(second.details.agentId, "2");
    assert.equal(__test.getActiveAgentCount(), 2);
  } finally {
    __test.resetState();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("back-to-back reload during flush requeues unsent completions", async () => {
  __test.resetState();
  const agentDir = createAgentSettingsDir({});
  const cwd = createProjectSettings({});
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const handlers1 = new Map<string, Array<(event: any, ctx: any) => any>>();
  const handlers2 = new Map<string, Array<(event: any, ctx: any) => any>>();
  const handlers3 = new Map<string, Array<(event: any, ctx: any) => any>>();
  const sent2: any[] = [];
  const sent3: any[] = [];

  const makeCtx = () => ({
    cwd,
    isProjectTrusted: () => true,
    sessionManager: unsavedSession,
    model: { provider: "provider/current", id: "model-id" },
    ui: { setStatus() {} },
    isIdle: () => true,
    hasPendingMessages: () => false,
  });
  const register = (
    handlers: Map<string, Array<(event: any, ctx: any) => any>>,
    sendMessage: (message: any, options: any) => void,
  ) =>
    extension({
      registerTool() {},
      registerCommand() {},
      registerMessageRenderer() {},
      on(event: string, handler: (event: any, ctx: any) => any) {
        const existing = handlers.get(event) ?? [];
        existing.push(handler);
        handlers.set(event, existing);
      },
      sendMessage,
      getThinkingLevel: () => "medium",
    } as any);

  try {
    register(handlers1, () => {});
    await handlers1.get("session_start")?.[0]?.(
      { reason: "startup" },
      makeCtx(),
    );
    const first = __test.addMockAgent("1", {
      status: "completed",
      completionResult: "first result",
      processExited: true,
      exitCode: 0,
      process: {
        kill() {},
        stdin: { destroyed: false, write() {}, end() {} },
      } as unknown as ChildProcess,
    });
    const second = __test.addMockAgent("2", {
      status: "completed",
      completionResult: "second result",
      processExited: true,
      exitCode: 0,
      process: {
        kill() {},
        stdin: { destroyed: false, write() {}, end() {} },
      } as unknown as ChildProcess,
    });
    await handlers1.get("session_shutdown")?.[0]?.({ reason: "reload" }, {});
    __test.notifyAgentCompletion(first);
    __test.notifyAgentCompletion(second);

    register(handlers2, (message: any) => {
      sent2.push(message);
      if (sent2.length === 1) {
        void handlers2.get("session_shutdown")?.[0]?.({ reason: "reload" }, {});
      }
    });
    await handlers2.get("session_start")?.[0]?.(
      { reason: "reload" },
      makeCtx(),
    );
    await handlers2.get("resources_discover")?.[0]?.({ reason: "reload" }, {});
    await wait(10);
    assert.equal(sent2.length, 1);
    assert.match(sent2[0].content, /first result/);

    register(handlers3, (message: any) => {
      sent3.push(message);
    });
    await handlers3.get("session_start")?.[0]?.(
      { reason: "reload" },
      makeCtx(),
    );
    await handlers3.get("resources_discover")?.[0]?.({ reason: "reload" }, {});
    await wait(10);
    assert.equal(sent3.length, 1);
    assert.match(sent3[0].content, /second result/);
  } finally {
    __test.resetState();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("intentional termination suppresses completion messages", () => {
  __test.resetState();
  const sent = captureCompletions();
  let killCalls = 0;
  const process = {
    kill() {
      killCalls++;
    },
    stdin: {
      destroyed: false,
      write() {},
      end() {},
    },
  } as unknown as ChildProcess;
  const agent = __test.addMockAgent("T-intentional", { process });

  __test.terminateSubAgentWithoutNotification(agent, "killed by parent");
  __test.notifyAgentCompletion(agent);

  assert.equal(agent.status, "interrupted");
  assert.equal(agent.completionNotified, true);
  assert.equal(killCalls, 1);
  assert.equal(sent.length, 0);
});

test("activity history and streaming previews are bounded", () => {
  __test.resetState();
  const agent = __test.addMockAgent("T-bounded");

  for (let index = 0; index < 75; index++) {
    __test.recordActivity(agent, `${index}:${"x".repeat(1500)}`);
  }
  __test.handleSubAgentEvent(agent, {
    type: "message_update",
    assistantMessageEvent: {
      type: "text_delta",
      delta: "y".repeat(6000),
    },
  });

  assert.equal(agent.activity.length, 50);
  assert.ok(agent.activity.every((entry) => entry.length <= 1000));
  assert.equal(agent.currentResponsePreview.length, 4000);
});

test("completion closes child stdin and removes it from tracking", () => {
  __test.resetState();
  let endCalls = 0;
  const process = {
    kill() {},
    stdin: {
      destroyed: false,
      write() {},
      end() {
        endCalls++;
      },
    },
  } as unknown as ChildProcess;
  const agent = __test.addMockAgent("T-cleanup", {
    process,
    completionResult: "done",
  });

  __test.settleSubAgent(agent, "finished");

  assert.equal(endCalls, 1);
});

test("completed fleet sessions are retained with a bounded history", () => {
  __test.resetState();
  const source = __test.createFleetDataSource();

  for (let index = 0; index < 21; index++) {
    const agent = __test.addMockAgent(`T-recent-${index}`, {
      processExited: true,
      completionResult: `result ${index}`,
      startTime: Date.now() + index,
    });
    __test.settleSubAgent(agent, "finished");
  }

  const retained = source.listAgents();
  assert.equal(retained.length, 20);
  assert.ok(!retained.some((agent) => agent.id === "T-recent-0"));
  assert.equal(retained[0]?.id, "T-recent-20");
  assert.equal(retained[0]?.status, "completed");
  assert.equal(source.getAgent("T-recent-20")?.task, "test task");

  assert.equal(source.remove("T-recent-20").ok, true);
  assert.equal(source.getAgent("T-recent-20"), undefined);
  assert.equal(
    source.removeAllFinished().message,
    "Removed 19 finished sub-agents.",
  );
  assert.equal(source.listAgents().length, 0);
});

test("fleet stop actions terminate active agents but retain their sessions", () => {
  __test.resetState();
  const source = __test.createFleetDataSource();
  __test.addMockAgent("T-stop-one");
  __test.addMockAgent("T-stop-two");

  assert.equal(source.stop("T-stop-one").ok, true);
  assert.equal(source.getAgent("T-stop-one")?.status, "interrupted");
  assert.ok(source.listAgents().some((agent) => agent.id === "T-stop-one"));

  assert.equal(source.stopAllRunning().message, "Stopped 1 running sub-agent.");
  assert.equal(source.getAgent("T-stop-two")?.status, "interrupted");
  assert.equal(source.listAgents().length, 2);

  // It had finished its work, so this is no interruption.
  __test.addMockAgent("T-stop-idle", { status: "idle", endTime: 1000 });
  assert.equal(source.stop("T-stop-idle").ok, true);
  const finished = source.getAgent("T-stop-idle");
  assert.equal(finished?.status, "completed");
  assert.equal(finished?.closeReason, undefined);
  assert.equal(finished?.endTime, 1000);
});

test("fleet window names the states, and h explains them", () => {
  const states = {
    completed: "Done",
    idle: "Idle",
    error: "Failed",
    interrupted: "Stopped",
  };
  const agents = Object.keys(states).map((status, index) => ({
    id: String(index),
    agentType: "worker",
    status: status as FleetAgentDetail["status"],
    taskTitle: "task",
    task: "task",
    startTime: 0,
    endTime: 1000,
    activity: [],
    currentResponsePreview: "",
  }));
  let isClosed = false;
  const component = new SubagentFleetComponent(
    { terminal: { rows: 40, columns: 90 }, requestRender() {} } as never,
    {
      fg: (_color: string, text: string) => text,
      bg: (_color: string, text: string) => text,
      bold: (text: string) => text,
    } as never,
    {
      listAgents: () => agents,
      getAgent: (id: string) => agents.find((agent) => agent.id === id),
    } as never,
    () => {
      isClosed = true;
    },
    60_000,
  );
  const readScreen = () => component.render(90).join("\n");

  try {
    for (const [index, label] of Object.values(states).entries()) {
      assert.match(readScreen(), new RegExp(`0${index} worker +${label}│`));
    }
    for (const closeKey of ["\x1b", "h", "?", "q"]) {
      component.handleInput("h");
      for (const label of Object.values(states)) {
        assert.match(readScreen(), new RegExp(`[✓■✗] ${label} +\\w`));
      }
      component.handleInput("x");
      assert.match(readScreen(), /Sub-agents: Help/);
      component.handleInput(closeKey);
      assert.doesNotMatch(readScreen(), /Sub-agents: Help/);
      assert.equal(isClosed, false);
    }
    component.handleInput("?");
    assert.match(readScreen(), /Sub-agents: Help/);
    for (const width of [36, 60, 90]) {
      assert.ok(component.render(width).every((l) => visibleWidth(l) <= width));
    }
  } finally {
    component.dispose();
  }
});

test("registers the supported command surface and steers all agents", async () => {
  __test.resetState();
  const tools: any[] = [];
  const commands: any[] = [];
  const renderTheme = {
    fg: (_color: string, text: string) => text,
    bg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  } as never;
  extension({
    registerTool: (tool: any) => tools.push(tool),
    registerCommand: (name: string, command: any) =>
      commands.push({ name, command }),
    registerMessageRenderer() {},
    on() {},
    sendMessage() {},
  } as any);

  assert.ok(tools.some((tool) => tool.name === "subagent_steer"));
  assert.ok(tools.some((tool) => tool.name === "subagent_status"));
  assert.ok(!tools.some((tool) => tool.name === "subagent_notify"));

  const subagentCommand = commands.find((entry) => entry.name === "subagent");
  const completions = subagentCommand.command.getArgumentCompletions("");
  assert.ok(completions.some((entry: any) => entry.value === "steer"));
  assert.ok(!completions.some((entry: any) => entry.value === "notify"));
  for (const removedCommand of ["show", "hide", "status"]) {
    assert.ok(
      !completions.some((entry: any) => entry.value === removedCommand),
    );
  }

  const rejectedCommands: Array<{ message: string; level: string }> = [];
  for (const removedCommand of ["show", "hide", "status"]) {
    await subagentCommand.command.handler(removedCommand, {
      cwd: process.cwd(),
      ui: {
        notify: (message: string, level: string) =>
          rejectedCommands.push({ message, level }),
      },
    });
  }
  assert.equal(rejectedCommands.length, 3);
  assert.ok(
    rejectedCommands.every(
      ({ message, level }) => message.startsWith("Usage:") && level === "error",
    ),
  );

  const plainCommandNotifications: string[] = [];
  await subagentCommand.command.handler("", {
    cwd: process.cwd(),
    hasUI: false,
    ui: {
      notify: (message: string) => plainCommandNotifications.push(message),
    },
  });
  assert.deepEqual(plainCommandNotifications, []);

  const agent = __test.addMockAgent("T-steer");
  const steerTool = tools.find((tool) => tool.name === "subagent_steer");
  const result = await steerTool.execute(
    "call-steer",
    { agent_id: agent.id, text: "Focus on the requested scope" },
    undefined,
    undefined,
    undefined,
  );
  assert.equal(result.details.sent, true);
  assert.equal(
    result.content[0].text,
    "Sent guidance to sub-agent T-steer: Focus on the requested scope",
  );
  assert.ok(
    agent.activity.some((entry) =>
      entry.includes("Parent guidance: Focus on the requested scope"),
    ),
  );

  const secondAgent = __test.addMockAgent("T-steer-all");
  const unavailableAgent = __test.addMockAgent("T-steer-unavailable");
  (unavailableAgent.process.stdin as any).destroyed = true;
  const allResult = await steerTool.execute(
    "call-steer-all",
    { agent_id: "all", text: "Stop expanding scope" },
    undefined,
    undefined,
    undefined,
  );
  assert.equal(allResult.details.targeted, 3);
  assert.equal(allResult.details.sent, 2);
  assert.equal(allResult.details.failed, 1);
  assert.ok(allResult.content[0].text.includes("✓ T-steer: sent"));
  assert.ok(allResult.content[0].text.includes("✓ T-steer-all: sent"));
  assert.ok(
    allResult.content[0].text.includes(
      "✗ T-steer-unavailable: cannot receive guidance",
    ),
  );
  assert.ok(
    secondAgent.activity.some((entry) =>
      entry.includes("Parent guidance: Stop expanding scope"),
    ),
  );

  const compactSteer = steerTool.renderResult(
    allResult,
    { expanded: false, isPartial: false },
    renderTheme,
    { isError: false },
  );
  const compactSteerLines = compactSteer.render(120);
  assert.equal(compactSteerLines.length, 1);
  assert.equal(
    compactSteerLines[0],
    "subagent_steer 🤖🛞 Sent guidance (2/3): Stop expanding scope",
  );
  const narrowSteer = compactSteer.render(45)[0] ?? "";
  assert.ok(visibleWidth(narrowSteer) <= 45);
  assert.ok(narrowSteer.replace(/\x1b\[[0-9;]*m/g, "").endsWith("..."));
  assert.ok(!narrowSteer.includes("\x1b[0m"));

  const expandedSteer = steerTool.renderResult(
    allResult,
    { expanded: true, isPartial: false },
    renderTheme,
    { isError: false },
  );
  assert.deepEqual(
    expandedSteer.render(120).map((line: string) => line.trimEnd()),
    [
      "",
      "Sent guidance to 2/3 running sub-agents: Stop expanding scope",
      "",
      "✓ T-steer: sent",
      "✓ T-steer-all: sent",
      "✗ T-steer-unavailable: cannot receive guidance",
    ],
  );
  const compactCall = steerTool.renderCall(
    { agent_id: "all", text: "Stop expanding scope" },
    renderTheme,
    { expanded: false } as never,
  );
  assert.deepEqual(compactCall.render(120), []);
  const partialSteer = steerTool.renderResult(
    allResult,
    { expanded: false, isPartial: true },
    renderTheme,
    { isError: false },
  );
  assert.deepEqual(
    partialSteer.render(120).map((line: string) => line.trimEnd()),
    ["🤖🛞 Steering..."],
  );

  const notifications: Array<{ message: string; level: string }> = [];
  await subagentCommand.command.handler("steer all Finish now", {
    cwd: process.cwd(),
    ui: {
      notify: (message: string, level: string) =>
        notifications.push({ message, level }),
    },
  });
  assert.ok(notifications[0]?.message.includes("Sent guidance to 2/3"));
  assert.equal(notifications[0]?.level, "warning");
});

test("child-only completion tool submits one result and respects keep-alive", async () => {
  __test.resetState();
  const previousChild = process.env.PI_SUBAGENT_CHILD;
  const previousDisable = process.env.PI_SUBAGENT_DISABLE_RECURSION;
  const previousKeepAlive = process.env.PI_SUBAGENT_KEEP_ALIVE;
  process.env.PI_SUBAGENT_CHILD = "1";
  process.env.PI_SUBAGENT_DISABLE_RECURSION = "1";
  delete process.env.PI_SUBAGENT_KEEP_ALIVE;

  try {
    const tools: any[] = [];
    extension({ registerTool: (tool: any) => tools.push(tool) } as any);
    assert.deepEqual(
      tools.map((tool) => tool.name),
      ["subagent_complete", "subagent_report"],
    );

    let shutdownCalls = 0;
    const result = await tools[0].execute(
      "call-1",
      { result: "done" },
      undefined,
      undefined,
      { shutdown: () => shutdownCalls++ },
    );

    assert.equal(result.details.completed, true);
    assert.equal(result.terminate, true);
    assert.equal(shutdownCalls, 1);
    assert.equal(
      result.content[0].text,
      "Result submitted. The child sub-agent will now exit.",
    );

    process.env.PI_SUBAGENT_KEEP_ALIVE = "1";
    const sustained = await tools[0].execute(
      "call-2",
      { result: "finished but staying alive" },
      undefined,
      undefined,
      { shutdown: () => shutdownCalls++ },
    );

    assert.equal(sustained.details.completed, true);
    assert.equal(sustained.terminate, true);
    assert.equal(shutdownCalls, 1);
    assert.equal(sustained.content[0].text, "Result submitted.");

    const report = await tools[1].execute(
      "call-3",
      { result: "halfway done" },
      undefined,
      undefined,
      { shutdown: () => shutdownCalls++ },
    );
    assert.equal(report.details.reported, true);
    assert.equal(report.details.result, "halfway done");
    assert.equal(report.terminate, undefined);
    assert.equal(shutdownCalls, 1);
    assert.match(
      report.content[0].text,
      /delivered only if the parent requested/,
    );
    assert.match(report.content[0].text, /continue the original task/);
    await assert.rejects(() =>
      tools[1].execute("call-4", { result: " " }, undefined, undefined, {
        shutdown: () => shutdownCalls++,
      }),
    );
  } finally {
    if (previousChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = previousChild;
    if (previousDisable === undefined)
      delete process.env.PI_SUBAGENT_DISABLE_RECURSION;
    else process.env.PI_SUBAGENT_DISABLE_RECURSION = previousDisable;
    if (previousKeepAlive === undefined)
      delete process.env.PI_SUBAGENT_KEEP_ALIVE;
    else process.env.PI_SUBAGENT_KEEP_ALIVE = previousKeepAlive;
  }
});

test("isToolAvailable respects tool allowlists and exclusions", () => {
  assert.equal(__test.isToolAvailable("subagent_report"), true);
  assert.equal(
    __test.isToolAvailable("subagent_report", ["read", "grep"]),
    false,
  );
  assert.equal(
    __test.isToolAvailable("subagent_report", ["read", "subagent_report"]),
    true,
  );
  assert.equal(
    __test.isToolAvailable("subagent_report", ["read", "subagent_*"]),
    true,
  );
  assert.equal(
    __test.isToolAvailable("subagent_report", ["+read", "-grep"]),
    true,
  );
  assert.equal(
    __test.isToolAvailable("subagent_report", ["+read", "-subagent_report"]),
    false,
  );
  assert.equal(
    __test.isToolAvailable("subagent_report", ["read"], ["subagent_*"]),
    false,
  );
  assert.equal(
    __test.isToolAvailable(
      "subagent_report",
      ["subagent_report"],
      ["subagent_report"],
    ),
    false,
  );
  assert.equal(
    __test.isToolAvailable("subagent_complete", ["read", "subagent_report"]),
    false,
  );
});

test("check-in asks a running agent once and delivers only requested reports", () => {
  __test.resetState();
  const sent = captureCompletions();
  const writes: string[] = [];
  const process = {
    kill() {},
    stdin: {
      destroyed: false,
      write(chunk: string) {
        writes.push(chunk);
      },
      end() {},
    },
  } as unknown as ChildProcess;
  const agent = __test.addMockAgent("T-checkin", { process });

  assert.equal(__test.checkinSubAgent(agent.id).ok, true);
  assert.equal(agent.pendingCheckin, true);
  assert.equal(writes.length, 1);
  const steer = JSON.parse(writes[0] ?? "{}");
  assert.equal(steer.type, "steer");
  assert.match(steer.message, /subagent_report/);
  assert.deepEqual(__test.checkinSubAgent(agent.id), {
    ok: false,
    reason: "checkin_pending",
  });

  __test.handleSubAgentEvent(agent, {
    type: "tool_execution_end",
    toolCallId: "report-0",
    toolName: "subagent_report",
    isError: true,
  });
  assert.equal(agent.pendingCheckin, true);
  assert.equal(sent.length, 0);

  __test.handleSubAgentEvent(agent, {
    type: "tool_execution_start",
    toolCallId: "report-1",
    toolName: "subagent_report",
    args: { result: "halfway done" },
  });
  assert.equal(sent.length, 0);
  __test.handleSubAgentEvent(agent, {
    type: "tool_execution_end",
    toolCallId: "report-1",
    toolName: "subagent_report",
    result: { details: { reported: true, result: "halfway done" } },
    isError: false,
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.details?.kind, "checkin");
  assert.equal(sent[0]?.details?.agentId, agent.id);
  assert.ok(sent[0]?.content.includes("halfway done"));
  assert.equal(agent.status, "running");
  assert.equal(agent.completionResult, undefined);
  assert.equal(agent.pendingCheckin, false);

  __test.handleSubAgentEvent(agent, {
    type: "tool_execution_end",
    toolCallId: "report-2",
    toolName: "subagent_report",
    result: { details: { reported: true, result: "unprompted" } },
    isError: false,
  });
  assert.equal(sent.length, 1);
  assert.ok(
    agent.activity.some((entry) => entry.includes("Unprompted report ignored")),
  );

  const idle = __test.addMockAgent("T-checkin-idle", { status: "idle" });
  assert.deepEqual(__test.checkinSubAgent(idle.id), {
    ok: false,
    reason: "idle",
  });
  const done = __test.addMockAgent("T-checkin-done", {
    status: "completed",
  });
  assert.deepEqual(__test.checkinSubAgent(done.id), {
    ok: false,
    reason: "already_finished",
  });
  const fork = __test.addMockAgent("T-checkin-fork", {
    checkinSupported: false,
  });
  assert.deepEqual(__test.checkinSubAgent(fork.id), {
    ok: false,
    reason: "unsupported",
  });
  assert.deepEqual(__test.checkinSubAgent("missing"), {
    ok: false,
    reason: "not_found",
  });

  const unavailable = __test.addMockAgent("T-checkin-stdin", {
    process: {
      kill() {},
      stdin: { destroyed: true, write() {}, end() {} },
    } as unknown as ChildProcess,
  });
  assert.deepEqual(__test.checkinSubAgent(unavailable.id), {
    ok: false,
    reason: "stdin_unavailable",
  });
  assert.equal(unavailable.pendingCheckin, undefined);

  const killed = __test.addMockAgent("T-checkin-kill");
  assert.equal(__test.checkinSubAgent(killed.id).ok, true);
  __test.terminateSubAgentWithoutNotification(killed, "killed by parent");
  assert.equal(killed.pendingCheckin, false);

  const completing = __test.addMockAgent("T-checkin-complete");
  assert.equal(__test.checkinSubAgent(completing.id).ok, true);
  __test.handleSubAgentEvent(completing, {
    type: "tool_execution_start",
    toolCallId: "completion-1",
    toolName: "subagent_complete",
    args: { result: "final result" },
  });
  __test.handleSubAgentEvent(completing, {
    type: "tool_execution_end",
    toolCallId: "completion-1",
    toolName: "subagent_complete",
    isError: false,
  });
  assert.equal(completing.completionResult, "final result");
  assert.equal(completing.pendingCheckin, true);
  assert.deepEqual(__test.checkinSubAgent(completing.id), {
    ok: false,
    reason: "already_finished",
  });

  __test.handleSubAgentEvent(completing, {
    type: "tool_execution_start",
    toolCallId: "completion-2",
    toolName: "subagent_complete",
    args: { result: "Already submitted." },
  });
  __test.handleSubAgentEvent(completing, {
    type: "tool_execution_end",
    toolCallId: "completion-2",
    toolName: "subagent_complete",
    isError: false,
  });
  assert.equal(completing.completionResult, "final result");
  __test.handleSubAgentEvent(completing, { type: "agent_settled" });
  assert.equal(completing.pendingCheckin, false);
  assert.equal(completing.status, "completed");

  const revised = __test.addMockAgent("T-complete-revise");
  __test.handleSubAgentEvent(revised, {
    type: "tool_execution_start",
    toolCallId: "completion-v1",
    toolName: "subagent_complete",
    args: { result: "v1" },
  });
  __test.handleSubAgentEvent(revised, {
    type: "tool_execution_end",
    toolCallId: "completion-v1",
    toolName: "subagent_complete",
    isError: false,
  });
  assert.equal(revised.completionResult, "v1");
  __test.handleSubAgentEvent(revised, {
    type: "tool_execution_start",
    toolCallId: "completion-v2",
    toolName: "subagent_complete",
    args: { result: "v2" },
  });
  __test.handleSubAgentEvent(revised, {
    type: "tool_execution_end",
    toolCallId: "completion-v2",
    toolName: "subagent_complete",
    isError: false,
  });
  assert.equal(revised.completionResult, "v2");

  const rpcFailed = __test.addMockAgent("T-checkin-rpc");
  assert.equal(__test.checkinSubAgent(rpcFailed.id).ok, true);
  assert.ok(rpcFailed.pendingCheckinRequestId);
  __test.handleSubAgentEvent(rpcFailed, {
    type: "response",
    command: "steer",
    success: false,
    id: rpcFailed.pendingCheckinRequestId,
  });
  assert.equal(rpcFailed.pendingCheckin, false);
  assert.equal(__test.checkinSubAgent(rpcFailed.id).ok, true);

  const settling = __test.addMockAgent("T-checkin-settle", {
    reusable: true,
  });
  assert.equal(__test.checkinSubAgent(settling.id).ok, true);
  __test.handleSubAgentEvent(settling, {
    type: "message_end",
    message: assistantMessage("finished"),
  });
  __test.handleSubAgentEvent(settling, { type: "agent_settled" });
  assert.equal(settling.status, "idle");
  assert.equal(settling.pendingCheckin, false);
});

test("subagent_checkin tool reports request and failures", async () => {
  __test.resetState();
  const previousChild = process.env.PI_SUBAGENT_CHILD;
  const previousDisable = process.env.PI_SUBAGENT_DISABLE_RECURSION;
  delete process.env.PI_SUBAGENT_CHILD;
  delete process.env.PI_SUBAGENT_DISABLE_RECURSION;
  try {
    const tools: any[] = [];
    const renderers = new Map<string, any>();
    extension({
      registerTool: (tool: any) => tools.push(tool),
      registerCommand() {},
      registerMessageRenderer: (type: string, renderer: any) =>
        renderers.set(type, renderer),
      on() {},
      sendMessage() {},
      getThinkingLevel: () => "medium",
    } as any);
    const tool = tools.find((entry) => entry.name === "subagent_checkin");
    assert.ok(tool);
    const agent = __test.addMockAgent("T-tool-checkin");
    const ok = await tool.execute(
      "call-1",
      { agent_id: agent.id },
      undefined,
      undefined,
      {},
    );
    assert.equal(ok.details.requested, true);
    assert.match(ok.content[0].text, /Requested a check-in/);
    const pending = await tool.execute(
      "call-2",
      { agent_id: agent.id },
      undefined,
      undefined,
      {},
    );
    assert.equal(pending.isError, true);
    assert.equal(pending.details.reason, "checkin_pending");
    assert.match(pending.content[0].text, /subagent_steer/);
    const missing = await tool.execute(
      "call-3",
      { agent_id: "missing" },
      undefined,
      undefined,
      {},
    );
    assert.equal(missing.isError, true);
    assert.equal(missing.details.reason, "not_found");

    const renderer = renderers.get("subagent-complete");
    assert.ok(renderer);
    const theme = {
      fg: (_color: string, text: string) => text,
      bg: (_color: string, text: string) => text,
      bold: (text: string) => text,
    } as never;
    const message = {
      content: "🤖📣 Sub-agent 7 check-in | [worker] task\n\nprogress report",
      details: {
        kind: "checkin",
        agentId: "7",
        agentType: "worker",
        taskTitle: "task",
      },
    };
    const collapsed = renderer(message, { expanded: false }, theme);
    assert.ok(
      collapsed.render(120).join("\n").includes("Sub-agent 7 check-in"),
    );
    const expanded = renderer(message, { expanded: true }, theme);
    assert.ok(expanded.render(120).join("\n").includes("progress report"));
    const collapsedLine = (details: object): string =>
      renderer(
        { content: "", details: { agentId: "7", ...details } },
        { expanded: false },
        theme,
      )
        .render(120)
        .join("\n");
    assert.match(
      collapsedLine({ kind: "checkin", contextTokens: 50_000 }),
      /check-in, 50k tokens of context \| /,
    );
    assert.match(
      collapsedLine({ durationSec: 22, contextTokens: 50_000 }),
      /completed in 22s, 50k tokens of context \| /,
    );
  } finally {
    if (previousChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = previousChild;
    if (previousDisable === undefined)
      delete process.env.PI_SUBAGENT_DISABLE_RECURSION;
    else process.env.PI_SUBAGENT_DISABLE_RECURSION = previousDisable;
  }
});

test("parses reusable agents and keeps forked profiles one-shot", () => {
  const agentDir = createAgentSettingsDir({
    "pi-subagent": {
      agents: {
        research: {
          model: "provider/research",
          reusable: true,
          tools: [" read ", "grep", "grep", "mcp__docs__*"],
          excludeTools: ["bash", "mcp__private__*"],
        },
        worker: { model: "provider/worker", reusable: false },
        flexible: { model: "provider/flexible" },
        blind: {
          reusable: true,
          whenToUse: "Blind review",
          thinkingLevel: "high",
        },
        snapshot: {
          model: "provider/snapshot",
          fork: "session-id",
          reusable: true,
          excludeTools: ["write"],
        },
      },
    },
  });
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const settings = __test.getPiSubagentSettings("/tmp/no-project", true);
    assert.equal(settings.agents?.research?.reusable, true);
    assert.deepEqual(settings.agents?.research?.tools, [
      "read",
      "grep",
      "mcp__docs__*",
    ]);
    assert.deepEqual(settings.agents?.research?.excludeTools, [
      "bash",
      "mcp__private__*",
    ]);
    assert.equal(settings.agents?.worker?.reusable, false);
    assert.equal(settings.agents?.flexible?.reusable, undefined);
    assert.deepEqual(settings.agents?.blind, {
      reusable: true,
      whenToUse: "Blind review",
      thinkingLevel: "high",
    });
    assert.equal(settings.agents?.snapshot?.fork, "session-id");
    assert.equal(settings.agents?.snapshot?.reusable, undefined);
    assert.deepEqual(settings.agents?.snapshot?.excludeTools, ["write"]);
    assert.equal(settings.agents?.snapshot?.tools, undefined);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("rejects invalid tool restriction configuration", () => {
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const dirs: string[] = [];
  const badConfigs: Array<{
    config: Record<string, unknown>;
    error: RegExp;
  }> = [
    {
      config: { tools: "read,grep" },
      error: /"tools" must be an array/,
    },
    {
      config: { tools: ["read", 42] },
      error: /"tools" entries must be non-empty strings/,
    },
    {
      config: { tools: [] },
      error: /"tools" must include at least one/,
    },
    {
      config: { tools: ["read", "+grep"] },
      error: /cannot mix tool names with \+name or -name/,
    },
    {
      config: { tools: ["+mcp__*"] },
      error: /must be exact names, not patterns/,
    },
    {
      config: { excludeTools: [" "] },
      error: /"excludeTools" entries must be non-empty strings/,
    },
    {
      config: { extraArgs: "--flag" },
      error: /"extraArgs" must be an array of non-empty strings/,
    },
    {
      config: { extraArgs: ["--flag", ""] },
      error: /"extraArgs" must be an array of non-empty strings/,
    },
  ];
  try {
    for (const { config, error } of badConfigs) {
      const agentDir = createAgentSettingsDir({
        "pi-subagent": { agents: { research: { model: "p/m", ...config } } },
      });
      dirs.push(agentDir);
      process.env.PI_CODING_AGENT_DIR = agentDir;
      assert.throws(
        () => __test.getPiSubagentSettings("/tmp/no-project", true),
        error,
      );
    }
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
});

test("spawns reusable agents with keep-alive and a reuse nudge", async () => {
  __test.resetState();
  const agentDir = createAgentSettingsDir({});
  const cwd = createProjectSettings({
    research: {
      model: "provider/research",
      tools: ["read", "grep", "web_search"],
      excludeTools: ["bash", "edit", "write"],
    },
    worker: {
      model: "provider/worker",
      reusable: false,
      extraArgs: ["--flag", "-e", "a b", "-e", "c"],
    },
  });
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousKeepAlive = process.env.PI_SUBAGENT_KEEP_ALIVE;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  delete process.env.PI_SUBAGENT_KEEP_ALIVE;

  const spawnCalls: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = [];
  const { proc, writes } = createFakeChildProcess();
  const tools: any[] = [];
  __test.setSpawnProcess(((
    _command: string,
    args: string[],
    options?: { env?: NodeJS.ProcessEnv },
  ) => {
    spawnCalls.push({ args, env: options?.env });
    return proc;
  }) as never);

  try {
    extension({
      registerTool: (tool: any) => tools.push(tool),
      registerCommand() {},
      registerMessageRenderer() {},
      on() {},
      sendMessage() {},
      getThinkingLevel: () => "high",
    } as any);
    const spawnTool = tools.find((tool) => tool.name === "subagent_spawn");
    assert.ok(spawnTool);
    assert.ok(tools.some((tool) => tool.name === "subagent_continue"));
    const listTypesTool = tools.find(
      (tool) => tool.name === "subagent_list_types",
    );
    assert.ok(listTypesTool);

    const ctx = {
      cwd,
      isProjectTrusted: () => true,
      sessionManager: unsavedSession,
      model: { provider: "provider/current", id: "model-id" },
    };
    const listed = await listTypesTool.execute(
      "call-list",
      {},
      undefined,
      undefined,
      ctx,
    );
    assert.match(listed.content[0].text, /tools: read, grep, web_search/);
    assert.match(listed.content[0].text, /excludeTools: bash, edit, write/);
    assert.deepEqual(listed.details.agents[0].tools, [
      "read",
      "grep",
      "web_search",
    ]);
    assert.deepEqual(listed.details.agents[0].excludeTools, [
      "bash",
      "edit",
      "write",
    ]);

    const reusableResult = await spawnTool.execute(
      "call-reusable",
      { task: "investigate cache", agent: "research" },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(spawnCalls[0]?.env?.PI_SUBAGENT_KEEP_ALIVE, "1");
    const toolFlag = spawnCalls[0]?.args.indexOf("--tools") ?? -1;
    assert.ok(toolFlag >= 0);
    assert.equal(spawnCalls[0]?.args[toolFlag + 1], "read,grep,web_search");
    const excludeFlag = spawnCalls[0]?.args.indexOf("--exclude-tools") ?? -1;
    assert.ok(excludeFlag >= 0);
    assert.equal(spawnCalls[0]?.args[excludeFlag + 1], "bash,edit,write");
    assert.equal(reusableResult.details.reusable, true);
    assert.match(
      reusableResult.content[0].text,
      /Reusable: true\. Continue this sub-agent only for a direct follow-up/,
    );
    const initialPrompt = JSON.parse(writes[0] ?? "{}").message as string;
    assert.match(initialPrompt, /investigate cache/);
    assert.doesNotMatch(initialPrompt, /reusable/i);

    await spawnTool.execute(
      "call-worker",
      { task: "separate task", agent: "worker" },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(spawnCalls[1]?.env?.PI_SUBAGENT_KEEP_ALIVE, undefined);
    assert.ok(!spawnCalls[1]?.args.includes("--tools"));
    assert.ok(!spawnCalls[1]?.args.includes("--exclude-tools"));
    assert.deepEqual(spawnCalls[1]?.args.slice(-5), [
      "--flag",
      "-e",
      "a b",
      "-e",
      "c",
    ]);
    assert.ok(!spawnCalls[0]?.args.includes("--flag"));
    assert.match(listed.content[0].text, /extraArgs: --flag -e a b -e c/);
  } finally {
    __test.resetState();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousKeepAlive === undefined)
      delete process.env.PI_SUBAGENT_KEEP_ALIVE;
    else process.env.PI_SUBAGENT_KEEP_ALIVE = previousKeepAlive;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("agents are reusable unless the type or the spawn opts out", async () => {
  __test.resetState();
  const agentDir = createAgentSettingsDir({});
  const cwd = createProjectSettings({
    flexible: { model: "provider/flexible" },
    blocked: { model: "provider/blocked", reusable: false },
    forced: { model: "provider/forced", reusable: true },
  });
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousKeepAlive = process.env.PI_SUBAGENT_KEEP_ALIVE;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  delete process.env.PI_SUBAGENT_KEEP_ALIVE;

  const spawnCalls: Array<{ env?: NodeJS.ProcessEnv }> = [];
  const { proc } = createFakeChildProcess();
  const tools: any[] = [];
  const commands: any[] = [];
  __test.setSpawnProcess(((
    _command: string,
    _args: string[],
    options?: { env?: NodeJS.ProcessEnv },
  ) => {
    spawnCalls.push({ env: options?.env });
    return proc;
  }) as never);

  try {
    extension({
      registerTool: (tool: any) => tools.push(tool),
      registerCommand: (name: string, command: any) =>
        commands.push({ name, command }),
      registerMessageRenderer() {},
      on() {},
      sendMessage() {},
      getThinkingLevel: () => "medium",
    } as any);
    const ctx = {
      cwd,
      isProjectTrusted: () => true,
      sessionManager: unsavedSession,
      model: { provider: "provider/current", id: "model-id" },
    };
    const listTypesTool = tools.find(
      (tool) => tool.name === "subagent_list_types",
    );
    assert.ok(listTypesTool);
    const listed = await listTypesTool.execute(
      "call-list",
      {},
      undefined,
      undefined,
      ctx,
    );
    assert.match(listed.content[0].text, /flexible[\s\S]*reusable: true/);
    assert.match(listed.content[0].text, /blocked[\s\S]*reusable: false/);
    assert.match(listed.content[0].text, /forced[\s\S]*reusable: true/);
    const listedReusable = Object.fromEntries(
      listed.details.agents.map((agent: any) => [agent.name, agent.reusable]),
    );
    assert.equal(listedReusable.flexible, true);
    assert.equal(listedReusable.blocked, false);
    assert.equal(listedReusable.forced, true);

    const spawnTool = tools.find((tool) => tool.name === "subagent_spawn");
    assert.ok(spawnTool);
    const cases: Array<{
      agent: string;
      reusable?: boolean;
      expected: boolean;
    }> = [
      { agent: "flexible", expected: true },
      { agent: "flexible", reusable: true, expected: true },
      { agent: "flexible", reusable: false, expected: false },
      { agent: "blocked", reusable: true, expected: false },
      { agent: "forced", expected: true },
      { agent: "forced", reusable: false, expected: false },
    ];
    for (const [index, testCase] of cases.entries()) {
      const result = await spawnTool.execute(
        `call-${index}`,
        {
          task: `task ${index}`,
          agent: testCase.agent,
          ...(testCase.reusable !== undefined
            ? { reusable: testCase.reusable }
            : {}),
        },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(result.details.reusable, testCase.expected);
      assert.equal(
        spawnCalls[index]?.env?.PI_SUBAGENT_KEEP_ALIVE,
        testCase.expected ? "1" : undefined,
      );
    }

    const command = commands.find((entry) => entry.name === "subagent").command;
    const lastKeepAlive = () =>
      spawnCalls[spawnCalls.length - 1]?.env?.PI_SUBAGENT_KEEP_ALIVE;
    const commandCtx = { ...ctx, ui: { notify() {} } };
    for (const [agent, keepAlive] of [
      ["flexible", "1"],
      ["blocked", undefined],
    ]) {
      const before = spawnCalls.length;
      await command.handler(`spawn:${agent} from the command`, commandCtx);
      assert.equal(spawnCalls.length, before + 1);
      assert.equal(lastKeepAlive(), keepAlive);
    }

    // Keeping no idle agents makes every run one-shot.
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({ "pi-subagent": { maxIdleSubagents: 0 } }),
    );
    const relisted = await listTypesTool.execute(
      "call-relist",
      {},
      undefined,
      undefined,
      ctx,
    );
    assert.ok(
      relisted.details.agents.every((agent: any) => agent.reusable === false),
    );
    const oneShot = await spawnTool.execute(
      "call-one-shot",
      { task: "task", agent: "flexible" },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(oneShot.details.reusable, false);
    assert.equal(lastKeepAlive(), undefined);
  } finally {
    __test.resetState();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousKeepAlive === undefined)
      delete process.env.PI_SUBAGENT_KEEP_ALIVE;
    else process.env.PI_SUBAGENT_KEEP_ALIVE = previousKeepAlive;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("reusable agents settle idle, report continuation, and accept follow-up tasks", () => {
  __test.resetState();
  const sent = captureCompletions();
  let endCalls = 0;
  const writes: string[] = [];
  const process = {
    kill() {},
    stdin: {
      destroyed: false,
      write(chunk: string) {
        writes.push(chunk);
      },
      end() {
        endCalls++;
      },
    },
  } as unknown as ChildProcess;
  const agent = __test.addMockAgent("T-reuse", {
    process,
    reusable: true,
  });

  __test.handleSubAgentEvent(agent, {
    type: "message_end",
    message: assistantMessage("first result"),
  });
  __test.handleSubAgentEvent(agent, { type: "agent_settled" });

  assert.equal(agent.status, "idle");
  assert.equal(endCalls, 0);
  assert.equal(__test.getActiveAgentCount(), 0);
  assert.equal(sent.length, 1);
  assert.ok(sent[0]?.content.includes("first result"));
  assert.ok(sent[0]?.content.includes("idle and reusable"));
  assert.ok(sent[0]?.content.includes("3 most recent idle agents"));
  assert.ok(sent[0]?.content.includes(`subagent_continue(${agent.id}, task)`));
  assert.equal(sent[0]?.details?.reusable, true);

  const source = __test.createFleetDataSource();
  assert.equal(source.getAgent(agent.id)?.status, "idle");

  const continued = __test.continueSubAgent(
    agent.id,
    "follow up on first task",
  );
  assert.equal(continued.ok, true);
  assert.equal(agent.status, "starting");
  assert.equal(agent.task, "follow up on first task");
  assert.equal(agent.completionNotified, false);
  assert.equal(agent.completionResult, undefined);
  assert.equal(writes.length, 1);
  const continuedPrompt = JSON.parse(writes[0] ?? "{}").message as string;
  assert.match(continuedPrompt, /Complete only this follow-up/);
  assert.match(continuedPrompt, /follow up on first task/);

  __test.handleSubAgentEvent(agent, { type: "agent_start" });
  assert.equal(agent.status, "running");
  __test.handleSubAgentEvent(agent, {
    type: "message_end",
    message: assistantMessage("second result"),
  });
  __test.handleSubAgentEvent(agent, { type: "agent_settled" });

  assert.equal(agent.status, "idle");
  assert.equal(sent.length, 2);
  assert.ok(sent[1]?.content.includes("second result"));
  assert.ok(sent[1]?.content.includes("idle and reusable"));

  const running = __test.addMockAgent("T-running", { reusable: true });
  assert.deepEqual(__test.continueSubAgent(running.id, "follow up"), {
    ok: false,
    reason: "not_idle",
  });
  const nonReusable = __test.addMockAgent("T-non-reusable", {
    status: "idle",
    reusable: false,
  });
  assert.deepEqual(__test.continueSubAgent(nonReusable.id, "follow up"), {
    ok: false,
    reason: "not_reusable",
  });
  assert.deepEqual(__test.continueSubAgent("missing", "follow up"), {
    ok: false,
    reason: "not_found",
  });
  assert.deepEqual(__test.continueSubAgent(agent.id, " "), {
    ok: false,
    reason: "empty_task",
  });
  __test.resetState();
});

test("continuing a reusable agent resets fleet activity for the new turn", () => {
  __test.resetState();
  const sent = captureCompletions();
  const agent = __test.addMockAgent("T-fleet-reset", {
    task: "first task",
    reusable: true,
  });

  __test.handleSubAgentEvent(agent, {
    type: "message_end",
    message: assistantMessage("first result"),
  });
  __test.handleSubAgentEvent(agent, {
    type: "tool_execution_start",
    toolName: "subagent_complete",
    toolCallId: "call-1",
    args: { result: "first result" },
  });
  __test.handleSubAgentEvent(agent, {
    type: "tool_execution_end",
    toolName: "subagent_complete",
    toolCallId: "call-1",
  });
  __test.handleSubAgentEvent(agent, { type: "agent_settled" });
  assert.equal(agent.status, "idle");
  assert.equal(
    agent.activity.filter((entry) => entry.includes("Completion")).length,
    2,
  );

  const continued = __test.continueSubAgent(agent.id, "follow up task");
  assert.equal(continued.ok, true);
  assert.equal(agent.activity.length, 0);

  const source = __test.createFleetDataSource();
  const detail = source.getAgent(agent.id);
  assert.equal(detail?.task, "follow up task");
  assert.equal(detail?.activity.length, 0);
  assert.equal(detail?.completionResult, undefined);

  const component = new SubagentFleetComponent(
    { terminal: { rows: 24, columns: 90 }, requestRender() {} } as never,
    {
      fg: (_color: string, text: string) => text,
      bg: (_color: string, text: string) => text,
      bold: (text: string) => text,
    } as never,
    source,
    () => {},
    60_000,
  );

  try {
    let lines = component.render(90);
    assert.equal(
      lines.filter((line) => line.includes("follow up task")).length,
      1,
    );
    assert.ok(lines.every((line) => !line.includes("first task")));
    assert.ok(lines.every((line) => !line.includes("Parent guidance")));
    assert.ok(lines.every((line) => !line.includes("Completion")));

    __test.handleSubAgentEvent(agent, { type: "agent_start" });
    __test.handleSubAgentEvent(agent, {
      type: "tool_execution_start",
      toolName: "subagent_complete",
      toolCallId: "call-2",
      args: { result: "second result" },
    });
    __test.handleSubAgentEvent(agent, {
      type: "tool_execution_end",
      toolName: "subagent_complete",
      toolCallId: "call-2",
    });
    __test.handleSubAgentEvent(agent, { type: "agent_settled" });
    assert.equal(agent.status, "idle");
    assert.equal(sent.length, 2);

    lines = component.render(90);
    assert.equal(
      lines.filter((line) => line.includes("follow up task")).length,
      1,
    );
    assert.equal(
      lines.filter((line) => line.includes("Completion requested")).length,
      1,
    );
    assert.equal(
      lines.filter((line) => line.includes("Completion accepted")).length,
      1,
    );
    assert.ok(lines.some((line) => line.includes("second result")));
    assert.ok(lines.every((line) => !line.includes("first result")));
  } finally {
    component.dispose();
    __test.resetState();
  }
});

test("subagent_continue tool continues only idle reusable agents", async () => {
  __test.resetState();
  const tools: any[] = [];
  extension({
    registerTool: (tool: any) => tools.push(tool),
    registerCommand() {},
    registerMessageRenderer() {},
    on() {},
    sendMessage() {},
    getThinkingLevel: () => "high",
  } as any);
  const continueTool = tools.find((tool) => tool.name === "subagent_continue");
  assert.ok(continueTool);

  const writes: string[] = [];
  const process = {
    kill() {},
    stdin: {
      destroyed: false,
      write(chunk: string) {
        writes.push(chunk);
      },
      end() {},
    },
  } as unknown as ChildProcess;
  const idle = __test.addMockAgent("T-tool-idle", {
    status: "idle",
    reusable: true,
    process,
  });
  const result = await continueTool.execute(
    "call-continue",
    { agent_id: idle.id, task: "check the next detail" },
    undefined,
    undefined,
    undefined,
  );
  assert.equal(result.details.continued, true);
  assert.equal(result.details.status, "starting");
  assert.match(result.content[0].text, /Sub-agent continued/);
  assert.match(result.content[0].text, /check the next detail/);
  assert.match(JSON.parse(writes[0] ?? "{}").message, /check the next detail/);

  const nonReusable = __test.addMockAgent("T-tool-nonreuse", {
    status: "idle",
    reusable: false,
  });
  const rejected = await continueTool.execute(
    "call-continue-rejected",
    { agent_id: nonReusable.id, task: "follow up" },
    undefined,
    undefined,
    undefined,
  );
  assert.equal(rejected.isError, true);
  assert.equal(rejected.details.reason, "not_reusable");
  assert.match(rejected.content[0].text, /not reusable/i);
  __test.resetState();
});

test("reusable agents that exited cannot remain idle", () => {
  __test.resetState();
  const sent = captureCompletions();
  const agent = __test.addMockAgent("T-reuse-exited", {
    reusable: true,
    processExited: true,
  });

  __test.handleSubAgentEvent(agent, {
    type: "message_end",
    message: assistantMessage("last words"),
  });
  __test.handleSubAgentEvent(agent, { type: "agent_settled" });

  assert.equal(agent.status, "completed");
  assert.equal(sent.length, 1);
  assert.ok(sent[0]?.content.includes("last words"));
  assert.ok(!sent[0]?.content.includes("idle and reusable"));
  __test.resetState();
});

test("normalizes maxIdleSubagents allowing zero and capping at 100", () => {
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const dirs: string[] = [];
  const cases: Array<[unknown, number | undefined]> = [
    [0, 0],
    [2.9, 2],
    [-1, undefined],
    ["3", undefined],
    [250, 100],
  ];
  try {
    for (const [value, expected] of cases) {
      const agentDir = createAgentSettingsDir({
        "pi-subagent": { maxIdleSubagents: value },
      });
      dirs.push(agentDir);
      process.env.PI_CODING_AGENT_DIR = agentDir;
      assert.equal(
        __test.getPiSubagentSettings("/tmp/no-project", true).maxIdleSubagents,
        expected,
      );
    }
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
});

test("idle limit closes least recently used idle agents, treating continued agents as new", () => {
  __test.resetState();
  const sent = captureCompletions();
  const killed: string[] = [];
  const makeAgent = (id: string) => ({
    agent: __test.addMockAgent(id, {
      reusable: true,
      process: {
        kill() {
          killed.push(id);
        },
        stdin: { destroyed: false, write() {}, end() {} },
      } as unknown as ChildProcess,
    }),
  });
  __test.setMaxIdleSubagents(2);

  const a = makeAgent("A");
  const b = makeAgent("B");
  settleAgentResult(a.agent, "result A");
  settleAgentResult(b.agent, "result B");
  assert.equal(__test.continueSubAgent(a.agent.id, "follow up A").ok, true);
  const c = makeAgent("C");
  settleAgentResult(c.agent, "result C");
  assert.equal(a.agent.status, "starting");
  assert.equal(b.agent.status, "idle");
  assert.equal(c.agent.status, "idle");
  assert.deepEqual(killed, []);

  settleAgentResult(a.agent, "result A2");

  assert.equal(a.agent.status, "idle");
  assert.equal(c.agent.status, "idle");
  assert.equal(b.agent.status, "completed");
  assert.equal(b.agent.closeReason, "idle_limit");
  assert.match(b.agent.lastAction ?? "", /closed \(idle limit\)/);
  assert.deepEqual(killed, ["B"]);
  assert.equal(sent.length, 4, "closing must not send an extra completion");
  const fleet = __test.createFleetDataSource();
  assert.equal(fleet.getAgent(b.agent.id)?.status, "completed");
  assert.equal(fleet.getAgent(b.agent.id)?.closeReason, "idle_limit");
  assert.equal(fleet.getAgent(b.agent.id)?.completionResult, "result B");
  assert.ok(
    fleet
      .getAgent(b.agent.id)
      ?.activity.some((entry) => /idle limit/i.test(entry)),
  );
  __test.resetState();
});

test("idle limit 0 closes newly finished agents and never closes running or starting agents", () => {
  __test.resetState();
  const sent = captureCompletions();
  const killed: string[] = [];
  const makeProc = (id: string) =>
    ({
      kill() {
        killed.push(id);
      },
      stdin: { destroyed: false, write() {}, end() {} },
    }) as unknown as ChildProcess;
  __test.setMaxIdleSubagents(0);

  const starting = __test.addMockAgent("S", {
    status: "starting",
    reusable: true,
    process: makeProc("S"),
  });
  const running = __test.addMockAgent("R", {
    status: "running",
    reusable: true,
    process: makeProc("R"),
  });
  const idle = __test.addMockAgent("A", {
    status: "running",
    reusable: true,
    process: makeProc("A"),
  });
  settleAgentResult(idle, "done A");

  assert.equal(idle.status, "completed");
  assert.equal(idle.closeReason, "idle_limit");
  assert.deepEqual(killed, ["A"]);
  assert.equal(starting.status, "starting");
  assert.equal(running.status, "running");
  assert.equal(sent.length, 1);
  assert.match(sent[0]?.content ?? "", /done A/);
  assert.ok(!sent[0]?.content.includes("errored"));
  __test.resetState();
});

test("subagent_continue reports an agent closed by the idle limit", async () => {
  __test.resetState();
  captureCompletions();
  const tools: any[] = [];
  extension({
    registerTool: (tool: any) => tools.push(tool),
    registerCommand() {},
    registerMessageRenderer() {},
    on() {},
    sendMessage() {},
    getThinkingLevel: () => "medium",
  } as any);
  const continueTool = tools.find((tool) => tool.name === "subagent_continue");
  assert.ok(continueTool);
  __test.setMaxIdleSubagents(0);
  const agent = __test.addMockAgent("A", { reusable: true });
  settleAgentResult(agent, "closed result");
  assert.equal(agent.status, "completed");

  const result = await continueTool.execute(
    "call-continue-closed",
    { agent_id: agent.id, task: "follow up" },
    undefined,
    undefined,
    undefined,
  );
  assert.equal(result.isError, true);
  assert.equal(result.details.reason, "closed_idle_limit");
  assert.match(
    result.content[0].text,
    /closed because of the idle limit.*[Ss]pawn a new sub-agent/,
  );
  assert.deepEqual(__test.continueSubAgent(agent.id, "follow up"), {
    ok: false,
    reason: "closed_idle_limit",
  });
  __test.resetState();
});

test("idle limit does not close an agent before its completion is delivered", async () => {
  __test.resetState();
  const agentDir = createAgentSettingsDir({
    "pi-subagent": { maxIdleSubagents: 0 },
  });
  const cwd = createProjectSettings({});
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const handlers1 = new Map<string, Array<(event: any, ctx: any) => any>>();
  const handlers2 = new Map<string, Array<(event: any, ctx: any) => any>>();
  const sent2: Array<{ message: any; options: any }> = [];
  let killCalls = 0;
  const makeCtx = () => ({
    cwd,
    isProjectTrusted: () => true,
    sessionManager: unsavedSession,
    model: { provider: "provider/current", id: "model-id" },
    ui: { setStatus() {} },
    isIdle: () => true,
    hasPendingMessages: () => false,
  });

  try {
    extension({
      registerTool() {},
      registerCommand() {},
      registerMessageRenderer() {},
      on(event: string, handler: (event: any, ctx: any) => any) {
        const existing = handlers1.get(event) ?? [];
        existing.push(handler);
        handlers1.set(event, existing);
      },
      sendMessage() {},
      getThinkingLevel: () => "medium",
    } as any);
    await handlers1.get("session_start")?.[0]?.(
      { reason: "startup" },
      makeCtx(),
    );
    await handlers1.get("session_shutdown")?.[0]?.({ reason: "reload" }, {});
    const agent = __test.addMockAgent("A", {
      reusable: true,
      process: {
        kill() {
          killCalls++;
        },
        stdin: { destroyed: false, write() {}, end() {} },
      } as unknown as ChildProcess,
    });
    settleAgentResult(agent, "queued result");
    assert.equal(agent.status, "idle");
    assert.equal(killCalls, 0, "undelivered completion must not be closed");

    extension({
      registerTool() {},
      registerCommand() {},
      registerMessageRenderer() {},
      on(event: string, handler: (event: any, ctx: any) => any) {
        const existing = handlers2.get(event) ?? [];
        existing.push(handler);
        handlers2.set(event, existing);
      },
      sendMessage(message: any, options: any) {
        sent2.push({ message, options });
      },
      getThinkingLevel: () => "medium",
    } as any);
    await handlers2.get("session_start")?.[0]?.(
      { reason: "reload" },
      makeCtx(),
    );
    assert.equal(killCalls, 0, "flush must finish before idle closing");
    await handlers2.get("resources_discover")?.[0]?.({ reason: "reload" }, {});
    await wait(10);

    assert.equal(sent2.length, 1);
    assert.match(sent2[0]?.message.content ?? "", /queued result/);
    assert.equal(killCalls, 1);
    assert.equal(agent.status, "completed");
    assert.equal(agent.closeReason, "idle_limit");
  } finally {
    __test.resetState();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("idle limit counts adopted agents and preserves idle order across reload", async () => {
  __test.resetState();
  const agentDir = createAgentSettingsDir({
    "pi-subagent": { maxIdleSubagents: 2 },
  });
  const cwd = createProjectSettings({});
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const handlers1 = new Map<string, Array<(event: any, ctx: any) => any>>();
  const handlers2 = new Map<string, Array<(event: any, ctx: any) => any>>();
  const killed: string[] = [];
  const makeAgent = (id: string) =>
    __test.addMockAgent(id, {
      reusable: true,
      process: {
        kill() {
          killed.push(id);
        },
        stdin: { destroyed: false, write() {}, end() {} },
      } as unknown as ChildProcess,
    });
  const makeCtx = () => ({
    cwd,
    isProjectTrusted: () => true,
    sessionManager: unsavedSession,
    model: { provider: "provider/current", id: "model-id" },
    ui: { setStatus() {} },
    isIdle: () => true,
    hasPendingMessages: () => false,
  });

  try {
    captureCompletions();
    extension({
      registerTool() {},
      registerCommand() {},
      registerMessageRenderer() {},
      on(event: string, handler: (event: any, ctx: any) => any) {
        const existing = handlers1.get(event) ?? [];
        existing.push(handler);
        handlers1.set(event, existing);
      },
      sendMessage() {},
      getThinkingLevel: () => "medium",
    } as any);
    await handlers1.get("session_start")?.[0]?.(
      { reason: "startup" },
      makeCtx(),
    );
    const a = makeAgent("A");
    const b = makeAgent("B");
    settleAgentResult(a, "result A");
    settleAgentResult(b, "result B");
    await handlers1.get("session_shutdown")?.[0]?.({ reason: "reload" }, {});

    __test.setCompletionSender(null);
    extension({
      registerTool() {},
      registerCommand() {},
      registerMessageRenderer() {},
      on(event: string, handler: (event: any, ctx: any) => any) {
        const existing = handlers2.get(event) ?? [];
        existing.push(handler);
        handlers2.set(event, existing);
      },
      sendMessage() {},
      getThinkingLevel: () => "medium",
    } as any);
    await handlers2.get("session_start")?.[0]?.(
      { reason: "reload" },
      makeCtx(),
    );
    assert.equal(a.status, "idle");
    assert.equal(b.status, "idle");

    const c = makeAgent("C");
    settleAgentResult(c, "result C");
    assert.equal(a.status, "completed");
    assert.equal(a.closeReason, "idle_limit");
    assert.equal(b.status, "idle");
    assert.equal(c.status, "idle");
    assert.deepEqual(killed, ["A"]);
  } finally {
    __test.resetState();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("timeout only escalates to parent", async () => {
  __test.resetState();
  __test.setDefaultTimeoutSeconds(1);
  __test.setTimeoutEscalationDelayMs(25);
  const sent = captureCompletions();
  const agent = __test.addMockAgent("T-timeout");

  __test.scheduleSubAgentTimeout(agent);
  await wait(1140);

  assert.equal(sent.length, 1);
  assert.ok(sent[0]?.content.includes("still running after timeout"));
  assert.equal(sent[0]?.details?.timeoutStage, "escalation");
});

test("manual timeout override is applied", () => {
  __test.resetState();
  __test.setDefaultTimeoutSeconds(180);
  const agent = __test.addMockAgent("T-manual");

  __test.scheduleSubAgentTimeout(agent, 70);

  assert.equal(agent.timeoutSeconds, 70);
  assert.ok(agent.timeoutAt);
  assert.ok(
    Math.abs((agent.timeoutAt || 0) - (agent.startTime + 70000)) < 1000,
  );
});

test("sends wrap-up warning 60 seconds before timeout", async () => {
  __test.resetState();
  __test.setDefaultTimeoutSeconds(61);
  const agent = __test.addMockAgent("T-warning");

  __test.scheduleSubAgentTimeout(agent);
  await wait(1100);

  assert.ok(
    agent.activity.some(
      (entry) => entry.includes("You have") && entry.includes("60 seconds"),
    ),
  );
});

test("completion details retain timeout metadata", async () => {
  __test.resetState();
  __test.setDefaultTimeoutSeconds(1);
  __test.setTimeoutEscalationDelayMs(1000);
  const sent = captureCompletions();
  const agent = __test.addMockAgent("T-timeout-result", {
    processExited: true,
  });

  __test.scheduleSubAgentTimeout(agent);
  await wait(1100);
  agent.completionResult = "done after timeout";
  __test.settleSubAgent(agent, "finished");

  const completion = sent.find((message) => message.details?.result);
  assert.equal(completion?.details?.timedOut, true);
  assert.equal(completion?.details?.timeoutSeconds, 1);
});

test("fleet window renders bounded live details and steers the selected agent", () => {
  const now = Date.now();
  const agents: FleetAgentDetail[] = [
    {
      id: "agent-one",
      agentType: "researcher",
      model: "provider/researcher",
      status: "completed",
      taskTitle: "research task",
      task: "Research the implementation",
      startTime: now - 5000,
      endTime: now - 1000,
      activity: ["🔧 read({path: src/index.ts})"],
      currentResponsePreview: "Reviewing the current implementation",
      completionResult: "The implementation review is complete.",
    },
    {
      id: "agent-two",
      agentType: "reviewer",
      model: "provider/reviewer",
      status: "running",
      taskTitle: "review task",
      task: "Review the changes",
      startTime: now - 3000,
      activity: ["🔧 grep({pattern: fleet})"],
      currentResponsePreview: "Checking edge cases",
    },
  ];
  const steers: Array<{ id: string; text: string }> = [];
  const source: FleetDataSource = {
    listAgents: () =>
      agents.map(
        ({
          activity,
          currentResponsePreview,
          completionResult,
          task,
          ...agent
        }) => agent,
      ),
    getAgent: (id) => agents.find((agent) => agent.id === id),
    steer: (id, text) => {
      steers.push({ id, text });
      return { ok: true, message: `Guidance sent to ${id}.` };
    },
    remove: (id) => ({ ok: true, message: `Removed ${id}.` }),
    removeAllFinished: () => ({ ok: true, message: "Removed all." }),
    stop: (id) => ({ ok: true, message: `Stopped ${id}.` }),
    stopAllRunning: () => ({ ok: true, message: "Stopped all." }),
  };
  let closed = false;
  let renderRequests = 0;
  const tui = {
    terminal: { rows: 24, columns: 90 },
    requestRender: () => renderRequests++,
  };
  const theme = {
    fg: (_color: string, text: string) => text,
    bg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  };
  const component = new SubagentFleetComponent(
    tui as never,
    theme as never,
    source,
    () => {
      closed = true;
    },
    60_000,
  );

  try {
    component.focused = true;
    let lines = component.render(90);
    assert.ok(
      lines.some((line) => line.includes("Research the implementation")),
    );
    assert.ok(lines.some((line) => line.includes("Reviewing the current")));
    assert.ok(lines.some((line) => line.includes("Final result")));
    assert.ok(
      lines.some((line) =>
        line.includes("The implementation review is complete."),
      ),
    );
    assert.ok(lines.every((line) => !line.includes("(done)")));
    assert.ok(lines.every((line) => visibleWidth(line) <= 90));

    component.handleInput("s");
    assert.ok(
      component
        .render(90)
        .some((line) => line.includes("Finished sub-agents cannot be steered")),
    );

    component.handleInput("\x1b[B");
    lines = component.render(90);
    assert.ok(lines.some((line) => line.includes("Review the changes")));

    component.handleInput("s");
    for (const char of "Focus on lifecycle cleanup")
      component.handleInput(char);
    component.handleInput("\r");

    assert.deepEqual(steers, [
      { id: "agent-two", text: "Focus on lifecycle cleanup" },
    ]);
    assert.ok(
      component.render(90).some((line) => line.includes("Guidance sent")),
    );
    assert.ok(renderRequests > 0);

    tui.terminal.rows = 60;
    assert.equal(component.render(90).length, 49);

    tui.terminal.rows = 12;
    assert.ok(component.render(90).length <= 9);
    component.handleInput("\x1b");
    assert.equal(closed, true);
  } finally {
    component.dispose();
  }
});

test("fleet window continues an idle reusable agent", () => {
  const now = Date.now();
  const agents: FleetAgentDetail[] = [
    {
      id: "idle-one",
      agentType: "research",
      model: "provider/research",
      status: "idle",
      taskTitle: "research task",
      task: "Research the implementation",
      startTime: now - 5000,
      endTime: now - 1000,
      activity: [],
      currentResponsePreview: "",
      completionResult: "Initial research result.",
    },
  ];
  const steers: Array<{ id: string; text: string }> = [];
  const source: FleetDataSource = {
    listAgents: () =>
      agents.map(
        ({ task, activity, currentResponsePreview, ...agent }) => agent,
      ),
    getAgent: (id) => agents.find((agent) => agent.id === id),
    steer: (id, text) => {
      steers.push({ id, text });
      return { ok: true, message: `Follow-up sent to ${id}.` };
    },
    remove: () => ({ ok: false, message: "Not finished." }),
    removeAllFinished: () => ({ ok: true, message: "Removed all." }),
    stop: (id) => ({ ok: true, message: `Stopped ${id}.` }),
    stopAllRunning: () => ({ ok: true, message: "Stopped all." }),
  };
  const component = new SubagentFleetComponent(
    { terminal: { rows: 24, columns: 90 }, requestRender() {} } as never,
    {
      fg: (_color: string, text: string) => text,
      bg: (_color: string, text: string) => text,
      bold: (text: string) => text,
    } as never,
    source,
    () => {},
    60_000,
  );

  try {
    let lines = component.render(90);
    assert.ok(lines.some((line) => /✓ .* Idle/.test(line)));
    assert.ok(
      lines.some((line) => line.includes("Press s to continue idle-one")),
    );
    component.handleInput("s");
    assert.ok(
      component.render(90).some((line) => line.includes("Continue idle-one:")),
    );
    for (const char of "Check the follow-up details")
      component.handleInput(char);
    component.handleInput("\r");
    assert.deepEqual(steers, [
      { id: "idle-one", text: "Check the follow-up details" },
    ]);
    assert.ok(
      component.render(90).some((line) => line.includes("Follow-up sent")),
    );
  } finally {
    component.dispose();
  }
});

test("fleet window shows timer and token count in roster and detail header", () => {
  const now = Date.now();
  const agents: FleetAgentDetail[] = [
    {
      id: "ctx-one",
      agentType: "researcher",
      model: "provider/researcher",
      status: "running",
      taskTitle: "running task",
      task: "Running task",
      startTime: now - 90_000,
      activity: [],
      currentResponsePreview: "",
      contextTokens: 72000,
    },
    {
      id: "ctx-two",
      agentType: "worker",
      model: "provider/worker",
      status: "running",
      taskTitle: "second task",
      task: "Second task",
      startTime: now - 45_000,
      activity: [],
      currentResponsePreview: "",
      contextTokens: 151200,
    },
  ];
  const source: FleetDataSource = {
    listAgents: () =>
      agents.map(
        ({ task, activity, currentResponsePreview, ...agent }) => agent,
      ),
    getAgent: (id) => agents.find((agent) => agent.id === id),
    steer: () => ({ ok: true, message: "Guidance sent." }),
    remove: () => ({ ok: true, message: "Removed." }),
    removeAllFinished: () => ({ ok: true, message: "Removed all." }),
    stop: () => ({ ok: true, message: "Stopped." }),
    stopAllRunning: () => ({ ok: true, message: "Stopped all." }),
  };
  const component = new SubagentFleetComponent(
    { terminal: { rows: 24, columns: 90 }, requestRender() {} } as never,
    {
      fg: (_color: string, text: string) => text,
      bg: (_color: string, text: string) => text,
      bold: (text: string) => text,
    } as never,
    source,
    () => {},
    60_000,
  );

  try {
    const lines = component.render(90);
    // Each roster row is `duration·tokens` (timer restored, no percentage).
    assert.ok(
      lines.some((line) => line.includes("01m30s·0.072Mt")),
      "roster shows duration plus token count for ctx-one",
    );
    assert.ok(
      lines.some((line) => line.includes("45s·0.151Mt")),
      "roster shows duration plus token count for ctx-two",
    );
    // The selected agent (ctx-one) detail header appends the token count.
    assert.ok(
      lines.some((line) => line.includes("Working · 01m30s · 0.072Mt")),
      "detail header shows status, timer, and token count",
    );
    assert.ok(lines.every((line) => visibleWidth(line) <= 90));
  } finally {
    component.dispose();
  }
});

test("fleet window confirms removal of selected and all finished sessions", () => {
  const now = Date.now();
  const agents: FleetAgentDetail[] = [
    {
      id: "finished-one",
      status: "completed",
      taskTitle: "first finished task",
      task: "First finished task",
      startTime: now - 4000,
      endTime: now - 3000,
      activity: [],
      currentResponsePreview: "",
    },
    {
      id: "finished-two",
      status: "error",
      taskTitle: "second finished task",
      task: "Second finished task",
      startTime: now - 3000,
      endTime: now - 2000,
      activity: [],
      currentResponsePreview: "",
    },
    {
      id: "running-one",
      status: "running",
      taskTitle: "running task",
      task: "Running task",
      startTime: now - 1000,
      activity: [],
      currentResponsePreview: "",
    },
  ];
  const source: FleetDataSource = {
    listAgents: () =>
      agents.map(
        ({ task, activity, currentResponsePreview, ...agent }) => agent,
      ),
    getAgent: (id) => agents.find((agent) => agent.id === id),
    steer: () => ({ ok: true, message: "Guidance sent." }),
    remove: (id) => {
      const index = agents.findIndex((agent) => agent.id === id);
      if (index < 0) return { ok: false, message: "Not found." };
      agents.splice(index, 1);
      return { ok: true, message: `Removed finished sub-agent ${id}.` };
    },
    removeAllFinished: () => {
      const retained = agents.filter(
        (agent) => agent.status === "starting" || agent.status === "running",
      );
      const count = agents.length - retained.length;
      agents.splice(0, agents.length, ...retained);
      return {
        ok: true,
        message: `Removed ${count} finished sub-agents.`,
      };
    },
    stop: (id) => ({ ok: true, message: `Stopped ${id}.` }),
    stopAllRunning: () => ({ ok: true, message: "Stopped all." }),
  };
  const component = new SubagentFleetComponent(
    { terminal: { rows: 24, columns: 90 }, requestRender() {} } as never,
    {
      fg: (_color: string, text: string) => text,
      bg: (_color: string, text: string) => text,
      bold: (text: string) => text,
    } as never,
    source,
    () => {},
    60_000,
  );

  try {
    component.handleInput("r");
    const removalConfirmation = component.render(90);
    assert.ok(
      removalConfirmation.some((line) =>
        line.includes("Remove the selected subagent?"),
      ),
    );
    const confirmationBorder = removalConfirmation.find((line) =>
      line.includes("╭"),
    );
    assert.equal(visibleWidth(confirmationBorder?.trim() ?? ""), 60);
    assert.equal(confirmationBorder?.indexOf("╭"), 15);
    assert.ok(removalConfirmation.every((line) => visibleWidth(line) <= 90));
    component.handleInput("\x1b");
    assert.equal(agents.length, 3);

    component.handleInput("r");
    component.handleInput("\r");
    assert.deepEqual(
      agents.map((agent) => agent.id),
      ["finished-two", "running-one"],
    );

    component.handleInput("R");
    assert.ok(
      component
        .render(90)
        .some((line) => line.includes("Remove ALL finished subagents?")),
    );
    component.handleInput("Y");
    assert.deepEqual(
      agents.map((agent) => agent.id),
      ["running-one"],
    );
  } finally {
    component.dispose();
  }
});

test("fleet action rows wrap and include same-color spacing", () => {
  const action =
    "🔧 search_web: query=alpha " +
    "overflow-marker ".repeat(8) +
    "tail-marker";
  const agent: FleetAgentDetail = {
    id: "running-action",
    status: "running",
    taskTitle: "render action",
    task: "Render the action",
    startTime: Date.now() - 1000,
    activity: [
      action,
      "💬 First response",
      "↻ Second response",
      "💬 Third response",
    ],
    currentResponsePreview: "",
  };
  const toolBackgrounds: string[] = [];
  const userBackgrounds: string[] = [];
  const component = new SubagentFleetComponent(
    { terminal: { rows: 40, columns: 90 }, requestRender() {} } as never,
    {
      fg: (_color: string, text: string) => text,
      bg: (color: string, text: string) => {
        if (color === "toolSuccessBg") {
          toolBackgrounds.push(text);
          return `\x1b[44m${text}\x1b[0m`;
        }
        if (color === "userMessageBg") {
          userBackgrounds.push(text);
          return `\x1b[100m${text}\x1b[0m`;
        }
        return text;
      },
      bold: (text: string) => text,
    } as never,
    {
      listAgents: () => [agent],
      getAgent: () => agent,
      steer: () => ({ ok: true, message: "Guidance sent." }),
      remove: () => ({ ok: true, message: "Removed." }),
      removeAllFinished: () => ({ ok: true, message: "Removed all." }),
      stop: () => ({ ok: true, message: "Stopped." }),
      stopAllRunning: () => ({ ok: true, message: "Stopped all." }),
    },
    () => {},
    60_000,
  );

  try {
    const renderedLines = component.render(90);
    const rendered = renderedLines.join("\n");
    assert.ok(
      rendered.includes("tail-marker"),
      "tool text must wrap, not truncate",
    );
    const taskRow = renderedLines.findIndex((line) =>
      line.includes("Render the action"),
    );
    const toolStartRow = renderedLines.findIndex((line) =>
      line.includes("search_web"),
    );
    const toolEndRow = renderedLines.findIndex((line) =>
      line.includes("tail-marker"),
    );
    const firstResponseRow = renderedLines.findIndex((line) =>
      line.includes("First response"),
    );
    const secondResponseRow = renderedLines.findIndex((line) =>
      line.includes("Retry: Second response"),
    );
    const thirdResponseRow = renderedLines.findIndex((line) =>
      line.includes("Third response"),
    );
    const hasBlankDetailRow = (start: number, end: number) =>
      renderedLines
        .slice(start + 1, end)
        .some((line) => line.split("│")[2]?.trim() === "");
    assert.ok(hasBlankDetailRow(taskRow, toolStartRow));
    assert.ok(hasBlankDetailRow(toolEndRow, firstResponseRow));
    assert.ok(hasBlankDetailRow(firstResponseRow, secondResponseRow));
    assert.ok(hasBlankDetailRow(secondResponseRow, thirdResponseRow));
    assert.ok(userBackgrounds.length >= 3);
    assert.equal(userBackgrounds[0]?.trim(), "");
    assert.equal(userBackgrounds[userBackgrounds.length - 1]?.trim(), "");
    assert.ok(
      userBackgrounds.every(
        (line) => visibleWidth(line) === visibleWidth(userBackgrounds[0] ?? ""),
      ),
      "every message line should fill the same background width",
    );
    assert.ok(
      toolBackgrounds.length >= 4,
      "tool row should span multiple lines",
    );
    assert.equal(toolBackgrounds[0]?.trim(), "");
    assert.equal(toolBackgrounds[toolBackgrounds.length - 1]?.trim(), "");
    assert.ok(
      toolBackgrounds.every(
        (line) => visibleWidth(line) === visibleWidth(toolBackgrounds[0] ?? ""),
      ),
      "every action line should fill the same background width",
    );
    assert.ok(
      toolBackgrounds
        .filter((line) => line.trim())
        .every((line) => line.startsWith("  ") && line.endsWith("  ")),
      "wrapped action text should have two columns of side padding",
    );
  } finally {
    component.dispose();
  }
});

test("sub-agent messages color the state and keep the text", () => {
  const renderers = new Map<string, any>();
  const tools: any[] = [];
  extension({
    registerTool: (tool: any) => tools.push(tool),
    registerCommand() {},
    registerMessageRenderer: (type: string, renderer: any) =>
      renderers.set(type, renderer),
    on() {},
    sendMessage() {},
  } as any);
  initTheme(undefined, false);
  const tagged = {
    fg: (color: string, text: string) => `<${color}>${text}</>`,
    bg: (color: string, text: string) => `{${color}}${text}`,
    bold: (text: string) => `*${text}*`,
  };
  const firstLine = (component: any) =>
    component
      .render(400)
      .map((line: string) => line.replace(/^\{(\w+)\} ?/, "").trimEnd())
      .find((line: string) => line)!;
  const details = { agentId: "6", agentType: "neon", taskTitle: "Fix [it]" };
  const complete = (
    status: string,
    line: string,
    expanded: boolean,
    extra = {},
  ) =>
    renderers.get("subagent-complete")(
      {
        content: `${line} | exit=1\n\nThe result`,
        details: { ...details, status, durationSec: 54, ...extra },
      },
      { expanded },
      tagged,
    );
  for (const [status, emoji, state, color] of [
    ["completed", "🤖✅", "completed", "customMessageLabel"],
    ["error", "🤖❌", "errored", "error"],
    ["interrupted", "🤖⚠️", "was interrupted", "warning"],
  ] as const) {
    const line = `${emoji} Sub-agent 6 ${state} in 54s | [neon] Fix [it]`;
    const styled = `${emoji} <${color}>*Sub-agent 6 ${state}*</><customMessageText> in 54s | [neon] Fix [it]`;
    const collapsed = complete(status, line, false);
    assert.equal(firstLine(collapsed), `${styled}</>`);
    assert.ok(
      collapsed
        .render(400)
        .every((row: string) => row.startsWith("{customMessageBg}")),
    );
    const expanded = complete(status, line, true);
    assert.equal(firstLine(expanded), `${styled} | exit=1</>`);
    assert.match(expanded.render(400).join("\n"), /The result/);
  }

  const checkin = "🤖📣 Sub-agent 6 check-in | [neon] Fix [it]";
  const styledCheckin =
    "🤖📣 <customMessageLabel>*Sub-agent 6 check-in*</><customMessageText> | [neon] Fix [it]";
  assert.equal(
    firstLine(complete("", checkin, false, { kind: "checkin" })),
    `${styledCheckin}</>`,
  );
  assert.equal(
    firstLine(complete("", checkin, true, { kind: "checkin" })),
    `${styledCheckin} | exit=1</>`,
  );

  const spawned = { details: { ...details, task: "Do it" }, content: [] };
  const spawnTool = tools.find((tool) => tool.name === "subagent_spawn");
  assert.equal(
    firstLine(spawnTool.renderResult(spawned, { expanded: false }, tagged, {})),
    "🤖🚀 <toolTitle>*Sub-agent 6 spawned*</><toolOutput> | [neon] Fix [it]</>",
  );
  const continueTool = tools.find((tool) => tool.name === "subagent_continue");
  assert.equal(
    firstLine(
      continueTool.renderResult(
        { ...spawned, details: { ...spawned.details, continued: true } },
        { expanded: false },
        tagged,
        {},
      ),
    ),
    "🤖🔁 <toolTitle>*Sub-agent 6 continued*</><toolOutput> | [neon] Fix [it]</>",
  );
  const expandedSpawn = renderers.get("subagent-spawned")(
    spawned,
    { expanded: true },
    tagged,
  );
  assert.equal(
    firstLine(expandedSpawn),
    "<customMessageLabel>*🤖🚀 Sub-agent spawned*</>",
  );
  const expandedText = expandedSpawn.render(400).join("\n");
  assert.ok(expandedText.includes("<customMessageText>Agent ID: 6</>"));
  assert.ok(expandedText.includes("<customMessageLabel>*Task:*</>"));
});

test("fleet shows a title only when it adds to the task", () => {
  const agent: FleetAgentDetail = {
    id: "titled-agent",
    status: "running",
    taskTitle: "Short subject",
    task: `Long assignment ${"x".repeat(80)}`,
    startTime: Date.now() - 1000,
    activity: [],
    currentResponsePreview: "",
  };
  const component = new SubagentFleetComponent(
    { terminal: { rows: 24, columns: 140 }, requestRender() {} } as never,
    {
      fg: (_color: string, text: string) => text,
      bg: (_color: string, text: string) => text,
      bold: (text: string) => `<b>${text}</b>`,
    } as never,
    {
      listAgents: () => [agent],
      getAgent: () => agent,
      steer: () => ({ ok: true, message: "" }),
      remove: () => ({ ok: true, message: "" }),
      removeAllFinished: () => ({ ok: true, message: "" }),
      stop: () => ({ ok: true, message: "" }),
      stopAllRunning: () => ({ ok: true, message: "" }),
    },
    () => {},
    60_000,
  );
  try {
    assert.match(component.render(140).join("\n"), /<b>Short subject<\/b>/);
    agent.taskTitle = `${agent.task.slice(0, 77)}...`;
    assert.doesNotMatch(component.render(140).join("\n"), /<b>Long assignment/);
  } finally {
    component.dispose();
  }
});

test("shows a pi --fork command for a sub-agent without stopping it", async () => {
  __test.resetState();
  const agentDir = createAgentSettingsDir({
    "pi-subagent": {
      agents: {
        worker: { model: "provider/worker" },
        snapshot: { model: "provider/worker", fork: "some-id" },
      },
    },
  });
  const cwd = mkdtempSync(join(tmpdir(), "pi-subagent-test-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const children: Array<
    ReturnType<typeof createFakeChildProcess> & { args: string[] }
  > = [];
  __test.setSpawnProcess(((_command: string, args: string[]) => {
    const child = createFakeChildProcess();
    children.push({ ...child, args });
    return child.proc;
  }) as never);

  const tools: any[] = [];
  let command: any;
  let notice = "";
  let parentSessionDir = join(agentDir, "sessions", "--project--");
  const ctx = {
    cwd,
    hasUI: true,
    isIdle: () => true,
    hasPendingMessages: () => false,
    ui: { notify: (message: string) => (notice = message), setStatus() {} },
    sessionManager: { getSessionDir: () => parentSessionDir },
  };
  const spawn = async (agent: string) => {
    const result = await tools
      .find((tool) => tool.name === "subagent_spawn")
      .execute(
        "call",
        { task: "long task", title: "Short subject", agent },
        undefined,
        undefined,
        ctx,
      );
    return String(result.details.agentId);
  };
  const open = async (id: string) => {
    await command.handler(`open ${id}`, ctx);
    return notice;
  };
  const save = (dir: string, id: string) => {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `now_${id}.jsonl`);
    writeFileSync(
      file,
      `${JSON.stringify({ type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd })}\n`,
    );
    return file;
  };

  try {
    extension({
      registerTool: (tool: any) => tools.push(tool),
      registerCommand: (_name: string, value: any) => (command = value),
      registerMessageRenderer() {},
      on() {},
      sendMessage() {},
      getThinkingLevel: () => "high",
    } as any);

    const id = await spawn("worker");
    const { proc, writes, args } = children[0]!;
    const option = (name: string, from = args) => from[from.indexOf(name) + 1]!;
    assert.equal(option("--name"), "Short subject");
    const sessionId = option("--session-id");
    // Pi searches every folder in its session folder for a short ID.
    const sessionsDir = option("--session-dir");
    assert.equal(sessionsDir, join(agentDir, "sessions", "subagents"));

    // Pi warns about every new session ID; that is expected here.
    proc.stderr!.emit(
      "data",
      Buffer.from(
        `\x1b[33mWarning: No project session found with id '${sessionId}'; creating a new session with that id.\x1b[39m\n`,
      ),
    );
    const source = __test.createFleetDataSource();
    assert.deepEqual(source.getAgent(id)?.activity, []);

    assert.match(await open(id), /has no saved session yet/);
    save(sessionsDir, sessionId);
    const shortCommand = `Fork sub-agent ${id} from this directory:\npi --fork ${sessionId.slice(0, 8)}`;
    assert.equal(await open(id), shortCommand);
    assert.equal(writes.length, 1);
    assert.equal(source.getAgent(id)?.status, "starting");

    source.stop(id);
    assert.equal(source.getAgent(id)?.status, "interrupted");
    assert.equal(await open(id), shortCommand);

    // Pi looks for the source of a configured fork in the same folder, so its
    // own folder is kept. A short ID does not work once that has moved.
    const snapshotId = await spawn("snapshot");
    assert.ok(!children[1]!.args.includes("--session-dir"));
    parentSessionDir = join(agentDir, "it's moved");
    const file = save(
      parentSessionDir,
      option("--session-id", children[1]!.args),
    );
    assert.ok(
      (await open(snapshotId)).endsWith(
        `\npi --fork '${file.replace("'", "'\\''")}'`,
      ),
    );

    assert.match(await open("99"), /not found/);
  } finally {
    __test.resetState();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("fleet closes to show the fork command", () => {
  const agent: FleetAgentDetail = {
    id: "7",
    status: "running",
    taskTitle: "task",
    task: "task",
    startTime: Date.now() - 1000,
    activity: [],
    currentResponsePreview: "",
  };
  const opened: Array<string | undefined> = [];
  const component = new SubagentFleetComponent(
    { terminal: { rows: 24, columns: 90 }, requestRender() {} } as never,
    {
      fg: (_color: string, text: string) => text,
      bg: (_color: string, text: string) => text,
      bold: (text: string) => text,
    } as never,
    { listAgents: () => [agent], getAgent: () => agent } as never,
    (id) => opened.push(id),
    60_000,
  );
  try {
    component.handleInput("o");
    assert.deepEqual(opened, ["7"]);
  } finally {
    component.dispose();
  }
});

test("fleet page keys scroll detail by three lines", () => {
  const agent: FleetAgentDetail = {
    id: "scrolling-agent",
    status: "running",
    taskTitle: "scroll task",
    task: "Scroll through activity",
    startTime: Date.now() - 1000,
    activity: Array.from(
      { length: 20 },
      (_, index) => `activity-${String(index).padStart(2, "0")}`,
    ),
    currentResponsePreview: "",
  };
  const component = new SubagentFleetComponent(
    { terminal: { rows: 24, columns: 90 }, requestRender() {} } as never,
    {
      fg: (_color: string, text: string) => text,
      bg: (_color: string, text: string) => text,
      bold: (text: string) => text,
    } as never,
    {
      listAgents: () => [agent],
      getAgent: () => agent,
      steer: () => ({ ok: true, message: "Guidance sent." }),
      remove: () => ({ ok: true, message: "Removed." }),
      removeAllFinished: () => ({ ok: true, message: "Removed all." }),
      stop: () => ({ ok: true, message: "Stopped." }),
      stopAllRunning: () => ({ ok: true, message: "Stopped all." }),
    },
    () => {},
    60_000,
  );
  const visibleDetails = () =>
    component
      .render(90)
      .slice(3, 16)
      .map((line) => line.split("│")[2] ?? "");

  try {
    const initial = visibleDetails();
    component.handleInput("\x1b[5~");
    const scrolledUp = visibleDetails();
    assert.deepEqual(scrolledUp.slice(3), initial.slice(0, -3));

    component.handleInput("\x1b[6~");
    assert.deepEqual(visibleDetails(), initial);
  } finally {
    component.dispose();
  }
});

test("fleet stop actions preserve stopped sessions and require confirmation", () => {
  const now = Date.now();
  const agents: FleetAgentDetail[] = [
    {
      id: "running-one",
      status: "running",
      taskTitle: "first running task",
      task: "First running task",
      startTime: now - 3000,
      activity: [],
      currentResponsePreview: "",
    },
    {
      id: "running-two",
      status: "starting",
      taskTitle: "second running task",
      task: "Second running task",
      startTime: now - 2000,
      activity: [],
      currentResponsePreview: "",
    },
    {
      id: "finished-one",
      status: "completed",
      taskTitle: "finished task",
      task: "Finished task",
      startTime: now - 1000,
      endTime: now,
      activity: [],
      currentResponsePreview: "",
    },
  ];
  const stopped: string[] = [];
  const stopAgent = (id: string) => {
    const agent = agents.find((candidate) => candidate.id === id);
    if (!agent || (agent.status !== "starting" && agent.status !== "running")) {
      return { ok: false, message: `${id} is no longer running.` };
    }
    agent.status = "interrupted";
    agent.endTime = Date.now();
    stopped.push(id);
    return { ok: true, message: `Stopped sub-agent ${id}.` };
  };
  const source: FleetDataSource = {
    listAgents: () =>
      agents.map(
        ({ task, activity, currentResponsePreview, ...agent }) => agent,
      ),
    getAgent: (id) => agents.find((agent) => agent.id === id),
    steer: () => ({ ok: true, message: "Guidance sent." }),
    remove: () => ({ ok: true, message: "Removed." }),
    removeAllFinished: () => ({ ok: true, message: "Removed all." }),
    stop: stopAgent,
    stopAllRunning: () => {
      const runningIds = agents
        .filter(
          (agent) => agent.status === "starting" || agent.status === "running",
        )
        .map((agent) => agent.id);
      for (const id of runningIds) stopAgent(id);
      return {
        ok: true,
        message: `Stopped ${runningIds.length} running sub-agents.`,
      };
    },
  };
  const component = new SubagentFleetComponent(
    { terminal: { rows: 24, columns: 90 }, requestRender() {} } as never,
    {
      fg: (_color: string, text: string) => text,
      bg: (_color: string, text: string) => text,
      bold: (text: string) => text,
    } as never,
    source,
    () => {},
    60_000,
  );

  try {
    component.handleInput("x");
    assert.ok(
      component
        .render(90)
        .some((line) => line.includes("Stop this running subagent?")),
    );
    component.handleInput("\x1b");
    assert.deepEqual(stopped, []);

    component.handleInput("x");
    component.handleInput("\r");
    assert.deepEqual(stopped, ["running-one"]);
    assert.equal(agents[0]?.status, "interrupted");
    assert.equal(agents.length, 3, "stopping must retain the session");

    component.handleInput("X");
    assert.ok(
      component
        .render(90)
        .some((line) => line.includes("Stop ALL running subagents?")),
    );
    component.handleInput("y");
    assert.deepEqual(stopped, ["running-one", "running-two"]);
    assert.equal(agents[1]?.status, "interrupted");
    assert.equal(agents.length, 3, "stop all must retain finished sessions");

    component.handleInput("x");
    assert.ok(
      !component
        .render(90)
        .some((line) => line.includes("Stop this running subagent?")),
      "x must be ignored for a finished selection",
    );
  } finally {
    component.dispose();
  }
});

test("ignores stale context updates after session replacement", async () => {
  __test.resetState();
  const agentDir = createAgentSettingsDir({});
  const cwd = createProjectSettings({});
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();

  try {
    extension({
      registerTool() {},
      registerCommand() {},
      registerMessageRenderer() {},
      on(event: string, handler: (event: any, ctx: any) => any) {
        const existing = handlers.get(event) ?? [];
        existing.push(handler);
        handlers.set(event, existing);
      },
      sendMessage() {},
      getThinkingLevel: () => "medium",
    } as any);

    let stale = false;
    const ctx = {
      cwd,
      isProjectTrusted: () => true,
      sessionManager: unsavedSession,
      model: { provider: "provider/current", id: "model-id" },
      get ui() {
        if (stale) {
          throw new Error(
            "This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx.",
          );
        }
        return { setStatus() {} };
      },
    };
    await handlers.get("session_start")?.[0]?.({ reason: "startup" }, ctx);
    stale = true;
    __test.addMockAgent("T-stale");
    assert.doesNotThrow(() => __test.updateSubAgentStatus());
    assert.doesNotThrow(() => __test.updateSubAgentStatus());

    let statusUpdates = 0;
    const freshCtx = {
      cwd,
      isProjectTrusted: () => true,
      sessionManager: unsavedSession,
      model: { provider: "provider/current", id: "model-id" },
      ui: {
        setStatus() {
          statusUpdates++;
        },
      },
    };
    await handlers.get("session_start")?.[0]?.({ reason: "startup" }, freshCtx);
    const beforeShutdown = statusUpdates;
    await handlers.get("session_shutdown")?.[0]?.({ reason: "reload" }, {});
    assert.equal(
      statusUpdates,
      beforeShutdown,
      "session_shutdown clears the context without status updates",
    );
    __test.addMockAgent("T-after-shutdown");
    assert.doesNotThrow(() => __test.updateSubAgentStatus());
    assert.equal(statusUpdates, beforeShutdown);
  } finally {
    __test.resetState();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("drops completion messages when the extension context is stale", async () => {
  __test.resetState();
  const agentDir = createAgentSettingsDir({});
  const cwd = createProjectSettings({});
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const sent: unknown[] = [];
  const errors: unknown[][] = [];
  const originalConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args);
  };

  try {
    extension({
      registerTool() {},
      registerCommand() {},
      registerMessageRenderer() {},
      on(event: string, handler: (event: any, ctx: any) => any) {
        const existing = handlers.get(event) ?? [];
        existing.push(handler);
        handlers.set(event, existing);
      },
      sendMessage(message: unknown) {
        sent.push(message);
      },
      getThinkingLevel: () => "medium",
    } as any);

    const ctx = {
      cwd,
      isProjectTrusted: () => true,
      sessionManager: unsavedSession,
      model: { provider: "provider/current", id: "model-id" },
      ui: { setStatus() {} },
      isIdle: () => {
        throw new Error(
          "This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx.",
        );
      },
      hasPendingMessages: () => false,
    };
    await handlers.get("session_start")?.[0]?.({ reason: "startup" }, ctx);
    const agent = __test.addMockAgent("T-stale-complete", {
      status: "completed",
      processExited: true,
      exitCode: 0,
    });
    assert.doesNotThrow(() => __test.notifyAgentCompletion(agent));
    assert.equal(sent.length, 0);
    assert.equal(errors.length, 1);
    assert.match(String(errors[0][0]), /T-stale-complete.*\(context\)/);
  } finally {
    console.error = originalConsoleError;
    __test.resetState();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("drops completion messages when pi.sendMessage reports a stale context", async () => {
  __test.resetState();
  const agentDir = createAgentSettingsDir({});
  const cwd = createProjectSettings({});
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  let sendAttempts = 0;
  const errors: unknown[][] = [];
  const originalConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args);
  };

  try {
    extension({
      registerTool() {},
      registerCommand() {},
      registerMessageRenderer() {},
      on(event: string, handler: (event: any, ctx: any) => any) {
        const existing = handlers.get(event) ?? [];
        existing.push(handler);
        handlers.set(event, existing);
      },
      sendMessage() {
        sendAttempts++;
        throw new Error(
          "This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx.",
        );
      },
      getThinkingLevel: () => "medium",
    } as any);

    const ctx = {
      cwd,
      isProjectTrusted: () => true,
      sessionManager: unsavedSession,
      model: { provider: "provider/current", id: "model-id" },
      ui: { setStatus() {} },
      isIdle: () => true,
      hasPendingMessages: () => false,
    };
    await handlers.get("session_start")?.[0]?.({ reason: "startup" }, ctx);
    const agent = __test.addMockAgent("T-stale-send", {
      status: "completed",
      processExited: true,
      exitCode: 0,
    });
    assert.doesNotThrow(() => __test.notifyAgentCompletion(agent));
    assert.equal(sendAttempts, 1);
    assert.equal(errors.length, 1);
    assert.match(String(errors[0][0]), /T-stale-send.*\(send\)/);
  } finally {
    console.error = originalConsoleError;
    __test.resetState();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("propagates non-stale status and completion errors", async () => {
  __test.resetState();
  const agentDir = createAgentSettingsDir({});
  const cwd = createProjectSettings({});
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();

  try {
    extension({
      registerTool() {},
      registerCommand() {},
      registerMessageRenderer() {},
      on(event: string, handler: (event: any, ctx: any) => any) {
        const existing = handlers.get(event) ?? [];
        existing.push(handler);
        handlers.set(event, existing);
      },
      sendMessage() {},
      getThinkingLevel: () => "medium",
    } as any);

    let statusError = false;
    let idleError = true;
    let pendingError = false;
    const ctx = {
      cwd,
      isProjectTrusted: () => true,
      sessionManager: unsavedSession,
      model: { provider: "provider/current", id: "model-id" },
      ui: {
        setStatus() {
          if (statusError) throw new Error("status-boom");
        },
      },
      isIdle: () => {
        if (idleError) throw new Error("idle-boom");
        return true;
      },
      hasPendingMessages: () => {
        if (pendingError) throw new Error("pending-boom");
        return false;
      },
    };
    await handlers.get("session_start")?.[0]?.({ reason: "startup" }, ctx);
    statusError = true;
    __test.addMockAgent("T-non-stale-status");
    assert.throws(() => __test.updateSubAgentStatus(), /status-boom/);

    const agent = __test.addMockAgent("T-non-stale-complete", {
      status: "completed",
      processExited: true,
      exitCode: 0,
    });
    assert.throws(() => __test.notifyAgentCompletion(agent), /idle-boom/);

    idleError = false;
    pendingError = true;
    const pendingAgent = __test.addMockAgent("T-non-stale-pending", {
      status: "completed",
      processExited: true,
      exitCode: 0,
    });
    assert.throws(
      () => __test.notifyAgentCompletion(pendingAgent),
      /pending-boom/,
    );
  } finally {
    __test.resetState();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("propagates non-stale sendMessage errors", async () => {
  __test.resetState();
  const agentDir = createAgentSettingsDir({});
  const cwd = createProjectSettings({});
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();

  try {
    extension({
      registerTool() {},
      registerCommand() {},
      registerMessageRenderer() {},
      on(event: string, handler: (event: any, ctx: any) => any) {
        const existing = handlers.get(event) ?? [];
        existing.push(handler);
        handlers.set(event, existing);
      },
      sendMessage() {
        throw new Error("send-boom");
      },
      getThinkingLevel: () => "medium",
    } as any);

    const ctx = {
      cwd,
      isProjectTrusted: () => true,
      sessionManager: unsavedSession,
      model: { provider: "provider/current", id: "model-id" },
      ui: { setStatus() {} },
      isIdle: () => true,
      hasPendingMessages: () => false,
    };
    await handlers.get("session_start")?.[0]?.({ reason: "startup" }, ctx);
    const agent = __test.addMockAgent("T-non-stale-send", {
      status: "completed",
      processExited: true,
      exitCode: 0,
    });
    assert.throws(() => __test.notifyAgentCompletion(agent), /send-boom/);
  } finally {
    __test.resetState();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("detects stale context errors wrapped in Error.cause and handles cycles", async () => {
  __test.resetState();
  const agentDir = createAgentSettingsDir({});
  const cwd = createProjectSettings({});
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();

  try {
    extension({
      registerTool() {},
      registerCommand() {},
      registerMessageRenderer() {},
      on(event: string, handler: (event: any, ctx: any) => any) {
        const existing = handlers.get(event) ?? [];
        existing.push(handler);
        handlers.set(event, existing);
      },
      sendMessage() {},
      getThinkingLevel: () => "medium",
    } as any);

    const stale = new Error(
      "This extension ctx is stale after session replacement or reload.",
    );
    const wrapped = Object.assign(new Error("wrapped stale error"), {
      cause: stale,
    });
    const ctx = {
      cwd,
      isProjectTrusted: () => true,
      sessionManager: unsavedSession,
      model: { provider: "provider/current", id: "model-id" },
      ui: {
        setStatus() {
          throw wrapped;
        },
      },
    };
    await handlers.get("session_start")?.[0]?.({ reason: "startup" }, ctx);
    __test.addMockAgent("T-stale-cause");
    assert.doesNotThrow(() => __test.updateSubAgentStatus());

    const cyclic = new Error("status-boom");
    (cyclic as Error & { cause?: unknown }).cause = cyclic;
    let cyclicError: unknown = undefined;
    const cyclicCtx = {
      cwd,
      isProjectTrusted: () => true,
      sessionManager: unsavedSession,
      model: { provider: "provider/current", id: "model-id" },
      ui: {
        setStatus() {
          if (cyclicError) throw cyclicError;
        },
      },
    };
    await handlers.get("session_start")?.[0]?.(
      { reason: "startup" },
      cyclicCtx,
    );
    __test.addMockAgent("T-cyclic");
    cyclicError = cyclic;
    assert.throws(() => __test.updateSubAgentStatus(), /status-boom/);
  } finally {
    __test.resetState();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("resetState clears the active extension context", async () => {
  __test.resetState();
  const agentDir = createAgentSettingsDir({});
  const cwd = createProjectSettings({});
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();

  try {
    extension({
      registerTool() {},
      registerCommand() {},
      registerMessageRenderer() {},
      on(event: string, handler: (event: any, ctx: any) => any) {
        const existing = handlers.get(event) ?? [];
        existing.push(handler);
        handlers.set(event, existing);
      },
      sendMessage() {},
      getThinkingLevel: () => "medium",
    } as any);

    let statusUpdates = 0;
    const ctx = {
      cwd,
      isProjectTrusted: () => true,
      sessionManager: unsavedSession,
      model: { provider: "provider/current", id: "model-id" },
      ui: {
        setStatus() {
          statusUpdates++;
        },
      },
    };
    await handlers.get("session_start")?.[0]?.({ reason: "startup" }, ctx);
    __test.resetState();
    statusUpdates = 0;
    __test.addMockAgent("T-reset-context");
    __test.updateSubAgentStatus();
    assert.equal(statusUpdates, 0);
  } finally {
    __test.resetState();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

function claudeBridgeStateFilePath(
  agentDir: string,
  sessionId: string,
): string {
  const hash = createHash("sha256").update(sessionId, "utf16le").digest("hex");
  return join(agentDir, "claude-bridge", "sessions", `s-${hash}.json`);
}

function makeValidClaudeBridgeState(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    ccSessionId: "cc-parent-session-uuid",
    cwd: "/workspace",
    model: "claude-opus-5-6[1m]",
    promptDigest: "a".repeat(64),
    digests: ["d1", "d2"],
    uuids: ["u1", "u2"],
    cuttable: [false, true],
    ...overrides,
  };
}

function createBridgeForkHarness(options: {
  agentDir: string;
  cwd: string;
  provider?: string;
  modelId?: string;
  parentSessionId?: string;
  systemPrompt?: string;
  spawnImpl?: (...args: any[]) => any;
}) {
  const tools = new Map<string, any>();
  const commands: Array<{ name: string; command: any }> = [];
  const notifications: Array<{ message: string; level: string }> = [];
  const handlers = new Map<string, any>();
  extension({
    registerTool: (tool: any) => tools.set(tool.name, tool),
    registerCommand: (name: string, command: any) =>
      commands.push({ name, command }),
    registerMessageRenderer() {},
    on: (event: string, handler: any) => handlers.set(event, handler),
    sendMessage() {},
    getThinkingLevel: () => "high",
  } as any);

  const spawnCalls: Array<{ command: string; args: string[]; options: any }> =
    [];
  const procs: Array<ReturnType<typeof createFakeChildProcess>> = [];

  __test.setSpawnProcess(((command: string, args: string[], opts: any) => {
    spawnCalls.push({ command, args, options: opts });
    if (options.spawnImpl) {
      return options.spawnImpl(command, args, opts);
    }
    const created = createFakeChildProcess();
    procs.push(created);
    return created.proc;
  }) as any);

  const parentSessionId = options.parentSessionId ?? "parent-bridge-session";
  const header = {
    type: "session",
    version: 3,
    id: parentSessionId,
    timestamp: "2026-04-12T00:00:00.000Z",
    cwd: options.cwd,
  };
  const userEntry = {
    type: "message",
    id: "u1",
    parentId: null,
    timestamp: "2026-04-12T00:00:01.000Z",
    message: {
      role: "user",
      content: [{ type: "text", text: "Parent turn" }],
      timestamp: 1,
    },
  };
  const toolCallEntry = {
    type: "message",
    id: "a1",
    parentId: "u1",
    timestamp: "2026-04-12T00:00:02.000Z",
    message: {
      role: "assistant",
      content: [{ type: "toolCall", id: "call-1", name: "subagent_spawn" }],
      timestamp: 2,
    },
  };

  const ctx = {
    cwd: options.cwd,
    isProjectTrusted: () => true,
    ui: {
      notify(message: string, level = "info") {
        notifications.push({ message, level });
      },
    },
    model: {
      provider: options.provider ?? "claude-bridge",
      id: options.modelId ?? "claude-opus-5-6",
    },
    getSystemPrompt: () => options.systemPrompt ?? "Parent effective prompt",
    sessionManager: {
      getSessionFile: () => join(options.cwd, "parent.jsonl"),
      getSessionId: () => parentSessionId,
      getLeafEntry: () => toolCallEntry,
      getBranch: (leafId?: string) =>
        leafId === "u1" ? [userEntry] : [userEntry, toolCallEntry],
      getHeader: () => header,
    },
  };

  return {
    spawnTool: tools.get("subagent_spawn"),
    spawnCalls,
    procs,
    ctx,
    parentSessionId,
    commands,
    notifications,
    handlers,
  };
}

test("claude-bridge fork seeds child bridge state, passes --session-id, preserves parent prompt, and leaves parent state untouched", async () => {
  __test.resetState();
  const agentDir = createAgentSettingsDir({});
  const cwd = createProjectSettings({});
  const previousEnv = {
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    PI_SUBAGENT_CHILD: process.env.PI_SUBAGENT_CHILD,
    PI_SUBAGENT_DISABLE_RECURSION: process.env.PI_SUBAGENT_DISABLE_RECURSION,
    PI_SUBAGENT_FORK_CHILD: process.env.PI_SUBAGENT_FORK_CHILD,
    PI_SUBAGENT_FORK_PARENT_SESSION_ID:
      process.env.PI_SUBAGENT_FORK_PARENT_SESSION_ID,
    PI_SUBAGENT_FORK_SYSTEM_PROMPT_FILE:
      process.env.PI_SUBAGENT_FORK_SYSTEM_PROMPT_FILE,
  };
  process.env.PI_CODING_AGENT_DIR = agentDir;
  delete process.env.PI_SUBAGENT_CHILD;
  delete process.env.PI_SUBAGENT_DISABLE_RECURSION;
  delete process.env.PI_SUBAGENT_FORK_CHILD;
  delete process.env.PI_SUBAGENT_FORK_PARENT_SESSION_ID;
  delete process.env.PI_SUBAGENT_FORK_SYSTEM_PROMPT_FILE;

  try {
    const parentSessionId = "parent-bridge-session-1";
    const parentState = makeValidClaudeBridgeState();
    const parentStatePath = claudeBridgeStateFilePath(
      agentDir,
      parentSessionId,
    );
    mkdirSync(join(agentDir, "claude-bridge", "sessions"), { recursive: true });
    const parentRaw = JSON.stringify(parentState);
    writeFileSync(parentStatePath, parentRaw, "utf8");

    const expectedSystemPrompt =
      'Base prompt\n\nYou are connected to the inter-agent message bus as "leader".';
    const harness = createBridgeForkHarness({
      agentDir,
      cwd,
      parentSessionId,
      systemPrompt: expectedSystemPrompt,
    });

    await harness.spawnTool.execute(
      "call-fork-bridge",
      { agent: "fork", task: "inspect cache" },
      undefined,
      undefined,
      harness.ctx,
    );

    assert.equal(harness.spawnCalls.length, 1);
    const args = harness.spawnCalls[0]!.args;
    const forkIdx = args.indexOf("--fork");
    const sessionIdIdx = args.indexOf("--session-id");
    assert.ok(forkIdx >= 0);
    assert.ok(sessionIdIdx >= 0);
    const childSessionId = args[sessionIdIdx + 1];
    assert.ok(childSessionId);
    assert.notEqual(childSessionId, parentSessionId);

    const childStatePath = claudeBridgeStateFilePath(agentDir, childSessionId);
    assert.equal(existsSync(childStatePath), true);
    assert.deepEqual(
      JSON.parse(readFileSync(childStatePath, "utf8")),
      parentState,
    );
    // Parent state file is completely untouched.
    assert.equal(readFileSync(parentStatePath, "utf8"), parentRaw);

    const promptFile =
      harness.spawnCalls[0]!.options?.env?.PI_SUBAGENT_FORK_SYSTEM_PROMPT_FILE;
    assert.ok(promptFile);
    assert.equal(readFileSync(promptFile, "utf8"), expectedSystemPrompt);

    // Once the child emits an RPC event and exits cleanly, its bridge state stays intact.
    const proc = harness.procs[0]!.proc;
    (proc.stdout as EventEmitter).emit(
      "data",
      Buffer.from(`${JSON.stringify({ type: "agent_start" })}\n`),
    );
    proc.emit("exit", 0, null);
    assert.equal(existsSync(childStatePath), true);
    assert.equal(existsSync(promptFile), false);
    assert.equal(readFileSync(parentStatePath, "utf8"), parentRaw);
  } finally {
    __test.resetState();
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("non-claude-bridge forks and non-fork claude-bridge agents do not seed bridge state or prompt file", async () => {
  __test.resetState();
  const agentDir = createAgentSettingsDir({
    "pi-subagent": {
      agents: {
        opus: {
          model: "claude-bridge/claude-opus-5-6",
          thinkingLevel: "high",
        },
      },
    },
  });
  const cwd = createProjectSettings({});
  const previousEnv = {
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    PI_SUBAGENT_CHILD: process.env.PI_SUBAGENT_CHILD,
    PI_SUBAGENT_DISABLE_RECURSION: process.env.PI_SUBAGENT_DISABLE_RECURSION,
    PI_SUBAGENT_FORK_CHILD: process.env.PI_SUBAGENT_FORK_CHILD,
    PI_SUBAGENT_FORK_PARENT_SESSION_ID:
      process.env.PI_SUBAGENT_FORK_PARENT_SESSION_ID,
    PI_SUBAGENT_FORK_SYSTEM_PROMPT_FILE:
      process.env.PI_SUBAGENT_FORK_SYSTEM_PROMPT_FILE,
  };
  process.env.PI_CODING_AGENT_DIR = agentDir;
  delete process.env.PI_SUBAGENT_CHILD;
  delete process.env.PI_SUBAGENT_DISABLE_RECURSION;
  delete process.env.PI_SUBAGENT_FORK_CHILD;
  delete process.env.PI_SUBAGENT_FORK_PARENT_SESSION_ID;
  delete process.env.PI_SUBAGENT_FORK_SYSTEM_PROMPT_FILE;

  try {
    const parentSessionId = "parent-noop-session";
    const sessionsDir = join(agentDir, "claude-bridge", "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    const parentStatePath = claudeBridgeStateFilePath(
      agentDir,
      parentSessionId,
    );
    writeFileSync(
      parentStatePath,
      JSON.stringify(makeValidClaudeBridgeState()),
      "utf8",
    );

    // 1. Fork on a non-claude-bridge provider.
    const otherProviderHarness = createBridgeForkHarness({
      agentDir,
      cwd,
      provider: "openai",
      modelId: "gpt-6.1-sol",
      parentSessionId,
    });
    await otherProviderHarness.spawnTool.execute(
      "call-other-provider",
      { agent: "fork", task: "check other provider" },
      undefined,
      undefined,
      otherProviderHarness.ctx,
    );
    assert.equal(
      otherProviderHarness.spawnCalls[0]!.options?.env
        ?.PI_SUBAGENT_FORK_SYSTEM_PROMPT_FILE,
      undefined,
    );
    assert.equal(readdirSync(sessionsDir).length, 1);
    otherProviderHarness.procs[0]!.proc.emit("exit", 0, null);

    // 2. Non-fork agent on claude-bridge provider.
    __test.resetState();
    const nonForkHarness = createBridgeForkHarness({
      agentDir,
      cwd,
      provider: "claude-bridge",
      modelId: "claude-opus-5-6",
      parentSessionId,
    });
    await nonForkHarness.spawnTool.execute(
      "call-non-fork",
      { agent: "opus", task: "regular subagent" },
      undefined,
      undefined,
      nonForkHarness.ctx,
    );
    assert.equal(
      nonForkHarness.spawnCalls[0]!.options?.env
        ?.PI_SUBAGENT_FORK_SYSTEM_PROMPT_FILE,
      undefined,
    );
    assert.equal(readdirSync(sessionsDir).length, 1);
    nonForkHarness.procs[0]!.proc.emit("exit", 0, null);
  } finally {
    __test.resetState();
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("claude-bridge fork falls back safely when parent bridge state is missing or invalid", async () => {
  const invalidPayloads: Array<{ label: string; content: string | null }> = [
    { label: "missing", content: null },
    { label: "malformed JSON", content: "{not-json" },
    {
      label: "unsupported version",
      content: JSON.stringify(makeValidClaudeBridgeState({ version: 2 })),
    },
    {
      label: "empty promptDigest",
      content: JSON.stringify(makeValidClaudeBridgeState({ promptDigest: "" })),
    },
    {
      label: "misaligned arrays",
      content: JSON.stringify(
        makeValidClaudeBridgeState({ digests: ["d1"], uuids: ["u1", "u2"] }),
      ),
    },
    {
      label: "cuttable null uuid",
      content: JSON.stringify(
        makeValidClaudeBridgeState({
          digests: ["d1"],
          uuids: [null],
          cuttable: [true],
        }),
      ),
    },
  ];

  const previousEnv = {
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    PI_SUBAGENT_CHILD: process.env.PI_SUBAGENT_CHILD,
    PI_SUBAGENT_DISABLE_RECURSION: process.env.PI_SUBAGENT_DISABLE_RECURSION,
    PI_SUBAGENT_FORK_CHILD: process.env.PI_SUBAGENT_FORK_CHILD,
    PI_SUBAGENT_FORK_PARENT_SESSION_ID:
      process.env.PI_SUBAGENT_FORK_PARENT_SESSION_ID,
    PI_SUBAGENT_FORK_SYSTEM_PROMPT_FILE:
      process.env.PI_SUBAGENT_FORK_SYSTEM_PROMPT_FILE,
  };
  delete process.env.PI_SUBAGENT_CHILD;
  delete process.env.PI_SUBAGENT_DISABLE_RECURSION;
  delete process.env.PI_SUBAGENT_FORK_CHILD;
  delete process.env.PI_SUBAGENT_FORK_PARENT_SESSION_ID;
  delete process.env.PI_SUBAGENT_FORK_SYSTEM_PROMPT_FILE;

  try {
    for (const testCase of invalidPayloads) {
      __test.resetState();
      const agentDir = createAgentSettingsDir({});
      const cwd = createProjectSettings({});
      process.env.PI_CODING_AGENT_DIR = agentDir;
      try {
        const parentSessionId = `parent-invalid-${testCase.label}`;
        const sessionsDir = join(agentDir, "claude-bridge", "sessions");
        const parentStatePath = claudeBridgeStateFilePath(
          agentDir,
          parentSessionId,
        );
        if (testCase.content !== null) {
          mkdirSync(sessionsDir, { recursive: true });
          writeFileSync(parentStatePath, testCase.content, "utf8");
        }

        const harness = createBridgeForkHarness({
          agentDir,
          cwd,
          parentSessionId,
        });
        await harness.spawnTool.execute(
          `call-${testCase.label}`,
          { agent: "fork", task: `fallback ${testCase.label}` },
          undefined,
          undefined,
          harness.ctx,
        );

        const args = harness.spawnCalls[0]!.args;
        assert.ok(args.includes("--fork"), testCase.label);
        if (testCase.content !== null) {
          assert.equal(readdirSync(sessionsDir).length, 1, testCase.label);
          assert.equal(
            readFileSync(parentStatePath, "utf8"),
            testCase.content,
            testCase.label,
          );
        } else {
          assert.equal(existsSync(sessionsDir), false, testCase.label);
        }
        harness.procs[0]!.proc.emit("exit", 0, null);
      } finally {
        __test.resetState();
        rmSync(agentDir, { recursive: true, force: true });
        rmSync(cwd, { recursive: true, force: true });
      }
    }
  } finally {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("claude-bridge fork cleans up seeded child state on synchronous throw, async spawn error, and pre-RPC crash", async () => {
  const previousEnv = {
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    PI_SUBAGENT_CHILD: process.env.PI_SUBAGENT_CHILD,
    PI_SUBAGENT_DISABLE_RECURSION: process.env.PI_SUBAGENT_DISABLE_RECURSION,
    PI_SUBAGENT_FORK_CHILD: process.env.PI_SUBAGENT_FORK_CHILD,
    PI_SUBAGENT_FORK_PARENT_SESSION_ID:
      process.env.PI_SUBAGENT_FORK_PARENT_SESSION_ID,
    PI_SUBAGENT_FORK_SYSTEM_PROMPT_FILE:
      process.env.PI_SUBAGENT_FORK_SYSTEM_PROMPT_FILE,
  };
  delete process.env.PI_SUBAGENT_CHILD;
  delete process.env.PI_SUBAGENT_DISABLE_RECURSION;
  delete process.env.PI_SUBAGENT_FORK_CHILD;
  delete process.env.PI_SUBAGENT_FORK_PARENT_SESSION_ID;
  delete process.env.PI_SUBAGENT_FORK_SYSTEM_PROMPT_FILE;

  const agentDir = createAgentSettingsDir({});
  const cwd = createProjectSettings({});
  process.env.PI_CODING_AGENT_DIR = agentDir;

  try {
    const parentSessionId = "parent-cleanup-session";
    const sessionsDir = join(agentDir, "claude-bridge", "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    const parentStatePath = claudeBridgeStateFilePath(
      agentDir,
      parentSessionId,
    );
    const parentRaw = JSON.stringify(makeValidClaudeBridgeState());
    writeFileSync(parentStatePath, parentRaw, "utf8");

    // 1. Synchronous throw from spawnProcess.
    __test.resetState();
    let seenChildId: string | undefined;
    const syncThrowHarness = createBridgeForkHarness({
      agentDir,
      cwd,
      parentSessionId,
      spawnImpl: (_command, args: string[]) => {
        seenChildId = args[args.indexOf("--session-id") + 1];
        assert.ok(seenChildId);
        assert.equal(
          existsSync(claudeBridgeStateFilePath(agentDir, seenChildId)),
          true,
        );
        throw new Error("spawn EACCES");
      },
    });
    await assert.rejects(
      syncThrowHarness.spawnTool.execute(
        "call-sync-throw",
        { agent: "fork", task: "boom" },
        undefined,
        undefined,
        syncThrowHarness.ctx,
      ),
      /spawn EACCES/,
    );
    assert.equal(
      existsSync(claudeBridgeStateFilePath(agentDir, seenChildId!)),
      false,
    );
    assert.equal(readFileSync(parentStatePath, "utf8"), parentRaw);

    // 2. Async process error before any RPC event.
    __test.resetState();
    const asyncErrHarness = createBridgeForkHarness({
      agentDir,
      cwd,
      parentSessionId,
    });
    await asyncErrHarness.spawnTool.execute(
      "call-async-error",
      { agent: "fork", task: "enoent" },
      undefined,
      undefined,
      asyncErrHarness.ctx,
    );
    const errChildId =
      asyncErrHarness.spawnCalls[0]!.args[
        asyncErrHarness.spawnCalls[0]!.args.indexOf("--session-id") + 1
      ]!;
    const errChildPath = claudeBridgeStateFilePath(agentDir, errChildId);
    assert.equal(existsSync(errChildPath), true);
    const originalConsoleError = console.error;
    const loggedErrors: unknown[][] = [];
    console.error = (...args: unknown[]) => {
      loggedErrors.push(args);
    };
    try {
      asyncErrHarness.procs[0]!.proc.emit(
        "error",
        new Error("spawn pi ENOENT"),
      );
    } finally {
      console.error = originalConsoleError;
    }
    assert.equal(loggedErrors.length, 1);
    assert.equal(existsSync(errChildPath), false);
    assert.equal(readFileSync(parentStatePath, "utf8"), parentRaw);

    // 3. Non-zero exit before any RPC event.
    __test.resetState();
    const crashHarness = createBridgeForkHarness({
      agentDir,
      cwd,
      parentSessionId,
    });
    await crashHarness.spawnTool.execute(
      "call-early-crash",
      { agent: "fork", task: "crash" },
      undefined,
      undefined,
      crashHarness.ctx,
    );
    const crashChildId =
      crashHarness.spawnCalls[0]!.args[
        crashHarness.spawnCalls[0]!.args.indexOf("--session-id") + 1
      ]!;
    const crashChildPath = claudeBridgeStateFilePath(agentDir, crashChildId);
    assert.equal(existsSync(crashChildPath), true);
    crashHarness.procs[0]!.proc.emit("exit", 1, null);
    assert.equal(existsSync(crashChildPath), false);
    assert.equal(readFileSync(parentStatePath, "utf8"), parentRaw);
  } finally {
    __test.resetState();
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("forked child registers before_agent_start to preserve inherited system prompt and falls back if file is missing", async () => {
  __test.resetState();
  const tempDir = mkdtempSync(join(tmpdir(), "pi-subagent-prompt-test-"));
  const promptFile = join(tempDir, "system-prompt.txt");
  const expectedPrompt =
    'Parent system prompt\n\nYou are connected to the inter-agent message bus as "leader".';
  writeFileSync(promptFile, expectedPrompt, "utf8");

  const previousEnv = {
    PI_SUBAGENT_CHILD: process.env.PI_SUBAGENT_CHILD,
    PI_SUBAGENT_DISABLE_RECURSION: process.env.PI_SUBAGENT_DISABLE_RECURSION,
    PI_SUBAGENT_FORK_CHILD: process.env.PI_SUBAGENT_FORK_CHILD,
    PI_SUBAGENT_FORK_PARENT_SESSION_ID:
      process.env.PI_SUBAGENT_FORK_PARENT_SESSION_ID,
    PI_SUBAGENT_FORK_SYSTEM_PROMPT_FILE:
      process.env.PI_SUBAGENT_FORK_SYSTEM_PROMPT_FILE,
  };
  delete process.env.PI_SUBAGENT_CHILD;
  delete process.env.PI_SUBAGENT_DISABLE_RECURSION;

  const collectHandlers = () => {
    const handlers = new Map<string, Array<(...args: any[]) => any>>();
    extension({
      registerTool() {},
      registerCommand() {},
      registerMessageRenderer() {},
      on(event: string, handler: (...args: any[]) => any) {
        const existing = handlers.get(event) ?? [];
        existing.push(handler);
        handlers.set(event, existing);
      },
      sendMessage() {},
      getThinkingLevel: () => "medium",
    } as any);
    return handlers;
  };

  try {
    process.env.PI_SUBAGENT_FORK_CHILD = "1";
    process.env.PI_SUBAGENT_FORK_PARENT_SESSION_ID = "parent-session";
    process.env.PI_SUBAGENT_FORK_SYSTEM_PROMPT_FILE = promptFile;
    const handlers = collectHandlers();
    const beforeAgentStart = handlers.get("before_agent_start")?.[0];
    assert.ok(beforeAgentStart);

    // Delete file to verify the prompt was cached in memory for continuations.
    rmSync(promptFile, { force: true });
    assert.deepEqual(await beforeAgentStart({ systemPrompt: "child prompt" }), {
      systemPrompt: expectedPrompt,
    });

    // Missing file fails safe without registering before_agent_start.
    __test.resetState();
    process.env.PI_SUBAGENT_FORK_SYSTEM_PROMPT_FILE = join(
      tempDir,
      "does-not-exist.txt",
    );
    const fallbackHandlers = collectHandlers();
    assert.equal(fallbackHandlers.get("before_agent_start"), undefined);
  } finally {
    __test.resetState();
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(tempDir, { recursive: true, force: true });
  }
});

const FORK_ENV_KEYS = [
  "PI_CODING_AGENT_DIR",
  "PI_SUBAGENT_CHILD",
  "PI_SUBAGENT_DISABLE_RECURSION",
  "PI_SUBAGENT_FORK_CHILD",
  "PI_SUBAGENT_FORK_MAY_NEST",
  "PI_SUBAGENT_FORK_PARENT_SESSION_ID",
  "PI_SUBAGENT_FORK_SYSTEM_PROMPT_FILE",
  "PI_SUBAGENT_KEEP_ALIVE",
];

/** Run with a clean fork environment and the given `pi-subagent` settings. */
async function withForkEnvironment(
  settings: Record<string, unknown>,
  run: (directories: { agentDir: string; cwd: string }) => Promise<void>,
) {
  __test.resetState();
  const previousEnv = FORK_ENV_KEYS.map(
    (key) => [key, process.env[key]] as const,
  );
  for (const key of FORK_ENV_KEYS) delete process.env[key];
  const agentDir = createAgentSettingsDir({ "pi-subagent": settings });
  const cwd = mkdtempSync(join(tmpdir(), "pi-subagent-nesting-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    await run({ agentDir, cwd });
  } finally {
    __test.resetState();
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
}

for (const allowNestedSubagents of [true, false, undefined]) {
  test(`forks ${allowNestedSubagents ? "may" : "may not"} use subagent tools with allowNestedSubagents ${allowNestedSubagents ?? "unset"}`, () =>
    withForkEnvironment(
      allowNestedSubagents === undefined ? {} : { allowNestedSubagents },
      async (directories) => {
        const parent = createBridgeForkHarness({
          ...directories,
          provider: "provider",
        });
        await parent.spawnTool.execute(
          "call",
          { task: "inspect", agent: "fork" },
          undefined,
          undefined,
          parent.ctx,
        );
        const { env } = parent.spawnCalls[0]!.options;
        const prompt = JSON.parse(parent.procs[0]!.writes[0]!).message;

        // The assignment tells the fork what it may do.
        assert.equal(
          prompt.includes("You cannot use subagent tools"),
          !allowNestedSubagents,
        );
        assert.equal(
          prompt.includes("You may use subagent tools"),
          !!allowNestedSubagents,
        );

        // Load the extension as the fork does, in the environment it was given.
        for (const key of FORK_ENV_KEYS) {
          if (env[key] === undefined) delete process.env[key];
          else process.env[key] = env[key];
        }
        const toolNames: string[] = [];
        const toolCallHandlers: Array<(event: any) => Promise<any>> = [];
        extension({
          registerTool: (tool: any) => toolNames.push(tool.name),
          registerCommand() {},
          registerMessageRenderer() {},
          on: (event: string, handler: any) => {
            if (event === "tool_call") toolCallHandlers.push(handler);
          },
          sendMessage() {},
          getThinkingLevel: () => "high",
        } as any);

        const blocked = [];
        for (const toolName of toolNames) {
          for (const handler of toolCallHandlers) {
            if ((await handler({ toolName }))?.block) blocked.push(toolName);
          }
        }
        assert.ok(toolNames.includes("subagent_spawn"));
        assert.deepEqual(blocked, allowNestedSubagents ? [] : toolNames);
      },
    ));
}

test("a fork's own same-model forks keep the first parent's cache affinity", () =>
  withForkEnvironment({ allowNestedSubagents: true }, async (directories) => {
    process.env.PI_SUBAGENT_FORK_CHILD = "1";
    process.env.PI_SUBAGENT_FORK_PARENT_SESSION_ID = "first-parent";
    const fork = createBridgeForkHarness({
      ...directories,
      provider: "provider",
      parentSessionId: "fork-session",
    });

    await fork.spawnTool.execute(
      "call",
      { task: "inspect", agent: "fork" },
      undefined,
      undefined,
      fork.ctx,
    );

    assert.equal(
      fork.spawnCalls[0]!.options.env.PI_SUBAGENT_FORK_PARENT_SESSION_ID,
      "first-parent",
    );
  }));

function reportNestedAgents(
  agent: ReturnType<typeof __test.addMockAgent>,
  statusText?: string,
) {
  __test.handleSubAgentEvent(agent, {
    type: "extension_ui_request",
    method: "setStatus",
    statusKey: "subagent",
    statusText,
  });
}

test("waits for a child's own agents before taking its response as the result", () => {
  __test.resetState();
  const sent = captureCompletions();
  const agent = __test.addMockAgent("nesting");

  // The child ends its turn while an agent it spawned still runs.
  reportNestedAgents(agent, "Active subagents: 1");
  settleAgentResult(agent, "Waiting for my agent.");
  assert.equal(agent.status, "running");
  assert.equal(sent.length, 0);

  // Its agent finishes, which starts the turn with the real result.
  reportNestedAgents(agent);
  __test.handleSubAgentEvent(agent, { type: "agent_start" });
  settleAgentResult(agent, "the deliverable");
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.details?.result, "the deliverable");
  __test.resetState();
});

test("does not wait for a child's own agents after an error or past the time budget", () => {
  for (const { stopReason, timeoutNotified, status } of [
    { stopReason: "error", timeoutNotified: false, status: "error" },
    { stopReason: "stop", timeoutNotified: true, status: "completed" },
  ] as const) {
    __test.resetState();
    const sent = captureCompletions();
    const agent = __test.addMockAgent("nesting", { timeoutNotified });

    reportNestedAgents(agent, "Active subagents: 1");
    __test.handleSubAgentEvent(agent, {
      type: "message_end",
      message: assistantMessage("text", stopReason),
    });
    __test.handleSubAgentEvent(agent, { type: "agent_settled" });

    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.details?.status, status);
  }
  __test.resetState();
});

test("steering a child that waits for its own agents starts a turn", () =>
  withForkEnvironment({ allowNestedSubagents: true }, async (directories) => {
    const parent = createBridgeForkHarness({
      ...directories,
      provider: "provider",
    });
    await parent.spawnTool.execute(
      "call",
      { task: "inspect", agent: "fork" },
      undefined,
      undefined,
      parent.ctx,
    );
    const { proc, writes } = parent.procs[0]!;
    const { command } = parent.commands.find(
      ({ name }) => name === "subagent",
    )!;
    const emit = (event: Record<string, unknown>) =>
      proc.stdout!.emit("data", Buffer.from(`${JSON.stringify(event)}\n`));
    const steer = async () => {
      await command.handler("steer 1 hurry up", parent.ctx);
      return JSON.parse(writes[writes.length - 1]!);
    };

    emit({ type: "agent_start" });
    assert.equal((await steer()).type, "steer");

    emit({
      type: "extension_ui_request",
      method: "setStatus",
      statusKey: "subagent",
      statusText: "Active subagents: 1",
    });
    emit({ type: "message_end", message: assistantMessage("Waiting.") });
    emit({ type: "agent_settled" });
    const whileWaiting = await steer();
    assert.equal(whileWaiting.type, "prompt");
    assert.equal(whileWaiting.streamingBehavior, "steer");
    assert.equal(whileWaiting.message, "hurry up");

    emit({ type: "agent_start" });
    assert.equal((await steer()).type, "steer");
  }));

test("fork spawn overrides pass model and thinking level to the child", async () => {
  __test.resetState();
  const agentDir = createAgentSettingsDir({
    "pi-subagent": {
      agents: { worker: { model: "provider/worker" } },
    },
  });
  const cwd = createProjectSettings({});
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  try {
    const harness = createBridgeForkHarness({
      agentDir,
      cwd,
      provider: "claude-bridge",
      modelId: "claude-opus-5-6",
    });
    const run = async (params: Record<string, unknown>) =>
      harness.spawnTool.execute(
        `call-${harness.spawnCalls.length}`,
        { task: "inspect", agent: "fork", ...params },
        undefined,
        undefined,
        harness.ctx,
      );

    const modelOnly = await run({ model: "provider/other-model" });
    assert.deepEqual(harness.spawnCalls[0]!.args.slice(-4), [
      "--model",
      "provider/other-model",
      "--thinking",
      "high",
    ]);
    assert.equal(modelOnly.details.model, "provider/other-model");
    assert.equal(modelOnly.details.thinkingLevel, "high");

    await run({ thinking_level: "low" });
    assert.deepEqual(harness.spawnCalls[1]!.args.slice(-4), [
      "--model",
      "claude-bridge/claude-opus-5-6",
      "--thinking",
      "low",
    ]);

    await run({ model: "provider/other-model:medium" });
    assert.deepEqual(harness.spawnCalls[2]!.args.slice(-4), [
      "--model",
      "provider/other-model",
      "--thinking",
      "medium",
    ]);

    await run({ model: "provider/other-model:medium", thinking_level: "max" });
    assert.deepEqual(harness.spawnCalls[3]!.args.slice(-4), [
      "--model",
      "provider/other-model",
      "--thinking",
      "max",
    ]);

    await harness.spawnTool.execute(
      "call-no-parent-model",
      { task: "inspect", agent: "fork", model: "provider/other-model" },
      undefined,
      undefined,
      { ...harness.ctx, model: undefined },
    );
    assert.deepEqual(harness.spawnCalls[4]!.args.slice(-4), [
      "--model",
      "provider/other-model",
      "--thinking",
      "high",
    ]);

    const rejectedWorker = await run({ agent: "worker", model: "provider/x" });
    assert.equal(rejectedWorker.isError, true);
    assert.equal(rejectedWorker.details.reason, "fork_override_unsupported");
    const rejectedWorkerThinking = await run({
      agent: "worker",
      thinking_level: "low",
    });
    assert.equal(
      rejectedWorkerThinking.details.reason,
      "fork_override_unsupported",
    );
    const rejectedEmpty = await run({ model: "  " });
    assert.equal(rejectedEmpty.details.reason, "invalid_model");
    const rejectedLevel = await run({ thinking_level: "ludicrous" });
    assert.equal(rejectedLevel.details.reason, "invalid_thinking_level");
    assert.equal(harness.spawnCalls.length, 5);
    assert.equal(harness.notifications.length, 0);
  } finally {
    __test.resetState();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("fork command parses model, thinking, and timeout prefixes before the task", async () => {
  __test.resetState();
  const agentDir = createAgentSettingsDir({
    "pi-subagent": {
      agents: { worker: { model: "provider/worker" } },
    },
  });
  const cwd = createProjectSettings({});
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  try {
    const harness = createBridgeForkHarness({
      agentDir,
      cwd,
      provider: "claude-bridge",
      modelId: "claude-opus-5-6",
    });
    const command = harness.commands.find(
      (entry) => entry.name === "subagent",
    )!.command;

    await command.handler(
      "spawn:fork model:provider/other-model thinking:low timeout:120 review the diff",
      harness.ctx,
    );
    assert.equal(harness.spawnCalls.length, 1);
    assert.deepEqual(harness.spawnCalls[0]!.args.slice(-4), [
      "--model",
      "provider/other-model",
      "--thinking",
      "low",
    ]);
    const prompt = JSON.parse(harness.procs[0]!.writes[0] ?? "{}")
      .message as string;
    assert.match(prompt, /review the diff/);
    assert.ok(!prompt.includes("model:"));

    await command.handler(
      "spawn:fork thinking:medium model:provider/other-model second task",
      harness.ctx,
    );
    assert.deepEqual(harness.spawnCalls[1]!.args.slice(-4), [
      "--model",
      "provider/other-model",
      "--thinking",
      "medium",
    ]);

    await command.handler(
      "spawn:fork model:provider/other-model:max task with suffix",
      harness.ctx,
    );
    assert.deepEqual(harness.spawnCalls[2]!.args.slice(-4), [
      "--model",
      "provider/other-model",
      "--thinking",
      "max",
    ]);

    await command.handler(
      "spawn:fork model:provider/a model:provider/b duplicate",
      harness.ctx,
    );
    await command.handler("spawn:fork thinking:bogus invalid", harness.ctx);
    await command.handler("spawn:fork model: timeout missing", harness.ctx);
    await command.handler(
      "spawn:worker model:provider/x unsupported",
      harness.ctx,
    );
    await command.handler("spawn:fork model:provider/x", harness.ctx);
    assert.equal(harness.spawnCalls.length, 3);
    const errors = harness.notifications.filter(
      (entry) => entry.level === "error",
    );
    assert.equal(errors.length, 5);
    assert.equal(harness.notifications.length, 8);
    assert.match(errors[0]!.message, /Duplicate model/);
    assert.match(errors[1]!.message, /Invalid thinking_level/);
    assert.match(errors[2]!.message, /Invalid model/);
    assert.match(errors[3]!.message, /only supported for the `fork` agent/);
    assert.match(errors[4]!.message, /Usage: \/subagent spawn/);

    await command.handler("spawn:fork timeout: review the diff", harness.ctx);
    assert.equal(harness.spawnCalls.length, 4);
    assert.match(
      JSON.parse(harness.procs[3]!.writes[0] ?? "{}").message,
      /timeout: review the diff/,
    );
  } finally {
    __test.resetState();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("fork cache identity is kept for same-model thinking overrides and skipped across models", async () => {
  __test.resetState();
  const agentDir = createAgentSettingsDir({});
  const cwd = createProjectSettings({});
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  try {
    const parentSessionId = "parent-identity-session";
    const sessionsDir = join(agentDir, "claude-bridge", "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    writeFileSync(
      claudeBridgeStateFilePath(agentDir, parentSessionId),
      JSON.stringify(makeValidClaudeBridgeState()),
      "utf8",
    );

    const sameModel = createBridgeForkHarness({
      agentDir,
      cwd,
      parentSessionId,
    });
    await sameModel.spawnTool.execute(
      "call-same-model",
      { agent: "fork", task: "same model", thinking_level: "low" },
      undefined,
      undefined,
      sameModel.ctx,
    );
    const sameArgs = sameModel.spawnCalls[0]!.args;
    const sameSessionIndex = sameArgs.indexOf("--session-id");
    assert.ok(sameSessionIndex >= 0);
    assert.ok(
      existsSync(
        claudeBridgeStateFilePath(agentDir, sameArgs[sameSessionIndex + 1]!),
      ),
    );
    assert.equal(
      sameModel.spawnCalls[0]!.options.env.PI_SUBAGENT_FORK_PARENT_SESSION_ID,
      parentSessionId,
    );
    assert.ok(
      sameModel.spawnCalls[0]!.options.env.PI_SUBAGENT_FORK_SYSTEM_PROMPT_FILE,
    );
    sameModel.procs[0]!.proc.emit("exit", 0, null);
    const sessionsAfterSameModel = readdirSync(sessionsDir).length;
    assert.equal(sessionsAfterSameModel, 2);

    __test.resetState();
    const crossProvider = createBridgeForkHarness({
      agentDir,
      cwd,
      parentSessionId,
    });
    await crossProvider.spawnTool.execute(
      "call-cross-provider",
      { agent: "fork", task: "cross provider", model: "openai/gpt-6.1-sol" },
      undefined,
      undefined,
      crossProvider.ctx,
    );
    const crossArgs = crossProvider.spawnCalls[0]!.args;
    assert.ok(crossArgs.includes("--fork"));
    assert.deepEqual(crossArgs.slice(-4), [
      "--model",
      "openai/gpt-6.1-sol",
      "--thinking",
      "high",
    ]);
    assert.equal(
      crossProvider.spawnCalls[0]!.options.env.PI_SUBAGENT_FORK_CHILD,
      "1",
    );
    assert.equal(
      crossProvider.spawnCalls[0]!.options.env
        .PI_SUBAGENT_FORK_PARENT_SESSION_ID,
      undefined,
    );
    assert.equal(
      crossProvider.spawnCalls[0]!.options.env
        .PI_SUBAGENT_FORK_SYSTEM_PROMPT_FILE,
      undefined,
    );
    assert.equal(readdirSync(sessionsDir).length, sessionsAfterSameModel);
    crossProvider.procs[0]!.proc.emit("exit", 0, null);

    __test.resetState();
    const otherModelSameProvider = createBridgeForkHarness({
      agentDir,
      cwd,
      parentSessionId,
    });
    await otherModelSameProvider.spawnTool.execute(
      "call-other-model",
      {
        agent: "fork",
        task: "same provider other model",
        model: "claude-bridge/claude-sonnet-5-6",
      },
      undefined,
      undefined,
      otherModelSameProvider.ctx,
    );
    const otherArgs = otherModelSameProvider.spawnCalls[0]!.args;
    assert.equal(
      otherModelSameProvider.spawnCalls[0]!.options.env
        .PI_SUBAGENT_FORK_PARENT_SESSION_ID,
      undefined,
    );
    assert.equal(
      otherModelSameProvider.spawnCalls[0]!.options.env
        .PI_SUBAGENT_FORK_SYSTEM_PROMPT_FILE,
      undefined,
    );
    assert.equal(readdirSync(sessionsDir).length, sessionsAfterSameModel);
    otherModelSameProvider.procs[0]!.proc.emit("exit", 0, null);
  } finally {
    __test.resetState();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("fork keeps the last run's system prompt while the parent is idle", async () => {
  __test.resetState();
  const agentDir = createAgentSettingsDir({});
  const cwd = createProjectSettings({});
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  try {
    const harness = createBridgeForkHarness({ agentDir, cwd });
    const command = harness.commands.find(
      (entry) => entry.name === "subagent",
    )!.command;
    let systemPrompt = "Base prompt";
    const ctx = { ...harness.ctx, getSystemPrompt: () => systemPrompt };
    const forkPrompt = async (forkCtx: any = ctx) => {
      await command.handler("spawn:fork inspect", forkCtx);
      const { env } =
        harness.spawnCalls[harness.spawnCalls.length - 1]!.options;
      return readFileSync(env.PI_SUBAGENT_FORK_SYSTEM_PROMPT_FILE, "utf8");
    };

    // Before any run, only the base prompt is known.
    assert.equal(await forkPrompt(), "Base prompt");

    // Pi drops text that extensions added for the run once the run has ended.
    systemPrompt = "Base prompt with run text";
    await harness.handlers.get("agent_end")({}, ctx);
    systemPrompt = "Base prompt";
    assert.equal(await forkPrompt(), "Base prompt with run text");

    // A switched model does not get the old model's prompt.
    assert.equal(
      await forkPrompt({
        ...ctx,
        model: { provider: "claude-bridge", id: "claude-sonnet-5-6" },
      }),
      "Base prompt",
    );

    // Nor does another session.
    assert.equal(
      await forkPrompt({
        ...ctx,
        sessionManager: {
          ...ctx.sessionManager,
          getSessionId: () => "another-session",
        },
      }),
      "Base prompt",
    );

    // During the next run, Pi's current prompt is right again.
    await harness.handlers.get("agent_start")({}, ctx);
    systemPrompt = "Prompt of the next run";
    assert.equal(await forkPrompt(), "Prompt of the next run");
  } finally {
    __test.resetState();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("reports sub-agent cache misses, starting from the parent's last request for a fork", async () => {
  __test.resetState();
  const agentDir = createAgentSettingsDir({ notices: { cacheMisses: true } });
  const cwd = createProjectSettings({});
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  try {
    const harness = createBridgeForkHarness({ agentDir, cwd });
    const reply = (cacheRead: number, cacheWrite: number, timestamp = 1) => ({
      role: "assistant",
      content: [{ type: "text", text: "ok" }],
      stopReason: "stop",
      timestamp,
      usage: { input: 0, output: 0, cacheRead, cacheWrite, totalTokens: 0 },
    });
    let branch: any[] = [{ type: "message", message: reply(300_000, 10_000) }];
    const ctx = {
      ...harness.ctx,
      ui: { ...harness.ctx.ui, setStatus() {}, setWidget() {} },
      sessionManager: {
        ...harness.ctx.sessionManager,
        getBranch: () => branch,
      },
    };
    await harness.handlers.get("session_start")({ reason: "startup" }, ctx);
    harness.notifications.length = 0;

    const spawnFork = async (params = {}) => {
      await harness.spawnTool.execute(
        "call",
        { agent: "fork", task: "inspect", ...params },
        undefined,
        undefined,
        ctx,
      );
      const { proc } = harness.procs[harness.procs.length - 1]!;
      return (event: unknown) => {
        proc.stdout!.emit("data", Buffer.from(`${JSON.stringify(event)}\n`));
        return harness.notifications.splice(0).map((entry) => entry.message);
      };
    };
    const end = (...args: Parameters<typeof reply>) => ({
      type: "message_end",
      message: reply(...args),
    });

    const missed = await spawnFork();
    assert.deepEqual(missed(end(14_000, 297_000)), [
      "Sub-agent 1 (fork) cache miss: 296k tokens re-billed",
    ]);
    assert.deepEqual(missed(end(311_000, 500)), []);
    // A failed request without usage does not reset the comparison.
    assert.deepEqual(missed(end(0, 0)), []);
    assert.deepEqual(missed(end(0, 311_500, 70 * 60_000)), [
      "Sub-agent 1 (fork) cache miss after 70m idle: 312k tokens re-billed",
    ]);
    missed({ type: "compaction_end" });
    assert.deepEqual(missed(end(0, 60_000)), []);

    const reused = await spawnFork();
    assert.deepEqual(reused(end(310_000, 300)), []);

    // Another model has its own cache, so its first request cannot miss.
    const otherModel = await spawnFork({ model: "provider/other" });
    assert.deepEqual(otherModel(end(0, 311_000)), []);

    // Nor is there anything to reuse from before a compaction.
    branch = [...branch, { type: "compaction" }];
    const compacted = await spawnFork();
    assert.deepEqual(compacted(end(0, 60_000)), []);

    writeFileSync(join(agentDir, "settings.json"), "{}");
    assert.deepEqual(compacted(end(0, 60_000)), []);
  } finally {
    __test.resetState();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

/** A Pi with saved sessions, which can quit and start again. */
function createRestartHarness() {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-subagent-restart-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const sessionsDir = join(agentDir, "sessions", "subagents");
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({
      "pi-subagent": {
        maxIdleSubagents: 1,
        agents: {
          reviewer: {
            model: "provider/reviewer",
            thinkingLevel: "high",
            excludeTools: ["edit", "write"],
            extraContext: "Review only.",
          },
          once: { model: "provider/once", reusable: false },
        },
      },
    }),
  );

  const children: Array<
    ReturnType<typeof createFakeChildProcess> & {
      args: string[];
      env: NodeJS.ProcessEnv;
    }
  > = [];
  __test.resetState();
  __test.setSpawnProcess(((
    _command: string,
    args: string[],
    options: { env: NodeJS.ProcessEnv },
  ) => {
    const child = createFakeChildProcess();
    children.push({ ...child, args, env: options.env });
    const id = args[args.indexOf("--session-id") + 1];
    mkdirSync(sessionsDir, { recursive: true });
    writeFileSync(
      join(sessionsDir, `2027_${id}.jsonl`),
      `${JSON.stringify({ type: "session", version: 3, id, timestamp: "2027-01-01T00:00:00.000Z", cwd: agentDir })}\n`,
    );
    return child.proc;
  }) as never);

  const userEntry = {
    type: "message",
    id: "u1",
    parentId: null,
    timestamp: "2027-01-01T00:00:00.000Z",
    message: { role: "user", content: "hello" },
  };
  let tools: any[] = [];
  let handlers = new Map<string, (event: any, ctx: any) => any>();
  const ctx = {
    cwd: agentDir,
    isProjectTrusted: () => true,
    model: { provider: "provider", id: "main" },
    ui: { setStatus() {} },
    isIdle: () => true,
    hasPendingMessages: () => false,
    getSystemPrompt: () => "The system prompt.",
    sessionManager: {
      id: "parent",
      getSessionFile: () => join(agentDir, "parent.jsonl"),
      getSessionId(): string {
        return this.id;
      },
      getLeafEntry: () => userEntry,
      getBranch: () => [userEntry],
      getHeader: () => ({ type: "session", version: 3, id: "parent" }),
    },
  };
  const start = (reason = "startup") => {
    tools = [];
    handlers = new Map();
    extension({
      registerTool: (tool: any) => tools.push(tool),
      registerCommand() {},
      registerMessageRenderer() {},
      on: (event: string, handler: (event: any, ctx: any) => any) =>
        handlers.set(event, handler),
      sendMessage() {},
      getThinkingLevel: () => "medium",
    } as any);
    return handlers.get("session_start")?.({ reason }, ctx);
  };
  const call = (name: string, params: unknown) =>
    tools
      .find((tool) => tool.name === name)
      .execute("call", params, undefined, undefined, ctx);

  return {
    children,
    sessionsDir,
    ctx,
    start,
    call,
    quit: () => handlers.get("session_shutdown")?.({ reason: "quit" }, ctx),
    quitForReload: () =>
      handlers.get("session_shutdown")?.({ reason: "reload" }, ctx),
    beforeNew: () =>
      handlers.get("session_before_switch")?.({ reason: "new" }, ctx),
    async restart() {
      await this.quit();
      // A new process knows nothing of the old one.
      __test.resetState({ keepSpawnProcess: true });
      await start();
    },
    async stopped(): Promise<string[]> {
      const status = await call("subagent_status", {});
      return (status.details.stoppedWithPi ?? []).map((agent: any) => agent.id);
    },
    dispose() {
      __test.resetState();
      if (previousAgentDir === undefined)
        delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      rmSync(agentDir, { recursive: true, force: true });
    },
  };
}

test("an agent that was open when Pi quit can be continued after a restart", async () => {
  const pi = createRestartHarness();
  try {
    await pi.start();
    await pi.call("subagent_spawn", {
      agent: "reviewer",
      task: "Review the change",
      title: "Review",
    });
    await pi.restart();

    assert.deepEqual(await pi.stopped(), ["1"]);
    const shown = __test.createFleetDataSource().getAgent("1");
    assert.equal(shown?.status, "interrupted");
    assert.equal(shown?.taskTitle, "Review");
    assert.equal(pi.children.length, 1, "nothing starts by itself");

    const result = await pi.call("subagent_continue", {
      agent_id: "1",
      task: "Finish the review",
    });
    assert.equal(result.details.continued, true);
    const [first, second] = pi.children;
    const withoutName = (args: string[]) =>
      args.filter((_arg, index) => args[index - 1] !== "--name");
    assert.deepEqual(withoutName(second!.args), withoutName(first!.args));
    assert.equal(second!.env.PI_SUBAGENT_CHILD, first!.env.PI_SUBAGENT_CHILD);
    assert.equal(second!.env.PI_SUBAGENT_KEEP_ALIVE, "1");
    const prompt = JSON.parse(second!.writes[0]!).message as string;
    assert.match(prompt, /Pi was restarted/);
    assert.match(prompt, /Review only\./);
    assert.match(prompt, /Finish the review/);

    assert.deepEqual(await pi.stopped(), []);
    const spawned = await pi.call("subagent_spawn", {
      agent: "reviewer",
      task: "Another",
    });
    assert.equal(spawned.details.agentId, "2", "the ID is not used twice");

    await pi.restart();
    assert.deepEqual(await pi.stopped(), ["1", "2"]);
  } finally {
    pi.dispose();
  }
});

test("agents closed on purpose do not come back after a restart", async () => {
  const pi = createRestartHarness();
  try {
    await pi.start();
    const finish = (index: number) => {
      const agent = __test.getAgent(String(index));
      __test.handleSubAgentEvent(agent!, {
        type: "message_end",
        message: assistantMessage("Done."),
      });
      __test.settleSubAgent(agent!, "finished");
    };
    for (const agent of ["once", "reviewer", "reviewer", "reviewer"]) {
      await pi.call("subagent_spawn", { agent, task: "Work" });
    }
    finish(1);
    finish(2);
    finish(3); // closes 2, since only one may stay idle
    await pi.call("subagent_kill", { agent_id: "4" });

    await pi.restart();
    assert.deepEqual(await pi.stopped(), ["3"], "the idle one stays");
    __test.createFleetDataSource().remove("3");
    await pi.restart();
    assert.deepEqual(await pi.stopped(), []);
    assert.deepEqual(
      readdirSync(pi.sessionsDir).filter((file) => file.endsWith(".json")),
      [],
    );
  } finally {
    pi.dispose();
  }
});

test("an agent whose process dies before Pi does can be continued", async () => {
  const pi = createRestartHarness();
  try {
    await pi.start();
    await pi.call("subagent_spawn", { agent: "reviewer", task: "Work" });
    pi.children[0]!.proc.emit("exit", null, "SIGHUP");
    await pi.call("subagent_spawn", { agent: "reviewer", task: "Work" });
    __test.handleSubAgentEvent(__test.getAgent("2")!, {
      type: "message_end",
      message: assistantMessage("Done."),
    });
    pi.children[1]!.proc.emit("exit", null, "SIGHUP"); // before it was idle
    await pi.restart();
    assert.deepEqual(await pi.stopped(), ["1", "2"]);
  } finally {
    pi.dispose();
  }
});

test("stopped agents belong to one session, and need their saved session", async () => {
  const pi = createRestartHarness();
  try {
    await pi.start();
    await pi.call("subagent_spawn", { agent: "reviewer", task: "Work" });

    pi.ctx.sessionManager.id = "fork-of-parent";
    await pi.restart();
    assert.deepEqual(await pi.stopped(), []);

    pi.ctx.sessionManager.id = "parent";
    await pi.restart();
    assert.deepEqual(await pi.stopped(), ["1"]);

    for (const file of readdirSync(pi.sessionsDir)) {
      if (file.endsWith(".jsonl")) rmSync(join(pi.sessionsDir, file));
    }
    await pi.restart();
    assert.deepEqual(await pi.stopped(), []);
  } finally {
    pi.dispose();
  }
});

test("a resumed fork keeps the prompt and the cache identity of its parent", async () => {
  const pi = createRestartHarness();
  try {
    pi.ctx.model = { provider: "claude-bridge", id: "main" };
    await pi.start();
    await pi.call("subagent_spawn", { agent: "fork", task: "Work" });
    await pi.restart();
    await pi.call("subagent_continue", { agent_id: "1", task: "Go on" });

    const [first, second] = pi.children;
    assert.ok(first!.args.includes("--fork"));
    assert.ok(!second!.args.includes("--fork"));
    assert.equal(second!.env.PI_SUBAGENT_FORK_CHILD, "1");
    assert.equal(second!.env.PI_SUBAGENT_FORK_PARENT_SESSION_ID, "parent");
    assert.equal(
      readFileSync(second!.env.PI_SUBAGENT_FORK_SYSTEM_PROMPT_FILE!, "utf8"),
      "The system prompt.",
    );
    assert.match(
      JSON.parse(second!.writes[0]!).message,
      /as your final response/,
    );
  } finally {
    pi.dispose();
  }
});

test("a resumed fork gets the parent's prompt only for the same bridge model", async () => {
  const bridge = { provider: "claude-bridge", id: "main" };
  for (const [before, after] of [
    [{ provider: "provider", id: "main" }, undefined],
    [bridge, { provider: "claude-bridge", id: "other" }],
  ] as const) {
    const pi = createRestartHarness();
    try {
      pi.ctx.model = before;
      await pi.start();
      await pi.call("subagent_spawn", { agent: "fork", task: "Work" });
      pi.ctx.model = after ?? before;
      await pi.restart();
      await pi.call("subagent_continue", { agent_id: "1", task: "Go on" });
      assert.equal(
        pi.children[1]!.env.PI_SUBAGENT_FORK_SYSTEM_PROMPT_FILE,
        undefined,
      );
    } finally {
      pi.dispose();
    }
  }
});

test("the fleet window continues or removes an agent that stopped with Pi", async () => {
  const pi = createRestartHarness();
  const openWindow = () => {
    const window = new SubagentFleetComponent(
      { terminal: { rows: 24, columns: 100 }, requestRender() {} } as never,
      {
        fg: (_color: string, text: string) => text,
        bg: (_color: string, text: string) => text,
        bold: (text: string) => text,
      } as never,
      __test.createFleetDataSource(),
      () => {},
      60_000,
    );
    window.dispose(); // stops its timer
    return window;
  };
  try {
    await pi.start();
    await pi.call("subagent_spawn", { agent: "reviewer", task: "Work" });
    await pi.restart();
    const component = openWindow();
    const screen = () => component.render(100).join("\n");
    assert.match(screen(), /Press s to continue 1/);
    assert.match(screen(), /■ Stopped +│/, "no time, which is not known");

    for (const key of ["x", "y", "X", "y"]) component.handleInput(key);
    assert.deepEqual(await pi.stopped(), ["1"], "there is nothing to stop");

    component.handleInput("s");
    assert.match(screen(), /Continue 1:/);
    for (const key of "More") component.handleInput(key);
    component.handleInput("\r");
    assert.equal(pi.children.length, 2);
    assert.match(JSON.parse(pi.children[1]!.writes[0]!).message, /More/);

    for (const key of ["r", "R"]) {
      await pi.restart();
      assert.deepEqual(await pi.stopped(), ["1"]);
      const window = openWindow();
      window.handleInput(key);
      window.handleInput("y");
      await pi.restart();
      assert.deepEqual(await pi.stopped(), []);
      await pi.call("subagent_spawn", { agent: "reviewer", task: "Work" });
    }
  } finally {
    pi.dispose();
  }
});

test("a continued idle agent is saved with its latest task", async () => {
  const pi = createRestartHarness();
  try {
    await pi.start();
    await pi.call("subagent_spawn", { agent: "reviewer", task: "Work" });
    const agent = __test.getAgent("1")!;
    __test.handleSubAgentEvent(agent, {
      type: "message_end",
      message: assistantMessage("Done."),
    });
    __test.settleSubAgent(agent, "finished");
    await pi.call("subagent_continue", { agent_id: "1", task: "Second task" });
    await pi.restart();
    const status = await pi.call("subagent_status", { agent_id: "1" });
    assert.equal(status.details.found, true);
    assert.equal(status.details.agent.taskTitle, "Second task");
  } finally {
    pi.dispose();
  }
});

test("open agents stay saved when /new is canceled or a reload fails", async () => {
  const pi = createRestartHarness();
  try {
    await pi.start();
    await pi.call("subagent_spawn", { agent: "reviewer", task: "Work" });
    await pi.beforeNew(); // canceled, so no other session starts
    assert.deepEqual(await pi.stopped(), ["1"]);
    await pi.call("subagent_spawn", { agent: "reviewer", task: "Work" });

    __test.setReloadWatchdogMs(1);
    await pi.quitForReload();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(__test.getActiveAgentCount(), 0);
    await pi.start("reload");
    assert.deepEqual(await pi.stopped(), ["1", "2"]);
  } finally {
    pi.dispose();
  }
});

test("damaged entries of saved agents are skipped", async () => {
  const pi = createRestartHarness();
  try {
    await pi.start();
    await pi.call("subagent_spawn", { agent: "reviewer", task: "Work" });
    const file = join(pi.sessionsDir, "parent.open.json");
    const [saved] = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(
      file,
      JSON.stringify([null, { id: "2" }, { ...saved, id: "x" }, saved]),
    );
    await pi.restart();
    assert.deepEqual(await pi.stopped(), ["1"]);
    const spawned = await pi.call("subagent_spawn", {
      agent: "reviewer",
      task: "Another",
    });
    assert.equal(spawned.details.agentId, "2");
  } finally {
    pi.dispose();
  }
});

test("agents start to be saved after a reload from a version that did not", async () => {
  const pi = createRestartHarness();
  try {
    await pi.start();
    await pi.quitForReload();
    __test.forgetOpenAgentsFile();
    await pi.start("reload");
    await pi.call("subagent_spawn", { agent: "reviewer", task: "Work" });
    await pi.restart();
    assert.deepEqual(await pi.stopped(), ["1"]);
  } finally {
    pi.dispose();
  }
});

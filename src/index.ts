import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
  Theme,
  ThemeColor,
  ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import {
  calculateContextTokens,
  getAgentDir,
  getMarkdownTheme,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
  Box,
  Container,
  Markdown,
  Spacer,
  Text,
  truncateToWidth,
  type Component,
} from "@earendil-works/pi-tui";
import { spawn, ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  openSubagentFleet,
  type CloseReason,
  type FleetAgentDetail,
  type FleetAgentSummary,
  type FleetDataSource,
  type SavedSession,
} from "./fleet";

type ThinkingLevel =
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

const THINKING_LEVELS = new Set<ThinkingLevel>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

/** The last request whose prompt the next one should find in the cache. */
type CacheBaseline = {
  promptTokens: number;
  timestamp: number;
  reportsCache: boolean;
};

/** What it takes to start an agent's process, saved while the agent is open. */
type AgentSetup = {
  id: string;
  task: string;
  taskTitle: string;
  agentType: string;
  model: string;
  thinkingLevel: ThinkingLevel;
  extraContext?: string;
  reusable: boolean;
  tools?: string[];
  excludeTools?: string[];
  extraArgs?: string[];
  session: SavedSession;
  startTime: number;
  isDefaultSubagent: boolean;
  showDefaultSubagentFooter: boolean;
  forkCurrent: boolean;
  /** Set for a fork on its parent's model, which shares the prompt cache. */
  forkParentSessionId?: string;
};

interface SubAgent {
  id: string;
  /** Unset for an agent started by an older version, before a reload. */
  setup?: AgentSetup;
  process: ChildProcess;
  task: string;
  taskTitle: string;
  agentType?: string;
  model?: string;
  thinkingLevel: ThinkingLevel;
  extraContext?: string;
  status:
    | "starting"
    | "running"
    | "idle"
    | "completed"
    | "error"
    | "interrupted";
  closeReason?: CloseReason;
  idleSequence?: number;
  reusable?: boolean;
  activity: string[];
  currentResponsePreview: string;
  lastAssistantText?: string;
  lastAssistantStopReason?: string;
  lastAssistantError?: string;
  completionResult?: string;
  pendingCompletionResult?: string;
  pendingCompletionToolCallId?: string;
  partialResult?: string;
  failureReason?:
    | "missing_result"
    | "incomplete_result"
    | "assistant_error"
    | "process_error";
  startTime: number;
  endTime?: number;
  exitCode?: number;
  processExited?: boolean;
  currentTool?: string;
  lastAction?: string;
  progressPercent?: number;
  progressBuffer?: string;
  /** Total context tokens from the latest assistant `usage`, for monitoring sub-agent token use. */
  contextTokens?: number;
  /** For a same-model fork, starts as the parent's last request. */
  cacheBaseline?: CacheBaseline;
  lastActivity: number;
  receivedEvent: boolean;
  timeoutSeconds?: number;
  timeoutAt?: number;
  isDefaultSubagent?: boolean;
  showDefaultSubagentFooter?: boolean;
  timeoutNotified?: boolean;
  timeoutWarningHandle?: NodeJS.Timeout;
  timeoutHandle?: NodeJS.Timeout;
  timeoutEscalationHandle?: NodeJS.Timeout;
  shutdownHandle?: NodeJS.Timeout;
  completionNotified?: boolean;
  lastStateChangeAt?: number;
  forkSourceCleanup?: () => void;
  bridgeStateFailureCleanup?: () => void;
  checkinSupported?: boolean;
  /** Without `subagent_complete`, the deliverable is the final response. */
  completesByResponse?: boolean;
  /** Whether a current-session fork may spawn its own agents, fixed at spawn. */
  forkMayNest?: boolean;
  /** The child reports that agents it spawned are still running. */
  hasRunningNestedAgents?: boolean;
  /** The child ended its turn to wait for the agents it spawned. */
  waitingForNestedAgents?: boolean;
  pendingCheckin?: boolean;
  pendingCheckinRequestId?: string;
  completionDelivered?: boolean;
  session?: SavedSession;
}

type CompletionOptions = { triggerTurn?: boolean };
type PendingCompletion = {
  content: string;
  details?: Record<string, unknown>;
  options?: CompletionOptions;
};
type CompletionSender =
  | ((
      content: string,
      details?: Record<string, unknown>,
      options?: CompletionOptions,
    ) => boolean | void)
  | null;

interface PersistedSubagentState {
  activeAgents: Map<string, SubAgent>;
  recentFleetAgents: Map<string, FleetAgentDetail>;
  nextAgentId: number;
  nextIdleSequence: number;
  reloading: boolean;
  sendCompletionMessage: CompletionSender;
  updateSubAgentStatus: (() => void) | null;
  pendingCompletions: PendingCompletion[];
  reloadWatchdog?: NodeJS.Timeout;
  reloadFlushTimer?: NodeJS.Timeout;
  /** Where this session keeps its open agents, so that they survive Pi. */
  openAgentsFile?: string;
}

const RUNTIME_STATE_SYMBOL = Symbol.for("pi-subagent.runtime-state.v1");

function getPersistedState(): PersistedSubagentState {
  const holder = globalThis as Record<symbol, unknown>;
  const existing = holder[RUNTIME_STATE_SYMBOL];
  if (
    isRecord(existing) &&
    existing.activeAgents instanceof Map &&
    existing.recentFleetAgents instanceof Map &&
    Array.isArray(existing.pendingCompletions)
  ) {
    const state = existing as unknown as PersistedSubagentState;
    if (typeof state.nextIdleSequence !== "number") {
      state.nextIdleSequence = 1;
    }
    return state;
  }
  const fresh: PersistedSubagentState = {
    activeAgents: new Map(),
    recentFleetAgents: new Map(),
    nextAgentId: 1,
    nextIdleSequence: 1,
    reloading: false,
    sendCompletionMessage: null,
    updateSubAgentStatus: null,
    pendingCompletions: [],
  };
  holder[RUNTIME_STATE_SYMBOL] = fresh;
  return fresh;
}

const persistedState = getPersistedState();
const activeAgents = persistedState.activeAgents;
const recentFleetAgents = persistedState.recentFleetAgents;
let currentCtx: ExtensionContext | null = null;
let configuredAgents: Record<string, SubagentProfile> = {};
let hasAgentConfiguration = false;
let hideDefaultSubagentFooter = false;
let maxActiveSubagents: number | undefined = undefined;
let defaultTimeoutSeconds: number | undefined = 600;
let allowNestedSubagents = false;
let allowForkSubagent = true;
let reloadWatchdogMs = 60_000;
let reloadFlushFallbackMs = 1_000;

const MAX_ACTIVE_SUBAGENTS_CAP = 100;
const MAX_IDLE_SUBAGENTS_CAP = 100;
const DEFAULT_MAX_IDLE_SUBAGENTS = 3;
const MAX_DEFAULT_TIMEOUT_SECONDS = 86400;
const MAX_ACTIVITY_ENTRIES = 50;
const MAX_ACTIVITY_ENTRY_CHARS = 1000;
const MAX_RESPONSE_PREVIEW_CHARS = 4000;
const MAX_RECENT_FLEET_AGENTS = 20;
const PROCESS_SHUTDOWN_GRACE_MS = 2000;
const TIMEOUT_WRAP_UP_WARNING_SECONDS = 60;
const CHECKIN_PROMPT =
  "Parent check-in: send a brief progress report via subagent_report, then continue your original task. If you already submitted your final result, do nothing.";
let timeoutEscalationDelayMs = 30000;
let maxIdleSubagents = DEFAULT_MAX_IDLE_SUBAGENTS;

type SubagentProfile = {
  model?: string;
  thinkingLevel?: ThinkingLevel;
  whenToUse?: string;
  extraContext?: string;
  fork?: string;
  reusable?: boolean;
  tools?: string[];
  excludeTools?: string[];
  extraArgs?: string[];
};

type ForkOverride = {
  model?: string;
  thinkingLevel?: ThinkingLevel;
};

type PiSubagentSettings = {
  agents?: Record<string, SubagentProfile>;
  maxActiveSubagents?: number;
  maxIdleSubagents?: number;
  defaultTimeoutSeconds?: number;
  allowNestedSubagents?: boolean;
  allowForkSubagent: boolean;
  hideDefaultSubagentFooter?: boolean;
  hasAgentConfiguration: boolean;
};

const SUBAGENT_SETTING_KEYS = new Set([
  "agents",
  "maxActiveSubagents",
  "maxIdleSubagents",
  "defaultTimeoutSeconds",
  "allowNestedSubagents",
  "allowForkSubagent",
  "hideDefaultSubagentFooter",
]);

const AGENT_PROFILE_KEYS = new Set([
  "model",
  "thinkingLevel",
  "whenToUse",
  "extraContext",
  "fork",
  "reusable",
  "tools",
  "excludeTools",
  "extraArgs",
]);

const BUILT_IN_FORK_AGENT_NAME = "fork";
const FORK_AGENT_WHEN_TO_USE =
  "Forks current session (inherits model/thinking unless overridden)";
const FORK_OVERRIDE_UNSUPPORTED_MESSAGE =
  "Model and thinking level overrides are only supported for the `fork` agent.";
const INVALID_MODEL_MESSAGE =
  "Invalid model. Provide a non-empty model pattern.";
const INVALID_THINKING_LEVEL_MESSAGE =
  "Invalid thinking_level. Use one of: off, minimal, low, medium, high, xhigh, max.";
const NO_AGENT_TYPES_MESSAGE =
  "No valid sub-agent types are configured. Check `pi-subagent.agents` in settings.";
const SPAWN_USAGE =
  "Usage: /subagent spawn:<agent> [model:<pattern>] [thinking:<level>] [timeout:<seconds>] <task>";

const STALE_RUNNING_MS = 60_000;
const SUBAGENT_NO_POLL_GUIDELINE =
  "Sub-agents run async and notify on completion — never poll (no status checks, sleeps, or wait loops).";
const SUBAGENT_PARENT_GUIDANCE =
  "Sub-agent running in parallel; completion arrives automatically as a new turn. Never poll (no status checks, sleeps, or wait loops). Continue other work or end your turn.";

let spawnProcess: typeof spawn = spawn;

const SUBAGENT_STATUS_KEY = "subagent";
const SUBAGENT_COMPLETION_INSTRUCTIONS = `Stay strictly in scope. If too large, finish the highest-value slice and note what remains.

When done or blocked, call \`subagent_complete\` with the full deliverable for the parent in \`result\` as your final action (retry if it errors). Include evidence, changed files, commands, or open questions only when relevant; skip process narration. If that tool is unavailable, return the deliverable as your final response.`;
const FORKED_SUBAGENT_INTRO = `You are a parallel fork of the parent assistant. The transcript above is background only: do not continue or repeat its work, or treat its last user message as your task.

Complete only this assignment:`;
const FORKED_SUBAGENT_GUIDANCE = `Honor applicable user constraints from the transcript. You cannot use subagent tools. Only call tools the assignment requires.`;
const FORKED_NESTING_SUBAGENT_GUIDANCE = `Honor applicable user constraints from the transcript. You may use subagent tools, but only on agents you spawn yourself: the parent's agents are out of reach, and your agent IDs start over. To wait for your agents, end your turn; your response after the last one finishes is the deliverable. Only call tools the assignment requires.`;
const FORKED_SUBAGENT_COMPLETION_INSTRUCTIONS = `Stay strictly in scope. If too large, finish the highest-value slice and note what remains.

When done or blocked, return the full deliverable for the parent as your final response. Include evidence, changed files, commands, or open questions only when relevant; skip process narration.`;
const RESUMED_SUBAGENT_NOTE = `Pi was restarted. If you were working on something, you were cut off, and anything you ran in the background has stopped.`;
const CONTINUED_SUBAGENT_INTRO = `Complete only this follow-up (your prior transcript is context; do not repeat finished work):`;
const CONTINUED_SUBAGENT_COMPLETION = `Honor applicable user constraints. When done or blocked, call \`subagent_complete\` with the full deliverable for the parent.`;
const CONTINUED_FORK_SUBAGENT_COMPLETION = `Honor applicable user constraints (subagent tools remain unavailable). When done or blocked, return the full deliverable for the parent as your final response.`;
const CONTINUED_NESTING_FORK_SUBAGENT_COMPLETION = `Honor applicable user constraints (the same rules for subagent tools apply). When done or blocked, return the full deliverable for the parent as your final response.`;
const FORK_SESSION_AFFINITY_HEADERS = new Set([
  "x-opencode-session",
  "x-session-affinity",
  "x-session-id",
  "x-client-request-id",
  "session_id",
]);
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJsonFile(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};

  try {
    const raw = readFileSync(path, "utf-8");
    const parsed = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Match Pi settings semantics: nested records merge, other values replace. */
function deepMergeRecords(
  base: Record<string, unknown>,
  overrides: Record<string, unknown>,
): Record<string, unknown> {
  const merged = { ...base };

  for (const [key, overrideValue] of Object.entries(overrides)) {
    if (overrideValue === undefined) continue;

    const baseValue = merged[key];
    merged[key] =
      isRecord(baseValue) && isRecord(overrideValue)
        ? deepMergeRecords(baseValue, overrideValue)
        : overrideValue;
  }

  return merged;
}

function normalizeMaxActiveSubagents(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;

  const normalized = Math.trunc(raw);
  if (normalized < 1) return undefined;

  return Math.min(normalized, MAX_ACTIVE_SUBAGENTS_CAP);
}

function normalizeMaxIdleSubagents(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;

  const normalized = Math.trunc(raw);
  if (normalized < 0) return undefined;

  return Math.min(normalized, MAX_IDLE_SUBAGENTS_CAP);
}

function normalizeDefaultTimeoutSeconds(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;

  const normalized = Math.trunc(raw);
  if (normalized < 1) return undefined;

  return Math.min(normalized, MAX_DEFAULT_TIMEOUT_SECONDS);
}

function normalizeManualTimeoutSeconds(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;

  const normalized = Math.trunc(raw);
  if (normalized < 1) return undefined;

  return Math.min(normalized, MAX_DEFAULT_TIMEOUT_SECONDS);
}

function normalizeAllowNestedSubagents(raw: unknown): boolean | undefined {
  if (typeof raw !== "boolean") return undefined;
  return raw;
}

function normalizeAllowForkSubagent(raw: unknown): boolean | undefined {
  if (typeof raw !== "boolean") return undefined;
  return raw;
}

function normalizeHideDefaultSubagentFooter(raw: unknown): boolean | undefined {
  if (typeof raw !== "boolean") return undefined;
  return raw;
}

function rejectUnknownConfigKeys(
  record: Record<string, unknown>,
  allowedKeys: Set<string>,
  agentName?: string,
): void {
  for (const key of Object.keys(record)) {
    if (allowedKeys.has(key)) continue;
    const context = agentName ? ` for agent "${agentName}"` : "";
    throw new Error(
      `Invalid pi-subagent configuration${context}: unknown key "${key}".`,
    );
  }
}

/** Kept as they are: a repeated argument or the order can matter. */
function normalizeExtraArgs(
  raw: unknown,
  agentName: string,
): string[] | undefined {
  if (raw === undefined) return undefined;
  if (
    !Array.isArray(raw) ||
    raw.some((value) => typeof value !== "string" || !value.trim())
  ) {
    throw new Error(
      `Invalid pi-subagent configuration for agent "${agentName}": ` +
        `"extraArgs" must be an array of non-empty strings.`,
    );
  }
  return raw.length > 0 ? raw : undefined;
}

function normalizeToolList(
  raw: unknown,
  field: "tools" | "excludeTools",
  agentName: string,
): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new Error(
      `Invalid pi-subagent configuration for agent "${agentName}": ` +
        `"${field}" must be an array of tool names or patterns.`,
    );
  }

  const entries: string[] = [];
  for (const value of raw) {
    if (typeof value !== "string" || !value.trim()) {
      throw new Error(
        `Invalid pi-subagent configuration for agent "${agentName}": ` +
          `"${field}" entries must be non-empty strings.`,
      );
    }
    entries.push(value.trim());
  }
  if (entries.length === 0) {
    throw new Error(
      `Invalid pi-subagent configuration for agent "${agentName}": ` +
        `"${field}" must include at least one tool name or pattern.`,
    );
  }

  const unique = [...new Set(entries)];
  const modifiers = unique.filter(
    (entry) => entry.startsWith("+") || entry.startsWith("-"),
  );
  if (modifiers.length > 0 && modifiers.length !== unique.length) {
    throw new Error(
      `Invalid pi-subagent configuration for agent "${agentName}": ` +
        `"${field}" cannot mix tool names with +name or -name entries.`,
    );
  }
  if (modifiers.some((entry) => entry.includes("*"))) {
    throw new Error(
      `Invalid pi-subagent configuration for agent "${agentName}": ` +
        `"${field}" +name or -name entries must be exact names, not patterns.`,
    );
  }
  return unique;
}

function normalizeThinkingLevel(raw: unknown): ThinkingLevel | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = raw.trim().toLowerCase();
  return THINKING_LEVELS.has(normalized as ThinkingLevel)
    ? (normalized as ThinkingLevel)
    : undefined;
}

function resolveThinkingLevel(
  profile: SubagentProfile,
  parentThinkingLevel: ThinkingLevel,
): ThinkingLevel {
  return profile.thinkingLevel ?? parentThinkingLevel;
}

function splitThinkingSuffix(model: string): {
  model: string;
  thinkingLevel?: ThinkingLevel;
} {
  const trimmed = model.trim();
  const colonIndex = trimmed.lastIndexOf(":");
  if (colonIndex <= 0) return { model: trimmed };
  const thinkingLevel = normalizeThinkingLevel(trimmed.slice(colonIndex + 1));
  if (!thinkingLevel) return { model: trimmed };
  const base = trimmed.slice(0, colonIndex).trim();
  if (!base) return { model: trimmed };
  return { model: base, thinkingLevel };
}

type SpawnCommandOptionsResult =
  | {
      ok: true;
      options: ForkOverride & { timeoutSeconds?: number };
      taskText: string;
    }
  | { ok: false; error: string };

function parseSpawnCommandOptions(input: string): SpawnCommandOptionsResult {
  const options: ForkOverride & { timeoutSeconds?: number } = {};
  const seen = new Set<string>();
  let rest = input.trim();
  while (rest) {
    const match = rest.match(
      /^(model|thinking|timeout):(\S*)(?:\s+([\s\S]+))?$/i,
    );
    if (!match) break;
    const key = match[1]!.toLowerCase();
    const rawValue = match[2] ?? "";
    const remainder = (match[3] ?? "").trim();
    // A bare `timeout:` is task text, not an option.
    if (key === "timeout" && !rawValue) break;
    if (seen.has(key)) {
      return { ok: false, error: `Duplicate ${key} option.` };
    }
    seen.add(key);
    if (key === "model") {
      const model = rawValue.trim();
      if (!model) return { ok: false, error: INVALID_MODEL_MESSAGE };
      options.model = model;
    } else if (key === "thinking") {
      const thinkingLevel = normalizeThinkingLevel(rawValue);
      if (!thinkingLevel) {
        return { ok: false, error: INVALID_THINKING_LEVEL_MESSAGE };
      }
      options.thinkingLevel = thinkingLevel;
    } else {
      const parsedTimeout = normalizeManualTimeoutSeconds(Number(rawValue));
      if (!parsedTimeout) {
        return {
          ok: false,
          error: `Invalid timeout '${rawValue}'. Use a positive integer in seconds.`,
        };
      }
      options.timeoutSeconds = parsedTimeout;
    }
    rest = remainder;
  }
  if (!rest) {
    return { ok: false, error: SPAWN_USAGE };
  }
  return { ok: true, options, taskText: rest };
}

function buildSubAgentArgs(
  model: string,
  thinkingLevel: ThinkingLevel,
  fork?: string,
  tools?: string[],
  excludeTools?: string[],
  sessionId: string = randomUUID(),
  sessionDir?: string,
  name = "",
  extraArgs: string[] = [],
): string[] {
  // A leading dash would be read as another option.
  const sessionName = name.replace(/^[-\s]+/, "");
  const args = [
    "--mode",
    "rpc",
    ...(fork ? ["--fork", fork] : []),
    ...(sessionDir ? ["--session-dir", sessionDir] : []),
    "--session-id",
    sessionId,
    ...(sessionName ? ["--name", sessionName] : []),
    "--model",
    model,
    "--thinking",
    thinkingLevel,
  ];
  if (tools?.length) {
    args.push("--tools", tools.join(","));
  }
  if (excludeTools?.length) {
    args.push("--exclude-tools", excludeTools.join(","));
  }
  args.push(...extraArgs);
  return args;
}

function toolNameMatchesPattern(pattern: string, toolName: string): boolean {
  if (!pattern.includes("*")) return pattern === toolName;
  const escaped = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${escaped}$`).test(toolName);
}

function isToolAvailable(
  toolName: string,
  tools?: string[],
  excludeTools?: string[],
): boolean {
  if (
    excludeTools?.some((pattern) => toolNameMatchesPattern(pattern, toolName))
  ) {
    return false;
  }
  if (!tools?.length) return true;
  const modifiersOnly = tools.every(
    (entry) => entry.startsWith("+") || entry.startsWith("-"),
  );
  if (modifiersOnly) return !tools.includes(`-${toolName}`);
  return tools.some((pattern) => toolNameMatchesPattern(pattern, toolName));
}

function isTruthyEnv(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

function getPiSubagentSettings(
  cwd: string,
  projectTrusted = true,
): PiSubagentSettings {
  const globalSettingsPath = join(getAgentDir(), "settings.json");
  const projectSettingsPath = join(cwd, ".pi", "settings.json");

  const globalSettings = readJsonFile(globalSettingsPath);
  const projectSettings = projectTrusted
    ? readJsonFile(projectSettingsPath)
    : {};

  const globalSubagent = isRecord(globalSettings["pi-subagent"])
    ? globalSettings["pi-subagent"]
    : {};
  const projectSubagent = isRecord(projectSettings["pi-subagent"])
    ? projectSettings["pi-subagent"]
    : {};
  const mergedSubagent = deepMergeRecords(globalSubagent, projectSubagent);
  rejectUnknownConfigKeys(mergedSubagent, SUBAGENT_SETTING_KEYS);
  const mergedAgentsValue = mergedSubagent.agents;
  const mergedAgents = isRecord(mergedAgentsValue) ? mergedAgentsValue : {};
  const normalizedAgents: Record<string, SubagentProfile> = {};

  for (const [agentName, agentConfig] of Object.entries(mergedAgents)) {
    if (agentName === BUILT_IN_FORK_AGENT_NAME) {
      throw new Error(
        `Invalid pi-subagent configuration: agent name "fork" is reserved ` +
          `for the built-in current-session fork sub-agent.`,
      );
    }
    if (!isRecord(agentConfig)) continue;
    rejectUnknownConfigKeys(agentConfig, AGENT_PROFILE_KEYS, agentName);

    const model =
      typeof agentConfig.model === "string" ? agentConfig.model.trim() : "";

    const rawFork = agentConfig.fork;
    if (typeof rawFork === "boolean") {
      throw new Error(
        `Invalid pi-subagent configuration for agent "${agentName}": ` +
          `boolean "fork" is not supported. Use a session ID or path, or the ` +
          `built-in "fork" agent to fork the current session.`,
      );
    }
    const fork =
      typeof rawFork === "string" && rawFork.trim()
        ? rawFork.trim()
        : undefined;
    const reusable =
      typeof agentConfig.reusable === "boolean"
        ? agentConfig.reusable
        : undefined;
    const tools = normalizeToolList(agentConfig.tools, "tools", agentName);
    const excludeTools = normalizeToolList(
      agentConfig.excludeTools,
      "excludeTools",
      agentName,
    );
    const extraArgs = normalizeExtraArgs(agentConfig.extraArgs, agentName);

    const thinkingLevel = normalizeThinkingLevel(agentConfig.thinkingLevel);
    const whenToUse =
      typeof agentConfig.whenToUse === "string"
        ? agentConfig.whenToUse.trim()
        : undefined;
    const extraContext =
      typeof agentConfig.extraContext === "string"
        ? agentConfig.extraContext.trim()
        : undefined;

    normalizedAgents[agentName] = {
      ...(model ? { model } : {}),
      ...(thinkingLevel ? { thinkingLevel: thinkingLevel } : {}),
      ...(whenToUse ? { whenToUse: whenToUse } : {}),
      ...(extraContext ? { extraContext: extraContext } : {}),
      ...(fork ? { fork } : reusable !== undefined ? { reusable } : {}),
      ...(tools ? { tools } : {}),
      ...(excludeTools ? { excludeTools: excludeTools } : {}),
      ...(extraArgs ? { extraArgs } : {}),
    };
  }

  return {
    agents: normalizedAgents,
    maxActiveSubagents: normalizeMaxActiveSubagents(
      mergedSubagent.maxActiveSubagents,
    ),
    maxIdleSubagents: normalizeMaxIdleSubagents(
      mergedSubagent.maxIdleSubagents,
    ),
    defaultTimeoutSeconds: normalizeDefaultTimeoutSeconds(
      mergedSubagent.defaultTimeoutSeconds,
    ),
    allowNestedSubagents:
      normalizeAllowNestedSubagents(mergedSubagent.allowNestedSubagents) ??
      false,
    allowForkSubagent:
      normalizeAllowForkSubagent(mergedSubagent.allowForkSubagent) ?? true,
    hideDefaultSubagentFooter:
      normalizeHideDefaultSubagentFooter(
        mergedSubagent.hideDefaultSubagentFooter,
      ) ?? false,
    hasAgentConfiguration:
      mergedAgentsValue !== undefined &&
      (!isRecord(mergedAgentsValue) || Object.keys(mergedAgents).length > 0),
  };
}

function projectSettingsAreTrusted(
  ctx: ExtensionContext | null | undefined,
): boolean {
  const trustAwareContext = ctx as
    | (ExtensionContext & { isProjectTrusted?: () => boolean })
    | null
    | undefined;
  return trustAwareContext?.isProjectTrusted?.() ?? true;
}

function refreshConfiguredAgents(cwd: string, projectTrusted = true): void {
  const settings = getPiSubagentSettings(cwd, projectTrusted);
  configuredAgents = settings.agents || {};
  hasAgentConfiguration = settings.hasAgentConfiguration;
  hideDefaultSubagentFooter = settings.hideDefaultSubagentFooter ?? false;
  maxActiveSubagents = settings.maxActiveSubagents;
  maxIdleSubagents = settings.maxIdleSubagents ?? DEFAULT_MAX_IDLE_SUBAGENTS;
  defaultTimeoutSeconds = settings.defaultTimeoutSeconds ?? 600;
  allowNestedSubagents = settings.allowNestedSubagents ?? false;
  allowForkSubagent = settings.allowForkSubagent;
}

type ResolvedSubagentProfile = {
  profile: SubagentProfile & { model: string };
  defaultSubagent: boolean;
  forkCurrent: boolean;
  forkSameModel: boolean;
};

function getCurrentModelReference(
  ctx: ExtensionContext | null | undefined,
): string | undefined {
  const model = ctx?.model;
  return model ? `${model.provider}/${model.id}` : undefined;
}

function resolveSubagentProfile(
  agentName: string,
  ctx: ExtensionContext | null | undefined,
  forkOverride: ForkOverride = {},
): ResolvedSubagentProfile {
  const normalizedAgentName = agentName.trim();
  if (!normalizedAgentName) {
    throw new Error("Missing agent type");
  }

  refreshConfiguredAgents(
    ctx?.cwd ?? process.cwd(),
    projectSettingsAreTrusted(ctx),
  );
  if (normalizedAgentName === BUILT_IN_FORK_AGENT_NAME) {
    if (!allowForkSubagent) {
      throw new Error(
        "The built-in `fork` sub-agent is disabled. " +
          "Set `pi-subagent.allowForkSubagent` to true to enable it.",
      );
    }
    const parentModel = getCurrentModelReference(ctx);
    const overrideModel = forkOverride.model?.trim();
    if (forkOverride.model !== undefined && !overrideModel) {
      throw new Error(INVALID_MODEL_MESSAGE);
    }
    const splitModel = overrideModel
      ? splitThinkingSuffix(overrideModel)
      : undefined;
    const model = splitModel?.model ?? parentModel;
    if (!model) {
      throw new Error(
        "The built-in `fork` sub-agent needs an active model. Select a model before spawning.",
      );
    }
    const thinkingLevel =
      forkOverride.thinkingLevel ?? splitModel?.thinkingLevel;
    return {
      profile: {
        model,
        ...(thinkingLevel ? { thinkingLevel } : {}),
        whenToUse: FORK_AGENT_WHEN_TO_USE,
      },
      defaultSubagent: false,
      forkCurrent: true,
      forkSameModel: model === parentModel,
    };
  }
  if (
    forkOverride.model !== undefined ||
    forkOverride.thinkingLevel !== undefined
  ) {
    throw new Error(FORK_OVERRIDE_UNSUPPORTED_MESSAGE);
  }
  const profile = configuredAgents[normalizedAgentName];
  if (profile) {
    if (profile.model) {
      return {
        profile: { ...profile, model: profile.model },
        defaultSubagent: false,
        forkCurrent: false,
        forkSameModel: false,
      };
    }
    const model = getCurrentModelReference(ctx);
    if (!model) {
      throw new Error(
        `Sub-agent type \`${normalizedAgentName}\` has no configured model and the current session has no active model. Select a model before spawning.`,
      );
    }
    return {
      profile: { ...profile, model },
      defaultSubagent: false,
      forkCurrent: false,
      forkSameModel: false,
    };
  }

  if (normalizedAgentName === "default" && !hasAgentConfiguration) {
    const model = getCurrentModelReference(ctx);
    if (!model) {
      throw new Error(
        "The default sub-agent needs an active model. Select a model before spawning.",
      );
    }
    return {
      profile: { model },
      defaultSubagent: true,
      forkCurrent: false,
      forkSameModel: false,
    };
  }

  const availableAgents = [
    ...(hasAgentConfiguration ? Object.keys(configuredAgents) : ["default"]),
    ...(allowForkSubagent ? [BUILT_IN_FORK_AGENT_NAME] : []),
  ];
  const suffix =
    availableAgents.length > 0
      ? ` Available agents: ${availableAgents.join(", ")}`
      : hasAgentConfiguration
        ? " No valid agents are configured in settings."
        : " No agents configured in settings.";

  throw new Error(
    `Unknown sub-agent type \`${normalizedAgentName}\`.${suffix}`,
  );
}

function getConfiguredAgentEntries(
  ctx: ExtensionContext | null | undefined,
): Array<{ name: string; profile: SubagentProfile }> {
  refreshConfiguredAgents(
    ctx?.cwd ?? process.cwd(),
    projectSettingsAreTrusted(ctx),
  );

  const entries = !hasAgentConfiguration
    ? [
        {
          name: "default",
          profile: {
            model: getCurrentModelReference(ctx) ?? "current model",
            whenToUse: "Uses the current model and thinking level",
          },
        },
      ]
    : Object.entries(configuredAgents)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([name, profile]) => ({ name, profile }));

  if (allowForkSubagent) {
    entries.push({
      name: BUILT_IN_FORK_AGENT_NAME,
      profile: {
        model: getCurrentModelReference(ctx) ?? "current model",
        whenToUse: FORK_AGENT_WHEN_TO_USE,
      },
    });
  }

  return entries;
}

/** The agent types as shown to the user by `/subagent list`. */
function formatAgentTypeList(
  entries: ReturnType<typeof getConfiguredAgentEntries>,
): string {
  const items = entries.map(({ name, profile }) => {
    const model = profile.model ?? "inherit";
    const thinkingLevel = profile.thinkingLevel || "inherit";
    const heading = `${name} · ${model} · thinking: ${thinkingLevel}`;
    return profile.whenToUse ? `${heading}\n  ${profile.whenToUse}` : heading;
  });
  return `Sub-agent types (/subagent spawn:<agent> <task>):\n${items.join("\n")}`;
}

/** Agents may leave out the title or send something else than text. */
function getAgentTitle(task: string, title: unknown): string {
  return getTaskTitle(typeof title === "string" && title.trim() ? title : task);
}

function getTaskTitle(task: string, maxLength = 80): string {
  const firstNonEmptyLine = task
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);

  const title = firstNonEmptyLine ?? task.trim();
  if (!title) return "(empty task)";

  if (title.length <= maxLength) return title;
  return `${title.slice(0, Math.max(1, maxLength - 3))}...`;
}

function formatSubagentPrompt(task: string, extraContext?: string): string {
  return `${formatTaskWithContext(task, extraContext)}\n\n${SUBAGENT_COMPLETION_INSTRUCTIONS}`;
}

function formatForkSubagentPrompt(
  task: string,
  extraContext?: string,
  mayNest = false,
): string {
  const guidance = mayNest
    ? FORKED_NESTING_SUBAGENT_GUIDANCE
    : FORKED_SUBAGENT_GUIDANCE;
  return `${FORKED_SUBAGENT_INTRO}\n\n${formatTaskWithContext(task, extraContext)}\n\n${guidance}\n\n${FORKED_SUBAGENT_COMPLETION_INSTRUCTIONS}`;
}

function formatContinuedSubagentPrompt(
  task: string,
  extraContext?: string,
  completesByResponse = false,
  forkMayNest = false,
): string {
  const forkCompletion = forkMayNest
    ? CONTINUED_NESTING_FORK_SUBAGENT_COMPLETION
    : CONTINUED_FORK_SUBAGENT_COMPLETION;
  const completion = completesByResponse
    ? forkCompletion
    : CONTINUED_SUBAGENT_COMPLETION;
  return `${CONTINUED_SUBAGENT_INTRO}\n\n${formatTaskWithContext(task, extraContext)}\n\n${completion}`;
}

function formatTaskWithContext(task: string, extraContext?: string): string {
  return !extraContext?.trim()
    ? task
    : `Additional context:\n${extraContext.trim()}\n\nTask:\n${task}`;
}

const CLAUDE_BRIDGE_PROVIDER = "claude-bridge";
const CLAUDE_BRIDGE_STATE_VERSION = 1;

function isClaudeBridgeModel(model: string | undefined): boolean {
  if (!model) return false;
  const slashIndex = model.indexOf("/");
  if (slashIndex <= 0) return false;
  return (
    model.slice(0, slashIndex).trim().toLowerCase() === CLAUDE_BRIDGE_PROVIDER
  );
}

function getClaudeBridgeSessionsDir(agentDir = getAgentDir()): string {
  return join(agentDir, "claude-bridge", "sessions");
}

function getClaudeBridgeSessionStatePath(
  piSessionId: string,
  agentDir = getAgentDir(),
): string {
  const hash = createHash("sha256")
    .update(piSessionId, "utf16le")
    .digest("hex");
  return join(getClaudeBridgeSessionsDir(agentDir), `s-${hash}.json`);
}

function parseClaudeBridgeSessionState(
  raw: string,
): Record<string, unknown> | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(value) || value.version !== CLAUDE_BRIDGE_STATE_VERSION) {
    return null;
  }
  for (const key of ["ccSessionId", "cwd", "model", "promptDigest"] as const) {
    if (typeof value[key] !== "string" || value[key] === "") {
      return null;
    }
  }
  const { digests, uuids, cuttable } = value;
  if (
    !Array.isArray(digests) ||
    !Array.isArray(uuids) ||
    !Array.isArray(cuttable) ||
    digests.length !== uuids.length ||
    digests.length !== cuttable.length
  ) {
    return null;
  }
  for (let i = 0; i < digests.length; i++) {
    const uuid = uuids[i];
    if (
      typeof digests[i] !== "string" ||
      typeof cuttable[i] !== "boolean" ||
      (uuid !== null && (typeof uuid !== "string" || uuid.length === 0)) ||
      (uuid === null && cuttable[i])
    ) {
      return null;
    }
  }
  return {
    version: CLAUDE_BRIDGE_STATE_VERSION,
    ccSessionId: value.ccSessionId,
    cwd: value.cwd,
    model: value.model,
    promptDigest: value.promptDigest,
    digests: [...digests],
    uuids: [...uuids],
    cuttable: [...cuttable],
  };
}

type SeededClaudeBridgeState = {
  childSessionId: string;
  statePath: string;
  cleanup: () => void;
};

function seedClaudeBridgeForkState(
  parentSessionId: string,
  agentDir = getAgentDir(),
): SeededClaudeBridgeState | undefined {
  let tempPath: string | undefined;
  try {
    const parentStatePath = getClaudeBridgeSessionStatePath(
      parentSessionId,
      agentDir,
    );
    const raw = readFileSync(parentStatePath, "utf8");
    const parsed = parseClaudeBridgeSessionState(raw);
    if (!parsed) return undefined;

    const childSessionId = randomUUID();
    const sessionsDir = getClaudeBridgeSessionsDir(agentDir);
    const childStatePath = getClaudeBridgeSessionStatePath(
      childSessionId,
      agentDir,
    );
    tempPath = join(sessionsDir, `.pi-subagent-${randomUUID()}.tmp`);
    writeFileSync(tempPath, JSON.stringify(parsed), {
      flag: "wx",
      mode: 0o600,
    });
    chmodSync(tempPath, 0o600);
    renameSync(tempPath, childStatePath);
    tempPath = undefined;

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      try {
        rmSync(childStatePath, { force: true });
      } catch {}
    };
    return { childSessionId, statePath: childStatePath, cleanup };
  } catch {
    if (tempPath) {
      try {
        rmSync(tempPath, { force: true });
      } catch {}
    }
    return undefined;
  }
}

const NEW_SESSION_ID_WARNING =
  /[^\n]*No project session found with id '[^']*'; creating a new session[^\n]*\n?/;

function readForkSystemPromptFile(): string | undefined {
  const promptFile = process.env.PI_SUBAGENT_FORK_SYSTEM_PROMPT_FILE?.trim();
  if (!promptFile) return undefined;
  try {
    const content = readFileSync(promptFile, "utf8");
    return content.length > 0 ? content : undefined;
  } catch {
    return undefined;
  }
}

function registerForkSessionAffinityHooks(pi: ExtensionAPI): void {
  const inheritedSystemPrompt = readForkSystemPromptFile();
  if (inheritedSystemPrompt !== undefined) {
    pi.on("before_agent_start", () => ({
      systemPrompt: inheritedSystemPrompt,
    }));
  }

  const parentSessionId =
    process.env.PI_SUBAGENT_FORK_PARENT_SESSION_ID?.trim();
  if (!parentSessionId) return;

  pi.on("before_provider_headers", (event, ctx) => {
    const childSessionId = ctx.sessionManager.getSessionId();
    for (const key of Object.keys(event.headers ?? {})) {
      if (!FORK_SESSION_AFFINITY_HEADERS.has(key.toLowerCase())) continue;
      if (event.headers[key] === childSessionId) {
        event.headers[key] = parentSessionId;
      }
    }
  });

  pi.on("before_provider_request", (event, ctx) => {
    const childSessionId = ctx.sessionManager.getSessionId();
    if (!isRecord(event.payload)) return;
    if (event.payload.prompt_cache_key !== childSessionId) return;
    return { ...event.payload, prompt_cache_key: parentSessionId };
  });
}

/** Format context tokens as zero-padded millions (e.g. `0.072Mt`), or undefined when none reported yet. */
function formatContextTokens(tokens: number | undefined): string | undefined {
  if (tokens == null || !Number.isFinite(tokens) || tokens <= 0)
    return undefined;
  return `${(tokens / 1_000_000).toFixed(3)}Mt`;
}

/** Such as ", 150k tokens of context", if it is known. */
function contextSizeSuffix(tokens: number | undefined): string {
  if (!tokens) return "";
  return `, ${Math.max(1, Math.round(tokens / 1000))}k tokens of context`;
}

function isAgentFinished(agent: SubAgent): boolean {
  return (
    agent.status === "completed" ||
    agent.status === "error" ||
    agent.status === "interrupted"
  );
}

function getSubagentStatusEmoji(status: SubAgent["status"]): string {
  if (status === "interrupted") return "🤖⚠️";
  if (status === "error") return "🤖❌";
  if (status === "completed" || status === "idle") return "🤖✅";
  return "🤖🚀";
}

function transitionAgentStatus(
  agent: SubAgent,
  nextStatus: SubAgent["status"],
  nextAction: string,
): void {
  const rank: Record<SubAgent["status"], number> = {
    starting: 0,
    running: 1,
    idle: 2,
    completed: 2,
    error: 2,
    interrupted: 2,
  };

  if (rank[nextStatus] < rank[agent.status]) {
    return;
  }

  if (isAgentFinished(agent)) {
    return;
  }

  agent.status = nextStatus;
  agent.lastAction = nextAction;
  agent.lastStateChangeAt = Date.now();

  if (nextStatus === "idle") {
    agent.idleSequence = persistedState.nextIdleSequence++;
  } else if (
    nextStatus === "completed" ||
    nextStatus === "error" ||
    nextStatus === "interrupted"
  ) {
    agent.idleSequence = undefined;
  }

  if (
    nextStatus === "idle" ||
    nextStatus === "completed" ||
    nextStatus === "error" ||
    nextStatus === "interrupted"
  ) {
    // Closing an idle agent later does not make its work longer.
    agent.endTime ??= Date.now();
    agent.currentTool = undefined;
    clearPendingCheckin(agent);
  }
}

function clearPendingCheckin(agent: SubAgent): void {
  agent.pendingCheckin = false;
  agent.pendingCheckinRequestId = undefined;
}

function clearSubAgentTimeout(agent: SubAgent): void {
  if (agent.timeoutWarningHandle) {
    clearTimeout(agent.timeoutWarningHandle);
    agent.timeoutWarningHandle = undefined;
  }

  if (agent.timeoutHandle) {
    clearTimeout(agent.timeoutHandle);
    agent.timeoutHandle = undefined;
  }

  if (agent.timeoutEscalationHandle) {
    clearTimeout(agent.timeoutEscalationHandle);
    agent.timeoutEscalationHandle = undefined;
  }
}

function scheduleSubAgentTimeout(
  agent: SubAgent,
  timeoutSecondsOverride?: number,
): void {
  const timeoutSeconds = timeoutSecondsOverride ?? defaultTimeoutSeconds;
  if (!timeoutSeconds) return;

  agent.timeoutSeconds = timeoutSeconds;
  agent.timeoutAt = agent.startTime + timeoutSeconds * 1000;

  if (timeoutSeconds > TIMEOUT_WRAP_UP_WARNING_SECONDS) {
    const warningDelayMs =
      (timeoutSeconds - TIMEOUT_WRAP_UP_WARNING_SECONDS) * 1000;
    agent.timeoutWarningHandle = setTimeout(() => {
      agent.timeoutWarningHandle = undefined;

      if (
        agent.status === "idle" ||
        agent.status === "completed" ||
        agent.status === "error"
      ) {
        return;
      }

      const elapsedSeconds = Math.max(
        0,
        Math.floor((Date.now() - agent.startTime) / 1000),
      );
      steerSubAgent(
        agent.id,
        `You have been running for ${elapsedSeconds} seconds. You have ${TIMEOUT_WRAP_UP_WARNING_SECONDS} seconds to finish your task.`,
      );
    }, warningDelayMs);
  }

  agent.timeoutHandle = setTimeout(() => {
    agent.timeoutHandle = undefined;

    if (
      agent.status === "idle" ||
      agent.status === "completed" ||
      agent.status === "error"
    ) {
      return;
    }

    const timeoutText =
      `Time budget reached (${timeoutSeconds}s). ` +
      "Do not continue expanding scope. Submit what you completed and what remains through subagent_complete now.";
    const result = steerSubAgent(agent.id, timeoutText);
    if (result.ok) {
      agent.timeoutNotified = true;
      agent.lastAction = `⏰ timeout reached (${timeoutSeconds}s)`;

      agent.timeoutEscalationHandle = setTimeout(() => {
        agent.timeoutEscalationHandle = undefined;

        if (
          agent.status === "idle" ||
          agent.status === "completed" ||
          agent.status === "error"
        ) {
          return;
        }

        steerSubAgent(
          agent.id,
          "You are still running past the time budget. Stop now and call subagent_complete immediately with the best result available.",
        );

        dispatchCompletionMessage(
          `⚠️ Sub-agent ${agent.id} is still running after timeout finalize request. Consider checking status and using an aggressive steering message to instruct the agent to finish immediately. If the agent fails to respond, you may want to use subagent_kill to forcefully end it.`,
          {
            agentId: agent.id,
            timeoutSeconds: timeoutSeconds,
            timeoutStage: "escalation",
          },
        );
      }, timeoutEscalationDelayMs);
    }
  }, timeoutSeconds * 1000);
}

function clearSubAgentShutdown(agent: SubAgent): void {
  if (!agent.shutdownHandle) return;
  clearTimeout(agent.shutdownHandle);
  agent.shutdownHandle = undefined;
}

function cleanupForkSource(agent: SubAgent): void {
  const cleanup = agent.forkSourceCleanup;
  if (!cleanup) return;
  agent.forkSourceCleanup = undefined;
  cleanup();
}

function cleanupSeededBridgeState(agent: SubAgent): void {
  const cleanup = agent.bridgeStateFailureCleanup;
  if (!cleanup) return;
  agent.bridgeStateFailureCleanup = undefined;
  cleanup();
}

function recordActivity(agent: SubAgent, entry: string): void {
  const compact = entry.trim().slice(0, MAX_ACTIVITY_ENTRY_CHARS);
  if (!compact) return;

  agent.activity.push(compact);
  if (agent.activity.length > MAX_ACTIVITY_ENTRIES) {
    agent.activity.splice(0, agent.activity.length - MAX_ACTIVITY_ENTRIES);
  }
}

function requestProcessShutdown(agent: SubAgent): void {
  clearSubAgentTimeout(agent);
  cleanupForkSource(agent);
  if (agent.processExited || agent.shutdownHandle) return;

  try {
    if (agent.process.stdin && !agent.process.stdin.destroyed) {
      agent.process.stdin.end();
    }
  } catch {}

  agent.shutdownHandle = setTimeout(() => {
    agent.shutdownHandle = undefined;
    if (!agent.processExited) {
      agent.process.kill();
    }
  }, PROCESS_SHUTDOWN_GRACE_MS);
  agent.shutdownHandle.unref?.();
}

function getSubagentSessionsDir(): string {
  return join(getAgentDir(), "sessions", "subagents");
}

function getOpenAgentsFile(ctx: ExtensionContext): string | undefined {
  // Without a saved session, there is nothing to come back to.
  return ctx.sessionManager.getSessionFile()
    ? join(
        getSubagentSessionsDir(),
        `${ctx.sessionManager.getSessionId()}.open.json`,
      )
    : undefined;
}

function readOpenAgents(): AgentSetup[] {
  const file = persistedState.openAgentsFile;
  if (!file) return [];
  try {
    const saved: unknown = JSON.parse(readFileSync(file, "utf8"));
    return Array.isArray(saved)
      ? (saved as AgentSetup[]).filter(
          (setup) => /^\d+$/.test(setup?.id) && setup.session?.id,
        )
      : [];
  } catch {
    return [];
  }
}

function updateOpenAgents(id: string, setup?: AgentSetup): void {
  const file = persistedState.openAgentsFile;
  if (!file) return;
  const open = readOpenAgents().filter((saved) => saved.id !== id);
  if (setup) open.push(setup);
  try {
    if (open.length === 0) {
      rmSync(file, { force: true });
      return;
    }
    mkdirSync(dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(open), { mode: 0o600 });
    renameSync(temporary, file);
  } catch {
    // The agent still works. It only can't be continued after a restart.
  }
}

/** List the agents that were open when Pi quit, to be continued on request. */
function restoreOpenAgents(): void {
  for (const setup of readOpenAgents()) {
    const { session } = setup;
    if (!SessionManager.findById(session.cwd, session.id, session.dir)) {
      updateOpenAgents(setup.id);
      continue;
    }
    persistedState.nextAgentId = Math.max(
      persistedState.nextAgentId,
      Number(setup.id) + 1,
    );
    recentFleetAgents.set(setup.id, {
      id: setup.id,
      agentType: setup.agentType,
      model: setup.model,
      status: "interrupted",
      closeReason: "pi_quit",
      taskTitle: setup.taskTitle,
      task: setup.task,
      startTime: setup.startTime,
      lastAction: "stopped when Pi quit",
      activity: ["■ Stopped when Pi quit. Press s to continue it."],
      currentResponsePreview: "",
      session,
    });
  }
}

/** Stop all agents because Pi leaves the session, which still lists them. */
function stopAllAgents(action: string): void {
  for (const agent of Array.from(activeAgents.values())) {
    terminateSubAgentWithoutNotification(agent, action, "pi_quit");
  }
  activeAgents.clear();
  recentFleetAgents.clear();
  persistedState.pendingCompletions.length = 0;
}

function rememberAgentForFleet(agent: SubAgent): void {
  if (!isAgentFinished(agent)) return;

  recentFleetAgents.delete(agent.id);
  recentFleetAgents.set(agent.id, {
    ...toFleetAgentDetail(agent),
    activity: [...agent.activity],
    currentResponsePreview: "",
  });
  while (recentFleetAgents.size > MAX_RECENT_FLEET_AGENTS) {
    const oldestId = recentFleetAgents.keys().next().value;
    if (oldestId === undefined) break;
    recentFleetAgents.delete(oldestId);
  }
}

function removeAgentFromTracking(id: string): void {
  const agent = activeAgents.get(id);
  if (agent) rememberAgentForFleet(agent);
  activeAgents.delete(id);
  updateSubAgentStatus();
}

function terminateSubAgentWithoutNotification(
  agent: SubAgent,
  action: string,
  closeReason?: SubAgent["closeReason"],
): void {
  clearSubAgentTimeout(agent);
  clearSubAgentShutdown(agent);
  cleanupForkSource(agent);
  agent.closeReason = closeReason;
  // An idle agent has finished its work, so nothing is interrupted.
  transitionAgentStatus(
    agent,
    agent.status === "idle" ? "completed" : "interrupted",
    action,
  );
  agent.completionNotified = true;
  agent.process.kill();
  if (closeReason !== "pi_quit") updateOpenAgents(agent.id);
  removeAgentFromTracking(agent.id);
}

function getIdleOrderKey(agent: SubAgent): number {
  return (
    agent.idleSequence ??
    agent.lastStateChangeAt ??
    agent.endTime ??
    agent.startTime
  );
}

function closeIdleSubAgent(agent: SubAgent): void {
  recordActivity(agent, "🚪 Closed because of the idle limit");
  terminateSubAgentWithoutNotification(
    agent,
    "closed (idle limit)",
    "idle_limit",
  );
}

function enforceIdleSubagentLimit(justFinishedId?: string): void {
  const idleAgents = Array.from(activeAgents.values()).filter(
    (agent) => agent.status === "idle",
  );
  if (idleAgents.length <= maxIdleSubagents) return;

  const excess = idleAgents.length - maxIdleSubagents;
  const closable = idleAgents
    .filter(
      (agent) =>
        agent.completionNotified !== false &&
        agent.completionDelivered !== false,
    )
    .filter((agent) => maxIdleSubagents === 0 || agent.id !== justFinishedId)
    .sort(
      (left, right) =>
        getIdleOrderKey(left) - getIdleOrderKey(right) ||
        left.id.localeCompare(right.id),
    );

  let closed = 0;
  for (const agent of closable) {
    if (closed >= excess) break;
    closeIdleSubAgent(agent);
    closed++;
  }
  if (closed > 0) updateSubAgentStatus();
}

function getFailureMessage(agent: SubAgent): string {
  if (agent.failureReason === "incomplete_result") {
    return "The sub-agent response was truncated before completion.";
  }
  if (agent.failureReason === "assistant_error") {
    return agent.lastAssistantError || "The sub-agent failed while responding.";
  }
  if (agent.failureReason === "process_error") {
    return `The sub-agent process exited unexpectedly${agent.exitCode === undefined ? "." : ` with code ${agent.exitCode}.`}`;
  }
  return "The sub-agent did not return a usable result.";
}

function shouldSuggestNarrowerTask(agent: SubAgent): boolean {
  return (
    agent.failureReason === "missing_result" ||
    agent.failureReason === "incomplete_result" ||
    agent.failureReason === "assistant_error"
  );
}

function notifyAgentCompletion(
  agent: SubAgent,
  options?: { triggerTurn?: boolean },
) {
  if (agent.completionNotified) return;
  if (!isAgentFinished(agent) && agent.status !== "idle") return;

  const isIdle = agent.status === "idle";
  const durationSec = Math.max(
    0,
    Math.round(((agent.endTime || Date.now()) - agent.startTime) / 1000),
  );
  const statusEmoji = getSubagentStatusEmoji(agent.status);
  const statusText =
    agent.status === "completed" || isIdle
      ? "completed"
      : agent.status === "interrupted"
        ? "was interrupted"
        : "errored";
  const exitText =
    agent.exitCode !== undefined ? ` | exit=${agent.exitCode}` : "";
  const resultText = agent.completionResult?.trim();
  const partialResult = agent.partialResult?.trim();
  const resultBlock = resultText
    ? `\n\n${resultText}`
    : partialResult
      ? `\n\n${partialResult}`
      : "";
  const failureBlock =
    agent.status === "error"
      ? `\nreason: ${getFailureMessage(agent)}` +
        (shouldSuggestNarrowerTask(agent)
          ? "\nSuggestion: If retrying, use a simpler or more narrowly scoped task."
          : "")
      : "";
  const reusableNudge =
    isIdle && agent.reusable && maxIdleSubagents > 0
      ? `\n\nAgent ${agent.id} is idle and reusable. Only the ${maxIdleSubagents} most recent idle agents are kept. Continue it with subagent_continue(${agent.id}, task) only for a direct follow-up to this work; spawn a new sub-agent for new tasks.`
      : "";

  const delivered = dispatchCompletionMessage(
    `${statusEmoji} Sub-agent ${agent.id} ${statusText} in ${durationSec}s${contextSizeSuffix(agent.contextTokens)}` +
      ` | [${agent.agentType || "unknown"}] ${agent.taskTitle}${exitText}` +
      failureBlock +
      resultBlock +
      reusableNudge,
    {
      agentId: agent.id,
      status: agent.status,
      taskTitle: agent.taskTitle,
      agentType: agent.agentType,
      model: agent.model,
      thinkingLevel: agent.thinkingLevel,
      reusable: !!agent.reusable,
      durationSec,
      contextTokens: agent.contextTokens,
      exitCode: agent.exitCode,
      timedOut: !!agent.timeoutNotified,
      timeoutSeconds: agent.timeoutSeconds,
      result: resultText,
      partialResult,
      failureReason: agent.failureReason,
      finalReportText: resultText || partialResult || "",
    },
    options,
  );
  agent.completionNotified = true;
  if (isIdle) {
    agent.completionDelivered = delivered;
    clearSubAgentTimeout(agent);
    cleanupForkSource(agent);
    agent.timeoutAt = undefined;
    enforceIdleSubagentLimit(agent.id);
    updateSubAgentStatus();
    return;
  }
  // A process that died, for example along with Pi, can be continued later.
  if (
    !agent.processExited ||
    (agent.status === "completed" && !agent.reusable)
  ) {
    updateOpenAgents(agent.id);
  }
  requestProcessShutdown(agent);
  removeAgentFromTracking(agent.id);
}

function notifyAgentCheckin(agent: SubAgent, report: string): void {
  dispatchCompletionMessage(
    `🤖📣 Sub-agent ${agent.id} check-in${contextSizeSuffix(agent.contextTokens)} | [${agent.agentType || "unknown"}] ${agent.taskTitle}\n\n${report}`,
    {
      kind: "checkin",
      agentId: agent.id,
      agentType: agent.agentType,
      taskTitle: agent.taskTitle,
      contextTokens: agent.contextTokens,
    },
  );
}

function settleSubAgent(agent: SubAgent, completionAction: string): void {
  if (isAgentFinished(agent) || agent.status === "idle") return;

  const successStatus =
    agent.reusable && !agent.processExited ? "idle" : "completed";
  const toolResult = agent.completionResult?.trim();
  if (toolResult) {
    agent.completionResult = toolResult;
    transitionAgentStatus(agent, successStatus, completionAction);
    notifyAgentCompletion(agent);
    return;
  }

  const fallbackResult = agent.lastAssistantText?.trim();
  const stopReason = agent.lastAssistantStopReason;
  if (fallbackResult && (!stopReason || stopReason === "stop")) {
    agent.completionResult = fallbackResult;
    transitionAgentStatus(
      agent,
      successStatus,
      `${completionAction} (text fallback)`,
    );
    notifyAgentCompletion(agent);
    return;
  }

  if (fallbackResult) {
    agent.partialResult = fallbackResult;
  }

  if (stopReason === "length") {
    agent.failureReason = "incomplete_result";
  } else if (stopReason === "error" || stopReason === "aborted") {
    agent.failureReason = "assistant_error";
  } else {
    agent.failureReason = "missing_result";
  }

  transitionAgentStatus(agent, "error", getFailureMessage(agent));
  notifyAgentCompletion(agent);
}

function extractAssistantMessageText(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const candidate = message as Record<string, unknown>;
  if (candidate.role !== "assistant" || !Array.isArray(candidate.content)) {
    return "";
  }

  return candidate.content
    .filter(
      (item): item is { type: string; text: string } =>
        !!item &&
        typeof item === "object" &&
        (item as Record<string, unknown>).type === "text" &&
        typeof (item as Record<string, unknown>).text === "string",
    )
    .map((item) => item.text)
    .join("")
    .trim();
}

/** Pi's own cache miss notice uses the same minimum. */
const CACHE_MISS_NOTICE_TOKENS = 20_000;

function toCacheBaseline(message: unknown): CacheBaseline | undefined {
  if (!isRecord(message) || !isRecord(message.usage)) return undefined;
  const count = (value: unknown) => (typeof value === "number" ? value : 0);
  const { usage } = message;
  const cached = count(usage.cacheRead) + count(usage.cacheWrite);
  const promptTokens = count(usage.input) + cached;
  if (promptTokens <= 0) return undefined;
  return {
    promptTokens,
    timestamp: count(message.timestamp) || Date.now(),
    reportsCache: cached > 0,
  };
}

/** Pi shows cache misses only in interactive sessions, so report the sub-agent's here. */
function reportCacheMiss(
  agent: SubAgent,
  message: Record<string, unknown>,
): void {
  const previous = agent.cacheBaseline;
  const current = toCacheBaseline(message);
  if (!current) return;
  current.reportsCache ||= previous?.reportsCache ?? false;
  agent.cacheBaseline = current;
  if (!previous || !current.reportsCache) return;

  const { cacheRead } = message.usage as { cacheRead?: number };
  const missed =
    Math.min(previous.promptTokens, current.promptTokens) - (cacheRead ?? 0);
  if (missed < CACHE_MISS_NOTICE_TOKENS) return;

  const idleMinutes = Math.round(
    (current.timestamp - previous.timestamp) / 60_000,
  );
  const text =
    `Sub-agent ${agent.id} (${agent.agentType || "unknown"}) cache miss` +
    `${idleMinutes >= 5 ? ` after ${idleMinutes}m idle` : ""}: ` +
    `${Math.round(missed / 1000)}k tokens re-billed`;
  recordActivity(agent, `⚠️ ${text}`);

  const { notices } = readJsonFile(join(getAgentDir(), "settings.json"));
  if (!isRecord(notices) || notices.cacheMisses !== true) return;
  try {
    currentCtx?.ui.notify(text, "warning");
  } catch (error) {
    if (!isStaleContextError(error)) throw error;
  }
}

function handleSubAgentEvent(
  agent: SubAgent,
  event: Record<string, any>,
): void {
  agent.receivedEvent = true;
  agent.bridgeStateFailureCleanup = undefined;
  agent.lastActivity = Date.now();

  if (event.type === "compaction_end") {
    // Compaction replaces the prompt, so the next request is new content.
    agent.cacheBaseline = undefined;
    // The size is unknown until the next response.
    if (event.result) agent.contextTokens = undefined;
    return;
  }

  if (event.type === "entry_appended" && event.entry?.type === "context_edit") {
    agent.contextTokens = undefined;
    return;
  }

  if (
    event.type === "extension_ui_request" &&
    event.method === "setStatus" &&
    event.statusKey === SUBAGENT_STATUS_KEY
  ) {
    agent.hasRunningNestedAgents = !!event.statusText;
    return;
  }

  if (event.type === "agent_start") {
    agent.waitingForNestedAgents = false;
    transitionAgentStatus(agent, "running", "started");
    return;
  }

  if (event.type === "message_start" && event.message?.role === "assistant") {
    agent.currentResponsePreview = "";
    return;
  }

  if (event.type === "message_update" && event.assistantMessageEvent) {
    const delta = event.assistantMessageEvent;
    if (delta.type === "text_delta") {
      const deltaText = typeof delta.delta === "string" ? delta.delta : "";
      updateProgressFromTextDelta(agent, deltaText);
      agent.currentResponsePreview =
        `${agent.currentResponsePreview}${deltaText}`.slice(
          -MAX_RESPONSE_PREVIEW_CHARS,
        );
      if (!agent.currentTool && agent.progressPercent === undefined) {
        agent.lastAction = "💬 responding";
      }
    }
    return;
  }

  if (event.type === "message_end" && event.message?.role === "assistant") {
    const text = extractAssistantMessageText(event.message);
    agent.lastAssistantText = text || undefined;
    agent.lastAssistantStopReason =
      typeof event.message.stopReason === "string"
        ? event.message.stopReason
        : undefined;
    agent.lastAssistantError =
      typeof event.message.errorMessage === "string"
        ? event.message.errorMessage.trim()
        : undefined;
    if (text) recordActivity(agent, `💬 ${text}`);
    const usage = (event.message as { usage?: unknown }).usage;
    if (usage && typeof usage === "object") {
      const tokens = calculateContextTokens(usage as never);
      if (tokens > 0) agent.contextTokens = tokens;
      reportCacheMiss(agent, event.message);
    }
    agent.currentResponsePreview = "";
    return;
  }

  if (event.type === "tool_execution_start") {
    const toolName =
      typeof event.toolName === "string" ? event.toolName : "unknown";
    agent.currentTool = `${toolName}(${JSON.stringify(event.args).slice(0, 50)}...)`;
    agent.lastAction = `🔧 ${toolName}`;

    if (toolName === "subagent_complete") {
      const result =
        event.args && typeof event.args.result === "string"
          ? event.args.result.trim()
          : "";
      agent.pendingCompletionResult = result || undefined;
      agent.pendingCompletionToolCallId =
        typeof event.toolCallId === "string" ? event.toolCallId : undefined;
      recordActivity(agent, "🏁 Completion requested");
    } else {
      recordActivity(
        agent,
        `🔧 ${toolName}: ${JSON.stringify(event.args).slice(0, 100)}`,
      );
    }
    return;
  }

  if (event.type === "tool_execution_end") {
    const toolName =
      typeof event.toolName === "string" ? event.toolName : undefined;
    agent.currentTool = undefined;

    if (toolName === "subagent_complete") {
      const toolCallId =
        typeof event.toolCallId === "string" ? event.toolCallId : undefined;
      const matchesPendingCall =
        !agent.pendingCompletionToolCallId ||
        !toolCallId ||
        agent.pendingCompletionToolCallId === toolCallId;

      if (matchesPendingCall && event.isError !== true) {
        if (agent.completionResult && agent.pendingCheckin) {
          agent.lastAction = "✅ completion already submitted";
          recordActivity(agent, "🏁 Repeat completion ignored");
        } else {
          agent.completionResult = agent.pendingCompletionResult;
          agent.lastAction = "✅ completion accepted";
          recordActivity(agent, "🏁 Completion accepted");
        }
      } else {
        agent.lastAction = "❌ completion rejected";
        recordActivity(agent, "❌ Completion rejected; retry required");
      }

      if (matchesPendingCall) {
        agent.pendingCompletionResult = undefined;
        agent.pendingCompletionToolCallId = undefined;
      }
      return;
    }

    if (toolName === "subagent_report") {
      const report =
        isRecord(event.result) &&
        isRecord(event.result.details) &&
        typeof event.result.details.result === "string"
          ? event.result.details.result.trim()
          : "";

      if (!agent.pendingCheckin || agent.completionResult) {
        agent.lastAction = "📣 unprompted report ignored";
        recordActivity(agent, "📣 Unprompted report ignored");
        return;
      }
      if (event.isError === true || !report) {
        agent.lastAction = "❌ check-in report rejected";
        recordActivity(agent, "❌ Check-in report rejected; retry required");
        return;
      }

      clearPendingCheckin(agent);
      agent.lastAction = "📣 check-in reported";
      recordActivity(agent, `📣 Check-in: ${report}`);
      notifyAgentCheckin(agent, report);
      return;
    }

    agent.lastAction = toolName ? `✅ ${toolName}` : "tool finished";
    return;
  }

  if (event.type === "agent_end") {
    agent.currentTool = undefined;
    agent.lastAction = event.willRetry
      ? "automatic retry pending"
      : "finishing";
    return;
  }

  if (event.type === "agent_settled") {
    // The completion of its own agent starts the child's next turn, so this
    // response is not the result yet. Past the time budget it is.
    if (
      agent.hasRunningNestedAgents &&
      !agent.completionResult &&
      !agent.timeoutNotified &&
      agent.lastAssistantStopReason === "stop"
    ) {
      agent.waitingForNestedAgents = true;
      agent.lastAction = "waiting for its own sub-agents";
      return;
    }
    settleSubAgent(agent, "finished");
    return;
  }

  if (event.type === "auto_retry_start") {
    agent.lastAction = `retrying (${event.attempt ?? "?"}/${event.maxAttempts ?? "?"})`;
    recordActivity(agent, `↻ ${agent.lastAction}`);
    return;
  }

  if (event.type === "response") {
    const command =
      typeof event.command === "string" ? event.command : "unknown";
    recordActivity(
      agent,
      `${event.success === true ? "✅" : "❌"} RPC response (${command})${event.success === true ? "" : " failed"}`,
    );
    if (
      event.success === false &&
      (command === "steer" || command === "prompt") &&
      typeof event.id === "string" &&
      agent.pendingCheckinRequestId === event.id
    ) {
      clearPendingCheckin(agent);
      agent.lastAction = "❌ check-in request failed";
      recordActivity(agent, "❌ Check-in request failed");
    }
  }
}

function assistantMessageHasToolCalls(message: unknown): boolean {
  if (!isRecord(message) || message.role !== "assistant") return false;
  return (
    Array.isArray(message.content) &&
    message.content.some(
      (block) => isRecord(block) && block.type === "toolCall",
    )
  );
}

/**
 * The system prompt of the last finished run, set only while the session is idle.
 * Pi drops prompt text that extensions add per run as soon as the run ends, so
 * `getSystemPrompt()` then no longer returns what the provider cached.
 */
let lastRunPrompt:
  | { sessionId: string; model: string; systemPrompt: string }
  | undefined;

function getForkSystemPrompt(ctx: ExtensionContext): string {
  // A model switch changes the prompt, and the parent's cache no longer applies.
  return lastRunPrompt &&
    lastRunPrompt.sessionId === ctx.sessionManager.getSessionId() &&
    lastRunPrompt.model === getCurrentModelReference(ctx)
    ? lastRunPrompt.systemPrompt
    : ctx.getSystemPrompt();
}

type PreparedForkSource = {
  path: string;
  parentSessionId: string;
  systemPromptFile?: string;
  cacheBaseline?: CacheBaseline;
  cleanup: () => void;
};

function removeTempDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {}
}

function writeForkSystemPrompt(
  ctx: ExtensionContext,
  dir: string,
): string | undefined {
  if (typeof ctx.getSystemPrompt !== "function") return undefined;
  try {
    const systemPrompt = getForkSystemPrompt(ctx);
    if (typeof systemPrompt !== "string" || !systemPrompt) return undefined;
    const file = join(dir, "system-prompt.txt");
    writeFileSync(file, systemPrompt, { mode: 0o600 });
    return file;
  } catch {
    return undefined;
  }
}

function prepareCurrentSessionForkSource(
  ctx: ExtensionContext,
  preserveSystemPrompt = false,
): PreparedForkSource {
  if (!ctx.sessionManager.getSessionFile()) {
    throw new Error(
      "Cannot fork the current session because it is not persisted to disk. " +
        "Start Pi without --no-session and send at least one message first.",
    );
  }

  const leaf = ctx.sessionManager.getLeafEntry();
  if (!leaf) {
    throw new Error(
      "Cannot fork the current session because it has no entries.",
    );
  }

  const leafId =
    leaf.type === "message" && assistantMessageHasToolCalls(leaf.message)
      ? leaf.parentId
      : leaf.id;
  if (!leafId) {
    throw new Error(
      "Cannot fork the current session because it has no completed history yet.",
    );
  }

  const entries = ctx.sessionManager.getBranch(leafId);
  const header = ctx.sessionManager.getHeader();
  if (!header || entries.length === 0) {
    throw new Error(
      "Cannot fork the current session because no persisted history is available.",
    );
  }

  const parentSessionId = ctx.sessionManager.getSessionId();
  const tempDir = mkdtempSync(join(tmpdir(), "pi-subagent-fork-"));
  try {
    const path = join(tempDir, "source.jsonl");
    const lines = [header, ...entries]
      .map((entry) => JSON.stringify(entry))
      .join("\n");
    writeFileSync(path, `${lines}\n`, { mode: 0o600 });

    const systemPromptFile = preserveSystemPrompt
      ? writeForkSystemPrompt(ctx, tempDir)
      : undefined;
    const cleanup = () => removeTempDir(tempDir);
    let cacheBaseline: CacheBaseline | undefined;
    for (const entry of entries) {
      if (entry.type === "compaction") cacheBaseline = undefined;
      else if (entry.type === "message" && entry.message.role === "assistant") {
        cacheBaseline = toCacheBaseline(entry.message) ?? cacheBaseline;
      }
    }
    return {
      path,
      parentSessionId,
      systemPromptFile,
      cacheBaseline,
      cleanup,
    };
  } catch (error) {
    removeTempDir(tempDir);
    throw error;
  }
}

type PreparedProfileFork = {
  fork?: string;
  forkCurrent: boolean;
  parentSessionId?: string;
  systemPromptFile?: string;
  cacheBaseline?: CacheBaseline;
  cleanup?: () => void;
};

function prepareProfileFork(
  profile: SubagentProfile,
  ctx: ExtensionContext,
  forkCurrent = false,
  forkSameModel = false,
): PreparedProfileFork {
  if (forkCurrent) {
    const prepared = prepareCurrentSessionForkSource(
      ctx,
      forkSameModel && isClaudeBridgeModel(profile.model),
    );
    return {
      fork: prepared.path,
      forkCurrent: true,
      parentSessionId: prepared.parentSessionId,
      systemPromptFile: prepared.systemPromptFile,
      ...(forkSameModel ? { cacheBaseline: prepared.cacheBaseline } : {}),
      cleanup: prepared.cleanup,
    };
  }
  if (profile.fork?.trim()) {
    return { fork: profile.fork.trim(), forkCurrent: false };
  }
  return { forkCurrent: false };
}

/** String-`fork` types are always one-shot, and so is everything when no idle agents are kept. */
function isReusableType(profile: SubagentProfile): boolean {
  return !profile.fork && profile.reusable !== false && maxIdleSubagents > 0;
}

function resolveSpawnReusable(
  profile: SubagentProfile,
  requested?: boolean,
): boolean {
  return isReusableType(profile) && requested !== false;
}

/** Without `subagent_complete`, a fork delivers by its final response. */
function completesByFinalResponse(forkCurrent: boolean): boolean {
  return forkCurrent && !isTruthyEnv(process.env.PI_SUBAGENT_CHILD);
}

function spawnSubAgent(
  task: string,
  model: string,
  agentType: string,
  thinkingLevel: ThinkingLevel,
  extraContext?: string,
  timeoutSecondsOverride?: number,
  fork?: string,
  cwd = process.cwd(),
  isDefaultSubagent = false,
  showDefaultSubagentFooter = false,
  forkCleanup?: () => void,
  forkCurrent = false,
  forkSameModel = false,
  forkParentSessionId?: string,
  reusable = false,
  tools?: string[],
  excludeTools?: string[],
  forkSystemPromptFile?: string,
  title?: unknown,
  extraArgs?: string[],
): SubAgent {
  const id = String(persistedState.nextAgentId++);
  // Configured session-ID/path forks stay one-shot; current-session forks may
  // stay alive, which keeps their session and cached prompt prefix intact.
  const agentReusable = reusable && (forkCurrent || !fork);
  const completesByResponse = completesByFinalResponse(forkCurrent);
  const preservesForkIdentity = forkCurrent && forkSameModel;
  const seededBridgeState =
    preservesForkIdentity && forkParentSessionId && isClaudeBridgeModel(model)
      ? seedClaudeBridgeForkState(forkParentSessionId)
      : undefined;

  const taskTitle = getAgentTitle(task, title);
  const sessionId = seededBridgeState?.childSessionId ?? randomUUID();
  // A separate folder keeps sub-agents out of `pi -c` and `/resume`, and
  // `pi --fork` still finds them. With a configured fork, the option would also
  // change where Pi looks for the source.
  const sessionDir =
    fork && !forkCurrent ? undefined : getSubagentSessionsDir();
  return startSubAgent(
    {
      id,
      task,
      taskTitle,
      agentType,
      model,
      thinkingLevel,
      extraContext,
      reusable: agentReusable,
      tools,
      excludeTools,
      extraArgs,
      session: { id: sessionId, dir: sessionDir, cwd },
      startTime: Date.now(),
      isDefaultSubagent,
      showDefaultSubagentFooter,
      forkCurrent,
      forkParentSessionId: preservesForkIdentity
        ? forkParentSessionId
        : undefined,
    },
    {
      prompt: completesByResponse
        ? formatForkSubagentPrompt(task, extraContext, allowNestedSubagents)
        : formatSubagentPrompt(task, extraContext),
      timeoutSeconds: timeoutSecondsOverride,
      fork,
      forkSystemPromptFile,
      cleanup: forkCleanup,
      cleanupBridgeState: seededBridgeState?.cleanup,
    },
  );
}

type StartOptions = {
  prompt: string;
  timeoutSeconds?: number;
  fork?: string;
  forkSystemPromptFile?: string;
  cleanup?: () => void;
  cleanupBridgeState?: () => void;
};

/** Start a new agent's process, or restart one saved earlier. */
function startSubAgent(setup: AgentSetup, options: StartOptions): SubAgent {
  const { id, model, tools, excludeTools, forkCurrent, forkParentSessionId } =
    setup;
  const args = buildSubAgentArgs(
    model,
    setup.thinkingLevel,
    options.fork,
    tools,
    excludeTools,
    setup.session.id,
    setup.session.dir,
    setup.taskTitle,
    setup.extraArgs,
  );

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
  };
  if (setup.reusable) {
    childEnv.PI_SUBAGENT_KEEP_ALIVE = "1";
  } else {
    delete childEnv.PI_SUBAGENT_KEEP_ALIVE;
  }
  if (forkCurrent) {
    // Preserve the parent's child/recursion flags so the forked child registers
    // exactly the same extension tools and keeps the cached prompt prefix.
    childEnv.PI_SUBAGENT_FORK_CHILD = "1";
    if (allowNestedSubagents) {
      childEnv.PI_SUBAGENT_FORK_MAY_NEST = "1";
    } else {
      delete childEnv.PI_SUBAGENT_FORK_MAY_NEST;
    }
    if (forkParentSessionId) {
      // A same-model fork already sends its parent's ID, so its own forks do too.
      childEnv.PI_SUBAGENT_FORK_PARENT_SESSION_ID =
        process.env.PI_SUBAGENT_FORK_PARENT_SESSION_ID || forkParentSessionId;
    } else {
      delete childEnv.PI_SUBAGENT_FORK_PARENT_SESSION_ID;
    }
    if (forkParentSessionId && options.forkSystemPromptFile) {
      childEnv.PI_SUBAGENT_FORK_SYSTEM_PROMPT_FILE =
        options.forkSystemPromptFile;
    } else {
      delete childEnv.PI_SUBAGENT_FORK_SYSTEM_PROMPT_FILE;
    }
  } else {
    delete childEnv.PI_SUBAGENT_FORK_CHILD;
    delete childEnv.PI_SUBAGENT_FORK_MAY_NEST;
    delete childEnv.PI_SUBAGENT_FORK_PARENT_SESSION_ID;
    delete childEnv.PI_SUBAGENT_FORK_SYSTEM_PROMPT_FILE;
    childEnv.PI_SUBAGENT_CHILD = "1";
    if (!allowNestedSubagents) {
      childEnv.PI_SUBAGENT_DISABLE_RECURSION = "1";
    }
  }

  let proc: ChildProcess;
  try {
    proc = spawnProcess("pi", args, {
      cwd: setup.session.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      detached: false,
      env: childEnv,
    });
  } catch (error) {
    options.cleanupBridgeState?.();
    options.cleanup?.();
    throw error;
  }

  const agent: SubAgent = {
    id,
    setup,
    process: proc,
    task: setup.task,
    taskTitle: setup.taskTitle,
    session: setup.session,
    agentType: setup.agentType,
    model,
    thinkingLevel: setup.thinkingLevel,
    extraContext: setup.extraContext,
    isDefaultSubagent: setup.isDefaultSubagent,
    showDefaultSubagentFooter: setup.showDefaultSubagentFooter,
    status: "starting",
    activity: [],
    currentResponsePreview: "",
    startTime: setup.startTime,
    lastAction: "starting",
    lastActivity: Date.now(),
    receivedEvent: false,
    reusable: setup.reusable,
    forkSourceCleanup: options.cleanup,
    bridgeStateFailureCleanup: options.cleanupBridgeState,
    completesByResponse: completesByFinalResponse(forkCurrent),
    forkMayNest: forkCurrent && allowNestedSubagents,
    checkinSupported:
      !forkCurrent &&
      isToolAvailable("subagent_report", tools, excludeTools) &&
      isToolAvailable("subagent_complete", tools, excludeTools),
  };

  proc.on("error", (error) => {
    console.error(`Failed to spawn sub-agent ${id}:`, error);
    cleanupSeededBridgeState(agent);
    cleanupForkSource(agent);
    agent.failureReason = "process_error";
    agent.lastAssistantError = error.message;
    transitionAgentStatus(agent, "error", error.message);
    notifyAgentCompletion(agent);
  });

  // Handle stdout (JSON events)
  let buffer = "";
  proc.stdout?.on("data", (data: Buffer) => {
    buffer += data.toString();
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";

    for (const line of lines) {
      if (!line.trim()) continue;

      try {
        handleSubAgentEvent(agent, JSON.parse(line));
      } catch {
        recordActivity(agent, `📄 Unparseable RPC output: ${line}`);
      }
    }

    updateSubAgentStatus();
  });

  // Handle stderr
  proc.stderr?.on("data", (data: Buffer) => {
    const stderrText = data
      .toString()
      .replace(NEW_SESSION_ID_WARNING, "")
      .trim();
    if (stderrText) {
      recordActivity(agent, `stderr: ${stderrText}`);
      agent.lastAction = `stderr: ${stderrText.slice(0, 60)}`;
    }
    agent.lastActivity = Date.now();
  });

  proc.on("exit", (code, signal) => {
    clearSubAgentTimeout(agent);
    clearSubAgentShutdown(agent);
    if (code !== 0 || signal !== null) {
      cleanupSeededBridgeState(agent);
    }
    cleanupForkSource(agent);
    agent.processExited = true;
    agent.exitCode = code ?? undefined;

    if (agent.status === "idle") {
      transitionAgentStatus(
        agent,
        "completed",
        `process exited while idle${signal ? ` from ${signal}` : code !== undefined ? ` with code ${code}` : ""}`,
      );
      agent.completionNotified = true;
      removeAgentFromTracking(agent.id);
      updateSubAgentStatus();
      return;
    }

    if (!isAgentFinished(agent)) {
      if (
        agent.completionResult ||
        agent.lastAssistantText ||
        (code === 0 && !signal)
      ) {
        settleSubAgent(agent, "process exited");
      }

      if (!isAgentFinished(agent)) {
        agent.failureReason = "process_error";
        transitionAgentStatus(
          agent,
          "error",
          `process exited${signal ? ` from ${signal}` : ` with code ${code ?? "unknown"}`}`,
        );
        notifyAgentCompletion(agent);
      }
    } else {
      notifyAgentCompletion(agent);
    }

    updateSubAgentStatus();
  });

  // Send the initial prompt
  proc.stdin?.write(
    JSON.stringify({ type: "prompt", message: options.prompt }) + "\n",
  );

  activeAgents.set(id, agent);
  updateOpenAgents(id, setup);
  scheduleSubAgentTimeout(agent, options.timeoutSeconds);

  updateSubAgentStatus();
  return agent;
}

function getActiveAgentCount(): number {
  return Array.from(activeAgents.values()).filter(
    (agent) => agent.status === "starting" || agent.status === "running",
  ).length;
}

function getStatusText(): string {
  const activeCount = getActiveAgentCount();
  const countText = maxActiveSubagents
    ? `${activeCount}/${maxActiveSubagents}`
    : `${activeCount}`;
  return `Active subagents: ${countText} 🤖 `;
}

function getSpawnLimitErrorMessage(attemptedCount = 1): string | null {
  if (!maxActiveSubagents) return null;

  const activeCount = getActiveAgentCount();
  if (activeCount + attemptedCount <= maxActiveSubagents) return null;

  const remainingSlots = Math.max(0, maxActiveSubagents - activeCount);
  return (
    `Too many active sub-agents (${activeCount}/${maxActiveSubagents}). ` +
    `Requested ${attemptedCount}, available slots: ${remainingSlots}. ` +
    "Wait for some sub-agents to finish and try again."
  );
}

function updateProgressFromTextDelta(agent: SubAgent, deltaText: string): void {
  if (!deltaText) return;

  const combined = `${agent.progressBuffer || ""}${deltaText}`.slice(-240);
  agent.progressBuffer = combined;

  const progressMatches = [
    ...combined.matchAll(/\b(\d{1,3})\s*(?:%|percent)\b/gi),
  ];
  const lastMatch = progressMatches[progressMatches.length - 1];
  if (!lastMatch) return;

  const parsed = Number.parseInt(lastMatch[1], 10);
  if (!Number.isFinite(parsed)) return;

  const normalized = Math.max(0, Math.min(100, parsed));
  agent.progressPercent = normalized;
  agent.lastAction = `progress ${normalized}%`;
}

function getBlockedReason(agent: SubAgent, now = Date.now()): string | null {
  if (agent.status !== "running") return null;
  if (now - agent.lastActivity < STALE_RUNNING_MS) return null;
  return "no_recent_activity";
}

function buildAgentStatusSnapshot(agent: SubAgent) {
  const now = Date.now();
  const durationSec = agent.endTime
    ? Math.floor((agent.endTime - agent.startTime) / 1000)
    : Math.floor((now - agent.startTime) / 1000);
  const blockedReason = getBlockedReason(agent, now);

  return {
    id: agent.id,
    status: agent.status,
    closeReason: agent.closeReason,
    thinkingLevel: agent.thinkingLevel,
    task: agent.task,
    taskTitle: agent.taskTitle,
    agentType: agent.agentType || "(unknown)",
    model: agent.model || "(unknown)",
    reusable: !!agent.reusable,
    durationSec,
    currentTool: agent.currentTool,
    lastAction: agent.lastAction,
    progressPercent: agent.progressPercent,
    lastMeaningfulEvent: agent.lastAction || "(none)",
    lastActivityMsAgo: Math.max(0, now - agent.lastActivity),
    blockedReason,
    etaConfidence: agent.status === "running" ? "low" : "high",
    receivedEvent: agent.receivedEvent,
    exitCode: agent.exitCode,
    timeoutSeconds: agent.timeoutSeconds,
    timeoutAt: agent.timeoutAt,
    timeoutNotified: agent.timeoutNotified,
    contextTokens: agent.contextTokens,
    contextTokensDisplay: formatContextTokens(agent.contextTokens),
  };
}

function buildCompactAgentStatusSnapshot(agent: SubAgent) {
  const snapshot = buildAgentStatusSnapshot(agent);
  return {
    id: snapshot.id,
    status: snapshot.status,
    agentType: snapshot.agentType,
    reusable: snapshot.reusable,
    taskTitle: snapshot.taskTitle,
    durationSec: snapshot.durationSec,
    progressPercent: snapshot.progressPercent,
    blockedReason: snapshot.blockedReason,
    lastMeaningfulEvent: snapshot.lastMeaningfulEvent,
    etaConfidence: snapshot.etaConfidence,
    contextTokens: snapshot.contextTokens,
    contextTokensDisplay: snapshot.contextTokensDisplay,
    thinkingLevel: snapshot.thinkingLevel,
  };
}

function buildStatusSummary() {
  const agents = Array.from(activeAgents.values());
  const activeCount = agents.filter(
    (agent) => agent.status === "starting" || agent.status === "running",
  ).length;
  const completedCount = agents.filter(
    (agent) => agent.status === "completed",
  ).length;
  const idleCount = agents.filter((agent) => agent.status === "idle").length;
  const errorCount = agents.filter((agent) => agent.status === "error").length;
  const blockedCount = agents.filter(
    (agent) => !!getBlockedReason(agent),
  ).length;

  return {
    activeCount,
    queuedCount: 0,
    idleCount,
    completedCount,
    errorCount,
    blockedCount,
    maxActiveSubagents: maxActiveSubagents ?? null,
    remainingSlots: maxActiveSubagents
      ? Math.max(0, maxActiveSubagents - activeCount)
      : null,
    defaultTimeoutSeconds: defaultTimeoutSeconds ?? null,
    totalKnownAgents: activeAgents.size,
  };
}

function isStaleContextError(
  error: unknown,
  seen: Set<unknown> = new Set(),
): boolean {
  if (!(error instanceof Error) || seen.has(error)) return false;
  seen.add(error);
  if (
    error.message.includes("ctx is stale after session replacement or reload")
  ) {
    return true;
  }
  const cause = (error as { cause?: unknown }).cause;
  return cause !== undefined && isStaleContextError(cause, seen);
}

function syncSubAgentStatus() {
  const ctx = currentCtx;
  if (!ctx) return;

  const status = getActiveAgentCount() === 0 ? undefined : getStatusText();
  try {
    ctx.ui.setStatus(SUBAGENT_STATUS_KEY, status);
  } catch (error) {
    if (currentCtx === ctx && isStaleContextError(error)) {
      currentCtx = null;
      return;
    }
    throw error;
  }
}

function updateSubAgentStatus() {
  persistedState.updateSubAgentStatus?.();
}

function dispatchCompletionMessage(
  content: string,
  details?: Record<string, unknown>,
  options?: CompletionOptions,
): boolean {
  if (persistedState.reloading) {
    persistedState.pendingCompletions.push({ content, details, options });
    return false;
  }
  const sender = persistedState.sendCompletionMessage;
  if (!sender) return false;
  return sender(content, details, options) !== false;
}

function clearReloadWatchdog(): void {
  if (!persistedState.reloadWatchdog) return;
  clearTimeout(persistedState.reloadWatchdog);
  persistedState.reloadWatchdog = undefined;
}

function clearReloadFlushTimer(): void {
  if (!persistedState.reloadFlushTimer) return;
  clearTimeout(persistedState.reloadFlushTimer);
  persistedState.reloadFlushTimer = undefined;
}

function scheduleReloadWatchdog(): void {
  clearReloadWatchdog();
  if (
    activeAgents.size === 0 &&
    persistedState.pendingCompletions.length === 0
  ) {
    return;
  }
  const watchdog = setTimeout(() => {
    if (persistedState.reloadWatchdog !== watchdog) return;
    persistedState.reloadWatchdog = undefined;
    clearReloadFlushTimer();
    for (const agent of Array.from(activeAgents.values())) {
      terminateSubAgentWithoutNotification(
        agent,
        "orphaned after failed reload",
        "pi_quit",
      );
    }
    activeAgents.clear();
    persistedState.pendingCompletions.length = 0;
    persistedState.reloading = false;
  }, reloadWatchdogMs);
  watchdog.unref?.();
  persistedState.reloadWatchdog = watchdog;
}

function drainPendingCompletions(
  send: NonNullable<CompletionSender>,
  quietFallback: boolean,
): void {
  const queued = persistedState.pendingCompletions.splice(0);
  const requeueFrom = (index: number) => {
    persistedState.pendingCompletions.unshift(...queued.slice(index));
    scheduleReloadWatchdog();
  };
  for (let index = 0; index < queued.length; index++) {
    if (persistedState.reloading) {
      requeueFrom(index);
      break;
    }
    const entry = queued[index];
    const options = quietFallback
      ? { ...entry.options, triggerTurn: false }
      : entry.options;
    try {
      const result = send(entry.content, entry.details, options);
      if (result === false) {
        if (persistedState.reloading) {
          requeueFrom(index);
          break;
        }
        continue;
      }
      const agentId =
        typeof entry.details?.agentId === "string"
          ? entry.details.agentId
          : undefined;
      const agent = agentId ? activeAgents.get(agentId) : undefined;
      if (agent?.status === "idle") {
        agent.completionDelivered = true;
      }
    } catch (error) {
      console.error(
        "pi-subagent: failed to deliver queued completion message",
        error,
      );
    }
  }
}

function killSubAgent(id: string): {
  ok: boolean;
  reason?: "not_found" | "already_finished";
} {
  const agent = activeAgents.get(id);
  if (!agent) {
    return { ok: false, reason: "not_found" };
  }

  if (isAgentFinished(agent)) {
    return { ok: false, reason: "already_finished" };
  }

  terminateSubAgentWithoutNotification(agent, "killed by parent");
  return { ok: true };
}

/** The command that copies a sub-agent's session into a new one. */
function getForkCommand(
  id: string,
  parentSessionDir: string,
): { ok: boolean; message: string } {
  const session = (activeAgents.get(id) ?? recentFleetAgents.get(id))?.session;
  if (!session) return { ok: false, message: `Sub-agent ${id} not found` };

  const find = (dir?: string) =>
    SessionManager.findById(session.cwd, session.id, dir);
  const file = find(session.dir) ?? find() ?? find(parentSessionDir);
  if (!file) {
    return { ok: false, message: `Sub-agent ${id} has no saved session yet.` };
  }

  // Pi finds a short ID only if the user has not moved its session folder.
  const sessionsDir = resolve(getAgentDir(), "sessions");
  const target =
    dirname(resolve(parentSessionDir)) === sessionsDir
      ? session.id.slice(0, 8)
      : quoteForShell(file);
  return {
    ok: true,
    message: `Fork sub-agent ${id} from this directory:\npi --fork ${target}`,
  };
}

function quoteForShell(value: string): string {
  return /[^\w@%+=:,./-]/.test(value)
    ? `'${value.replace(/'/g, "'\\''")}'`
    : value;
}

type SteerFailureReason =
  | "not_found"
  | "already_finished"
  | "idle"
  | "stdin_unavailable"
  | "empty_message";

function steerSubAgent(
  id: string,
  text: string,
): {
  ok: boolean;
  reason?: SteerFailureReason;
  requestId?: string;
} {
  const trimmed = text.trim();
  if (!trimmed) {
    return { ok: false, reason: "empty_message" };
  }

  const agent = activeAgents.get(id);
  if (!agent) {
    return { ok: false, reason: "not_found" };
  }

  if (isAgentFinished(agent)) {
    return { ok: false, reason: "already_finished" };
  }

  if (agent.status === "idle") {
    return { ok: false, reason: "idle" };
  }

  if (!agent.process.stdin || agent.process.stdin.destroyed) {
    return { ok: false, reason: "stdin_unavailable" };
  }

  const requestId = `steer-${id}-${Date.now()}`;
  // Pi only queues a `steer` while the child is between turns, and a queued
  // message keeps the completion of its own agent from starting the next one.
  const steer = JSON.stringify({
    id: requestId,
    ...(agent.waitingForNestedAgents
      ? { type: "prompt", streamingBehavior: "steer" }
      : { type: "steer" }),
    message: trimmed,
  });

  agent.process.stdin.write(steer + "\n");
  recordActivity(agent, `📨 Parent guidance: ${trimmed}`);
  agent.lastAction = "📨 steer sent";
  agent.lastActivity = Date.now();
  updateSubAgentStatus();

  return { ok: true, requestId };
}

type CheckinSubAgentResult =
  | { ok: true; agent: SubAgent }
  | {
      ok: false;
      reason:
        | Exclude<SteerFailureReason, "empty_message">
        | "checkin_pending"
        | "unsupported";
    };

function checkinSubAgent(id: string): CheckinSubAgentResult {
  const agent = activeAgents.get(id);
  if (!agent) {
    return { ok: false, reason: "not_found" };
  }
  if (isAgentFinished(agent)) {
    return { ok: false, reason: "already_finished" };
  }
  if (agent.status === "idle") {
    return { ok: false, reason: "idle" };
  }
  if (agent.completionResult) {
    return { ok: false, reason: "already_finished" };
  }
  if (agent.checkinSupported === false) {
    return { ok: false, reason: "unsupported" };
  }
  if (agent.pendingCheckin) {
    return { ok: false, reason: "checkin_pending" };
  }

  const result = steerSubAgent(id, CHECKIN_PROMPT);
  if (!result.ok) {
    return {
      ok: false,
      reason:
        !result.reason || result.reason === "empty_message"
          ? "stdin_unavailable"
          : result.reason,
    };
  }
  agent.pendingCheckin = true;
  agent.pendingCheckinRequestId = result.requestId;
  return { ok: true, agent };
}

type ContinueSubAgentResult =
  | { ok: true; agent: SubAgent }
  | {
      ok: false;
      reason:
        | "not_found"
        | "not_reusable"
        | "not_idle"
        | "closed_idle_limit"
        | "stdin_unavailable"
        | "empty_task";
    };

/** Start an agent that was open when Pi quit, from its saved session. */
function resumeSubAgent(
  id: string,
  task: string,
  title?: unknown,
): SubAgent | undefined {
  const saved = readOpenAgents().find((setup) => setup.id === id);
  if (!saved) return undefined;

  let promptDir: string | undefined;
  let forkSystemPromptFile: string | undefined;
  // As for a new fork: the prompt only matters for the cache of the same model.
  if (
    saved.forkParentSessionId &&
    currentCtx &&
    isClaudeBridgeModel(saved.model) &&
    getCurrentModelReference(currentCtx) === saved.model
  ) {
    promptDir = mkdtempSync(join(tmpdir(), "pi-subagent-fork-"));
    forkSystemPromptFile = writeForkSystemPrompt(currentCtx, promptDir);
  }
  const agent = startSubAgent(
    {
      ...saved,
      task,
      taskTitle: getAgentTitle(task, title),
      startTime: Date.now(),
    },
    {
      prompt: `${RESUMED_SUBAGENT_NOTE}\n\n${formatContinuedSubagentPrompt(
        task,
        saved.extraContext,
        completesByFinalResponse(saved.forkCurrent),
        saved.forkCurrent && allowNestedSubagents,
      )}`,
      forkSystemPromptFile,
      cleanup: promptDir ? () => removeTempDir(promptDir) : undefined,
    },
  );
  recentFleetAgents.delete(id);
  return agent;
}

function continueSubAgent(
  id: string,
  task: string,
  title?: unknown,
): ContinueSubAgentResult {
  const trimmedTask = task.trim();
  if (!trimmedTask) {
    return { ok: false, reason: "empty_task" };
  }

  const agent = activeAgents.get(id);
  if (!agent) {
    const closeReason = recentFleetAgents.get(id)?.closeReason;
    if (closeReason === "idle_limit") {
      return { ok: false, reason: "closed_idle_limit" };
    }
    const resumed =
      closeReason === "pi_quit"
        ? resumeSubAgent(id, trimmedTask, title)
        : undefined;
    return resumed
      ? { ok: true, agent: resumed }
      : { ok: false, reason: "not_found" };
  }

  if (!agent.reusable) {
    return { ok: false, reason: "not_reusable" };
  }

  if (agent.status !== "idle") {
    return { ok: false, reason: "not_idle" };
  }

  if (
    agent.processExited ||
    !agent.process.stdin ||
    agent.process.stdin.destroyed
  ) {
    return { ok: false, reason: "stdin_unavailable" };
  }

  clearSubAgentTimeout(agent);
  agent.task = trimmedTask;
  agent.taskTitle = getAgentTitle(trimmedTask, title);
  if (agent.setup) {
    agent.setup = {
      ...agent.setup,
      task: agent.task,
      taskTitle: agent.taskTitle,
      startTime: Date.now(),
    };
    updateOpenAgents(id, agent.setup);
  }
  agent.status = "starting";
  agent.startTime = Date.now();
  agent.endTime = undefined;
  agent.lastAction = "continuing";
  agent.lastActivity = Date.now();
  agent.receivedEvent = false;
  agent.currentTool = undefined;
  agent.currentResponsePreview = "";
  agent.progressPercent = undefined;
  agent.progressBuffer = undefined;
  agent.completionResult = undefined;
  agent.completionNotified = false;
  agent.pendingCompletionResult = undefined;
  agent.pendingCompletionToolCallId = undefined;
  agent.partialResult = undefined;
  agent.lastAssistantText = undefined;
  agent.lastAssistantStopReason = undefined;
  agent.lastAssistantError = undefined;
  agent.failureReason = undefined;
  agent.timeoutNotified = false;
  agent.timeoutSeconds = undefined;
  agent.timeoutAt = undefined;
  agent.activity.length = 0;

  const prompt = JSON.stringify({
    type: "prompt",
    message: formatContinuedSubagentPrompt(
      trimmedTask,
      agent.extraContext,
      agent.completesByResponse,
      agent.forkMayNest,
    ),
  });
  agent.process.stdin.write(prompt + "\n");
  scheduleSubAgentTimeout(agent);
  updateSubAgentStatus();
  return { ok: true, agent };
}

type SteerDelivery = {
  agentId: string;
  sent: boolean;
  reason?:
    | "not_found"
    | "already_finished"
    | "idle"
    | "stdin_unavailable"
    | "empty_message";
};

type SteerAllSummary = {
  targeted: number;
  sent: number;
  failed: number;
  deliveries: SteerDelivery[];
};

function steerAllSubAgents(text: string): SteerAllSummary {
  const targetedIds = Array.from(activeAgents.values())
    .filter(
      (agent) => agent.status === "starting" || agent.status === "running",
    )
    .map((agent) => agent.id);
  const deliveries = targetedIds.map((agentId) => {
    const result = steerSubAgent(agentId, text);
    return result.ok
      ? { agentId, sent: true }
      : { agentId, sent: false, reason: result.reason };
  });

  const sent = deliveries.filter((delivery) => delivery.sent).length;
  return {
    targeted: deliveries.length,
    sent,
    failed: deliveries.length - sent,
    deliveries,
  };
}

function describeSteerFailure(reason: SteerDelivery["reason"]): string {
  if (reason === "already_finished") return "already finished";
  if (reason === "idle") return "idle (use subagent_continue)";
  if (reason === "stdin_unavailable") return "cannot receive guidance";
  if (reason === "empty_message") return "guidance is empty";
  return "not found";
}

function formatSteerAllSummary(
  summary: SteerAllSummary,
  text?: string,
): string {
  if (summary.targeted === 0) return "No running sub-agents to steer.";

  const guidance = text?.trim();
  const header =
    `Sent guidance to ${summary.sent}/${summary.targeted} running sub-agent` +
    `${summary.targeted === 1 ? "" : "s"}` +
    (guidance ? `: ${guidance}` : ".");
  const deliveries = summary.deliveries.map((delivery) =>
    delivery.sent
      ? `✓ ${delivery.agentId}: sent`
      : `✗ ${delivery.agentId}: ${describeSteerFailure(delivery.reason)}`,
  );
  return [header, ...deliveries].join("\n");
}

function toFleetAgentSummary(agent: SubAgent): FleetAgentSummary {
  return {
    id: agent.id,
    agentType: agent.agentType,
    model: agent.model,
    status: agent.status,
    closeReason: agent.closeReason,
    taskTitle: agent.taskTitle,
    startTime: agent.startTime,
    endTime: agent.endTime,
    currentTool: agent.currentTool,
    lastAction: agent.lastAction,
    progressPercent: agent.progressPercent,
    contextTokens: agent.contextTokens,
  };
}

function toFleetAgentDetail(agent: SubAgent): FleetAgentDetail {
  return {
    ...toFleetAgentSummary(agent),
    task: agent.task,
    activity: agent.activity,
    currentResponsePreview: agent.currentResponsePreview,
    completionResult: agent.completionResult,
    timeoutSeconds: agent.timeoutSeconds,
    timeoutAt: agent.timeoutAt,
    session: agent.session,
  };
}

function createFleetDataSource(): FleetDataSource {
  return {
    listAgents: () =>
      [
        ...Array.from(activeAgents.values()).map(toFleetAgentSummary),
        ...recentFleetAgents.values(),
      ].sort((left, right) => right.startTime - left.startTime),
    getAgent: (id) => {
      const agent = activeAgents.get(id);
      return agent ? toFleetAgentDetail(agent) : recentFleetAgents.get(id);
    },
    steer: (id, text) => {
      const agent = activeAgents.get(id);
      if (
        agent?.status === "idle" ||
        recentFleetAgents.get(id)?.closeReason === "pi_quit"
      ) {
        const result = continueSubAgent(id, text);
        if (result.ok) {
          return { ok: true, message: `Follow-up sent to ${id}.` };
        }
        const message =
          result.reason === "empty_task"
            ? "Follow-up task cannot be empty."
            : result.reason === "not_idle"
              ? `${id} is no longer idle.`
              : `${id} cannot receive a follow-up task right now.`;
        return { ok: false, message };
      }

      const result = steerSubAgent(id, text);
      if (result.ok) {
        return { ok: true, message: `Guidance sent to ${id}.` };
      }

      const message =
        result.reason === "already_finished"
          ? `${id} already finished.`
          : result.reason === "stdin_unavailable"
            ? `${id} cannot receive guidance right now.`
            : result.reason === "empty_message"
              ? "Guidance cannot be empty."
              : `${id} is no longer running.`;
      return { ok: false, message };
    },
    remove: (id) => {
      if (!recentFleetAgents.delete(id)) {
        return { ok: false, message: `${id} is not a finished sub-agent.` };
      }
      updateOpenAgents(id);
      return { ok: true, message: `Removed finished sub-agent ${id}.` };
    },
    removeAllFinished: () => {
      const count = recentFleetAgents.size;
      for (const id of recentFleetAgents.keys()) updateOpenAgents(id);
      recentFleetAgents.clear();
      return {
        ok: true,
        message: `Removed ${count} finished sub-agent${count === 1 ? "" : "s"}.`,
      };
    },
    stop: (id) => {
      const result = killSubAgent(id);
      if (!result.ok) {
        return { ok: false, message: `${id} is no longer running.` };
      }
      return { ok: true, message: `Stopped sub-agent ${id}.` };
    },
    stopAllRunning: () => {
      let count = 0;
      for (const id of Array.from(activeAgents.keys())) {
        if (killSubAgent(id).ok) count++;
      }
      return {
        ok: true,
        message: `Stopped ${count} running sub-agent${count === 1 ? "" : "s"}.`,
      };
    },
  };
}

const TITLE_PARAMETER = {
  type: "string",
  description: "Short subject for display (recommended)",
};

type MessageContent = string | Array<{ type: string; text?: string }>;

type SubagentSpawnPresentation = {
  agentId?: string;
  agentType?: string;
  task?: string;
  taskTitle?: string;
  timeoutSeconds?: number;
  defaultSubagent?: boolean;
  showDefaultSubagentFooter?: boolean;
  reusable?: boolean;
};

function buildSubagentSpawnDetails(agent: SubAgent): SubagentSpawnPresentation {
  return {
    agentId: agent.id,
    agentType: agent.agentType,
    task: agent.task,
    taskTitle: agent.taskTitle,
    timeoutSeconds: agent.timeoutSeconds,
    defaultSubagent: agent.isDefaultSubagent,
    showDefaultSubagentFooter: agent.showDefaultSubagentFooter,
    reusable: !!agent.reusable,
  };
}

function formatSubagentTimeout(timeoutSeconds?: number): string {
  return timeoutSeconds ? `${timeoutSeconds}s` : "(none)";
}

const DEFAULT_SUBAGENT_FOOTER =
  "You're using the default sub-agent.\n\n" +
  "To set up custom sub-agents, see https://github.com/arcanemachine/pi-subagent#configuration";

function getDefaultSubagentFooter(
  details: SubagentSpawnPresentation,
): string | undefined {
  return details.defaultSubagent && details.showDefaultSubagentFooter
    ? DEFAULT_SUBAGENT_FOOTER
    : undefined;
}

function formatSubagentSpawnMessage(agent: SubAgent): string {
  const lines = [
    SUBAGENT_PARENT_GUIDANCE,
    "",
    "🤖🚀 Sub-agent spawned",
    "",
    `Agent ID: ${agent.id}`,
    `Agent type: ${agent.agentType || "(unknown)"}`,
    `Soft time budget: ${formatSubagentTimeout(agent.timeoutSeconds)}`,
    "",
    "Task:",
    agent.task,
  ];
  if (agent.reusable) {
    lines.push(
      "",
      "Reusable: true. Continue this sub-agent only for a direct follow-up to this task; use subagent_spawn for new or unrelated work.",
    );
  }
  return lines.join("\n");
}

function formatSubagentContinueMessage(agent: SubAgent): string {
  return [
    SUBAGENT_PARENT_GUIDANCE,
    "",
    "🤖🔁 Sub-agent continued",
    "",
    `Agent ID: ${agent.id}`,
    `Agent type: ${agent.agentType || "(unknown)"}`,
    `Soft time budget: ${formatSubagentTimeout(agent.timeoutSeconds)}`,
    "",
    "Task:",
    agent.task,
  ].join("\n");
}

function getSubagentSpawnText(content: MessageContent): string {
  if (typeof content === "string") return content;
  return content
    .filter((item) => item.type === "text")
    .map((item) => item.text || "")
    .join("\n");
}

function getSubagentSpawnTaskTitle(details: SubagentSpawnPresentation): string {
  return details.taskTitle || getTaskTitle(details.task || "");
}

type HeaderColors = { lead: ThemeColor; body: ThemeColor };
const MESSAGE_COLORS: HeaderColors = {
  lead: "customMessageLabel",
  body: "customMessageText",
};
const TOOL_COLORS: HeaderColors = { lead: "toolTitle", body: "toolOutput" };

/** Only what went wrong gets a color of its own. */
const PROBLEM_COLORS: Record<string, ThemeColor> = {
  errored: "error",
  "was interrupted": "warning",
};
const SUBAGENT_HEADER =
  /^(\S+ )(Sub-agent \S+ (completed|errored|was interrupted|spawned|continued|check-in))(.*)$/;

/** Color a line such as "🤖✅ Sub-agent 6 completed in 54s | [neon] Title". */
function styleSubagentHeader(
  line: string,
  theme: Theme,
  colors: HeaderColors,
): string {
  const match = SUBAGENT_HEADER.exec(line);
  if (!match) return theme.fg(colors.body, line);
  const [, emoji, lead, state, rest] = match as unknown as [
    string,
    ...string[],
  ];
  return (
    emoji +
    theme.fg(PROBLEM_COLORS[state!] ?? colors.lead, theme.bold(lead!)) +
    theme.fg(colors.body, rest!)
  );
}

/** Cut a line without the full reset that Pi puts around the dots, which clears the background too. */
function cutLine(text: string, width: number): string {
  return truncateToWidth(text, width, "...").replace(
    /\x1b\[0m(\.+)\x1b\[0m$/,
    "$1\x1b[22;39m",
  );
}

function renderCompactSubagentSpawn(
  details: SubagentSpawnPresentation,
  theme: Theme,
  colors: HeaderColors,
  action: "spawned" | "continued" = "spawned",
): Component {
  const title = getSubagentSpawnTaskTitle(details);
  const emoji = action === "continued" ? "🤖🔁" : "🤖🚀";
  const text = styleSubagentHeader(
    `${emoji} Sub-agent ${details.agentId || "?"} ${action} | [${details.agentType || "unknown"}] ${title}`,
    theme,
    colors,
  );

  return {
    render(width: number): string[] {
      const lines = [cutLine(text, width)];
      const footer =
        action === "spawned" ? getDefaultSubagentFooter(details) : undefined;
      if (footer) {
        lines.push(
          "",
          ...footer
            .split("\n")
            .map((line) => cutLine(theme.fg("muted", line), width)),
        );
      }
      return lines;
    },
    invalidate() {},
  };
}

function renderExpandedSubagentSpawn(
  details: SubagentSpawnPresentation,
  theme: Theme,
  colors: HeaderColors,
): Component {
  const container = new Container();
  const heading = (text: string) =>
    new Text(theme.fg(colors.lead, theme.bold(text)), 0, 0);
  const field = (label: string, value: string) =>
    new Text(theme.fg(colors.body, `${label}: ${value}`), 0, 0);
  container.addChild(heading("🤖🚀 Sub-agent spawned"));
  container.addChild(new Spacer(1));
  container.addChild(field("Agent ID", details.agentId || "?"));
  container.addChild(field("Agent type", details.agentType || "(unknown)"));
  container.addChild(
    field("Soft time budget", formatSubagentTimeout(details.timeoutSeconds)),
  );
  container.addChild(new Spacer(1));
  container.addChild(heading("Task:"));
  container.addChild(
    new Markdown(details.task || "(empty task)", 0, 0, getMarkdownTheme(), {
      color: (text: string) => theme.fg(colors.body, text),
    }),
  );
  const footer = getDefaultSubagentFooter(details);
  if (footer) {
    container.addChild(new Spacer(1));
    container.addChild(new Text(theme.fg("muted", footer), 0, 0));
  }
  return container;
}

function renderSubagentSpawnContent(
  details: SubagentSpawnPresentation,
  expanded: boolean,
  theme: Theme,
  colors: HeaderColors,
): Component {
  return expanded
    ? renderExpandedSubagentSpawn(details, theme, colors)
    : renderCompactSubagentSpawn(details, theme, colors);
}

function renderSubagentSpawnMessage(
  details: SubagentSpawnPresentation,
  expanded: boolean,
  theme: Theme,
): Component {
  const box = new Box(1, 1, (text: string) =>
    theme.bg("customMessageBg", text),
  );
  box.addChild(
    renderSubagentSpawnContent(details, expanded, theme, MESSAGE_COLORS),
  );
  return box;
}

/**
 * Render a sub-agent custom message as a Ctrl+O-collapsible block: the header
 * line alone, or the full content below it.
 */
function renderSubagentMessage(
  content: MessageContent,
  expanded: boolean,
  collapsedLine: string,
  theme: Theme,
): Component {
  const box = new Box(1, 1, (t: string) => theme.bg("customMessageBg", t));
  const addHeader = (line: string) =>
    box.addChild(
      new Text(styleSubagentHeader(line, theme, MESSAGE_COLORS), 0, 0),
    );
  if (!expanded) {
    addHeader(collapsedLine);
    return box;
  }

  const [header = "", ...rest] = getSubagentSpawnText(content).split("\n");
  const body = rest.join("\n").trimStart();
  addHeader(header);
  if (body) {
    box.addChild(new Spacer(1));
    box.addChild(
      new Markdown(body, 0, 0, getMarkdownTheme(), {
        color: (t: string) => theme.fg("customMessageText", t),
      }),
    );
  }
  return box;
}

type SubagentCompleteDetails = {
  kind?: "checkin";
  agentId?: string;
  status?: "completed" | "error" | "interrupted" | string;
  taskTitle?: string;
  agentType?: string;
  thinkingLevel?: ThinkingLevel;
  durationSec?: number;
  contextTokens?: number;
};

type SubagentSpawnedDetails = SubagentSpawnPresentation & {
  thinkingLevel?: ThinkingLevel;
};

type SubagentSteerDetails = {
  all?: boolean;
  agentId?: string;
  message?: string;
  guidance?: string;
  targeted?: number;
  sent?: number | boolean;
  failed?: number;
  deliveries?: SteerDelivery[];
  reason?: SteerDelivery["reason"];
};

function getSubagentSteerGuidance(
  details: SubagentSteerDetails | undefined,
): string {
  return (details?.guidance ?? details?.message ?? "").trim();
}

function formatSubagentSteerHeader(
  details: SubagentSteerDetails | undefined,
): string {
  const guidance = getSubagentSteerGuidance(details);
  if (
    details?.all &&
    details.targeted !== undefined &&
    typeof details.sent === "number"
  ) {
    const header =
      `Sent guidance to ${details.sent}/${details.targeted} running sub-agent` +
      `${details.targeted === 1 ? "" : "s"}`;
    return header + (guidance ? `: ${guidance}` : ".");
  }

  if (details?.sent === false && details.agentId) {
    const reason = describeSteerFailure(details.reason);
    return `Failed to send guidance to sub-agent ${details.agentId}: ${reason}`;
  }

  if (details?.agentId) {
    return `Sent guidance to sub-agent ${details.agentId}: ${guidance}`;
  }

  return guidance ? `Sent guidance: ${guidance}` : "Guidance sent.";
}

function getSubagentSteerText(result: AgentToolResult<unknown>): string {
  return getSubagentSpawnText(result.content as MessageContent);
}

function renderCompactSubagentSteer(
  details: SubagentSteerDetails | undefined,
  theme: Theme,
  isError: boolean,
): Component {
  const guidance = getSubagentSteerGuidance(details).replace(/[\r\n]+/g, " ");
  const count =
    details?.targeted !== undefined && typeof details.sent === "number"
      ? ` (${details.sent}/${details.targeted})`
      : "";
  const status = isError
    ? ` 🤖🛞 Guidance failed${guidance ? `: ${guidance}` : ""}`
    : ` 🤖🛞 Sent guidance${count}${guidance ? `: ${guidance}` : ""}`;
  const text =
    theme.fg("toolTitle", theme.bold("subagent_steer")) +
    theme.fg(isError ? "error" : "toolOutput", status);

  return {
    render(width: number): string[] {
      return [cutLine(text, width)];
    },
    invalidate() {},
  };
}

function renderExpandedSubagentSteer(
  result: AgentToolResult<unknown>,
  details: SubagentSteerDetails | undefined,
  theme: Theme,
  isError: boolean,
): Component {
  const content = getSubagentSteerText(result);
  const header = formatSubagentSteerHeader(details);
  const body = content.startsWith(header)
    ? content.slice(header.length).replace(/^\n+/, "")
    : content;
  const text = body ? `${header}\n\n${body}` : header;
  return new Text(
    `\n${theme.fg(isError ? "error" : "toolOutput", text)}`,
    0,
    0,
  );
}

function renderSubagentSteerResult(
  result: AgentToolResult<unknown>,
  expanded: boolean,
  theme: Theme,
  isError: boolean,
): Component {
  const details = result.details as SubagentSteerDetails | undefined;
  return expanded
    ? renderExpandedSubagentSteer(result, details, theme, isError)
    : renderCompactSubagentSteer(details, theme, isError);
}

export default function (pi: ExtensionAPI) {
  if (isTruthyEnv(process.env.PI_SUBAGENT_FORK_CHILD)) {
    registerForkSessionAffinityHooks(pi);
  }

  if (isTruthyEnv(process.env.PI_SUBAGENT_CHILD)) {
    pi.registerTool({
      name: "subagent_complete",
      label: "Complete Sub-Agent Task",
      description:
        "Submit final deliverable to parent and exit (call when done or blocked; retry on error).",
      parameters: {
        type: "object",
        properties: {
          result: {
            type: "string",
            description: "Complete deliverable (Markdown OK)",
          },
        },
        required: ["result"],
      } as any,
      async execute(
        toolCallId,
        params: { result: string },
        signal,
        onUpdate,
        ctx,
      ) {
        const result =
          typeof params.result === "string" ? params.result.trim() : "";
        if (!result) {
          throw new Error("A non-empty result is required before completing.");
        }

        const keepAlive = isTruthyEnv(process.env.PI_SUBAGENT_KEEP_ALIVE);
        if (!keepAlive) {
          ctx.shutdown();
        }
        return {
          content: [
            {
              type: "text",
              text: keepAlive
                ? "Result submitted."
                : "Result submitted. The child sub-agent will now exit.",
            },
          ],
          details: { completed: true },
          terminate: true,
        };
      },
    });

    pi.registerTool({
      name: "subagent_report",
      label: "Report Sub-Agent Progress",
      description:
        "Send a brief progress report to parent (only when checked in on; keep working afterward).",
      parameters: {
        type: "object",
        properties: {
          result: {
            type: "string",
            description: "Done, remaining, and blockers",
          },
        },
        required: ["result"],
      } as any,
      async execute(
        toolCallId,
        params: { result: string },
        signal,
        onUpdate,
        ctx,
      ) {
        const result =
          typeof params.result === "string" ? params.result.trim() : "";
        if (!result) {
          throw new Error("A non-empty progress report is required.");
        }

        return {
          content: [
            {
              type: "text",
              text: "Report submitted. Reports are delivered only if the parent requested a check-in; continue the original task without waiting for a reply.",
            },
          ],
          details: { reported: true, result },
        };
      },
    });
  }

  if (isTruthyEnv(process.env.PI_SUBAGENT_DISABLE_RECURSION)) {
    return;
  }

  if (
    isTruthyEnv(process.env.PI_SUBAGENT_FORK_CHILD) &&
    !isTruthyEnv(process.env.PI_SUBAGENT_FORK_MAY_NEST)
  ) {
    pi.on("tool_call", async (event) => {
      if (
        event.toolName.startsWith("subagent_") &&
        event.toolName !== "subagent_complete"
      ) {
        return {
          block: true,
          reason:
            event.toolName === "subagent_spawn"
              ? "Forked sub-agents cannot spawn further sub-agents."
              : "Forked sub-agents cannot use subagent tools.",
        };
      }
    });
  }

  let fleetOpen = false;
  const fleetDataSource = createFleetDataSource();

  const localSendCompletionMessage: NonNullable<CompletionSender> = (
    content,
    details,
    options,
  ) => {
    const agentId = String(details?.agentId ?? "unknown");
    const logStaleDrop = (phase: "context" | "send") => {
      console.error(
        `pi-subagent: dropped completion message for ${agentId} after stale extension context (${phase})`,
      );
    };

    let shouldTriggerTurn = false;
    if (options?.triggerTurn !== false && currentCtx) {
      const ctx = currentCtx;
      try {
        shouldTriggerTurn = ctx.isIdle() && !ctx.hasPendingMessages();
      } catch (error) {
        if (isStaleContextError(error)) {
          if (currentCtx === ctx) currentCtx = null;
          logStaleDrop("context");
          return false;
        }
        throw error;
      }
    }

    try {
      pi.sendMessage(
        {
          customType: "subagent-complete",
          content,
          display: true,
          details,
        },
        shouldTriggerTurn
          ? {
              triggerTurn: true,
              deliverAs: "followUp",
            }
          : undefined,
      );
      return true;
    } catch (error) {
      if (!isStaleContextError(error)) throw error;
      logStaleDrop("send");
      return false;
    }
  };

  if (!persistedState.reloading) {
    persistedState.sendCompletionMessage = localSendCompletionMessage;
  }

  const finishReloadAdoption = (quietFallback: boolean) => {
    clearReloadFlushTimer();
    if (!persistedState.reloading || !currentCtx) return;
    persistedState.sendCompletionMessage = localSendCompletionMessage;
    persistedState.updateSubAgentStatus = syncSubAgentStatus;
    persistedState.reloading = false;
    drainPendingCompletions(localSendCompletionMessage, quietFallback);
    if (!persistedState.reloading) {
      enforceIdleSubagentLimit();
    }
  };

  // Collapsible rendering for sub-agent messages. Collapsed shows a concise
  // one-liner; expanded shows the full content. Toggled by Pi's global
  // Ctrl+O (app.tools.expand), the same control used for tool output.
  pi.registerMessageRenderer(
    "subagent-complete",
    (message, { expanded }, theme) => {
      const details = (message.details ?? undefined) as
        | SubagentCompleteDetails
        | undefined;
      if (details?.kind === "checkin") {
        const agentType = details.agentType || "unknown";
        const taskTitle = details.taskTitle || "(untitled task)";
        const collapsed = `🤖📣 Sub-agent ${details.agentId ?? "?"} check-in${contextSizeSuffix(details.contextTokens)} | [${agentType}] ${taskTitle}`;
        return renderSubagentMessage(
          message.content,
          expanded,
          collapsed,
          theme,
        );
      }
      const isError = details?.status === "error";
      const isInterrupted = details?.status === "interrupted";
      const statusText = isInterrupted
        ? "was interrupted"
        : isError
          ? "errored"
          : "completed";
      const status = isInterrupted
        ? "interrupted"
        : isError
          ? "error"
          : "completed";
      const emoji = getSubagentStatusEmoji(status);
      const duration =
        typeof details?.durationSec === "number"
          ? `${details.durationSec}s`
          : "?";
      const agentType = details?.agentType || "unknown";
      const taskTitle = details?.taskTitle || "(untitled task)";
      const collapsed = `${emoji} Sub-agent ${details?.agentId ?? "?"} ${statusText} in ${duration}${contextSizeSuffix(details?.contextTokens)} | [${agentType}] ${taskTitle}`;
      return renderSubagentMessage(message.content, expanded, collapsed, theme);
    },
  );

  pi.registerMessageRenderer(
    "subagent-spawned",
    (message, { expanded }, theme) => {
      const details = (message.details ?? undefined) as
        | SubagentSpawnedDetails
        | undefined;
      if (!details || !Object.prototype.hasOwnProperty.call(details, "task")) {
        const agentType = details?.agentType || "unknown";
        const taskTitle = details?.taskTitle || "(untitled task)";
        const collapsed = `🤖🚀 Sub-agent ${details?.agentId ?? "?"} spawned | [${agentType}] ${taskTitle}`;
        return renderSubagentMessage(
          message.content,
          expanded,
          collapsed,
          theme,
        );
      }
      return renderSubagentSpawnMessage(details, expanded, theme);
    },
  );

  const showForkCommand = (id: string, ctx: ExtensionContext) => {
    const { ok, message } = getForkCommand(
      id,
      ctx.sessionManager.getSessionDir(),
    );
    ctx.ui.notify(message, ok ? "info" : "error");
  };

  // Register /subagent command
  pi.registerCommand("subagent", {
    description: "Spawn and manage sub-agents",
    getArgumentCompletions: (prefix: string) => {
      refreshConfiguredAgents(
        currentCtx?.cwd ?? process.cwd(),
        projectSettingsAreTrusted(currentCtx),
      );

      const baseItems = [
        { value: "fleet", label: "fleet — Open the live sub-agent window" },
        { value: "list", label: "list — Show the available agent types" },
        {
          value: "open",
          label: "open <id> — Show a pi --fork command for a sub-agent",
        },
        { value: "kill", label: "kill <id> — Kill a specific sub-agent" },
        { value: "killall", label: "killall — Kill all sub-agents" },
        {
          value: "steer",
          label: "steer <id|all> <text> — Send guidance to running sub-agents",
        },
      ];

      const spawnItems = getConfiguredAgentEntries(currentCtx).map(
        ({ name: agentType, profile }) => ({
          value: `spawn:${agentType}`,
          label:
            `spawn:${agentType} <task> — ` +
            (profile.whenToUse ||
              `Uses ${profile.model ?? "the current model"}`),
        }),
      );

      const commandPrefix = prefix.trimStart();
      if (commandPrefix.includes(" ")) {
        return null;
      }

      const items = [...spawnItems, ...baseItems];
      if ("spawn:".startsWith(commandPrefix)) {
        items.unshift({ value: "spawn:", label: "spawn:<agent> <task>" });
      }

      return items.filter((i) => i.value.startsWith(commandPrefix));
    },
    handler: async (args: string, ctx) => {
      refreshConfiguredAgents(ctx.cwd, projectSettingsAreTrusted(ctx));
      const trimmedArgs = args.trim() || "fleet";
      const [subcommand, ...rest] = trimmedArgs.split(/\s+/);
      const subArgs = rest.join(" ");

      if (subcommand.startsWith("spawn:")) {
        const agentType = subcommand.slice("spawn:".length).trim();

        if (!agentType || !subArgs) {
          ctx.ui.notify(SPAWN_USAGE, "error");
          return;
        }

        const parsedOptions = parseSpawnCommandOptions(subArgs);
        if (!parsedOptions.ok) {
          ctx.ui.notify(parsedOptions.error, "error");
          return;
        }
        const { options: spawnOptions, taskText } = parsedOptions;
        const manualTimeoutSeconds = spawnOptions.timeoutSeconds;
        if (
          (spawnOptions.model !== undefined ||
            spawnOptions.thinkingLevel !== undefined) &&
          agentType !== BUILT_IN_FORK_AGENT_NAME
        ) {
          ctx.ui.notify(FORK_OVERRIDE_UNSUPPORTED_MESSAGE, "error");
          return;
        }

        try {
          const limitError = getSpawnLimitErrorMessage(1);
          if (limitError) {
            ctx.ui.notify(limitError, "error");
            return;
          }

          const resolved = resolveSubagentProfile(agentType, ctx, {
            ...(spawnOptions.model !== undefined
              ? { model: spawnOptions.model }
              : {}),
            ...(spawnOptions.thinkingLevel !== undefined
              ? { thinkingLevel: spawnOptions.thinkingLevel }
              : {}),
          });
          const profile = resolved.profile;
          const thinkingLevel = resolveThinkingLevel(
            profile,
            pi.getThinkingLevel(),
          );
          const preparedFork = prepareProfileFork(
            profile,
            ctx,
            resolved.forkCurrent,
            resolved.forkSameModel,
          );
          const agent = spawnSubAgent(
            taskText,
            profile.model,
            agentType,
            thinkingLevel,
            profile.extraContext,
            manualTimeoutSeconds,
            preparedFork.fork,
            ctx.cwd,
            resolved.defaultSubagent,
            resolved.defaultSubagent && !hideDefaultSubagentFooter,
            preparedFork.cleanup,
            preparedFork.forkCurrent,
            resolved.forkSameModel,
            preparedFork.parentSessionId,
            resolveSpawnReusable(profile),
            profile.tools,
            profile.excludeTools,
            preparedFork.systemPromptFile,
            undefined,
            profile.extraArgs,
          );
          agent.cacheBaseline = preparedFork.cacheBaseline;
          ctx.ui.notify(`Spawned sub-agent ${agent.id}`, "info");

          // Send a message to the conversation showing what was spawned
          pi.sendMessage({
            customType: "subagent-spawned",
            content: formatSubagentSpawnMessage(agent),
            display: true,
            details: {
              ...buildSubagentSpawnDetails(agent),
              thinkingLevel: agent.thinkingLevel,
            },
          });
        } catch (error: unknown) {
          ctx.ui.notify(
            error instanceof Error ? error.message : String(error),
            "error",
          );
        }

        return;
      }

      switch (subcommand) {
        case "fleet": {
          if (!ctx.hasUI) {
            return;
          }
          if (fleetOpen) {
            ctx.ui.notify("The sub-agent window is already open.", "info");
            return;
          }

          fleetOpen = true;
          let openId: string | undefined;
          try {
            openId = await openSubagentFleet(ctx, fleetDataSource);
          } finally {
            fleetOpen = false;
          }
          if (openId) showForkCommand(openId, ctx);
          return;
        }

        case "list": {
          const entries = getConfiguredAgentEntries(ctx);
          if (entries.length === 0) {
            ctx.ui.notify(NO_AGENT_TYPES_MESSAGE, "warning");
          } else {
            ctx.ui.notify(formatAgentTypeList(entries), "info");
          }
          return;
        }

        case "steer": {
          const targetId = rest[0];
          const text = rest.slice(1).join(" ");

          if (!targetId || !text.trim()) {
            ctx.ui.notify("Usage: /subagent steer <id|all> <text>", "error");
            return;
          }

          if (targetId === "all") {
            const summary = steerAllSubAgents(text);
            ctx.ui.notify(
              formatSteerAllSummary(summary),
              summary.failed > 0 || summary.targeted === 0 ? "warning" : "info",
            );
            return;
          }

          const result = steerSubAgent(targetId, text);
          if (result.ok) {
            ctx.ui.notify(`Sent guidance to sub-agent ${targetId}`, "info");
            return;
          }

          if (result.reason === "idle") {
            ctx.ui.notify(
              `Sub-agent ${targetId} is idle. Use subagent_continue to send a follow-up task.`,
              "warning",
            );
            return;
          }

          if (result.reason === "already_finished") {
            ctx.ui.notify(
              `Sub-agent ${targetId} already finished. Start a new one to continue.`,
              "warning",
            );
            return;
          }

          if (result.reason === "stdin_unavailable") {
            ctx.ui.notify(
              `Sub-agent ${targetId} cannot receive messages right now.`,
              "error",
            );
            return;
          }

          if (result.reason === "empty_message") {
            ctx.ui.notify("Message text cannot be empty", "error");
            return;
          }

          ctx.ui.notify(`Sub-agent ${targetId} not found`, "error");
          return;
        }

        case "open": {
          if (!subArgs) {
            ctx.ui.notify("Usage: /subagent open <id>", "error");
            return;
          }
          showForkCommand(subArgs, ctx);
          return;
        }

        case "kill":
          if (!subArgs) {
            ctx.ui.notify("Usage: /subagent kill <id>", "error");
            return;
          }
          const result = killSubAgent(subArgs);
          if (result.ok) {
            ctx.ui.notify(`Killed sub-agent ${subArgs}`, "info");
          } else if (result.reason === "already_finished") {
            ctx.ui.notify(
              `Sub-agent ${subArgs} already finished and has already been removed from active status.`,
              "warning",
            );
          } else {
            ctx.ui.notify(`Sub-agent ${subArgs} not found`, "error");
          }
          break;

        case "killall":
          for (const [id] of activeAgents) {
            killSubAgent(id);
          }
          ctx.ui.notify("Killed all sub-agents", "info");
          break;

        default:
          ctx.ui.notify(
            `${SPAWN_USAGE} | fleet|list|open|steer|kill|killall`,
            "error",
          );
      }
    },
  });

  // Tool: Spawn a sub-agent and immediately show it in conversation
  pi.registerTool({
    name: "subagent_spawn",
    label: "Spawn Sub-Agent",
    description:
      "Spawn a parallel sub-agent for a new task (discover types via subagent_list_types first).",
    promptGuidelines: [
      "Call `subagent_list_types` once before first spawn (reuse unless config changed). Keep `fork` on current model/thinking (prompt cache) unless asked or needed.",
      SUBAGENT_NO_POLL_GUIDELINE,
    ],
    parameters: {
      type: "object",
      properties: {
        task: {
          type: "string",
          description: "Self-contained assignment and expected deliverable",
        },
        title: TITLE_PARAMETER,
        agent: {
          type: "string",
          description: "Agent type from `subagent_list_types` or user",
        },
        timeout_seconds: {
          type: "number",
          description: "Soft wrap-up budget in seconds (not a hard kill)",
        },
        reusable: {
          type: "boolean",
          description:
            "Keep idle for direct follow-ups (default true); false for one-shot work",
        },
        model: {
          type: "string",
          description: "`fork` only: `--model` pattern override",
        },
        thinking_level: {
          type: "string",
          description:
            "`fork` only: thinking level (off|minimal|low|medium|high|xhigh|max)",
        },
      },
      required: ["task", "agent"],
    } as any,
    async execute(
      toolCallId,
      params: {
        task: string;
        title?: unknown;
        agent: string;
        timeout_seconds?: number;
        reusable?: boolean;
        model?: string;
        thinking_level?: string;
      },
      signal,
      onUpdate,
      ctx,
    ) {
      refreshConfiguredAgents(ctx.cwd, projectSettingsAreTrusted(ctx));

      const limitError = getSpawnLimitErrorMessage(1);
      if (limitError) {
        return {
          content: [{ type: "text", text: limitError }],
          isError: true,
          details: {
            rejected: true,
            reason: "max_active_subagents_reached",
            active: getActiveAgentCount(),
            maxActive: maxActiveSubagents,
          },
        };
      }

      if (
        params.reusable !== undefined &&
        typeof params.reusable !== "boolean"
      ) {
        return {
          content: [
            {
              type: "text",
              text: "Invalid reusable. Use a boolean.",
            },
          ],
          isError: true,
          details: {
            rejected: true,
            reason: "invalid_reusable",
          },
        };
      }

      const manualTimeoutSeconds = normalizeManualTimeoutSeconds(
        params.timeout_seconds,
      );
      if (params.timeout_seconds !== undefined && !manualTimeoutSeconds) {
        return {
          content: [
            {
              type: "text",
              text: "Invalid timeout_seconds. Use a positive integer in seconds.",
            },
          ],
          isError: true,
          details: {
            rejected: true,
            reason: "invalid_timeout_seconds",
            timeoutSeconds: params.timeout_seconds,
          },
        };
      }

      if (
        (params.model !== undefined || params.thinking_level !== undefined) &&
        params.agent.trim() !== BUILT_IN_FORK_AGENT_NAME
      ) {
        return {
          content: [{ type: "text", text: FORK_OVERRIDE_UNSUPPORTED_MESSAGE }],
          isError: true,
          details: {
            rejected: true,
            reason: "fork_override_unsupported",
          },
        };
      }

      const forkOverride: ForkOverride = {};
      if (params.model !== undefined) {
        if (typeof params.model !== "string" || !params.model.trim()) {
          return {
            content: [{ type: "text", text: INVALID_MODEL_MESSAGE }],
            isError: true,
            details: {
              rejected: true,
              reason: "invalid_model",
            },
          };
        }
        forkOverride.model = params.model.trim();
      }
      if (params.thinking_level !== undefined) {
        const thinkingLevel = normalizeThinkingLevel(params.thinking_level);
        if (!thinkingLevel) {
          return {
            content: [{ type: "text", text: INVALID_THINKING_LEVEL_MESSAGE }],
            isError: true,
            details: {
              rejected: true,
              reason: "invalid_thinking_level",
              thinkingLevel: params.thinking_level,
            },
          };
        }
        forkOverride.thinkingLevel = thinkingLevel;
      }

      const resolved = resolveSubagentProfile(params.agent, ctx, forkOverride);
      const profile = resolved.profile;
      const thinkingLevel = resolveThinkingLevel(
        profile,
        pi.getThinkingLevel(),
      );
      const preparedFork = prepareProfileFork(
        profile,
        ctx,
        resolved.forkCurrent,
        resolved.forkSameModel,
      );
      const agent = spawnSubAgent(
        params.task,
        profile.model,
        params.agent,
        thinkingLevel,
        profile.extraContext,
        manualTimeoutSeconds,
        preparedFork.fork,
        ctx.cwd,
        resolved.defaultSubagent,
        resolved.defaultSubagent && !hideDefaultSubagentFooter,
        preparedFork.cleanup,
        preparedFork.forkCurrent,
        resolved.forkSameModel,
        preparedFork.parentSessionId,
        resolveSpawnReusable(profile, params.reusable),
        profile.tools,
        profile.excludeTools,
        preparedFork.systemPromptFile,
        params.title,
        profile.extraArgs,
      );
      agent.cacheBaseline = preparedFork.cacheBaseline;

      return {
        content: [{ type: "text", text: formatSubagentSpawnMessage(agent) }],
        details: {
          ...buildSubagentSpawnDetails(agent),
          model: agent.model,
          thinkingLevel: agent.thinkingLevel,
        },
      };
    },
    renderCall() {
      return new Container();
    },
    renderResult(
      result: AgentToolResult<unknown>,
      { expanded, isPartial }: ToolRenderResultOptions,
      theme: Theme,
      context: { isError: boolean },
    ) {
      if (isPartial) {
        return new Text(theme.fg("muted", "🤖🚀 Starting sub-agent..."), 0, 0);
      }

      const details = result.details as SubagentSpawnPresentation | undefined;
      if (!details || !Object.prototype.hasOwnProperty.call(details, "task")) {
        const text = getSubagentSpawnText(result.content as MessageContent);
        const color: ThemeColor = context.isError ? "error" : "toolOutput";
        return new Text(theme.fg(color, text || "(no output)"), 0, 0);
      }

      return renderSubagentSpawnContent(details, expanded, theme, TOOL_COLORS);
    },
  });

  // Tool: Continue an idle reusable sub-agent
  pi.registerTool({
    name: "subagent_continue",
    label: "Continue Sub-Agent",
    description:
      "Send a direct follow-up task to an idle reusable sub-agent, or to one that stopped when Pi quit (same task/context only; use subagent_spawn for unrelated work).",
    promptGuidelines: [SUBAGENT_NO_POLL_GUIDELINE],
    parameters: {
      type: "object",
      properties: {
        agent_id: {
          type: "string",
          description: "Agent ID",
        },
        task: {
          type: "string",
          description: "Self-contained follow-up and deliverable",
        },
        title: TITLE_PARAMETER,
      },
      required: ["agent_id", "task"],
    } as any,
    async execute(
      toolCallId,
      params: { agent_id: string; task: string; title?: unknown },
      _signal,
      _onUpdate,
      _ctx,
    ) {
      const result = continueSubAgent(
        params.agent_id,
        params.task,
        params.title,
      );
      if (!result.ok) {
        const message =
          result.reason === "empty_task"
            ? "Task cannot be empty."
            : result.reason === "not_found"
              ? `Sub-agent ${params.agent_id} not found.`
              : result.reason === "closed_idle_limit"
                ? `Sub-agent ${params.agent_id} was closed because of the idle limit. Spawn a new sub-agent for new tasks.`
                : result.reason === "not_reusable"
                  ? `Sub-agent ${params.agent_id} is not reusable. Spawn a new sub-agent for new tasks.`
                  : result.reason === "not_idle"
                    ? `Sub-agent ${params.agent_id} is not idle. Wait for it to finish or use subagent_steer while it is running.`
                    : `Sub-agent ${params.agent_id} cannot receive a follow-up task right now.`;
        return {
          content: [{ type: "text", text: message }],
          isError: true,
          details: {
            continued: false,
            reason: result.reason,
            agentId: params.agent_id,
          },
        };
      }

      return {
        content: [
          {
            type: "text",
            text: formatSubagentContinueMessage(result.agent),
          },
        ],
        details: {
          continued: true,
          ...buildSubagentSpawnDetails(result.agent),
          status: result.agent.status,
        },
      };
    },
    renderCall(_args: unknown, theme: Theme, context: { expanded: boolean }) {
      if (!context.expanded) return new Text("", 0, 0);
      return new Text(
        theme.fg("toolTitle", theme.bold("subagent_continue")),
        0,
        0,
      );
    },
    renderResult(
      result: AgentToolResult<unknown>,
      { expanded, isPartial }: ToolRenderResultOptions,
      theme: Theme,
      context: { isError: boolean },
    ) {
      if (isPartial) {
        return new Text(theme.fg("muted", "🤖🔁 Continuing..."), 0, 0);
      }
      const text = getSubagentSpawnText(result.content as MessageContent);
      const color: ThemeColor = context.isError ? "error" : "toolOutput";
      if (!expanded) {
        const details = result.details as
          | (SubagentSpawnPresentation & { continued?: boolean })
          | undefined;
        if (details?.continued && details.taskTitle) {
          return renderCompactSubagentSpawn(
            details,
            theme,
            TOOL_COLORS,
            "continued",
          );
        }
        const firstLine = text.split("\n")[0] || text;
        return new Text(theme.fg(color, firstLine), 0, 0);
      }
      return new Text(theme.fg(color, text || "(no output)"), 0, 0);
    },
  });

  // Tool: Get live structured status for one or all sub-agents
  pi.registerTool({
    name: "subagent_status",
    label: "Sub-Agent Status",
    description: "Get status of one sub-agent, or all if agent_id omitted.",
    promptGuidelines: [SUBAGENT_NO_POLL_GUIDELINE],
    parameters: {
      type: "object",
      properties: {
        agent_id: {
          type: "string",
          description: "Agent ID (omit for all)",
        },
      },
      required: [],
    } as any,
    async execute(
      toolCallId,
      params: { agent_id?: string },
      signal,
      onUpdate,
      ctx,
    ) {
      if (params.agent_id) {
        const agent = activeAgents.get(params.agent_id);
        const closed = recentFleetAgents.get(params.agent_id);
        if (!agent && closed?.closeReason === "pi_quit") {
          const stopped = {
            found: true,
            agent: {
              id: closed.id,
              agentType: closed.agentType,
              taskTitle: closed.taskTitle,
              status: "stopped with Pi, can be continued",
            },
          };
          return {
            content: [{ type: "text", text: JSON.stringify(stopped, null, 2) }],
            details: stopped,
          };
        }
        if (!agent) {
          const notFound = {
            found: false,
            error: {
              code: "not_found",
              message: `Sub-agent ${params.agent_id} not found`,
              agentId: params.agent_id,
            },
          };

          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(notFound, null, 2),
              },
            ],
            isError: true,
            details: notFound,
          };
        }

        const targeted = {
          found: true,
          agent: buildAgentStatusSnapshot(agent),
        };

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(targeted, null, 2),
            },
          ],
          details: targeted,
        };
      }

      const stoppedWithPi = Array.from(recentFleetAgents.values())
        .filter((agent) => agent.closeReason === "pi_quit")
        .map(({ id, agentType, taskTitle }) => ({ id, agentType, taskTitle }));
      const status = {
        summary: buildStatusSummary(),
        agents: Array.from(activeAgents.values()).map((agent) =>
          buildCompactAgentStatusSnapshot(agent),
        ),
        ...(stoppedWithPi.length > 0 ? { stoppedWithPi } : {}),
      };

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(status, null, 2),
          },
        ],
        details: status,
      };
    },
  });

  // Tool: Steer a running sub-agent
  pi.registerTool({
    name: "subagent_steer",
    label: "Steer Sub-Agent",
    description:
      "Guide a running sub-agent or `all`; prefer steering over replacing one making progress.",
    parameters: {
      type: "object",
      properties: {
        agent_id: {
          type: "string",
          description: "Agent ID or `all`",
        },
        text: {
          type: "string",
          description: "Guidance",
        },
      },
      required: ["agent_id", "text"],
    } as any,
    renderCall(_args, theme, context) {
      if (!context.expanded) return new Text("", 0, 0);
      return new Text(
        theme.fg("toolTitle", theme.bold("subagent_steer")),
        0,
        0,
      );
    },
    renderResult(result, { expanded, isPartial }, theme, context) {
      if (isPartial) {
        return new Text(theme.fg("muted", "🤖🛞 Steering..."), 0, 0);
      }
      return renderSubagentSteerResult(
        result,
        expanded,
        theme,
        context.isError,
      );
    },
    async execute(
      toolCallId,
      params: { agent_id: string; text: string },
      signal,
      onUpdate,
      ctx,
    ) {
      if (params.agent_id === "all") {
        const summary = steerAllSubAgents(params.text);
        return {
          content: [
            {
              type: "text",
              text: formatSteerAllSummary(summary, params.text),
            },
          ],
          isError: summary.targeted === 0 || summary.sent === 0,
          details: {
            all: true,
            ...summary,
            guidance: params.text.trim(),
          },
        };
      }

      const result = steerSubAgent(params.agent_id, params.text);

      if (!result.ok) {
        const message =
          result.reason === "idle"
            ? `Sub-agent ${params.agent_id} is idle. Use subagent_continue to send a follow-up task.`
            : result.reason === "already_finished"
              ? `Sub-agent ${params.agent_id} already finished. Start a new one to continue.`
              : result.reason === "stdin_unavailable"
                ? `Sub-agent ${params.agent_id} cannot receive messages right now.`
                : result.reason === "empty_message"
                  ? "Message text cannot be empty"
                  : `Sub-agent ${params.agent_id} not found`;

        return {
          content: [
            {
              type: "text",
              text: message,
            },
          ],
          isError: true,
          details: {
            sent: false,
            reason: result.reason,
            agentId: params.agent_id,
            guidance: params.text.trim(),
          },
        };
      }

      const sentText = params.text.trim();

      return {
        content: [
          {
            type: "text",
            text: `Sent guidance to sub-agent ${params.agent_id}: ${sentText}`,
          },
        ],
        details: {
          sent: true,
          agentId: params.agent_id,
          message: sentText,
          guidance: sentText,
        },
      };
    },
  });

  // Tool: Ask a running sub-agent for one brief progress report
  pi.registerTool({
    name: "subagent_checkin",
    label: "Check In With Sub-Agent",
    description:
      "Request one brief progress report from a running sub-agent (arrives async; agent keeps working; not for polling).",
    parameters: {
      type: "object",
      properties: {
        agent_id: {
          type: "string",
          description: "Running agent ID",
        },
      },
      required: ["agent_id"],
    } as any,
    async execute(
      toolCallId,
      params: { agent_id: string },
      signal,
      onUpdate,
      ctx,
    ) {
      const result = checkinSubAgent(params.agent_id);
      if (!result.ok) {
        const message =
          result.reason === "not_found"
            ? `Sub-agent ${params.agent_id} not found.`
            : result.reason === "already_finished"
              ? `Sub-agent ${params.agent_id} already submitted its final result or finished.`
              : result.reason === "idle"
                ? `Sub-agent ${params.agent_id} is idle. Use subagent_continue to send a follow-up task.`
                : result.reason === "checkin_pending"
                  ? `Sub-agent ${params.agent_id} already has a pending check-in. Use subagent_steer if it ignored the request.`
                  : result.reason === "unsupported"
                    ? `Sub-agent ${params.agent_id} cannot receive check-ins.`
                    : `Sub-agent ${params.agent_id} cannot receive a check-in right now.`;
        return {
          content: [{ type: "text", text: message }],
          isError: true,
          details: {
            requested: false,
            reason: result.reason,
            agentId: params.agent_id,
          },
        };
      }

      return {
        content: [
          {
            type: "text",
            text: `Requested a check-in from sub-agent ${params.agent_id}. Its report will arrive as a message; continue with other work.`,
          },
        ],
        details: {
          requested: true,
          agentId: params.agent_id,
        },
      };
    },
  });

  // Tool: Kill a specific sub-agent
  pi.registerTool({
    name: "subagent_kill",
    label: "Kill Sub-Agent",
    description: "Kill a running sub-agent.",
    parameters: {
      type: "object",
      properties: {
        agent_id: {
          type: "string",
          description: "Agent ID",
        },
      },
      required: ["agent_id"],
    } as any,
    async execute(
      toolCallId,
      params: { agent_id: string },
      signal,
      onUpdate,
      ctx,
    ) {
      const result = killSubAgent(params.agent_id);
      if (!result.ok) {
        const message =
          result.reason === "already_finished"
            ? `Sub-agent ${params.agent_id} already finished. Use prune if you want to remove it from tracking.`
            : `Sub-agent ${params.agent_id} not found`;

        return {
          content: [
            {
              type: "text",
              text: message,
            },
          ],
          isError: true,
          details: {
            killed: false,
            reason: result.reason,
            agentId: params.agent_id,
          },
        };
      }

      return {
        content: [
          {
            type: "text",
            text: `Killed sub-agent ${params.agent_id}`,
          },
        ],
        details: {
          killed: true,
          agentId: params.agent_id,
        },
      };
    },
  });

  // Tool: List configured sub-agent types from settings
  pi.registerTool({
    name: "subagent_list_types",
    label: "List Sub-Agent Types",
    description: "List available sub-agent types, models, and usage notes.",
    parameters: {
      type: "object",
      properties: {},
      required: [],
    } as any,
    async execute(
      toolCallId,
      params: Record<string, never>,
      signal,
      onUpdate,
      ctx,
    ) {
      const entries = getConfiguredAgentEntries(ctx);

      if (entries.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: NO_AGENT_TYPES_MESSAGE,
            },
          ],
          isError: true,
          details: { agents: [] },
        };
      }

      const lines = entries.map(({ name, profile }) => {
        const whenToUse = profile.whenToUse || "(not provided)";
        const model = profile.model || "inherit";
        const thinkingLevel = profile.thinkingLevel || "inherit";
        const reusable = isReusableType(profile);
        const toolLines = [
          ...(profile.tools?.length
            ? [`\n  tools: ${profile.tools.join(", ")}`]
            : []),
          ...(profile.excludeTools?.length
            ? [`\n  excludeTools: ${profile.excludeTools.join(", ")}`]
            : []),
          ...(profile.extraArgs
            ? [`\n  extraArgs: ${profile.extraArgs.join(" ")}`]
            : []),
        ].join("");
        return `- ${name}\n  model: ${model}\n  thinkingLevel: ${thinkingLevel}\n  reusable: ${reusable}${toolLines}\n  whenToUse: ${whenToUse}`;
      });

      return {
        content: [
          {
            type: "text",
            text: `Available sub-agent types:\n${lines.join("\n")}`,
          },
        ],
        details: {
          agents: entries.map(({ name, profile }) => ({
            name,
            model: profile.model ?? "inherit",
            thinkingLevel: profile.thinkingLevel || "inherit",
            reusable: isReusableType(profile),
            ...(profile.tools ? { tools: profile.tools } : {}),
            ...(profile.excludeTools
              ? { excludeTools: profile.excludeTools }
              : {}),
            ...(profile.extraArgs ? { extraArgs: profile.extraArgs } : {}),
            whenToUse: profile.whenToUse,
          })),
        },
      };
    },
  });

  pi.on("agent_start", () => {
    lastRunPrompt = undefined;
  });
  pi.on("agent_end", (_event, ctx) => {
    const model = getCurrentModelReference(ctx);
    lastRunPrompt = model
      ? {
          sessionId: ctx.sessionManager.getSessionId(),
          model,
          systemPrompt: ctx.getSystemPrompt(),
        }
      : undefined;
  });

  // Preserve the fleet across extension reloads while surfacing queued
  // completion messages only after reload startup has finished.
  pi.on("resources_discover", async (event) => {
    if (event.reason !== "reload" || !persistedState.reloading || !currentCtx) {
      return;
    }
    clearReloadFlushTimer();
    const timer = setTimeout(() => {
      if (persistedState.reloadFlushTimer !== timer) return;
      finishReloadAdoption(false);
    }, 0);
    timer.unref?.();
    persistedState.reloadFlushTimer = timer;
  });

  // Clean up on shutdown. Reloads keep child processes alive for the next
  // extension instance; other shutdown reasons discard or replace the session.
  pi.on("session_shutdown", async (event) => {
    currentCtx = null;
    lastRunPrompt = undefined;
    if (event.reason === "reload") {
      persistedState.reloading = true;
      persistedState.sendCompletionMessage = null;
      persistedState.updateSubAgentStatus = null;
      clearReloadFlushTimer();
      scheduleReloadWatchdog();
      return;
    }
    clearReloadWatchdog();
    clearReloadFlushTimer();
    persistedState.reloading = false;
    persistedState.sendCompletionMessage = null;
    persistedState.updateSubAgentStatus = null;
    stopAllAgents(`interrupted by session ${event.reason}`);
    persistedState.openAgentsFile = undefined;
  });

  // Set up status on session start
  pi.on("session_start", async (event, ctx) => {
    currentCtx = ctx;
    persistedState.updateSubAgentStatus = syncSubAgentStatus;

    if (event.reason === "reload" && persistedState.reloading) {
      clearReloadWatchdog();
      clearReloadFlushTimer();
      const timer = setTimeout(() => {
        if (persistedState.reloadFlushTimer !== timer) return;
        finishReloadAdoption(true);
      }, reloadFlushFallbackMs);
      timer.unref?.();
      persistedState.reloadFlushTimer = timer;
      // Also after an update from a version that did not save open agents.
      persistedState.openAgentsFile = getOpenAgentsFile(ctx);
      try {
        refreshConfiguredAgents(ctx.cwd, projectSettingsAreTrusted(ctx));
        enforceIdleSubagentLimit();
      } finally {
        updateSubAgentStatus();
      }
      return;
    }

    clearReloadWatchdog();
    clearReloadFlushTimer();
    if (persistedState.reloading) {
      stopAllAgents(`interrupted by session ${event.reason}`);
    }
    persistedState.openAgentsFile = getOpenAgentsFile(ctx);
    restoreOpenAgents();
    persistedState.reloading = false;
    persistedState.sendCompletionMessage = localSendCompletionMessage;
    refreshConfiguredAgents(ctx.cwd, projectSettingsAreTrusted(ctx));
    updateSubAgentStatus();
  });

  // Clear subagents when a new session is created (/new command)
  // Use session_before_switch to clean up in the OLD session before switching
  pi.on("session_before_switch", async (event) => {
    if (event.reason === "new") {
      clearReloadWatchdog();
      clearReloadFlushTimer();
      persistedState.pendingCompletions.length = 0;
      if (currentCtx) {
        if (persistedState.reloading) {
          persistedState.sendCompletionMessage = localSendCompletionMessage;
          persistedState.updateSubAgentStatus = syncSubAgentStatus;
        }
        persistedState.reloading = false;
      }
      // Kill any remaining processes and clear the list
      stopAllAgents("interrupted by /new");
      // Another extension may still cancel /new, and the session goes on.
      restoreOpenAgents();
      updateSubAgentStatus();
    }
  });
}

export const __test = {
  resetState({ keepSpawnProcess = false } = {}) {
    lastRunPrompt = undefined;
    clearReloadWatchdog();
    clearReloadFlushTimer();
    for (const [, agent] of activeAgents) {
      clearSubAgentTimeout(agent);
      clearSubAgentShutdown(agent);
    }
    activeAgents.clear();
    recentFleetAgents.clear();
    persistedState.nextAgentId = 1;
    persistedState.openAgentsFile = undefined;
    persistedState.nextIdleSequence = 1;
    persistedState.reloading = false;
    persistedState.sendCompletionMessage = null;
    persistedState.updateSubAgentStatus = syncSubAgentStatus;
    persistedState.pendingCompletions.length = 0;
    configuredAgents = {};
    hasAgentConfiguration = false;
    hideDefaultSubagentFooter = false;
    maxActiveSubagents = undefined;
    maxIdleSubagents = DEFAULT_MAX_IDLE_SUBAGENTS;
    defaultTimeoutSeconds = 600;
    allowNestedSubagents = false;
    allowForkSubagent = true;
    reloadWatchdogMs = 60_000;
    reloadFlushFallbackMs = 1_000;
    if (!keepSpawnProcess) spawnProcess = spawn;
    currentCtx = null;
  },

  getAgent: (id: string) => activeAgents.get(id),
  forgetOpenAgentsFile() {
    persistedState.openAgentsFile = undefined;
  },

  extractAssistantMessageText,
  handleSubAgentEvent,
  settleSubAgent,
  continueSubAgent,
  checkinSubAgent,
  getActiveAgentCount,
  recordActivity,
  terminateSubAgentWithoutNotification,
  formatContextTokens,
  normalizeThinkingLevel,
  resolveThinkingLevel,
  deepMergeRecords,
  getPiSubagentSettings,
  buildSubAgentArgs,
  isToolAvailable,
  getStatusText,
  updateSubAgentStatus,

  setDefaultTimeoutSeconds(seconds: number | undefined) {
    defaultTimeoutSeconds = seconds;
  },

  setMaxActiveSubagents(max: number | undefined) {
    maxActiveSubagents = max;
  },

  setMaxIdleSubagents(max: number | undefined) {
    maxIdleSubagents = max ?? DEFAULT_MAX_IDLE_SUBAGENTS;
  },

  setTimeoutEscalationDelayMs(delayMs: number) {
    timeoutEscalationDelayMs = delayMs;
  },

  setReloadWatchdogMs(ms: number) {
    reloadWatchdogMs = ms;
  },

  setReloadFlushFallbackMs(ms: number) {
    reloadFlushFallbackMs = ms;
  },

  setCompletionSender(
    sender:
      | ((
          content: string,
          details?: Record<string, unknown>,
          options?: { triggerTurn?: boolean },
        ) => void)
      | null,
  ) {
    persistedState.sendCompletionMessage = sender;
  },

  addMockAgent(id: string, overrides: Partial<SubAgent> = {}) {
    const noop = () => {};
    const mockProcess = {
      kill: noop,
      stdin: {
        destroyed: false,
        write: noop,
        end: noop,
      },
    } as unknown as ChildProcess;

    const agent: SubAgent = {
      id,
      process: mockProcess,
      task: "test task",
      taskTitle: "test task",
      thinkingLevel: "off",
      status: "running",
      activity: [],
      currentResponsePreview: "",
      startTime: Date.now(),
      lastActivity: Date.now(),
      receivedEvent: true,
      ...overrides,
    };

    if (agent.status === "idle" && agent.idleSequence === undefined) {
      agent.idleSequence = persistedState.nextIdleSequence++;
    }
    activeAgents.set(id, agent);
    return agent;
  },

  scheduleSubAgentTimeout,
  notifyAgentCompletion,
  createFleetDataSource,
  setSpawnProcess(processSpawner: typeof spawn) {
    spawnProcess = processSpawner;
  },
};

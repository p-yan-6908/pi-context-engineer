/**
 * pi-context-engineer — model-boundary context optimization.
 *
 * Initial model-facing results are budgeted, summarized, or offloaded with
 * exact recovery. Already-exposed messages and all internal Fabric values
 * remain untouched. Search semantics belong to Pi/Fabric, not this extension.
 * ctx_read, ctx_summarize and ctx_offload provide explicit selection,
 * compression and storage.
 */

import { createHash } from "node:crypto";
import { readFileSync, existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type, type TSchema } from "typebox";
import { ContextStore, DEFAULT_CONTEXT_STORE_TTL_MS, MAX_CONTEXT_STORE_BYTES, redactSecrets } from "./store.js";
import { analyzePayload, buildPreview, compactErrorOutput, isVerboseEditAcknowledgement, type AnalyzedPayload } from "./preview.js";
import { ceTools, isErrorResult, NESTED_READ_BUDGET_BYTES, type ToolContext } from "./tools.js";
import {
  enableFabricContextReadForChild,
  FABRIC_CONTEXT_READ_TOOL,
  FABRIC_DEFAULT_MAX_OUTPUT_CHARS,
  fabricOutputBudgetTokens,
  hasFabricFullOutputNotice,
  hasPiSpilledOutputNotice,
  parseCodeOptionsMaxOutputTokens,
  readFabricFullOutput,
  readPiSpilledFullOutput,
} from "./compat/fabric.js";
import { ContextTelemetry, REPEATED_OFFLOADED_CALL_NOTE, type ContextSummary, type NextCallFollowUp, type ReadTelemetry } from "./telemetry.js";
import { FabricExecutionScopes } from "./execution-scope.js";
export { projectToolResult } from "./projection.js";
// ---- Config ----

interface CeConfig {
  enabled?: boolean;
  /** UTF-8 bytes before text results are auto-offloaded. Default: 16384. */
  readOffloadThreshold?: number;
  /** Soft aggregate budget for newly exposed text per model turn; 0 disables it. */
  turnBudgetBytes?: number;
  /** Minimum UTF-8 byte reduction before automatic replacement. Default: 256. */
  minimumSavingsBytes?: number;
  /** UTF-8 bytes before a model-boundary error is compacted. Default: 4096. */
  errorCompactionThreshold?: number;
  /** Maximum UTF-8 bytes retained by a compacted error. Default: 4096. */
  errorCompactionPreviewBytes?: number;
  /** Compact successful 2 KB+ edit envelopes while keeping their exact output addressable. */
  compactEditResults?: boolean;
  /** Show an activation notification at each session start. Default: false. */
  notifyOnStart?: boolean;
  /** UTF-8 preview budget retained in an offload handle message. Default: 2048. */
  offloadPreviewBytes?: number;
  /** Optional maximum bytes retained by the context store. */
  storeMaxBytes?: number;
  /** Optional age limit for stored payloads. */
  storeTtlMs?: number;
}

/** Settings earlier versions read. Reported so a stale config is not silently ignored. */
const REMOVED_CONFIG_KEYS = [
  "strict", "blockUnboundedReturns", "maxReturnTokens", "maxUnprocessedToolCalls", "quantitativePolicy", "policy",
  "runtimeAdvisoryThreshold", "resultPolicy", "compactStaleResults", "nestedResultThreshold",
];

/** Load config without throwing; bad JSON and removed settings become warnings surfaced by /ce settings. */
function loadConfigWithWarnings(cwd: string): { config: CeConfig; warnings: string[] } {
  const warnings: string[] = [];
  const configPath = resolve(cwd, ".pi", "context-engineer.json");
  if (!existsSync(configPath)) return { config: {}, warnings };
  let parsed: CeConfig;
  try {
    parsed = JSON.parse(readFileSync(configPath, "utf-8")) as CeConfig;
  } catch {
    warnings.push(`Ignored invalid JSON in ${configPath}; using defaults. Fix the file to clear this warning.`);
    return { config: {}, warnings };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    warnings.push(`Ignored ${configPath}: it must contain a JSON object; using defaults.`);
    return { config: {}, warnings };
  }
  const removed = REMOVED_CONFIG_KEYS.filter((key) => Object.hasOwn(parsed, key));
  if (removed.length > 0) {
    warnings.push(`Ignored removed setting${removed.length === 1 ? "" : "s"}: ${removed.join(", ")}.` +
      (removed.includes("policy") || removed.includes("quantitativePolicy") ? " readOffloadThreshold sets the offload budget." : ""));
  }
  return { config: parsed, warnings };
}

function describeBoundedClamp(name: string, value: unknown, effective: number, minimum: number): string | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return `${name} is not numeric; using ${effective} bytes.`;
  if (Math.floor(parsed) !== parsed) return `${name} floored to ${effective} bytes (~${Math.ceil(effective / 4)} tokens ASCII-biased).`;
  if (parsed < minimum) return `${name} clamped to ${effective} bytes (~${Math.ceil(effective / 4)} tokens ASCII-biased).`;
  return undefined;
}

function collectBoundedWarnings(cfg: CeConfig): string[] {
  const warnings: string[] = [];
  const push = (msg: string | undefined): void => { if (msg) warnings.push(msg); };
  push(describeBoundedClamp("readOffloadThreshold", cfg.readOffloadThreshold, effectiveOffloadThreshold(cfg), 256));
  push(describeBoundedClamp("turnBudgetBytes", cfg.turnBudgetBytes, boundedNumber(cfg.turnBudgetBytes, 0), 0));
  push(describeBoundedClamp("minimumSavingsBytes", cfg.minimumSavingsBytes, boundedNumber(cfg.minimumSavingsBytes, 256, 1), 1));
  for (const name of ["turnBudgetBytes", "minimumSavingsBytes"] as const) {
    if (typeof cfg[name] === "number" && cfg[name]! > 1_000_000_000) push(`${name} clamped to 1000000000 bytes.`);
  }
  push(describeBoundedClamp("errorCompactionThreshold", cfg.errorCompactionThreshold, boundedNumber(cfg.errorCompactionThreshold, 4096, 256), 256));
  push(describeBoundedClamp("errorCompactionPreviewBytes", cfg.errorCompactionPreviewBytes, boundedNumber(cfg.errorCompactionPreviewBytes, 4096, 256, 64_000), 256));
  push(describeBoundedClamp("offloadPreviewBytes", cfg.offloadPreviewBytes, boundedNumber(cfg.offloadPreviewBytes, 2048, 256, 4096), 256));
  // Upper clamps (1B / 64K / 4K caps) also surface so silent shrinking is visible.
  if (typeof cfg.readOffloadThreshold === "number" && cfg.readOffloadThreshold > 1_000_000_000) warnings.push(`readOffloadThreshold clamped to 1000000000 bytes (~250000000 tokens ASCII-biased).`);
  if (typeof cfg.errorCompactionPreviewBytes === "number" && cfg.errorCompactionPreviewBytes > 64_000) warnings.push(`errorCompactionPreviewBytes clamped to 64000 bytes.`);
  if (typeof cfg.offloadPreviewBytes === "number" && cfg.offloadPreviewBytes > 4096) warnings.push(`offloadPreviewBytes clamped to 4096 bytes.`);
  return warnings;
}

/** UTF-8 bytes before a text result is offloaded: about 4K tokens of ASCII. */
const DEFAULT_OFFLOAD_BYTES = 16_384;

function effectiveOffloadThreshold(cfg: CeConfig): number {
  return boundedNumber(cfg.readOffloadThreshold, DEFAULT_OFFLOAD_BYTES, 256);
}

function boundedNumber(value: unknown, fallback: number, minimum = 0, maximum = 1_000_000_000): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(minimum, Math.min(maximum, Math.floor(parsed))) : fallback;
}

/** Optional on older Pi SDK types; current native tool events supply it. */
function eventParent(event: unknown): string | undefined {
  const parent = (event as { parentToolCallId?: unknown }).parentToolCallId;
  return typeof parent === "string" && parent.length > 0 ? parent : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

/** The output budget a call set itself, in tokens of four bytes: Fovea's maxTokens, fabric_exec's maxOutputTokens, or codemode's @options max_output_tokens. */
function callOutputBudget(toolName: string, input: Record<string, unknown>): number | undefined {
  if (/^(?:fovea_|extensions\.fovea_)/.test(toolName)) return typeof input.maxTokens === "number" ? input.maxTokens : undefined;
  if (toolName === "fabric_exec") return fabricOutputBudgetTokens(input);
  if (toolName === "codemode") return parseCodeOptionsMaxOutputTokens(input.code);
  return undefined;
}

function inputHint(input: Record<string, unknown>): string {
  return String(input.path ?? input.pattern ?? input.command ?? input.script ?? input.code ?? input.query ?? "result");
}

function strategyForTool(toolName: string): "WRITE" | "SELECT" | "COMPRESS" | "PASS" {
  if (/offload/.test(toolName)) return "WRITE";
  if (/read|grep|fovea|select/.test(toolName)) return "SELECT";
  if (/summar|compress/.test(toolName)) return "COMPRESS";
  return "PASS";
}

type ReadSurface = "model" | "fabric" | "codemode";

function readToolForSurface(surface: ReadSurface): string {
  if (surface === "fabric") return "extensions.ctx_read";
  if (surface === "codemode") return "tools.ctx_read";
  return "ctx_read";
}

function readRecipe(id: string, surface: ReadSurface): string {
  return `${readToolForSurface(surface)}({ id: "${id}", offset: 0, length: 2048 })`;
}

/** TypeBox schema for one JSON-schema property of a CE tool definition. */
function propertySchema(schema: Record<string, unknown>): TSchema {
  const options = typeof schema.description === "string" ? { description: schema.description } : {};
  if (Array.isArray(schema.anyOf)) return Type.Union(schema.anyOf.map((member) => propertySchema(member as Record<string, unknown>)), options);
  if (Array.isArray(schema.enum) && schema.enum.length > 0 && schema.enum.every((value) => typeof value === "string" || typeof value === "number" || typeof value === "boolean")) {
    return Type.Union(schema.enum.map((value) => Type.Literal(value as string | number | boolean)), options);
  }
  switch (schema.type) {
    case "string": return Type.String(options);
    case "integer": return Type.Integer(options);
    case "boolean": return Type.Boolean(options);
    case "array": return Type.Array(propertySchema((schema.items ?? {}) as Record<string, unknown>), options);
    default: return Type.Any(options);
  }
}

/** Where a model-boundary ctx_read selection sits in its handle. */
function readHeader(read: Record<string, unknown>): string {
  const range = (total: unknown): string => `bytes ${read.offset}-${Number(read.offset) + Number(read.bytesRead)} of ${total}`;
  const where = typeof read.jsonPath === "string" ? `${read.jsonPath} (${read.selectedType})`
    : typeof read.section === "string" ? `section ${JSON.stringify(read.section)}, ${range(read.sectionBytes)}`
    : typeof read.offset === "number" ? range(read.totalBytes)
    : `searched ${read.totalBytes} bytes`;
  return `[ctx_read "${read.id}": ${where}]`;
}

/** The selection alone, without the paging note a ranged read appends for the model. */
function selectedText(read: Record<string, unknown>): string {
  const content = String(read.content ?? "");
  return read.truncated && typeof read.offset === "number" && typeof read.bytesRead === "number"
    ? Buffer.from(content, "utf8").subarray(0, read.bytesRead).toString("utf8")
    : content;
}

function withoutContent(read: Record<string, unknown>): Record<string, unknown> {
  const { content: _content, ...metadata } = read;
  return metadata;
}

/** The access mode, start and match count of a ctx_read, never its query. */
function readRecord(read: Record<string, unknown>): ReadTelemetry {
  const mode = typeof read.jsonPath === "string" ? "jsonPath"
    : typeof read.section === "string" ? "section"
    : typeof read.totalMatches === "number" ? "query"
    : "range";
  return {
    mode,
    ...(mode === "range" && typeof read.offset === "number" ? { offset: read.offset } : {}),
    ...(mode === "query" ? { matches: read.totalMatches as number } : {}),
  };
}

function formatReads(reads: ContextSummary["offloadFollowUp"]["reads"]): string {
  const total = reads.range + reads.query + reads.section + reads.jsonPath;
  return `ctx_read calls: ${total} (${reads.inProgram} in programs) — range ${reads.range} (${reads.rangeFromStart} from offset 0), ` +
    `query ${reads.query} (${reads.queryMisses} without matches), section ${reads.section}, jsonPath ${reads.jsonPath}`;
}

type IncompleteOutputKind = false | "fabric" | "spilled";

function formatHandleText(
  id: string,
  bytes: number,
  payload: AnalyzedPayload,
  previewBytes: number,
  surface: ReadSurface = "model",
  readsHandles: false | { keepInlineTokens?: number; keepInlineCodemodeTokens?: number } = false,
  repeated = false,
  incompleteOutput: IncompleteOutputKind = false,
): string {
  // Repeated handles need a working recipe, not another outline or redaction pass.
  const preview = repeated ? undefined : buildPreview(payload, previewBytes);
  const tool = readToolForSurface(surface);
  let args = `offset: ${preview?.readFrom ?? 0}, length: 4096`;
  if (payload.contentType === "json") {
    const value = payload.json;
    const firstKey = value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value)[0] : undefined;
    const blocks = firstKey === "textBlocks" ? asRecord(value)?.textBlocks : undefined;
    const path = Array.isArray(blocks) && typeof asRecord(blocks[0])?.text === "string" ? "$.textBlocks[0].text"
      : Array.isArray(value) && value.length ? "$[0]"
      : firstKey !== undefined ? `$[${JSON.stringify(firstKey)}]` : "$";
    args = `jsonPath: ${JSON.stringify(path)}`;
  } else if (payload.fabric) {
    args = `section: ${JSON.stringify(payload.fabric.sections[0].name)}`;
  }
  const call = `${tool}({ id: ${JSON.stringify(id)}, ${args} })`;
  const readLine = surface === "fabric" ? `(await ${call}).text` : surface === "codemode" ? `await ${call}` : call;
  const status = incompleteOutput === "fabric"
    ? `${repeated ? "; already introduced this session" : ""}; only Fabric's truncated output was stored; full output artifact unavailable or rejected`
    : incompleteOutput === "spilled"
      ? `${repeated ? "; already introduced this session" : ""}; only truncated output was stored; full output file unavailable or rejected`
      : repeated ? "; already introduced this session" : "; full result stored; read instead of re-running";
  const inlineBudgetHint = readsHandles
    ? readsHandles.keepInlineTokens
      ? `, or set maxOutputTokens: ${readsHandles.keepInlineTokens} to keep a result this size inline`
      : readsHandles.keepInlineCodemodeTokens
        ? `, or start the script with // @options: {"max_output_tokens": ${readsHandles.keepInlineCodemodeTokens}} to keep a result this size inline`
        : ""
    : "";
  return `[offloaded to handle "${id}" — ${bytes} bytes${status}.]\n` +
    `Read: ${readLine}\n` +
    (readsHandles ? `This program read stored handles: filter inside the program and return only the selection or a digest${inlineBudgetHint}.\n` : "") +
    (preview ? `Preview:\n${redactSecrets(preview.text)}` : "");
}

// ---- Extension setup ----

export default function contextEngineer(pi: ExtensionAPI): void {
  const initialConfig = loadConfigWithWarnings(process.cwd()).config;
  const fabricContextRead = enableFabricContextReadForChild(initialConfig.enabled !== false);
  // The read path a handle for this result can name, or undefined when this
  // process has none; an unreadable handle would turn offload into data loss.
  // Pi's --tools allowlist also governs extension tools.
  const readSurfaceFor = (toolName: string): ReadSurface | undefined => {
    if (toolName === "fabric_exec") return fabricContextRead ? "fabric" : undefined;
    const active = pi.getActiveTools?.();
    if (toolName === "codemode") {
      return !active || active.includes(FABRIC_CONTEXT_READ_TOOL) ? "codemode" : undefined;
    }
    if (!active || active.includes(FABRIC_CONTEXT_READ_TOOL)) return "model";
    return fabricContextRead && active.includes("fabric_exec") ? "fabric" : undefined;
  };
  const configCache = new Map<string, { mtimeMs: number; config: CeConfig; warnings: string[] }>();

  const configFor = (cwd: string): CeConfig => configWithWarnings(cwd).config;

  const configWithWarnings = (cwd: string): { config: CeConfig; warnings: string[] } => {
    const configPath = resolve(cwd, ".pi", "context-engineer.json");
    let mtimeMs = -1;
    try { mtimeMs = statSync(configPath).mtimeMs; } catch { /* no project config */ }
    const hit = configCache.get(cwd);
    if (hit?.mtimeMs === mtimeMs) return { config: hit.config, warnings: hit.warnings };
    const { config, warnings: loadWarnings } = loadConfigWithWarnings(cwd);
    const warnings = [...loadWarnings, ...collectBoundedWarnings(config)];
    configCache.set(cwd, { mtimeMs, config, warnings });
    return { config, warnings };
  };

  const configWarningsFor = (cwd: string): string[] => configWithWarnings(cwd).warnings;

  // Native Pi executeTool supplies parentToolCallId; legacy Fabric uses fabric_.
  // Track only explicit lineage, never the presence of another running program.
  const fabricExecutions = new FabricExecutionScopes();
  const turnExposure = new Map<string, number>();
  const turnSeq = new Map<string, number>();
  const sawTurnStart = new Set<string>();
  const remainingTurnBytes = (cwd: string, cfg: CeConfig): number => {
    const budget = boundedNumber(cfg.turnBudgetBytes, 0);
    return budget > 0 ? Math.max(0, budget - (turnExposure.get(cwd) ?? 0)) : Infinity;
  };
  const seenNotices = new Set<string>();
  const noticeKey = (cwd: string, id: string): string => `${cwd}\0${id}`;
  const rememberNotice = (cwd: string, id: string): void => {
    seenNotices.add(noticeKey(cwd, id));
    if (seenNotices.size > 1024) seenNotices.delete(seenNotices.values().next().value!);
  };
  pi.on("turn_start", async (_event, ctx) => {
    turnExposure.delete(ctx.cwd);
    turnSeq.set(ctx.cwd, (turnSeq.get(ctx.cwd) ?? 0) + 1);
    sawTurnStart.add(ctx.cwd);
  });
  // fabric_exec / codemode calls whose program reads handles; see formatHandleText.
  const handleReadingCalls = new Set<string>();
  // Offloaded calls by tool and input. Repeating one suggests the handle went
  // unused; telemetry reports it through offloadFollowUp.
  const offloadedCalls = new Map<string, string>();
  const callKey = (toolName: string, input: unknown): string =>
    createHash("sha256").update(`${toolName}\0${JSON.stringify(input ?? {})}`).digest("hex");
  const rememberOffloadedCall = (toolName: string, input: unknown, handle: string): void => {
    const key = callKey(toolName, input);
    offloadedCalls.delete(key);
    offloadedCalls.set(key, handle);
    if (offloadedCalls.size > 256) offloadedCalls.delete(offloadedCalls.keys().next().value!);
  };
  const telemetry = new ContextTelemetry();
  // Boundary offloads whose next model call is still to come, by workspace,
  // with the tool and turn index that produced each. Whether that call reads
  // the handle is what offloadFollowUp.nextCall reports.
  const awaitingNextCall = new Map<string, Map<string, { tool: string; turn: number }>>();
  const settleNextCall = (cwd: string, handle: string, followUp: NextCallFollowUp): void => {
    const awaiting = awaitingNextCall.get(cwd);
    const pending = awaiting?.get(handle);
    if (pending === undefined) return;
    awaiting!.delete(handle);
    telemetry.record(cwd, {
      strategy: "PASS", tool: pending.tool, handle, mainTokensPrevented: 0, mainTokensInjected: 0, followUp,
      note: followUp === "read" ? "next call read the offloaded handle" : "next call did not read the offloaded handle",
    });
  };
  const storeFor = (cwd: string, cfg: CeConfig): ContextStore => new ContextStore(
    cwd,
    ".pi/context-store",
    { maxBytes: cfg.storeMaxBytes, ttlMs: cfg.storeTtlMs },
  );

  // Compact at tool_result, before first model exposure, never in a context
  // hook after a result has been seen. Rewriting an earlier message invalidates
  // the provider's cached prefix (including all following messages) and can
  // force the agent to reread evidence. Pi's explicit/automatic session
  // compaction remains responsible for shortening accumulated history.

  // Track each fabric_exec so tool_result can tell its final result from the
  // nested results its program consumes.

  pi.on("tool_call", async (event, ctx) => {
    fabricExecutions.observeCall(event.toolCallId, eventParent(event), event.toolName);
    if (fabricExecutions.isNestedToolResult(event.toolCallId, eventParent(event))) return undefined;
    const awaiting = awaitingNextCall.get(ctx.cwd);
    if (awaiting?.size) {
      const called = JSON.stringify(event.input ?? {});
      const currentTurn = turnSeq.get(ctx.cwd) ?? 0;
      const trackTurns = sawTurnStart.has(ctx.cwd);
      for (const [pending, info] of [...awaiting.entries()]) {
        if (called.includes(pending)) {
          settleNextCall(ctx.cwd, pending, "read");
        } else if (!trackTurns || info.turn !== currentTurn) {
          // A sibling call emitted in the same turn ran before the model saw
          // the offload notice; wait for the next turn before marking "other".
          settleNextCall(ctx.cwd, pending, "other");
        }
      }
    }
    const handle = offloadedCalls.get(callKey(event.toolName, event.input));
    if (handle && configFor(ctx.cwd).enabled !== false) {
      telemetry.record(ctx.cwd, {
        strategy: "PASS", tool: event.toolName, handle,
        mainTokensPrevented: 0, mainTokensInjected: 0, note: REPEATED_OFFLOADED_CALL_NOTE,
      });
    }
    return undefined;
  });

  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "fabric_exec" && event.toolName !== "codemode") return undefined;

    const cfg = configFor(ctx.cwd);
    if (cfg.enabled === false) return undefined;

    // Current pi-fabric and Pi codemode call this field `code`; accept the
    // older `program` spelling as well for backward compatibility.
    const input = event.input as { code?: unknown; program?: unknown };
    const program = typeof input.code === "string"
      ? input.code
      : typeof input.program === "string"
        ? input.program
        : undefined;
    if (!program || typeof program !== "string") return undefined;

    fabricExecutions.start({
      toolCallId: event.toolCallId,
      workspaceRoot: ctx.cwd,
      startedAt: Date.now(),
    });

    if (/\bctx_read\b/.test(program)) handleReadingCalls.add(event.toolCallId);
    return undefined;
  });

  // A later extension can block the call after this hook. Always close the
  // scope at lifecycle end even when no tool_result fired.
  pi.on("tool_execution_end", async (event) => {
    fabricExecutions.finish(event.toolCallId);
    handleReadingCalls.delete(event.toolCallId);
  });

  // A model-boundary text result over the threshold is stored and replaced
  // by a handle and preview that ctx_read can expand. This covers any tool,
  // including the final result of fabric_exec.

  const PREVIEW_BYTES = 2048;
  const ERROR_COMPACTION_THRESHOLD = 4096;
  const ERROR_COMPACTION_PREVIEW_BYTES = 4096;

  pi.on("tool_result", async (event, ctx) => {
    const nested = fabricExecutions.isNestedToolResult(event.toolCallId, eventParent(event));
    const derivedFrom = nested ? [] : fabricExecutions.takeReadHandles(event.toolCallId);
    const isProgramTool = event.toolName === "fabric_exec" || event.toolName === "codemode";
    if (isProgramTool && !nested) fabricExecutions.finish(event.toolCallId);
    const readsHandles = (isProgramTool && !nested && handleReadingCalls.delete(event.toolCallId)) || derivedFrom.length > 0;
    // Provider proxies are still program data, not model context. Replacing
    // details.result with a handle breaks callers that inspect that value.
    if (nested) return undefined;

    const cfg = configFor(ctx.cwd);
    if (cfg.enabled === false) return undefined;

    const textBlocks = event.content.flatMap((item, index) =>
      item.type === "text" ? [{ index, text: item.text }] : []);
    if (textBlocks.length === 0) return undefined;
    const textBytes = textBlocks.reduce((bytes, block) => bytes + Buffer.byteLength(block.text, "utf8"), 0);
    const existingDetails = asRecord(event.details) ?? {};
    const input = (event.input ?? {}) as Record<string, unknown>;
    const threshold = effectiveOffloadThreshold(cfg);
    const remaining = remainingTurnBytes(ctx.cwd, cfg);
    const overTurnBudget = textBytes > remaining;
    if (Number.isFinite(remaining)) turnExposure.set(ctx.cwd, (turnExposure.get(ctx.cwd) ?? 0) + textBytes);
    const recordPass = (note: string, storeTokensWritten = 0): void => {
      // Helpers record their own exposure in execute; do not count it twice.
      if (event.toolName.startsWith("ctx_")) return;
      telemetry.record(ctx.cwd, {
        strategy: "PASS", tool: event.toolName, sourceBytes: textBytes, visibleBytes: textBytes,
        mainTokensPrevented: 0, mainTokensInjected: Math.ceil(textBytes / 4), storeTokensWritten,
        ...(derivedFrom.length ? { derivedFrom } : {}), note,
      });
    };
    const errorThreshold = boundedNumber(cfg.errorCompactionThreshold, ERROR_COMPACTION_THRESHOLD, 256);
    const errorBudget = Math.min(boundedNumber(cfg.errorCompactionPreviewBytes, ERROR_COMPACTION_PREVIEW_BYTES, 256, 64_000), Math.max(256, remaining));
    const previewBytes = Math.min(boundedNumber(cfg.offloadPreviewBytes, PREVIEW_BYTES, 256, 4096), Math.max(256, remaining - 512));
    const alreadyOffloaded = existingDetails.ce_offloaded === true ||
      (textBlocks.length === 1 && /^\[offloaded to handle "[^"]+"/.test(textBlocks[0].text));
    // A result that fits the output budget its own call set is what the
    // caller asked to see: offloading it would only force a read back.
    // Fabric or Pi truncation notices mean the whole output did not fit.
    const callBudget = callOutputBudget(event.toolName, input);
    const hasSpilledNotice = textBlocks.some((block) => hasPiSpilledOutputNotice(event.toolName, block.text, existingDetails));
    const withinCallBudget = callBudget !== undefined && textBytes <= callBudget * 4 &&
      !textBlocks.some((block) => hasFabricFullOutputNotice(block.text)) && !hasSpilledNotice;
    let inspectedBlock: AnalyzedPayload | undefined;
    const compactEditAck = !event.isError && !alreadyOffloaded && event.toolName !== "ctx_read" &&
      !(withinCallBudget && !overTurnBudget && textBytes >= threshold) &&
      cfg.compactEditResults !== false && textBytes >= 2048 && textBlocks.some(({ text }) => {
        // JSON can spell any character of the success prefix as a Unicode escape.
        if (!text.includes("Successfully ") && !text.includes("\\u")) return false;
        const inspected = analyzePayload(text);
        if (textBlocks.length === 1) inspectedBlock = inspected;
        return isVerboseEditAcknowledgement(inspected);
      });

    if (event.isError ? textBytes < errorThreshold && !overTurnBudget :
      alreadyOffloaded || event.toolName === "ctx_read" || (withinCallBudget && !overTurnBudget) ||
      (!compactEditAck && textBytes < threshold && !overTurnBudget)) {
      recordPass(!event.isError && withinCallBudget && !overTurnBudget && (compactEditAck || textBytes >= threshold)
        ? "kept inline: fits the output budget its call set" : "final result kept inline");
      return undefined;
    }

    const surface = readSurfaceFor(event.toolName);
    if (!surface) {
      recordPass("kept inline: ctx_read is not available in this process");
      return undefined;
    }

    // Fabric and Pi's built-in bash/powershell/codemode truncate oversized
    // output and spill the full text to a temp file; store that full text when
    // available and valid so the handle is complete. Single-text handles
    // otherwise store the exact text. Multi-text handles retain every original
    // text and its content-array position.
    const fabricFullOutput = event.toolName === "fabric_exec" && textBlocks.length === 1
      ? readFabricFullOutput(textBlocks[0].text) : undefined;
    const incompleteFabricOutput = event.toolName === "fabric_exec" && fabricFullOutput === undefined &&
      textBlocks.some((block) => hasFabricFullOutputNotice(block.text));
    const piSpilledRaw = textBlocks.length === 1 && hasSpilledNotice
      ? readPiSpilledFullOutput(event.toolName, textBlocks[0].text, existingDetails) : undefined;
    const piSpilledFullOutput = (() => {
      if (piSpilledRaw === undefined) return undefined;
      if (event.isError && (event.toolName === "bash" || event.toolName === "powershell")) {
        const trailer = /\n\n(Command exited with code \d+[^\n]*)$/.exec(textBlocks[0].text)?.[1];
        if (trailer && !piSpilledRaw.includes(trailer)) return `${piSpilledRaw}\n\n${trailer}`;
      }
      return piSpilledRaw;
    })();
    const incompletePiSpilledOutput = hasSpilledNotice && piSpilledFullOutput === undefined;
    const incompleteOutput: IncompleteOutputKind = incompleteFabricOutput ? "fabric" : incompletePiSpilledOutput ? "spilled" : false;
    const payload = fabricFullOutput ?? piSpilledFullOutput ?? (textBlocks.length === 1 ? textBlocks[0].text : JSON.stringify({ textBlocks }));
    // A spill file or multi-block envelope may differ from the inspected visible text.
    const inspected = inspectedBlock?.data === payload ? inspectedBlock : analyzePayload(payload);
    const key = `${event.toolName}-${inputHint(input)}`.replace(/[^a-z0-9-]/gi, "-").slice(0, 48);
    // Preserve media positions and a bounded allowance of short independent
    // text notes. The handle retains ALL original text blocks with indices.
    const kept = new Set<number>();
    let keptBytes = 0;
    if (!event.isError && textBlocks.length > 1) {
      for (const block of textBlocks) {
        const bytes = Buffer.byteLength(block.text, "utf8");
        if (bytes <= 256 && keptBytes + bytes <= Math.min(512, previewBytes / 4)) {
          kept.add(block.index); keptBytes += bytes;
        }
      }
      if (kept.size === textBlocks.length) {
        kept.delete(textBlocks[0].index);
        keptBytes -= Buffer.byteLength(textBlocks[0].text, "utf8");
      }
    }
    // A handle-reading program that still overflows asked for this text:
    // name the budget that keeps a result this size inline, where the host cap
    // and the turn budget allow it.
    const handleReads = readsHandles && (
      event.toolName === "fabric_exec" && fabricFullOutput === undefined &&
        !incompleteFabricOutput && !overTurnBudget && textBytes <= FABRIC_DEFAULT_MAX_OUTPUT_CHARS
        ? { keepInlineTokens: Math.ceil(textBytes / 4) }
        : event.toolName === "codemode" && piSpilledFullOutput === undefined &&
            !incompletePiSpilledOutput && !overTurnBudget
          ? { keepInlineCodemodeTokens: Math.ceil(textBytes / 4) }
          : {}
    );
    let replacement = "", visibleBytes = 0;
    let offloaded: ReturnType<ContextStore["writeIf"]>;
    try {
      // Admission and commit share the store lock, so a rejected candidate
      // cannot create a blob, refresh an entry, or evict an existing handle.
      offloaded = storeFor(ctx.cwd, cfg).writeIf(key, event.toolName, payload, (candidate) => {
        const recovery = incompleteFabricOutput
          ? `Only Fabric's truncated output was stored; full output artifact unavailable or rejected. Read stored fragment: ${readRecipe(candidate.id, surface)}`
          : incompletePiSpilledOutput
            ? `Only truncated output was stored; full output file unavailable or rejected. Read stored fragment: ${readRecipe(candidate.id, surface)}`
            : `Full original ${textBlocks.length === 1 ? "text" : "text blocks (with original indices)"}: ${readRecipe(candidate.id, surface)}`;
        if (event.isError) {
          const diagnosticText = textBlocks.map((block) => block.text).join("\n");
          const room = errorBudget - Buffer.byteLength(recovery, "utf8") - 1;
          replacement = `${room > 0 ? compactErrorOutput(redactSecrets(diagnosticText), room) + "\n" : ""}${recovery}`;
        } else {
          replacement = formatHandleText(candidate.id, candidate.bytes, inspected, previewBytes, surface,
            handleReads, seenNotices.has(noticeKey(ctx.cwd, candidate.id)), incompleteOutput);
        }
        visibleBytes = Buffer.byteLength(replacement, "utf8") + keptBytes;
        return textBytes - visibleBytes >= boundedNumber(cfg.minimumSavingsBytes, 256, 1);
      }, { skipPreview: true, contentType: inspected.contentType });
    } catch (err) {
      // Storage failure must not hide results of an already executed action.
      telemetry.recordStorageFailure(ctx.cwd, event.toolName, err);
      recordPass("kept inline: storage unavailable");
      return undefined;
    }
    if (!offloaded) {
      recordPass("kept inline: replacement would not save enough bytes");
      return undefined;
    }
    rememberNotice(ctx.cwd, offloaded.id);
    if (Number.isFinite(remaining)) turnExposure.set(ctx.cwd, (turnExposure.get(ctx.cwd) ?? 0) + visibleBytes - textBytes);
    const firstTextIndex = textBlocks.find(block => !kept.has(block.index))!.index;
    const content = event.content.map((item, index) => item.type === "text" && !kept.has(index)
      ? { ...item, text: index === firstTextIndex ? replacement : "" } : item);
    const sourceTokens = Math.ceil(textBytes / 4);
    const visibleTokens = Math.ceil(visibleBytes / 4);
    telemetry.record(ctx.cwd, {
      strategy: event.isError ? "COMPRESS" : "WRITE", tool: event.toolName,
      sourceBytes: textBytes, visibleBytes, mainTokensPrevented: Math.max(0, sourceTokens - visibleTokens),
      mainTokensInjected: visibleTokens, storeTokensWritten: offloaded.estimatedTokens, handle: offloaded.id,
      ...(derivedFrom.length ? { derivedFrom } : {}),
      note: incompleteFabricOutput ? "Fabric output artifact unavailable; stored truncated result"
        : incompletePiSpilledOutput ? "spilled output file unavailable; stored truncated result"
        : event.isError ? "error compacted with exact recovery"
        : compactEditAck ? "verbose successful edit acknowledgement offloaded"
        : fabricFullOutput !== undefined ? "Fabric-truncated result offloaded with its full output"
        : piSpilledFullOutput !== undefined ? "truncated tool result offloaded with its full spilled output"
        : "large final text result offloaded",
    });
    if (!event.isError) rememberOffloadedCall(event.toolName, input, offloaded.id);
    if (!event.isError && !compactEditAck) {
      const pending = awaitingNextCall.get(ctx.cwd) ?? new Map<string, { tool: string; turn: number }>();
      pending.set(offloaded.id, { tool: event.toolName, turn: turnSeq.get(ctx.cwd) ?? 0 });
      awaitingNextCall.set(ctx.cwd, pending);
    }
    // Details are rendering/state data in native Pi and program data in Fabric.
    // Only content crosses the native model boundary; do not destroy details.
    return {
      content,
      details: {
        ...existingDetails,
        ce_offloaded: true, ce_handle: offloaded.id, ce_content_type: offloaded.contentType,
        ce_original_bytes: textBytes, ce_original_tokens: sourceTokens,
        ce_saved_tokens: Math.max(0, sourceTokens - visibleTokens),
        ...(textBlocks.length > 1 ? { ce_text_blocks: textBlocks.length } : {}),
        ...(fabricFullOutput !== undefined ? { ce_fabric_full_output: true } : {}),
        ...(incompleteFabricOutput ? { ce_fabric_output_incomplete: true } : {}),
        ...(piSpilledFullOutput !== undefined ? { ce_spilled_full_output: true } : {}),
        ...(incompletePiSpilledOutput ? { ce_spilled_output_incomplete: true } : {}),
        ...(event.isError ? { ce_error_compacted: true, ce_error_original_bytes: textBytes,
          ce_error_original_tokens: sourceTokens, ce_error_compacted_bytes: visibleBytes } : {}),
        ...(!event.isError && compactEditAck ? { ce_compacted_edit_ack: true } : {}),
      },
    };
  });

  // ================================================================
  // Standalone CE tools
  // ================================================================
  // Thin wrappers around the store and handler functions in tools.ts,
  // callable directly or as extensions.* inside Fabric programs.

  const toolMeta: Record<string, {
    promptSnippet: string;
    promptGuidelines?: string[];
    annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
    executionMode: "parallel" | "sequential";
  }> = {
    ctx_read: {
      promptSnippet: "Read a handle by range, query, section or JSON path",
      promptGuidelines: ["Use ctx_read for offloaded results instead of re-running the call."],
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      executionMode: "parallel",
    },
    ctx_summarize: {
      promptSnippet: "Summarize text or a handle locally",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      executionMode: "parallel",
    },
  };

  for (const def of ceTools) {
    const meta = toolMeta[def.name];
    pi.registerTool({
      name: def.name,
      label: def.name,
      description: def.description,
      ...(meta ? {
        promptSnippet: meta.promptSnippet,
        ...(meta.promptGuidelines ? { promptGuidelines: meta.promptGuidelines } : {}),
        annotations: meta.annotations,
        executionMode: meta.executionMode,
      } : {}),
      parameters: Type.Object(
        Object.fromEntries(
          Object.entries(def.inputSchema.properties ?? {}).map(([k, v]) => {
            const property = propertySchema(v as Record<string, unknown>);
            const required = (def.inputSchema.required as string[] | undefined)?.includes(k) ?? false;
            return [k, required ? property : Type.Optional(property)];
          })
        )
      ),
      async execute(_id, params, _signal, _onUpdate, execCtx) {
        const toolConfig = configFor(execCtx.cwd);
        const nested = fabricExecutions.isNestedToolResult(_id);
        const nestedInCodemode = nested && fabricExecutions.rootToolName(_id) === "codemode";
        const toolCtx: ToolContext = {
          store: storeFor(execCtx.cwd, toolConfig),
          workspaceRoot: execCtx.cwd,
          // A nested result is program data; only the boundary cap prevents handle chains.
          maxReturnBytes: nested ? NESTED_READ_BUDGET_BYTES : Math.min(effectiveOffloadThreshold(toolConfig), Math.max(256, remainingTurnBytes(execCtx.cwd, toolConfig))),
        };
        // A read can reach a handle without a tool_call naming it: a direct
        // call through a host that runs tools itself, or a program's own read.
        const requestedId = (params as { id?: unknown }).id;
        if (typeof requestedId === "string") settleNextCall(execCtx.cwd, requestedId, "read");

        try {
          const result = await def.handler(params, toolCtx);
          if (isErrorResult(result)) throw new Error(JSON.stringify(result, null, 2));
          const resultRecord = result && typeof result === "object" ? result as Record<string, unknown> : undefined;
          // ctx_read returns bare text inside Fabric (where details.result carries
          // paging metadata), and text under a locating header with paging notes at
          // the model boundary or inside Pi's built-in codemode (which exposes only
          // text content for tools without an outputSchema).
          const read = def.name === "ctx_read" ? resultRecord : undefined;
          const handle = typeof (params as { id?: unknown }).id === "string" ? (params as { id: string }).id : undefined;
          if (nested && handle) fabricExecutions.noteHandleRead(_id, handle);
          const bareProgramRead = Boolean(read && nested && !nestedInCodemode);
          const serialized = read
            ? bareProgramRead ? selectedText(read) : `${readHeader(read)}\n${String(read.content)}`
            : typeof result === "string" ? result : JSON.stringify(result, null, 2);
          const visibleBytes = Buffer.byteLength(serialized, "utf8");
          const sourceTokens = [resultRecord?.originalTokens, resultRecord?.totalTokens, resultRecord?.resultTokens]
            .find((value): value is number => typeof value === "number" && Number.isFinite(value));
          telemetry.record(execCtx.cwd, {
            strategy: strategyForTool(def.name),
            tool: def.name,
            sourceTokens: sourceTokens ?? Math.ceil(visibleBytes / 4),
            visibleBytes,
            // An explicit read/summary is not a second prevention of the source
            // already offloaded. Nested helper results are not Main exposure.
            mainTokensPrevented: 0,
            mainTokensInjected: nested ? 0 : Math.ceil(visibleBytes / 4),
            note: nested ? "internal CE helper result" : "CE helper result",
            ...(typeof (params as { id?: unknown }).id === "string" ? { handle: (params as { id: string }).id } : {}),
            ...(read ? { read: readRecord(read) } : {}),
          });
          // Preserve exact structured helper values, including nested Fabric consumers.
          const maybeHandle = resultRecord as Record<string, unknown> | undefined;
          const handleBytes = maybeHandle?.bytes ?? maybeHandle?.totalBytes ?? maybeHandle?.bytesRead;
          const handleTokens = maybeHandle?.estimatedTokens ?? maybeHandle?.totalTokens;
          const isOffloadHandle = !!maybeHandle && typeof maybeHandle.id === "string" && (typeof handleBytes === "number" || typeof handleTokens === "number" || typeof maybeHandle.preview === "string");
          return {
            content: [{ type: "text" as const, text: serialized }],
            // The selected text is already .text inside Fabric; details carry the rest.
            details: bareProgramRead && read
              ? { tool: def.name, result: withoutContent(read) }
              : isOffloadHandle
                ? {
                    tool: def.name,
                    result,
                    id: maybeHandle.id as string,
                    ...(typeof handleBytes === "number" ? { bytes: handleBytes as number } : {}),
                    ...(typeof handleTokens === "number" ? { estimatedTokens: handleTokens as number } : {}),
                  }
                : { tool: def.name, result },
          };
        } catch (err) {
          throw new Error(`Tool ${def.name} failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
        }
      },
    });
  }

  // ================================================================
  // ctx_offload tool (for manual offloading)
  // ================================================================

  pi.registerTool({
    name: "ctx_offload",
    label: "ctx_offload",
    description: "Store data locally. Returns a preview and handle for ctx_read.",
    promptSnippet: "Store text for later reads",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    parameters: Type.Object({
      key: Type.String({ description: "Payload label." }),
      source: Type.Optional(Type.String({ description: "Producer, default 'manual'." })),
      data: Type.Optional(Type.String({ description: "Full text to store." })),
      text: Type.Optional(Type.String({ description: "Alias for data." })),
      content: Type.Optional(Type.String({ description: "Alias for data." })),
    }),
    async execute(_id, params, _signal, _onUpdate, execCtx) {
      const payload = (params.data ?? params.text ?? params.content) as string | undefined;
      if (payload === undefined) {
        throw new Error("ctx_offload requires a payload: extensions.ctx_offload({ key, source, data }) — data accepts text/content aliases.");
      }
      const cfg = configFor(execCtx.cwd);
      const store = storeFor(execCtx.cwd, cfg);
      const inspected = analyzePayload(payload);
      let result: ReturnType<ContextStore["write"]>;
      try {
        result = store.write(
          params.key as string,
          ((params.source as string) ?? "manual"),
          payload,
          { skipPreview: true, contentType: inspected.contentType },
        );
      } catch (err) {
        telemetry.recordStorageFailure(execCtx.cwd, "ctx_offload", err);
        throw new Error(`ctx_offload failed: storage unavailable (${err instanceof Error ? err.message : String(err)}). The payload was not stored; nothing was hidden.`, { cause: err });
      }
      const nested = fabricExecutions.isNestedToolResult(_id);
      const surface: ReadSurface = nested
        ? (fabricExecutions.rootToolName(_id) === "codemode" ? "codemode" : "fabric")
        : "model";
      const visibleText = formatHandleText(result.id, result.bytes, inspected,
        boundedNumber(cfg.offloadPreviewBytes, PREVIEW_BYTES, 256, 4096),
        surface, false,
        seenNotices.has(noticeKey(execCtx.cwd, result.id)));
      if (!nested) rememberNotice(execCtx.cwd, result.id);
      const visibleBytes = Buffer.byteLength(visibleText, "utf8");
      telemetry.record(execCtx.cwd, {
        strategy: "WRITE",
        tool: "ctx_offload",
        sourceBytes: result.bytes,
        visibleBytes,
        mainTokensPrevented: 0,
        mainTokensInjected: fabricExecutions.isNestedToolResult(_id) ? 0 : Math.ceil(visibleBytes / 4),
        storeTokensWritten: result.estimatedTokens,
        handle: result.id,
        note: "manual context offload",
      });
      return {
        content: [{
          type: "text" as const,
          text: visibleText,
        }],
        details: {
          id: result.id,
          bytes: result.bytes,
          estimatedTokens: result.estimatedTokens,
          ce_offloaded: true,
          ce_handle: result.id,
          ce_content_type: result.contentType,
          ce_original_bytes: result.bytes,
          ce_original_tokens: result.estimatedTokens,
        },
      };
    },
  });

  // ================================================================
  // Observability commands
  // ================================================================

  const CE_COMMAND_COMPLETIONS = [
    { value: "status", label: "status", description: "Show savings in the current session" },
    { value: "status --all", label: "status --all", description: "Show savings across all sessions in this workspace" },
    { value: "trace", label: "trace", description: "Show recent telemetry events in the current session" },
    { value: "trace --all", label: "trace --all", description: "Show recent telemetry events across all sessions" },
    { value: "settings", label: "settings", description: "Show effective configuration and warnings" },
    { value: "clear", label: "clear", description: "Clear telemetry for this workspace" },
  ];

  pi.registerCommand("ce", {
    description: "Inspect Context Engineer policy, token savings, and settings",
    getArgumentCompletions: (prefix) => {
      const normalized = prefix.trim().toLowerCase();
      const matches = CE_COMMAND_COMPLETIONS.filter((item) => item.value.startsWith(normalized));
      return matches.length > 0 ? matches : null;
    },
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const command = parts[0] ?? "status";
      const allSessions = parts.includes("--all");
      let message: string;

      if (command === "status") {
        const summary = telemetry.summary(ctx.cwd, allSessions);
        const reduction = `${(summary.reductionRatio * 100).toFixed(1)}%`;
        const strategyLines = Object.entries(summary.byStrategy)
          .sort(([, left], [, right]) => right.mainTokensPrevented - left.mainTokensPrevented)
          .map(([name, bucket]) => `  ${name.padEnd(8)} ${bucket.mainTokensPrevented.toLocaleString()} Main tokens prevented (${bucket.events} event${bucket.events === 1 ? "" : "s"})`);
        message = [
          `Context Engineer${allSessions ? " (all sessions)" : " (current session)"}`,
          `Main tokens prevented: ${summary.mainTokensPrevented.toLocaleString()}`,
          `Main tokens injected: ${summary.mainTokensInjected.toLocaleString()}`,
          `Handle readback tokens: ${summary.readbackTokens.toLocaleString()}`,
          `Net estimated tokens saved: ${summary.netTokensSaved.toLocaleString()} (can be negative; not provider billing)`,
          `Store tokens written: ${summary.storeTokensWritten.toLocaleString()}`,
          `Main context reduction: ${summary.mainTokensPrevented.toLocaleString()} tokens (${reduction})`,
          `Events: ${summary.events}`,
          `Offloads read back: ${summary.offloadFollowUp.handlesRead}/${summary.offloadFollowUp.handles}; repeated offloaded calls: ${summary.offloadFollowUp.repeatedCalls}`,
          `Next call after an offload read its handle: ${summary.offloadFollowUp.nextCall.read}/${summary.offloadFollowUp.nextCall.read + summary.offloadFollowUp.nextCall.other}`,
          formatReads(summary.offloadFollowUp.reads),
          ...(strategyLines.length > 0 ? ["", "By strategy:", ...strategyLines] : []),
          ...(summary.largest ? ["", `Largest Main-context prevention: ${summary.largest.tool} — ${summary.largest.mainTokensPrevented.toLocaleString()} tokens`] : []),
        ].join("\n");
      } else if (command === "trace") {
        const events = telemetry.recent(ctx.cwd, 20, allSessions);
        message = events.length === 0
          ? "No Context Engineer events recorded."
          : events.map((event) => `${event.timestamp.slice(11, 19)} ${event.strategy.padEnd(8)} ${event.tool} prevented=${event.mainTokensPrevented} injected=${event.mainTokensInjected} store=${event.storeTokensWritten}${event.note ? ` — ${event.note}` : ""}`).join("\n");
      } else if (command === "settings") {
        const cfg = configFor(ctx.cwd);
        message = JSON.stringify({
          enabled: cfg.enabled !== false,
          readOffloadThreshold: effectiveOffloadThreshold(cfg),
          turnBudgetBytes: boundedNumber(cfg.turnBudgetBytes, 0),
          minimumSavingsBytes: boundedNumber(cfg.minimumSavingsBytes, 256, 1),
          warnings: configWarningsFor(ctx.cwd),
          errorCompactionThreshold: boundedNumber(cfg.errorCompactionThreshold, ERROR_COMPACTION_THRESHOLD, 256),
          errorCompactionPreviewBytes: boundedNumber(cfg.errorCompactionPreviewBytes, ERROR_COMPACTION_PREVIEW_BYTES, 256, 64_000),
          offloadPreviewBytes: boundedNumber(cfg.offloadPreviewBytes, PREVIEW_BYTES, 256, 4096),
          compactEditResults: cfg.compactEditResults !== false,
          notifyOnStart: cfg.notifyOnStart === true,
          storeMaxBytes: Math.min(MAX_CONTEXT_STORE_BYTES, cfg.storeMaxBytes ?? MAX_CONTEXT_STORE_BYTES),
          storeTtlMs: cfg.storeTtlMs ?? DEFAULT_CONTEXT_STORE_TTL_MS,
        }, null, 2);
      } else if (command === "clear") {
        telemetry.clear(ctx.cwd);
        message = "Context Engineer telemetry cleared for this workspace.";
      } else {
        message = "Usage: /ce [status|trace|settings|clear] [--all]";
      }

      ctx.ui.notify(message, "info");
    },
  });

  // ================================================================
  // Session lifecycle logging
  // ================================================================

  pi.on("session_shutdown", async () => {
    fabricExecutions.clear(); handleReadingCalls.clear(); offloadedCalls.clear();
    seenNotices.clear(); turnExposure.clear(); turnSeq.clear(); sawTurnStart.clear(); awaitingNextCall.clear();
  });

  pi.on("session_start", async (_event, ctx) => {
    fabricExecutions.clear();
    handleReadingCalls.clear();
    offloadedCalls.clear();
    seenNotices.clear();
    turnExposure.clear();
    turnSeq.clear();
    sawTurnStart.clear();
    awaitingNextCall.clear();
    telemetry.setSessionId(ctx.sessionManager?.getSessionId?.());
    const cfg = configFor(ctx.cwd);
    if (cfg.enabled === false) return;
    if (ctx.hasUI && cfg.notifyOnStart === true) {
      ctx.ui.notify(
        "context-engineer: active — runtime boundary guard, addressable context, /ce status",
        "info"
      );
    }
  });
}

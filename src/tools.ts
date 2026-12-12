/**
 * pi-context-engineer — CE tool implementations.
 *
 * Each tool maps to a context engineering strategy:
 *   ctx_read      → Write (recall offloaded data) + Select (query/slice)
 *   ctx_summarize → Compress (deterministic structural extraction)
 *
 * These are registered as Pi tools and are callable inside current Fabric
 * programs through the `extensions.*` provider.
 */

import { ContextStore } from "./store.js";

// ---- Types ----

/** Headroom reserved for the JSON envelope around a CE tool result. */
const RESULT_ENVELOPE_SLACK_BYTES = 1024;
/** Default ceiling for one CE tool result; mirrors index.ts's offload threshold. */
const DEFAULT_MAX_RETURN_BYTES = 16_384;
/**
 * Result budget for ctx_read inside a Fabric program, where a result is
 * program data rather than model context. Fabric hands the program the
 * selected text twice (content and text) beside its details, which keeps a
 * 512 KB read well inside Fabric's default 2,000,000-character nested limit.
 */
export const NESTED_READ_BUDGET_BYTES = 512 * 1024;
type SummaryMode = "structural" | "code";
const DEFAULT_SUMMARY_TOKENS = 500;
const MIN_SUMMARY_TOKENS = 64;
const MAX_SUMMARY_TOKENS = 4000;
function normalizeSummaryMode(value: unknown): SummaryMode | null {
  const mode = value == null ? "structural" : String(value);
  return mode === "structural" || mode === "code" ? mode : null;
}
function normalizeSummaryTokens(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_SUMMARY_TOKENS;
  return Math.max(MIN_SUMMARY_TOKENS, Math.min(MAX_SUMMARY_TOKENS, Math.floor(parsed)));
}
/** Bounded prefix for stored-payload summarization; avoids unbounded MAX_SAFE_INTEGER reads. */
const SUMMARIZE_STORED_CAP_BYTES = 512 * 1024;
/**
 * Detect handler error results. The Pi tool wrapper in index.ts uses this to
 * throw from execute (Pi ignores returned isError flags). Handler errors
 * carry an explicit isError discriminator, never payload-text heuristics.
 */
export function isErrorResult(result: unknown): boolean {
  return (
    typeof result === "object" &&
    result !== null &&
    (result as Record<string, unknown>).isError === true
  );
}

export interface ToolContext {
  store: ContextStore;
  workspaceRoot: string;
  /** Byte budget for one ctx_read result: under the offload threshold at the model boundary, NESTED_READ_BUDGET_BYTES in a program. */
  maxReturnBytes?: number;
}

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler: (args: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>;
}

// ---- ctx_read: recall offloaded data by slice or query ----

const ctxRead: ToolDef = {
  name: "ctx_read",
  description:
    "Read a handle by jsonPath, section, query or byte range (in priority order). " +
    "In fabric_exec filter .text in code; .details.result has paging metadata. Up to 512 KB per program read.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Offload handle." },
      offset: { type: "integer", description: "Byte offset, default 0." },
      length: { type: "integer", description: "Bytes, default page limit. Resume at nextOffset." },
      query: {
        anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
        description: "Match lines containing any term. Literal, case-sensitive by default.",
      },
      regex: { type: "boolean", description: "JS regex per term; scans first 512 KB only." },
      ignoreCase: { type: "boolean", description: "Case-insensitive query." },
      jsonPath: { type: "string", description: "JSON only, e.g. $.results[0].name. No wildcards or slices." },
      section: { type: "string", description: "Fabric section name from preview; offsets are section-relative." },
      contextLines: { type: "integer", description: "Lines around each match (0–50, default 2)." },
      maxMatches: { type: "integer", description: "Matches per page (default 100, max 500). totalMatches covers the scan." },
      cursor: { type: "string", description: "Reuse nextCursor with the same id, query, regex, ignoreCase and contextLines." },
    },
    required: ["id"],
  },
  async handler(args, ctx) {
    // At the model boundary, self-cap output so a ctx_read result never
    // reaches the auto-offload threshold; otherwise reading a handle would
    // produce another handle. Inside a program the caller passes the larger
    // nested budget.
    const budget = Math.max(
      512,
      (ctx.maxReturnBytes ?? DEFAULT_MAX_RETURN_BYTES) - RESULT_ENVELOPE_SLACK_BYTES
    );
    const id = args.id as string | undefined;
    if (typeof id !== "string" || id.length === 0) {
      return { error: "ctx_read requires a stored id.", code: "missing_id", isError: true as const };
    }

    if (args.jsonPath !== undefined) {
      const result = await ctx.store.read(id, {
        jsonPath: String(args.jsonPath),
      });
      if (!result.ok) {
        return { error: result.content, code: "stored_read_failed", isError: true as const };
      }
      return capContent(result, budget, "narrow the JSON path or select a smaller value");
    }

    if (args.section !== undefined) {
      const requested = args.length as number | undefined;
      const result = await ctx.store.read(id, {
        section: String(args.section),
        offset: args.offset as number | undefined,
        length: Math.min(requested ?? budget, budget),
      });
      if (!result.ok) {
        return { error: result.content, code: "stored_read_failed", isError: true as const };
      }
      return capContent(result, budget, "use offset to page through the section");
    }

    const terms = (Array.isArray(args.query) ? args.query : args.query == null ? [] : [args.query])
      .map((term) => String(term)).filter(Boolean);
    if (terms.length > 0) {
      const regex = args.regex === true;
      if (regex) {
        for (const term of terms) {
          try {
            new RegExp(term);
          } catch {
            return { error: `Invalid regex: ${term}`, code: "invalid_regex", isError: true as const };
          }
        }
      }
      const requestedContextLines = Number(args.contextLines);
      const contextLines = Number.isFinite(requestedContextLines)
        ? Math.max(0, Math.min(50, Math.floor(requestedContextLines)))
        : undefined;
      const maxMatches = Math.max(1, Math.min(500, Math.floor(Number(args.maxMatches) || 100)));
      const result = await ctx.store.read(id, {
        query: terms.length === 1 ? terms[0] : terms,
        regex,
        ignoreCase: args.ignoreCase === true,
        contextLines,
        maxMatches,
        cursor: args.cursor as string | undefined,
        maxBytes: budget,
      });
      if (!result.ok) {
        return { error: result.content, code: "stored_read_failed", isError: true as const };
      }
      // Query pages are budgeted before formatting and carry a lossless cursor.
      // Miss hints have no cursor and can still use the general content cap.
      return result.totalMatches ? result : capContent(result, budget, "narrow the query or reduce contextLines");
    }

    if (args.cursor !== undefined) return { error: "cursor requires a query.", code: "invalid_cursor", isError: true as const };
    const requested = args.length as number | undefined;
    const result = await ctx.store.read(id, {
      offset: args.offset as number | undefined,
      length: Math.min(requested ?? budget, budget),
    });
    if (!result.ok) {
      return { error: result.content, code: "stored_read_failed", isError: true as const };
    }
    return capContent(result, budget, "use offset to page through the rest");
  },
};

/**
 * Guarantee a ReadResult fits within the byte budget. Oversized content is
 * sliced with an explicit note so the model knows to page or narrow instead of
 * receiving a silent truncation.
 */
function capContent<T extends {
  content: string;
  truncated: boolean;
  bytesRead: number;
  section?: string;
  offset?: number;
  nextOffset?: number;
  matchedLines?: number[];
  totalMatches?: number;
}>(
  result: T,
  budget: number,
  hint: string
): T {
  // Line-number metadata can dwarf an otherwise bounded query result. Preserve
  // a useful sample plus the exact total, then budget the serialized object the
  // tool actually returns rather than only its content field.
  const matchedLines = result.matchedLines;
  const normalized = {
    ...result,
    ...(matchedLines
      ? {
          matchedLines: matchedLines.slice(0, 64),
          totalMatches: result.totalMatches ?? matchedLines.length,
        }
      : {}),
  } as T;
  const serializedBytes = (value: unknown): number =>
    Buffer.byteLength(JSON.stringify(value), "utf8");
  if (result.content.length <= budget && serializedBytes(normalized) <= budget) return normalized;

  // No prefix longer than the budget can fit. Keep a spare UTF-16 unit for a
  // possible surrogate pair and exclude the store's paging note from ranges.
  const source = Buffer.from(result.content.slice(0, budget + 1), "utf8");
  const isRange = typeof result.offset === "number";
  const candidate = (bytes: number, prefix = ""): T => {
    const nextOffset = isRange ? (result.offset ?? 0) + bytes : undefined;
    const note = isRange
      ? `\n... [ctx_read output capped to stay out of the offload path — use ctx_read with ${result.section !== undefined ? "section and " : ""}offset=${nextOffset} to continue]`
      : `\n... [ctx_read output capped to stay out of the offload path — ${hint}]`;
    return {
      ...normalized,
      content: prefix + note,
      bytesRead: isRange ? bytes : bytes + Buffer.byteLength(note),
      ...(nextOffset !== undefined ? { nextOffset } : {}),
      truncated: true,
    };
  };

  // JSON-escaped sizes add at code point boundaries. Measure only the new
  // interval on each probe, not the entire accepted prefix. Serialize the
  // envelope separately so offset digit changes are still charged exactly.
  let low = 0, high = Math.min(budget, source.length, isRange ? result.bytesRead : Infinity);
  let best = 0, encoded = 0;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    let end = middle;
    while (end > best && isContinuationByte(source[end])) end--;
    const prefixBytes = encoded + serializedBytes(source.toString("utf8", best, end)) - 2; // exclude JSON quotes
    if (prefixBytes + serializedBytes(candidate(end)) <= budget) {
      best = end;
      encoded = prefixBytes;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return candidate(best, source.toString("utf8", 0, best));
}

// ---- ctx_summarize: compress data structurally ----

const ctxSummarize: ToolDef = {
  name: "ctx_summarize",
  description: "Summarize a handle or inline text without a model call.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Handle; reads first 512 KB." },
      text: { type: "string", description: "Inline input if no id." },
      mode: {
        type: "string",
        enum: ["structural", "code"],
        description: "JSON shape or head/tail (default); code extracts imports and signatures.",
      },
      maxTokens: { type: "integer", description: "Target (64–4000, default 500)." },
    },
  },
  async handler(args, ctx) {
    const mode = normalizeSummaryMode(args.mode);
    if (!mode) return { error: "Unknown summary mode. Use structural or code.", code: "invalid_summary_mode", allowedModes: ["structural", "code"], isError: true as const };
    const maxTokens = normalizeSummaryTokens(args.maxTokens);

    let data: string | undefined;
    let source: string;
    let storedId: string | undefined;

    if (args.id) {
      storedId = args.id as string;
      source = `stored:${storedId}`;
    } else if (args.text !== undefined) {
      data = String(args.text);
      source = "inline";
    } else {
      return { error: "Provide either id (stored payload) or text (inline).", code: "missing_id_or_text", isError: true as const };
    }

    // Keep model-boundary summaries under the offload threshold so summarizing
    // a handle never produces another handle.
    const prettyMaxBytes = ctx.maxReturnBytes !== undefined
      ? Math.max(256, ctx.maxReturnBytes - 256)
      : undefined;
    const effectiveMaxTokens = prettyMaxBytes !== undefined
      ? Math.min(maxTokens, Math.max(MIN_SUMMARY_TOKENS, Math.floor(prettyMaxBytes / 4)))
      : maxTokens;

    if (storedId) {
      const prefix = readStoredPrefix(ctx.store, storedId, SUMMARIZE_STORED_CAP_BYTES);
      if (prefix.error) return { error: prefix.error, code: "stored_read_failed", source, isError: true as const };
      data = prefix.data;
      const summary = summarizeText(data ?? "", effectiveMaxTokens, mode, source) as Record<string, unknown>;
      const enriched = prefix.truncated
        ? {
            ...summary,
            inputTruncated: true,
            totalBytes: prefix.totalBytes,
            note: `Stored payload truncated to first ${SUMMARIZE_STORED_CAP_BYTES} bytes of ${prefix.totalBytes}; use ctx_read with offset to page through the rest.`,
          }
        : summary;
      return prettyMaxBytes !== undefined ? capSummaryToBytes(enriched, prettyMaxBytes, true) : enriched;
    }
    const summary = summarizeText(data ?? "", effectiveMaxTokens, mode, source);
    return prettyMaxBytes !== undefined ? capSummaryToBytes(summary, prettyMaxBytes, true) : summary;
  },
};

function isContinuationByte(value: number | undefined): boolean {
  return value !== undefined && (value & 0xc0) === 0x80;
}

/** One bounded read supplies both the total size and the prefix, without its paging note. */
function readStoredPrefix(
  store: ContextStore,
  id: string,
  capBytes: number
): { data: string; totalBytes: number; truncated: boolean; error?: string } {
  const result = store.read(id, { offset: 0, length: capBytes });
  if (!result.ok) return { data: "", totalBytes: 0, truncated: false, error: result.content };
  const data = result.truncated ? utf8SafePrefix(result.content, result.bytesRead) : result.content;
  return { data, totalBytes: result.totalBytes, truncated: result.truncated };
}

// ---- Export all tools ----

export const ceTools: ToolDef[] = [
  ctxRead,
  ctxSummarize,
];

export const ceToolMap = new Map(ceTools.map((t) => [t.name, t]));

// ---- Structural summary implementation ----

/** Deterministic compression behind ctx_summarize. */
function summarizeText(data: string, maxTokens = 500, mode: "structural" | "code" = "structural", source = "inline"): unknown {
  const budget = normalizeSummaryTokens(maxTokens);
  return capSummary(structuralSummary(data, source, budget, mode), budget);
}

function utf8SafePrefix(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text.slice(0, maxBytes + 1), "utf8");
  let end = Math.max(0, Math.min(buffer.length, Math.floor(maxBytes)));
  while (end > 0 && isContinuationByte(buffer[end])) end--;
  return buffer.subarray(0, end).toString("utf8");
}

function capText(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  return utf8SafePrefix(text, Math.max(64, maxBytes - 80)) + "\n... [summary capped]";
}

function capSummary(summary: unknown, maxTokens: number): unknown {
  return capSummaryToBytes(summary, Math.max(256, maxTokens * 4), false);
}

function capSummaryToBytes(summary: unknown, maxBytes: number, pretty: boolean): unknown {
  const encode = (value: unknown): string => pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value);
  if (Buffer.byteLength(encode(summary), "utf8") <= maxBytes) return summary;
  const record = summary && typeof summary === "object" ? summary as Record<string, unknown> : {};
  const compact: Record<string, unknown> = {};
  for (const key of ["source", "mode", "kind", "originalTokens", "lines", "keys", "length", "inputTruncated", "totalBytes"]) {
    if (key in record) compact[key] = record[key];
  }
  compact.truncated = true;
  for (const key of ["note", "imports", "signatures", "head", "tail", "sample", "summary"]) {
    if (!(key in record)) continue;
    const used = Buffer.byteLength(encode(compact), "utf8");
    const remaining = maxBytes - used - 32;
    if (remaining < 80) break;
    const value = record[key];
    if (typeof value === "string") compact[key] = capText(value, Math.floor(remaining * 0.72));
    else if (Array.isArray(value)) compact[key] = value.slice(0, 5).map((item) => typeof item === "string" ? capText(item, 160) : item);
    else if (value && typeof value === "object") compact[key] = Object.fromEntries(Object.entries(value).slice(0, 12));
    if (Buffer.byteLength(encode(compact), "utf8") > maxBytes) delete compact[key];
  }
  return compact;
}

const CODE_IMPORT_LINE = /^(?:import\b|from\s+\S+\s+import\b|require\(|#include\b|using\b|use\s+[A-Za-z0-9_:\s{}*,]+;|package\s+\S+)/;
const CODE_SIGNATURE_LINE = /^(?:export\s+|pub(?:\([^)]*\))?\s+|public\s+|private\s+|protected\s+|static\s+|async\s+)*(?:function\b|def\b|fn\b|func\b|class\b|struct\b|enum\b|trait\b|impl\b|interface\b|type\s+[A-Za-z_]|const\s+[A-Za-z_]|let\s+[A-Za-z_]|var\s+[A-Za-z_])/;

function structuralSummary(data: string, source: string, maxTokens: number, mode: "structural" | "code" = "structural"): unknown {
  const trimmed = data.trim();
  const totalBytes = Buffer.byteLength(trimmed, "utf8");
  const totalTokens = Math.ceil(totalBytes / 4);
  const lines = trimmed.length === 0 ? [] : trimmed.split("\n");
  const result: Record<string, unknown> = {
    source,
    mode,
    originalTokens: totalTokens,
    lines: lines.length,
  };

  if (mode !== "code") {
    // Try JSON structural extraction in structural mode.
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parsed = null;
    }

    if (parsed !== null) {
      return jsonSummary(parsed, result, maxTokens);
    }
  }

  const budgetChars = maxTokens * 4;

  if (mode === "code") {
    const imports = lines.filter((l) => CODE_IMPORT_LINE.test(l.trim())).slice(0, 20);
    const signatures = lines.filter((l) => CODE_SIGNATURE_LINE.test(l.trim())).slice(0, 30);

    const budget = budgetChars;
    let used = 0;
    const head: string[] = [];
    for (const l of lines.slice(0, 20)) {
      if (used + l.length > budget * 0.4) break;
      head.push(l);
      used += l.length;
    }
    const tail: string[] = [];
    for (const l of lines.slice(-10).reverse()) {
      if (used + l.length > budget * 0.7) break;
      tail.unshift(l);
      used += l.length;
    }

    return {
      ...result,
      kind: "code",
      imports: imports.length > 0 ? imports : undefined,
      signatures: signatures.length > 0 ? signatures.slice(0, 20) : undefined,
      head: head.join("\n"),
      tail: tail.join("\n"),
      truncated: totalTokens > maxTokens,
    };
  }

  // Plain text structural extraction: first N + last N lines.
  if (lines.length <= 1) {
    return {
      ...result,
      kind: "text",
      head: capText(trimmed, budgetChars),
      tail: "",
      truncated: totalTokens > maxTokens,
    };
  }
  const headCount = Math.max(1, Math.min(Math.floor(lines.length / 2), Math.floor(budgetChars / 80)));
  const head = lines.slice(0, headCount).join("\n");
  const tail = lines.slice(-headCount).join("\n");

  return {
    ...result,
    kind: "text",
    head,
    tail,
    truncated: totalTokens > maxTokens,
  };
}

function jsonSummary(parsed: unknown, base: Record<string, unknown>, maxTokens: number): unknown {
  const budgetChars = maxTokens * 4;

  if (Array.isArray(parsed)) {
    const sample = parsed.slice(0, 3);
    return {
      ...base,
      kind: "json-array",
      length: parsed.length,
      sample,
      ...(parsed.length > 3 ? { note: `Showing 3 of ${parsed.length} items. Use ctx_read with query to inspect specific items.` } : {}),
    };
  }

  if (typeof parsed === "object" && parsed !== null) {
    const keys = Object.keys(parsed);
    const summary: Record<string, unknown> = {};
    let used = 0;

    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const val = (parsed as Record<string, unknown>)[key];
      if (used > budgetChars) {
        summary["..."] = `${keys.length - i} more key(s) omitted — use ctx_read to inspect`;
        break;
      }

      if (Array.isArray(val)) {
        summary[key] = `Array(${val.length})`;
        used += 20;
      } else if (typeof val === "string") {
        const snippet = val.length > 100 ? val.slice(0, 100) + "..." : val;
        summary[key] = snippet;
        used += snippet.length;
      } else if (typeof val === "object" && val !== null) {
        summary[key] = `Object(${Object.keys(val).length} keys)`;
        used += 30;
      } else {
        summary[key] = val;
        used += 20;
      }
    }

    return {
      ...base,
      kind: "json-object",
      keys: keys.length,
      summary,
    };
  }

  return { ...base, kind: "scalar", value: String(parsed).slice(0, budgetChars) };
}

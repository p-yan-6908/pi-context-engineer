/**
 * Regression checks for Pi correctness fixes, store/telemetry I/O, and Pi 1.6.0
 * integration (codemode, spilled bash/codemode outputs, tool metadata, /ce completions).
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import contextEngineer from "./index.js";
import { ContextStore } from "./store.js";
import { ContextTelemetry } from "./telemetry.js";
import { buildPreview } from "./preview.js";
import { ceToolMap } from "./tools.js";
import { readFabricFullOutput, readPiSpilledFullOutput } from "./compat/fabric.js";

const roots: string[] = [];
const tempFiles: string[] = [];
let checks = 0;

function check(name: string, condition: unknown): void {
  checks++;
  assert.ok(condition, name);
}

function makeWorkspace(config?: Record<string, unknown>): string {
  const cwd = mkdtempSync(join(tmpdir(), "ce-pi-improve-"));
  roots.push(cwd);
  if (config) {
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi/context-engineer.json"), JSON.stringify(config));
  }
  return cwd;
}

function createHarness(config?: Record<string, unknown>, activeTools?: string[]) {
  const cwd = makeWorkspace(config);
  const hooks = new Map<string, Array<(event: any, ctx: any) => Promise<any>>>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  contextEngineer({
    on(name: string, fn: any) {
      hooks.set(name, [...(hooks.get(name) ?? []), fn]);
    },
    registerTool(def: any) {
      tools.set(def.name, def);
    },
    registerCommand(name: string, def: any) {
      commands.set(name, def);
    },
    getActiveTools() {
      return activeTools ?? ["fabric_exec", "codemode", "bash", "read", "ctx_read", "ctx_summarize", "ctx_offload"];
    },
  } as any);

  const run = async (name: string, event: any) => {
    let result: any;
    for (const fn of hooks.get(name) ?? []) {
      const next = await fn({ ...event, ...result }, { cwd });
      if (next !== undefined) result = { ...result, ...next };
    }
    return result;
  };
  const execute = (name: string, id: string, params: Record<string, unknown>) =>
    tools.get(name).execute(id, params, undefined, undefined, { cwd });
  return { cwd, tools, commands, run, execute };
}

async function testSecretRedactionAndSkipPreview(): Promise<void> {
  const h = createHarness();
  const apiKey = "sk-SUPERSECRET1234567890";
  const awsKey = "AKIA1234567890ABCDEF";
  const payload = `header token=${apiKey}\n${"ordinary line\n".repeat(1500)}tail`;
  const offloaded = await h.run("tool_result", {
    toolCallId: "sec-1",
    toolName: "bash",
    input: { command: "env" },
    details: {},
    isError: false,
    content: [{ type: "text", text: payload }],
  });
  const notice = offloaded?.content?.[0]?.text ?? "";
  check("offload preview redacts secrets", !notice.includes(apiKey) && notice.includes("[REDACTED]"));
  const stored = new ContextStore(h.cwd).read(offloaded.details.ce_handle, { length: Number.MAX_SAFE_INTEGER });
  check("stored blob retains exact unredacted payload for lossless recovery", stored.ok && stored.content === payload);

  const errorPayload = `Error: failed with ${awsKey}\n${"    at frame (src/a.ts:1:1)\n".repeat(300)}`;
  const compacted = await h.run("tool_result", {
    toolCallId: "sec-2",
    toolName: "bash",
    input: { command: "deploy" },
    details: {},
    isError: true,
    content: [{ type: "text", text: errorPayload }],
  });
  const errText = compacted?.content?.[0]?.text ?? "";
  check("compacted error output redacts secrets", !errText.includes(awsKey) && errText.includes("[REDACTED]"));
  const storedErr = new ContextStore(h.cwd).read(compacted.details.ce_handle, { length: Number.MAX_SAFE_INTEGER });
  check("stored error blob retains exact unredacted error text", storedErr.ok && storedErr.content === errorPayload);

  const manual = await h.execute("ctx_offload", "sec-3", { key: "manual-sec", data: `secret=${apiKey}` });
  const manualText = manual.content[0].text;
  check("manual ctx_offload preview redacts secrets", !manualText.includes(apiKey) && manualText.includes("[REDACTED]"));
  console.log("[ok] secret redaction applies to offload previews, compacted errors, and manual offloads");
}

async function testStoreTtlJsonPathQueryAndLock(): Promise<void> {
  const cwd = makeWorkspace();
  // 1. Deduplicated write refreshes TTL.
  const shortStore = new ContextStore(cwd, ".pi/short-store", { ttlMs: 140 });
  const first = shortStore.write("dup", "test", "same-content-ttl-check");
  await new Promise((r) => setTimeout(r, 90));
  const refreshed = shortStore.write("dup", "test", "same-content-ttl-check");
  check("deduplicated write returns same handle id", first.id === refreshed.id);
  await new Promise((r) => setTimeout(r, 75));
  const midRead = shortStore.read(refreshed.id);
  check("deduplicated write refreshes TTL so handle stays alive", midRead.ok && midRead.content === "same-content-ttl-check");
  await new Promise((r) => setTimeout(r, 100));
  const expiredRead = shortStore.read(refreshed.id);
  check("refreshed handle expires once refreshed TTL elapses", !expiredRead.ok && expiredRead.content.includes("has expired"));

  // 2. parseJsonPath handles brackets, escapes, single quotes, and rejects trailing dot.
  const store = new ContextStore(cwd);
  const tricky = {
    "a[0]": "bracket-val",
    "a\"b": "quote-val",
    "a\\b": "slash-val",
    "line1\nline2": "newline-val",
    "it's": "single-quote-val",
  };
  const hJson = store.write("tricky", "test", JSON.stringify(tricky));
  check("jsonPath selects key containing brackets", store.read(hJson.id, { jsonPath: '$["a[0]"]' }).content === '"bracket-val"');
  check("jsonPath selects key containing escaped double quote", store.read(hJson.id, { jsonPath: '$["a\\"b"]' }).content === '"quote-val"');
  check("jsonPath selects key containing backslash", store.read(hJson.id, { jsonPath: '$["a\\\\b"]' }).content === '"slash-val"');
  check("jsonPath selects key containing newline escape", store.read(hJson.id, { jsonPath: '$["line1\\nline2"]' }).content === '"newline-val"');
  check("jsonPath selects single-quoted escaped key", store.read(hJson.id, { jsonPath: "$['it\\'s']" }).content === '"single-quote-val"');
  check("jsonPath rejects trailing dot $.", !store.read(hJson.id, { jsonPath: "$." }).ok);

  // Offload notice for JSON object with bracketed first key must generate a readable jsonPath.
  const hBoundary = createHarness();
  const bigTricky = JSON.stringify({ "items[0]": "x".repeat(20_000), ok: true });
  const offTricky = await hBoundary.run("tool_result", {
    toolCallId: "tricky-1",
    toolName: "read",
    input: { path: "tricky.json" },
    details: {},
    isError: false,
    content: [{ type: "text", text: bigTricky }],
  });
  const noticeText: string = offTricky.content[0].text;
  const pathMatch = /jsonPath: ("(?:[^"\\]|\\.)*")/.exec(noticeText);
  check("offload notice emits quoted jsonPath for bracketed key", Boolean(pathMatch));
  const readTricky = await hBoundary.execute("ctx_read", "tricky-read", {
    id: offTricky.details.ce_handle,
    jsonPath: JSON.parse(pathMatch![1]),
  });
  check("emitted jsonPath reads back cleanly via ctx_read", readTricky.content[0].text.includes("xxxx"));

  // 3. readQuery does not leak leading context lines of match maxMatches + 1.
  const sparseLines = Array.from({ length: 120 }, (_, i) => (i === 10 || i === 100 ? `MATCH_${i}` : `other_${i}`)).join("\n");
  const hQuery = store.write("query-sparse", "test", sparseLines);
  const page1 = store.read(hQuery.id, { query: "MATCH_", contextLines: 2, maxMatches: 1 });
  check("query page 1 does not leak leading context from match #2", !page1.content.includes("other_98") && !page1.content.includes("other_99"));
  check("query page 1 returns continuation cursor", Boolean(page1.nextCursor));
  const page2 = store.read(hQuery.id, { query: "MATCH_", contextLines: 2, maxMatches: 1, cursor: page1.nextCursor });
  check("query page 2 includes leading context and match #2 cleanly",
    page2.ok && page2.content.includes("other_98") && page2.content.includes("other_99") && page2.content.includes("MATCH_100") && !page2.nextCursor);

  // Adjacent matches with maxMatches: 1 still have zero duplicates and zero dropped hits.
  const adjLines = ["before", "HIT_1", "HIT_2", "after1", "after2"].join("\n");
  const hAdj = store.write("query-adj", "test", adjLines);
  const adj1 = store.read(hAdj.id, { query: "HIT_", contextLines: 2, maxMatches: 1 });
  const adj2 = store.read(hAdj.id, { query: "HIT_", contextLines: 2, maxMatches: 1, cursor: adj1.nextCursor });
  check("adjacent matches page 1 stops before second hit", adj1.content.includes("HIT_1") && !adj1.content.includes("HIT_2"));
  check("adjacent matches page 2 starts at second hit with trailing context", adj2.content.includes("HIT_2") && adj2.content.includes("after2") && !adj2.content.includes("HIT_1"));

  // Cursor pointing past end of line is rejected.
  const badCursor = Buffer.from(JSON.stringify([1, JSON.parse(Buffer.from(adj1.nextCursor!, "base64url").toString())[1], 1, 5])).toString("base64url");
  check("cursor at byte === lineBytes is rejected", !store.read(hAdj.id, { query: "HIT_", contextLines: 2, maxMatches: 1, cursor: badCursor }).ok);

  // 4. readSection with length: 0 matches readRange.
  const secBody = "😀hello";
  const secDoc = `a: "<multi-line string, see section: a>"\n\n--- a (${secBody.length} chars) ---\n${secBody}`;
  const hSec = store.write("sec-zero", "fabric_exec", secDoc);
  const secZero = store.read(hSec.id, { section: "a", offset: 1, length: 0 });
  check("readSection with length=0 returns empty slice without expanding multibyte",
    secZero.ok && secZero.bytesRead === 0 && secZero.content === "" && secZero.truncated && secZero.nextOffset === 1);

  // 5. Dead-PID lock recovery avoids 30s stall.
  const lockDir = makeWorkspace();
  const lockStore = new ContextStore(lockDir);
  const lockFile = join(lockDir, ".pi/context-store/.index.lock");
  writeFileSync(lockFile, "999999\n", { mode: 0o600 });
  const startMs = Date.now();
  const written = lockStore.write("after-dead-lock", "test", "recovered quickly");
  const elapsedMs = Date.now() - startMs;
  check("dead-PID lock recovers quickly without 30s timeout", elapsedMs < 2000 && lockStore.read(written.id).content === "recovered quickly");
  console.log("[ok] store TTL refresh, jsonPath escaping, query context boundaries, section length=0, and dead-PID lock recovery");
}

async function testSummarizeAndPreviewAndTelemetry(): Promise<void> {
  const cwd = makeWorkspace({ readOffloadThreshold: 1024 });
  const store = new ContextStore(cwd);
  const sum = ceToolMap.get("ctx_summarize")!;

  // 1. mode: "code" works for Go and Rust; mode: "structural" does not misclassify prose starting with "from ".
  const goCode = "package main\nimport \"fmt\"\nfunc greet(name string) string {\n  return fmt.Sprintf(\"hi %s\", name)\n}\n";
  const goRes = await sum.handler({ text: goCode, mode: "code", maxTokens: 200 }, { store, workspaceRoot: cwd }) as Record<string, any>;
  check("ctx_summarize mode=code extracts Go package/import/func", goRes.kind === "code" && goRes.imports?.length === 2 && goRes.signatures?.some((s: string) => s.includes("func greet")));

  const rustCode = "use std::io;\npub struct Runner;\npub fn start() {}\n";
  const rustRes = await sum.handler({ text: rustCode, mode: "code", maxTokens: 200 }, { store, workspaceRoot: cwd }) as Record<string, any>;
  check("ctx_summarize mode=code extracts Rust use/struct/fn", rustRes.kind === "code" && rustRes.imports?.length === 1 && rustRes.signatures?.length === 2);

  const prose = "from the deployment log:\nall checks green\nfinished ok\n";
  const proseRes = await sum.handler({ text: prose, mode: "structural", maxTokens: 200 }, { store, workspaceRoot: cwd }) as Record<string, any>;
  check("ctx_summarize mode=structural keeps prose as kind=text", proseRes.kind === "text");

  // 2. Single-line text puts prefix in head and empty tail.
  const oneLine = await sum.handler({ text: "z".repeat(5000), mode: "structural", maxTokens: 200 }, { store, workspaceRoot: cwd }) as Record<string, any>;
  check("ctx_summarize 1-line text fills head and leaves tail empty", oneLine.kind === "text" && oneLine.head.length > 0 && oneLine.tail === "");

  // 3. Large JSON object breaks early with omitted-keys marker.
  const bigObj = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`k${i}`, "v".repeat(40)]));
  const bigObjSum = await sum.handler({ text: JSON.stringify(bigObj), mode: "structural", maxTokens: 120 }, { store, workspaceRoot: cwd }) as Record<string, any>;
  check("ctx_summarize JSON object caps cleanly", bigObjSum.kind === "json-object" && Buffer.byteLength(JSON.stringify(bigObjSum), "utf8") <= 120 * 4);

  // 4. Registered schema preserves enum and self-caps under low readOffloadThreshold.
  const h = createHarness({ readOffloadThreshold: 1024 });
  const sumTool = h.tools.get("ctx_summarize");
  const modeSchema = sumTool.parameters.properties.mode;
  const enumVals = (modeSchema.anyOf ?? []).map((m: any) => m.const).sort();
  check("ctx_summarize.mode schema enforces structural/code enum", enumVals.length === 2 && enumVals[0] === "code" && enumVals[1] === "structural");
  const sumOut = await h.execute("ctx_summarize", "sum-low", { text: "line ".repeat(1000), maxTokens: 1000 });
  const afterHook = await h.run("tool_result", {
    toolCallId: "sum-low",
    toolName: "ctx_summarize",
    input: {},
    details: sumOut.details,
    isError: false,
    content: sumOut.content,
  });
  check("ctx_summarize self-caps below low readOffloadThreshold and avoids re-offload",
    Buffer.byteLength(sumOut.content[0].text, "utf8") < 1024 && afterHook === undefined);

  // 5. CRLF outline readFrom aligns cleanly to next line start (not \n).
  const crlf = Array.from({ length: 4 }, (_, i) => `===== file${i}.ts =====\r\n` + "const a = 1;\r\n".repeat(60)).join("");
  const crlfPreview = buildPreview(crlf, 2048);
  const nextSlice = Buffer.from(crlf).subarray(crlfPreview.readFrom!).toString("utf8");
  check("CRLF outline readFrom starts on next line, not LF", nextSlice.startsWith("const a = 1;"));

  // 6. Telemetry largest omitted when no tokens prevented; atomic trim works on >2MB log.
  const telCwd = makeWorkspace();
  const tel = new ContextTelemetry();
  tel.record(telCwd, { strategy: "PASS", tool: "read", sourceBytes: 400, visibleBytes: 400, mainTokensPrevented: 0, mainTokensInjected: 100 });
  check("telemetry.largest is undefined when only 0-prevention PASS events exist", tel.summary(telCwd).largest === undefined);
  const logPath = join(telCwd, ".pi/context-store/context-events.jsonl");
  const bigLine = JSON.stringify({
    version: 3, timestamp: new Date().toISOString(), sessionId: tel.sessionId,
    strategy: "PASS", tool: "read", sourceBytes: 400, visibleBytes: 400,
    sourceTokens: 100, visibleTokens: 100, savedTokens: 0,
    mainTokensPrevented: 0, mainTokensInjected: 100, storeTokensWritten: 0,
    note: "x".repeat(200),
  });
  writeFileSync(logPath, `${bigLine}\n`.repeat(5600), { mode: 0o600 });
  check("seeded oversized telemetry log exceeds 2 MB", statSync(logPath).size > 2_000_000);
  tel.record(telCwd, { strategy: "PASS", tool: "read", sourceBytes: 400, visibleBytes: 400, mainTokensPrevented: 0, mainTokensInjected: 100 });
  const trimmedLines = readFileSync(logPath, "utf8").trim().split("\n");
  check("telemetry atomic trim caps event count to 5000 valid JSONL lines", trimmedLines.length === 5000 && JSON.parse(trimmedLines[0]).version === 3);
  if (process.platform !== "win32") check("trimmed telemetry log retains 0600 permissions", (statSync(logPath).mode & 0o077) === 0);

  // 7. Same-turn sequential tool batching does not falsely mark nextCall as "other".
  const batch = createHarness();
  await batch.run("turn_start", {});
  await batch.run("tool_call", { toolCallId: "t1", toolName: "read", input: { path: "big.txt" } });
  const res1 = await batch.run("tool_result", {
    toolCallId: "t1", toolName: "read", input: { path: "big.txt" },
    details: {}, isError: false, content: [{ type: "text", text: "a".repeat(20_000) }],
  });
  // Second tool in the SAME turn before the model has seen res1:
  await batch.run("tool_call", { toolCallId: "t2", toolName: "read", input: { path: "small.txt" } });
  // Next turn: model reads the handle from res1:
  await batch.run("turn_start", {});
  await batch.run("tool_call", { toolCallId: "t3", toolName: "ctx_read", input: { id: res1.details.ce_handle } });
  const nextBatch = new ContextTelemetry().summary(batch.cwd, true).offloadFollowUp.nextCall;
  check("same-turn sibling call does not falsely settle offload follow-up as other", nextBatch.read === 1 && nextBatch.other === 0);

  // Subsequent turn with unrelated tool settles as other:
  await batch.run("turn_start", {});
  await batch.run("tool_call", { toolCallId: "t4", toolName: "read", input: { path: "big2.txt" } });
  await batch.run("tool_result", {
    toolCallId: "t4", toolName: "read", input: { path: "big2.txt" },
    details: {}, isError: false, content: [{ type: "text", text: "b".repeat(20_000) }],
  });
  await batch.run("turn_start", {});
  await batch.run("tool_call", { toolCallId: "t5", toolName: "grep", input: { pattern: "foo" } });
  const nextBatch2 = new ContextTelemetry().summary(batch.cwd, true).offloadFollowUp.nextCall;
  check("next-turn unrelated call settles offload follow-up as other", nextBatch2.read === 1 && nextBatch2.other === 1);
  console.log("[ok] ctx_summarize modes/capping/schema, CRLF preview offsets, atomic telemetry trim, and turn-aware follow-up");
}

async function testPi16Integration(): Promise<void> {
  // 1. readFabricFullOutput rejects symlinked scratch directories.
  const targetDir = makeWorkspace();
  const full = "hello full content";
  writeFileSync(join(targetDir, "output.txt"), full);
  const symlinkScratch = join(tmpdir(), `pi-fabric-output-symlink-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  symlinkSync(targetDir, symlinkScratch);
  tempFiles.push(symlinkScratch);
  check("readFabricFullOutput rejects symlinked scratch directory",
    readFabricFullOutput(`truncated\n\n[Full output (${full.length} chars) saved to: ${join(symlinkScratch, "output.txt")}]`) === undefined);

  // 2. Pi 1.6.0 bash & codemode spilled fullOutputPath recovery and incomplete warning.
  const h = createHarness();
  const hex = `${Date.now().toString(16).padStart(16, "0").slice(-16)}`;
  const bashSpill = join(tmpdir(), `pi-bash-${hex}.log`);
  const bashFull = `HEAD-MARKER\n${"middle bash line\n".repeat(4000)}TAIL-MARKER`;
  writeFileSync(bashSpill, bashFull);
  tempFiles.push(bashSpill);
  const bashTruncated = `${bashFull.slice(-20_000)}\n\n[Showing lines 3000-4002 of 4002 (50KB limit). Full output: ${bashSpill}]`;
  const bashOff = await h.run("tool_result", {
    toolCallId: "bash-spill-1",
    toolName: "bash",
    input: { command: "dump" },
    details: { truncation: { truncated: true }, fullOutputPath: bashSpill },
    isError: false,
    content: [{ type: "text", text: bashTruncated }],
  });
  const bashStored = new ContextStore(h.cwd).read(bashOff.details.ce_handle, { length: Number.MAX_SAFE_INTEGER }).content;
  check("bash spilled full output is recovered whole into store",
    bashOff.details.ce_spilled_full_output === true && bashStored === bashFull);

  // Missing bash full output warns instead of claiming full result stored.
  const missingBashPath = join(tmpdir(), "pi-bash-0000000000000000.log");
  const missingBash = await h.run("tool_result", {
    toolCallId: "bash-spill-missing",
    toolName: "bash",
    input: { command: "dump2" },
    details: { truncation: { truncated: true }, fullOutputPath: missingBashPath },
    isError: false,
    content: [{ type: "text", text: `${"y".repeat(20_000)}\n\n[Showing lines 100-500 of 500. Full output: ${missingBashPath}]` }],
  });
  check("missing bash spilled output flags incomplete and does not claim full result stored",
    missingBash.details.ce_spilled_output_incomplete === true &&
    missingBash.content[0].text.includes("only truncated output was stored") &&
    !missingBash.content[0].text.includes("full result stored"));

  // Symlinked pi-codemode file is rejected.
  const outsideFile = join(targetDir, "secret.txt");
  writeFileSync(outsideFile, "do not read");
  const linkedCodemode = join(tmpdir(), `pi-codemode-${hex}.txt`);
  symlinkSync(outsideFile, linkedCodemode);
  tempFiles.push(linkedCodemode);
  check("readPiSpilledFullOutput rejects symlinked spilled file",
    readPiSpilledFullOutput("codemode", `[Full output: ${linkedCodemode} (read with offset/limit)]`, { fullOutputPath: linkedCodemode }) === undefined);

  // 3. Pi 1.6.0 codemode @options budget, tools.ctx_read surface, and nested read metadata retention.
  const payload = Array.from({ length: 800 }, (_, i) => `row ${String(i).padStart(4, "0")} codemode data\n`).join("");
  const payloadTokens = Math.ceil(Buffer.byteLength(payload, "utf8") / 4);
  const cmWithin = await h.run("tool_result", {
    toolCallId: "cm-fit",
    toolName: "codemode",
    input: { code: `// @options: {"max_output_tokens": ${payloadTokens}}\nreturn data;` },
    details: {},
    isError: false,
    content: [{ type: "text", text: payload }],
  });
  check("codemode result fitting // @options max_output_tokens stays inline", cmWithin === undefined);

  // fabric_exec raw // @options fallback also stays inline.
  const fabOpt = await h.run("tool_result", {
    toolCallId: "fab-opt",
    toolName: "fabric_exec",
    input: { code: `// @options: {"max_output_tokens": ${payloadTokens}}\nreturn data;` },
    details: {},
    isError: false,
    content: [{ type: "text", text: payload }],
  });
  check("fabric_exec raw // @options max_output_tokens fallback stays inline", fabOpt === undefined);

  // Codemode without @options offloads with tools.ctx_read recipe.
  await h.run("tool_call", { toolCallId: "cm-big", toolName: "codemode", input: { code: "return await tools.ctx_read({ id: 'h' });" } });
  const cmBig = await h.run("tool_result", {
    toolCallId: "cm-big",
    toolName: "codemode",
    input: { code: "return await tools.ctx_read({ id: 'h' });" },
    details: {},
    isError: false,
    content: [{ type: "text", text: payload }],
  });
  const cmNotice: string = cmBig.content[0].text;
  check("codemode offload notice uses tools.ctx_read surface", cmNotice.includes("Read: await tools.ctx_read("));
  check("codemode handle-reading re-offload names // @options max_output_tokens budget",
    cmNotice.includes(`// @options: {"max_output_tokens": ${payloadTokens}}`));

  // Nested ctx_read inside codemode keeps 512 KB budget AND retains locating header + paging note.
  const hugePayload = "line ".repeat(150_000); // 750 KB > 512 KB
  const bigHandle = new ContextStore(h.cwd).write("cm-huge", "test", hugePayload);
  await h.run("tool_call", { toolCallId: "cm-parent", toolName: "codemode", input: { code: "await tools.ctx_read({ id })" } });
  await h.run("tool_call", { toolCallId: "cm-parent/1", parentToolCallId: "cm-parent", toolName: "ctx_read", input: { id: bigHandle.id } });
  const cmNestedRead = await h.execute("ctx_read", "cm-parent/1", { id: bigHandle.id });
  const cmNestedText: string = cmNestedRead.content[0].text;
  check("nested ctx_read inside codemode uses 512 KB budget and retains header + paging note",
    Buffer.byteLength(cmNestedText, "utf8") > 100_000 &&
    cmNestedText.startsWith(`[ctx_read "${bigHandle.id}"`) &&
    cmNestedText.includes("use ctx_read with offset="));

  // 4. Pi 1.6.0 ToolDefinition metadata (annotations, promptSnippet, executionMode) & /ce completions.
  const readDef = h.tools.get("ctx_read");
  const sumDef = h.tools.get("ctx_summarize");
  const offloadDef = h.tools.get("ctx_offload");
  check("ctx_read registers Pi 1.6.0 annotations, promptSnippet, promptGuidelines, and parallel executionMode",
    readDef.annotations?.readOnlyHint === true && readDef.annotations?.idempotentHint === true &&
    typeof readDef.promptSnippet === "string" && Array.isArray(readDef.promptGuidelines) &&
    readDef.executionMode === "parallel");
  check("ctx_summarize registers Pi 1.6.0 annotations, promptSnippet, and parallel executionMode",
    sumDef.annotations?.readOnlyHint === true && typeof sumDef.promptSnippet === "string" && sumDef.executionMode === "parallel");
  check("ctx_offload registers Pi 1.6.0 annotations and promptSnippet",
    offloadDef.annotations?.destructiveHint === false && offloadDef.annotations?.idempotentHint === true && typeof offloadDef.promptSnippet === "string");

  const ceCmd = h.commands.get("ce");
  const statusCompletions = ceCmd.getArgumentCompletions("st");
  check("/ce command provides argument completions", Array.isArray(statusCompletions) && statusCompletions.some((c: any) => c.value === "status") && statusCompletions.some((c: any) => c.value === "status --all"));
  check("/ce command returns null for unmatched completion prefix", ceCmd.getArgumentCompletions("zzz") === null);

  // 5. Real Pi 1.6.0 AgentSession test: execute() runtime throw still yields isError=true.
  const sessionRoot = makeWorkspace();
  mkdirSync(join(sessionRoot, "agent"), { recursive: true });
  const providerId = "ce-pi16-faux";
  const faux = fauxProvider({ provider: providerId, api: "ce-pi16-faux-api" });
  const runtime = await ModelRuntime.create({ authPath: join(sessionRoot, "auth.json"), modelsPath: null, refreshOnCreate: false });
  runtime.registerNativeProvider(faux.provider);
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("ctx_read", { id: "does-not-exist" }, { id: "pi16-missing" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("handled missing handle"),
  ]);
  const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
  const loader = new DefaultResourceLoader({
    cwd: sessionRoot,
    agentDir: join(sessionRoot, "agent"),
    settingsManager: settings,
    extensionFactories: [contextEngineer as any],
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: "Test runtime error handling.",
  });
  await loader.reload();
  let session: any;
  try {
    ({ session } = await createAgentSession({
      cwd: sessionRoot,
      agentDir: join(sessionRoot, "agent"),
      model: faux.getModel(),
      modelRuntime: runtime,
      resourceLoader: loader,
      sessionManager: SessionManager.inMemory(sessionRoot),
      settingsManager: settings,
      tools: ["ctx_read"],
    }));
    await session.prompt("Read missing handle.");
    const toolRes = session.messages.find((m: any) => m.role === "toolResult" && m.toolCallId === "pi16-missing");
    check("Pi 1.6.0 AgentSession marks runtime ctx_read execute() throw as isError=true",
      toolRes?.isError === true && toolRes.content[0]?.text?.includes("no stored result"));
  } finally {
    session?.dispose();
    runtime.unregisterProvider(providerId);
  }
  console.log("[ok] Pi 1.6.0 codemode/bash integration, spilled output recovery, tool metadata, /ce completions, and AgentSession runtime errors");
}

try {
  await testSecretRedactionAndSkipPreview();
  await testStoreTtlJsonPathQueryAndLock();
  await testSummarizeAndPreviewAndTelemetry();
  await testPi16Integration();
  console.log(`Pi improvements: ${checks} checks passed`);
} finally {
  for (const path of tempFiles) if (existsSync(path)) rmSync(path, { recursive: true, force: true });
  for (const cwd of roots) rmSync(cwd, { recursive: true, force: true });
}

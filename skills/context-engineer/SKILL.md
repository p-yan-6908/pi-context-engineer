---
name: context-engineer
description: >-
  Use for offloaded tool results, handles or "see section" previews, ctx_read
  selection and paging, ctx_* errors, or deciding whether to filter, summarize
  or offload large data. Not for session history or repository search.
---

# Context Engineer

**Use the preview first.** If it answers the question, stop. Otherwise read the
handle instead of repeating the tool call: re-running costs context and can
repeat side effects. The notice gives one working read for that payload.
Repeated notices omit the preview. An incomplete-output warning means only
the visible fragment was recovered.

## Choose a slice

Call `ctx_read` directly, `extensions.ctx_read` inside `fabric_exec`, or
`tools.ctx_read` in Pi's built-in `codemode`. Pass `id` plus one selection:

| Need | Arguments | Continue with |
| --- | --- | --- |
| Part of any text, log or code | `offset`, `length` in UTF-8 bytes | `offset: nextOffset` |
| Matching lines | `query: "FAIL"` or `query: ["FAIL", "ERROR"]` (any term) | `cursor: nextCursor` |
| Named Fabric section | `section: "details.diff"` from the preview | `offset: nextOffset` within that section |
| One JSON value | `jsonPath: "$.items[0].name"` | Select a smaller field or another index |

- A text outline gives byte offsets. A head/tail preview's suggested range
  starts after the head. Repeat counts describe the sample, not the full blob.
- Queries are literal and case-sensitive by default. `ignoreCase: true` folds
  case. `regex: true` uses JS regexes per line and scans only the first 512 KB.
  Context windows merge. `maxMatches` limits the page, not `totalMatches`.
  Reuse the same id, terms, regex, ignoreCase and contextLines with a cursor;
  page size may change. Use cursors even for a single very long line.
- JSON paths accept dot and bracket keys (`$["odd.key"]`) and integer indices,
  not wildcards or slices. Multi-block results use `$.textBlocks[0].text`;
  each block's `index` gives its original position among media.

## Work inside Fabric

Filter or aggregate before returning data. Return `.text` or a small digest,
not the whole envelope. A program read returns up to 512 KB. Range text has
**no paging note**; check `.details.result.nextOffset` before assuming it is
complete. Direct reads and `codemode` show headers and paging instructions.

```ts
// Count matching lines across a whole handle without returning every match.
const r = await extensions.ctx_read({ id, query: ["FAIL", "ERROR"], contextLines: 0, maxMatches: 1 });
return { lines: r.details.result.totalMatches, byTerm: r.details.result.termMatches };
```

```ts
// Process complete lines across byte pages, carrying the unfinished line.
let offset = 0, carry = "", count = 0;
for (;;) {
  const page = await extensions.ctx_read({ id, offset });
  const lines = (carry + page.text).split("\n");
  carry = lines.pop() ?? "";
  for (const line of lines) if (line.startsWith("ERROR")) count++;
  const next = page.details.result.nextOffset;
  if (next === undefined) break;
  if (next <= offset) throw new Error("ctx_read did not advance");
  offset = next;
}
return count + Number(carry.startsWith("ERROR"));
```

- Save large external text for reuse: `const h = await extensions.ctx_offload({ key: "api", source: "mcp", data: text })`. Read `h.details.id`.
- For a deterministic digest use `ctx_summarize` with `id` or inline `text`.
  `structural` (default) shows JSON shape or head/tail; `code` shows imports
  and signatures. Stored input uses the first 512 KB. `maxTokens` defaults to 500.

## Recovery

- **No matches:** check case and the suggested terms. A phrase is one literal
  string; use an array for alternatives.
- **Invalid cursor:** restore the original query options or restart the query.
- **Not valid JSON / path not found / invalid bracket segment:** inspect the
  preview or query for a key. Fabric sections are not JSON. Use one index at a time.
- **Missing or ambiguous section:** use a listed name, a query or a byte range.
- **Missing or expired id:** check the workspace. Handles live in `.pi/context-store`
  (default one week, 500 MB). Only retry the source if necessary and safe.
- **Another offload after reading:** filter in the program. If the whole result
  is needed now, a fitting `maxOutputTokens` keeps it inline subject to host
  truncation and turn budgets. Inline text stays in later requests too.

CE normally offloads at 16 KB. Small results, calls without a read path and
intermediate program values stay inline. Extension-enabled Fabric Pi children
normally get `ctx_read` automatically; explicit empty or `+`/`-` tool lists
skip that grant. See the package README for configuration and telemetry.

/** Per-call execution lineage. No process-wide "a program is running" heuristic. */
import { FABRIC_NESTED_TOOL_CALL_ID_PREFIX } from "./compat/fabric.js";
export { FABRIC_NESTED_TOOL_CALL_ID_PREFIX };

export interface FabricExecutionScope {
  toolCallId: string;
  workspaceRoot: string;
  startedAt: number;
}

export class FabricExecutionScopes {
  private readonly active = new Map<string, FabricExecutionScope>();
  private readonly parents = new Map<string, string>();
  private readonly toolNames = new Map<string, string>();
  private readonly reads = new Map<string, Set<string>>();

  /** Pi's native executeTool assigns arbitrary IDs and supplies explicit parent metadata. */
  observeCall(toolCallId: string, parentToolCallId?: string, toolName?: string): void {
    if (parentToolCallId && parentToolCallId !== toolCallId) this.parents.set(toolCallId, parentToolCallId);
    if (toolName) this.toolNames.set(toolCallId, toolName);
  }

  start(scope: FabricExecutionScope): void {
    this.active.set(scope.toolCallId, scope);
  }

  finish(toolCallId: string): boolean {
    this.parents.delete(toolCallId);
    this.toolNames.delete(toolCallId);
    this.reads.delete(toolCallId);
    return this.active.delete(toolCallId);
  }

  get size(): number { return this.active.size; }

  isNestedToolResult(toolCallId: string, parentToolCallId?: string): boolean {
    return !!parentToolCallId || this.parents.has(toolCallId) ||
      toolCallId.startsWith(FABRIC_NESTED_TOOL_CALL_ID_PREFIX);
  }

  rootToolCallId(toolCallId: string): string {
    const visited = new Set<string>();
    let root = toolCallId;
    while (this.parents.has(root) && !visited.has(root)) {
      visited.add(root);
      root = this.parents.get(root)!;
    }
    return root;
  }

  rootToolName(toolCallId: string): string | undefined {
    return this.toolNames.get(this.rootToolCallId(toolCallId));
  }

  /** Associate a handle read with its outermost calling tool, across arbitrary nesting. */
  noteHandleRead(toolCallId: string, handle: string): void {
    const root = this.rootToolCallId(toolCallId);
    if (root === toolCallId) return;
    const handles = this.reads.get(root) ?? new Set<string>();
    // Bound metadata without guessing ownership of concurrent executions.
    if (handles.size < 64) handles.add(handle);
    this.reads.set(root, handles);
  }

  takeReadHandles(toolCallId: string): string[] {
    const handles = [...(this.reads.get(toolCallId) ?? [])];
    this.reads.delete(toolCallId);
    return handles;
  }

  clear(): void {
    this.active.clear();
    this.parents.clear();
    this.toolNames.clear();
    this.reads.clear();
  }
}

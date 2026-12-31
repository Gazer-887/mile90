const IDEMPOTENT_TOOLS = new Set([
  'read_file', 'list_dir', 'find_files', 'search_code', 'file_history',
  'inspect_app', 'workbench_show', 'activate_skill', 'web_search', 'fetch_url', 'read_tool_output',
]);

/** 新工具默认按有副作用处理，直到明确核实可安全重试。 */
export function isToolIdempotent(name: string): boolean {
  return IDEMPOTENT_TOOLS.has(name);
}

import { TOOLSET_IDS, type ToolsetId, type ToolsetItem } from '@ipc/contracts'

interface ToolsetDef {
  extraTools?: string[]
  prefixes?: string[]
  staticTools?: string[]
}

const TOOLSET_DEFS: Record<ToolsetId, ToolsetDef> = {
  browser_automation: { prefixes: ['browser_'] },
  file_operations: { extraTools: ['read_file', 'write_file', 'patch', 'list_directory', 'search_files'] },
  terminal: { extraTools: ['terminal'] },
  code_execution: { extraTools: ['execute_code'] },
  process_management: { extraTools: ['process'] },
  memory: { staticTools: ['memory_retain', 'memory_recall', 'memory_inspect'] },
  web_tools: { staticTools: ['web_search', 'web_extract'] },
  messaging: { staticTools: ['send_message_tool'] },
  scheduled_tasks: { staticTools: ['cronjob', 'companion_wait'] },
  agent_delegation: { staticTools: ['agent_delegate_tool'] },
  computer_use: { extraTools: ['computer_use'] },
  media_analysis: { extraTools: ['vision_analyze'] },
  system_awareness: {
    extraTools: [
      'system.get_idle_seconds',
      'system.is_screen_locked',
      'system.get_focused_app',
      'system.is_fullscreen',
      'system.snapshot',
      'system.get_power_state',
      'system.get_windows',
      'system.open_application',
      'system.get_work_area',
      'system.get_cursor_pos',
      'system.click_at'
    ]
  }
}

export function isToolsetId(id: unknown): id is ToolsetId {
  return typeof id === 'string' && Object.hasOwn(TOOLSET_DEFS, id)
}

// Set 保持首次加入的顺序并去重：静态工具无条件列出，前缀与额外工具只取 Runner 实际提供的。
function toolNamesForToolset(def: ToolsetDef, availableNames: Set<string>): string[] {
  const names = new Set(def.staticTools)

  for (const prefix of def.prefixes ?? []) {
    for (const name of availableNames) {
      if (name.startsWith(prefix)) {
        names.add(name)
      }
    }
  }

  for (const name of def.extraTools ?? []) {
    if (availableNames.has(name)) {
      names.add(name)
    }
  }

  return [...names]
}

export function buildToolsetRoster(schemas: Array<{ name: string }>, disabledToolsetIds: Set<string>): ToolsetItem[] {
  const availableNames = new Set(schemas.map(s => s.name))

  return TOOLSET_IDS.map(id => ({
    enabled: !disabledToolsetIds.has(id),
    id,
    toolNames: toolNamesForToolset(TOOLSET_DEFS[id], availableNames)
  }))
}

import { HostConnectionError } from './native-host-client.mjs'

export const NATIVE_COMMAND_NAMES = Object.freeze(['compact', 'goal'])
export const NATIVE_COMMAND_ENGINES = Object.freeze(['codex', 'claude-code', 'antigravity'])

const CODEX_GOAL_STATUS_LABELS = Object.freeze({
  active: '进行中',
  paused: '已暂停',
  blocked: '已阻塞',
  usageLimited: '额度受限',
  budgetLimited: '预算受限',
  complete: '已完成',
})

/** Only a leading, explicit human command owns this dispatch; quoted/inline text does not. */
export function nativeCommandInput(messages) {
  const users = messages.filter(message => message.source?.kind === 'user')
  const user = users.find(message => message.content?.[0]?.type === 'text' && /^\s*\/(?:compact|goal)(?=\s|$)/u.test(message.content[0].text))
  if (!user) return undefined
  if (users.length !== 1 || user.content.some(block => block.type !== 'text')) throw new HostConnectionError('HOST_COMMAND_INPUT', '原生命令只能单独发送，不支持附件或合并多条用户输入')
  const text = user.content.map(block => block.text).join('\n').trim()
  if (text.length > 65536 || text.includes('\0')) throw new HostConnectionError('HOST_COMMAND_INPUT', '原生命令参数过长或包含无效字符')
  const match = /^\/(compact|goal)(?:\s+([\s\S]*))?$/u.exec(text)
  return { name: match[1], text: match[2] ?? '', message: user }
}

/** Resolve by exact native invocation, never guess a dynamic command id. */
export function nativeCommandDescriptor(catalog, name) {
  const command = catalog?.commands?.find(row => row.invocation === `/${name}`)
  if (!command || typeof command.id !== 'string' || !command.id || !['text', 'none'].includes(command.argumentMode)) throw new HostConnectionError('HOST_COMMAND_UNSUPPORTED', `当前 Host 未提供原生 /${name}；未发送普通提示词`)
  return command
}

/** Parse Codex native `/goal` arguments into official `thread/goal/*` operations. */
export function parseCodexGoalCommand(rawText) {
  const trimmed = typeof rawText === 'string' ? rawText.trim() : ''
  if (!trimmed) return { action: 'get' }
  if (/^clear$/iu.test(trimmed)) return { action: 'clear' }
  if (/^pause$/iu.test(trimmed)) return { action: 'pause' }
  if (/^resume$/iu.test(trimmed)) return { action: 'resume' }
  return { action: 'set', objective: trimmed }
}

function formatCodexGoalDetails(goal) {
  if (!goal || typeof goal !== 'object') return ''
  const status = CODEX_GOAL_STATUS_LABELS[goal.status] ?? goal.status ?? '未知'
  const lines = [`- **状态**：${status}`]
  if (typeof goal.objective === 'string' && goal.objective.trim()) {
    lines.push(`- **目标**：${goal.objective.trim()}`)
  }
  const metrics = []
  if (Number.isFinite(goal.tokensUsed) && goal.tokensUsed > 0) {
    metrics.push(Number.isFinite(goal.tokenBudget) && goal.tokenBudget > 0
      ? `Token：${goal.tokensUsed.toLocaleString()} / ${goal.tokenBudget.toLocaleString()}`
      : `Token：${goal.tokensUsed.toLocaleString()}`)
  }
  if (Number.isFinite(goal.timeUsedSeconds) && goal.timeUsedSeconds > 0) {
    metrics.push(`耗时：${goal.timeUsedSeconds}s`)
  }
  if (metrics.length > 0) lines.push(`- **统计**：${metrics.join(' · ')}`)
  return lines.join('\n')
}

export function formatCodexGoalReply(action, result) {
  if (action === 'get') {
    if (!result?.goal) return '当前 Codex 会话尚未设置原生 Goal。可用 `/goal <目标描述>` 设置完成条件。'
    return `当前 Codex 原生 Goal：\n${formatCodexGoalDetails(result.goal)}`
  }
  if (action === 'clear') {
    return result?.cleared ? '已清除当前 Codex 会话的原生 Goal。' : '当前 Codex 会话没有已设置的 Goal。'
  }
  const details = formatCodexGoalDetails(result?.goal)
  if (action === 'pause') return details ? `已暂停当前 Codex 原生 Goal：\n${details}` : '已暂停当前 Codex 原生 Goal。'
  if (action === 'resume') return details ? `已恢复当前 Codex 原生 Goal：\n${details}` : '已恢复当前 Codex 原生 Goal。'
  return details
    ? `已设置当前 Codex 原生 Goal（将在后续执行中持续对照该目标推进）：\n${details}`
    : '已设置当前 Codex 原生 Goal。'
}

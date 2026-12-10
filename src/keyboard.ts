export const DAILY_COMMAND = '今日小猪'
export const PIGSTY_COMMAND = '我的猪圈'

export type KeyboardScope = 'daily' | 'pigsty'

export interface RawKeyboardPermission {
  type: number
  specify_user_ids?: string[]
  specify_role_ids?: string[]
  [field: string]: unknown
}

export interface RawKeyboardAction {
  type: number
  permission: RawKeyboardPermission
  data: string
  reply?: boolean
  enter?: boolean
  anchor?: number
  click_limit?: number
  at_bot_show_channel_list?: boolean
  unsupport_tips?: string
  [field: string]: unknown
}

export interface RawKeyboardRenderData {
  label: string
  visited_label?: string
  style?: number
  [field: string]: unknown
}

export interface RawKeyboardButton {
  id?: string
  render_data: RawKeyboardRenderData
  action: RawKeyboardAction
  [field: string]: unknown
}

export interface RawKeyboardRow {
  buttons: RawKeyboardButton[]
  [field: string]: unknown
}

export interface RawKeyboardContent {
  rows: RawKeyboardRow[]
  [field: string]: unknown
}

export const DAILY_KEYBOARD_TEMPLATE = `{"rows":[{"buttons":[{"id":"rollpig-${PIGSTY_COMMAND}","render_data":{"label":"${PIGSTY_COMMAND}","visited_label":"${PIGSTY_COMMAND}","style":1},"action":{"type":2,"permission":{"type":0,"specify_user_ids":["\${userId}"]},"data":"\${pigstyCommand}","reply":false,"enter":false,"unsupport_tips":"请更新 QQ 客户端后重试。"}}]}]}`

export const PIGSTY_KEYBOARD_TEMPLATE = `{"rows":[{"buttons":[{"id":"rollpig-${DAILY_COMMAND}","render_data":{"label":"${DAILY_COMMAND}","visited_label":"${DAILY_COMMAND}","style":1},"action":{"type":2,"permission":{"type":0,"specify_user_ids":["\${userId}"]},"data":"\${dailyCommand}","reply":false,"enter":false,"unsupport_tips":"请更新 QQ 客户端后重试。"}}]}]}`

export class RawKeyboardError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RawKeyboardError'
  }
}

const PLACEHOLDER_PATTERN = /\$\{[^}]*\}/g

const REPRESENTATIVE_VARIABLES = { userId: 'mock-openid' }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string')

const keyboardConfigFieldOf = (scope: KeyboardScope) => `${scope}RawKeyboard`

function substitute(template: string, userId: string, field: string) {
  return template.replace(PLACEHOLDER_PATTERN, (placeholder) => {
    switch (placeholder) {
      case '${userId}':
        return userId
      case '${dailyCommand}':
        return DAILY_COMMAND
      case '${pigstyCommand}':
        return PIGSTY_COMMAND
      default:
        throw new RawKeyboardError(
          `配置项 ${field} 使用了未知的占位符 ${placeholder}，仅支持 \${userId}、\${dailyCommand} 和 \${pigstyCommand}。`)
    }
  })
}

function validatePermission(permission: unknown, field: string, position: string): RawKeyboardPermission {
  if (!isRecord(permission) || typeof permission.type !== 'number') {
    throw new RawKeyboardError(`配置项 ${field} 中 ${position} 的 permission 缺失或缺少数值型的 type 字段。`)
  }
  if (permission.specify_user_ids !== undefined && !isStringArray(permission.specify_user_ids)) {
    throw new RawKeyboardError(`配置项 ${field} 中 ${position} 的 permission.specify_user_ids 必须是字符串数组。`)
  }
  if (permission.specify_role_ids !== undefined && !isStringArray(permission.specify_role_ids)) {
    throw new RawKeyboardError(`配置项 ${field} 中 ${position} 的 permission.specify_role_ids 必须是字符串数组。`)
  }
  return permission as RawKeyboardPermission
}

function validateAction(action: unknown, field: string, position: string): RawKeyboardAction {
  if (!isRecord(action) || typeof action.type !== 'number' || typeof action.data !== 'string') {
    throw new RawKeyboardError(`配置项 ${field} 中 ${position} 的 action 缺失或缺少数值型的 type、字符串型的 data 字段。`)
  }
  validatePermission(action.permission, field, position)
  if (action.reply !== undefined && typeof action.reply !== 'boolean') {
    throw new RawKeyboardError(`配置项 ${field} 中 ${position} 的 action.reply 必须是布尔值。`)
  }
  if (action.enter !== undefined && typeof action.enter !== 'boolean') {
    throw new RawKeyboardError(`配置项 ${field} 中 ${position} 的 action.enter 必须是布尔值。`)
  }
  if (action.anchor !== undefined && typeof action.anchor !== 'number') {
    throw new RawKeyboardError(`配置项 ${field} 中 ${position} 的 action.anchor 必须是数值。`)
  }
  if (action.click_limit !== undefined && typeof action.click_limit !== 'number') {
    throw new RawKeyboardError(`配置项 ${field} 中 ${position} 的 action.click_limit 必须是数值。`)
  }
  if (action.at_bot_show_channel_list !== undefined && typeof action.at_bot_show_channel_list !== 'boolean') {
    throw new RawKeyboardError(`配置项 ${field} 中 ${position} 的 action.at_bot_show_channel_list 必须是布尔值。`)
  }
  if (action.unsupport_tips !== undefined && typeof action.unsupport_tips !== 'string') {
    throw new RawKeyboardError(`配置项 ${field} 中 ${position} 的 action.unsupport_tips 必须是字符串。`)
  }
  return action as RawKeyboardAction
}

function validateButton(button: unknown, field: string, position: string): RawKeyboardButton {
  if (!isRecord(button)) {
    throw new RawKeyboardError(`配置项 ${field} 中 ${position} 必须是按钮对象。`)
  }
  if (button.id !== undefined && typeof button.id !== 'string') {
    throw new RawKeyboardError(`配置项 ${field} 中 ${position} 的 id 必须是字符串。`)
  }
  const renderData = button.render_data
  if (!isRecord(renderData) || typeof renderData.label !== 'string') {
    throw new RawKeyboardError(`配置项 ${field} 中 ${position} 的 render_data 缺失或缺少字符串型的 label 字段。`)
  }
  if (renderData.visited_label !== undefined && typeof renderData.visited_label !== 'string') {
    throw new RawKeyboardError(`配置项 ${field} 中 ${position} 的 render_data.visited_label 必须是字符串。`)
  }
  if (renderData.style !== undefined && typeof renderData.style !== 'number') {
    throw new RawKeyboardError(`配置项 ${field} 中 ${position} 的 render_data.style 必须是数值。`)
  }
  validateAction(button.action, field, position)
  return button as RawKeyboardButton
}

export function prepareRawKeyboard(
  template: string,
  scope: KeyboardScope,
  variables: { userId: string },
): RawKeyboardContent | null {
  const field = keyboardConfigFieldOf(scope)
  if (!template?.trim()) return null
  const raw = substitute(template, variables.userId, field)
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new RawKeyboardError(`配置项 ${field} 展开后不是有效的 JSON：${error instanceof Error ? error.message : error}`)
  }
  if (!isRecord(parsed)) {
    throw new RawKeyboardError(`配置项 ${field} 展开后必须是 JSON 对象。`)
  }
  if ('keyboard' in parsed || 'content' in parsed) {
    throw new RawKeyboardError(`配置项 ${field} 必须直接以 rows 为根，不要包 keyboard 或 content 外层。`)
  }
  if (!Array.isArray(parsed.rows)) {
    throw new RawKeyboardError(`配置项 ${field} 展开后必须包含 rows 数组。`)
  }
  parsed.rows.forEach((row, rowIndex) => {
    if (!isRecord(row) || !Array.isArray(row.buttons)) {
      throw new RawKeyboardError(`配置项 ${field} 中第 ${rowIndex} 行缺少 buttons 数组。`)
    }
    row.buttons.forEach((button, buttonIndex) => {
      const validated = validateButton(button, field, `第 ${rowIndex} 行第 ${buttonIndex} 个按钮`)
      if (validated.id === undefined) validated.id = `rollpig-${scope}-r${rowIndex}-b${buttonIndex}`
    })
  })
  const resolvedIds = parsed.rows.flatMap((row) => row.buttons.map((button) => button.id ?? ''))
  const duplicate = resolvedIds.find((id, index) => resolvedIds.indexOf(id) !== index)
  if (duplicate) {
    throw new RawKeyboardError(`配置项 ${field} 中存在重复的按钮 ID ${duplicate}。`)
  }
  if (!parsed.rows.length) return null
  return parsed as RawKeyboardContent
}

export function validateRawKeyboardConfig(template: string, scope: KeyboardScope) {
  if (!template?.trim()) return
  prepareRawKeyboard(template, scope, REPRESENTATIVE_VARIABLES)
}

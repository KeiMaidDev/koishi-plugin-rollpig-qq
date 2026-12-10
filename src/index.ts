import { resolve } from 'node:path'
import { Context, Schema } from 'koishi'
import { DailyPigError, DailyPigService } from './daily-pig'
import {
  DAILY_COMMAND, DAILY_KEYBOARD_TEMPLATE, PIGSTY_COMMAND, PIGSTY_KEYBOARD_TEMPLATE,
  prepareRawKeyboard, validateRawKeyboardConfig,
} from './keyboard'
import { PigRepository, registerModels } from './persistence'
import { QQPresentation, type ImagePublisher } from './presentation'
import { PigRenderer } from './renderer'
import { DEFAULT_PUBLIC_MANIFEST_URL, ResourcePackRepository } from './resource-pack'
import type { ToImageFontHandle, ToImageServiceLike } from './types'

export const name = 'rollpig'

const BUILT_IN_FONT_PATH = resolve(__dirname, '../assets/fonts/SourceHanSansSC-Medium.otf')
const DEFAULT_FONT_FAMILY = 'Noto Sans CJK SC'

export interface Config {
  resourceSync: boolean
  manifestUrl: string
  syncInterval: number
  requestTimeout: number
  manifestSizeLimit: number
  fileSizeLimit: number
  dailyRawKeyboard: string
  pigstyRawKeyboard: string
}

const keyboardTemplateSchema = (description: string) =>
  Schema.string().role('textarea', { rows: [8, 12] }).collapse().description(description)

export const Config: Schema<Config> = Schema.intersect([
  Schema.object({
    resourceSync: Schema.boolean().default(true).description('启用公开资源包后台同步'),
    manifestUrl: Schema.string().default(DEFAULT_PUBLIC_MANIFEST_URL).description('公开资源清单 URL'),
    syncInterval: Schema.number().min(60_000).default(86_400_000).description('同步间隔（毫秒）'),
    requestTimeout: Schema.number().min(1_000).default(15_000).description('请求超时（毫秒）'),
    manifestSizeLimit: Schema.number().min(1_024).default(1_048_576).description('清单大小上限（字节）'),
    fileSizeLimit: Schema.number().min(1_024).default(33_554_432).description('单文件大小上限（字节）'),
  }),
  Schema.object({
    dailyRawKeyboard: keyboardTemplateSchema(
      '「今日小猪」回复按钮 JSON 模板，支持 ${userId}、${dailyCommand}、${pigstyCommand}，留空禁用按钮')
    .default(DAILY_KEYBOARD_TEMPLATE),
    pigstyRawKeyboard: keyboardTemplateSchema(
      '「我的猪圈」回复按钮 JSON 模板，支持 ${userId}、${dailyCommand}、${pigstyCommand}，留空禁用按钮')
    .default(PIGSTY_KEYBOARD_TEMPLATE),
  }).collapse().description('QQ 官方按钮设置'),
]) as Schema<Config>

export const inject = { required: ['database', 'toImageService'], optional: ['assets'] }

function existingFontHashes(toImageService: ToImageServiceLike): Set<string> {
  const pool = (toImageService.fontManagement as { fontPool?: Record<string, ToImageFontHandle> }).fontPool
  return new Set(pool ? Object.keys(pool) : [])
}

export function apply(ctx: Context, config: Config) {
  validateRawKeyboardConfig(config.dailyRawKeyboard, 'daily')
  validateRawKeyboardConfig(config.pigstyRawKeyboard, 'pigsty')
  registerModels(ctx)
  const logger = ctx.logger('rollpig')
  const getToImageService = () => (ctx as Context & { toImageService: ToImageServiceLike }).toImageService

  let fontFamilies = [DEFAULT_FONT_FAMILY]
  let ownedFonts: ToImageFontHandle[] = []
  let disposed = false

  const fontReady = (async () => {
    try {
      const service = getToImageService()
      const before = existingFontHashes(service)
      const loaded = await service.fontManagement.loadFontFiles([BUILT_IN_FONT_PATH])
      const newlyAdded = loaded.filter((font) => !before.has(font.hash))
      if (disposed) {
        if (newlyAdded.length) service.fontManagement.removeFont(newlyAdded)
        return
      }
      ownedFonts = newlyAdded
      const families = Array.from(new Set(loaded.map((font) => font.family).filter(Boolean)))
      if (families.length) fontFamilies = families
    } catch (error) {
      logger.warn('注册内置思源黑体至 toImageService 失败，将回退服务默认字体：%s', error)
    }
  })()

  ctx.on('dispose', () => {
    disposed = true
    if (!ownedFonts.length) return
    const toRemove = ownedFonts
    ownedFonts = []
    try {
      getToImageService()?.fontManagement?.removeFont(toRemove)
    } catch {
      // toImageService 已先行销毁时忽略清理异常
    }
  })

  const rendererService: ToImageServiceLike = {
    get fontManagement() { return getToImageService().fontManagement },
    get toReactElement() { return getToImageService().toReactElement },
    takumiRenderer: {
      render: async (params) => {
        await fontReady
        return getToImageService().takumiRenderer.render(params)
      },
    },
  }

  const resources = new ResourcePackRepository(ctx, logger, () => rendererService)
  const service = new DailyPigService(new PigRepository(ctx), () => resources.current)
  const presentation = new QQPresentation(
    new PigRenderer(rendererService, () => fontFamilies),
    () => (ctx as Context & { assets?: ImagePublisher }).assets,
    logger,
  )

  const isOrdinaryQQGroup = (session: { platform: string; isDirect: boolean; guildId?: string; channelId?: string }) =>
    session.platform === 'qq' && !session.isDirect && !!session.guildId && session.guildId === session.channelId

  ctx.command(`${DAILY_COMMAND} [argument:text]`, { checkArgCount: false })
    .alias('今天是什么小猪')
    .action(async ({ session }, argument) => {
      if (!session || !isOrdinaryQQGroup(session) || argument?.trim()) return
      const keyboard = prepareRawKeyboard(config.dailyRawKeyboard, 'daily', { userId: session.userId })
      try {
        const result = await service.resolve(session.platform, session.userId)
        await presentation.daily(session, resources.current, result, keyboard)
      } catch (error) {
        const missing = error instanceof DailyPigError && error.code === 'recorded-pig-missing'
        logger.warn('Daily Pig 请求失败：%s', error)
        return missing
          ? '你的今日小猪已经确定，但当前资源暂不可用，请稍后再试。'
          : '猪圈数据暂时不可用，请稍后再试。'
      }
    })

  ctx.command(`${PIGSTY_COMMAND} [argument:text]`, { checkArgCount: false })
    .alias('我的小猪')
    .action(async ({ session }, argument) => {
      if (!session || !isOrdinaryQQGroup(session) || argument?.trim()) return
      const keyboard = prepareRawKeyboard(config.pigstyRawKeyboard, 'pigsty', { userId: session.userId })
      try {
        const displayName = session.author?.nick || session.author?.name || session.username || session.userId
        const pack = resources.current
        const summary = await service.pigsty(session.platform, session.userId, displayName, pack)
        await presentation.pigsty(session, pack, summary, keyboard)
      } catch (error) {
        logger.warn('Pigsty 请求失败：%s', error)
        return '猪圈数据暂时不可用，请稍后再试。'
      }
    })

  const synchronize = async () => {
    try {
      const activated = await resources.synchronize({
        enabled: config.resourceSync,
        manifestUrl: config.manifestUrl,
        timeout: config.requestTimeout,
        manifestLimit: config.manifestSizeLimit,
        fileLimit: config.fileSizeLimit,
      })
      if (activated) logger.info('公开资源包已更新至 %s。', resources.current.version)
    } catch (error) {
      logger.warn('公开资源包同步失败，继续使用当前资源：%s', error)
    }
  }
  ctx.on('ready', () => {
    void resources.restore(config.resourceSync).then(() => config.resourceSync && synchronize())
  })
  if (config.resourceSync) {
    ctx.setInterval(synchronize, config.syncInterval)
  }
}

export * from './daily-pig'
export * from './keyboard'
export * from './persistence'
export * from './presentation'
export * from './renderer'
export * from './resource-pack'
export * from './types'

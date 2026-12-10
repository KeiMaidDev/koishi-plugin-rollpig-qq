import { h, type Logger, type Session } from 'koishi'
import { exLevelOf } from './persistence'
import { appearance, pigstyGridDimensions, PigRenderer } from './renderer'
import type { RawKeyboardContent } from './keyboard'
import type { DailyPigResult, PigstySummary, ResourcePack } from './types'

export interface ImagePublisher {
  upload(source: string, filename: string): Promise<string>
}

function rawMarkdown(content: string, keyboard?: RawKeyboardContent | null) {
  if (!keyboard) {
    return h('qq:rawmarkdown-without-keyboard', { content })
  }
  return h('qq:rawmarkdown', {
    markdown: { content },
    keyboard: { content: keyboard },
  })
}

function escapeMarkdownImageUrl(url: string) {
  return url
    .replace(/\s/g, '%20')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
}

export function dailyFallback(result: DailyPigResult) {
  const pig = appearance(result.pig, exLevelOf(result.progress.copies))
  return `你今天的小猪是：${pig.name}\n${pig.description}\n${pig.analysis}\nLv. ${exLevelOf(result.progress.copies)}（${result.progress.copies} 只）\n发送「我的猪圈」查看收藏。`
}

export function pigstyFallback(summary: PigstySummary) {
  const favorite = summary.favorite
    ? `${summary.favorite.pig.name} Lv.${exLevelOf(summary.favorite.progress.copies)}，抓到过${summary.favorite.progress.copies}次`
    : '暂无'
  return `【${summary.displayName}的猪圈】\n📦 已收集：${summary.owned} / ${summary.total}\n⭐ 收集率：${summary.rate.toFixed(2)}%\n🐷 本命猪：${favorite}\n发送「今日小猪」继续收集。`
}

function imageData(source: Buffer) {
  return `data:image/png;base64,${source.toString('base64')}`
}

function escapeResourceMarkdownText(value: string) {
  return value
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\\`*_\[\]{}~()#+\-.!<>|]/g, '\\$&')
}

export class QQPresentation {
  private getAssets: () => ImagePublisher | undefined

  constructor(
    private renderer: PigRenderer,
    assets?: ImagePublisher | (() => ImagePublisher | undefined),
    private logger?: Pick<Logger, 'warn'>,
  ) {
    this.getAssets = typeof assets === 'function' ? assets : () => assets
  }

  async daily(session: Session, pack: ResourcePack, result: DailyPigResult, keyboard?: RawKeyboardContent | null) {
    const fallback = dailyFallback(result)
    const assets = this.getAssets()
    if (!assets) {
      this.logger?.warn('未检测到可用的 assets 服务，今日小猪已降级为纯文本发送。')
      await session.send(fallback)
      return
    }
    try {
      const png = await this.renderer.daily(pack, result)
      const source = escapeMarkdownImageUrl(await assets.upload(imageData(png), 'daily-pig.png'))
      const pig = appearance(result.pig, exLevelOf(result.progress.copies))
      const status = result.isNewPig
        ? '🎉 抓到一只新猪猪啦！'
        : result.createdToday
          ? `💫 这是你第${result.progress.copies}次抓到这只猪猪啦\\~`
          : '🔍今天已经抽过了哦\\~'
      const nameLine = result.isNewPig
        ? `### 【${escapeResourceMarkdownText(pig.name)}】`
        : `### 【${escapeResourceMarkdownText(pig.name)}】Lv.${exLevelOf(result.progress.copies)}`
      const content = [
        `<@${session.userId}>`,
        status,
        `![今日小猪 #100px #100px](${source})`,
        nameLine,
        escapeResourceMarkdownText(pig.description),
        `>${escapeResourceMarkdownText(pig.analysis)}`,
      ].join('\n')
      await session.send(rawMarkdown(content, keyboard))
    } catch (error) {
      this.logger?.warn('发送今日小猪 RawMarkdown 失败，已降级为纯文本：%s', error)
      await session.send(fallback)
    }
  }

  async pigsty(session: Session, pack: ResourcePack, summary: PigstySummary, keyboard?: RawKeyboardContent | null) {
    const fallback = pigstyFallback(summary)
    const assets = this.getAssets()
    if (!assets) {
      this.logger?.warn('未检测到可用的 assets 服务，我的猪圈已降级为纯文本发送。')
      await session.send(fallback)
      return
    }
    try {
      let favoriteLine = '🐷 本命猪：暂无'
      if (summary.favorite) {
        const level = exLevelOf(summary.favorite.progress.copies)
        const current = appearance(summary.favorite.pig, level)
        const bytes = await this.renderer.favorite(pack, summary.favorite.pig, level)
        const favoriteSource = escapeMarkdownImageUrl(await assets.upload(imageData(bytes), 'favorite-pig.png'))
        favoriteLine = `🐷 本命猪：![本命猪 #30px #30px](${favoriteSource}) ${escapeResourceMarkdownText(current.name)} Lv.${level}，抓到过${summary.favorite.progress.copies}次`
      }

      const png = await this.renderer.pigsty(pack, summary)
      const gridSource = escapeMarkdownImageUrl(await assets.upload(imageData(png), 'pigsty-grid.png'))
      const gridSize = pigstyGridDimensions(summary.total)
      const content = [
        `[<@${session.userId}>]的猪圈`,
        `📦 已收集：${summary.owned} / ${summary.total}`,
        `⭐ 收集率：${summary.rate.toFixed(2)}%`,
        favoriteLine,
        `![猪猪图鉴 #${gridSize.displayWidth}px #${gridSize.displayHeight}px](${gridSource})`,
      ].join('\n')
      await session.send(rawMarkdown(content, keyboard))
    } catch (error) {
      this.logger?.warn('发送我的猪圈 RawMarkdown 失败，已降级为纯文本：%s', error)
      await session.send(fallback)
    }
  }
}

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { exLevelOf } from './persistence'
import type {
  DailyPigResult, PigDefinition, PigstyEntry, PigstySummary,
  ResourcePack, ToImageFetchedResource, ToImageServiceLike,
} from './types'

const packCacheKey = (pack: ResourcePack) => pack.cacheKey ?? pack.version
const BUILT_IN_ORDINARY_PIG = readFileSync(resolve(__dirname, '../assets/image/pig.png'))
const BUILT_IN_HEADER_SRC = 'rollpig://builtin/ordinary-pig'
const DEFAULT_FONT_FAMILIES = ['Noto Sans CJK SC']

export const PIGSTY_GRID_WIDTH = 2400
export const PIGSTY_GRID_COLUMNS = 20
export const PIGSTY_GRID_HEADER_HEIGHT = 168
export const PIGSTY_GRID_CELL_HEIGHT = 164
export const PIGSTY_GRID_GAP = 6
export const PIGSTY_GRID_PADDING = 36

export function pigstyGridHeight(total: number) {
  const rows = Math.ceil(total / PIGSTY_GRID_COLUMNS)
  return PIGSTY_GRID_PADDING * 2 + PIGSTY_GRID_HEADER_HEIGHT
    + rows * PIGSTY_GRID_CELL_HEIGHT + Math.max(0, rows - 1) * PIGSTY_GRID_GAP
}

export function pigstyGridDimensions(total: number) {
  const renderHeight = pigstyGridHeight(total)
  return {
    renderWidth: PIGSTY_GRID_WIDTH,
    renderHeight,
    displayWidth: PIGSTY_GRID_WIDTH / 2,
    displayHeight: renderHeight / 2,
  }
}

const PIGSTY_GRID_CELL_WIDTH = 110
const EX_RIBBON_COLORS = ['#8a929d', '#42a86b', '#32aebb', '#4f7edb', '#ed8b3a', '#e84d8a']

const DAILY_JSX = `
<div style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', backgroundColor: '#fff4f6', padding: 40 }}>
  <div style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', backgroundColor: '#ffffff', borderRadius: 28 }}>
    <img src={src} style={{ width: 600, height: 600, objectFit: 'contain' }} />
  </div>
</div>
`

const FAVORITE_JSX = `
<div style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
  <img src={src} style={{ width: 112, height: 112, objectFit: 'contain' }} />
</div>
`

const PIGSTY_JSX = `
<div style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', backgroundColor: '#dff3fb', padding: padding }}>
  <div style={{ width: '100%', height: headerHeight, display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingLeft: 48, paddingRight: 48 }}>
    <div style={{ display: 'flex', alignItems: 'center' }}>
      <span style={{ fontSize: 72, fontWeight: 700, color: '#ef5c93' }}>猪猪</span>
      <img src={headerPigSrc} style={{ width: 108, height: 108, objectFit: 'contain', margin: '0 18px' }} />
      <span style={{ fontSize: 72, fontWeight: 700, color: '#26333d' }}>图鉴</span>
    </div>
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end' }}>
      <div style={{ width: barWidth, height: 28, display: 'flex', borderRadius: 14, backgroundColor: '#ffffff', overflow: 'hidden', marginBottom: 18 }}>
        <div style={{ width: fillWidth, height: 28, display: 'flex', borderRadius: 14, backgroundColor: '#f7a8c3' }} />
      </div>
      <span style={{ fontSize: 48, fontWeight: 700, color: '#26333d' }}>{progressLabel}</span>
    </div>
  </div>
  <div style={{ width: '100%', display: 'flex', flexWrap: 'wrap', alignContent: 'flex-start', justifyContent: 'flex-start', columnGap: gap, rowGap: gap }}>
    {cells.map((cell) => cell.owned ? (
      <div key={cell.key} style={{ width: cellWidth, height: cellHeight, position: 'relative', display: 'flex', flexDirection: 'column', alignItems: 'center', backgroundColor: '#ffffff', borderRadius: 6, overflow: 'hidden' }}>
        <img src={cell.src} style={{ width: 98, height: 112, objectFit: 'contain', marginTop: 3 }} />
        <span style={{ width: 100, height: 45, fontSize: cell.nameSize, fontWeight: 700, lineHeight: 1.05, textAlign: 'center', color: '#26333d', wordBreak: 'break-all', textFit: 'shrink' }}>{cell.name}</span>
        <div style={{ width: 88, height: 24, position: 'absolute', right: -25, top: 8, display: 'flex', alignItems: 'center', justifyContent: 'center', backgroundColor: cell.ribbonColor, transform: 'rotate(45deg)' }}>
          <span style={{ fontSize: 12, fontWeight: 700, color: '#ffffff' }}>{cell.levelLabel}</span>
        </div>
      </div>
    ) : (
      <div key={cell.key} style={{ width: cellWidth, height: cellHeight, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', backgroundColor: '#ffffff', borderRadius: 6, color: '#99a3ad' }}>
        <div style={{ width: 46, height: 38, display: 'flex', position: 'relative', marginTop: 16, marginBottom: 16, backgroundColor: '#adb5be', borderRadius: 6 }}>
          <div style={{ width: 30, height: 28, display: 'flex', position: 'absolute', left: 8, top: -22, border: '7px solid #adb5be', borderBottom: 'none', borderRadius: '18px 18px 0 0' }} />
        </div>
        <span style={{ fontSize: 18, color: '#99a3ad' }}>未解锁</span>
      </div>
    ))}
  </div>
</div>
`

function pigNameSize(name: string) {
  if (name.length <= 4) return 22
  if (name.length <= 6) return 18
  return 15
}

function appearanceSource(pack: ResourcePack, pig: PigDefinition, level: number) {
  const current = appearance(pig, level)
  const source = pack.files.get(current.image)
  if (!source) throw new Error('PIG_IMAGE_MISSING')
  return { current, source, resourceUri: `rollpig://pack/${encodeURIComponent(current.image)}` }
}

class Semaphore {
  private active = 0
  private queue: Array<() => void> = []
  constructor(private limit: number) {}
  async use<T>(task: () => Promise<T>) {
    if (this.active >= this.limit) await new Promise<void>((resolve) => this.queue.push(resolve))
    this.active++
    try { return await task() } finally {
      this.active--
      this.queue.shift()?.()
    }
  }
}

export class PigRenderer {
  private gate = new Semaphore(2)
  private activePackKey = ''
  private cache = new Map<string, Buffer>()
  private resolveFontFamilies: () => string[]

  constructor(
    private toImageService: ToImageServiceLike,
    preferredFamilyNames?: string[] | (() => string[]),
  ) {
    this.resolveFontFamilies = typeof preferredFamilyNames === 'function'
      ? preferredFamilyNames
      : () => preferredFamilyNames?.length ? preferredFamilyNames : DEFAULT_FONT_FAMILIES
  }

  private syncPackCache(pack: ResourcePack) {
    const nextKey = packCacheKey(pack)
    if (this.activePackKey === nextKey) return
    this.activePackKey = nextKey
    this.cache.clear()
  }

  private async render(
    key: string,
    pack: ResourcePack,
    jsxCode: string,
    data: Record<string, unknown>,
    resources: ToImageFetchedResource[],
    width: number,
    height: number,
  ) {
    this.syncPackCache(pack)
    const fullKey = `${packCacheKey(pack)}:${key}`
    const cached = this.cache.get(fullKey)
    if (cached) return cached
    return this.gate.use(async () => {
      const hit = this.cache.get(fullKey)
      if (hit) return hit
      const reactElement = await this.toImageService.toReactElement.jsxToReactElement(jsxCode, data)
      const rendered = await this.toImageService.takumiRenderer.render({
        reactElement,
        options: {
          width,
          height,
          format: 'png',
          fetchedResources: [...resources],
        },
        preferredFamilyNames: this.resolveFontFamilies(),
      })
      const output = Buffer.from(rendered)
      this.cache.set(fullKey, output)
      if (this.cache.size > 32) this.cache.delete(this.cache.keys().next().value!)
      return output
    })
  }

  async daily(pack: ResourcePack, result: DailyPigResult) {
    const level = exLevelOf(result.progress.copies)
    const { source, resourceUri } = appearanceSource(pack, result.pig, level)
    return this.render(
      `daily:${result.pig.id}:${level}`,
      pack,
      DAILY_JSX,
      { src: resourceUri },
      [{ src: resourceUri, data: source }],
      720,
      720,
    )
  }

  async favorite(pack: ResourcePack, pig: PigDefinition, level: number) {
    const { source, resourceUri } = appearanceSource(pack, pig, level)
    return this.render(
      `favorite:${pig.id}:${level}`,
      pack,
      FAVORITE_JSX,
      { src: resourceUri },
      [{ src: resourceUri, data: source }],
      120,
      120,
    )
  }

  async pigsty(pack: ResourcePack, summary: PigstySummary) {
    const entries: PigstyEntry[] = summary.entries
    const { renderWidth, renderHeight } = pigstyGridDimensions(entries.length)
    const progressKey = entries.map(({ pig, progress }) => `${pig.id}:${progress?.copies ?? 0}`).join(',')
    const collected = summary.rate.toFixed(2)
    const barWidth = 720
    const fillWidth = summary.total > 0 ? Math.max(2, Math.round(barWidth * summary.owned / summary.total)) : 2

    const resourceMap = new Map<string, Buffer>([[BUILT_IN_HEADER_SRC, BUILT_IN_ORDINARY_PIG]])
    const cells = entries.map((entry) => {
      if (!entry.progress) {
        return { key: entry.pig.id, owned: false as const }
      }
      const level = exLevelOf(entry.progress.copies)
      const { current, source, resourceUri } = appearanceSource(pack, entry.pig, level)
      resourceMap.set(resourceUri, source)
      return {
        key: entry.pig.id,
        owned: true as const,
        src: resourceUri,
        name: current.name,
        nameSize: pigNameSize(current.name),
        ribbonColor: EX_RIBBON_COLORS[level],
        levelLabel: `Lv.${level}`,
      }
    })

    const resources = Array.from(resourceMap, ([src, data]) => ({ src, data }))
    return this.render(
      `sty-grid:${summary.owned}:${summary.total}:${progressKey}`,
      pack,
      PIGSTY_JSX,
      {
        padding: PIGSTY_GRID_PADDING,
        headerHeight: PIGSTY_GRID_HEADER_HEIGHT,
        headerPigSrc: BUILT_IN_HEADER_SRC,
        barWidth,
        fillWidth,
        progressLabel: `已收集 ${summary.owned} / ${summary.total} | ${collected}%`,
        gap: PIGSTY_GRID_GAP,
        cellWidth: PIGSTY_GRID_CELL_WIDTH,
        cellHeight: PIGSTY_GRID_CELL_HEIGHT,
        cells,
      },
      resources,
      renderWidth,
      renderHeight,
    )
  }
}

export function appearance(pig: PigDefinition, level: number): PigDefinition {
  const variants = [...(pig.variants ?? [])]
    .filter((item) => item.level <= level)
    .sort((a, b) => a.level - b.level)
  return variants.reduce<PigDefinition>((result, variant) => ({
    ...result,
    ...(variant.image ? { image: variant.image } : {}),
    ...(variant.description !== undefined ? { description: variant.description } : {}),
    ...(variant.analysis !== undefined ? { analysis: variant.analysis } : {}),
  }), { ...pig })
}

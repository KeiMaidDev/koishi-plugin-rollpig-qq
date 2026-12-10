import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs'
import { cp, lstat, mkdir, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, posix, resolve } from 'node:path'
import type { Context, Logger } from 'koishi'
import { probeImagesWithTakumi, validateImageBufferHeader } from './resource-validation'
import type { PigDefinition, PigVariant, ResourcePack, ToImageServiceLike } from './types'

export const DEFAULT_PUBLIC_MANIFEST_URL = 'https://pig.felislab.cc/resources/rollpig/manifest.json'
export const OFFICIAL_GIF_MANIFEST_URL = 'https://pig.felislab.cc/resources/rollpig-gif/manifest.json'

const ASSET_ROOT = resolve(__dirname, '../assets')
const BUILTIN_PIG_JSON = join(ASSET_ROOT, 'pig.json')
const BUILTIN_EX_VARIANTS_JSON = join(ASSET_ROOT, 'pig_ex_variants.json')
const BUILTIN_IMAGE_DIR = join(ASSET_ROOT, 'image')

const IMAGE_SUFFIX_PRIORITY = ['.gif', '.png', '.jpg', '.jpeg'] as const
const ALLOWED_IMAGE_SUFFIXES = new Set<string>(IMAGE_SUFFIX_PRIORITY)
const VARIANT_IMAGE_SUFFIXES = new Set<string>(['.png', '.gif'])
const VARIANT_MANIFEST_FIELDS = new Set(['pig_id', 'level', 'filename', 'path', 'size', 'sha256'])

const PIG_ID_PATTERN = /^[a-z0-9][a-z0-9_-]*$/
const SHA256_PATTERN = /^[0-9a-f]{64}$/

const RESOURCE_PIG_JSON_MAX_SIZE = 2 * 1024 * 1024
const RESOURCE_RULES_JSON_MAX_SIZE = 256 * 1024
const RESOURCE_EX_VARIANTS_JSON_MAX_SIZE = 512 * 1024
const RESOURCE_PACKAGE_MAX_SIZE = 128 * 1024 * 1024
const RESOURCE_MAX_IMAGES = 500
const RESOURCE_MAX_EX_VARIANTS = 500
const RESOURCE_MAX_VARIANT_IMAGES = 500
const RESOURCE_MAX_FILES = 700
const RESOURCE_DOWNLOAD_CONCURRENCY = 4
const RESOURCE_SNAPSHOT_FILENAME = '.sync.json'
const MAX_EXPERT_LEVEL = 5

interface RawPigItem {
  id: string
  name: string
  description?: string
  analysis?: string
  [field: string]: unknown
}

interface PlannedResourceFile {
  relativePath: string
  meta: Record<string, unknown>
  maxSize: number
}

interface ExVariantSpec {
  pigId: string
  level: number
  filename?: string
  description?: string
  analysis?: string
}

interface LoadedExVariant {
  pigId: string
  level: number
  imagePath?: string
  description?: string
  analysis?: string
}

interface PackState {
  manifest_url: string
  resource_version: string
  manifest_fingerprint: string
  files: Record<string, Record<string, unknown>>
  synced_at?: number
  name?: string
}

interface OverlaySource {
  name: string
  label: string
  manifestUrl: string
  activeDir: string
  previousDir: string
  stateFile: string
}

export interface SyncConfig {
  enabled: boolean
  manifestUrl: string
  timeout: number
  manifestLimit: number
  fileLimit: number
}

export interface PackSyncSummary {
  updated: boolean
  skipped: boolean
  version: string
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const stripBom = (text: string) => text.charCodeAt(0) === 0xfeff ? text.slice(1) : text

function parseJsonBytes(bytes: Buffer, label: string): unknown {
  try {
    return JSON.parse(stripBom(bytes.toString('utf8')))
  } catch (error) {
    throw new Error(`${label} JSON 解析失败：${error instanceof Error ? error.message : error}`)
  }
}

function readJsonSync(path: string, label: string): unknown {
  return parseJsonBytes(readFileSync(path), label)
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  }
  if (isRecord(value)) {
    const entries = Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
    return `{${entries.join(',')}}`
  }
  return JSON.stringify(value)
}

function sha256Hex(input: Buffer | string) {
  return createHash('sha256').update(input).digest('hex')
}

async function renameWithRetry(source: string, target: string) {
  let lastError: unknown
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await rename(source, target)
      return
    } catch (error) {
      lastError = error
      const code = (error as NodeJS.ErrnoException)?.code
      if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY' && code !== 'EXDEV') throw error
      await new Promise((resolve) => setTimeout(resolve, 40 * (attempt + 1)))
    }
  }
  const stat = await lstat(source).catch(() => null)
  if (stat?.isDirectory()) {
    await rm(target, { recursive: true, force: true })
    await cp(source, target, { recursive: true, force: true })
    await rm(source, { recursive: true, force: true }).catch(() => undefined)
    return
  }
  throw lastError
}

function isRegularFileSync(path: string) {
  try {
    const stat = lstatSync(path)
    return stat.isFile() && !stat.isSymbolicLink()
  } catch {
    return false
  }
}

function validateManifestPath(remotePath: string) {
  if (!remotePath || remotePath.startsWith('/') || remotePath.includes('\\') || /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(remotePath)) {
    throw new Error(`manifest 文件路径非法: ${remotePath}`)
  }
  const parts = remotePath.split('/')
  if (parts.some((part) => !part || part === '.' || part === '..')) {
    throw new Error(`manifest 文件路径非法: ${remotePath}`)
  }
}

function validateImageFilename(filename: string) {
  if (!filename || basename(filename) !== filename || filename.includes('/') || filename.includes('\\')) {
    throw new Error(`图片文件名不能包含路径: ${filename}`)
  }
  const suffix = extname(filename).toLowerCase()
  if (!ALLOWED_IMAGE_SUFFIXES.has(suffix)) {
    throw new Error(`不支持的图片格式: ${filename}`)
  }
  const pigId = filename.slice(0, filename.length - suffix.length)
  if (!PIG_ID_PATTERN.test(pigId)) {
    throw new Error(`图片文件名非法: ${filename}`)
  }
}

function validateVariantImageFilename(filename: unknown, pigId: string, level: number) {
  if (typeof filename !== 'string' || !filename) {
    throw new Error(`差分 ${pigId}/EX${level} 缺少 image`)
  }
  if (!PIG_ID_PATTERN.test(pigId) || !Number.isInteger(level) || level < 1 || level > MAX_EXPERT_LEVEL) {
    throw new Error(`差分图片的猪 ID 或等级非法: ${pigId}/EX${level}`)
  }
  if (basename(filename) !== filename || filename.includes('/') || filename.includes('\\')) {
    throw new Error(`差分图片文件名不能包含路径: ${filename}`)
  }
  const suffix = extname(filename)
  if (!VARIANT_IMAGE_SUFFIXES.has(suffix.toLowerCase()) || suffix !== suffix.toLowerCase()) {
    throw new Error(`差分图片格式不受支持: ${filename}`)
  }
  const stem = filename.slice(0, filename.length - suffix.length)
  if (stem !== `${pigId}_ex${level}`) {
    throw new Error(`差分图片文件名必须为 ${pigId}_ex${level}.png 或 .gif: ${filename}`)
  }
}

function validateRequiredManifestMeta(meta: Record<string, unknown>, label: string, expectedPath: string) {
  if (String(meta.path ?? '') !== expectedPath) {
    throw new Error(`${label}.path 必须为 ${expectedPath}`)
  }
  const size = meta.size
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
    throw new Error(`${label}.size 必须是非负整数`)
  }
  const sha256 = meta.sha256
  if (typeof sha256 !== 'string' || !SHA256_PATTERN.test(sha256)) {
    throw new Error(`${label}.sha256 必须是 64 位小写十六进制`)
  }
}

function coerceNonNegativeSize(value: unknown, label: string): number {
  if (typeof value === 'boolean') throw new Error(`文件大小非法: ${label}`)
  const parsed = typeof value === 'number'
    ? value
    : typeof value === 'string' && /^\d+$/.test(value.trim())
      ? Number(value.trim())
      : NaN
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`文件大小非法: ${label}`)
  }
  return parsed
}

function planManifestFiles(manifest: Record<string, unknown>, maxFileSize: number, isOverlay: boolean): PlannedResourceFile[] {
  const schemaVersion = manifest.schema_version ?? 1
  if (schemaVersion !== 1) {
    throw new Error('不支持的资源 schema_version')
  }
  if (!isOverlay && manifest.overlay) {
    throw new Error('公有基础资源不能使用 Overlay manifest')
  }
  if (isOverlay && !manifest.overlay) {
    throw new Error('Overlay 资源 manifest 必须标记 overlay=true')
  }
  const pigMeta = manifest.pig_json
  if (!isRecord(pigMeta)) {
    throw new Error('manifest 缺少 pig_json')
  }

  const files: PlannedResourceFile[] = [
    { relativePath: 'pig.json', meta: pigMeta, maxSize: Math.min(maxFileSize, RESOURCE_PIG_JSON_MAX_SIZE) },
  ]

  const optionalRaw = manifest.optional_files ?? {}
  if (!isRecord(optionalRaw)) {
    throw new Error('manifest optional_files 必须是 object')
  }
  if (isOverlay) {
    if (optionalRaw.pig_ex_variants != null) {
      throw new Error('当前版本暂不支持 Overlay 提供 EX 等级差分')
    }
    if (manifest.variant_images != null && (!Array.isArray(manifest.variant_images) || manifest.variant_images.length > 0)) {
      throw new Error('Overlay variant_images 不支持 EX 等级差分')
    }
  } else if (optionalRaw.pig_overrides != null) {
    throw new Error('公有基础资源不支持 pig_overrides')
  }

  const optionalKeys = isOverlay ? (['pig_rules', 'pig_overrides'] as const) : (['pig_rules', 'pig_ex_variants'] as const)
  for (const key of optionalKeys) {
    const meta = optionalRaw[key]
    if (meta == null && (key !== 'pig_ex_variants' || !(key in optionalRaw))) {
      continue
    }
    if (!isRecord(meta)) {
      throw new Error(`optional_files.${key} 必须是 object`)
    }
    const limit = key === 'pig_ex_variants' ? RESOURCE_EX_VARIANTS_JSON_MAX_SIZE : RESOURCE_RULES_JSON_MAX_SIZE
    if (key === 'pig_ex_variants') {
      validateRequiredManifestMeta(meta, `optional_files.${key}`, `${key}.json`)
    }
    files.push({ relativePath: `${key}.json`, meta, maxSize: Math.min(maxFileSize, limit) })
  }

  let imagesRaw: unknown = 'images' in manifest ? manifest.images : (isOverlay ? [] : undefined)
  if (isOverlay && imagesRaw === null) {
    imagesRaw = []
  }
  if (!Array.isArray(imagesRaw)) {
    throw new Error('manifest 缺少 images 列表')
  }
  if (imagesRaw.length > RESOURCE_MAX_IMAGES) {
    throw new Error('manifest images 数量超过上限')
  }
  for (const item of imagesRaw) {
    if (!isRecord(item)) throw new Error('manifest images 存在非法条目')
    const filename = String(item.filename ?? '')
    validateImageFilename(filename)
    files.push({ relativePath: `images/${filename}`, meta: item, maxSize: maxFileSize })
  }

  if (!isOverlay) {
    const variantsRaw = 'variant_images' in manifest ? manifest.variant_images : []
    if (!Array.isArray(variantsRaw)) {
      throw new Error('manifest variant_images 必须是 list')
    }
    if (variantsRaw.length > RESOURCE_MAX_VARIANT_IMAGES) {
      throw new Error('manifest variant_images 数量超过上限')
    }
    variantsRaw.forEach((item, index) => {
      if (!isRecord(item)) throw new Error(`manifest variant_images[${index}] 必须是 object`)
      for (const field of Object.keys(item)) {
        if (!VARIANT_MANIFEST_FIELDS.has(field)) {
          throw new Error(`manifest variant_images[${index}] 含未支持字段: ${field}`)
        }
      }
      const level = item.level
      if (typeof level !== 'number' || !Number.isInteger(level)) {
        throw new Error(`manifest variant_images[${index}].level 必须是整数`)
      }
      const filename = String(item.filename ?? '')
      validateVariantImageFilename(filename, String(item.pig_id ?? ''), level)
      validateRequiredManifestMeta(item, `variant_images[${index}]`, `images/${filename}`)
      files.push({ relativePath: `images/${filename}`, meta: item, maxSize: maxFileSize })
    })
  }

  const seenPaths = new Set<string>()
  let totalDeclaredBytes = 0
  if (files.length > RESOURCE_MAX_FILES) {
    throw new Error(`资源包文件数量超过上限: ${files.length}/${RESOURCE_MAX_FILES}`)
  }

  return files.map((file) => {
    const localKey = file.relativePath.toLowerCase()
    if (seenPaths.has(localKey)) {
      throw new Error(`差分图片与基础图片路径冲突或重复声明文件: ${file.relativePath}`)
    }
    seenPaths.add(localKey)

    const remotePath = String(file.meta.path ?? file.meta.filename ?? '').trim()
    if (!remotePath) {
      throw new Error('manifest 文件条目缺少 path')
    }
    validateManifestPath(remotePath)

    const normalizedMeta: Record<string, unknown> = { ...file.meta }
    if (normalizedMeta.size !== undefined && normalizedMeta.size !== null) {
      const size = coerceNonNegativeSize(normalizedMeta.size, remotePath)
      if (size > file.maxSize) {
        throw new Error(`文件超过大小上限: ${remotePath}`)
      }
      normalizedMeta.size = size
      totalDeclaredBytes += size
      if (totalDeclaredBytes > RESOURCE_PACKAGE_MAX_SIZE) {
        throw new Error(`资源包总大小超过上限: ${remotePath}`)
      }
    }
    if (typeof normalizedMeta.sha256 === 'string') {
      const lower = normalizedMeta.sha256.toLowerCase()
      if (lower && !SHA256_PATTERN.test(lower)) {
        throw new Error(`文件 sha256 非法: ${remotePath}`)
      }
      normalizedMeta.sha256 = lower
    }
    return { relativePath: file.relativePath, meta: normalizedMeta, maxSize: file.maxSize }
  })
}

function buildPackState(manifest: Record<string, unknown>, files: PlannedResourceFile[], manifestUrl: string): PackState {
  const fileMap: Record<string, Record<string, unknown>> = {}
  for (const file of files) {
    fileMap[file.relativePath] = { ...file.meta }
  }
  const semanticKeys = ['schema_version', 'overlay', 'overlay_name', 'allow_override', 'base_manifest_url', 'min_plugin_version'] as const
  const semantic: Record<string, unknown> = { files: fileMap }
  for (const key of semanticKeys) {
    if (key in manifest) semantic[key] = manifest[key]
  }
  return {
    manifest_url: manifestUrl,
    resource_version: String(manifest.resource_version ?? '').trim(),
    manifest_fingerprint: sha256Hex(canonicalJson(semantic)),
    files: fileMap,
  }
}

function parsePigJsonFile(path: string): RawPigItem[] {
  const raw = readJsonSync(path, path)
  if (!Array.isArray(raw)) throw new Error(`pig.json 必须是数组: ${path}`)
  return raw as RawPigItem[]
}

function validatePigItems(items: RawPigItem[]) {
  const seen = new Set<string>()
  for (const item of items) {
    if (!isRecord(item)) throw new Error('pig.json 存在非法条目')
    const id = String(item.id ?? '')
    if (!PIG_ID_PATTERN.test(id)) throw new Error(`非法 pig_id: ${id}`)
    if (seen.has(id)) throw new Error(`重复 pig_id: ${id}`)
    if (typeof item.name !== 'string' || !item.name.trim()) throw new Error(`pig 缺少 name: ${id}`)
    seen.add(id)
  }
}

function parseRulesJsonFile(path: string) {
  if (!existsSync(path)) return {}
  const raw = readJsonSync(path, path)
  if (!isRecord(raw)) throw new Error(`pig_rules.json 必须是 object: ${path}`)
  for (const key of ['food_pigs', 'human_pigs', 'eaten_pigs', 'sold_pigs', 'roast_excluded_pigs']) {
    const list = raw[key]
    if (list == null) continue
    if (!Array.isArray(list)) throw new Error(`pig_rules.${key} 必须是数组`)
    for (const id of list) {
      if (!PIG_ID_PATTERN.test(String(id ?? ''))) {
        throw new Error(`pig_rules.${key} 存在非法 ID: ${id}`)
      }
    }
  }
  return raw
}

function parseOverridesJsonFile(path: string): RawPigItem[] {
  if (!existsSync(path)) return []
  const raw = readJsonSync(path, path)
  if (!Array.isArray(raw)) throw new Error(`pig_overrides.json 必须是数组: ${path}`)
  const seen = new Set<string>()
  for (const item of raw) {
    if (!isRecord(item)) throw new Error('pig_overrides.json 存在非法条目')
    const id = String(item.id ?? '')
    if (!PIG_ID_PATTERN.test(id)) throw new Error(`pig_overrides.json 存在非法 ID: ${id}`)
    if (seen.has(id)) throw new Error(`pig_overrides.json 存在重复 ID: ${id}`)
    seen.add(id)
  }
  return raw as RawPigItem[]
}

function findImageInDirs(pigId: string, imageDirs: readonly string[]): string | undefined {
  for (const dir of imageDirs) {
    for (const suffix of IMAGE_SUFFIX_PRIORITY) {
      const candidate = join(dir, `${pigId}${suffix}`)
      if (isRegularFileSync(candidate)) return candidate
    }
  }
  return undefined
}

function ensureImagesExist(items: readonly RawPigItem[], imageDirs: readonly string[]) {
  const missing: string[] = []
  for (const item of items) {
    const pigId = String(item.id ?? '')
    if (!findImageInDirs(pigId, imageDirs)) missing.push(pigId)
  }
  if (missing.length) {
    throw new Error(`资源包缺少图片: ${missing.slice(0, 10).join(', ')}`)
  }
}

function readExVariantSpecs(
  path: string,
  pigIds: ReadonlySet<string>,
  strict: boolean,
  logger?: Logger,
): Map<string, ExVariantSpec> {
  const report = (message: string) => {
    if (strict) throw new Error(message)
    logger?.warn('EX 差分已忽略 (%s): %s', path, message)
  }
  const specs = new Map<string, ExVariantSpec>()
  if (!existsSync(path)) return specs

  let data: unknown
  try {
    const stat = lstatSync(path)
    if (stat.isSymbolicLink()) throw new Error('pig_ex_variants.json 不能是符号链接')
    if (stat.size > RESOURCE_EX_VARIANTS_JSON_MAX_SIZE) throw new Error('pig_ex_variants.json 超过大小上限')
    data = readJsonSync(path, path)
  } catch (error) {
    report(error instanceof Error ? error.message : String(error))
    return specs
  }

  if (!isRecord(data)) {
    report('pig_ex_variants.json 必须是 object')
    return specs
  }
  if (data.schema_version !== 1) {
    report('pig_ex_variants.json schema_version 当前只能为 1')
    return specs
  }
  const unknownRoot = Object.keys(data).filter((key) => key !== 'schema_version' && key !== 'pigs')
  if (unknownRoot.length) {
    report(`pig_ex_variants.json 含未支持字段: ${unknownRoot.join(', ')}`)
  }
  if (!isRecord(data.pigs)) {
    report('pig_ex_variants.pigs 必须是 object')
    return specs
  }

  for (const [pigId, rawPig] of Object.entries(data.pigs)) {
    if (!PIG_ID_PATTERN.test(pigId) || !pigIds.has(pigId)) {
      report(`差分指向不存在或非法的小猪 ID: ${pigId}`)
      continue
    }
    if (!isRecord(rawPig)) {
      report(`差分猪条目必须是 object: ${pigId}`)
      continue
    }
    const unknownPigFields = Object.keys(rawPig).filter((key) => key !== 'levels')
    if (unknownPigFields.length) {
      report(`差分猪 ${pigId} 含未支持字段: ${unknownPigFields.join(', ')}`)
      continue
    }
    const rawLevels = rawPig.levels
    if (!isRecord(rawLevels) || !Object.keys(rawLevels).length) {
      report(`差分猪 ${pigId}.levels 必须是非空 object`)
      continue
    }

    for (const [rawLevel, rawVariant] of Object.entries(rawLevels)) {
      if (!['1', '2', '3', '4', '5'].includes(rawLevel)) {
        report(`差分等级非法: ${pigId}/${rawLevel}`)
        continue
      }
      const level = Number(rawLevel)
      if (!isRecord(rawVariant)) {
        report(`差分等级条目必须是 object: ${pigId}/EX${level}`)
        continue
      }
      const unknownVariantFields = Object.keys(rawVariant).filter(
        (key) => key !== 'image' && key !== 'description' && key !== 'analysis',
      )
      if (unknownVariantFields.length) {
        report(`差分 ${pigId}/EX${level} 含未支持字段: ${unknownVariantFields.join(', ')}`)
        continue
      }
      if (!('image' in rawVariant) && !('description' in rawVariant) && !('analysis' in rawVariant)) {
        report(`差分 ${pigId}/EX${level} 至少需要 image、description、analysis 之一`)
        continue
      }

      let filename: string | undefined
      if ('image' in rawVariant) {
        try {
          validateVariantImageFilename(rawVariant.image, pigId, level)
          filename = String(rawVariant.image)
        } catch (error) {
          report(error instanceof Error ? error.message : String(error))
          continue
        }
      }

      let invalidText = false
      let description: string | undefined
      let analysis: string | undefined
      for (const field of ['description', 'analysis'] as const) {
        if (field in rawVariant) {
          const val = rawVariant[field]
          if (typeof val !== 'string' || !val.trim()) {
            report(`差分 ${pigId}/EX${level}.${field} 必须是非空字符串或省略`)
            invalidText = true
            break
          }
          if (field === 'description') description = val
          else analysis = val
        }
      }
      if (invalidText) continue

      specs.set(`${pigId}:${level}`, { pigId, level, filename, description, analysis })
      if (specs.size > RESOURCE_MAX_EX_VARIANTS) {
        report(`差分条目数量超过上限: ${specs.size}/${RESOURCE_MAX_EX_VARIANTS}`)
        return new Map()
      }
    }
  }
  return specs
}

function loadExVariants(
  path: string,
  pigIds: ReadonlySet<string>,
  imageDir: string,
  strict: boolean,
  logger?: Logger,
): Map<string, LoadedExVariant[]> {
  const specs = readExVariantSpecs(path, pigIds, strict, logger)
  const grouped = new Map<string, LoadedExVariant[]>()
  for (const spec of specs.values()) {
    let imagePath: string | undefined
    if (spec.filename) {
      const candidate = join(imageDir, spec.filename)
      if (!isRegularFileSync(candidate)) {
        const message = `差分图片不存在或非法: ${spec.filename}`
        if (strict) throw new Error(message)
        logger?.warn('EX 差分已忽略 (%s): %s', path, message)
        continue
      }
      imagePath = candidate
    }
    const list = grouped.get(spec.pigId) ?? []
    list.push({
      pigId: spec.pigId,
      level: spec.level,
      imagePath,
      description: spec.description,
      analysis: spec.analysis,
    })
    grouped.set(spec.pigId, list)
  }
  for (const list of grouped.values()) {
    list.sort((a, b) => a.level - b.level)
  }
  return grouped
}

function validateVariantManifest(resourceDir: string, manifest: Record<string, unknown>) {
  const pigs = parsePigJsonFile(join(resourceDir, 'pig.json'))
  validatePigItems(pigs)
  const pigIds = new Set(pigs.map((item) => String(item.id)))
  const specs = readExVariantSpecs(join(resourceDir, 'pig_ex_variants.json'), pigIds, true)
  const expected = new Map<string, string>()
  for (const [key, spec] of specs) {
    if (spec.filename) expected.set(key, spec.filename)
  }

  const declared = new Map<string, string>()
  const variantImages = Array.isArray(manifest.variant_images) ? manifest.variant_images : []
  for (const meta of variantImages) {
    if (!isRecord(meta)) throw new Error('manifest variant_images 存在非法条目')
    const key = `${String(meta.pig_id)}:${Number(meta.level)}`
    if (declared.has(key)) {
      throw new Error(`manifest 重复声明差分图片: ${key}`)
    }
    const filename = String(meta.filename)
    if (expected.get(key) !== filename) {
      throw new Error(`manifest 差分图片未与 JSON 对应: ${key}`)
    }
    declared.set(key, filename)
  }
  if (declared.size !== expected.size) {
    throw new Error('差分 JSON 引用的图片未写入 manifest')
  }
}

interface SnapshotLayerState {
  pigItems: RawPigItem[]
  imageDirs: string[]
  exVariants: Map<string, LoadedExVariant[]>
  blockedVariantIds: Set<string>
  version: string
  revision: string
}

function readPackStateSync(path: string): Partial<PackState> {
  if (!isRegularFileSync(path)) return {}
  try {
    const raw = readJsonSync(path, path)
    return isRecord(raw) ? (raw as Partial<PackState>) : {}
  } catch {
    return {}
  }
}

function directoryRevisionSync(resourceDir: string) {
  const state = readPackStateSync(join(resourceDir, RESOURCE_SNAPSHOT_FILENAME))
  return typeof state.manifest_fingerprint === 'string' && state.manifest_fingerprint
    ? state.manifest_fingerprint
    : `dir:${resourceDir}`
}

function buildBuiltinLayer(logger?: Logger): SnapshotLayerState {
  const pigItems = parsePigJsonFile(BUILTIN_PIG_JSON)
  validatePigItems(pigItems)
  ensureImagesExist(pigItems, [BUILTIN_IMAGE_DIR])
  const pigIds = new Set(pigItems.map((item) => String(item.id)))
  return {
    pigItems,
    imageDirs: [BUILTIN_IMAGE_DIR],
    exVariants: loadExVariants(BUILTIN_EX_VARIANTS_JSON, pigIds, BUILTIN_IMAGE_DIR, false, logger),
    blockedVariantIds: new Set(),
    version: 'builtin',
    revision: 'builtin',
  }
}

function buildPublicLayer(resourceDir: string, version: string, logger?: Logger): SnapshotLayerState {
  const pigItems = parsePigJsonFile(join(resourceDir, 'pig.json'))
  validatePigItems(pigItems)
  parseRulesJsonFile(join(resourceDir, 'pig_rules.json'))
  const imageDir = join(resourceDir, 'images')
  const imageDirs = [imageDir, BUILTIN_IMAGE_DIR]
  ensureImagesExist(pigItems, imageDirs)
  const pigIds = new Set(pigItems.map((item) => String(item.id)))
  return {
    pigItems,
    imageDirs,
    exVariants: loadExVariants(join(resourceDir, 'pig_ex_variants.json'), pigIds, imageDir, false, logger),
    blockedVariantIds: new Set(),
    version: version || 'cloud',
    revision: directoryRevisionSync(resourceDir),
  }
}

function applyOverlayLayer(
  base: SnapshotLayerState,
  overlayDir: string,
  overlayVersion: string,
  allowOverride = true,
): SnapshotLayerState {
  const overlayPigs = parsePigJsonFile(join(overlayDir, 'pig.json'))
  validatePigItems(overlayPigs)
  parseRulesJsonFile(join(overlayDir, 'pig_rules.json'))
  const overrides = parseOverridesJsonFile(join(overlayDir, 'pig_overrides.json'))
  if (!allowOverride && overrides.length > 0) {
    throw new Error('allow_override=false 的 Overlay 不能覆盖已有小猪')
  }
  const overlayImageDir = join(overlayDir, 'images')
  ensureImagesExist(overlayPigs, [overlayImageDir])

  const baseMap = new Map<string, RawPigItem>(base.pigItems.map((item) => [String(item.id), { ...item }]))
  const duplicateIds = overlayPigs.map((item) => String(item.id)).filter((id) => baseMap.has(id))
  if (duplicateIds.length) {
    throw new Error(`Overlay pig.json 不能重复已有 ID，请改用 pig_overrides.json: ${duplicateIds.slice(0, 10).join(', ')}`)
  }

  const blockedVariantIds = new Set(base.blockedVariantIds)
  for (const override of overrides) {
    const pigId = String(override.id)
    const target = baseMap.get(pigId)
    if (!target) {
      throw new Error(`pig_overrides 指向不存在的公有 ID: ${pigId}`)
    }
    const merged: RawPigItem = { ...target }
    for (const [key, val] of Object.entries(override)) {
      if (key !== 'id') merged[key] = val
    }
    merged.id = pigId
    baseMap.set(pigId, merged)
    blockedVariantIds.add(pigId)
  }

  const mergedItems = [
    ...base.pigItems.map((item) => baseMap.get(String(item.id))!),
    ...overlayPigs.map((item) => ({ ...item })),
  ]
  validatePigItems(mergedItems)

  return {
    pigItems: mergedItems,
    imageDirs: [overlayImageDir, ...base.imageDirs],
    exVariants: base.exVariants,
    blockedVariantIds,
    version: `${base.version}+${overlayVersion || 'overlay'}`,
    revision: sha256Hex(`${base.revision}+${directoryRevisionSync(overlayDir)}`),
  }
}

function materializeResourcePack(state: SnapshotLayerState): ResourcePack {
  const files = new Map<string, Buffer>()
  const readVerifiedImage = (filePath: string, logicalKey: string) => {
    const bytes = readFileSync(filePath)
    validateImageBufferHeader(bytes, basename(filePath))
    files.set(logicalKey, bytes)
  }

  const pigs: PigDefinition[] = state.pigItems.map((raw) => {
    const id = String(raw.id)
    const baseFile = findImageInDirs(id, state.imageDirs)
    if (!baseFile) throw new Error(`资源包缺少 ${id} 的基础图片。`)
    const baseKey = `images/${id}${extname(baseFile).toLowerCase()}`
    readVerifiedImage(baseFile, baseKey)

    let variants: PigVariant[] | undefined
    if (!state.blockedVariantIds.has(id)) {
      const loaded = state.exVariants.get(id)
      if (loaded?.length) {
        variants = loaded.map((entry) => {
          let variantKey: string | undefined
          if (entry.imagePath) {
            variantKey = `variants/${basename(entry.imagePath)}`
            readVerifiedImage(entry.imagePath, variantKey)
          }
          return {
            level: entry.level,
            ...(variantKey ? { image: variantKey } : {}),
            ...(entry.description !== undefined ? { description: entry.description } : {}),
            ...(entry.analysis !== undefined ? { analysis: entry.analysis } : {}),
          }
        })
      }
    }

    return {
      id,
      name: String(raw.name),
      description: typeof raw.description === 'string' ? raw.description : '',
      analysis: typeof raw.analysis === 'string' ? raw.analysis : '',
      image: baseKey,
      ...(variants?.length ? { variants } : {}),
    }
  })

  return {
    version: state.version,
    cacheKey: state.revision,
    pigs,
    files,
  }
}

export function loadBuiltInPack(): ResourcePack {
  return materializeResourcePack(buildBuiltinLayer())
}

async function listDirectoryFiles(rootDir: string): Promise<Set<string>> {
  const result = new Set<string>()
  if (!existsSync(rootDir)) return result
  const walk = async (currentDir: string) => {
    const entries = await readdir(currentDir, { withFileTypes: true })
    for (const entry of entries) {
      const fullPath = join(currentDir, entry.name)
      const rel = posix.join(
        ...fullPath.slice(rootDir.length + 1).split(/[\\/]+/).filter(Boolean),
      )
      if (rel === RESOURCE_SNAPSHOT_FILENAME) continue
      const stat = await lstat(fullPath)
      if (stat.isSymbolicLink() || stat.isFile()) {
        result.add(rel)
      } else if (stat.isDirectory()) {
        await walk(fullPath)
      }
    }
  }
  await walk(rootDir)
  return result
}

async function localFileMatchesMeta(filePath: string, meta: Record<string, unknown>): Promise<boolean> {
  const expectedSize = meta.size
  const expectedHash = meta.sha256
  if (typeof expectedSize !== 'number' || typeof expectedHash !== 'string' || !expectedHash) {
    return false
  }
  try {
    const stat = await lstat(filePath)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== expectedSize) return false
    const bytes = await readFile(filePath)
    return bytes.byteLength === expectedSize && sha256Hex(bytes) === expectedHash
  } catch {
    return false
  }
}

async function readLimitedResponse(response: Response, limit: number, label: string): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > limit) {
    throw new Error(`文件超过大小上限: ${label}`)
  }
  if (!response.body) return Buffer.alloc(0)
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of response.body) {
    const bytes = Buffer.from(chunk)
    total += bytes.byteLength
    if (total > limit) {
      await response.body.cancel().catch(() => undefined)
      throw new Error(`文件超过大小上限: ${label}`)
    }
    chunks.push(bytes)
  }
  return Buffer.concat(chunks, total)
}

async function copyLocalFileVerified(sourcePath: string, maxSize: number): Promise<{ bytes: Buffer; size: number; sha256: string }> {
  const handle = await open(sourcePath, 'r')
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size > maxSize) {
      throw new Error(`本地缓存文件超过大小上限或不可用: ${sourcePath}`)
    }
    const chunks: Buffer[] = []
    let total = 0
    while (true) {
      const buffer = Buffer.allocUnsafe(Math.min(65_536, maxSize - total + 1))
      const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, null)
      if (!bytesRead) break
      total += bytesRead
      if (total > maxSize) {
        throw new Error(`本地缓存文件超过大小上限: ${sourcePath}`)
      }
      chunks.push(buffer.subarray(0, bytesRead))
    }
    const bytes = Buffer.concat(chunks, total)
    return { bytes, size: total, sha256: sha256Hex(bytes) }
  } finally {
    await handle.close()
  }
}

export class ResourcePackRepository {
  private active: ResourcePack
  private syncQueue: Promise<void> = Promise.resolve()
  private syncing = false
  private includeOfficialGif = true

  constructor(
    private ctx: Context,
    private logger: Logger,
    private getToImageService?: () => ToImageServiceLike | undefined,
  ) {
    this.active = loadBuiltInPack()
    mkdirSync(this.cacheRoot, { recursive: true })
  }

  get current() { return this.active }
  private get cacheRoot() { return resolve(this.ctx.baseDir, 'cache/rollpig') }
  private get publicRoot() { return join(this.cacheRoot, 'public') }
  private get publicActiveDir() { return join(this.publicRoot, 'active') }
  private get publicPreviousDir() { return join(this.publicRoot, 'previous') }
  private get publicStateFile() { return join(this.publicRoot, 'state.json') }

  private get officialGifSource(): OverlaySource {
    const root = join(this.cacheRoot, 'overlays', 'official-gif')
    return {
      name: 'official-gif',
      label: 'GIF 动态包',
      manifestUrl: OFFICIAL_GIF_MANIFEST_URL,
      activeDir: join(root, 'active'),
      previousDir: join(root, 'previous'),
      stateFile: join(root, 'state.json'),
    }
  }

  private async cleanupLegacyCache() {
    for (const legacy of ['current', '.previous']) {
      const target = join(this.cacheRoot, legacy)
      if (existsSync(target)) {
        await rm(target, { recursive: true, force: true }).catch(() => undefined)
      }
    }
  }

  private reloadActiveFromDisk(includeOfficialGif = this.includeOfficialGif) {
    let layer: SnapshotLayerState
    const publicPigJson = join(this.publicActiveDir, 'pig.json')
    if (isRegularFileSync(publicPigJson)) {
      try {
        const version = String(readPackStateSync(this.publicStateFile).resource_version || 'cloud')
        layer = buildPublicLayer(this.publicActiveDir, version, this.logger)
      } catch (error) {
        this.logger.warn('无法载入公有资源缓存，回退至内置资源：%s', error)
        layer = buildBuiltinLayer(this.logger)
      }
    } else {
      layer = buildBuiltinLayer(this.logger)
    }

    if (includeOfficialGif) {
      const gifSource = this.officialGifSource
      if (isRegularFileSync(join(gifSource.activeDir, 'pig.json'))) {
        try {
          const gifState = readPackStateSync(gifSource.stateFile)
          const gifVersion = String(gifState.resource_version || 'official-gif')
          layer = applyOverlayLayer(layer, gifSource.activeDir, gifVersion, true)
        } catch (error) {
          this.logger.warn('无法叠加 GIF 动态包缓存，已跳过该附加包：%s', error)
        }
      }
    }

    try {
      this.active = materializeResourcePack(layer)
    } catch (error) {
      this.logger.warn('资源快照装配失败，回退至内置资源：%s', error)
      this.active = loadBuiltInPack()
    }
  }

  async restore(includeOfficialGif = true) {
    this.includeOfficialGif = includeOfficialGif
    await this.cleanupLegacyCache()
    this.reloadActiveFromDisk(includeOfficialGif)
  }

  async synchronize(config: SyncConfig): Promise<boolean> {
    this.includeOfficialGif = config.enabled
    if (!config.enabled || !config.manifestUrl?.trim()) return false
    if (this.syncing) return false

    let updated = false
    const run = this.syncQueue.then(async () => {
      this.syncing = true
      try {
        await this.cleanupLegacyCache()
        let publicUpdated = false
        let gifUpdated = false
        try {
          const publicResult = await this.syncSinglePack({
            manifestUrl: config.manifestUrl.trim(),
            timeout: config.timeout,
            manifestLimit: config.manifestLimit,
            fileLimit: config.fileLimit,
            activeDir: this.publicActiveDir,
            previousDir: this.publicPreviousDir,
            stateFile: this.publicStateFile,
          })
          publicUpdated = publicResult.updated
        } catch (error) {
          this.logger.warn('公有基础资源同步失败，继续使用当前资源：%s', error)
        }

        try {
          const gif = this.officialGifSource
          const gifResult = await this.syncSinglePack({
            manifestUrl: gif.manifestUrl,
            timeout: config.timeout,
            manifestLimit: config.manifestLimit,
            fileLimit: config.fileLimit,
            activeDir: gif.activeDir,
            previousDir: gif.previousDir,
            stateFile: gif.stateFile,
            overlay: gif,
          })
          gifUpdated = gifResult.updated
        } catch (error) {
          this.logger.warn('官方 GIF 动态包同步失败，继续使用当前缓存：%s', error)
        }

        if (publicUpdated || gifUpdated) {
          this.reloadActiveFromDisk(true)
          updated = true
        }
      } finally {
        this.syncing = false
      }
    })
    this.syncQueue = run.catch(() => undefined)
    await run
    return updated
  }

  private async planReuse(
    activeDir: string,
    files: readonly PlannedResourceFile[],
    previousState: Partial<PackState>,
  ): Promise<{ reusable: Set<string>; oldFiles: Set<string> }> {
    const oldFiles = await listDirectoryFiles(activeDir)
    const oldMeta = isRecord(previousState.files) ? previousState.files : {}
    const reusable = new Set<string>()
    if (!existsSync(activeDir)) return { reusable, oldFiles }
    const activeStat = await lstat(activeDir).catch(() => null)
    if (!activeStat || activeStat.isSymbolicLink()) return { reusable, oldFiles }

    for (const file of files) {
      const prevEntry = oldMeta[file.relativePath]
      if (isRecord(prevEntry)) {
        const prevHash = String(prevEntry.sha256 ?? '').toLowerCase()
        const nextHash = String(file.meta.sha256 ?? '').toLowerCase()
        if (prevHash !== nextHash) continue
      }
      const localPath = join(activeDir, file.relativePath)
      if (await localFileMatchesMeta(localPath, file.meta)) {
        reusable.add(file.relativePath)
      }
    }
    return { reusable, oldFiles }
  }

  private validateCandidatePackOnDisk(
    resourceDir: string,
    manifest: Record<string, unknown>,
    overlay?: OverlaySource,
  ) {
    const pigs = parsePigJsonFile(join(resourceDir, 'pig.json'))
    validatePigItems(pigs)
    parseRulesJsonFile(join(resourceDir, 'pig_rules.json'))
    const imageDir = join(resourceDir, 'images')
    ensureImagesExist(pigs, [imageDir])

    const rawImages = overlay && manifest.images === null ? [] : (Array.isArray(manifest.images) ? manifest.images : [])
    const rawVariants = overlay && manifest.variant_images === null
      ? []
      : (Array.isArray(manifest.variant_images) ? manifest.variant_images : [])

    for (const meta of [...rawImages, ...rawVariants]) {
      if (!isRecord(meta)) continue
      const filename = String(meta.filename ?? '')
      const fullPath = join(imageDir, filename)
      if (!isRegularFileSync(fullPath)) {
        throw new Error(`资源图片缺失: ${filename}`)
      }
      validateImageBufferHeader(readFileSync(fullPath), filename)
    }

    if (!overlay) {
      validateVariantManifest(resourceDir, manifest)
      const pigIds = new Set(pigs.map((item) => String(item.id)))
      loadExVariants(join(resourceDir, 'pig_ex_variants.json'), pigIds, imageDir, true)
      return
    }

    const baseLayer = isRegularFileSync(join(this.publicActiveDir, 'pig.json'))
      ? buildPublicLayer(
        this.publicActiveDir,
        String(readPackStateSync(this.publicStateFile).resource_version || 'cloud'),
        this.logger,
      )
      : buildBuiltinLayer(this.logger)
    applyOverlayLayer(
      baseLayer,
      resourceDir,
      String(manifest.resource_version ?? ''),
      manifest.allow_override !== false,
    )
  }

  private async activateDirectoryTransactional(params: {
    stagingDir: string
    activeDir: string
    previousDir: string
    stateFile: string
    statePayload: PackState
  }) {
    const { stagingDir, activeDir, previousDir, stateFile, statePayload } = params
    await mkdir(dirname(activeDir), { recursive: true })
    await mkdir(dirname(previousDir), { recursive: true })
    await mkdir(dirname(stateFile), { recursive: true })

    const stateTmp = `${stateFile}.${randomUUID()}.tmp`
    const hadOldActive = existsSync(activeDir)
    const hadOldPrevious = existsSync(previousDir)
    const previousRollbackDir = join(this.cacheRoot, `.rollback_${basename(dirname(activeDir))}_${randomUUID()}`)
    let movedOldActive = false
    let activatedNew = false

    if (hadOldPrevious) {
      await renameWithRetry(previousDir, previousRollbackDir)
    }

    try {
      if (existsSync(activeDir)) {
        await renameWithRetry(activeDir, previousDir)
        movedOldActive = true
      }
      await renameWithRetry(stagingDir, activeDir)
      activatedNew = true
      await writeFile(stateTmp, JSON.stringify(statePayload, null, 2), 'utf8')
      await renameWithRetry(stateTmp, stateFile)
    } catch (error) {
      await rm(stateTmp, { force: true }).catch(() => undefined)
      if (activatedNew && existsSync(activeDir)) {
        await rm(activeDir, { recursive: true, force: true }).catch(() => undefined)
      }
      if (movedOldActive && existsSync(previousDir) && !existsSync(activeDir)) {
        await renameWithRetry(previousDir, activeDir).catch(() => undefined)
      }
      if (hadOldPrevious && existsSync(previousRollbackDir) && !existsSync(previousDir)) {
        await renameWithRetry(previousRollbackDir, previousDir).catch(() => undefined)
      }
      throw error
    } finally {
      if (existsSync(previousRollbackDir)) {
        await rm(previousRollbackDir, { recursive: true, force: true }).catch(() => undefined)
      }
    }

    if (!hadOldActive && existsSync(previousDir)) {
      await rm(previousDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  private async syncSinglePack(params: {
    manifestUrl: string
    timeout: number
    manifestLimit: number
    fileLimit: number
    activeDir: string
    previousDir: string
    stateFile: string
    overlay?: OverlaySource
  }): Promise<PackSyncSummary> {
    const { manifestUrl, timeout, manifestLimit, fileLimit, activeDir, previousDir, stateFile, overlay } = params
    const response = await fetch(manifestUrl, { signal: AbortSignal.timeout(timeout) })
    if (!response.ok) {
      throw new Error(`资源清单请求失败：HTTP ${response.status}`)
    }
    const manifestBytes = await readLimitedResponse(response, manifestLimit, manifestUrl)
    const manifestRaw = parseJsonBytes(manifestBytes, manifestUrl)
    if (!isRecord(manifestRaw)) {
      throw new Error('manifest 必须是 JSON object')
    }
    const resourceVersion = String(manifestRaw.resource_version ?? '').trim()
    if (!resourceVersion) {
      throw new Error('manifest 缺少 resource_version')
    }

    const plannedFiles = planManifestFiles(manifestRaw, fileLimit, !!overlay)
    const nextState = buildPackState(manifestRaw, plannedFiles, manifestUrl)
    const previousState = readPackStateSync(stateFile)
    const directoryState = readPackStateSync(join(activeDir, RESOURCE_SNAPSHOT_FILENAME))
    const { reusable, oldFiles } = await this.planReuse(activeDir, plannedFiles, previousState)
    const wanted = new Set(plannedFiles.map((file) => file.relativePath))

    const setsEqual = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
      a.size === b.size && Array.from(a).every((item) => b.has(item))

    const sameFingerprint = (['manifest_url', 'resource_version', 'manifest_fingerprint'] as const).every(
      (key) => previousState[key] === nextState[key] && directoryState[key] === nextState[key],
    ) && canonicalJson(previousState.files) === canonicalJson(nextState.files)
      && canonicalJson(directoryState.files) === canonicalJson(nextState.files)

    if (setsEqual(reusable, wanted) && setsEqual(oldFiles, wanted) && sameFingerprint) {
      this.validateCandidatePackOnDisk(activeDir, manifestRaw, overlay)
      return { updated: false, skipped: true, version: resourceVersion }
    }

    const stagingDir = join(this.cacheRoot, `.incoming_${overlay?.name ?? 'public'}_${randomUUID()}`)
    await mkdir(join(stagingDir, 'images'), { recursive: true })
    const newlyDownloadedImages = new Map<string, Buffer>()
    let actualTotalBytes = 0
    let actualFileCount = 0

    const recordBudget = (label: string, size: number) => {
      actualFileCount += 1
      actualTotalBytes += size
      if (actualFileCount > RESOURCE_MAX_FILES) {
        throw new Error(`资源包文件数量超过上限: ${actualFileCount}/${RESOURCE_MAX_FILES}`)
      }
      if (actualTotalBytes > RESOURCE_PACKAGE_MAX_SIZE) {
        throw new Error(`资源包总大小超过上限: ${label}`)
      }
    }

    const transferFile = async (file: PlannedResourceFile) => {
      const remotePath = String(file.meta.path ?? file.meta.filename ?? '').trim()
      const targetPath = join(stagingDir, file.relativePath)
      await mkdir(dirname(targetPath), { recursive: true })
      const expectedSize = typeof file.meta.size === 'number' ? file.meta.size : undefined
      const expectedHash = typeof file.meta.sha256 === 'string' && file.meta.sha256 ? file.meta.sha256 : undefined

      if (reusable.has(file.relativePath) && expectedSize !== undefined && expectedHash !== undefined) {
        try {
          const copied = await copyLocalFileVerified(join(activeDir, file.relativePath), file.maxSize)
          if (copied.size === expectedSize && copied.sha256 === expectedHash) {
            recordBudget(remotePath, copied.size)
            const tmpPath = `${targetPath}.${randomUUID()}.tmp`
            await writeFile(tmpPath, copied.bytes)
            await renameWithRetry(tmpPath, targetPath)
            return
          }
        } catch {
          // 本地缓存文件在检查后丢失或变化时，单独回退远端下载
        }
      }

      const fileUrl = new URL(remotePath, manifestUrl)
      const fileResponse = await fetch(fileUrl, { signal: AbortSignal.timeout(timeout) })
      if (!fileResponse.ok) {
        throw new Error(`资源文件 ${remotePath} 下载失败：HTTP ${fileResponse.status}`)
      }
      const data = await readLimitedResponse(fileResponse, file.maxSize, remotePath)
      if (expectedSize !== undefined && data.byteLength !== expectedSize) {
        throw new Error(`文件大小校验失败: ${remotePath}`)
      }
      if (expectedHash && sha256Hex(data) !== expectedHash) {
        throw new Error(`sha256 校验失败: ${remotePath}`)
      }
      recordBudget(remotePath, data.byteLength)
      const tmpPath = `${targetPath}.${randomUUID()}.tmp`
      await writeFile(tmpPath, data)
      await renameWithRetry(tmpPath, targetPath)
      if (file.relativePath.startsWith('images/')) {
        newlyDownloadedImages.set(file.relativePath, data)
      }
    }

    const transferGroup = async (group: readonly PlannedResourceFile[]) => {
      if (!group.length) return
      let index = 0
      const workers = Array.from(
        { length: Math.min(RESOURCE_DOWNLOAD_CONCURRENCY, group.length) },
        async () => {
          while (index < group.length) {
            await transferFile(group[index++])
          }
        },
      )
      await Promise.all(workers)
    }

    try {
      if (!overlay) {
        const jsonFiles = plannedFiles.filter((file) => !file.relativePath.startsWith('images/'))
        const imageFiles = plannedFiles.filter((file) => file.relativePath.startsWith('images/'))
        await transferGroup(jsonFiles)
        validateVariantManifest(stagingDir, manifestRaw)
        await transferGroup(imageFiles)
      } else {
        await transferGroup(plannedFiles)
      }

      this.validateCandidatePackOnDisk(stagingDir, manifestRaw, overlay)
      const toImageService = this.getToImageService?.()
      if (newlyDownloadedImages.size > 0 && toImageService) {
        await probeImagesWithTakumi(toImageService, newlyDownloadedImages)
      }

      await writeFile(
        join(stagingDir, RESOURCE_SNAPSHOT_FILENAME),
        JSON.stringify(nextState, null, 2),
        'utf8',
      )

      const committedState: PackState = {
        ...nextState,
        synced_at: Math.floor(Date.now() / 1000),
        ...(overlay ? { name: overlay.name } : {}),
      }
      await this.activateDirectoryTransactional({
        stagingDir,
        activeDir,
        previousDir,
        stateFile,
        statePayload: committedState,
      })
      return { updated: true, skipped: false, version: resourceVersion }
    } finally {
      if (existsSync(stagingDir)) {
        await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined)
      }
    }
  }
}

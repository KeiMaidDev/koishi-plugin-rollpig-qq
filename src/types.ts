export interface PigVariant {
  level: number
  image?: string
  description?: string
  analysis?: string
}

export interface PigDefinition {
  id: string
  name: string
  description: string
  analysis: string
  image: string
  variants?: PigVariant[]
}

export interface ResourcePack {
  version: string
  cacheKey?: string
  pigs: readonly PigDefinition[]
  files: ReadonlyMap<string, Buffer>
}

export interface ToImageFetchedResource {
  src: string
  data: Buffer | Uint8Array
}

export interface ToImageRenderOptions {
  width?: number
  height?: number
  format?: 'png' | 'jpeg' | 'webp'
  fetchedResources?: ToImageFetchedResource[]
}

export interface ToImageFontHandle {
  family: string
  hash: string
  [field: string]: unknown
}

export interface ToImageServiceLike {
  fontManagement: {
    loadFontFiles(filePaths: string[]): Promise<ToImageFontHandle[]>
    removeFont(fonts: ToImageFontHandle[]): void
  }
  toReactElement: {
    jsxToReactElement(jsxCode: string, data?: Record<string, unknown>): Promise<unknown>
  }
  takumiRenderer: {
    render(params: {
      reactElement: unknown
      options?: ToImageRenderOptions
      preferredFamilyNames?: string[]
    }): Promise<Uint8Array>
  }
}

export interface DailyPigRecord {
  id: string
  ownerId: string
  businessDate: string
  pigId: string
  createdAt: Date
}

export interface PigProgressRecord {
  id: string
  ownerId: string
  pigId: string
  copies: number
  firstObtainedAt: Date
}

export interface DuplicateStreakRecord {
  id: string
  duplicateStreak: number
}

export interface DailyPigResult {
  pig: PigDefinition
  progress: PigProgressRecord
  createdToday: boolean
  isNewPig: boolean
}

export interface PigstyEntry {
  pig: PigDefinition
  progress?: PigProgressRecord
}

export interface PigstySummary {
  displayName: string
  owned: number
  total: number
  rate: number
  highestLevel: number
  maxed: number
  duplicateStreak: number
  favorite?: { pig: PigDefinition; progress: PigProgressRecord }
  highlights: Array<{ pig: PigDefinition; progress: PigProgressRecord }>
  entries: PigstyEntry[]
}

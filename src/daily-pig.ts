import type { PigRepository } from './persistence'
import { exLevelOf, ownerIdOf } from './persistence'
import type { DailyPigResult, PigDefinition, PigstySummary, ResourcePack } from './types'

export const businessDate = (date: Date) => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(date)

export class DailyPigError extends Error {
  constructor(public code: 'recorded-pig-missing' | 'progress-missing' | 'resource-pack-empty') {
    super(code)
    this.name = 'DailyPigError'
  }
}

export function candidateWeights(pigs: readonly PigDefinition[], owned: ReadonlySet<string>, duplicateStreak: number) {
  const bonus = Math.min(Math.max(duplicateStreak, 0) * 0.5, 4)
  return pigs.map((pig) => owned.has(pig.id) ? 1 : 1 + bonus)
}

export function choosePig(pigs: readonly PigDefinition[], weights: readonly number[], random: () => number) {
  const total = weights.reduce((sum, weight) => sum + weight, 0)
  let cursor = random() * total
  for (let index = 0; index < pigs.length; index++) {
    cursor -= weights[index]
    if (cursor < 0) return pigs[index]
  }
  return pigs[pigs.length - 1]
}

export class DailyPigService {
  constructor(
    private repository: PigRepository,
    private getPack: () => ResourcePack,
    private clock: () => Date = () => new Date(),
    private random: () => number = Math.random,
  ) {}

  async resolve(platform: string, userId: string): Promise<DailyPigResult> {
    const ownerId = ownerIdOf(platform, userId)
    const date = businessDate(this.clock())
    const pack = this.getPack()
    const existing = await this.repository.daily(ownerId, date)
    if (existing) {
      const pig = pack.pigs.find((item) => item.id === existing.pigId)
      if (!pig) throw new DailyPigError('recorded-pig-missing')
      const progress = (await this.repository.progress(ownerId)).find((item) => item.pigId === pig.id)
      if (!progress) throw new DailyPigError('progress-missing')
      return { pig, progress, createdToday: false, isNewPig: false }
    }
    if (!pack.pigs.length) throw new DailyPigError('resource-pack-empty')
    const [progress, state] = await Promise.all([
      this.repository.progress(ownerId), this.repository.duplicateStreak(ownerId),
    ])
    const candidate = choosePig(
      pack.pigs,
      candidateWeights(pack.pigs, new Set(progress.map((item) => item.pigId)), state.duplicateStreak),
      this.random,
    )
    const created = await this.repository.createDaily({ ownerId, date, pigId: candidate.id, now: this.clock() })
    if (!created) return this.resolve(platform, userId)
    return { pig: candidate, progress: created.progress, createdToday: true, isNewPig: created.isNewPig }
  }

  async pigsty(platform: string, userId: string, displayName: string, pack = this.getPack()): Promise<PigstySummary> {
    const ownerId = ownerIdOf(platform, userId)
    const [allProgress, state] = await Promise.all([
      this.repository.progress(ownerId), this.repository.duplicateStreak(ownerId),
    ])
    const active = allProgress
      .map((progress) => ({ progress, pig: pack.pigs.find((pig) => pig.id === progress.pigId) }))
      .filter((item): item is { progress: typeof item.progress; pig: PigDefinition } => !!item.pig)
      .sort((a, b) => b.progress.copies - a.progress.copies
        || a.progress.firstObtainedAt.getTime() - b.progress.firstObtainedAt.getTime()
        || a.pig.id.localeCompare(b.pig.id))
    const progressByPig = new Map(active.map((item) => [item.pig.id, item.progress]))
    const levels = active.map((item) => exLevelOf(item.progress.copies))
    return {
      displayName,
      owned: active.length,
      total: pack.pigs.length,
      rate: pack.pigs.length ? Math.round(active.length / pack.pigs.length * 10_000) / 100 : 0,
      highestLevel: levels.length ? Math.max(...levels) : 0,
      maxed: levels.filter((level) => level === 5).length,
      duplicateStreak: state.duplicateStreak,
      favorite: active[0],
      highlights: active.filter((item) => item.progress.copies >= 2).slice(0, 5),
      entries: pack.pigs.map((pig) => ({ pig, progress: progressByPig.get(pig.id) })),
    }
  }
}

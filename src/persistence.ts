import { Context, RuntimeError } from 'koishi'
import type { DailyPigRecord, PigProgressRecord, DuplicateStreakRecord } from './types'

declare module 'koishi' {
  interface Tables {
    rollpig_daily: DailyPigRecord
    rollpig_progress: PigProgressRecord
    rollpig_duplicate_streak: DuplicateStreakRecord
  }
}

export const ownerIdOf = (platform: string, userId: string) => `${platform}:${userId}`
export const exLevelOf = (copies: number) => Math.max(0, Math.min(5, copies - 1))

export interface DailyPigAssignment {
  ownerId: string
  date: string
  pigId: string
  now: Date
}

export function registerModels(ctx: Context) {
  ctx.model.extend('rollpig_daily', {
    id: 'string', ownerId: 'string', businessDate: 'string', pigId: 'string', createdAt: 'timestamp',
  }, { primary: 'id' })
  ctx.model.extend('rollpig_progress', {
    id: 'string', ownerId: 'string', pigId: 'string', copies: 'unsigned', firstObtainedAt: 'timestamp',
  }, { primary: 'id' })
  ctx.model.extend('rollpig_duplicate_streak', {
    id: 'string', duplicateStreak: 'unsigned',
  }, { primary: 'id' })
}

export class PigRepository {
  private locks = new Map<string, Promise<void>>()

  constructor(private ctx: Context) {}

  async daily(ownerId: string, date: string) {
    return (await this.ctx.database.get('rollpig_daily', { id: `${ownerId}:${date}` }))[0]
  }

  async progress(ownerId: string) {
    return this.ctx.database.get('rollpig_progress', { ownerId })
  }

  async duplicateStreak(ownerId: string): Promise<DuplicateStreakRecord> {
    return (await this.ctx.database.get('rollpig_duplicate_streak', { id: ownerId }))[0] ?? { id: ownerId, duplicateStreak: 0 }
  }

  async createDaily(input: DailyPigAssignment): Promise<{ daily: DailyPigRecord; progress: PigProgressRecord; isNewPig: boolean } | undefined> {
    const { ownerId, date, pigId, now } = input
    const dailyId = `${ownerId}:${date}`
    const previous = this.locks.get(dailyId) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => { release = resolve })
    const queued = previous.then(() => current)
    this.locks.set(dailyId, queued)
    await previous
    try {
      if ((await this.ctx.database.get('rollpig_daily', { id: dailyId })).length) return undefined
      return await this.createDailyTransaction(dailyId, input)
    } finally {
      release()
      if (this.locks.get(dailyId) === queued) this.locks.delete(dailyId)
    }
  }

  private async createDailyTransaction(
    dailyId: string,
    input: DailyPigAssignment,
  ): Promise<{ daily: DailyPigRecord; progress: PigProgressRecord; isNewPig: boolean } | undefined> {
    const { ownerId, date, pigId, now } = input
    let output: { daily: DailyPigRecord; progress: PigProgressRecord; isNewPig: boolean } | undefined
    try {
      await this.ctx.database.transact(async (database) => {
        const daily = await database.create('rollpig_daily', {
          id: dailyId, ownerId, businessDate: date, pigId, createdAt: now,
        })
        const progressId = `${ownerId}:${pigId}`
        const existing = (await database.get('rollpig_progress', { id: progressId }))[0]
        const progress = existing
          ? { ...existing, copies: existing.copies + 1 }
          : { id: progressId, ownerId, pigId, copies: 1, firstObtainedAt: now }
        if (existing) await database.set('rollpig_progress', { id: progressId }, { copies: progress.copies })
        else await database.create('rollpig_progress', progress)
        const streak = (await database.get('rollpig_duplicate_streak', { id: ownerId }))[0]
        const duplicateStreak = existing ? (streak?.duplicateStreak ?? 0) + 1 : 0
        if (streak) await database.set('rollpig_duplicate_streak', { id: ownerId }, { duplicateStreak })
        else await database.create('rollpig_duplicate_streak', { id: ownerId, duplicateStreak })
        output = { daily, progress, isNewPig: !existing }
      })
      return output
    } catch (error) {
      if (RuntimeError.check(error, 'duplicate-entry')) return undefined
      throw error
    }
  }
}

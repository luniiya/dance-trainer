/** New seconds in the loop each time it moves on. */
export const GROW_S = 3
/**
 * The loop holds the last piece learnt and the new one, then moves along. If it
 * always began at 0, the opening would get all the practice and the rest none.
 */
const WINDOW_S = GROW_S * 2

export interface Stage {
  start: number
  end: number
  /** Set once every piece is known and they are being joined up. */
  name?: string
}

/** The pieces in order, then each half, then the whole dance. */
export function growStages(duration: number): Stage[] {
  const stages: Stage[] = []
  const pieces = Math.max(1, Math.ceil((duration || 0) / GROW_S - 0.1))
  const total = duration || GROW_S
  for (let i = 1; i <= pieces; i++) {
    stages.push({ start: Math.max(0, i * GROW_S - WINDOW_S), end: i === pieces ? total : i * GROW_S })
  }
  if (total <= WINDOW_S) return stages
  // Cut between two pieces, never through one.
  const middle = Math.round(pieces / 2) * GROW_S
  if (total > WINDOW_S * 2) {
    stages.push({ start: 0, end: middle, name: 'First half' }, { start: middle, end: total, name: 'Second half' })
  }
  stages.push({ start: 0, end: total, name: 'The whole dance' })
  return stages
}

/** Every stage is two levels: slow, then full speed. */
export const growRate = (level: number) => (level % 2 ? 1 : 0.5)
export const growLevels = (duration: number) => growStages(duration).length * 2
export function growStage(level: number, duration: number): Stage {
  const all = growStages(duration)
  return all[Math.min(all.length - 1, Math.floor(level / 2))]
}
export const growKey = (name: string) => `dance-level:${name}`

/** The level reached in a video, or null if it was never started. */
export function savedLevel(name: string): number | null {
  const s = localStorage.getItem(growKey(name))
  return s === null ? null : Number(s) || 0
}

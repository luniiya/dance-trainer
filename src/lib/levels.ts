/** Seconds added to the loop each time it grows. */
export const GROW_S = 3
/** Levels alternate: slow, then full speed, then a longer loop. */
export const growEnd = (level: number) => (Math.floor(level / 2) + 1) * GROW_S
export const growRate = (level: number) => (level % 2 ? 1 : 0.5)
export const growLevels = (duration: number) => Math.ceil((duration || GROW_S) / GROW_S) * 2
export const growKey = (name: string) => `dance-level:${name}`

/** The level reached in a video, or null if it was never started. */
export function savedLevel(name: string): number | null {
  const s = localStorage.getItem(growKey(name))
  return s === null ? null : Number(s) || 0
}

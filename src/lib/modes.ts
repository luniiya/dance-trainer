/** Full song, one part on repeat, one move at a time, or a growing loop. */
export type Mode = 'full' | 'loop' | 'steps' | 'grow'

export interface ModeInfo {
  id: Mode
  name: string
  about: string
  /** Whether it is made from the tracked moves. */
  needsMoves: boolean
}

/** In the order shown, which is also their number key. */
export const MODES: ModeInfo[] = [
  { id: 'grow', name: 'Build up', about: 'Short loops, slow then fast, until you know the whole dance', needsMoves: false },
  { id: 'steps', name: 'Step by step', about: 'Shows one move, then waits until you do it', needsMoves: true },
  { id: 'loop', name: 'Loop part', about: 'Repeats one part at half speed', needsMoves: true },
  { id: 'full', name: 'Full song', about: 'Plays straight through', needsMoves: false },
]

export const isMode = (x: unknown): x is Mode => MODES.some((m) => m.id === x)

import type { NormalizedLandmark } from '@mediapipe/tasks-vision'
import { BONES, compareAngles, computeAngles, type PoseFeature } from './angles'
import { sampleDancer, type BakedDancer } from './baked'

/** One pose to hit before the lesson moves on. */
export interface Step {
  t: number
  feature: PoseFeature
  landmarks: NormalizedLandmark[]
  /** Score needed to pass; higher when the previous pose already looks alike. */
  need: number
}

export interface Part {
  start: number
  end: number
  steps: Step[]
}

const FPS = 15
const MIN_GAP_S = 0.45
const MAX_GAP_S = 1.8
/** Poses more alike than this would pass without moving. */
const TOO_ALIKE = 84
const STEPS_PER_PART = 8

const limbs = (f: PoseFeature) => BONES.filter((b) => f[b.name]).length

/**
 * Finds the poses a routine is built from: the moments the body briefly stops
 * between two movements, skipping any that barely differ from the last.
 */
export function findSteps(dancers: BakedDancer[], whoAt: (t: number) => number | null, duration: number): Step[] {
  const frames: ({ t: number; feature: PoseFeature; landmarks: NormalizedLandmark[] } | null)[] = []
  for (let i = 0; i < duration * FPS; i++) {
    const t = i / FPS
    const d = dancers.find((x) => x.id === whoAt(t))
    const f = d ? sampleDancer(d, t) : null
    const feature = f && !Number.isNaN(f.world[0].x) ? computeAngles(f.world) : null
    frames.push(feature && limbs(feature) >= 6 ? { t, feature, landmarks: f!.landmarks as NormalizedLandmark[] } : null)
  }

  const alike = (a: PoseFeature, b: PoseFeature) => compareAngles(a, b, false).score ?? 100
  const speed = frames.map((_, i) => {
    const a = frames[i - 1]
    const b = frames[i + 1]
    return a && b ? 100 - alike(a.feature, b.feature) : Infinity
  })
  const smooth = speed.map((_, i) => ((speed[i - 1] ?? Infinity) + speed[i] * 2 + (speed[i + 1] ?? Infinity)) / 4)

  const steps: Step[] = []
  let forced: { i: number; diff: number } | null = null
  const add = (i: number, likeness: number) => {
    const f = frames[i]!
    steps.push({ ...f, need: Math.round(Math.max(74, Math.min(86, likeness + 6))) })
    forced = null
  }
  for (let i = 2; i < frames.length - 2; i++) {
    const f = frames[i]
    if (!f || !Number.isFinite(smooth[i])) continue
    const last = steps[steps.length - 1]
    const gap = last ? f.t - last.t : Infinity
    if (gap < MIN_GAP_S) continue
    const likeness = last ? alike(last.feature, f.feature) : 60
    if (likeness > TOO_ALIKE) continue
    const still = [-2, -1, 1, 2].every((d) => smooth[i] <= smooth[i + d])
    if (still) {
      add(i, likeness)
      continue
    }
    // Fluid stretches never stop, so take the most different pose instead.
    if (!forced || 100 - likeness > forced.diff) forced = { i, diff: 100 - likeness }
    if (last && gap > MAX_GAP_S && forced) {
      const pick = forced as { i: number; diff: number }
      i = pick.i
      add(pick.i, 100 - pick.diff)
    }
  }
  return steps
}

export function toParts(steps: Step[]): Part[] {
  const parts: Part[] = []
  for (let i = 0; i < steps.length; i += STEPS_PER_PART) {
    const chunk = steps.slice(i, i + STEPS_PER_PART)
    // Too short to be worth practising alone, so it joins the one before.
    if (chunk.length < 3 && parts.length) {
      const p = parts[parts.length - 1]
      p.steps.push(...chunk)
      p.end = chunk[chunk.length - 1].t + 0.3
      continue
    }
    const before = steps[i - 1]?.t ?? chunk[0].t - 1.5
    parts.push({
      start: Math.max(0, before, chunk[0].t - 2),
      end: chunk[chunk.length - 1].t + 0.3,
      steps: chunk,
    })
  }
  return parts
}

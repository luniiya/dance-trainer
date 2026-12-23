import { sampleTrack, type PoseTrack, type TrackFrame } from './track'

/** Every dancer in a video, tracked ahead of time by tools/precompute.py. */
export interface BakedDancer {
  id: number
  /** Set once tools/members.py has worked out who is who. */
  name?: string
  /** Seconds into the video where this track begins. */
  start: number
  end: number
  /** Share of the frame height, for choosing a default. */
  height: number
  x: number
  track: PoseTrack
}

interface Meta {
  version: number
  fps: number
  totalFrames: number
  /** Frames finished so far; less than the total while still baking. */
  reached?: number
  dancers: { id: number; name?: string; firstFrame: number; frames: number; offset: number; height: number; x: number }[]
}

const STRIDE = 33 * 6

export interface Baked {
  dancers: BakedDancer[]
  /** Seconds of video covered, or null once complete. */
  bakingUntil: number | null
}

export async function loadBaked(videoName: string): Promise<Baked | null> {
  if (!import.meta.env.DEV) return null
  const base = `/local-videos/${encodeURIComponent(videoName.replace(/\.[^.]+$/, ''))}.poses`
  try {
    const head = await fetch(`${base}.json`, { cache: 'no-cache' })
    if (!head.ok) return null
    const meta = (await head.json()) as Meta
    const body = await fetch(`${base}.bin`, { cache: 'no-cache' })
    if (!body.ok) return null
    const all = new Float32Array(await body.arrayBuffer())
    // Caught between the two files being replaced: the next look will do.
    if (meta.dancers.some((d) => d.offset + d.frames * STRIDE > all.length)) return null
    const dancers = meta.dancers.map((d) => ({
      id: d.id,
      name: d.name,
      start: d.firstFrame / meta.fps,
      end: (d.firstFrame + d.frames) / meta.fps,
      height: d.height,
      x: d.x,
      track: {
        fps: meta.fps,
        frames: d.frames,
        data: all.subarray(d.offset, d.offset + d.frames * STRIDE),
      },
    }))
    const reached = meta.reached ?? meta.totalFrames
    // Raw tracks change person mid-song, so members replace them entirely.
    const members = dancers.filter((d) => d.name)
    return { dancers: members.length ? members : dancers, bakingUntil: reached < meta.totalFrames ? reached / meta.fps : null }
  } catch (e) {
    console.error('could not load precomputed poses', e)
    return null
  }
}

export const sampleDancer = (d: BakedDancer, t: number): TrackFrame | null =>
  t < d.start || t > d.end ? null : sampleTrack(d.track, t - d.start)

/**
 * Who to follow, and from when. Identities can still swap when dancers cross,
 * so a click corrects the choice from that moment on and is kept for replays.
 */
export interface Pick {
  t: number
  id: number
}

const key = (name: string) => `dance-picks:${name}`

export function loadPicks(name: string): Pick[] {
  try {
    return JSON.parse(localStorage.getItem(key(name)) ?? '[]') as Pick[]
  } catch {
    return []
  }
}

export function savePicks(name: string, picks: Pick[]): void {
  try {
    localStorage.setItem(key(name), JSON.stringify(picks))
  } catch {
    // Full or blocked storage only costs the correction, not the session.
  }
}

export function pickAt(picks: Pick[], t: number): number | null {
  if (!picks.length) return null
  let chosen = picks[0]
  for (const p of picks) if (p.t <= t + 0.05) chosen = p
  return chosen.id
}

/** Until someone is chosen, whoever is largest for longest. */
export const defaultDancer = (dancers: BakedDancer[]): number | null =>
  [...dancers].sort((a, b) => b.height * (b.end - b.start) - a.height * (a.end - a.start))[0]?.id ?? null

/** A pick replaces whatever was chosen around the same moment. */
export const addPick = (picks: Pick[], p: Pick): Pick[] =>
  [...picks.filter((q) => Math.abs(q.t - p.t) > 0.5), p].sort((a, b) => a.t - b.t)

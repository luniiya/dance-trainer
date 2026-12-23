import type { HandLandmarker, NormalizedLandmark } from '@mediapipe/tasks-vision'
import { cropForHand, LM } from './skeleton'

/**
 * Hand signs held up to the camera, like a phone's palm timer.
 *
 * Only a hand that is raised and still is looked at, so ordinary dancing costs
 * nothing and rarely triggers anything.
 */
export type Gesture = 'toggle' | 'back' | 'next' | 'good'

export const GESTURE_LABELS: Record<Gesture, string> = {
  toggle: '✋ Play / pause',
  back: '✌️ Go back',
  next: '☝️ Next',
  good: '👍 Got it',
}

/** Long enough that a pose held in the dance does not count. */
const HOLD_S = 3
const COOLDOWN_S = 2
const LOOK_EVERY_S = 0.1
const CROP = 224

export interface Holding {
  gesture: Gesture
  progress: number
  fired: boolean
}

export class GestureReader {
  private readonly canvas = document.createElement('canvas')
  private current: Gesture | null = null
  private since = 0
  private lastSeen = 0
  private readyAt = 0
  private lookAt = 0
  private stamp = 0
  private anchor = { x: 0, y: 0 }
  private last: Holding | null = null

  /** `now` is in seconds. */
  read(
    hands: HandLandmarker,
    picture: HTMLCanvasElement,
    lm: NormalizedLandmark[] | undefined,
    now: number,
    allow: (g: Gesture) => boolean = () => true,
  ): Holding | null {
    if (now < this.readyAt) return null
    if (now < this.lookAt) return this.last
    this.lookAt = now + LOOK_EVERY_S

    const w = picture.width
    const h = picture.height
    let seen: { gesture: Gesture; x: number; y: number } | null = null
    if (lm) {
      const width = Math.hypot((lm[LM.lShoulder].x - lm[LM.rShoulder].x) * w, (lm[LM.lShoulder].y - lm[LM.rShoulder].y) * h)
      for (const side of ['left', 'right'] as const) {
        const [s, e, r] =
          side === 'left' ? [LM.lShoulder, LM.lElbow, LM.lWrist] : [LM.rShoulder, LM.rElbow, LM.rWrist]
        const raised = lm[r].y < lm[e].y && lm[r].y * h < lm[s].y * h + width * 0.7
        if (!raised || (lm[r].visibility ?? 1) < 0.4) continue
        const box = cropForHand(lm, side, w, h)
        if (!box) continue
        this.canvas.width = this.canvas.height = CROP
        this.canvas.getContext('2d')!.drawImage(picture, box.x, box.y, box.size, box.size, 0, 0, CROP, CROP)
        const hand = hands.detectForVideo(this.canvas, ++this.stamp).landmarks[0]
        const gesture = hand && readHand(hand)
        if (gesture && allow(gesture)) {
          seen = { gesture, x: lm[r].x * w, y: lm[r].y * h }
          break
        }
      }
      if (seen && this.current && Math.hypot(seen.x - this.anchor.x, seen.y - this.anchor.y) > width * 0.5) {
        this.current = null
      }
    }

    // One blurred frame should not restart the hold.
    if (!seen) {
      if (now - this.lastSeen > 0.35) {
        this.current = null
        this.last = null
      }
      return this.last
    }
    this.lastSeen = now
    if (seen.gesture !== this.current) {
      this.current = seen.gesture
      this.since = now
      this.anchor = { x: seen.x, y: seen.y }
    }
    const progress = Math.min(1, (now - this.since) / HOLD_S)
    if (progress >= 1) {
      this.current = null
      this.last = null
      this.readyAt = now + COOLDOWN_S
      return { gesture: seen.gesture, progress: 1, fired: true }
    }
    this.last = { gesture: seen.gesture, progress, fired: false }
    return this.last
  }
}

/** Which fingers are out, judged by reach from the wrist so rotation is moot. */
function readHand(p: NormalizedLandmark[]): Gesture | null {
  const d = (a: number, b: number) => Math.hypot(p[a].x - p[b].x, p[a].y - p[b].y)
  const palm = d(0, 9)
  if (palm < 0.05) return null
  const out = [
    [8, 6],
    [12, 10],
    [16, 14],
    [20, 18],
  ].map(([tip, joint]) => d(tip, 0) > d(joint, 0) * 1.12)
  const [index, middle, ring, pinky] = out
  // Thumb straight up over a fist: the highest point, well clear of the knuckle.
  if (!index && !middle && !ring && !pinky) {
    const up = p[2].y - p[4].y
    const highest = p.every((q, i) => i === 4 || q.y > p[4].y)
    return highest && up > 0.75 * d(2, 4) && d(4, 5) > palm * 0.5 ? 'good' : null
  }
  if (p[9].y > p[0].y) return null
  if (index && middle && ring && pinky) return 'toggle'
  if (index && middle && !ring && !pinky) return 'back'
  if (index && !middle && !ring && !pinky) return 'next'
  return null
}

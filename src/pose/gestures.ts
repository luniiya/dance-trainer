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

/**
 * A sign is held still; the same hand shape in a dance travels. In shoulder
 * widths, from where the sign was first seen.
 */
const STILL = 0.5
/** Long enough that a pose held in the dance does not count. */
const HOLD_S = 3
const COOLDOWN_S = 2
const LOOK_EVERY_S = 0.1
const CROP = 256
/** Blur hides a held hand for moments at a time; that long is forgiven. */
const GAP_S = 0.6
/**
 * Room around the hand, in sizes of the usual crop. Measured on a real thumbs
 * up: at 1 the model found 2 of 13, at 2 it found 10.
 */
const ROOM = 2
const ROOM_RETRY = 1.5

export interface Holding {
  gesture: Gesture
  progress: number
  fired: boolean
}

export class GestureReader {
  /** What the hand model was last shown. */
  readonly canvas = document.createElement('canvas')
  private readonly ctx = this.canvas.getContext('2d', { willReadFrequently: true })!
  private current: Gesture | null = null
  /** Seconds the sign has been held, short gaps included. */
  private held = 0
  private seenAt = 0
  /** The wrist, from the middle of the shoulders, now and when it began. */
  private at = { x: 0, y: 0 }
  private from = { x: 0, y: 0 }
  private readyAt = 0
  private lookAt = 0
  private stamp = 0
  private side: 'left' | 'right' = 'right'
  private retry = false
  private last: Holding | null = null
  /** For tools/dance state: how often a raised hand could be read lately. */
  readonly stats = { raised: 0, hand: 0, sign: 0, px: 0 }

  /** `now` is in seconds; `gamma` is what the body needed to be visible. */
  read(
    hands: HandLandmarker,
    picture: HTMLCanvasElement,
    lm: NormalizedLandmark[] | undefined,
    gamma: number,
    now: number,
    allow: (g: Gesture) => boolean = () => true,
  ): Holding | null {
    if (now < this.readyAt) return null
    if (now < this.lookAt) return this.last
    const step = Math.min(0.3, now - this.lookAt + LOOK_EVERY_S)
    this.lookAt = now + LOOK_EVERY_S

    const seen = lm ? this.look(hands, picture, lm, gamma, allow) : null
    const moved = Math.hypot(this.at.x - this.from.x, this.at.y - this.from.y) > STILL
    if (seen && seen === this.current && !moved) {
      this.held += Math.min(GAP_S, now - this.seenAt)
      this.seenAt = now
    } else if (seen && (this.held < 0.5 || moved)) {
      this.current = seen
      this.from = this.at
      this.held = step
      this.seenAt = now
    } else if (now - this.seenAt > GAP_S) {
      this.held -= step * 2
    }
    if (!this.current || this.held <= 0) {
      this.current = null
      this.held = 0
      this.last = null
      return null
    }
    const progress = Math.min(1, this.held / HOLD_S)
    if (progress >= 1) {
      const gesture = this.current
      this.current = null
      this.held = 0
      this.last = null
      this.readyAt = now + COOLDOWN_S
      return { gesture, progress: 1, fired: true }
    }
    this.last = { gesture: this.current, progress, fired: false }
    return this.last
  }

  private look(
    hands: HandLandmarker,
    picture: HTMLCanvasElement,
    lm: NormalizedLandmark[],
    gamma: number,
    allow: (g: Gesture) => boolean,
  ): Gesture | null {
    const w = picture.width
    const h = picture.height
    const width = Math.hypot((lm[LM.lShoulder].x - lm[LM.rShoulder].x) * w, (lm[LM.lShoulder].y - lm[LM.rShoulder].y) * h)
    // The hand that worked last time goes first: the model follows it better.
    const sides = this.side === 'left' ? (['left', 'right'] as const) : (['right', 'left'] as const)
    let raisedAny = false
    let handAny = false
    let sign: Gesture | null = null
    for (const side of sides) {
      const [s, e, r] = side === 'left' ? [LM.lShoulder, LM.lElbow, LM.lWrist] : [LM.rShoulder, LM.rElbow, LM.rWrist]
      if (!(lm[r].y < lm[e].y && lm[r].y * h < lm[s].y * h + width * 0.9)) continue
      const box = cropForHand(lm, side, w, h)
      if (!box) continue
      raisedAny = true
      this.stats.px = Math.round(box.size)
      const grow = this.retry ? ROOM_RETRY : ROOM
      const size = Math.min(box.size * grow, w, h)
      const x = Math.max(0, Math.min(w - size, box.x + (box.size - size) / 2))
      const y = Math.max(0, Math.min(h - size, box.y + (box.size - size) / 2))
      this.canvas.width = this.canvas.height = CROP
      this.ctx.drawImage(picture, x, y, size, size, 0, 0, CROP, CROP)
      if (gamma < 0.97) brighten(this.ctx, gamma)
      const hand = hands.detectForVideo(this.canvas, ++this.stamp).landmarks[0]
      if (!hand) continue
      handAny = true
      const g = readHand(hand)
      if (g && allow(g)) {
        this.side = side
        this.at = {
          x: ((lm[r].x - (lm[LM.lShoulder].x + lm[LM.rShoulder].x) / 2) * w) / Math.max(1, width),
          y: ((lm[r].y - (lm[LM.lShoulder].y + lm[LM.rShoulder].y) / 2) * h) / Math.max(1, width),
        }
        sign = g
        break
      }
    }
    if (raisedAny) this.retry = !handAny && !this.retry
    if (raisedAny) {
      this.stats.raised += (1 - this.stats.raised) * 0.05
      this.stats.hand += ((handAny ? 1 : 0) - this.stats.hand) * 0.05
      this.stats.sign += ((sign ? 1 : 0) - this.stats.sign) * 0.05
    } else this.stats.raised *= 0.95
    return sign
  }
}

function brighten(ctx: CanvasRenderingContext2D, gamma: number): void {
  const image = ctx.getImageData(0, 0, CROP, CROP)
  const d = image.data
  const lut = new Uint8ClampedArray(256)
  for (let i = 0; i < 256; i++) lut[i] = 255 * Math.pow(i / 255, gamma)
  for (let i = 0; i < d.length; i += 4) {
    d[i] = lut[d[i]]
    d[i + 1] = lut[d[i + 1]]
    d[i + 2] = lut[d[i + 2]]
  }
  ctx.putImageData(image, 0, 0)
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
    return highest && up > 0.55 * d(2, 4) && d(4, 5) > palm * 0.4 ? 'good' : null
  }
  if (p[9].y > p[0].y) return null
  if (index && middle && ring && pinky) return 'toggle'
  if (index && middle && !ring && !pinky) return 'back'
  if (index && !middle && !ring && !pinky) return 'next'
  return null
}

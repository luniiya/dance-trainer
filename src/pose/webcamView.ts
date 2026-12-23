import type { NormalizedLandmark, PoseLandmarker, PoseLandmarkerResult } from '@mediapipe/tasks-vision'

/**
 * Prepares webcam frames for the pose model.
 *
 * Two things stop a laptop camera from finding a dancer: a bright window makes
 * auto exposure turn the person into a silhouette, and the person detector sees
 * the whole frame shrunk to a small square, so anyone standing back is tiny.
 * So the frame is brightened by what the *person* needs rather than the whole
 * picture, and when nobody is found the search moves on to closer crops.
 */

/** In pixels of the source video. */
interface Region {
  x: number
  y: number
  w: number
  h: number
}

const TARGET_LUMA = 110
/** Below this exponent, lifting only amplifies noise. */
const MIN_GAMMA = 0.4
const MAX_SIDE = 640
/** Frames without a pose before trying the next crop. */
const FRAMES_PER_VIEW = 3
const EDGE = 0.03
/** Frames the body must lie the same way before the picture is turned. */
const TURN_FRAMES = 15

/**
 * A folded duvet can look like a sleeper, but it does not move. Movement is
 * looked for on a tiny grey copy, several times a second.
 */
const MOTION_W = 96
const MOTION_EVERY_MS = 200
/** Share of the body's pixels that must change for it to count as moving. */
const MOTION_SHARE = 0.05
const MOTION_HITS = 2
/** How long something may look like a person without moving. */
const DOUBT_MS = 2500

export type Rotation = 0 | 90 | 180 | 270
const ROTATIONS: Rotation[] = [0, 90, 270, 180]

function searchViews(w: number, h: number): Region[] {
  const square = Math.min(w, h)
  const close = square * 0.7
  const y = (h - square) / 2
  const at = (cx: number): Region => ({ x: cx * (w - square), y, w: square, h: square })
  return [
    { x: 0, y: 0, w, h },
    at(0.5),
    at(0),
    at(1),
    { x: (w - close) / 2, y: (h - close) / 2, w: close, h: close },
    { x: (w - close) / 2, y: h - close, w: close, h: close },
  ]
}

export class WebcamView {
  private readonly canvas = document.createElement('canvas')
  private readonly ctx = this.canvas.getContext('2d', { willReadFrequently: true })!
  private readonly lut = new Uint8ClampedArray(256)
  private region: Region | null = null
  private view = 0
  private lost = 0
  private gamma = 1
  /** Where the person was in the crop, so the light is metered on them. */
  private person: Region | null = null
  private size = ''
  /** The camera picture turned upright; also what the panel shows. */
  readonly upright = document.createElement('canvas')
  private readonly uprightCtx = this.upright.getContext('2d')!
  rotation: Rotation = 0
  /** Off once someone picks a rotation by hand. */
  autoRotate = true
  onRotate: ((r: Rotation) => void) | null = null
  /** Called once a body has been seen standing upright for a while. */
  onSettled: ((r: Rotation) => void) | null = null
  private standing = 0
  /** The way up last confirmed by a standing body. */
  private settled: Rotation | null = null
  private lastSeen = 0
  private lying = { turn: 0, frames: 0 }

  private readonly small = document.createElement('canvas')
  private readonly smallCtx = this.small.getContext('2d', { willReadFrequently: true })!
  private grey: Float32Array | null = null
  private greyAt = 0
  private hits = 0
  private alive = false
  private doubtSince = 0
  private foundAt = 0
  private centre = { x: 0, y: 0 }

  /** Whether this body has moved since it was first seen here. */
  private isAlive(p: NormalizedLandmark[], now: number): boolean {
    const w = MOTION_W
    const h = Math.max(8, Math.round((MOTION_W * this.upright.height) / this.upright.width))
    const xs = p.map((q) => q.x)
    const ys = p.map((q) => q.y)
    const x0 = Math.max(0, Math.min(...xs))
    const x1 = Math.min(1, Math.max(...xs))
    const y0 = Math.max(0, Math.min(...ys))
    const y1 = Math.min(1, Math.max(...ys))
    const c = { x: (p[11].x + p[12].x + p[23].x + p[24].x) / 4, y: (p[11].y + p[12].y + p[23].y + p[24].y) / 4 }
    // Suddenly somewhere else means it is something else.
    if (Math.hypot(c.x - this.centre.x, c.y - this.centre.y) > 0.25 || now - this.foundAt > 1500) this.doubt()
    this.foundAt = now
    this.centre = c
    if (!this.alive && !this.doubtSince) this.doubtSince = now
    if (this.alive || now - this.greyAt < MOTION_EVERY_MS) return this.alive

    if (this.small.width !== w || this.small.height !== h) {
      this.small.width = w
      this.small.height = h
      this.grey = null
    }
    this.smallCtx.drawImage(this.upright, 0, 0, w, h)
    const d = this.smallCtx.getImageData(0, 0, w, h).data
    const grey = new Float32Array(w * h)
    for (let i = 0; i < grey.length; i++) grey[i] = (d[i * 4] * 77 + d[i * 4 + 1] * 150 + d[i * 4 + 2] * 29) / 256
    const old = now - this.greyAt < 1000 ? this.grey : null
    this.grey = grey
    this.greyAt = now
    if (!old) return false
    const diffs: number[] = []
    for (let y = Math.floor(y0 * h); y < Math.ceil(y1 * h); y++) {
      for (let x = Math.floor(x0 * w); x < Math.ceil(x1 * w); x++) diffs.push(grey[y * w + x] - old[y * w + x])
    }
    if (!diffs.length) return false
    // The camera adjusting its exposure changes everything equally.
    const shift = diffs.reduce((a, b) => a + b, 0) / diffs.length
    const moved = diffs.filter((v) => Math.abs(v - shift) > 14).length / diffs.length
    this.hits = moved > MOTION_SHARE ? this.hits + 1 : Math.max(0, this.hits - 0.25)
    this.alive = this.hits >= MOTION_HITS
    return this.alive
  }

  private doubt(): void {
    this.alive = false
    this.hits = 0
    this.doubtSince = 0
    this.grey = null
  }

  setRotation(r: Rotation): void {
    if (r === this.rotation) return
    this.rotation = r
    this.standing = 0
    this.lying = { turn: 0, frames: 0 }
    this.onRotate?.(r)
  }

  /** Starts from the way up seen last time. */
  remember(r: Rotation): void {
    this.rotation = r
    this.settled = r
    this.lastSeen = performance.now()
  }

  private turnUpright(video: HTMLVideoElement): void {
    const sideways = this.rotation % 180 !== 0
    const w = sideways ? video.videoHeight : video.videoWidth
    const h = sideways ? video.videoWidth : video.videoHeight
    if (this.upright.width !== w || this.upright.height !== h) {
      this.upright.width = w
      this.upright.height = h
    }
    const c = this.uprightCtx
    c.setTransform(1, 0, 0, 1, 0, 0)
    c.translate(w / 2, h / 2)
    c.rotate((this.rotation * Math.PI) / 180)
    c.drawImage(video, -video.videoWidth / 2, -video.videoHeight / 2)
  }

  /**
   * A laptop on its side films a dancer lying down. The model still finds them,
   * so the direction of the spine says how far to turn the picture.
   */
  private checkUpright(p: NormalizedLandmark[], w: number, h: number): void {
    if (!this.autoRotate) return
    const sure = [11, 12, 23, 24].every((i) => (p[i].visibility ?? 0) > 0.6)
    const dx = ((p[23].x + p[24].x - p[11].x - p[12].x) / 2) * w
    const dy = ((p[23].y + p[24].y - p[11].y - p[12].y) / 2) * h
    // How many quarter turns bring the spine to point down the picture.
    let turn = 0
    if (sure && Math.abs(dx) > 1.7 * Math.abs(dy)) turn = dx > 0 ? 90 : 270
    else if (sure && dy < 0 && Math.abs(dy) > 1.7 * Math.abs(dx)) turn = 180
    if (!turn) {
      this.lying = { turn: 0, frames: 0 }
      if (sure && dy > 1.7 * Math.abs(dx) && ++this.standing === (this.settled === null || this.settled === this.rotation ? TURN_FRAMES : TURN_FRAMES * 4)) {
        this.settled = this.rotation
        this.onSettled?.(this.rotation)
      }
      return
    }
    this.lying = { turn, frames: this.lying.turn === turn ? this.lying.frames + 1 : 1 }
    if (this.lying.frames >= (this.settled === null ? TURN_FRAMES : TURN_FRAMES * 4)) {
      this.setRotation(((this.rotation + turn) % 360) as Rotation)
    }
  }

  reset(): void {
    this.region = null
    this.view = 0
    this.lost = 0
    this.gamma = 1
    this.person = null
  }

  /** Landmarks come back in whole-frame coordinates. */
  detect(
    landmarker: PoseLandmarker,
    video: HTMLVideoElement,
    now: number,
  ): { landmarks?: NormalizedLandmark[]; world?: PoseLandmarkerResult['worldLandmarks'][number] } {
    this.turnUpright(video)
    const vw = this.upright.width
    const vh = this.upright.height
    if (this.size !== `${vw}x${vh}`) {
      this.size = `${vw}x${vh}`
      this.reset()
    }
    const r = (this.region ??= searchViews(vw, vh)[0])
    const scale = Math.min(1, MAX_SIDE / Math.max(r.w, r.h))
    const cw = Math.round(r.w * scale)
    const ch = Math.round(r.h * scale)
    if (this.canvas.width !== cw || this.canvas.height !== ch) {
      this.canvas.width = cw
      this.canvas.height = ch
    }
    this.ctx.drawImage(this.upright, r.x, r.y, r.w, r.h, 0, 0, cw, ch)
    this.brighten(cw, ch)

    const res = landmarker.detectForVideo(this.canvas, now)
    const found = res.landmarks[0]
    // Furniture can pass for a person, but not with a torso the model is sure of.
    const torso = found ? [11, 12, 23, 24].reduce((s, i) => s + (found[i].visibility ?? 0), 0) / 4 : 0
    const local = torso > 0.55 ? found : undefined
    if (!local) {
      this.person = null
      if (++this.lost % FRAMES_PER_VIEW === 0) {
        const views = searchViews(vw, vh)
        this.view = (this.view + 1) % views.length
        // Every crop failed this way up, so try the next one.
        // Once settled, though, someone leaving the frame is no reason to turn.
        if (this.view === 0 && this.autoRotate && (this.settled === null || now - this.lastSeen > 60000)) {
          this.setRotation(ROTATIONS[(ROTATIONS.indexOf(this.rotation) + 1) % ROTATIONS.length])
        }
        this.region = views[this.view]
      }
      return {}
    }

    const landmarks = local.map((p) => ({
      ...p,
      x: (r.x + p.x * r.w) / vw,
      y: (r.y + p.y * r.h) / vh,
    }))
    if (!this.isAlive(landmarks, now)) {
      // Not moving yet. Look elsewhere before long, or it hides the real dancer.
      if (this.doubtSince && now - this.doubtSince > DOUBT_MS) {
        this.doubt()
        this.person = null
        const views = searchViews(vw, vh)
        this.view = (this.view + 1) % views.length
        this.region = views[this.view]
      }
      return {}
    }
    this.lost = 0
    this.lastSeen = now
    this.follow(local, r, vw, vh)
    this.checkUpright(landmarks, vw, vh)
    return { landmarks, world: res.worldLandmarks[0] }
  }

  /** Keeps the crop still, moving it only when the dancer is about to leave it. */
  private follow(local: NormalizedLandmark[], r: Region, vw: number, vh: number): void {
    const xs = local.map((p) => p.x)
    const ys = local.map((p) => p.y)
    const x0 = Math.min(...xs)
    const x1 = Math.max(...xs)
    const y0 = Math.min(...ys)
    const y1 = Math.max(...ys)
    this.person = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }

    // An edge shared with the frame itself has nothing beyond it to show.
    const leaving =
      (x0 < EDGE && r.x > 1) ||
      (x1 > 1 - EDGE && r.x + r.w < vw - 1) ||
      (y0 < EDGE && r.y > 1) ||
      (y1 > 1 - EDGE && r.y + r.h < vh - 1)
    if (!leaving) return
    const want = Math.max((x1 - x0) * r.w, (y1 - y0) * r.h) * 1.5
    if (want >= Math.min(vw, vh)) {
      this.view = 0
      this.region = { x: 0, y: 0, w: vw, h: vh }
      return
    }
    const cx = r.x + ((x0 + x1) / 2) * r.w
    const cy = r.y + ((y0 + y1) / 2) * r.h
    const clamp = (v: number, max: number) => Math.max(0, Math.min(max, v))
    this.region = {
      x: clamp(cx - want / 2, vw - want),
      y: clamp(cy - want / 2, vh - want),
      w: want,
      h: want,
    }
  }

  private brighten(w: number, h: number): void {
    const image = this.ctx.getImageData(0, 0, w, h)
    const d = image.data
    const m = this.person ?? { x: 0.2, y: 0.2, w: 0.6, h: 0.8 }
    const mx0 = Math.max(0, Math.floor(m.x * w))
    const mx1 = Math.min(w, Math.ceil((m.x + m.w) * w))
    const my0 = Math.max(0, Math.floor(m.y * h))
    const my1 = Math.min(h, Math.ceil((m.y + m.h) * h))

    // The median ignores a blown-out window, where a mean would be fooled by it.
    const hist = new Uint32Array(256)
    let count = 0
    for (let y = my0; y < my1; y += 4) {
      for (let x = mx0; x < mx1; x += 4) {
        const i = (y * w + x) * 4
        hist[(d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8]++
        count++
      }
    }
    if (!count) return
    let median = 0
    for (let seen = hist[0]; seen < count / 2 && median < 255; ) seen += hist[++median]

    const want =
      median >= TARGET_LUMA
        ? 1
        : Math.max(MIN_GAMMA, Math.log(TARGET_LUMA / 255) / Math.log(Math.max(2, median) / 255))
    // Eased, so the picture the model sees does not flicker.
    this.gamma += (want - this.gamma) * 0.15
    if (this.gamma > 0.97) return

    for (let i = 0; i < 256; i++) this.lut[i] = 255 * Math.pow(i / 255, this.gamma)
    for (let i = 0; i < d.length; i += 4) {
      d[i] = this.lut[d[i]]
      d[i + 1] = this.lut[d[i + 1]]
      d[i + 2] = this.lut[d[i + 2]]
    }
    this.ctx.putImageData(image, 0, 0)
  }
}

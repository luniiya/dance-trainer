import { T } from '../i18n'
import { useEffect, useRef, useState } from 'react'
import type { HandLandmarker, NormalizedLandmark, PoseLandmarker } from '@mediapipe/tasks-vision'
import { createHandLandmarker, createPoseLandmarker } from '../pose/landmarker'
import {
  clampCrop,
  cropAround,
  cropAtPoint,
  cropForHand,
  drawHand,
  drawSkeleton,
  LEVEL_COLORS,
  lerpCrop,
  pickPose,
  poseBBox,
  poseCenter,
  poseHit,
  SIDE_COLORS,
  unproject,
  type CropBox,
  type Level,
} from '../pose/skeleton'
import { computeAngles, dimmedSegments, HEAD, levelConnectionColors, type Focus, type Landmark3, type PoseFeature, type TargetFrame } from '../pose/angles'
import { facing, type Facing } from '../pose/skeleton'
import { LandmarkSmoother } from '../pose/filter'
import { sampleTrack, type PoseTrack } from '../pose/track'
import { findSteps, toParts, type Part, type Step } from '../pose/steps'
import { addPick, defaultDancer, loadPicks, pickAt, sampleDancer, savePicks, type BakedDancer, type Pick } from '../pose/baked'
import { registerControls, registerState, run } from '../control'
import { GROW_S, growKey, growLevels, growRate, growStage } from '../lib/levels'
import SectionList from './SectionList'
import Icon from './Icon'
import { activeSection, newSectionId, type Section, type SectionStat } from '../lib/library'

export interface TargetPose {
  feature: PoseFeature | null
  /** Which marked phrase the video is inside, so practice can be filed to it. */
  sectionId: string | null
  /** Recent reference frames, oldest first, so scoring can tolerate lag. */
  history: TargetFrame[]
  /** Current video time in seconds. */
  time: number
  /** Which way the reference dancer is facing, or null when side-on. */
  facing: Facing | null
  /** Whether the video is shown flipped; the landmarks never are. */
  flipped?: boolean
  /** How each of the dancer's limbs is being matched by you right now. */
  mine?: { at: number; levels: Record<string, Level> }
  /** The pose being waited for in step-by-step mode. */
  userSeenAt?: number
  hold?: { step: Step; aspect: number; onScore: (score: number, wrong: number, fix: string | null) => void } | null
}

/** Video seconds of lag the comparison will forgive. */
const LAG_WINDOW_S = 1

/** Seconds between count-in beats. */
const COUNT_MS = 700

/** Full song, one part on repeat, one move at a time, or a growing loop. */
type Mode = 'full' | 'loop' | 'steps' | 'grow'

/** Held on the first pose between laps, to get back into place. */
const REST_MS = 2000
/** Out of the camera's sight this long, and the music stops. */
const AWAY_MS = 10000

/** Some videos come already mirrored, so each one keeps its own setting. */
const mirrorKey = (name: string) => `dance-mirror:${name}`

interface Lesson {
  part: number
  step: number
  phase: 'show' | 'wait' | 'review'
  since: number
  /** Time already spent on this move before the replay, in ms. */
  waited: number
  /** When the pose started matching, or 0. */
  good: number
}

interface LessonView {
  step: number
  phase: Lesson['phase']
  score: number | null
  /** The body part furthest off. */
  fix?: string | null
}

const HOLD_MS = 250
const REPLAY_MS = 7000

/** Lesson clips, relative to the song: half speed sounds rough, so a bit quieter. */
const CLIP_LEVEL = 0.6

function savedVolume(): number {
  const v = Number(localStorage.getItem('dance-volume') ?? 0.3)
  return v >= 0 && v <= 1 ? v : 0.3
}

let audio: AudioContext | null = null
/** You are watching your body, not the screen, so a hit is heard too. */
function ding() {
  try {
    audio ??= new AudioContext()
    const o = audio.createOscillator()
    const g = audio.createGain()
    o.frequency.value = 660
    // Eased in: a tone that starts at full level clicks, which hurts in earbuds.
    g.gain.setValueAtTime(0.0001, audio.currentTime)
    g.gain.linearRampToValueAtTime(0.05, audio.currentTime + 0.03)
    g.gain.exponentialRampToValueAtTime(0.0001, audio.currentTime + 0.3)
    o.connect(g).connect(audio.destination)
    o.start()
    o.stop(audio.currentTime + 0.32)
  } catch {
    // Sound is a bonus.
  }
}

interface Props {
  src: string
  targetRef: React.MutableRefObject<TargetPose>
  sections: Section[]
  sectionStats?: Record<string, SectionStat>
  onSectionsChange: (sections: Section[]) => void
  focus: Focus
  /** Pre-analysed reference poses, when this dance has been analysed. */
  track?: PoseTrack | null
  onAnalyse?: () => void
  analysing?: number | null
  /** Every dancer, tracked ahead of time; replaces live detection. */
  baked?: BakedDancer[] | null
  videoName?: string
  /** The footage is already flipped, so Mirror starts off. */
  alreadyMirrored?: boolean
}


const RATES = [0.25, 0.5, 0.75, 1]

/** Side length fed to the model when following one dancer inside a crop. */
const CROP_PX = 384

/**
 * Past this the source has no more detail to give; it just magnifies blur.
 */
const MAX_ZOOM = 2.5
/** In a lesson one dancer is all that matters, so softness is worth the size. */
const MAX_ZOOM_LESSON = 7
/** A move shown for less than this is over before it can be read. */
const MIN_CLIP_S = 1.1

export type ZoomMode = 'off' | 'fit' | 'follow'

interface BBox {
  x0: number
  y0: number
  x1: number
  y1: number
}

/**
 * How long Fit watches before committing to a framing and freezing. Measured
 * in wall-clock, not frames: on a slow machine a frame count would leave the
 * shot drifting for seconds. The frame minimum just guarantees some data.
 */
const FIT_WARMUP_MS = 1500
const FIT_WARMUP_MIN_FRAMES = 8

/** Slack around the framed region, as a fraction of it. */
const FIT_PAD = 0.1

const boxArea = (b: BBox) => Math.max(0, b.x1 - b.x0) * Math.max(0, b.y1 - b.y0)

const unionBox = (a: BBox, b: BBox): BBox => ({
  x0: Math.min(a.x0, b.x0),
  y0: Math.min(a.y0, b.y0),
  x1: Math.max(a.x1, b.x1),
  y1: Math.max(a.y1, b.y1),
})

/** Grow a box by `f` of its own size on every side. */
const expandBox = (b: BBox, f: number): BBox => {
  const dx = (b.x1 - b.x0) * f
  const dy = (b.y1 - b.y0) * f
  return { x0: b.x0 - dx, y0: b.y0 - dy, x1: b.x1 + dx, y1: b.y1 + dy }
}

const containsBox = (outer: BBox, inner: BBox) =>
  inner.x0 >= outer.x0 && inner.x1 <= outer.x1 && inner.y0 >= outer.y0 && inner.y1 <= outer.y1

const lerpBox = (a: BBox, b: BBox, t: number): BBox => ({
  x0: a.x0 + (b.x0 - a.x0) * t,
  y0: a.y0 + (b.y0 - a.y0) * t,
  x1: a.x1 + (b.x1 - a.x1) * t,
  y1: a.y1 + (b.y1 - a.y1) * t,
})

function fmt(t: number) {
  // Screen-recorded/MediaRecorder webm files report Infinity until played.
  if (!Number.isFinite(t)) return '0:00'
  const m = Math.floor(t / 60)
  const s = Math.floor(t % 60)
  return `${m}:${s.toString().padStart(2, '0')}`
}

export default function VideoPanel({
  src,
  targetRef,
  sections,
  sectionStats,
  onSectionsChange,
  focus,
  track,
  onAnalyse,
  analysing,
  baked,
  videoName,
  alreadyMirrored = false,
}: Props) {
  const bakedRef = useRef<BakedDancer[] | null>(null)
  bakedRef.current = baked ?? null
  const picksRef = useRef<Pick[]>([])
  const nameRef = useRef('')
  const pinnedRef = useRef<number | null>(null)
  const buildPartsRef = useRef<() => void>(() => {})
  const [countIn, setCountIn] = useState<number | null>(null)
  const countTimerRef = useRef(0)
  const trackRef = useRef<PoseTrack | null>(null)
  trackRef.current = track ?? null
  const focusRef = useRef<Focus>('full')
  focusRef.current = focus
  const sectionsRef = useRef<Section[]>([])
  sectionsRef.current = sections
  const videoRef = useRef<HTMLVideoElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const stageInnerRef = useRef<HTMLDivElement>(null)
  const zoomModeRef = useRef<ZoomMode>('off')
  const mirrorRef = useRef(true)
  // Current eased zoom transform: [scale, translateX, translateY].
  const zoomRef = useRef<[number, number, number]>([1, 0, 0])
  // The region we are framing, in unmirrored video coords.
  const framedRef = useRef<BBox | null>(null)
  // Deadbanded destination, so small wobbles never move the shot.
  const zoomTargetRef = useRef<[number, number, number] | null>(null)
  // Fit: once committed the framing stops responding to ordinary movement.
  const fitFrozenRef = useRef(false)
  const fitFramesRef = useRef(0)
  const fitStartRef = useRef(0)
  const lastPoseRef = useRef<NormalizedLandmark[] | null>(null)
  const smootherRef = useRef(new LandmarkSmoother())
  // Separate instances: a VIDEO-mode tracker keeps internal state per stream,
  // so feeding one both whole frames and crops corrupts its predictions.
  const fullLmkRef = useRef<PoseLandmarker | null>(null)
  const cropLmkRef = useRef<PoseLandmarker | null>(null)
  const handLmkRef = useRef<{ left: HandLandmarker | null; right: HandLandmarker | null }>({
    left: null,
    right: null,
  })
  const handsOnRef = useRef(false)
  const offscreenRef = useRef<HTMLCanvasElement | null>(null)
  const selCenterRef = useRef<[number, number] | null>(null)
  const clickRef = useRef<[number, number] | null>(null)
  const lastTimeRef = useRef(-1)
  const lockRef = useRef<CropBox | null>(null)
  const missRef = useRef(0)
  // Frames still to re-detect even if the video has not advanced, so a paused
  // frame converges instead of freezing on a warm-up result.
  const settleRef = useRef(0)
  const tsRef = useRef(0)

  const [modelState, setModelState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [mirror, setMirrorState] = useState(true)
  const setMirror = (on: boolean) => {
    setMirrorState(on)
    if (videoName) localStorage.setItem(mirrorKey(videoName), String(on))
  }
  useEffect(() => {
    const saved = videoName ? localStorage.getItem(mirrorKey(videoName)) : null
    setMirrorState(saved === null ? !alreadyMirrored : saved === 'true')
  }, [videoName, alreadyMirrored])
  const [ghost, setGhost] = useState(false)
  const [rate, setRate] = useState(1)
  const [loopA, setLoopA] = useState<number | null>(null)
  const [loopB, setLoopB] = useState<number | null>(null)
  const [duration, setDuration] = useState(0)
  const [currentTime, setCurrentTime] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [personCount, setPersonCount] = useState(0)
  const [locked, setLocked] = useState(false)
  const [handsOn, setHandsOn] = useState(false)
  const [handsLoading, setHandsLoading] = useState(false)
  const [handCount, setHandCount] = useState(0)
  const [zoomMode, setZoomMode] = useState<ZoomMode>('off')
  const [more, setMore] = useState(false)

  handsOnRef.current = handsOn
  zoomModeRef.current = zoomMode
  mirrorRef.current = mirror
  targetRef.current.flipped = mirror

  /** Re-frame from scratch: the old region no longer describes the subject. */
  const resetFraming = () => {
    framedRef.current = null
    zoomTargetRef.current = null
    fitFrozenRef.current = false
    fitFramesRef.current = 0
    fitStartRef.current = 0
  }

  useEffect(() => {
    let closed = false
    Promise.all([createPoseLandmarker(5), createPoseLandmarker(1)])
      .then(([full, crop]) => {
        if (closed) {
          full.close()
          crop.close()
          return
        }
        fullLmkRef.current = full
        cropLmkRef.current = crop
        setModelState('ready')
      })
      .catch((e) => {
        console.error('PoseLandmarker init failed', e)
        setModelState('error')
      })
    return () => {
      closed = true
      fullLmkRef.current?.close()
      cropLmkRef.current?.close()
      handLmkRef.current.left?.close()
      handLmkRef.current.right?.close()
      fullLmkRef.current = null
      cropLmkRef.current = null
      handLmkRef.current = { left: null, right: null }
    }
  }, [])

  // The hand model is a second inference pass per frame, so only load it when
  // the user actually turns fingers on.
  const toggleHands = async () => {
    if (handsOn) {
      setHandsOn(false)
      return
    }
    if (!handLmkRef.current.left) {
      setHandsLoading(true)
      try {
        const [left, right] = await Promise.all([createHandLandmarker(1), createHandLandmarker(1)])
        handLmkRef.current = { left, right }
      } catch (e) {
        console.error('HandLandmarker init failed', e)
        setHandsLoading(false)
        return
      }
      setHandsLoading(false)
    }
    settleRef.current = 8
    setHandsOn(true)
  }

  useEffect(() => {
    nameRef.current = videoName ?? ''
    // Choices can name tracks that no longer exist once members are known.
    picksRef.current =
      baked && videoName ? loadPicks(videoName).filter((p) => baked.some((d) => d.id === p.id)) : []
    // Pin the default, or it could change as more of the song is baked.
    if (baked && !picksRef.current.length) {
      const id = pinnedRef.current ?? defaultDancer(baked)
      pinnedRef.current = id
      if (id !== null) picksRef.current = [{ t: 0, id }]
    }
    lastTimeRef.current = -1
    // More of the song arrived: extend the parts without leaving the lesson.
    if (partsRef.current.length) buildPartsRef.current()
  }, [baked, videoName])

  const choose = (id: number, t: number) => {
    // A known member is the same person all song, so one choice covers it.
    picksRef.current = baked?.find((d) => d.id === id)?.name
      ? [{ t: 0, id }]
      : addPick(picksRef.current, { t: picksRef.current.length ? t : 0, id })
    if (nameRef.current) savePicks(nameRef.current, picksRef.current)
    smootherRef.current.reset()
    resetFraming()
    targetRef.current.history = []
    lastTimeRef.current = -1
    const again = modeRef.current
    buildParts()
    if (again !== 'full' && partsRef.current.length) startMode(again)
  }
  // --- Learning modes ---------------------------------------------------
  const [mode, setMode] = useState<Mode>('full')
  const modeRef = useRef<Mode>('full')
  const [parts, setParts] = useState<Part[]>([])
  const partsRef = useRef<Part[]>([])
  const [part, setPart] = useState(0)
  const [lesson, setLesson] = useState<LessonView | null>(null)
  const lessonRef = useRef<Lesson | null>(null)
  const hintRef = useRef<{ at: number; text: string | null }>({ at: 0, text: null })

  const buildParts = () => {
    const v = videoRef.current
    if (!baked || !v?.duration) return []
    const fallback = defaultDancer(baked)
    const built = toParts(findSteps(baked, (t) => pickAt(picksRef.current, t) ?? fallback, v.duration))
    partsRef.current = built
    setParts(built)
    return built
  }

  buildPartsRef.current = buildParts

  /** Song level, 0 to 1. Changes are always faded: people wear earbuds. */
  const volumeRef = useRef(savedVolume())
  const fadeRef = useRef(0)
  const fadeTo = (level: number) => {
    window.clearInterval(fadeRef.current)
    fadeRef.current = window.setInterval(() => {
      const v = videoRef.current
      const to = volumeRef.current * level
      if (!v || v.volume >= to) {
        if (v) v.volume = to
        window.clearInterval(fadeRef.current)
        return
      }
      // Hold the level while paused, so the rise is heard as a rise.
      if (!v.paused) v.volume = Math.min(to, v.volume + volumeRef.current / 30)
    }, 100)
  }
  useEffect(() => () => window.clearInterval(fadeRef.current), [])

  const leaveLesson = () => {
    lessonRef.current = null
    targetRef.current.hold = null
    setLesson(null)
    fadeTo(1)
  }

  const showStep = (p: number, i: number, waited = 0) => {
    const v = videoRef.current
    const at = partsRef.current[p]
    if (!v || !at) return
    targetRef.current.hold = null
    lessonRef.current = { part: p, step: i, phase: 'show', since: performance.now(), waited, good: 0 }
    setLesson({ step: i, phase: 'show', score: null })
    const from = i === 0 ? at.start : at.steps[i - 1].t
    v.currentTime = Math.max(0, Math.min(from, at.steps[i].t - MIN_CLIP_S))
    // One-second clips of song are just noise. Not muted: phones lose their
    // media controls for a silent page.
    window.clearInterval(fadeRef.current)
    v.volume = volumeRef.current * CLIP_LEVEL
    setRateAndApply(0.5)
    void v.play()
  }

  const [level, setLevel] = useState(0)
  const levelRef = useRef(0)
  const stage = growStage(level, duration)
  const stageLabel = stage.name ?? `${stage.start} to ${Math.round(stage.end)} s`

  const goToLevel = (n: number) => {
    const v = videoRef.current
    if (!v) return
    // Before the length is known there is nothing to clamp to, and a saved
    // level must not be lost to that.
    if (!v.duration) {
      v.addEventListener('loadedmetadata', () => goToLevel(n), { once: true })
      return
    }
    const last = growLevels(v.duration) - 1
    const to = Math.max(0, Math.min(last, n))
    levelRef.current = to
    setLevel(to)
    localStorage.setItem(growKey(nameRef.current), String(to))
    setRateAndApply(growRate(to))
    v.currentTime = growStage(to, v.duration).start
    playWithCount()
  }

  const startMode = (m: Mode, p?: number) => {
    const v = videoRef.current
    if (!v) return
    cancelCount()
    leaveLesson()
    if (m === 'full') {
      modeRef.current = m
      setMode(m)
      resetFraming()
      setZoomMode('off')
      setLoopA(null)
      setLoopB(null)
      setRateAndApply(1)
      return
    }
    if (m === 'grow') {
      modeRef.current = m
      setMode(m)
      setLoopA(null)
      setLoopB(null)
      if (zoomMode !== 'follow') {
        resetFraming()
        setZoomMode('follow')
      }
      goToLevel(p ?? (Number(localStorage.getItem(growKey(nameRef.current))) || 0))
      return
    }
    const all = partsRef.current.length ? partsRef.current : buildParts()
    if (!all.length) throw new Error('this video has no precomputed dancers yet')
    const n = Math.max(0, Math.min(all.length - 1, p ?? part))
    modeRef.current = m
    setMode(m)
    setPart(n)
    if (zoomMode !== 'follow') {
      resetFraming()
      setZoomMode('follow')
    }
    if (m === 'loop') {
      setLoopA(all[n].start)
      setLoopB(all[n].end)
      setRateAndApply(0.5)
      v.currentTime = all[n].start
      playWithCount()
    } else {
      setLoopA(null)
      setLoopB(null)
      showStep(n, 0)
    }
  }

  const skipStep = () => {
    const l = lessonRef.current
    if (l) advanceRef.current(l)
  }

  /** Next or previous: a move forward in a lesson, otherwise a whole part. */
  const jump = (by: 1 | -1) => {
    const v = videoRef.current
    if (!v) return
    if (by === 1 && lessonRef.current) {
      skipStep()
      return
    }
    if (mode === 'grow') {
      if (by === 1) ding()
      goToLevel(levelRef.current + by)
      return
    }
    if (mode !== 'full') {
      startMode(mode, part + by)
      return
    }
    const all = partsRef.current.length ? partsRef.current : buildParts()
    const starts = all.map((p) => p.start)
    const to =
      by === 1
        ? starts.find((t) => t > v.currentTime + 0.5)
        : starts.filter((t) => t < v.currentTime - 2).pop()
    v.currentTime = to ?? Math.max(0, Math.min(v.duration || 0, v.currentTime + by * 8))
  }

  /** The pose was hit (or skipped): next move, or a run-through of the part. */
  const advance = (l: Lesson) => {
    const v = videoRef.current
    const at = partsRef.current[l.part]
    if (!v || !at) return
    targetRef.current.hold = null
    if (l.phase === 'review') {
      if (l.part + 1 < partsRef.current.length) {
        setPart(l.part + 1)
        showStep(l.part + 1, 0)
      } else startMode('full')
      return
    }
    if (l.step + 1 < at.steps.length) {
      showStep(l.part, l.step + 1)
      return
    }
    lessonRef.current = { ...l, phase: 'review' }
    setLesson({ step: l.step, phase: 'review', score: null })
    v.currentTime = at.start
    setRateAndApply(0.75)
    fadeTo(1)
    playWithCount()
  }
  const advanceRef = useRef(advance)
  advanceRef.current = advance
  const showStepRef = useRef(showStep)
  showStepRef.current = showStep

  useEffect(() => {
    let raf = 0
    const tick = () => {
      raf = requestAnimationFrame(tick)
      const l = lessonRef.current
      const v = videoRef.current
      const at = l && partsRef.current[l.part]
      if (!l || !v || !at) return
      if (l.phase === 'review') {
        if (v.currentTime >= at.end) advanceRef.current(l)
        return
      }
      const step = at.steps[l.step]
      const now = performance.now()
      if (l.phase === 'show') {
        if (v.currentTime < step.t || v.seeking) return
        v.pause()
        v.currentTime = step.t
        l.phase = 'wait'
        l.since = now
        setLesson({ step: l.step, phase: 'wait', score: null })
        targetRef.current.hold = {
          step,
          aspect: v.videoWidth / v.videoHeight,
          onScore: (score, wrong, fix) => {
            const t = performance.now()
            // Being stuck on one move forever teaches nothing, so it eases off.
            const ease = Math.min(1, (l.waited + (t - l.since)) / 25000)
            const passed = score >= step.need - 14 * ease && wrong <= 1 + Math.round(2 * ease)
            l.good = passed ? l.good || t : 0
            // The hint changes slowly enough to be read and acted on.
            if (t - hintRef.current.at > 1200) hintRef.current = { at: t, text: fix }
            setLesson({ step: l.step, phase: 'wait', score, fix: hintRef.current.text })
            if (l.good && t - l.good > HOLD_MS && lessonRef.current === l) {
              ding()
              advanceRef.current(l)
            }
          },
        }
        return
      }
      // Show the move again if it is not coming.
      // With nobody in front of the camera it simply waits.
      const here = now - (targetRef.current.userSeenAt ?? 0) < 1500
      if (now - l.since > REPLAY_MS && !l.good && here) {
        showStepRef.current(l.part, l.step, l.waited + now - l.since)
      }
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [targetRef])

  // Lets the stylesheet give one tall dancer a tall panel.
  useEffect(() => {
    const root = document.documentElement
    if (mode === 'full') delete root.dataset.lesson
    else root.dataset.lesson = mode
    return () => {
      delete root.dataset.lesson
    }
  }, [mode])

  // Media keys, and phones through KDE Connect, reach the page this way.
  useEffect(() => {
    const ms = navigator.mediaSession
    if (!ms) return
    const send = (cmd: string, ...args: number[]) => void run(cmd, args).catch((e) => console.error(cmd, e))
    const actions: [MediaSessionAction, MediaSessionActionHandler][] = [
      ['play', () => send('play')],
      ['pause', () => send('pause')],
      ['previoustrack', () => send('prev')],
      ['nexttrack', () => send('next')],
      ['seekbackward', (d) => send('seekby', -(d.seekOffset ?? 5))],
      ['seekforward', (d) => send('seekby', d.seekOffset ?? 5)],
      ['seekto', (d) => d.seekTime != null && send('seek', d.seekTime)],
    ]
    for (const [a, h] of actions) ms.setActionHandler(a, h)
    return () => {
      for (const [a] of actions) ms.setActionHandler(a, null)
    }
  }, [])
  useEffect(() => {
    if (!navigator.mediaSession) return
    const name = (videoName ?? 'Dance').replace(/\.[^.]+$/, '')
    const artist =
      mode === 'full'
        ? 'Dance Trainer'
        : mode === 'grow'
          ? `Level ${level + 1} · ${stageLabel} · ${growRate(level)}×`
          : `Part ${part + 1}/${parts.length}${mode === 'steps' && lesson ? ` · move ${lesson.step + 1}` : ''}`
    navigator.mediaSession.metadata = new MediaMetadata({ title: name, artist })
  }, [videoName, mode, part, parts.length, lesson, level, stageLabel])

  // A different dancer or video means different moves.
  useEffect(() => {
    partsRef.current = []
    setParts([])
    setPart(0)
    lessonRef.current = null
    targetRef.current.hold = null
    setLesson(null)
    setMode('full')
    modeRef.current = 'full'
    pinnedRef.current = null
  }, [src, targetRef])

  const chooseRef = useRef(choose)
  chooseRef.current = choose

  // Reset per-video state when the source changes.
  useEffect(() => {
    selCenterRef.current = null
    lastTimeRef.current = -1
    lockRef.current = null
    missRef.current = 0
    lastPoseRef.current = null
    smootherRef.current.reset()
    zoomRef.current = [1, 0, 0]
    framedRef.current = null
    zoomTargetRef.current = null
    fitFrozenRef.current = false
    fitFramesRef.current = 0
    fitStartRef.current = 0
    if (stageInnerRef.current) stageInnerRef.current.style.transform = ''
    setLoopA(null)
    setLoopB(null)
    setPersonCount(0)
    setLocked(false)
    targetRef.current.feature = null
    targetRef.current.history = []
    targetRef.current.facing = null
  }, [src, targetRef])

  useEffect(() => {
    let raf = 0
    let hadPose = false
    let lastTry = 0
    const loop = () => {
      raf = requestAnimationFrame(loop)
      const v = videoRef.current
      const cv = canvasRef.current
      const fullLmk = fullLmkRef.current
      const cropLmk = cropLmkRef.current
      const dancers = bakedRef.current
      if (!v || !cv || v.readyState < 2 || v.videoWidth === 0) return
      if (!dancers && (!fullLmk || !cropLmk)) return
      // Ease the zoom every frame, not just on frames that run detection: 
      // otherwise it freezes mid-animation whenever the video is paused.
      applyZoom(lastPoseRef.current, v.videoWidth, v.videoHeight)
      const clicked = clickRef.current !== null
      // While paused with nothing detected yet, retry at a low rate; the
      // first frame of a never-played video can decode as empty for MediaPipe.
      const retry = !hadPose && performance.now() - lastTry > 250
      const settling = settleRef.current > 0
      if (v.currentTime === lastTimeRef.current && !clicked && !retry && !settling) return
      if (settling) settleRef.current--
      lastTimeRef.current = v.currentTime
      lastTry = performance.now()
      // Timestamps must strictly increase per landmarker.
      const stamp = () => ++tsRef.current

      const vw = v.videoWidth
      const vh = v.videoHeight
      const click = clickRef.current
      clickRef.current = null

      // Route the frame through a 2D canvas: WebGL uploads straight from a
      // paused/seeked <video> can come up empty, while drawImage never does.
      const off = (offscreenRef.current ??= document.createElement('canvas'))
      const drawFrame = (box: CropBox | null) => {
        const w = box ? CROP_PX : vw
        const h = box ? CROP_PX : vh
        if (off.width !== w || off.height !== h) {
          off.width = w
          off.height = h
        }
        const c = off.getContext('2d')!
        if (box) c.drawImage(v, box.x, box.y, box.size, box.size, 0, 0, w, h)
        else c.drawImage(v, 0, 0, w, h)
        return off
      }

      if (cv.width !== vw || cv.height !== vh) {
        cv.width = vw
        cv.height = vh
      }
      const ctx = cv.getContext('2d')!
      ctx.clearRect(0, 0, vw, vh)

      // A click always re-picks. Prefer a pose the full-frame pass can see;
      // otherwise lock a default box on the click and let the crop pass find
      // the dancer there; that is the only way to follow someone the
      // whole-frame detector never reports.
      if (click && !dancers && fullLmk) {
        missRef.current = 0
        const full = fullLmk.detectForVideo(drawFrame(null), stamp()).landmarks
        const idx = pickPose(full, null, click)
        // Only trust the whole-frame pose if the click actually landed on it.
        // Otherwise the click is on a dancer the detector never reported, and
        // snapping to the one it did see would follow the wrong person.
        const onPose = idx >= 0 && poseHit(full[idx], click[0], click[1])
        lockRef.current =
          (onPose ? cropAround(full[idx], vw, vh) : null) ??
          cropAtPoint(click[0], click[1], vw, vh)
        // Give the crop tracker a few frames to converge on the new framing.
        settleRef.current = 8
        // Different dancer, so anything we learned about them is stale.
        smootherRef.current.reset()
        framedRef.current = null
        zoomTargetRef.current = null
        fitFrozenRef.current = false
        fitFramesRef.current = 0
        fitStartRef.current = 0
      }

      let selected: NormalizedLandmark[] | null = null
      let selectedWorld: Landmark3[] | null = null
      let others: NormalizedLandmark[][] = []

      // An analysed dance needs no inference here at all; the reference never
      // changes, so it was worked out once and is simply read back.
      const stored = trackRef.current && !dancers ? sampleTrack(trackRef.current, v.currentTime) : null
      if (stored) {
        selected = stored.landmarks as NormalizedLandmark[]
        selectedWorld = stored.world
      }

      if (dancers) {
        const here = dancers
          .map((d) => ({ id: d.id, frame: sampleDancer(d, v.currentTime) }))
          .filter((d) => d.frame !== null)
          .map((d) => ({ id: d.id, frame: d.frame!, lm: d.frame!.landmarks as NormalizedLandmark[] }))
        if (click) {
          const idx = pickPose(here.map((d) => d.lm), null, click)
          if (idx >= 0) chooseRef.current(here[idx].id, v.currentTime)
        }
        const id = pickAt(picksRef.current, v.currentTime) ?? defaultDancer(dancers)
        const mine = here.find((d) => d.id === id)
        if (mine) {
          selected = mine.lm
          selectedWorld = Number.isNaN(mine.frame.world[0].x) ? null : mine.frame.world
        }
        others = here.filter((d) => d !== mine).map((d) => d.lm)
        setPersonCount(here.length)
      }

      if (!dancers && cropLmk && !stored && lockRef.current) {
        const box = lockRef.current
        const res = cropLmk.detectForVideo(drawFrame(box), stamp())
        const local = res.landmarks[0]
        if (local) {
          selected = unproject(local, box, vw, vh)
          // World landmarks are hip-centred metres, so a crop does not distort
          // them and they need no unprojection.
          selectedWorld = res.worldLandmarks[0] ?? null
          missRef.current = 0
          // Ease the box toward the dancer so it follows without jitter.
          const next = cropAround(selected, vw, vh)
          if (next) lockRef.current = clampCrop(lerpCrop(box, next, 0.25), vw, vh)
        } else if (++missRef.current > 20) {
          // Lost them for good: fall back to whole-frame tracking.
          lockRef.current = null
        } else {
          // Widen the search a little in case they danced out of the box.
          lockRef.current = clampCrop({ ...box, size: box.size * 1.06 }, vw, vh)
        }
      }

      if (!dancers && fullLmk && !stored && !lockRef.current) {
        const res = fullLmk.detectForVideo(drawFrame(null), stamp())
        const poses = res.landmarks
        const idx = pickPose(poses, selCenterRef.current, null)
        selected = idx >= 0 ? poses[idx] : null
        selectedWorld = idx >= 0 ? res.worldLandmarks[idx] ?? null : null
        others = poses.filter((_, i) => i !== idx)
        setPersonCount(poses.length)
      }

      hadPose = selected !== null
      for (const p of modeRef.current === 'full' ? others : []) {
        drawSkeleton(ctx, p, vw, vh, { color: 'rgba(255,255,255,0.3)', lineWidth: 3, glow: false })
      }
      if (selected) {
        // The reference jitters for the same reason the webcam does, and its
        // noise feeds straight into the target angles.
        if (!stored && !dancers) selected = smootherRef.current.filter(selected, performance.now() / 1000)
        selCenterRef.current = poseCenter(selected) ?? selCenterRef.current
        const cameraOn = targetRef.current.userSeenAt !== undefined
        if (modeRef.current === 'grow' && cameraOn) {
          // Your mistakes, painted on their body. Only the mistakes: anything
          // more hides the pose. Nothing at all while getting into place.
          const mine = targetRef.current.mine
          const fresh = mine && !v.paused && performance.now() - mine.at < 700
          const levels = fresh ? mine.levels : {}
          const clear = 'rgba(0,0,0,0)'
          const wrong = levelConnectionColors(levels, { ...LEVEL_COLORS, ok: clear, na: clear })
          const torso = Math.hypot(
            ((selected[11].x + selected[12].x - selected[23].x - selected[24].x) / 2) * vw,
            ((selected[11].y + selected[12].y - selected[23].y - selected[24].y) / 2) * vh,
          )
          ctx.save()
          ctx.lineCap = 'round'
          ctx.globalAlpha = 0.5
          ctx.lineWidth = Math.max(8, torso * 0.17)
          for (const [bone, color] of wrong) {
            if (color === clear) continue
            const [a, b] = bone.split('-').map((k) => selected![Number(k)])
            ctx.strokeStyle = color
            ctx.beginPath()
            ctx.moveTo(a.x * vw, a.y * vh)
            ctx.lineTo(b.x * vw, b.y * vh)
            ctx.stroke()
          }
          if (levels[HEAD] === 'bad') {
            const [le, re] = [selected[7], selected[8]]
            ctx.globalAlpha = 0.9
            ctx.lineWidth = Math.max(3, torso * 0.035)
            ctx.strokeStyle = LEVEL_COLORS.bad
            ctx.beginPath()
            ctx.arc(((le.x + re.x) / 2) * vw, ((le.y + re.y) / 2) * vh, torso * 0.36, 0, Math.PI * 2)
            ctx.stroke()
          }
          ctx.restore()
        } else {
          drawSkeleton(ctx, selected, vw, vh, {
            // Zoomed in, thick lines would hide the very pose being copied.
            lineWidth: modeRef.current === 'full' ? 7 : 3,
            sideColors: SIDE_COLORS,
            dimmed: dimmedSegments(focusRef.current),
          })
        }
        const feature = selectedWorld ? computeAngles(selectedWorld) : null
        const target = targetRef.current
        target.feature = feature
        target.time = v.currentTime
        target.sectionId = activeSection(sectionsRef.current, v.currentTime)?.id ?? null
        // Side-on frames report nothing; hold the last confident reading.
        target.facing = facing(selected) ?? target.facing

        // A seek or a loop makes earlier frames meaningless as "what they were
        // copying a moment ago", so the window restarts.
        const hist = target.history
        const last = hist[hist.length - 1]
        if (last && (v.currentTime < last.t || v.currentTime > last.t + LAG_WINDOW_S)) hist.length = 0
        if (feature) hist.push({ t: v.currentTime, feature })
        while (hist.length > 1 && hist[0].t < v.currentTime - LAG_WINDOW_S) hist.shift()
      } else {
        targetRef.current.feature = null
      }

      // Fingers: search a small box anchored on each wrist rather than the
      // whole frame. One landmarker per hand, since a VIDEO-mode tracker fed
      // two different crops would mix the two hands' state.
      if (handsOnRef.current && selected) {
        let found = 0
        for (const side of ['left', 'right'] as const) {
          const lmk = handLmkRef.current[side]
          if (!lmk) continue
          const box = cropForHand(selected, side, vw, vh)
          if (!box) continue
          const res = lmk.detectForVideo(drawFrame(box), stamp())
          const hand = res.landmarks[0]
          if (!hand) continue
          found++
          const pts = unproject(hand, box, vw, vh)
          drawHand(ctx, pts, vw, vh, SIDE_COLORS[side], Math.max(2, vh / 200))
        }
        setHandCount(found)
      } else if (handsOnRef.current) {
        setHandCount(0)
      }

      const box = lockRef.current
      if (box) {
        ctx.save()
        ctx.strokeStyle = 'rgba(67,232,255,0.5)'
        ctx.lineWidth = 2
        ctx.setLineDash([10, 8])
        ctx.strokeRect(box.x, box.y, box.size, box.size)
        ctx.restore()
      }
      setLocked(box !== null)
      lastPoseRef.current = selected
    }

    /**
     * Scale the stage so the dancer fills it. Written straight to the DOM
     * rather than through state; this runs every frame and re-rendering React
     * that often would be wasteful.
     */
    const applyZoom = (pose: NormalizedLandmark[] | null, vw: number, vh: number) => {
      const stage = stageRef.current
      const inner = stageInnerRef.current
      if (!stage || !inner) return
      const W = stage.clientWidth
      const H = stage.clientHeight
      if (!W || !H) return

      const mode = zoomModeRef.current
      if (mode === 'off') {
        framedRef.current = null
        fitFrozenRef.current = false
        fitFramesRef.current = 0
        fitStartRef.current = 0
      } else if (pose) {
        const bb = poseBBox(pose)
        if (bb.x1 > bb.x0 && bb.y1 > bb.y0) {
          // Accumulate in unmirrored video space, so flipping the mirror does
          // not throw away what we have learned about where the dancer moves.
          if (mode === 'fit') {
            // Fit watches for a moment, commits to a framing, and then holds it;
            //  a shot that keeps creeping as the union grows is exactly the
            // jitter this mode exists to avoid. After freezing it only moves if
            // the dancer would otherwise leave the visible area.
            const cur = framedRef.current
            if (!fitFrozenRef.current) {
              // One bad frame must not widen the shot, so reject a box that
              // suddenly balloons.
              if (!cur) framedRef.current = bb
              else if (boxArea(bb) <= boxArea(cur) * 3) framedRef.current = unionBox(cur, bb)
              fitFramesRef.current++
              fitStartRef.current ||= performance.now()
              if (
                fitFramesRef.current >= FIT_WARMUP_MIN_FRAMES &&
                performance.now() - fitStartRef.current >= FIT_WARMUP_MS &&
                framedRef.current
              ) {
                // Commit, with headroom so ordinary movement never nudges it.
                framedRef.current = expandBox(framedRef.current, 0.08)
                fitFrozenRef.current = true
              }
            } else if (cur && !containsBox(expandBox(cur, FIT_PAD * 0.7), bb)) {
              // About to be clipped: re-frame once, then freeze again.
              framedRef.current = expandBox(unionBox(cur, bb), 0.08)
            }
          } else {
            // Follow: track the dancer, but off a heavily smoothed box so the
            // shot does not breathe every time an arm extends.
            const cur = framedRef.current
            framedRef.current = cur ? lerpBox(cur, bb, 0.05) : bb
          }
        }
      }
      // A pose that blinks out for a frame must not snap the view back: keep
      // the last framing until the mode changes or the video does.

      let target: [number, number, number] = zoomTargetRef.current ?? [1, 0, 0]
      const framed = framedRef.current
      if (mode === 'off') {
        target = [1, 0, 0]
        zoomTargetRef.current = null
      } else if (framed) {
        // object-fit: contain letterboxes the frame inside the stage.
        const fit = Math.min(W / vw, H / vh)
        const drawnW = vw * fit
        const drawnH = vh * fit
        const offX = (W - drawnW) / 2
        const offY = (H - drawnH) / 2

        // Mirroring flips which side of the stage the dancer is on.
        const [nx0, nx1] = mirrorRef.current
          ? [1 - framed.x1, 1 - framed.x0]
          : [framed.x0, framed.x1]
        // Fit already spans the whole routine, so it needs less slack than
        // Follow, which has to leave room for the next limb to extend.
        const pad = mode === 'fit' ? FIT_PAD : 0.2
        const bw = (nx1 - nx0) * drawnW * (1 + pad * 2)
        const bh = (framed.y1 - framed.y0) * drawnH * (1 + pad * 2)
        const s = Math.min(modeRef.current === 'full' ? MAX_ZOOM : MAX_ZOOM_LESSON, Math.max(1, Math.min(W / bw, H / bh)))

        const pdx = offX + ((nx0 + nx1) / 2) * drawnW
        const pdy = offY + ((framed.y0 + framed.y1) / 2) * drawnH
        let tx = -s * (pdx - W / 2)
        let ty = -s * (pdy - H / 2)

        // Keep the frame covering the stage so we never pan into the void.
        const clamp = (t: number, off: number, drawn: number, size: number) => {
          const lo = size - (size / 2 + s * (off + drawn - size / 2))
          const hi = -(size / 2 + s * (off - size / 2))
          return lo > hi ? (lo + hi) / 2 : Math.min(hi, Math.max(lo, t))
        }
        tx = clamp(tx, offX, drawnW, W)
        ty = clamp(ty, offY, drawnH, H)

        // Deadband: ignore changes too small to be worth moving the shot for.
        // Without this the view creeps continuously and reads as jitter.
        const prev = zoomTargetRef.current
        if (
          !prev ||
          Math.abs(s - prev[0]) > prev[0] * 0.05 ||
          Math.abs(tx - prev[1]) > 8 ||
          Math.abs(ty - prev[2]) > 8
        ) {
          zoomTargetRef.current = [s, tx, ty]
        }
        target = zoomTargetRef.current!
      }

      const cur = zoomRef.current
      const ease = 0.1
      const next: [number, number, number] = [
        cur[0] + (target[0] - cur[0]) * ease,
        cur[1] + (target[1] - cur[1]) * ease,
        cur[2] + (target[2] - cur[2]) * ease,
      ]
      zoomRef.current = next
      inner.style.transform =
        next[0] > 1.001 || Math.abs(next[1]) > 0.5 || Math.abs(next[2]) > 0.5
          ? `translate(${next[1].toFixed(2)}px, ${next[2].toFixed(2)}px) scale(${next[0].toFixed(4)})`
          : ''
    }

    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
  }, [targetRef])

  const onCanvasClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const cv = e.currentTarget
    if (!cv.width || !cv.height) return
    // offsetX/Y are in the canvas's own space, so the mirror, the zoom and a
    // turned page are already accounted for.
    const rect = { width: cv.clientWidth, height: cv.clientHeight }
    const { offsetX, offsetY } = e.nativeEvent
    // The canvas is letterboxed inside its box by object-fit: contain, so undo
    // the bars before normalizing or every click lands off the dancer.
    const scale = Math.min(rect.width / cv.width, rect.height / cv.height)
    const drawnW = cv.width * scale
    const drawnH = cv.height * scale
    const px = offsetX - (rect.width - drawnW) / 2
    const py = offsetY - (rect.height - drawnH) / 2
    if (px < 0 || py < 0 || px > drawnW || py > drawnH) return
    clickRef.current = [px / drawnW, py / drawnH]
  }

  const onTimeUpdate = () => {
    const v = videoRef.current
    if (!v) return
    setCurrentTime(v.currentTime)
    if (loopA !== null && loopB !== null && v.currentTime > loopB) {
      v.currentTime = loopA
    }
  }

  const togglePlay = () => {
    const v = videoRef.current
    if (!v) return
    const going = !v.paused || restingRef.current || countIn !== null
    cancelCount()
    if (going) v.pause()
    else void v.play()
  }

  const cancelCount = () => {
    window.clearInterval(countTimerRef.current)
    window.clearTimeout(restTimerRef.current)
    restingRef.current = false
    setCountIn(null)
  }

  /** 5, 6, 7, 8, then go: time to get back into place. */
  const playWithCount = () => {
    cancelCount()
    videoRef.current?.pause()
    let beat = 5
    setCountIn(beat)
    countTimerRef.current = window.setInterval(() => {
      if (++beat <= 8) {
        setCountIn(beat)
        return
      }
      cancelCount()
      void videoRef.current?.play()
    }, COUNT_MS)
  }

  useEffect(() => () => window.clearInterval(countTimerRef.current), [])

  const restTimerRef = useRef(0)
  const restingRef = useRef(false)
  const [away, setAway] = useState(false)
  const awayRef = useRef(false)
  const playWithCountRef = useRef(playWithCount)
  playWithCountRef.current = playWithCount

  // Laps of the growing loop.
  useEffect(() => {
    if (mode !== 'grow') return
    const timer = window.setInterval(() => {
      const v = videoRef.current
      if (!v || v.seeking || restingRef.current) return
      if (v.currentTime < growStage(levelRef.current, v.duration).end - 0.03 && !v.ended) return
      const wasPlaying = !v.paused || v.ended
      v.pause()
      v.currentTime = growStage(levelRef.current, v.duration).start
      if (!wasPlaying) return
      restingRef.current = true
      restTimerRef.current = window.setTimeout(() => {
        restingRef.current = false
        void videoRef.current?.play()
      }, REST_MS)
    }, 50)
    return () => {
      window.clearInterval(timer)
      window.clearTimeout(restTimerRef.current)
      restingRef.current = false
    }
  }, [mode])

  // Nobody there: stop, and count back in when they return.
  useEffect(() => {
    let idleAt = performance.now()
    let backSince = 0
    const show = (on: boolean) => {
      awayRef.current = on
      setAway(on)
    }
    const timer = window.setInterval(() => {
      const v = videoRef.current
      const seen = targetRef.current.userSeenAt
      const now = performance.now()
      if (!v || seen === undefined) {
        // Camera off: there is no telling, so leave playback alone.
        if (awayRef.current) show(false)
        idleAt = now
        return
      }
      const going = !v.paused || restingRef.current
      if (awayRef.current) {
        if (going) {
          show(false)
          idleAt = now
          return
        }
        backSince = now - seen < 700 ? backSince || now : 0
        if (backSince && now - backSince > 1500) {
          show(false)
          idleAt = now
          playWithCountRef.current()
        }
        return
      }
      if (!going) {
        idleAt = now
        return
      }
      if (now - Math.max(seen, idleAt) < AWAY_MS) return
      window.clearTimeout(restTimerRef.current)
      restingRef.current = false
      v.pause()
      backSince = 0
      show(true)
    }, 250)
    return () => window.clearInterval(timer)
  }, [targetRef])

  // Re-registered every render, so the handlers always see current state.
  useEffect(() => {
    const v = videoRef.current
    if (!v) return
    const num = (x: unknown, name: string) => {
      if (typeof x !== 'number' || !Number.isFinite(x)) throw new Error(`${name} must be a number`)
      return x
    }
    return registerControls({
      play: () => {
        cancelCount()
        if (lessonRef.current?.phase === 'wait') return showStep(lessonRef.current.part, lessonRef.current.step)
        return v.play()
      },
      playcount: () => playWithCount(),
      togglecount: () => {
        const l = lessonRef.current
        if (l?.phase === 'wait') showStep(l.part, l.step)
        else if (countIn !== null || !v.paused || restingRef.current) {
          cancelCount()
          v.pause()
        } else if (l) void v.play()
        else playWithCount()
      },
      restart: () => {
        const l = lessonRef.current
        if (l) return showStep(l.part, 0)
        v.currentTime = mode === 'grow' ? growStage(levelRef.current, v.duration).start : (loopA ?? 0)
        playWithCount()
      },
      next: () => jump(1),
      prev: () => jump(-1),
      pause: () => {
        cancelCount()
        awayRef.current = false
        setAway(false)
        v.pause()
      },
      toggle: () => togglePlay(),
      seek: (t) => {
        const to = Math.max(0, Math.min(v.duration || 0, num(t, 'time')))
        // Practising parts, a seek means "take me to the part around there".
        const p = mode === 'full' || mode === 'grow' ? -1 : partsRef.current.findIndex((x) => to < x.end)
        if (p >= 0) startMode(mode, p)
        else v.currentTime = to
      },
      seekby: (d) => {
        v.currentTime = Math.max(0, Math.min(v.duration || 0, v.currentTime + num(d, 'seconds')))
      },
      back: () => {
        const l = lessonRef.current
        if (mode === 'grow') jump(-1)
        else if (l) showStep(l.part, l.phase === 'review' ? l.step : Math.max(0, l.step - 1))
        else v.currentTime = loopA ?? Math.max(0, v.currentTime - 8)
      },
      rate: (r) => setRateAndApply(Math.max(0.25, Math.min(1, num(r, 'rate')))),
      togglespeed: () => setRateAndApply(rate === 1 ? 0.5 : 1),
      // With a file name, sets it for a video that is not open.
      mirror: (on, name) => {
        const to = typeof on === 'boolean' ? on : !mirror
        if (typeof name === 'string' && name !== videoName) localStorage.setItem(mirrorKey(name), String(to))
        else setMirror(to)
      },
      mode: (m, p) => {
        if (!['full', 'loop', 'steps', 'grow'].includes(m as string)) throw new Error('grow, steps, loop or full')
        startMode(m as Mode, typeof p === 'number' ? p - 1 : undefined)
      },
      part: (p) => startMode(mode === 'full' ? 'steps' : mode, num(p, 'part') - 1),
      skip: () => skipStep(),
      volume: (x) => {
        volumeRef.current = Math.max(0, Math.min(1, num(x, 'volume') / 100))
        localStorage.setItem('dance-volume', String(volumeRef.current))
        fadeTo(lessonRef.current && lessonRef.current.phase !== 'review' ? CLIP_LEVEL : 1)
      },
      loop: (a, b) => {
        if (a === 'off' || a === undefined) {
          setLoopA(null)
          setLoopB(null)
          return
        }
        const from = num(a, 'start')
        const to = num(b, 'end')
        if (to <= from) throw new Error('end must be after start')
        setLoopA(from)
        setLoopB(to)
        v.currentTime = from
      },
      zoom: (m) => {
        if (!['off', 'fit', 'follow'].includes(m as string)) throw new Error('off, fit or follow')
        resetFraming()
        setZoomMode(m as ZoomMode)
      },
      dancer: (id) => {
        if (!baked?.some((d) => d.id === id)) throw new Error('no such dancer; try "dancers"')
        choose(id as number, v.currentTime)
      },
      dancers: () =>
        (baked ?? [])
          .filter((d) => sampleDancer(d, v.currentTime))
          .map((d) => {
            const p = sampleDancer(d, v.currentTime)!.landmarks[0]
            return { id: d.id, x: +(mirror ? 1 - p.x : p.x).toFixed(2), from: d.start, to: d.end }
          }),
    })
  })
  useEffect(() =>
    registerState('video', () => ({
      name: videoName ?? null,
      playing: !(videoRef.current?.paused ?? true) || restingRef.current,
      away,
      level: mode === 'grow' ? { level: level + 1, of: growLevels(duration), from: stage.start, until: stage.end, name: stage.name, speed: growRate(level) } : null,
      time: videoRef.current?.currentTime ?? 0,
      duration,
      rate,
      volume: Math.round((videoRef.current?.volume ?? 0) * 100),
      setVolume: Math.round(volumeRef.current * 100),
      mirror,
      mode,
      part: mode === 'full' || mode === 'grow' ? null : part + 1,
      parts: parts.map((p) => ({ from: +p.start.toFixed(1), to: +p.end.toFixed(1), moves: p.steps.length })),
      lesson,
      loop: loopA === null ? null : [loopA, loopB],
      zoom: zoomMode,
      precomputed: baked?.length ?? 0,
      dancer: baked ? pickAt(picksRef.current, videoRef.current?.currentTime ?? 0) : null,
      following: targetRef.current.feature !== null,
    })),
  )

  const setRateAndApply = (r: number) => {
    setRate(r)
    if (videoRef.current) videoRef.current.playbackRate = r
  }

  /**
   * Marks the phrase that just finished.
   *
   * Marking eight sections should not mean dragging the scrubber sixteen
   * times, so each new phrase starts where the last one ended: play, click at
   * the end of each phrase, done. An explicit A-B still wins when it is set.
   */
  const lastEnd = sections.length ? Math.max(...sections.map((s) => s.end)) : 0
  const sectionStart = loopA ?? lastEnd
  const sectionEnd = loopB ?? currentTime
  const canAddSection = sectionEnd - sectionStart >= 0.5

  const addSection = () => {
    if (!canAddSection) return
    onSectionsChange([
      ...sections,
      {
        id: newSectionId(),
        name: `Section ${sections.length + 1}`,
        start: sectionStart,
        end: sectionEnd,
      },
    ])
    // Chain straight into marking the next phrase.
    setLoopA(null)
    setLoopB(null)
  }

  const playSection = (section: Section) => {
    const v = videoRef.current
    if (!v) return
    setLoopA(section.start)
    setLoopB(section.end)
    v.currentTime = section.start
    void v.play()
  }

  return (
    <section className="panel">
      <div className="panel-head">
        <h2>{T('Reference')}</h2>
        <span className="hint">
          {modelState === 'loading' && T('Loading pose model…')}
          {modelState === 'error' && T('Model failed to load; try reloading')}
          {modelState === 'ready' && locked && T('Following one dancer · click another to switch')}
          {modelState === 'ready' && !locked && personCount > 1 && T('Multiple dancers · click the one to follow')}
          {modelState === 'ready' && !locked && personCount <= 1 && T('Click a dancer to lock on')}
        </span>
      </div>

        {mode === 'grow' && (
          <div className="level">
            <div className="level-head">
              {/* The page header, with its own way back, is hidden in lessons. */}
              <button className="btn" onClick={() => void run('songs')}>
                <Icon name="left" /> Songs
              </button>
              <b>
                Level {level + 1}
                <small> / {growLevels(duration)}</small>
              </b>
              <span>
                {stageLabel} · {growRate(level) === 1 ? '⚡ full speed' : '🐢 slow'}
              </span>
            </div>
            <div className="level-bar" aria-hidden="true">
              {Array.from({ length: Math.max(1, Math.ceil(duration / GROW_S - 0.1)) }, (_, i) => {
                const at = Math.floor(level / 2)
                const inside = i * GROW_S >= stage.start && i * GROW_S < stage.end - 0.3
                const fill = stage.name || i < at ? 'done' : i === at && level % 2 ? 'half' : ''
                return <i key={i} className={`${fill} ${inside ? (stage.name ? 'inside' : 'inside wide') : ''}`} />
              })}
            </div>
            <small>
              {targetRef.current.userSeenAt !== undefined && performance.now() - targetRef.current.userSeenAt > 2500
                ? '📷 I can’t see you'
                : '👍 got it \u00a0 ✌️ go back' + (playing ? '' : ' \u00a0 ✋ play')}
            </small>
            <small className="keys">space play · <Icon name="left" /> <Icon name="right" /> level · <Icon name="up" /> <Icon name="down" /> volume · R restart · S speed · Esc songs</small>
          </div>
        )}
      <div className={`stage ${mirror ? 'mirrored' : ''}`} ref={stageRef}>
        <div className="stage-inner" ref={stageInnerRef}>
        <video
          ref={videoRef}
          src={src}
          playsInline
          style={{ opacity: ghost ? 0.16 : 1 }}
          onLoadedMetadata={(e) => {
            setDuration(Number.isFinite(e.currentTarget.duration) ? e.currentTarget.duration : 0)
            e.currentTarget.playbackRate = rate
            e.currentTarget.volume = volumeRef.current
          }}
          onDurationChange={(e) => {
            setDuration(Number.isFinite(e.currentTarget.duration) ? e.currentTarget.duration : 0)
          }}
          onLoadedData={() => {
            // Force one re-detect once the first frame is actually paintable.
            lastTimeRef.current = -1
          }}
          onTimeUpdate={onTimeUpdate}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
        />
        <canvas ref={canvasRef} onClick={onCanvasClick} />
        </div>
        {lesson && parts[part] && (
          <div className={`lesson ${lesson.phase}`}>
            <b>
              {lesson.phase === 'show' && 'Watch'}
              {lesson.phase === 'wait' && 'Your turn'}
              {lesson.phase === 'review' && 'Now all together!'}
            </b>
            <span>
              Part {part + 1}/{parts.length}
              {lesson.phase !== 'review' && ` · move ${lesson.step + 1}/${parts[part].steps.length}`}
              {lesson.phase === 'wait' && lesson.score !== null && ` · ${lesson.score}%`}
            </span>
            {lesson.phase === 'wait' && lesson.fix && <em>Fix your {lesson.fix}</em>}
          </div>
        )}
        {away && <div className="away">Paused. Step back in to keep going</div>}
        {countIn !== null && <div className="count-in">{countIn}</div>}
      </div>

      <div className="transport">
        <button className="btn play" onClick={togglePlay}>
          <Icon name={playing ? 'pause' : 'play'} />
        </button>
        <span className="time">{fmt(currentTime)}</span>
        <input
          className="seek"
          type="range"
          min={0}
          max={duration || 0}
          step={0.01}
          value={currentTime}
          onChange={(e) => {
            const v = videoRef.current
            if (v) v.currentTime = Number(e.target.value)
          }}
        />
        <span className="time">{fmt(duration)}</span>
      </div>

      {baked && (
        <div className="controls">
          <div className="ctrl-group">
            {(
              [
                ['grow', 'Build up', 'Short loops that move along the song: slow, then full speed, then 3 new seconds. Ends with each half and the whole dance'],
                ['steps', 'Step by step', 'Shows one move, then waits until you do it'],
                ['loop', 'Loop part', 'Repeats one part at half speed'],
                ['full', 'Full song', 'Plays straight through'],
              ] as const
            ).map(([m, label, tip]) => (
              <button key={m} className={`btn ${mode === m ? 'active' : ''}`} title={tip} onClick={() => startMode(m)}>
                {label}
              </button>
            ))}
          </div>
          {(mode === 'loop' || mode === 'steps') && (
            <button className="btn" onClick={() => void run('songs')}>
              <Icon name="left" /> Songs
            </button>
          )}
          {mode === 'grow' && (
            <div className="ctrl-group">
              <button className="btn" disabled={level === 0} onClick={() => jump(-1)}>
                <Icon name="left" />
              </button>
              <span className="ctrl-label">Level {level + 1}</span>
              <button className="btn primary" onClick={() => jump(1)}>
                Got it <Icon name="right" />
              </button>
            </div>
          )}
          {baked.some((d) => d.name) && (
            <div className="ctrl-group">
              <span className="ctrl-label">Follow</span>
              {baked.map((d) => (
                <button
                  key={d.id}
                  className={`btn ${pickAt(picksRef.current, currentTime) === d.id ? 'active' : ''}`}
                  onClick={() => choose(d.id, currentTime)}
                >
                  {d.name}
                </button>
              ))}
            </div>
          )}
          {mode !== 'full' && mode !== 'grow' && parts.length > 0 && (
            <div className="ctrl-group">
              <button className="btn" disabled={part === 0} onClick={() => startMode(mode, part - 1)}>
                <Icon name="left" />
              </button>
              <span className="ctrl-label">
                Part {part + 1}/{parts.length}
              </span>
              <button className="btn" disabled={part >= parts.length - 1} onClick={() => startMode(mode, part + 1)}>
                <Icon name="right" />
              </button>
              {mode === 'steps' && (
                <button className="btn subtle" onClick={skipStep}>
                  Skip move
                </button>
              )}
            </div>
          )}
        </div>
      )}

      <div className="controls">
        <div className="ctrl-group">
          <span className="ctrl-label">{T('Speed')}</span>
          {RATES.map((r) => (
            <button key={r} className={`btn ${rate === r ? 'active' : ''}`} onClick={() => setRateAndApply(r)}>
              {r}×
            </button>
          ))}
        </div>

        <div className="ctrl-group">
          <button className={`btn ${mirror ? 'active' : ''}`} onClick={() => setMirror(!mirror)}>
            {T('Mirror')}
          </button>
          <button
            className="btn"
            onClick={addSection}
            disabled={!canAddSection}
            title={
              canAddSection
                ? `${T('Mark a phrase ending here')} (${fmt(sectionStart)} to ${fmt(sectionEnd)})`
                : T('Play past the end of a phrase, then mark it')
            }
          >
            {T('Mark to here')}
          </button>
          {locked && (
            <button
              className="btn active"
              onClick={() => {
                lockRef.current = null
                missRef.current = 0
                settleRef.current = 8
                resetFraming()
                setLocked(false)
              }}
              title={T('Go back to following whoever dominates the frame')}
            >
              {T('Unlock')}
            </button>
          )}
          {onAnalyse && !baked && (
            <button
              className={`btn subtle ${track ? 'active' : ''}`}
              onClick={onAnalyse}
              disabled={analysing != null}
              title={T('Work out the reference skeleton once, so playback costs nothing')}
            >
              {analysing != null
                ? `${T('Analysing')} ${Math.round(analysing * 100)}%`
                : track
                  ? T('Analysed')
                  : T('Analyse')}
            </button>
          )}
          <button
            className={`btn subtle ${more ? 'active' : ''}`}
            onClick={() => setMore(!more)}
            title={T('Outline, fingers, zoom and A-B loop')}
          >
            {more ? T('Fewer options') : T('More options')}
          </button>
        </div>
      </div>

      {/* Everything below is occasionally useful and permanently in the way, so
          it stays folded until asked for. */}
      {more && (
      <div className="controls controls-more">
        <div className="ctrl-group">
          <button className={`btn ${ghost ? 'active' : ''}`} onClick={() => setGhost(!ghost)}>
            {T('Outline only')}
          </button>
          <button
            className={`btn ${handsOn ? 'active' : ''}`}
            onClick={() => void toggleHands()}
            disabled={handsLoading}
            title={T('Track finger positions: costs an extra model pass per frame')}
          >
            {T(handsLoading ? 'Loading…' : 'Fingers')}
          </button>
        </div>

        <div className="ctrl-group">
          <span className="ctrl-label">{T('Zoom')}</span>
          {(
            [
              ['off', T('Off'), T('Show the whole frame')],
              ['fit', T('Fit'), T('Settle on a framing, then hold it; the shot stops moving')],
              ['follow', T('Follow'), T('Keep the dancer centred as they move around')],
            ] as const
          ).map(([mode, label, tip]) => (
            <button
              key={mode}
              className={`btn ${zoomMode === mode ? 'active' : ''}`}
              onClick={() => {
                resetFraming()
                setZoomMode(mode)
              }}
              title={tip}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="ctrl-group">
          <span className="ctrl-label">{T('Loop')}</span>
          <button
            className={`btn ${loopA !== null ? 'active' : ''}`}
            onClick={() => setLoopA(videoRef.current?.currentTime ?? 0)}
          >
            A{loopA !== null ? ` ${fmt(loopA)}` : ''}
          </button>
          <button
            className={`btn ${loopB !== null ? 'active' : ''}`}
            onClick={() => {
              const t = videoRef.current?.currentTime ?? 0
              setLoopB(loopA !== null && t <= loopA ? null : t)
            }}
          >
            B{loopB !== null ? ` ${fmt(loopB)}` : ''}
          </button>
          {(loopA !== null || loopB !== null) && (
            <button
              className="btn"
              onClick={() => {
                setLoopA(null)
                setLoopB(null)
              }}
            >
              Clear
            </button>
          )}
        </div>

        {handsOn && (
          <div className="ctrl-group">
            <span className="hint">
              {handCount > 0
                ? `${handCount} hand${handCount > 1 ? 's' : ''} tracked`
                : T('No hands found; try zooming in or locking on a dancer')}
            </span>
          </div>
        )}
      </div>
      )}

      <SectionList
        sections={sections}
        stats={sectionStats}
        activeId={activeSection(sections, currentTime)?.id ?? null}
        onPlay={playSection}
        onRemove={(s) => onSectionsChange(sections.filter((x) => x.id !== s.id))}
        onRename={(s, name) =>
          onSectionsChange(sections.map((x) => (x.id === s.id ? { ...x, name } : x)))
        }
      />
    </section>
  )
}

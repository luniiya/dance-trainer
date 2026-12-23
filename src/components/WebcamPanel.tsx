import { T } from '../i18n'
import { useEffect, useRef, useState } from 'react'
import type { HandLandmarker, NormalizedLandmark, PoseLandmarker } from '@mediapipe/tasks-vision'
import { createPoseLandmarker } from '../pose/landmarker'
import { drawSkeleton, LEVEL_COLORS, LM } from '../pose/skeleton'
import { computeAngles, compareAngles, levelsOnDancer, SteadyLevels, compareToHistory, levelConnectionColors, dimmedSegments, HEAD, type Focus, type LagState, type PoseFeature } from '../pose/angles'
import { LandmarkSmoother } from '../pose/filter'
import { WebcamView, type Rotation } from '../pose/webcamView'
import { GestureReader, GESTURE_LABELS, type Gesture } from '../pose/gestures'
import { createHandLandmarker } from '../pose/landmarker'
import { readState, registerControls, registerState, run } from '../control'
import { framingProblems } from '../pose/checkup'
import { crossedSides } from '../pose/skeleton'
import Checkup from './Checkup'

/** This many checks in a row without a new picture mean the camera is gone. */
const FROZEN_CHECKS = 3

// A hand across the room is tiny, so every pixel counts. Asked for as a
// demand first: as a wish, some browsers settle for a quarter of it.
async function openCamera(): Promise<MediaStream> {
  const open = (video: MediaTrackConstraints) =>
    navigator.mediaDevices.getUserMedia({ video: { ...video, facingMode: 'user' }, audio: false })
  return open({ width: { exact: 1920 }, height: { exact: 1080 }, frameRate: { ideal: 30 } }).catch((e) => {
    if (e instanceof DOMException && e.name === 'NotAllowedError') throw e
    return open({ width: { ideal: 1280 }, height: { ideal: 720 } })
  })
}

/** The pose to copy, drawn over the dancer at their own size and place. */
function ghostOf(
  target: NormalizedLandmark[],
  targetAspect: number,
  me: NormalizedLandmark[],
  aspect: number,
  mirrored: boolean,
): NormalizedLandmark[] | null {
  const torso = (lm: NormalizedLandmark[], a: number) => {
    const hx = ((lm[LM.lHip].x + lm[LM.rHip].x) / 2) * a
    const hy = (lm[LM.lHip].y + lm[LM.rHip].y) / 2
    const sx = ((lm[LM.lShoulder].x + lm[LM.rShoulder].x) / 2) * a
    const sy = (lm[LM.lShoulder].y + lm[LM.rShoulder].y) / 2
    return { hx, hy, size: Math.hypot(sx - hx, sy - hy) }
  }
  const from = torso(target, targetAspect)
  const to = torso(me, aspect)
  if (from.size < 0.02 || to.size < 0.02) return null
  const k = to.size / from.size
  return target.map((p) => ({
    ...p,
    x: (to.hx + (p.x * targetAspect - from.hx) * k * (mirrored ? -1 : 1)) / aspect,
    y: to.hy + (p.y - from.hy) * k,
  }))
}

/** Whether to mirror the comparison; 'auto' follows the reference's facing. */
type MirrorMode = 'auto' | 'mirror' | 'direct'
import type { TargetPose } from './VideoPanel'
import { recordSession } from '../playkitClient'

/** Practice accumulated against one phrase during a single session. */
export interface SectionPractice {
  seconds: number
  sumMatch: number
  samples: number
  bestMatch: number
}

interface Props {
  targetRef: React.MutableRefObject<TargetPose>
  /** Which dance is loaded, so practice is filed against it in the library. */
  videoId?: string
  videoName?: string
  /** Called when the camera stops, with what was practised per phrase. */
  onSectionPractice?: (deltas: Record<string, SectionPractice>) => void
  /** Which half of the body is being practised. */
  focus: Focus
  onFocusChange: (focus: Focus) => void
  /** Which way up the laptop is, once a standing body has shown it. */
  onOrientation?: (r: Rotation) => void
  initialRotation?: Rotation
}

export default function WebcamPanel({
  targetRef,
  videoId,
  videoName,
  onSectionPractice,
  focus,
  onFocusChange,
  onOrientation,
  initialRotation = 0,
}: Props) {
  const orientationRef = useRef(onOrientation)
  orientationRef.current = onOrientation
  const handsRef = useRef<HandLandmarker | null>(null)
  const focusRef = useRef<Focus>('full')
  focusRef.current = focus
  // Per-phrase totals for this session, plus the clock used to charge time to
  // whichever phrase was on screen.
  const sectionAccumRef = useRef<Record<string, SectionPractice>>({})
  const sectionClockRef = useRef(0)
  const videoRef = useRef<HTMLVideoElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const landmarkerRef = useRef<PoseLandmarker | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const emaRef = useRef<number | null>(null)
  const lagRef = useRef<number | null>(null)
  // The lag estimate persists between frames so it can settle.
  const lagStateRef = useRef<LagState>({ lag: 0 })
  const smootherRef = useRef(new LandmarkSmoother())
  const [view] = useState(() => {
    const v = new WebcamView()
    if (initialRotation) v.remember(initialRotation)
    return v
  })
  const frameTimeRef = useRef(-1)
  const [rotation, setRotation] = useState<Rotation>(initialRotation)
  const [autoRotate, setAutoRotate] = useState(true)
  const [gesturesOn, setGesturesOn] = useState(true)
  const gesturesOnRef = useRef(true)
  gesturesOnRef.current = gesturesOn
  const gestureRef = useRef(new GestureReader())
  const fpsRef = useRef(0)
  const tickRef = useRef(0)
  const reconnectsRef = useRef(0)
  const steadyRef = useRef(new SteadyLevels())
  const [holding, setHolding] = useState<{ gesture: Gesture; progress: number } | null>(null)
  // Share of recent camera frames with a body in them, for the state report.
  const seenRef = useRef(0)
  // Latest reading, so the guided check can sample without its own detector.
  const latestRef = useRef<{ feature: PoseFeature; framing: string[] } | null>(null)
  const lastUiRef = useRef(0)
  const mirrorModeRef = useRef<MirrorMode>('auto')

  // Aggregates for the practice session, so a signed-in dancer keeps a history
  // instead of a number that vanishes when the camera stops.
  const sessionRef = useRef({ startedAt: 0, sum: 0, count: 0, best: 0 })

  const [running, setRunning] = useState(false)
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [mirrorMode, setMirrorMode] = useState<MirrorMode>('auto')
  const [mirroredNow, setMirroredNow] = useState(true)
  const [score, setScore] = useState<number | null>(null)
  const [lag, setLag] = useState<number | null>(null)
  const [problems, setProblems] = useState<string[]>([])
  const [framing, setFraming] = useState<string[]>([])
  const [checking, setChecking] = useState(false)

  mirrorModeRef.current = mirrorMode

  // Asking every session is friction for something already agreed to, so if
  // the permission is on record the camera comes up by itself. Browsers that
  // do not answer the query simply keep the button.
  useEffect(() => {
    let cancelled = false
    navigator.permissions
      ?.query({ name: 'camera' as PermissionName })
      .then((status) => {
        if (!cancelled && status.state === 'granted') void start()
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Leaving the page counts as stopping, so the practice is kept.
  const stopRef = useRef(() => {})
  stopRef.current = () => stop()
  useEffect(() => {
    return () => {
      stopRef.current()
      landmarkerRef.current?.close()
      handsRef.current?.close()
      streamRef.current?.getTracks().forEach((t) => t.stop())
    }
  }, [])

  const turn = (r: Rotation | 'auto') => {
    view.autoRotate = r === 'auto'
    setAutoRotate(view.autoRotate)
    if (r !== 'auto') {
      view.setRotation(r)
      onOrientation?.(r)
    }
  }

  useEffect(() => {
    view.onRotate = (r) => {
      smootherRef.current.reset()
      setRotation(r)
    }
    view.onSettled = (r) => orientationRef.current?.(r)
    return () => {
      view.onRotate = null
      view.onSettled = null
    }
  }, [view])

  // Re-registered every render, so the handlers always see current state.
  useEffect(() =>
    registerControls({
      camera: (on = true) => {
        if (on === true && !running) return start()
        if (on !== true && running) stop()
      },
      rotate: (r = 'auto') => {
        if (!['auto', 0, 90, 180, 270].includes(r as string | number)) throw new Error('auto, 0, 90, 180 or 270')
        turn(r as Rotation | 'auto')
      },
      focus: (f) => {
        if (!['full', 'upper', 'lower'].includes(f as string)) throw new Error('full, upper or lower')
        onFocusChange(f as Focus)
      },
      gestures: (on = true) => setGesturesOn(on === true),
      // What the camera and the hand model see, for fixing what they miss.
      look: () => {
        const track = streamRef.current?.getVideoTracks()[0]
        return {
          settings: track?.getSettings(),
          can: track?.getCapabilities?.(),
          hand: gestureRef.current.canvas.toDataURL('image/png'),
          picture: view.upright.toDataURL('image/jpeg', 0.9),
        }
      },
    }),
  )
  useEffect(() =>
    registerState('camera', () => ({
      running,
      error,
      rotation,
      autoRotate,
      focus,
      gestures: gesturesOn,
      hand: Object.fromEntries(Object.entries(gestureRef.current.stats).map(([k, x]) => [k, +x.toFixed(2)])),
      picture: `${view.upright.width}x${view.upright.height}`,
      fps: performance.now() - tickRef.current > 1500 ? 0 : Math.round(fpsRef.current),
      reconnects: reconnectsRef.current,
      gamma: +view.gamma.toFixed(2),
      bodySeen: Math.round(seenRef.current * 100),
      score,
      lag,
      sides: mirroredNow ? 'crossed' : 'same',
      framing,
      problems,
    })),
  )

  const start = async () => {
    setStarting(true)
    setError(null)
    try {
      landmarkerRef.current ??= await createPoseLandmarker(1, 0.4)
      const stream = await openCamera()
      streamRef.current = stream
      // Hand signs are an extra: the camera must not wait for them or fail with them.
      if (!handsRef.current) {
        createHandLandmarker(1).then(
          (h) => (handsRef.current = h),
          (e) => console.error('hand signs unavailable', e),
        )
      }
      const v = videoRef.current!
      v.srcObject = stream
      await v.play()
      sessionRef.current = { startedAt: performance.now(), sum: 0, count: 0, best: 0 }
      targetRef.current.userSeenAt = performance.now()
      setRunning(true)
    } catch (e) {
      console.error('webcam start failed', e)
      setError(
        e instanceof DOMException && e.name === 'NotAllowedError'
          ? T('Camera permission denied — allow it in your browser settings')
          : T('Could not start the camera'),
      )
    } finally {
      setStarting(false)
    }
  }

  const stop = () => {
    // Save before tearing down, while the aggregates are still intact.
    const s = sessionRef.current
    const seconds = s.startedAt ? Math.round((performance.now() - s.startedAt) / 1000) : 0
    // Ignore accidental blips — a two-second session is not practice.
    if (s.count > 0 && seconds >= 10) {
      void recordSession({
        at: new Date().toISOString(),
        seconds,
        averageMatch: Math.round(s.sum / s.count),
        bestMatch: Math.round(s.best),
        videoId,
        videoName,
      })
    }
    sessionRef.current = { startedAt: 0, sum: 0, count: 0, best: 0 }

    streamRef.current?.getTracks().forEach((t) => t.stop())
    streamRef.current = null
    if (videoRef.current) videoRef.current.srcObject = null
    const perSection = sectionAccumRef.current
    if (Object.keys(perSection).length) onSectionPractice?.(perSection)
    sectionAccumRef.current = {}
    sectionClockRef.current = 0

    emaRef.current = null
    lagRef.current = null
    lagStateRef.current = { lag: 0 }
    smootherRef.current.reset()
    view.reset()
    frameTimeRef.current = -1
    targetRef.current.userSeenAt = undefined
    setRunning(false)
    setError(null)
    setScore(null)
    setLag(null)
    setProblems([])
    const cv = canvasRef.current
    cv?.getContext('2d')?.clearRect(0, 0, cv.width, cv.height)
  }

  // A laptop camera can drop off for a second when the machine is moved. The
  // page is not told in every case, so watch the picture itself.
  useEffect(() => {
    if (!running) return
    let gone = false
    let busy = false
    // Asks the video, not our own loop: a slow computer is not a lost camera.
    let lastTime = -1
    let still = 0
    const check = async () => {
      // Stopped on purpose, with this check already queued.
      if (busy || !streamRef.current) return
      const time = videoRef.current?.currentTime ?? -1
      // Hidden pages may stop playing, which says nothing about the camera.
      still = document.hidden || time !== lastTime ? 0 : still + 1
      lastTime = time
      const track = streamRef.current?.getVideoTracks()[0]
      if (track?.readyState === 'live' && still < FROZEN_CHECKS) return
      busy = true
      setError(T('The camera dropped out, reconnecting…'))
      try {
        streamRef.current?.getTracks().forEach((t) => t.stop())
        const stream = await openCamera()
        const v = videoRef.current
        if (gone || !v) return stream.getTracks().forEach((t) => t.stop())
        streamRef.current = stream
        v.srcObject = stream
        await v.play()
        frameTimeRef.current = -1
        reconnectsRef.current++
        setError(null)
      } catch (e) {
        console.warn('camera still away', e)
      } finally {
        still = 0
        busy = false
      }
    }
    const timer = setInterval(() => void check(), 1500)
    return () => {
      gone = true
      clearInterval(timer)
    }
  }, [running])

  useEffect(() => {
    if (!running) return
    let raf = 0
    const loop = () => {
      raf = requestAnimationFrame(loop)
      const v = videoRef.current
      const cv = canvasRef.current
      const lmk = landmarkerRef.current
      if (!v || !cv || !lmk || v.readyState < 2 || v.videoWidth === 0) return

      // The screen refreshes faster than the camera; do not redo the same frame.
      if (v.currentTime === frameTimeRef.current) return
      frameTimeRef.current = v.currentTime
      const tickAt = performance.now()
      fpsRef.current += (1000 / Math.max(1, tickAt - tickRef.current) - fpsRef.current) * 0.05
      tickRef.current = tickAt

      const { landmarks: raw, world } = view.detect(lmk, v, performance.now())
      seenRef.current += ((raw ? 1 : 0) - seenRef.current) * 0.05
      if (cv.width !== view.upright.width || cv.height !== view.upright.height) {
        cv.width = view.upright.width
        cv.height = view.upright.height
      }
      const ctx = cv.getContext('2d')!
      ctx.drawImage(view.upright, 0, 0)

      // Steady the landmarks before anything reads them, so a body holding
      // still produces a still skeleton and a steady score.
      const pose = raw ? smootherRef.current.filter(raw, performance.now() / 1000) : undefined
      if (gesturesOnRef.current && handsRef.current) {
        const playing = (readState().video as { playing?: boolean } | undefined)?.playing ?? false
        const g = gestureRef.current.read(
          handsRef.current,
          view.upright,
          pose,
          view.gamma,
          performance.now() / 1000,
          // The choreography itself is full of open palms and pointing, so a
          // palm can start the music but never stop it.
          (sign) =>
            document.documentElement.dataset.lesson !== 'grow' ||
            sign === 'good' ||
            sign === 'back' ||
            (sign === 'toggle' && !playing),
        )
        setHolding(g && g.progress > 0.2 && !g.fired ? { gesture: g.gesture, progress: g.progress } : null)
        if (g?.fired) {
          const cmd = { toggle: 'togglecount', back: 'back', next: 'next', good: 'next' }[g.gesture]
          void run(cmd).catch(() => {})
        }
      }
      const target = targetRef.current
      let frameScore: number | null = null
      let frameProblems: string[] = []
      let frameLag: number | null = null
      if (pose && world) {
        const user = computeAngles(world)
        const framingNow = framingProblems(pose, focusRef.current)
        latestRef.current = { feature: user, framing: framingNow }
        target.userSeenAt = performance.now()
        const mirrored =
          mirrorModeRef.current === 'auto'
            ? crossedSides(target.facing, target.flipped ?? false)
            : mirrorModeRef.current === 'mirror'
        const hold = target.hold
        const cmp = hold
          ? { ...compareAngles(user, hold.step.feature, mirrored, focusRef.current), lag: null }
          : compareToHistory(user, target.history, target.time, mirrored, lagStateRef.current, focusRef.current)
        if (hold) {
          const ghost = ghostOf(hold.step.landmarks, hold.aspect, pose, cv.width / cv.height, mirrored)
          if (ghost) drawSkeleton(ctx, ghost, cv.width, cv.height, { color: 'rgba(255,255,255,0.55)', lineWidth: 16, glow: false })
          if (cmp.score !== null) {
            hold.onScore(cmp.score, Object.values(cmp.levels).filter((l) => l === 'bad').length, cmp.problems[0] ?? null)
          }
        }
        drawSkeleton(ctx, pose, cv.width, cv.height, {
          color: LEVEL_COLORS.na,
          lineWidth: 7,
          connectionColors: target.feature ? levelConnectionColors(cmp.levels, LEVEL_COLORS) : undefined,
          headColor: target.feature ? LEVEL_COLORS[cmp.levels[HEAD] ?? 'na'] : undefined,
          dimmed: dimmedSegments(focusRef.current),
        })
        target.mine = {
          at: performance.now(),
          levels: steadyRef.current.update(levelsOnDancer(cmp.levels, mirrored), performance.now()),
        }
        frameScore = cmp.score
        frameProblems = cmp.problems
        frameLag = cmp.lag
      }

      // Charge elapsed time to the phrase that was playing, but only while a
      // score exists — standing off-camera between takes is not practice.
      const clockNow = performance.now()
      const elapsed = sectionClockRef.current ? (clockNow - sectionClockRef.current) / 1000 : 0
      sectionClockRef.current = clockNow
      const sid = target.sectionId
      if (sid && frameScore !== null && elapsed > 0 && elapsed < 1) {
        const acc = (sectionAccumRef.current[sid] ??= {
          seconds: 0,
          sumMatch: 0,
          samples: 0,
          bestMatch: 0,
        })
        acc.seconds += elapsed
        acc.sumMatch += frameScore
        acc.samples++
        if (frameScore > acc.bestMatch) acc.bestMatch = frameScore
      }

      if (frameScore !== null) {
        emaRef.current = emaRef.current === null ? frameScore : emaRef.current * 0.85 + frameScore * 0.15
        // Accumulate on the smoothed value: a single noisy frame shouldn't
        // become someone's "best match".
        const s = sessionRef.current
        s.sum += emaRef.current
        s.count++
        if (emaRef.current > s.best) s.best = emaRef.current
      } else {
        emaRef.current = null
      }
      // Lag is smoothed hard: it is a tendency worth naming, not a per-frame
      // number, and a twitchy readout would be unusable mid-dance.
      if (frameLag !== null) {
        lagRef.current = lagRef.current === null ? frameLag : lagRef.current * 0.9 + frameLag * 0.1
      }

      const now = performance.now()
      if (now - lastUiRef.current > 200) {
        lastUiRef.current = now
        setScore(emaRef.current === null ? null : Math.round(emaRef.current))
        setProblems(frameProblems)
        setLag(lagRef.current)
        setFraming(latestRef.current?.framing ?? [])
        setMirroredNow(
          mirrorModeRef.current === 'auto'
            ? crossedSides(targetRef.current.facing, targetRef.current.flipped ?? false)
            : mirrorModeRef.current === 'mirror',
        )
      }
    }
    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
  }, [running, targetRef, view])

  return (
    <section className={`panel webcam-panel ${running ? 'running' : ''}`}>
      <div className="panel-head">
        <h2>{T('You')}</h2>
        <span className="hint">{T(running ? 'Comparing live' : 'Turn on your camera to follow along')}</span>
      </div>

      <div className="stage mirrored webcam-stage">
        {/* Only a source: the canvas shows the picture the right way up. */}
        <video ref={videoRef} playsInline muted style={{ opacity: 0 }} />
        <canvas ref={canvasRef} />
        {!running && (
          <div className="stage-overlay">
            <button className="btn primary" onClick={start} disabled={starting}>
              {T(starting ? 'Starting…' : 'Turn on camera')}
            </button>
            {error && <p className="error">{error}</p>}
          </div>
        )}
        {running && framing.length > 0 && !checking && (
          <div className="framing-warning">
            {framing.map((f) => (
              <p key={f}>{T(f)}</p>
            ))}
          </div>
        )}
        {running && gesturesOn && holding && (
          <div className="gesture-hold">
            <span>{GESTURE_LABELS[holding.gesture]}</span>
            <i style={{ width: `${holding.progress * 100}%` }} />
          </div>
        )}
        {import.meta.env.DEV && running && checking && (
          <div className="stage-overlay checkup-overlay">
            <Checkup read={() => latestRef.current} onClose={() => setChecking(false)} />
          </div>
        )}
        {running && !checking && (
          <div className="score-badge">
            <span className="score-num">{score ?? '—'}</span>
            <span className="score-label">match</span>
            {lag !== null && (
              <span className="score-lag">
                {lag < 0.15 ? 'in time' : `${lag.toFixed(1)}s behind`}
              </span>
            )}
          </div>
        )}
      </div>

      <div className="controls">
        <div className="ctrl-group">
          {running && (
            <button className="btn" onClick={stop}>
              {T('Stop camera')}
            </button>
          )}
          <span className="ctrl-label">{T('Practise')}</span>
          {(
            [
              ['full', T('Whole body'), T('Score everything')],
              ['upper', T('Arms only'), T('Only arms and head are scored — your legs need not be in frame')],
              ['lower', T('Legs only'), T('Only legs are scored — stand back so your feet are visible')],
            ] as const
          ).map(([mode, label, tip]) => (
            <button
              key={mode}
              className={`btn ${focus === mode ? 'active' : ''}`}
              onClick={() => onFocusChange(mode)}
              title={tip}
            >
              {label}
            </button>
          ))}
          {import.meta.env.DEV && running && !checking && (
            <button className="btn subtle" onClick={() => setChecking(true)} title={T('Follow a few poses so the scoring can be checked against known answers')}>
              {T('Check accuracy')}
            </button>
          )}
          <button
            className={`btn subtle ${autoRotate ? '' : 'active'}`}
            onClick={() => turn(autoRotate ? (((rotation + 90) % 360) as Rotation) : rotation === 270 ? 'auto' : (((rotation + 90) % 360) as Rotation))}
            title="Turn the camera picture, for a laptop standing on its side"
          >
            {`Rotate: ${autoRotate ? 'auto · ' : ''}${rotation}°`}
          </button>
          <button
            className={`btn subtle ${gesturesOn ? 'active' : ''}`}
            onClick={() => setGesturesOn(!gesturesOn)}
            title="Raise a hand and hold it: open palm plays or pauses, two fingers go back, one finger skips ahead."
          >
            Hand signs
          </button>
          {/* Auto is right almost always, so this is one button that reports
              what it decided rather than three that ask you to decide. */}
          <button
            className={`btn subtle ${mirrorMode === 'auto' ? '' : 'active'}`}
            onClick={() =>
              setMirrorMode(
                mirrorMode === 'auto' ? 'mirror' : mirrorMode === 'mirror' ? 'direct' : 'auto',
              )
            }
            title={T('Whether your left should mirror the dancer, or match their side. Auto reads which way they are facing.')}
          >
            {mirrorMode === 'auto'
              ? `${T('Sides: auto')} · ${mirroredNow ? T('mirrored') : T('same side')}`
              : mirrorMode === 'mirror'
                ? T('Sides: mirrored')
                : T('Sides: same side')}
          </button>
        </div>
        <div className="ctrl-group problems">
          {running && problems.length > 0 && (
            <span className="hint">
              {T('Watch')}: <b>{problems.join('、')}</b>
            </span>
          )}
        </div>
      </div>
    </section>
  )
}

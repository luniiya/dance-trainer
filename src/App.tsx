import { useCallback, useEffect, useRef, useState } from 'react'
import VideoPanel, { type TargetPose } from './components/VideoPanel'
import WebcamPanel from './components/WebcamPanel'
import AccountBar from './components/AccountBar'
import Library from './components/Library'
import Icon from './components/Icon'
import { DanceShelf, SongShelf } from './components/DanceShelf'
import { bySong, listFolder, stemOf, type FolderDance } from './lib/folder'
import ThemeSwitch from './theme'
import { initShortcuts } from './shortcuts'
import { T, useLangTick, LangGlobe } from './i18n'
import { LEVEL_COLORS, SIDE_COLORS } from './pose/skeleton'
import type { Focus } from './pose/angles'
import { loadBaked, type BakedDancer } from './pose/baked'
import { registerControls } from './control'
import type { Rotation } from './pose/webcamView'
import { analyseVideo, packTrack, unpackTrack, type PoseTrack } from './pose/track'
import {
  addSectionPractice,
  forget,
  getTrack,
  getVideo,
  listLibrary,
  mergeRemote,
  remember,
  saveSections,
  saveTrack,
  touch,
  type LibraryEntry,
  type Section,
} from './lib/library'
import {
  loadLibraryIndex,
  loadSessions,
  onAuthChange,
  statsByVideo,
  syncLibrary,
  type VideoStats,
} from './playkitClient'

type Orient = 'auto' | Rotation

function readOrient(): Orient {
  const saved = localStorage.getItem('dance-orient')
  const n = Number(saved)
  return saved !== null && (n === 0 || n === 90 || n === 180 || n === 270) ? n : 'auto'
}

export default function App() {
  const [src, setSrc] = useState<string | null>(null)
  const [dragOver, setDragOver] = useState(false)
  const [library, setLibrary] = useState<LibraryEntry[]>([])
  const [stats, setStats] = useState<Map<string, VideoStats>>(new Map())
  const [current, setCurrent] = useState<LibraryEntry | null>(null)
  const [folder, setFolder] = useState<FolderDance[]>([])
  // Pages: `/` has the songs, `/songs/x` the videos of one, `/dance/x` is where
  // you dance. A loaded video always means the last one.
  const [path, setPath] = useState(window.location.pathname)
  // Known before the library has filed the video, which takes a while.
  const [openName, setOpenName] = useState<string | null>(null)
  const choosing = !src
  useEffect(() => {
    let gone = false
    const look = () => void listFolder().then((f) => !gone && setFolder(f))
    look()
    // Kept fresh while on screen, so a dance being baked shows its progress.
    const timer = choosing ? setInterval(look, 5000) : undefined
    return () => {
      gone = true
      clearInterval(timer)
    }
  }, [choosing])
  // Dances from the folder are on the shelf already.
  const others = library.filter((e) => !folder.some((d) => d.file === e.name))
  const [focus, setFocus] = useState<Focus>('full')
  const [track, setTrack] = useState<PoseTrack | null>(null)
  const [analysing, setAnalysing] = useState<number | null>(null)
  const [baked, setBaked] = useState<BakedDancer[] | null>(null)
  const targetRef = useRef<TargetPose>({
    feature: null,
    history: [],
    time: 0,
    facing: null,
    sectionId: null,
  })
  // A laptop on its side: the page turns, following what the camera sees.
  const [orient, setOrient] = useState<Orient>(readOrient)
  const [seenRotation, setSeenRotation] = useState<Rotation>(() => {
    const r = Number(localStorage.getItem('dance-seen-rotation'))
    return r === 90 || r === 180 || r === 270 ? r : 0
  })
  const pageRotation = orient === 'auto' ? seenRotation : orient
  const chooseOrient = (o: Orient) => {
    setOrient(o)
    localStorage.setItem('dance-orient', String(o))
  }
  useEffect(() => initShortcuts(), [])
  useEffect(() =>
    registerControls({
      orient: (o = 'auto') => {
        if (!['auto', 0, 90, 180, 270].includes(o as string | number)) throw new Error('auto, 0, 90, 180 or 270')
        chooseOrient(o as Orient)
      },
    }),
  )
  const fileInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    return () => {
      if (src) URL.revokeObjectURL(src)
    }
  }, [src])

  const refresh = useCallback(async () => {
    setLibrary(await listLibrary())
  }, [])

  /** Reconciles this device with the account, in both directions. */
  const syncFromAccount = useCallback(async () => {
    // Push first. Most people play for a while and only sign up once they like
    // it, so by the time an account exists the library already has entries in
    // it, and pulling alone would silently strand every one of them on this
    // device. syncLibrary is a no-op while signed out.
    const local = await listLibrary()
    if (local.length) {
      await syncLibrary(
        local.map((e) => ({
          id: e.id,
          name: e.name,
          duration: e.duration,
          lastOpenedAt: e.lastOpenedAt,
        })),
      )
    }

    const [sessions, remote] = await Promise.all([loadSessions(), loadLibraryIndex()])
    setStats(statsByVideo(sessions))
    if (remote.length) {
      await mergeRemote(remote)
      await refresh()
    }
  }, [refresh])

  useEffect(() => {
    void refresh()
    void syncFromAccount()
    return onAuthChange(() => void syncFromAccount())
  }, [refresh, syncFromAccount])

  // A dance that has been analysed loads its track; anything else falls back to
  // detecting live, so nothing here is required for the app to work.
  const currentId = current?.id ?? null
  useEffect(() => {
    let cancelled = false
    setTrack(null)
    if (!currentId) return
    void getTrack(currentId).then((stored) => {
      if (!cancelled && stored) setTrack(unpackTrack(stored))
    })
    return () => {
      cancelled = true
    }
  }, [currentId])

  const currentName = current?.name ?? openName
  useEffect(() => {
    let cancelled = false
    setBaked(null)
    if (!currentName) return
    let timer = 0
    let had = -1
    // A song still being baked is usable from the start, so keep checking.
    const look = async () => {
      const b = await loadBaked(currentName)
      if (cancelled) return
      const covered = b ? (b.bakingUntil ?? Infinity) : -1
      if (b && covered !== had) {
        had = covered
        setBaked(b.dancers)
      }
      if (covered !== Infinity) timer = window.setTimeout(() => void look(), 10000)
    }
    void look()
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [currentName])

  const analyse = async () => {
    if (!current || analysing != null) return
    const blob = await getVideo(current.id)
    if (!blob) return
    setAnalysing(0)
    try {
      const result = await analyseVideo(blob, (f) => setAnalysing(f))
      if (result) {
        await saveTrack(current.id, packTrack(result))
        setTrack(result)
        await refresh()
      }
    } finally {
      setAnalysing(null)
    }
  }

  /** The address follows the page, so Back and reload do what they should. */
  const goTo = (to: string) => {
    if (window.location.pathname + window.location.search !== to) window.history.pushState(null, '', to)
    setPath(window.location.pathname)
  }
  const closeVideo = () => {
    setSrc(null)
    setCurrent(null)
    setOpenName(null)
  }
  const leaveTo = (to: string) => {
    goTo(to)
    closeVideo()
  }

  const play = (blob: Blob) => {
    setSrc((old) => {
      if (old) URL.revokeObjectURL(old)
      return URL.createObjectURL(blob)
    })
  }

  const loadFile = async (file: File | undefined | null, address = '/?own') => {
    if (!file) return
    if (!file.type.startsWith('video/')) {
      alert('Please choose a video file')
      return
    }
    goTo(address)
    setCurrent(null)
    setOpenName(file.name)
    play(file)
    const entry = await remember(file)
    setCurrent(entry)
    await refresh()
    if (entry) {
      void syncLibrary([
        { id: entry.id, name: entry.name, duration: entry.duration, lastOpenedAt: entry.lastOpenedAt },
      ])
    }
  }

  // `/dance/name` opens a file from the local videos folder (dev server only).
  const autoLoadedRef = useRef(false)
  const openLocal = async (name: string) => {
      const res = await fetch(`/local-videos/${encodeURIComponent(name)}`)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const blob = await res.blob()
      // A stable modification time keeps it the same library entry every time.
      const lastModified = Date.parse(res.headers.get('Last-Modified') ?? '') || 0
      await loadFile(new File([blob], name, { type: blob.type, lastModified }), `/dance/${encodeURIComponent(stemOf(name))}`)
  }
  const openShelf = (d: FolderDance) =>
    void openLocal(d.file).catch((e) => console.error('could not open', d.file, e))
  useEffect(() =>
    registerControls({
      video: (name) => openLocal(String(name)),
      songs: () => leaveTo('/'),
    }),
  )
  const followAddress = async () => {
    const { pathname, search } = window.location
    setPath(pathname)
    const stem = /^\/dance\/([^/]+)/.exec(pathname)?.[1]
    const name = stem
      ? (await listFolder()).find((d) => stemOf(d.file) === decodeURIComponent(stem))?.file
      : new URLSearchParams(search).get('video')
    if (!import.meta.env.DEV || !name) return stem ? leaveTo('/') : closeVideo()
    await openLocal(name)
  }
  const followRef = useRef(followAddress)
  followRef.current = followAddress
  useEffect(() => {
    const follow = () =>
      void followRef.current().catch((e) => {
        console.error('could not open local video', e)
        window.history.replaceState(null, '', '/')
        setPath('/')
        closeVideo()
      })
    window.addEventListener('popstate', follow)
    if (!autoLoadedRef.current) {
      autoLoadedRef.current = true
      follow()
    }
    return () => window.removeEventListener('popstate', follow)
  }, [])

  const openEntry = async (entry: LibraryEntry) => {
    const blob = await getVideo(entry.id)
    if (!blob) {
      // The record survived but the file did not; the only way back is for the
      // browser to hand us the file again.
      fileInputRef.current?.click()
      return
    }
    goTo('/?own')
    play(blob)
    setCurrent(entry)
    await touch(entry.id)
    await refresh()
  }

  /** Sections belong to the dance, so they live with it in the library. */
  const updateSections = async (sections: Section[]) => {
    if (!current) return
    const ordered = [...sections].sort((a, b) => a.start - b.start)
    // Update in place so the panel does not wait on a round trip to IndexedDB.
    setCurrent({ ...current, sections: ordered })
    setLibrary((all) => all.map((e) => (e.id === current.id ? { ...e, sections: ordered } : e)))
    await saveSections(current.id, ordered)
  }

  const recordSectionPractice = async (deltas: Parameters<typeof addSectionPractice>[1]) => {
    if (!current) return
    await addSectionPractice(current.id, deltas)
    const fresh = await listLibrary()
    setLibrary(fresh)
    setCurrent(fresh.find((e) => e.id === current.id) ?? current)
  }

  const forgetEntry = async (entry: LibraryEntry) => {
    await forget(entry.id)
    if (current?.id === entry.id) setCurrent(null)
    await refresh()
  }

  const dance = folder.find((d) => d.file === currentName)
  const songs = bySong(folder)
  const slug = /^\/songs\/([^/]+)/.exec(path)?.[1]
  const song = songs.find((s) => (choosing ? slug && s.slug === decodeURIComponent(slug) : dance && s.dances.includes(dance)))
  useLangTick()
  return (
    <div className={`app turn-${pageRotation}`}>
      <LangGlobe />
      <header>
        {(!choosing || song) && (
          <button className="btn" onClick={() => leaveTo(!choosing && song ? `/songs/${encodeURIComponent(song.slug)}` : '/')}>
            <Icon name="left" /> {!choosing && song ? song.title : T('Songs')}
          </button>
        )}
        <h1>
          {choosing ? (song?.title ?? T('Pick a song')) : (dance?.note ?? dance?.title ?? currentName ?? '')}{' '}
          {song?.by && <span className="sub">{song.by}</span>}
        </h1>
        {choosing && (
          <label className="btn upload">
            {T('Load video')}
            <input
              ref={fileInputRef}
              type="file"
              accept="video/*"
              hidden
              onChange={(e) => {
                void loadFile(e.target.files?.[0])
                e.target.value = ''
              }}
            />
          </label>
        )}
        <button
          className={`btn ${orient === 'auto' ? '' : 'active'}`}
          onClick={() => chooseOrient(orient === 'auto' ? (((pageRotation + 90) % 360) as Rotation) : orient === 270 ? 'auto' : ((orient + 90) as Rotation))}
          title="Turn the page. Auto follows which way up the camera sees you."
        >
          <Icon name="turn" /> {orient === 'auto' ? 'Auto' : `${orient}°`}
        </button>
        <ThemeSwitch />
        <AccountBar />
      </header>

      {src ? (
        <>
          <main className="panels">
            <VideoPanel
              src={src}
              targetRef={targetRef}
              sections={current?.sections ?? []}
              sectionStats={current?.sectionStats}
              onSectionsChange={(sections) => void updateSections(sections)}
              focus={focus}
              track={track}
              onAnalyse={() => void analyse()}
              analysing={analysing}
              baked={baked}
              videoName={currentName ?? undefined}
              alreadyMirrored={dance?.mirrored}
            />
          <WebcamPanel
            targetRef={targetRef}
            videoId={current?.id}
            videoName={current?.name}
            onSectionPractice={(deltas) => void recordSectionPractice(deltas)}
            focus={focus}
            onFocusChange={setFocus}
            initialRotation={seenRotation}
            onOrientation={(r) => {
              setSeenRotation(r)
              localStorage.setItem('dance-seen-rotation', String(r))
            }}
          />
          </main>

          <footer>
            <span className="legend-group">
              <span className="legend-title">{T('Reference')}</span>
              <span className="legend-item">
                <i style={{ background: SIDE_COLORS.left }} /> {T("dancer's left")}
              </span>
              <span className="legend-item">
                <i style={{ background: SIDE_COLORS.right }} /> {T("dancer's right")}
              </span>
              <span className="legend-item">
                <i style={{ background: SIDE_COLORS.center }} /> {T('torso')}
              </span>
            </span>
            <span className="legend-group">
              <span className="legend-title">{T('You')}</span>
              <span className="legend-item">
                <i style={{ background: LEVEL_COLORS.ok }} /> {T('matching')}
              </span>
              <span className="legend-item">
                <i style={{ background: LEVEL_COLORS.warn }} /> {T('a bit off')}
              </span>
              <span className="legend-item">
                <i style={{ background: LEVEL_COLORS.bad }} /> {T('way off')}
              </span>
              <span className="legend-item">
                <i style={{ background: LEVEL_COLORS.na }} /> {T('not compared')}
              </span>
            </span>
          </footer>
        </>
      ) : (
        <section
          className={`songs ${dragOver ? 'over' : ''}`}
          onDragOver={(e) => {
            e.preventDefault()
            setDragOver(true)
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault()
            setDragOver(false)
            void loadFile(e.dataTransfer.files?.[0])
          }}
        >
          {path.startsWith('/dance/') ? (
            <p className="hint">{T('Opening…')}</p>
          ) : song ? (
            <DanceShelf dances={song.dances} onOpen={openShelf} />
          ) : (
            <>
              <SongShelf songs={songs} onOpen={(s) => leaveTo(`/songs/${encodeURIComponent(s.slug)}`)} />
              <Library
                entries={others}
                stats={stats}
                currentId={null}
                onOpen={(e) => void openEntry(e)}
                onForget={(e) => void forgetEntry(e)}
              />
              {folder.length + others.length === 0 && (
                <p className="hint">{T('Drop a dance video here, or load one from the top right')}</p>
              )}
            </>
          )}
        </section>
      )}
    </div>
  )
}

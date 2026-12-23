/** The dances in the local videos folder, as listed by the dev server. */
export interface FolderDance {
  file: string
  title: string
  by?: string
  note?: string
  /** The footage is already flipped, so it must not be flipped again. */
  mirrored?: boolean
  duration: number
  addedAt: number
  picture: boolean
  /** Share of the song whose dancers are tracked, 0 to 1. */
  tracked: number
}

export async function listFolder(): Promise<FolderDance[]> {
  if (!import.meta.env.DEV) return []
  try {
    const res = await fetch('/local-videos/')
    return res.ok ? await res.json() : []
  } catch {
    return []
  }
}

export const pictureOf = (d: FolderDance) => `/local-videos/${encodeURIComponent(d.file.replace(/\.[^.]+$/, '.jpg'))}`

/** Every video of one song. */
export interface Song {
  slug: string
  title: string
  by?: string
  dances: FolderDance[]
}

const slugOf = (title: string) =>
  title.toLowerCase().replace(/['’]/g, '').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') || 'song'

export function bySong(dances: FolderDance[]): Song[] {
  const songs = new Map<string, Song>()
  for (const d of dances) {
    const slug = slugOf(d.title)
    const song = songs.get(slug)
    if (song) song.dances.push(d)
    else songs.set(slug, { slug, title: d.title, by: d.by, dances: [d] })
  }
  return [...songs.values()]
}

export const stemOf = (file: string) => file.replace(/\.[^.]+$/, '')

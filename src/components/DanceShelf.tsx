import { formatDuration } from '../lib/library'
import { pictureOf, type FolderDance, type Song } from '../lib/folder'
import { growEnd, growLevels, savedLevel } from '../lib/levels'

const learnt = (d: FolderDance) => {
  const level = savedLevel(d.file)
  return level === null ? 0 : Math.min(1, level / growLevels(d.duration))
}

function Picture({ dance }: { dance: FolderDance }) {
  return dance.picture ? <img src={pictureOf(dance)} alt="" /> : null
}

export function SongShelf({ songs, onOpen }: { songs: Song[]; onOpen: (s: Song) => void }) {
  return (
    <ul className="shelf">
      {songs.map((s) => {
        const best = Math.max(...s.dances.map(learnt))
        return (
          <li key={s.slug}>
            <button className="card song" onClick={() => onOpen(s)}>
              {/* The other videos peek out from behind the first. */}
              {s.dances.slice(1, 3).map((d) => (
                <span key={d.file} className="cover behind">
                  <Picture dance={d} />
                </span>
              ))}
              <span className="cover">
                <Picture dance={s.dances[0]} />
                <span className="card-text">
                  <b>{s.title}</b>
                  <span>{[s.by, `${s.dances.length} video${s.dances.length > 1 ? 's' : ''}`].filter(Boolean).join(' · ')}</span>
                </span>
                {best > 0 && <i className="card-bar" style={{ width: `${best * 100}%` }} />}
              </span>
            </button>
          </li>
        )
      })}
    </ul>
  )
}

export function DanceShelf({ dances, onOpen }: { dances: FolderDance[]; onOpen: (d: FolderDance) => void }) {
  return (
    <ul className="shelf">
      {dances.map((d) => {
        const level = savedLevel(d.file)
        const state =
          level === null ? 'New' : `Level ${level + 1}, first ${formatDuration(Math.min(d.duration, growEnd(level)))}`
        return (
          <li key={d.file}>
            <button className="card" onClick={() => onOpen(d)}>
              <span className="cover">
                <Picture dance={d} />
                {d.tracked < 1 && (
                  <span className="card-tag">{d.tracked > 0 ? `Baking ${Math.round(d.tracked * 100)}%` : 'Not baked yet'}</span>
                )}
                <span className="card-text">
                  <b>{d.note ?? d.title}</b>
                  <span>{[formatDuration(d.duration), state].filter(Boolean).join(' · ')}</span>
                </span>
                {level !== null && <i className="card-bar" style={{ width: `${learnt(d) * 100}%` }} />}
              </span>
            </button>
          </li>
        )
      })}
    </ul>
  )
}

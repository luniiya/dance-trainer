import Icon from './Icon'
import { growLevels, savedLevel } from '../lib/levels'
import { MODES, type Mode } from '../lib/modes'

interface Props {
  file: string
  duration: number
  /** Whether the moves are tracked, which two of the modes are made from. */
  hasMoves: boolean
  onPick: (m: Mode) => void
}

export default function ModePicker({ file, duration, hasMoves, onPick }: Props) {
  const level = savedLevel(file)
  return (
    <section className="modes">
      <h2>How do you want to dance it?</h2>
      <ul>
        {MODES.map((m, i) => {
          const off = m.needsMoves && !hasMoves
          return (
            <li key={m.id}>
              <button className="mode" disabled={off} onClick={() => onPick(m.id)}>
                <Icon name={m.id} />
                <b>{m.name}</b>
                <span>{off ? 'Ready once this video is baked' : m.about}</span>
                {m.id === 'grow' && level !== null && level > 0 && (
                  <em>
                    Continue at level {level + 1}
                    {duration > 0 && ` of ${growLevels(duration)}`}
                  </em>
                )}
                <kbd>{i + 1}</kbd>
              </button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

/**
 * Lets something outside the page drive it: the dev server relays commands from
 * `tools/dance`, and gestures go through the same door.
 */
type Args = (string | number | boolean | null)[]
type Handler = (...args: Args) => unknown

const handlers = new Map<string, Handler>()
const readers = new Map<string, () => unknown>()

/** Handlers for one component; returns the matching cleanup. */
export function registerControls(map: Record<string, Handler>): () => void {
  for (const [k, h] of Object.entries(map)) handlers.set(k, h)
  return () => {
    for (const [k, h] of Object.entries(map)) if (handlers.get(k) === h) handlers.delete(k)
  }
}

export function registerState(name: string, read: () => unknown): () => void {
  readers.set(name, read)
  return () => {
    if (readers.get(name) === read) readers.delete(name)
  }
}

export const readState = () => Object.fromEntries([...readers].map(([k, r]) => [k, r()]))

export async function run(cmd: string, args: Args = []): Promise<unknown> {
  if (cmd === 'state') return readState()
  const h = handlers.get(cmd)
  if (!h) throw new Error(`unknown command "${cmd}"; available: state, ${[...handlers.keys()].sort().join(', ')}`)
  return (await h(...args)) ?? 'ok'
}

import.meta.hot?.on('dance:command', (m: { id: number; cmd: string; args: Args }) => {
  run(m.cmd, m.args).then(
    (result) => import.meta.hot?.send('dance:reply', { id: m.id, result }),
    (e: Error) => import.meta.hot?.send('dance:reply', { id: m.id, error: e.message }),
  )
})

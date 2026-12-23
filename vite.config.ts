import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

const VIDEO_DIR = fileURLToPath(new URL('../videos', import.meta.url))
const VIDEO_TYPES: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  // Dancers tracked ahead of time by tools/precompute.py.
  '.json': 'application/json',
  '.bin': 'application/octet-stream',
}

/**
 * Dev only: serves files from the sibling `videos` folder, so opening
 * `/?video=name.mp4` loads one without going through the file picker.
 */
function localVideos(): Plugin {
  return {
    name: 'local-videos',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/local-videos', async (req, res) => {
        try {
          // basename keeps the request inside the folder.
          const name = basename(decodeURIComponent((req.url ?? '').split('?')[0]))
          const type = VIDEO_TYPES[extname(name).toLowerCase()]
          const path = join(VIDEO_DIR, name)
          const info = type ? await stat(path) : null
          if (!info?.isFile()) throw new Error('not a video')
          res.setHeader('Content-Type', type)
          res.setHeader('Content-Length', info.size)
          res.setHeader('Last-Modified', info.mtime.toUTCString())
          createReadStream(path).on('error', () => res.destroy()).pipe(res)
        } catch {
          res.statusCode = 404
          res.end('Not found')
        }
      })
    },
  }
}

/**
 * Dev only: POST /control relays a command to the open page and returns its
 * answer. The custom header keeps other websites from reaching it, since a
 * browser will not send one across origins without permission.
 */
function remoteControl(): Plugin {
  return {
    name: 'remote-control',
    apply: 'serve',
    configureServer(server) {
      let nextId = 0
      const waiting = new Map<number, (m: { result?: unknown; error?: string }) => void>()
      server.ws.on('dance:reply', (m: { id: number; result?: unknown; error?: string }) => {
        waiting.get(m.id)?.(m)
        waiting.delete(m.id)
      })
      server.middlewares.use('/control', (req, res) => {
        const reply = (status: number, body: unknown) => {
          res.statusCode = status
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify(body))
        }
        if (req.method !== 'POST' || req.headers['x-dance-control'] !== '1') {
          reply(403, { error: 'not allowed' })
          return
        }
        let text = ''
        req.on('data', (d: Buffer) => {
          text += d
          if (text.length > 1e5) req.destroy()
        })
        req.on('end', () => {
          try {
            const { cmd, args = [] } = JSON.parse(text)
            const id = ++nextId
            const timer = setTimeout(() => {
              waiting.delete(id)
              reply(504, { error: 'no answer: is the Dance Trainer page open?' })
            }, 10000)
            waiting.set(id, (m) => {
              clearTimeout(timer)
              reply(m.error ? 400 : 200, m)
            })
            server.ws.send('dance:command', { id, cmd, args })
          } catch {
            reply(400, { error: 'bad request' })
          }
        })
      })
    },
  }
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), localVideos(), remoteControl()],
})

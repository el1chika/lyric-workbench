import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { pipeline } from 'node:stream/promises'

const exec = promisify(execFile)
const MIB = 1024 * 1024
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/
export const MAX_TRACKS = 5
const fail = (status, message) => Object.assign(new Error(message), { status, publicMessage: message })
export const isSafeAudioId = (id) => typeof id === 'string' && SAFE_ID.test(id) && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(id)

function decodeHeader(req, header) {
  try { return decodeURIComponent(req.get(header) ?? '').trim() } catch { throw fail(400, 'Invalid audio header') }
}

function commandOptions(timeout) {
  return { timeout, windowsHide: true, maxBuffer: 256 * 1024, encoding: 'utf8' }
}

function waveFormat(filename) {
  const handle = fs.openSync(filename, 'r')
  try {
    const { size } = fs.fstatSync(handle)
    const buffer = Buffer.alloc(16)
    let offset = 12
    // WAV can contain metadata before fmt. Bound the scan of malformed inputs.
    for (let i = 0; i < 1024 && offset + 8 <= size; i++) {
      if (fs.readSync(handle, buffer, 0, 8, offset) !== 8) break
      const length = buffer.readUInt32LE(4)
      if (offset + 8 + length > size) break
      if (buffer.toString('ascii', 0, 4) === 'fmt ' && length >= 16 && fs.readSync(handle, buffer, 0, 16, offset + 8) === 16) {
        return { channels: buffer.readUInt16LE(2), sampleRate: buffer.readUInt32LE(4) }
      }
      offset += 8 + length + (length % 2)
    }
  } finally { fs.closeSync(handle) }
  throw fail(400, 'Invalid WAV format chunk')
}

export function createAudioStore(root) {
  const directory = path.join(root, 'audio')
  const tempDir = path.join(directory, '.tmp')
  let transcodeQueue = Promise.resolve()
  function songPath(songId) {
    if (!isSafeAudioId(songId)) throw fail(400, 'Invalid song ID for audio')
    return path.join(directory, songId)
  }
  function trackPath(songId, trackId) {
    if (!isSafeAudioId(trackId)) throw fail(400, 'Invalid track ID')
    return path.join(songPath(songId), `${trackId}.mp3`)
  }
  function transcode(input, output, req, res) {
    const run = transcodeQueue.then(async () => {
      if (req.aborted || res.destroyed) throw fail(400, 'Upload was cancelled')
      try {
        await exec('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-protocol_whitelist', 'file', '-f', 'wav', '-i', input, '-vn', '-map', '0:a:0', '-c:a', 'libmp3lame', '-b:a', '256k', '-compression_level', '0', '-y', output], commandOptions(120_000))
      } catch (error) {
        if (error.code === 'ENOENT') throw fail(503, 'WAV conversion requires ffmpeg')
        if (error.killed) throw fail(504, 'WAV conversion timed out')
        throw fail(400, 'WAV conversion failed')
      }
    })
    transcodeQueue = run.catch(() => {})
    return run
  }
  async function probe(filename) {
    try {
      const { stdout } = await exec('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file', '-f', 'mp3', '-select_streams', 'a:0', '-show_entries', 'stream=bit_rate,sample_rate,channels,duration:format=duration,bit_rate', '-of', 'json', filename], commandOptions(10_000))
      const { streams = [], format = {} } = JSON.parse(stdout)
      const stream = streams[0] ?? {}
      const positive = (value) => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : undefined
      const bitrate = positive(stream.bit_rate) ?? positive(format.bit_rate)
      return { bitrateKbps: bitrate ? Math.round(bitrate / 1000) : 256, sampleRate: positive(stream.sample_rate), channels: positive(stream.channels), durationSec: positive(stream.duration ?? format.duration) }
    } catch { return { bitrateKbps: 256 } }
  }
  async function receive(req, res, songId) {
    songPath(songId)
    const filename = decodeHeader(req, 'X-Audio-Filename').split(/[/\\]/).at(-1)
    const suppliedLabel = decodeHeader(req, 'X-Audio-Label')
    const extension = path.extname(filename).toLowerCase()
    const wav = extension === '.wav'
    if (!wav && extension !== '.mp3') throw fail(400, 'Upload an MP3 or WAV file')
    if (filename.length > 255 || suppliedLabel.length > 120 || /[\p{Cc}]/u.test(filename + suppliedLabel)) throw fail(400, 'Invalid audio filename or label')
    const contentEncoding = req.get('content-encoding')?.toLowerCase()
    if (contentEncoding && contentEncoding !== 'identity') throw fail(415, 'Compressed uploads are not supported')
    const limit = (wav ? 150 : 30) * MIB
    if (Number(req.get('content-length')) > limit) {
      res.set('Connection', 'close')
      req.resume()
      throw fail(413, 'Audio file exceeds the size limit')
    }
    fs.mkdirSync(tempDir, { recursive: true, mode: 0o700 })
    const id = randomUUID()
    const original = path.join(tempDir, id + extension)
    const processed = path.join(tempDir, wav ? `${id}.converted.mp3` : `${id}.mp3`)
    let completed = false
    try {
      const handle = await fs.promises.open(original, 'wx', 0o600)
      const header = Buffer.alloc(12)
      let size = 0
      try {
        // iterator({destroyOnReturn:false}) keeps the socket alive long enough to send 413.
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          if (size + chunk.length > limit) {
            res.set('Connection', 'close')
            req.resume()
            throw fail(413, 'Audio file exceeds the size limit')
          }
          if (size < header.length) chunk.copy(header, size, 0, Math.min(chunk.length, header.length - size))
          size += chunk.length
          for (let offset = 0; offset < chunk.length;) {
            offset += (await handle.write(chunk, offset, chunk.length - offset)).bytesWritten
          }
        }
      } finally { await handle.close() }
      const valid = wav ? size >= 12 && header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WAVE' :
        (size >= 10 && header.toString('ascii', 0, 3) === 'ID3') || (size >= 4 && header[0] === 0xff && (header[1] & 0xe0) === 0xe0)
      if (!valid) throw fail(400, 'Invalid audio file signature')
      let source
      if (wav) {
        source = waveFormat(original)
        if (![32000, 44100, 48000].includes(source.sampleRate) || ![1, 2].includes(source.channels)) {
          throw fail(400, '256 kbps MP3 requires WAV at 32, 44.1 or 48 kHz with one or two channels')
        }
        await transcode(original, processed, req, res)
        fs.chmodSync(processed, 0o600)
      }
      const metadata = await probe(processed)
      if (source && ((metadata.sampleRate && metadata.sampleRate !== source.sampleRate) || (metadata.channels && metadata.channels !== source.channels))) {
        throw fail(400, 'WAV conversion could not preserve sample rate or channels')
      }
      const track = {
        ...metadata, ...(wav ? { ...source, bitrateKbps: 256 } : {}), id,
        label: suppliedLabel || path.basename(filename, path.extname(filename)).slice(0, 120) || 'Demo',
        filename, sizeBytes: fs.statSync(processed).size,
        isDefault: req.get('X-Audio-Default') === '1', uploadedAt: new Date().toISOString(),
      }
      completed = true
      return {
        track,
        commit() {
          const target = trackPath(songId, id)
          fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
          fs.renameSync(processed, target)
        },
        cleanup() { fs.rmSync(processed, { force: true }) },
      }
    } finally {
      if (wav || !completed) fs.rmSync(original, { force: true })
      if (wav && !completed) fs.rmSync(processed, { force: true })
    }
  }
  function deleteTrackFile(songId, trackId) {
    if (isSafeAudioId(songId) && isSafeAudioId(trackId)) fs.rmSync(trackPath(songId, trackId), { force: true })
  }
  function deleteSongAudioDir(songId) {
    if (isSafeAudioId(songId)) fs.rmSync(songPath(songId), { force: true, recursive: true })
  }
  return { receive, trackPath, deleteTrackFile, deleteSongAudioDir }
}

export async function streamAudioFile(req, res, filename) {
  let handle
  try { handle = await fs.promises.open(filename, 'r') } catch (error) {
    if (error.code === 'ENOENT') throw fail(404, 'Audio file not found')
    throw error
  }
  try {
    const { size } = await handle.stat()
    res.set({ 'Content-Type': 'audio/mpeg', 'Accept-Ranges': 'bytes', 'Content-Disposition': 'inline', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' })
    const range = req.get('range')?.trim()
    let start = 0
    let end = size - 1
    // RFC 9110 §14.2: ignore unknown range units. Only bytes is supported.
    if (range && /^bytes=/i.test(range) && !req.get('if-range')) {
      const match = /^bytes=(\d*)-(\d*)$/i.exec(range)
      if (match && (match[1] || match[2])) {
        const first = match[1] ? BigInt(match[1]) : null
        const last = match[2] ? BigInt(match[2]) : null
        const total = BigInt(size)
        if (first === null) {
          start = last < total ? Number(total - last) : 0
        } else {
          start = first >= total ? size : Number(first)
          if (last !== null && last < total) end = Number(last)
        }
      }
      if (!match || (!match[1] && !match[2]) || start > end) {
        res.set('Content-Range', `bytes */${size}`)
        return res.status(416).end()
      }
      res.status(206).set('Content-Range', `bytes ${start}-${end}/${size}`)
    }
    res.set('Content-Length', String(end - start + 1))
    if (req.method === 'HEAD' || !size) return res.end()
    try { await pipeline(handle.createReadStream({ start, end, autoClose: false }), res) } catch (error) {
      if (!res.destroyed) throw error
    }
  } finally { await handle.close() }
}

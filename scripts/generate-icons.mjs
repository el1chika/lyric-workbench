import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync, inflateSync } from 'node:zlib'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const ROOT = path.resolve(__dirname, '..')
const BUILD_DIR = path.join(ROOT, 'build')
const MASTER_PATH = path.join(BUILD_DIR, 'icon-master.png')

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

const CRC_TABLE = new Uint32Array(256)
for (let i = 0; i < 256; i++) {
  let c = i
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
  }
  CRC_TABLE[i] = c >>> 0
}

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(data.length, 0)
  const crcInput = Buffer.concat([typeBuf, data])
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(crcInput), 0)
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf])
}

function encodePngRgba(size, rgba) {
  const stride = size * 4
  const raw = Buffer.alloc((stride + 1) * size)
  for (let y = 0; y < size; y++) {
    const rowStart = y * (stride + 1)
    raw[rowStart] = 0
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride)
  }

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  return Buffer.concat([
    PNG_SIG,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

function paeth(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

function decodePngRgba(buf) {
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error('Invalid PNG signature')
  }
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  const idatParts = []
  let offset = 8
  while (offset + 12 <= buf.length) {
    const len = buf.readUInt32BE(offset)
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii')
    const data = buf.subarray(offset + 8, offset + 8 + len)
    offset += 12 + len
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
      if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6) || data[12] !== 0) {
        throw new Error(`Unsupported PNG format: depth=${bitDepth} color=${colorType} interlace=${data[12]}`)
      }
    } else if (type === 'IDAT') {
      idatParts.push(data)
    } else if (type === 'IEND') {
      break
    }
  }
  const bpp = colorType === 6 ? 4 : 3
  const stride = width * bpp
  const inflated = inflateSync(Buffer.concat(idatParts))
  const raw = Buffer.alloc(height * stride)
  for (let y = 0; y < height; y++) {
    const filter = inflated[y * (stride + 1)]
    const srcRow = y * (stride + 1) + 1
    const dstRow = y * stride
    for (let x = 0; x < stride; x++) {
      const filt = inflated[srcRow + x]
      const a = x >= bpp ? raw[dstRow + x - bpp] : 0
      const b = y > 0 ? raw[dstRow - stride + x] : 0
      const c = x >= bpp && y > 0 ? raw[dstRow - stride + x - bpp] : 0
      let val = filt
      if (filter === 1) val = (filt + a) & 0xff
      else if (filter === 2) val = (filt + b) & 0xff
      else if (filter === 3) val = (filt + ((a + b) >> 1)) & 0xff
      else if (filter === 4) val = (filt + paeth(a, b, c)) & 0xff
      raw[dstRow + x] = val
    }
  }
  if (bpp === 4) return { width, height, rgba: raw }
  const rgba = Buffer.alloc(width * height * 4)
  for (let i = 0, j = 0; i < raw.length; i += 3, j += 4) {
    rgba[j] = raw[i]
    rgba[j + 1] = raw[i + 1]
    rgba[j + 2] = raw[i + 2]
    rgba[j + 3] = 255
  }
  return { width, height, rgba }
}

// Smooth Apple-style squircle (superellipse n=4.6) normalized to [-1, 1]
function squircleValue(nx, ny) {
  const n = 4.6
  return Math.pow(Math.abs(nx), n) + Math.pow(Math.abs(ny), n)
}

function applySquircleMask(width, height, rgba) {
  const out = Buffer.from(rgba)
  const samples = 4
  const invSamples2 = 1 / (samples * samples)
  // Slight 2% margin so edges stay silky on macOS Dock & Windows Taskbar
  const margin = 0.02
  const scale = 1 / (1 - margin * 2)

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let inside = 0
      let rim = 0
      for (let sy = 0; sy < samples; sy++) {
        const ny = (((y + (sy + 0.5) / samples) / height) * 2 - 1) * scale
        for (let sx = 0; sx < samples; sx++) {
          const nx = (((x + (sx + 0.5) / samples) / width) * 2 - 1) * scale
          const v = squircleValue(nx, ny)
          if (v <= 1) {
            inside += 1
            if (v >= 0.945) rim += 1
          }
        }
      }
      const idx = (y * width + x) * 4
      if (inside === 0) {
        out[idx] = 0
        out[idx + 1] = 0
        out[idx + 2] = 0
        out[idx + 3] = 0
      } else {
        const cov = inside * invSamples2
        // Delicate translucent pearlescent rim highlight along the inner squircle edge
        const rimMix = (rim / inside) * 0.24
        if (rimMix > 0) {
          out[idx] = Math.round(out[idx] * (1 - rimMix) + 255 * rimMix)
          out[idx + 1] = Math.round(out[idx + 1] * (1 - rimMix) + 255 * rimMix)
          out[idx + 2] = Math.round(out[idx + 2] * (1 - rimMix) + 255 * rimMix)
        }
        out[idx + 3] = Math.round((out[idx + 3] / 255) * cov * 255)
      }
    }
  }
  return out
}

// High-quality premultiplied area-average downscaler
function resizeRgba(srcW, srcH, src, dstSize) {
  const dst = Buffer.alloc(dstSize * dstSize * 4)
  const scaleX = srcW / dstSize
  const scaleY = srcH / dstSize

  for (let dy = 0; dy < dstSize; dy++) {
    const sy0 = dy * scaleY
    const sy1 = (dy + 1) * scaleY
    const yStart = Math.floor(sy0)
    const yEnd = Math.min(srcH - 1, Math.ceil(sy1) - 1)

    for (let dx = 0; dx < dstSize; dx++) {
      const sx0 = dx * scaleX
      const sx1 = (dx + 1) * scaleX
      const xStart = Math.floor(sx0)
      const xEnd = Math.min(srcW - 1, Math.ceil(sx1) - 1)

      let sumR = 0
      let sumG = 0
      let sumB = 0
      let sumA = 0
      let sumW = 0

      for (let sy = yStart; sy <= yEnd; sy++) {
        const wy = Math.min(sy + 1, sy1) - Math.max(sy, sy0)
        if (wy <= 0) continue
        for (let sx = xStart; sx <= xEnd; sx++) {
          const wx = Math.min(sx + 1, sx1) - Math.max(sx, sx0)
          const w = wx * wy
          if (w <= 0) continue
          const idx = (sy * srcW + sx) * 4
          const a = src[idx + 3] / 255
          sumR += src[idx] * a * w
          sumG += src[idx + 1] * a * w
          sumB += src[idx + 2] * a * w
          sumA += a * w
          sumW += w
        }
      }

      const outIdx = (dy * dstSize + dx) * 4
      if (sumA <= 1e-6 || sumW <= 0) {
        dst[outIdx] = 0
        dst[outIdx + 1] = 0
        dst[outIdx + 2] = 0
        dst[outIdx + 3] = 0
      } else {
        dst[outIdx] = Math.min(255, Math.round(sumR / sumA))
        dst[outIdx + 1] = Math.min(255, Math.round(sumG / sumA))
        dst[outIdx + 2] = Math.min(255, Math.round(sumB / sumA))
        dst[outIdx + 3] = Math.min(255, Math.round((sumA / sumW) * 255))
      }
    }
  }
  return dst
}

function encodeIcoFromPngs(entries) {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(entries.length, 4)

  const dir = Buffer.alloc(16 * entries.length)
  let offset = header.length + dir.length
  const images = []

  entries.forEach(({ size, png }, index) => {
    const base = index * 16
    dir[base] = size >= 256 ? 0 : size
    dir[base + 1] = size >= 256 ? 0 : size
    dir[base + 2] = 0
    dir[base + 3] = 0
    dir.writeUInt16LE(1, base + 4)
    dir.writeUInt16LE(32, base + 6)
    dir.writeUInt32LE(png.length, base + 8)
    dir.writeUInt32LE(offset, base + 12)
    offset += png.length
    images.push(png)
  })

  return Buffer.concat([header, dir, ...images])
}

fs.mkdirSync(BUILD_DIR, { recursive: true })

if (!fs.existsSync(MASTER_PATH)) {
  throw new Error(`Missing master icon artwork: ${MASTER_PATH}`)
}

const master = decodePngRgba(fs.readFileSync(MASTER_PATH))
// If the master already has transparent corners (e.g. rasterized from public/workbench.svg),
// preserve its exact vector alpha channel; otherwise apply the squircle mask.
const hasAlphaCorners = master.rgba[3] < 250
const sourceRgba = hasAlphaCorners ? master.rgba : applySquircleMask(master.width, master.height, master.rgba)

const png512 = encodePngRgba(512, resizeRgba(master.width, master.height, sourceRgba, 512))
const iconPngPath = path.join(BUILD_DIR, 'icon.png')
fs.writeFileSync(iconPngPath, png512)

const icoSizes = [16, 24, 32, 48, 64, 128, 256]
const icoFrames = icoSizes.map((size) => ({
  size,
  png: encodePngRgba(size, resizeRgba(master.width, master.height, sourceRgba, size)),
}))
const iconIcoPath = path.join(BUILD_DIR, 'icon.ico')
fs.writeFileSync(iconIcoPath, encodeIcoFromPngs(icoFrames))

console.log(`Generated ${path.relative(ROOT, iconPngPath)} (${png512.length} bytes) from ${path.basename(MASTER_PATH)}`)
console.log(`Generated ${path.relative(ROOT, iconIcoPath)} (${fs.statSync(iconIcoPath).size} bytes, frames: ${icoSizes.join(', ')})`)

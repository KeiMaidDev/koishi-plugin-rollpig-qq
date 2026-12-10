import type { ToImageServiceLike } from './types'

const MAX_DIMENSION = 16_384
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const PROBE_JSX = `
<div style={{ width: '100%', height: '100%', display: 'flex', backgroundColor: '#ff00ff' }}>
  {src ? <img src={src} style={{ width: 16, height: 16 }} /> : null}
</div>
`

function checkDimensions(width: number, height: number, label: string) {
  if (!Number.isInteger(width) || !Number.isInteger(height)
    || width <= 0 || height <= 0 || width > MAX_DIMENSION || height > MAX_DIMENSION) {
    throw new Error(`资源图片尺寸非法：${label}`)
  }
}

function parseJpegDimensions(data: Buffer, label: string) {
  let offset = 2
  while (offset + 1 < data.byteLength) {
    if (data[offset] !== 0xff) {
      offset++
      continue
    }
    while (offset < data.byteLength && data[offset] === 0xff) offset++
    if (offset >= data.byteLength) break
    const marker = data[offset++]
    if (marker === 0xd9 || marker === 0xda) break
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue
    if (offset + 2 > data.byteLength) break
    const segmentLength = data.readUInt16BE(offset)
    if (segmentLength < 2 || offset + segmentLength > data.byteLength) break
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isSof) {
      if (segmentLength < 7) break
      const height = data.readUInt16BE(offset + 3)
      const width = data.readUInt16BE(offset + 5)
      checkDimensions(width, height, label)
      return
    }
    offset += segmentLength
  }
  throw new Error(`资源图片 JPEG 帧头损坏：${label}`)
}

function parseWebpDimensions(data: Buffer, label: string) {
  if (data.byteLength < 30) {
    throw new Error(`资源图片 WebP 头长度不足：${label}`)
  }
  const chunkType = data.toString('ascii', 12, 16)
  if (chunkType === 'VP8 ') {
    if (data[23] !== 0x9d || data[24] !== 0x01 || data[25] !== 0x2a) {
      throw new Error(`资源图片 WebP VP8 帧签名无效：${label}`)
    }
    checkDimensions(data.readUInt16LE(26) & 0x3fff, data.readUInt16LE(28) & 0x3fff, label)
    return
  }
  if (chunkType === 'VP8L') {
    if (data[20] !== 0x2f) {
      throw new Error(`资源图片 WebP VP8L 签名无效：${label}`)
    }
    const bits = data.readUInt32LE(21)
    checkDimensions((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1, label)
    return
  }
  if (chunkType === 'VP8X') {
    checkDimensions(data.readUIntLE(24, 3) + 1, data.readUIntLE(27, 3) + 1, label)
    return
  }
  throw new Error(`资源图片 WebP 子块不受支持 (${chunkType})：${label}`)
}

export function validateImageBufferHeader(data: Buffer, label: string) {
  if (!data || data.byteLength < 10) {
    throw new Error(`资源图片为空或长度不足：${label}`)
  }
  if (data.byteLength >= 24 && data.subarray(0, 8).equals(PNG_SIGNATURE)) {
    if (data.toString('ascii', 12, 16) !== 'IHDR') {
      throw new Error(`资源图片 PNG IHDR 缺失：${label}`)
    }
    checkDimensions(data.readUInt32BE(16), data.readUInt32BE(20), label)
    return
  }
  const gifMagic = data.toString('ascii', 0, 6)
  if (gifMagic === 'GIF87a' || gifMagic === 'GIF89a') {
    checkDimensions(data.readUInt16LE(6), data.readUInt16LE(8), label)
    return
  }
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    parseJpegDimensions(data, label)
    return
  }
  if (data.byteLength >= 16 && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') {
    parseWebpDimensions(data, label)
    return
  }
  throw new Error(`资源图片格式无法识别或已损坏：${label}`)
}

export async function probeImagesWithTakumi(
  toImageService: ToImageServiceLike,
  images: ReadonlyMap<string, Buffer>,
) {
  for (const [label, data] of images) {
    validateImageBufferHeader(data, label)
  }
  if (!images.size) return

  const renderProbe = async (label?: string, data?: Buffer) => {
    const src = label ? `rollpig://probe/${encodeURIComponent(label)}` : ''
    const reactElement = await toImageService.toReactElement.jsxToReactElement(PROBE_JSX, { src })
    return Buffer.from(await toImageService.takumiRenderer.render({
      reactElement,
      options: {
        width: 16,
        height: 16,
        format: 'png',
        fetchedResources: src && data ? [{ src, data }] : [],
      },
    }))
  }

  const empty = await renderProbe()
  const entries = Array.from(images.entries())
  const concurrency = 4
  let cursor = 0
  const workers = Array.from({ length: Math.min(concurrency, entries.length) }, async () => {
    while (cursor < entries.length) {
      const [label, data] = entries[cursor++]
      let output: Buffer
      try {
        output = await renderProbe(label, data)
      } catch (error) {
        throw new Error(`资源图片 ${label} 无法通过 Takumi 解码：${error}`)
      }
      if (output.equals(empty)) {
        throw new Error(`资源图片 ${label} 解码内容为空。`)
      }
    }
  })
  await Promise.all(workers)
}

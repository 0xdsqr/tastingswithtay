/**
 * Metadata removal without decoding, for hosts where the image processor
 * cannot run. Each format is parsed strictly and rebuilt from an allowlist of
 * the parts a decoder needs, so anything not listed — EXIF, GPS, XMP, comments,
 * embedded thumbnails, unknown blocks, bytes after the end marker — is left
 * behind. Only the EXIF orientation is carried over, as a freshly written tag.
 *
 * Pixels are not re-encoded, so this does not resize or convert the image.
 */
import { crc32 } from "node:zlib"

export type SanitizedImage = {
  readonly bytes: Uint8Array
  readonly contentType: "image/jpeg" | "image/png" | "image/webp"
  readonly extension: "jpg" | "png" | "webp"
}

type SanitizeFailure = "malformed" | "animated" | "too-large" | "unsupported"

type SanitizeResult =
  | { readonly ok: true; readonly image: SanitizedImage }
  | { readonly ok: false; readonly reason: SanitizeFailure }

class Rejected extends Error {
  constructor(readonly reason: SanitizeFailure) {
    super(reason)
  }
}

const reject = (reason: SanitizeFailure): never => {
  throw new Rejected(reason)
}

/** Bounds-checked big- and little-endian reads; any read past the end rejects the file. */
class Reader {
  private readonly view: DataView

  constructor(readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }

  get length(): number {
    return this.bytes.byteLength
  }

  private need(offset: number, size: number): void {
    if (offset < 0 || size < 0 || offset + size > this.length) reject("malformed")
  }

  u8(offset: number): number {
    this.need(offset, 1)
    return this.view.getUint8(offset)
  }

  u16(offset: number, littleEndian = false): number {
    this.need(offset, 2)
    return this.view.getUint16(offset, littleEndian)
  }

  u24le(offset: number): number {
    return this.u8(offset) | (this.u8(offset + 1) << 8) | (this.u8(offset + 2) << 16)
  }

  u32(offset: number, littleEndian = false): number {
    this.need(offset, 4)
    return this.view.getUint32(offset, littleEndian)
  }

  slice(offset: number, size: number): Uint8Array {
    this.need(offset, size)
    return this.bytes.subarray(offset, offset + size)
  }

  ascii(offset: number, size: number): string {
    return String.fromCharCode(...this.slice(offset, size))
  }

  startsWith(offset: number, text: string): boolean {
    return offset + text.length <= this.length && this.ascii(offset, text.length) === text
  }
}

const concat = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

const ascii = (text: string): Uint8Array => Uint8Array.from(text, (char) => char.charCodeAt(0))

const checkDimensions = (width: number, height: number, maxPixels: number): void => {
  if (width < 1 || height < 1) reject("malformed")
  if (width * height > maxPixels) reject("too-large")
}

/** Reads the orientation (1–8) from a TIFF-structured EXIF block, ignoring everything else in it. */
const readOrientation = (tiff: Uint8Array): number | undefined => {
  try {
    const reader = new Reader(tiff)
    const byteOrder = reader.ascii(0, 2)
    if (byteOrder !== "II" && byteOrder !== "MM") return undefined
    const little = byteOrder === "II"
    if (reader.u16(2, little) !== 42) return undefined

    const directory = reader.u32(4, little)
    const entries = Math.min(reader.u16(directory, little), 512)
    for (let index = 0; index < entries; index++) {
      const entry = directory + 2 + index * 12
      if (reader.u16(entry, little) !== 0x0112) continue
      if (reader.u16(entry + 2, little) !== 3 || reader.u32(entry + 4, little) !== 1) {
        return undefined
      }
      const value = reader.u16(entry + 8, little)
      return value >= 1 && value <= 8 ? value : undefined
    }
    return undefined
  } catch {
    return undefined
  }
}

/** A TIFF block holding one tag: the orientation. Written from scratch, never copied. */
const orientationTiff = (orientation: number): Uint8Array =>
  Uint8Array.from([
    ...[0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08], // big-endian header, directory at 8
    ...[0x00, 0x01], // one entry
    ...[0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, orientation, 0x00, 0x00],
    ...[0x00, 0x00, 0x00, 0x00], // no further directory
  ])

const exifHeader = "Exif\0\0"

const jpegSegment = (marker: number, payload: Uint8Array): Uint8Array => {
  const length = payload.byteLength + 2
  if (length > 0xffff) reject("malformed")
  return concat([Uint8Array.from([0xff, marker, length >> 8, length & 0xff]), payload])
}

const isFrameHeader = (marker: number): boolean =>
  marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc

const isRestart = (marker: number): boolean => marker >= 0xd0 && marker <= 0xd7

const sanitizeJpeg = (reader: Reader, maxPixels: number): SanitizedImage => {
  let jfif: Uint8Array | undefined
  let orientation: number | undefined
  const kept: Array<Uint8Array> = []
  let frames = 0
  let scans = 0
  let position = 2

  for (;;) {
    if (reader.u8(position) !== 0xff) reject("malformed")
    // Any number of 0xFF fill bytes may precede a marker.
    while (reader.u8(position + 1) === 0xff) position++
    const marker = reader.u8(position + 1)
    position += 2

    if (marker === 0xd9) break
    // Markers that are only valid elsewhere: start of image, stuffing, restarts, TEM.
    if (marker === 0xd8 || marker === 0x00 || marker === 0x01 || isRestart(marker)) {
      reject("malformed")
    }

    const length = reader.u16(position)
    if (length < 2) reject("malformed")
    const payload = reader.slice(position + 2, length - 2)
    position += length

    if (isFrameHeader(marker)) {
      // Hierarchical files carry several frames; nothing a camera or browser produces does.
      if (++frames > 1 || payload.byteLength < 6) reject("malformed")
      const frame = new Reader(payload)
      checkDimensions(frame.u16(3), frame.u16(1), maxPixels)
      kept.push(jpegSegment(marker, payload))
    } else if (marker === 0xc4 || marker === 0xcc || marker === 0xdb || marker === 0xdd) {
      // Huffman tables, arithmetic conditioning, quantization tables, restart interval.
      kept.push(jpegSegment(marker, payload))
    } else if (marker === 0xda) {
      if (frames !== 1) reject("malformed")
      scans++
      const start = position
      // Entropy-coded data runs to the next real marker; 0xFF00 and restarts are part of it.
      for (;;) {
        if (reader.u8(position) !== 0xff) {
          position++
          continue
        }
        const next = reader.u8(position + 1)
        if (next === 0x00 || isRestart(next)) position += 2
        else if (next === 0xff) position++
        else break
      }
      kept.push(jpegSegment(marker, payload), reader.slice(start, position - start))
    } else if (marker === 0xe0) {
      // Keep the JFIF density header, rewritten without its optional embedded thumbnail.
      const segment = new Reader(payload)
      if (segment.startsWith(0, "JFIF\0") && payload.byteLength >= 14 && jfif === undefined) {
        jfif = jpegSegment(0xe0, concat([payload.subarray(0, 12), Uint8Array.from([0, 0])]))
      }
    } else if (marker === 0xe1) {
      if (new Reader(payload).startsWith(0, exifHeader)) {
        orientation ??= readOrientation(payload.subarray(exifHeader.length))
      }
    } else if (marker === 0xe2) {
      // Colour profile: without it, wide-gamut photos render with the wrong colours.
      if (new Reader(payload).startsWith(0, "ICC_PROFILE\0")) {
        kept.push(jpegSegment(marker, payload))
      }
    } else if (marker === 0xee) {
      // Adobe transform flag: decoders need it to read CMYK and YCCK data correctly.
      if (new Reader(payload).startsWith(0, "Adobe")) kept.push(jpegSegment(marker, payload))
    } else if ((marker >= 0xe3 && marker <= 0xef) || marker === 0xfe || marker >= 0xf0) {
      // Remaining application segments, comments, and reserved extensions are dropped.
    } else {
      reject("malformed")
    }
  }

  if (scans === 0) reject("malformed")

  const head: Array<Uint8Array> = [Uint8Array.from([0xff, 0xd8])]
  if (jfif) head.push(jfif)
  if (orientation !== undefined && orientation !== 1) {
    head.push(jpegSegment(0xe1, concat([ascii(exifHeader), orientationTiff(orientation)])))
  }

  return {
    bytes: concat([...head, ...kept, Uint8Array.from([0xff, 0xd9])]),
    contentType: "image/jpeg",
    extension: "jpg",
  }
}

const pngSignature = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** Chunks a decoder needs to show the right pixels and colours. Text, EXIF, and time are not here. */
const pngKeptChunks = new Set([
  "IHDR",
  "PLTE",
  "IDAT",
  "IEND",
  "tRNS",
  "gAMA",
  "cHRM",
  "sRGB",
  "iCCP",
  "cICP",
  "mDCV",
  "cLLI",
  "sBIT",
  "bKGD",
  "pHYs",
])

const pngAnimationChunks = new Set(["acTL", "fcTL", "fdAT"])

const sanitizePng = (reader: Reader, maxPixels: number): SanitizedImage => {
  const kept: Array<Uint8Array> = [pngSignature]
  let position = pngSignature.byteLength
  let sawData = false

  for (let index = 0; ; index++) {
    const length = reader.u32(position)
    const type = reader.ascii(position + 4, 4)
    const chunk = reader.slice(position, length + 12)
    if (!/^[A-Za-z]{4}$/.test(type)) reject("malformed")
    if (crc32(chunk.subarray(4, length + 8)) !== reader.u32(position + length + 8)) {
      reject("malformed")
    }
    position += chunk.byteLength

    if (index === 0) {
      if (type !== "IHDR" || length !== 13) reject("malformed")
      const header = new Reader(chunk)
      checkDimensions(header.u32(8), header.u32(12), maxPixels)
    } else if (type === "IHDR") {
      reject("malformed")
    }

    if (pngAnimationChunks.has(type)) reject("animated")
    if (type === "IDAT") sawData = true
    if (pngKeptChunks.has(type)) kept.push(chunk)
    if (type === "IEND") break
  }

  if (!sawData) reject("malformed")
  return { bytes: concat(kept), contentType: "image/png", extension: "png" }
}

const riffChunk = (type: string, payload: Uint8Array): Uint8Array => {
  const size = new Uint8Array(4)
  new DataView(size.buffer).setUint32(0, payload.byteLength, true)
  const padding = payload.byteLength % 2 === 1 ? [Uint8Array.of(0)] : []
  return concat([ascii(type), size, payload, ...padding])
}

const webpFlags = { animation: 0x02, exif: 0x08, alpha: 0x10, colourProfile: 0x20 } as const

const lossyDimensions = (payload: Uint8Array): readonly [number, number] => {
  const frame = new Reader(payload)
  // A still image is a single key frame, which carries the start code and the size.
  if ((frame.u8(0) & 1) !== 0) reject("malformed")
  if (frame.u8(3) !== 0x9d || frame.u8(4) !== 0x01 || frame.u8(5) !== 0x2a) reject("malformed")
  return [frame.u16(6, true) & 0x3fff, frame.u16(8, true) & 0x3fff]
}

const losslessDimensions = (payload: Uint8Array): readonly [number, number] => {
  const frame = new Reader(payload)
  if (frame.u8(0) !== 0x2f) reject("malformed")
  const bits = frame.u32(1, true)
  return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1]
}

const sanitizeWebp = (reader: Reader, maxPixels: number): SanitizedImage => {
  const end = 8 + reader.u32(4, true)
  if (end > reader.length) reject("malformed")

  let header: Uint8Array | undefined
  let colourProfile: Uint8Array | undefined
  let alpha: Uint8Array | undefined
  let bitstream: { readonly type: "VP8 " | "VP8L"; readonly payload: Uint8Array } | undefined
  let orientation: number | undefined

  for (let position = 12, index = 0; position + 8 <= end; index++) {
    const type = reader.ascii(position, 4)
    const size = reader.u32(position + 4, true)
    if (position + 8 + size > end) reject("malformed")
    const payload = reader.slice(position + 8, size)
    position += 8 + size + (size % 2)

    if (type === "VP8X") {
      if (index !== 0 || size !== 10) reject("malformed")
      header = payload
    } else if (type === "VP8 " || type === "VP8L") {
      if (bitstream) reject("malformed")
      bitstream = { type, payload }
    } else if (type === "ANIM" || type === "ANMF") {
      reject("animated")
    } else if (type === "ALPH") {
      alpha ??= payload
    } else if (type === "ICCP") {
      colourProfile ??= payload
    } else if (type === "EXIF") {
      const exif = new Reader(payload)
      orientation ??= readOrientation(
        exif.startsWith(0, exifHeader) ? payload.subarray(exifHeader.length) : payload,
      )
    }
    // XMP and unknown chunks are dropped.
  }

  if (!bitstream) return reject("malformed")
  const [width, height] =
    bitstream.type === "VP8 "
      ? lossyDimensions(bitstream.payload)
      : losslessDimensions(bitstream.payload)
  checkDimensions(width, height, maxPixels)

  const image = riffChunk(bitstream.type, bitstream.payload)
  const chunks: Array<Uint8Array> = []
  if (!header) {
    // Simple layout: the file is the bitstream alone.
    chunks.push(image)
  } else {
    const original = new Reader(header)
    if ((original.u8(0) & webpFlags.animation) !== 0) reject("animated")
    checkDimensions(original.u24le(4) + 1, original.u24le(7) + 1, maxPixels)

    const keepOrientation = orientation !== undefined && orientation !== 1
    const lossyAlpha = bitstream.type === "VP8 " ? alpha : undefined
    const flags =
      (colourProfile ? webpFlags.colourProfile : 0) |
      (original.u8(0) & webpFlags.alpha) |
      (keepOrientation ? webpFlags.exif : 0)

    chunks.push(riffChunk("VP8X", concat([Uint8Array.of(flags, 0, 0, 0), header.subarray(4, 10)])))
    if (colourProfile) chunks.push(riffChunk("ICCP", colourProfile))
    if (lossyAlpha) chunks.push(riffChunk("ALPH", lossyAlpha))
    chunks.push(image)
    if (keepOrientation && orientation !== undefined) {
      chunks.push(riffChunk("EXIF", orientationTiff(orientation)))
    }
  }

  const body = concat([ascii("WEBP"), ...chunks])
  return {
    bytes: concat([riffChunk("RIFF", body).subarray(0, 8), body]),
    contentType: "image/webp",
    extension: "webp",
  }
}

/**
 * Returns a copy of a JPEG, PNG, or WebP with everything but the image itself
 * removed, or the reason the file cannot be handled without decoding it.
 */
export const stripImageMetadata = (bytes: Uint8Array, maxPixels: number): SanitizeResult => {
  const reader = new Reader(bytes)
  try {
    if (reader.length >= 3 && reader.u8(0) === 0xff && reader.u8(1) === 0xd8) {
      return { ok: true, image: sanitizeJpeg(reader, maxPixels) }
    }
    if (reader.length >= 8 && pngSignature.every((value, index) => bytes[index] === value)) {
      return { ok: true, image: sanitizePng(reader, maxPixels) }
    }
    if (reader.startsWith(0, "RIFF") && reader.startsWith(8, "WEBP")) {
      return { ok: true, image: sanitizeWebp(reader, maxPixels) }
    }
    return { ok: false, reason: "unsupported" }
  } catch (cause) {
    return { ok: false, reason: cause instanceof Rejected ? cause.reason : "malformed" }
  }
}

import sharp from "sharp"
import { crc32 } from "node:zlib"
import { describe, expect, it } from "vitest"
import { stripImageMetadata, type SanitizedImage } from "./image-sanitize"

const maxPixels = 24_000_000
const secret = "SecretCamera-51.5007N"

const base = () =>
  sharp({
    create: { width: 12, height: 8, channels: 3, background: { r: 200, g: 40, b: 90 } },
  }).composite([
    {
      input: { create: { width: 4, height: 3, channels: 3, background: { r: 10, g: 220, b: 30 } } },
      left: 1,
      top: 1,
    },
  ])

/** An image carrying identifying EXIF, GPS, and a non-default orientation. */
const tagged = (image: ReturnType<typeof sharp>) =>
  image.withMetadata({ orientation: 6 }).withExifMerge({
    IFD0: { Make: secret },
    IFD3: { GPSLatitudeRef: "N", GPSLatitude: "51/1 30/1 3230/100" },
  })

const translucent = () =>
  sharp({
    create: { width: 12, height: 8, channels: 4, background: { r: 200, g: 40, b: 90, alpha: 0.5 } },
  })

const pixels = (bytes: Uint8Array) => sharp(bytes).raw().toBuffer()

const containsText = (bytes: Uint8Array, text: string) => Buffer.from(bytes).includes(text)

const strip = (bytes: Uint8Array): SanitizedImage => {
  const result = stripImageMetadata(bytes, maxPixels)
  if (!result.ok) throw new Error(`expected the image to be accepted, got ${result.reason}`)
  return result.image
}

const reasonFor = (bytes: Uint8Array, limit = maxPixels) => {
  const result = stripImageMetadata(bytes, limit)
  return result.ok ? "accepted" : result.reason
}

const jpegSegment = (marker: number, payload: Uint8Array) =>
  Buffer.concat([
    Buffer.from([0xff, marker, (payload.length + 2) >> 8, (payload.length + 2) & 0xff]),
    payload,
  ])

const pngChunk = (type: string, data: Uint8Array) => {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data])
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const checksum = Buffer.alloc(4)
  checksum.writeUInt32BE(crc32(body))
  return Buffer.concat([length, body, checksum])
}

const riffChunk = (type: string, payload: Uint8Array) => {
  const size = Buffer.alloc(4)
  size.writeUInt32LE(payload.length)
  return Buffer.concat([
    Buffer.from(type, "latin1"),
    size,
    payload,
    Buffer.alloc(payload.length % 2),
  ])
}

describe("stripImageMetadata", () => {
  it("removes EXIF, GPS, comments, and trailing data from a JPEG but keeps its pixels", async () => {
    const original = await tagged(base()).jpeg().toBuffer()
    const withExtras = Buffer.concat([
      original.subarray(0, 2),
      jpegSegment(0xfe, Buffer.from(`comment ${secret}`)),
      jpegSegment(0xed, Buffer.from(`Photoshop 3.0\0 ${secret}`)),
      original.subarray(2),
      Buffer.from(`trailing ${secret}`),
    ])
    expect(containsText(withExtras, secret)).toBe(true)

    const image = strip(withExtras)

    expect(image.contentType).toBe("image/jpeg")
    expect(image.extension).toBe("jpg")
    expect(containsText(image.bytes, secret)).toBe(false)
    expect(containsText(image.bytes, "GPS")).toBe(false)
    expect(Buffer.from(image.bytes.subarray(-2))).toEqual(Buffer.from([0xff, 0xd9]))
    expect(await pixels(image.bytes)).toEqual(await pixels(original))
  })

  it("keeps only the orientation from a JPEG's EXIF", async () => {
    const image = strip(await tagged(base()).jpeg().toBuffer())
    const metadata = await sharp(image.bytes).metadata()

    expect(metadata.orientation).toBe(6)
    // One 12-byte tag in a 26-byte block: nothing else fits.
    expect(metadata.exif?.byteLength).toBeLessThanOrEqual(32)
  })

  it("adds no EXIF block when the JPEG had none", async () => {
    const image = strip(await base().jpeg().toBuffer())
    expect((await sharp(image.bytes).metadata()).exif).toBeUndefined()
  })

  it("handles progressive JPEGs, which have several scans", async () => {
    const original = await tagged(base()).jpeg({ progressive: true }).toBuffer()
    const image = strip(original)

    expect(containsText(image.bytes, secret)).toBe(false)
    expect(await pixels(image.bytes)).toEqual(await pixels(original))
  })

  it("keeps a JPEG's colour profile", async () => {
    const original = await base().withIccProfile("p3").jpeg().toBuffer()
    const image = strip(original)
    expect((await sharp(image.bytes).metadata()).icc).toEqual(
      (await sharp(original).metadata()).icc,
    )
  })

  it("removes text and EXIF chunks from a PNG but keeps its pixels", async () => {
    const original = await tagged(base()).png().toBuffer()
    const end = original.length - 12
    const withText = Buffer.concat([
      original.subarray(0, end),
      pngChunk("tEXt", Buffer.from(`Comment\0${secret}`, "latin1")),
      original.subarray(end),
      Buffer.from(`trailing ${secret}`),
    ])
    expect(containsText(withText, secret)).toBe(true)

    const image = strip(withText)

    expect(image.contentType).toBe("image/png")
    expect(containsText(image.bytes, secret)).toBe(false)
    expect(containsText(image.bytes, "eXIf")).toBe(false)
    expect(containsText(image.bytes, "tEXt")).toBe(false)
    expect(await pixels(image.bytes)).toEqual(await pixels(original))
  })

  it("keeps transparency in a PNG", async () => {
    const original = await translucent().png().toBuffer()
    const image = strip(original)
    expect((await sharp(original).metadata()).hasAlpha).toBe(true)
    expect((await sharp(image.bytes).metadata()).hasAlpha).toBe(true)
    expect(await pixels(image.bytes)).toEqual(await pixels(original))
  })

  it.each([
    ["lossy", { lossless: false }],
    ["lossless", { lossless: true }],
  ])("removes EXIF and XMP from a %s WebP but keeps its pixels", async (_label, options) => {
    const original = await tagged(base()).webp(options).toBuffer()
    const withXmp = Buffer.concat([original, riffChunk("XMP ", Buffer.from(`<x>${secret}</x>`))])
    withXmp.writeUInt32LE(withXmp.length - 8, 4)
    withXmp[20] = withXmp[20]! | 0x04
    expect(containsText(withXmp, secret)).toBe(true)

    const image = strip(withXmp)
    const metadata = await sharp(image.bytes).metadata()

    expect(image.contentType).toBe("image/webp")
    expect(containsText(image.bytes, secret)).toBe(false)
    expect(containsText(image.bytes, "XMP ")).toBe(false)
    expect(metadata.orientation).toBe(6)
    expect(await pixels(image.bytes)).toEqual(await pixels(original))
  })

  it("keeps transparency in a lossy WebP", async () => {
    const original = await tagged(translucent()).webp().toBuffer()
    const image = strip(original)
    expect(containsText(original, "ALPH")).toBe(true)
    expect((await sharp(image.bytes).metadata()).hasAlpha).toBe(true)
    expect(await pixels(image.bytes)).toEqual(await pixels(original))
  })

  it("passes through a WebP in the simple layout", async () => {
    const original = await base().webp().toBuffer()
    expect(original.subarray(12, 16).toString("latin1")).toBe("VP8 ")
    expect(await pixels(strip(original).bytes)).toEqual(await pixels(original))
  })

  it("rejects truncated files", async () => {
    for (const bytes of [
      await base().jpeg().toBuffer(),
      await base().png().toBuffer(),
      await tagged(base()).webp().toBuffer(),
    ]) {
      expect(reasonFor(bytes.subarray(0, bytes.length - 7))).toBe("malformed")
    }
  })

  it("rejects a PNG whose checksum does not match", async () => {
    const bytes = await base().png().toBuffer()
    bytes[bytes.length - 20] = bytes[bytes.length - 20]! ^ 0xff
    expect(reasonFor(bytes)).toBe("malformed")
  })

  it("rejects a JPEG that has no image data", () => {
    expect(reasonFor(Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]))).toBe("malformed")
  })

  it("rejects animated images", async () => {
    const animatedWebp = await sharp(await base().webp().toBuffer(), { animated: true })
      .webp({ loop: 0, delay: [100, 100] })
      .extend({ bottom: 8 })
      .toBuffer()
      .catch(() => undefined)
    if (animatedWebp && containsText(animatedWebp, "ANIM")) {
      expect(reasonFor(animatedWebp)).toBe("animated")
    }

    const png = await base().png().toBuffer()
    const animatedPng = Buffer.concat([
      png.subarray(0, 33),
      pngChunk("acTL", Buffer.from([0, 0, 0, 2, 0, 0, 0, 0])),
      png.subarray(33),
    ])
    expect(reasonFor(animatedPng)).toBe("animated")

    const flagged = Buffer.from(await tagged(base()).webp().toBuffer())
    flagged[20] = flagged[20]! | 0x02
    expect(reasonFor(flagged)).toBe("animated")
  })

  it("rejects images over the pixel limit", async () => {
    for (const bytes of [
      await base().jpeg().toBuffer(),
      await base().png().toBuffer(),
      await base().webp().toBuffer(),
      await tagged(base()).webp().toBuffer(),
    ]) {
      expect(reasonFor(bytes, 12 * 8 - 1)).toBe("too-large")
      expect(reasonFor(bytes, 12 * 8)).toBe("accepted")
    }
  })

  it("does not handle formats it cannot rebuild", async () => {
    expect(reasonFor(await base().avif().toBuffer())).toBe("unsupported")
    expect(reasonFor(new TextEncoder().encode("not an image"))).toBe("unsupported")
  })
})

/**
 * src/Utils/media-metadata.ts
 *
 * Metadata de media sin ffmpeg ni music-metadata: duración de audio con
 * parsers puros (Ogg/Opus/Vorbis/FLAC, WAV, AMR, MP4/M4A, FLAC, AAC/ADTS,
 * MP3), duración/dimensiones de video MP4/MOV desde la caja moov y detección
 * de WebP animado. Port adaptado de Elaina 1.5.0 (src/media/audio-duration.js
 * y src/media/sniff.js, MIT), reimplementado en TypeScript.
 */

import { promises as fs } from 'fs'
import type { FileHandle } from 'fs/promises'
import type { Readable } from 'stream'

type MediaSource = {
	size: number
	read: (offset: number, length: number) => Promise<Buffer>
}

type Mp4Box = { type: string; start: number; end: number }
type Mp4BoxBudget = { boxes: number }
type Mp4TimedHeader = { timescale: number; duration: number }
type Mp4FullBox = { version: number; flags: number; data: Buffer }
type OggPage = { serial: number; granule: number | undefined; payloadStart: number; end: number }
type Mp3Header = { bitrate: number; sampleRate: number; samples: number; length: number; sideInfo: number }

export type VideoMetadata = {
	seconds?: number
	width?: number
	height?: number
}

const CHUNK_SIZE = 64 * 1024
const MAX_FRAMES = 1 << 20
const bufferSource = (buffer: Buffer): MediaSource => ({
	size: buffer.length,
	read: async (offset, length) => buffer.subarray(offset, offset + Math.min(length, CHUNK_SIZE * 2))
})
const fileSource = async (file: FileHandle): Promise<MediaSource> => {
	const { size } = await file.stat()
	return {
		size,
		read: async (offset, length) => {
			const data = Buffer.alloc(Math.max(0, Math.min(length, CHUNK_SIZE * 2, size - offset)))
			const { bytesRead } = await file.read(data, 0, data.length, offset)
			return data.subarray(0, bytesRead)
		}
	}
}

class WindowedReader {
	window: Buffer = Buffer.alloc(0)
	windowStart = 0
	constructor(private source: MediaSource) {}
	async get(offset: number, length: number): Promise<Buffer | undefined> {
		if (offset < this.windowStart || offset + length > this.windowStart + this.window.length) {
			this.window = await this.source.read(offset, CHUNK_SIZE)
			this.windowStart = offset
		}

		const start = offset - this.windowStart
		return start + length <= this.window.length ? this.window.subarray(start, start + length) : undefined
	}
}
const startsWith = (data: Buffer, text: string, offset = 0): boolean =>
	data.length >= offset + text.length && data.toString('latin1', offset, offset + text.length) === text
const MAX_MP4_BOXES = 65536
const newMp4BoxBudget = (): Mp4BoxBudget => ({ boxes: MAX_MP4_BOXES })
const readMp4Boxes = async (
	source: MediaSource,
	start: number,
	end: number,
	budget: Mp4BoxBudget
): Promise<Mp4Box[]> => {
	const boxes: Mp4Box[] = []
	let offset = start
	while (offset + 8 <= end && budget.boxes > 0) {
		budget.boxes--
		const header = await source.read(offset, 16)
		if (header.length < 8) {
			break
		}

		let size = header.readUInt32BE(0)
		let headerSize = 8
		if (size === 1) {
			if (header.length < 16) {
				break
			}

			size = Number(header.readBigUInt64BE(8))
			headerSize = 16
		} else if (size === 0) {
			size = end - offset
		}

		if (size < headerSize || offset + size > end) {
			break
		}

		boxes.push({ type: header.toString('latin1', 4, 8), start: offset + headerSize, end: offset + size })
		offset += size
	}

	return boxes
}

const readMp4BoxData = async (source: MediaSource, box: Mp4Box, length: number): Promise<Buffer> =>
	source.read(box.start, Math.min(length, box.end - box.start))
const readMp4Children = async (
	source: MediaSource,
	box: Mp4Box | undefined,
	budget: Mp4BoxBudget
): Promise<Mp4Box[]> => (box ? readMp4Boxes(source, box.start, box.end, budget) : [])
const readMp4TimedHeader = async (
	source: MediaSource,
	box: Mp4Box | undefined
): Promise<Mp4TimedHeader | undefined> => {
	if (!box) {
		return undefined
	}

	const data = await readMp4BoxData(source, box, 32)
	const isV1 = data[0] === 1
	if ((data[0] !== 0 && !isV1) || data.length < (isV1 ? 32 : 20)) {
		return undefined
	}

	const timescale = data.readUInt32BE(isV1 ? 20 : 12)
	const duration = isV1 ? data.readBigUInt64BE(24) : BigInt(data.readUInt32BE(16))
	const unknownDuration = isV1 ? 0xffffffffffffffffn : 0xffffffffn
	if (!timescale || !duration || duration === unknownDuration) {
		return undefined
	}

	return { timescale, duration: Number(duration) }
}

const MAX_EDIT_LIST_ENTRIES = 64
const readMp4EditListDuration = async (source: MediaSource, elst: Mp4Box): Promise<number | undefined> => {
	const header = await readMp4BoxData(source, elst, 8)
	if (header.length < 8 || (header[0] ?? 0) > 1) {
		return undefined
	}

	const isV1 = header[0] === 1
	const entrySize = isV1 ? 20 : 12
	const count = header.readUInt32BE(4)
	if (!count || count > MAX_EDIT_LIST_ENTRIES) {
		return undefined
	}

	const data = await readMp4BoxData(source, elst, 8 + count * entrySize)
	if (data.length < 8 + count * entrySize) {
		return undefined
	}

	let total = 0
	for (let i = 0; i < count; i++) {
		const entry = 8 + i * entrySize
		total += isV1 ? Number(data.readBigUInt64BE(entry)) : data.readUInt32BE(entry)
	}

	return total || undefined
}

const readMp4FullBox = async (
	source: MediaSource,
	box: Mp4Box | undefined,
	length: number
): Promise<Mp4FullBox | undefined> => {
	const data = box ? await readMp4BoxData(source, box, length) : Buffer.alloc(0)
	return data.length >= 4 ? { version: data[0] ?? 0, flags: data.readUInt32BE(0) & 16777215, data } : undefined
}

const readMp4Field = (box: Mp4FullBox, offset: number, offsetV1: number, isWideInV1 = false): number | undefined => {
	const at = box.version ? offsetV1 : offset
	const isWide = box.version === 1 && isWideInV1
	if (box.version > 1 || box.data.length < at + (isWide ? 8 : 4)) {
		return undefined
	}

	return isWide ? Number(box.data.readBigUInt64BE(at)) : box.data.readUInt32BE(at)
}

const readMp4TrunDuration = async (
	source: MediaSource,
	reader: WindowedReader,
	trunBox: Mp4Box,
	defaultDuration: number | undefined,
	walked: { samples: number }
): Promise<number | undefined> => {
	const trun = await readMp4FullBox(source, trunBox, 8)
	if (!trun || trun.data.length < 8) {
		return undefined
	}

	const count = trun.data.readUInt32BE(4)
	if (!(trun.flags & 256)) {
		return defaultDuration === undefined ? undefined : count * defaultDuration
	}

	const recordSize = 4 * [256, 512, 1024, 2048].filter(flag => trun.flags & flag).length
	const first = trunBox.start + 8 + (trun.flags & 1 ? 4 : 0) + (trun.flags & 4 ? 4 : 0)
	walked.samples += count
	if (first + count * recordSize > trunBox.end || walked.samples > MAX_FRAMES) {
		return undefined
	}

	let total = 0
	for (let i = 0; i < count; i++) {
		const record = await reader.get(first + i * recordSize, 4)
		if (!record) {
			return undefined
		}

		total += record.readUInt32BE(0)
	}

	return total
}

const readMp4FragmentsDuration = async (
	source: MediaSource,
	topLevel: Mp4Box[],
	budget: Mp4BoxBudget,
	trackId: number,
	trexDefaultDuration: number | undefined
): Promise<number | undefined> => {
	const reader = new WindowedReader(source)
	const walked = { samples: 0 }
	let total = 0
	for (const moof of topLevel.filter(box => box.type === 'moof')) {
		for (const traf of (await readMp4Children(source, moof, budget)).filter(box => box.type === 'traf')) {
			const trafChildren = await readMp4Children(source, traf, budget)
			const tfhd = await readMp4FullBox(
				source,
				trafChildren.find(box => box.type === 'tfhd'),
				28
			)
			if (!tfhd || tfhd.data.length < 8 || tfhd.data.readUInt32BE(4) !== trackId) {
				continue
			}

			const durationOffset = 8 + (tfhd.flags & 1 ? 8 : 0) + (tfhd.flags & 2 ? 4 : 0)
			const defaultDuration =
				tfhd.flags & 8 && tfhd.data.length >= durationOffset + 4
					? tfhd.data.readUInt32BE(durationOffset)
					: trexDefaultDuration
			for (const trunBox of trafChildren.filter(box => box.type === 'trun')) {
				const duration = await readMp4TrunDuration(source, reader, trunBox, defaultDuration, walked)
				if (duration === undefined) {
					return undefined
				}

				total += duration
			}
		}
	}

	return total || undefined
}

const readMp4Duration = async (source: MediaSource): Promise<number | undefined> => {
	const budget = newMp4BoxBudget()
	const topLevel = await readMp4Boxes(source, 0, source.size, budget)
	const moovChildren = await readMp4Children(
		source,
		topLevel.find(box => box.type === 'moov'),
		budget
	)
	const mvhdBox = moovChildren.find(box => box.type === 'mvhd')
	const mvhd = await readMp4TimedHeader(source, mvhdBox)
	let soundTrack: { id: number; timescale: number } | undefined
	for (const trak of moovChildren.filter(box => box.type === 'trak')) {
		const trakChildren = await readMp4Children(source, trak, budget)
		const mdiaChildren = await readMp4Children(
			source,
			trakChildren.find(box => box.type === 'mdia'),
			budget
		)
		const hdlr = mdiaChildren.find(box => box.type === 'hdlr')
		if (!hdlr || (await readMp4BoxData(source, hdlr, 12)).toString('latin1', 8, 12) !== 'soun') {
			continue
		}

		const elst = (
			await readMp4Children(
				source,
				trakChildren.find(box => box.type === 'edts'),
				budget
			)
		).find(box => box.type === 'elst')
		const edited = mvhd && elst ? await readMp4EditListDuration(source, elst) : undefined
		if (mvhd && edited) {
			return edited / mvhd.timescale
		}

		const mdhdBox = mdiaChildren.find(box => box.type === 'mdhd')
		const mdhd = await readMp4TimedHeader(source, mdhdBox)
		if (mdhd) {
			return mdhd.duration / mdhd.timescale
		}

		const tkhd = await readMp4FullBox(
			source,
			trakChildren.find(box => box.type === 'tkhd'),
			24
		)
		const mdhdHeader = await readMp4FullBox(source, mdhdBox, 24)
		const id = tkhd && readMp4Field(tkhd, 12, 20)
		const timescale = mdhdHeader && readMp4Field(mdhdHeader, 12, 20)
		soundTrack = id && timescale ? { id, timescale } : undefined
		break
	}

	if (mvhd) {
		return mvhd.duration / mvhd.timescale
	}

	const mvexChildren = await readMp4Children(
		source,
		moovChildren.find(box => box.type === 'mvex'),
		budget
	)
	const mehd = await readMp4FullBox(
		source,
		mvexChildren.find(box => box.type === 'mehd'),
		12
	)
	const mvhdHeader = await readMp4FullBox(source, mvhdBox, 24)
	const movieTimescale = mvhdHeader && readMp4Field(mvhdHeader, 12, 20)
	const fragmentDuration = mehd && readMp4Field(mehd, 4, 4, true)
	if (movieTimescale && fragmentDuration) {
		return fragmentDuration / movieTimescale
	}

	if (!soundTrack) {
		return undefined
	}

	let trexDefaultDuration: number | undefined
	for (const trexBox of mvexChildren.filter(box => box.type === 'trex')) {
		const trex = await readMp4BoxData(source, trexBox, 20)
		if (trex.length >= 20 && trex.readUInt32BE(4) === soundTrack.id) {
			trexDefaultDuration = trex.readUInt32BE(12)
		}
	}

	const total = await readMp4FragmentsDuration(source, topLevel, budget, soundTrack.id, trexDefaultDuration)
	return total && total / soundTrack.timescale
}

const OGG_HEADER_SIZE = 27
const OGG_MAX_PAGE_SIZE = OGG_HEADER_SIZE + 255 + 255 * 255
const MAX_OGG_TAIL_CANDIDATES = 64
let oggCrcTable: Uint32Array | undefined
const oggCrc = (page: Buffer): number => {
	if (!oggCrcTable) {
		oggCrcTable = new Uint32Array(256)
		for (let i = 0; i < 256; i++) {
			let value = i << 24
			for (let bit = 0; bit < 8; bit++) {
				value = value & 2147483648 ? (value << 1) ^ 79764919 : value << 1
			}

			oggCrcTable[i] = value >>> 0
		}
	}

	let crc = 0
	for (let i = 0; i < page.length; i++) {
		const byte = i >= 22 && i < 26 ? 0 : (page[i] ?? 0)
		crc = ((crc << 8) ^ (oggCrcTable[((crc >>> 24) ^ byte) & 255] ?? 0)) >>> 0
	}

	return crc
}

const parseOggPage = (data: Buffer, offset: number, checkCrc: boolean): OggPage | undefined => {
	if (offset + OGG_HEADER_SIZE > data.length || !startsWith(data, 'OggS', offset) || data[offset + 4] !== 0) {
		return undefined
	}

	const segmentCount = data[offset + 26] ?? 0
	const payloadStart = offset + OGG_HEADER_SIZE + segmentCount
	if (payloadStart > data.length) {
		return undefined
	}

	let end = payloadStart
	for (let i = 0; i < segmentCount; i++) {
		end += data[offset + OGG_HEADER_SIZE + i] ?? 0
	}

	if (end > data.length || (checkCrc && oggCrc(data.subarray(offset, end)) !== data.readUInt32LE(offset + 22))) {
		return undefined
	}

	const low = data.readUInt32LE(offset + 6)
	const high = data.readInt32LE(offset + 10)
	const granule = high < 0 || high > 2097151 ? undefined : high * 4294967296 + low
	return { serial: data.readUInt32LE(offset + 14), granule, payloadStart, end }
}

const readOggStreamInfo = (data: Buffer, page: OggPage): { sampleRate: number; preSkip: number } | undefined => {
	const packet = data.subarray(page.payloadStart, page.end)
	if (startsWith(packet, 'OpusHead') && packet.length >= 19) {
		return { sampleRate: 48e3, preSkip: packet.readUInt16LE(10) }
	}

	if (startsWith(packet, 'vorbis') && packet.length >= 16) {
		return { sampleRate: packet.readUInt32LE(12), preSkip: 0 }
	}

	if (startsWith(packet, '\x7FFLAC') && startsWith(packet, 'fLaC', 9) && packet.length >= 30) {
		return { sampleRate: ((packet[27] ?? 0) << 12) | ((packet[28] ?? 0) << 4) | ((packet[29] ?? 0) >> 4), preSkip: 0 }
	}

	return undefined
}

const readOggDuration = async (source: MediaSource): Promise<number | undefined> => {
	const head = await source.read(0, OGG_MAX_PAGE_SIZE)
	const first = parseOggPage(head, 0, true)
	const info = first && readOggStreamInfo(head, first)
	if (!first || !info?.sampleRate) {
		return undefined
	}

	const tailStart = Math.max(0, source.size - 2 * OGG_MAX_PAGE_SIZE)
	const tail = await source.read(tailStart, source.size - tailStart)
	let offset = tail.lastIndexOf('OggS')
	for (let i = 0; i < MAX_OGG_TAIL_CANDIDATES && offset >= 0; i++) {
		const page = parseOggPage(tail, offset, true)
		if (page?.serial === first.serial && page.granule !== undefined) {
			const samples = page.granule - info.preSkip
			return samples > 0 ? samples / info.sampleRate : undefined
		}

		offset = offset > 0 ? tail.lastIndexOf('OggS', offset - 1) : -1
	}

	return undefined
}

const readFlacDuration = async (source: MediaSource, start: number): Promise<number | undefined> => {
	const data = await source.read(start, 26)
	if (data.length < 26 || !startsWith(data, 'fLaC') || ((data[4] ?? 0) & 127) !== 0) {
		return undefined
	}

	const sampleRate = ((data[18] ?? 0) << 12) | ((data[19] ?? 0) << 4) | ((data[20] ?? 0) >> 4)
	const samples = ((data[21] ?? 0) & 15) * 4294967296 + data.readUInt32BE(22)
	return sampleRate && samples ? samples / sampleRate : undefined
}

const MAX_RIFF_CHUNKS = 256
const readWavDuration = async (source: MediaSource): Promise<number | undefined> => {
	let byteRate: number | undefined
	let offset = 12
	for (let i = 0; i < MAX_RIFF_CHUNKS && offset + 8 <= source.size; i++) {
		const header = await source.read(offset, 20)
		if (header.length < 8) {
			break
		}

		const id = header.toString('latin1', 0, 4)
		const size = header.readUInt32LE(4)
		if (id === 'fmt ') {
			if (size < 16 || header.length < 20) {
				return undefined
			}

			byteRate = header.readUInt32LE(16)
		} else if (id === 'data') {
			const available = source.size - offset - 8
			const dataSize = size === 0 || size === 4294967295 || size > available ? available : size
			return byteRate ? dataSize / byteRate : undefined
		}

		offset += 8 + size + (size % 2)
	}

	return undefined
}

const countFrames = async (
	source: MediaSource,
	start: number,
	headerSize: number,
	frameAt: (header: Buffer) => { length: number; samples: number } | undefined
): Promise<number> => {
	const reader = new WindowedReader(source)
	let offset = start
	let samples = 0
	let frames = 0
	for (; frames < MAX_FRAMES; frames++) {
		const header = await reader.get(offset, headerSize)
		const frame = header && frameAt(header)
		if (!frame || offset + frame.length > source.size) {
			break
		}

		samples += frame.samples
		offset += frame.length
	}

	if (frames === MAX_FRAMES && offset < source.size) {
		samples *= (source.size - start) / (offset - start)
	}

	return samples
}

const ADTS_SAMPLE_RATES = [96e3, 88200, 64e3, 48e3, 44100, 32e3, 24e3, 22050, 16e3, 12e3, 11025, 8e3, 7350]
const isAdtsHeader = (data: Buffer, offset = 0): boolean =>
	data.length >= offset + 7 && data[offset] === 255 && ((data[offset + 1] ?? 0) & 246) === 240
const readAdtsDuration = async (source: MediaSource, start: number): Promise<number | undefined> => {
	const first = await source.read(start, 7)
	const sampleRateIndex = ((first[2] ?? 0) >> 2) & 15
	const sampleRate = ADTS_SAMPLE_RATES[sampleRateIndex]
	if (!isAdtsHeader(first) || !sampleRate) {
		return undefined
	}

	const samples = await countFrames(source, start, 7, (header: Buffer) => {
		const length = (((header[3] ?? 0) & 3) << 11) | ((header[4] ?? 0) << 3) | ((header[5] ?? 0) >> 5)
		if (!isAdtsHeader(header) || (((header[2] ?? 0) >> 2) & 15) !== sampleRateIndex || length < 7) {
			return undefined
		}

		return { length, samples: (((header[6] ?? 0) & 3) + 1) * 1024 }
	})
	return samples / sampleRate
}

const AMR_NB_FRAME_SIZES = [13, 14, 16, 18, 20, 21, 27, 32, 6, 1, 1, 1, 1, 1, 1, 1]
const AMR_WB_FRAME_SIZES = [18, 24, 33, 37, 41, 47, 51, 59, 61, 6, 1, 1, 1, 1, 1, 1]
const readAmrDuration = async (source: MediaSource, start: number, frameSizes: number[]): Promise<number> => {
	const samples = await countFrames(source, start, 1, (header: Buffer) => {
		if ((header[0] ?? 0) & 128) {
			return undefined
		}

		return { length: frameSizes[((header[0] ?? 0) >> 3) & 15] ?? 1, samples: 1 }
	})
	return samples * 0.02
}

const MP3_BITRATES: Record<string, number[]> = {
	v1l1: [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
	v1l2: [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
	v1l3: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
	v2l1: [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
	v2l23: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]
}
const MP3_SAMPLE_RATES: Record<number, (number | undefined)[]> = {
	3: [44100, 48e3, 32e3],
	2: [22050, 24e3, 16e3],
	0: [11025, 12e3, 8e3]
}
const parseMp3Header = (data: Buffer, offset: number): Mp3Header | undefined => {
	if (offset + 4 > data.length || data[offset] !== 255 || ((data[offset + 1] ?? 0) & 224) !== 224) {
		return undefined
	}

	const version = ((data[offset + 1] ?? 0) >> 3) & 3
	const layer = ((data[offset + 1] ?? 0) >> 1) & 3
	const bitrateIndex = (data[offset + 2] ?? 0) >> 4
	const sampleRate = MP3_SAMPLE_RATES[version]?.[((data[offset + 2] ?? 0) >> 2) & 3]
	const padding = ((data[offset + 2] ?? 0) >> 1) & 1
	const mono = (data[offset + 3] ?? 0) >> 6 === 3
	if (version === 1 || layer === 0 || !sampleRate) {
		return undefined
	}

	const isV1 = version === 3
	const table =
		layer === 3
			? isV1
				? MP3_BITRATES.v1l1
				: MP3_BITRATES.v2l1
			: isV1
				? layer === 2
					? MP3_BITRATES.v1l2
					: MP3_BITRATES.v1l3
				: MP3_BITRATES.v2l23
	const bitrate = ((table ?? [])[bitrateIndex] ?? 0) * 1e3
	if (!bitrate) {
		return undefined
	}

	const samples = layer === 3 ? 384 : layer === 1 && !isV1 ? 576 : 1152
	const length =
		layer === 3
			? (Math.floor((12 * bitrate) / sampleRate) + padding) * 4
			: Math.floor(((samples / 8) * bitrate) / sampleRate) + padding
	const sideInfo = isV1 ? (mono ? 17 : 32) : mono ? 9 : 17
	return { bitrate, sampleRate, samples, length, sideInfo }
}

const readMp3Duration = async (
	source: MediaSource,
	start: number,
	searchForSync: boolean
): Promise<number | undefined> => {
	const data = await source.read(start, CHUNK_SIZE)
	let offset = 0
	let frame: Mp3Header | undefined
	for (; offset <= (searchForSync ? data.length - 4 : 0); offset++) {
		frame = parseMp3Header(data, offset)
		const next = offset + (frame?.length ?? 0)
		if (frame && (parseMp3Header(data, next) || (next >= data.length && start + data.length >= source.size))) {
			break
		}

		frame = undefined
	}

	if (!frame) {
		return undefined
	}

	const xing = offset + 4 + frame.sideInfo
	if (startsWith(data, 'Xing', xing) || startsWith(data, 'Info', xing)) {
		const flags = data.length >= xing + 12 ? data.readUInt32BE(xing + 4) : 0
		if (flags & 1) {
			return (data.readUInt32BE(xing + 8) * frame.samples) / frame.sampleRate
		}
	}

	const vbri = offset + 4 + 32
	if (startsWith(data, 'VBRI', vbri) && data.length >= vbri + 18) {
		return (data.readUInt32BE(vbri + 14) * frame.samples) / frame.sampleRate
	}

	const end =
		source.size >= 128 && startsWith(await source.read(source.size - 128, 3), 'TAG') ? source.size - 128 : source.size
	const audioBytes = end - start - offset
	return audioBytes > 0 ? (audioBytes * 8) / frame.bitrate : undefined
}

const MAX_ID3_TAGS = 4
const skipId3Tags = async (source: MediaSource): Promise<number> => {
	let offset = 0
	for (let i = 0; i < MAX_ID3_TAGS; i++) {
		const header = await source.read(offset, 10)
		if (header.length < 10 || !startsWith(header, 'ID3')) {
			break
		}

		const size = ((header[6] ?? 0) << 21) | ((header[7] ?? 0) << 14) | ((header[8] ?? 0) << 7) | (header[9] ?? 0)
		const hasFooter = ((header[5] ?? 0) & 16) !== 0
		offset += 10 + size + (hasFooter ? 10 : 0)
	}

	return offset
}

const MP4_TOP_LEVEL_BOXES = new Set(['ftyp', 'moov', 'mdat', 'free', 'skip', 'wide', 'pnot'])
const readAudioDuration = async (source: MediaSource): Promise<number | undefined> => {
	const head = await source.read(0, 16)
	let duration: number | undefined
	if (startsWith(head, 'OggS')) {
		duration = await readOggDuration(source)
	} else if (startsWith(head, 'RIFF') && startsWith(head, 'WAVE', 8)) {
		duration = await readWavDuration(source)
	} else if (startsWith(head, '#!AMR-WB\n')) {
		duration = await readAmrDuration(source, 9, AMR_WB_FRAME_SIZES)
	} else if (startsWith(head, '#!AMR\n')) {
		duration = await readAmrDuration(source, 6, AMR_NB_FRAME_SIZES)
	} else if (MP4_TOP_LEVEL_BOXES.has(head.toString('latin1', 4, 8))) {
		duration = await readMp4Duration(source)
	} else {
		const start = await skipId3Tags(source)
		const frame = await source.read(start, 4)
		if (startsWith(frame, 'fLaC')) {
			duration = await readFlacDuration(source, start)
		} else if (isAdtsHeader(await source.read(start, 7))) {
			duration = await readAdtsDuration(source, start)
		} else if (start > 0 || parseMp3Header(frame, 0)) {
			duration = await readMp3Duration(source, start, start > 0)
		}
	}

	return duration !== undefined && Number.isFinite(duration) && duration > 0 && duration <= 4294967295
		? duration
		: undefined
}

const MAX_AUDIO_STREAM_BYTES = 64 * 1024 * 1024

const readAudioDurationSafely = async (source: MediaSource): Promise<number | undefined> => {
	try {
		return await readAudioDuration(source)
	} catch (error) {
		if (error instanceof RangeError) {
			return undefined
		}

		throw error
	}
}

/** duración en segundos de un audio (Buffer, ruta o stream) sin dependencias */
export async function getAudioDuration(buffer: Buffer | string | Readable): Promise<number | undefined> {
	if (Buffer.isBuffer(buffer)) {
		return readAudioDurationSafely(bufferSource(buffer))
	}

	if (typeof buffer === 'string') {
		const file = await fs.open(buffer, 'r')
		try {
			return await readAudioDurationSafely(await fileSource(file))
		} finally {
			await file.close()
		}
	}

	const chunks: Buffer[] = []
	let length = 0
	for await (const chunk of buffer) {
		const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
		length += data.length
		if (length > MAX_AUDIO_STREAM_BYTES) {
			return undefined
		}

		chunks.push(data)
	}

	return readAudioDurationSafely(bufferSource(Buffer.concat(chunks)))
}

/** duración y dimensiones de un video MP4/MOV desde la caja moov, sin ffmpeg */
export async function getVideoMetadata(input: string | Buffer): Promise<VideoMetadata | undefined> {
	const file = typeof input === 'string' ? await fs.open(input, 'r') : undefined
	try {
		const source = file ? await fileSource(file) : bufferSource(input as Buffer)
		const budget = newMp4BoxBudget()
		const moov = (await readMp4Boxes(source, 0, source.size, budget)).find(box => box.type === 'moov')
		if (!moov) {
			return undefined
		}

		const moovChildren = await readMp4Boxes(source, moov.start, moov.end, budget)
		const metadata: VideoMetadata = {}
		const mvhd = await readMp4TimedHeader(
			source,
			moovChildren.find(box => box.type === 'mvhd')
		)
		if (mvhd) {
			const seconds = Math.ceil(mvhd.duration / mvhd.timescale)
			if (seconds <= 0xffffffff) {
				metadata.seconds = seconds
			}
		}

		for (const trak of moovChildren.filter(box => box.type === 'trak')) {
			const trakChildren = await readMp4Boxes(source, trak.start, trak.end, budget)
			const mdia = trakChildren.find(box => box.type === 'mdia')
			const hdlr = mdia && (await readMp4Boxes(source, mdia.start, mdia.end, budget)).find(box => box.type === 'hdlr')
			const tkhd = trakChildren.find(box => box.type === 'tkhd')
			if (!hdlr || !tkhd) {
				continue
			}

			const handlerType = (await readMp4BoxData(source, hdlr, 12)).toString('latin1', 8, 12)
			if (handlerType !== 'vide') {
				continue
			}

			const data = await readMp4BoxData(source, tkhd, 96)
			const isV1 = data[0] === 1
			const matrixOffset = isV1 ? 52 : 40
			if ((data[0] !== 0 && !isV1) || data.length < matrixOffset + 44) {
				continue
			}

			const width = Math.round(data.readUInt32BE(matrixOffset + 36) / 0x10000)
			const height = Math.round(data.readUInt32BE(matrixOffset + 40) / 0x10000)
			if (!width || !height) {
				continue
			}

			const isRotated = data.readInt32BE(matrixOffset) === 0 && data.readInt32BE(matrixOffset + 16) === 0
			metadata.width = isRotated ? height : width
			metadata.height = isRotated ? width : height
			break
		}

		return metadata.seconds || metadata.width ? metadata : undefined
	} finally {
		await file?.close()
	}
}

export const isWebp = (buffer: Buffer): boolean =>
	buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP'

/** true si el WebP trae animación (VP8X con flag, ANIM o ANMF) */
export const isAnimatedWebp = (buffer: Buffer): boolean => {
	let offset = 12
	while (offset + 8 <= buffer.length) {
		const chunk = buffer.toString('ascii', offset, offset + 4)
		const size = buffer.readUInt32LE(offset + 4)
		if (chunk === 'ANIM' || chunk === 'ANMF') {
			return true
		}

		if (chunk === 'VP8X' && offset + 8 < buffer.length && (buffer[offset + 8] ?? 0) & 0x02) {
			return true
		}

		const next = offset + 8 + size + (size % 2)
		if (next <= offset) {
			return false
		}

		offset = next
	}

	return false
}

export const isAnimatedWebpFile = async (filePath: string): Promise<boolean> => {
	const file = await fs.open(filePath, 'r')
	try {
		const header = Buffer.alloc(64)
		const { bytesRead } = await file.read(header, 0, header.length, 0)
		return isAnimatedWebp(header.subarray(0, bytesRead))
	} finally {
		await file.close()
	}
}

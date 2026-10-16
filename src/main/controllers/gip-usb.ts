/**
 * Xbox controllers read directly over USB with Microsoft's Game Input Protocol (GIP), for the
 * wired controllers that macOS has no driver for. macOS does not surface a GIP controller as a
 * HID device or to the Gamepad API, so neither the HID source nor the renderer ever see it; this
 * source talks to the raw USB interface instead.
 *
 * A GIP controller stays silent until it is sent the power-on command, after which it streams the
 * same 0x20 input reports the HID source already decodes, so the report parsing is shared with
 * xbox-report. The report handling was confirmed on a wired Xbox Series controller on macOS.
 *
 * This covers genuine Microsoft controllers and the many licensed makers (PowerA, etc.) that use
 * GIP under their own USB vendor id. Controllers that gate input behind the GIP security handshake
 * (some newer third-party pads) are not handled here.
 */
import { EventEmitter } from 'node:events'
import { WebUSB } from 'usb'
import { GAMEPAD_AXES } from './gamepad.js'
import { createXboxState, parseXboxReport, xboxInput, GIP_POWER_ON, GIP_LED_ON, GIP_LED_OFF, XBOX_BUTTONS } from './xbox-report.js'
import type { ControllerInfo, ControllerSource, ControllerSourceEvents } from './types.js'

/** The USB device class a GIP controller presents: vendor-specific, GIP's subclass and protocol */
const GIP_INTERFACE_CLASS = 0xff
const GIP_INTERFACE_SUBCLASS = 0x47
const GIP_INTERFACE_PROTOCOL = 0xd0

/** The interrupt IN endpoint never carries more than a 64-byte report */
const REPORT_LENGTH = 64

const SCAN_INTERVAL = 2000
/**
 * A GIP controller sends an input report only when something changes, so holding a button or
 * resting the sticks produces silence on the wire. The engine and UI, though, expect a controller
 * to keep re-reporting its state like a polled gamepad: the last input is what drives the camera,
 * and a controller that goes quiet is shown as "not responding" and has its camera stopped. So the
 * last decoded state is re-emitted on this interval, matching the ~20ms cadence of the DJI source,
 * rather than only when a report arrives. Silence is normal here; only a vanished device is lost.
 */
const EMIT_INTERVAL = 20
/** How long to wait after a transient read error before trying again, so it is not a tight loop */
const TRANSIENT_RETRY = 50

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

// TEMP DIAGNOSTIC
const GIP_COMMAND_INPUT_DEBUG = 0x20

interface GipEndpoints {
	interfaceNumber: number
	inEndpoint: number
	outEndpoint: number | undefined
}

interface Attached {
	info: ControllerInfo
	device: USBDevice
	usb: { vendorId: number; productId: number }
	/** The interrupt OUT endpoint, for commands such as turning the LED off on teardown */
	outEndpoint: number | undefined
	stop: () => void
}

/** The GIP interface and its interrupt endpoints, if this device exposes one */
function findGipInterface(device: USBDevice): GipEndpoints | undefined {
	const config = device.configuration
	if (!config) return undefined
	for (const iface of config.interfaces) {
		const alt = iface.alternate
		if (
			alt.interfaceClass !== GIP_INTERFACE_CLASS ||
			alt.interfaceSubclass !== GIP_INTERFACE_SUBCLASS ||
			alt.interfaceProtocol !== GIP_INTERFACE_PROTOCOL
		) {
			continue
		}
		let inEndpoint: number | undefined
		let outEndpoint: number | undefined
		for (const ep of alt.endpoints) {
			if (ep.type !== 'interrupt') continue
			if (ep.direction === 'in') inEndpoint ??= ep.endpointNumber
			else outEndpoint ??= ep.endpointNumber
		}
		if (inEndpoint !== undefined) {
			return { interfaceNumber: iface.interfaceNumber, inEndpoint, outEndpoint }
		}
	}
	return undefined
}

/** A stable id for the controller: its serial where it has one, otherwise its USB ids and which one */
function controllerId(device: USBDevice, nth: number): string {
	if (device.serialNumber) return `gip:${device.serialNumber}`
	const model = `${device.vendorId.toString(16)}:${device.productId.toString(16)}`
	return `gip:${model}#${nth}`
}

function cleanName(device: USBDevice): string {
	return device.productName?.trim() || 'Xbox Controller'
}

/** Whether a failed transfer means the device is physically gone, rather than a transient cancel */
function isDeviceGone(err: unknown): boolean {
	const message = String(err).toLowerCase()
	return message.includes('no_device') || message.includes('no device') || message.includes('disconnected')
}

/**
 * Finds Xbox/GIP controllers over raw USB, powers them on, and reports their sticks and buttons.
 * Pads it handles are reported as claimed so the Gamepad API source leaves them alone.
 */
export class GipUsbSource extends EventEmitter<ControllerSourceEvents> implements ControllerSource {
	readonly #usb = new WebUSB({ allowAllDevices: true })
	readonly #attached = new Map<string, Attached>()
	readonly #opening = new Set<string>()
	/** Controllers another source (direct HID) already handles, by USB id, so none is driven twice */
	#isClaimed: (vendorId: number, productId: number) => boolean = () => false
	#scan: ReturnType<typeof setTimeout> | undefined
	#stopped = true

	/** Let another source, such as direct HID, take over controllers it handles itself */
	setClaimCheck(check: (vendorId: number, productId: number) => boolean): void {
		this.#isClaimed = check
	}

	/** Whether a controller with these USB ids is being handled here */
	claims(vendorId: number, productId: number): boolean {
		for (const a of this.#attached.values()) {
			if (a.usb.vendorId === vendorId && a.usb.productId === productId) return true
		}
		return false
	}

	start(): void {
		this.#stopped = false
		void this.#search()
	}

	async stop(): Promise<void> {
		this.#stopped = true
		clearTimeout(this.#scan)
		await Promise.all([...this.#attached.keys()].map((id) => this.#detach(id)))
	}

	async #search(): Promise<void> {
		if (this.#stopped) return
		try {
			await this.#scanOnce()
		} catch {
			// Try again on the next scan
		}
		if (!this.#stopped) this.#scan = setTimeout(() => void this.#search(), SCAN_INTERVAL)
	}

	async #scanOnce(): Promise<void> {
		const devices = await this.#usb.getDevices()
		const seen = new Set([...this.#attached.keys()])
		const countByModel = new Map<string, number>()

		for (const device of devices) {
			const model = `${device.vendorId}:${device.productId}`
			const nth = countByModel.get(model) ?? 0
			countByModel.set(model, nth + 1)
			const id = controllerId(device, nth)
			if (seen.has(id) || this.#opening.has(id)) continue
			if (this.#isClaimed(device.vendorId, device.productId)) continue

			// Only commit to opening a device once it looks like a GIP controller
			if (!this.#looksLikeGip(device)) continue
			this.#opening.add(id)
			void this.#open(id, device).finally(() => this.#opening.delete(id))
		}
	}

	/**
	 * A quick check before opening: the device, or one of its interfaces, carries GIP's class.
	 * The interface descriptors are only readable once configured, so fall back to the device
	 * class, which a GIP controller also sets to vendor-specific.
	 */
	#looksLikeGip(device: USBDevice): boolean {
		try {
			if (device.configuration && findGipInterface(device)) return true
		} catch {
			// Configuration not readable yet; fall back to the device-level class
		}
		return device.deviceClass === GIP_INTERFACE_CLASS && device.deviceProtocol === GIP_INTERFACE_PROTOCOL
	}

	/**
	 * Select a configuration if the device has none. On macOS the configuration getter throws on a
	 * freshly opened GIP device until it is configured, so a throw is treated as "needs configuring".
	 */
	async #ensureConfigured(device: USBDevice): Promise<void> {
		let configured: boolean
		try {
			configured = device.configuration !== null
		} catch {
			configured = false
		}
		if (!configured) await device.selectConfiguration(1)
	}

	async #open(id: string, device: USBDevice): Promise<void> {
		try {
			await device.open()
			await this.#ensureConfigured(device)
		} catch {
			// Another app may hold it, or it went away mid-scan; try again next scan
			await device.close().catch(() => undefined)
			return
		}

		const endpoints = findGipInterface(device)
		if (!endpoints) {
			await device.close().catch(() => undefined)
			return
		}

		try {
			await device.claimInterface(endpoints.interfaceNumber)
		} catch {
			await device.close().catch(() => undefined)
			return
		}

		if (this.#stopped) {
			await device.close().catch(() => undefined)
			return
		}

		const info: ControllerInfo = {
			id,
			kind: 'gamepad',
			name: cleanName(device),
			axes: GAMEPAD_AXES,
			buttons: XBOX_BUTTONS,
		}

		let running = true
		const attached: Attached = {
			info,
			device,
			usb: { vendorId: device.vendorId, productId: device.productId },
			outEndpoint: endpoints.outEndpoint,
			stop: () => {
				running = false
			},
		}
		this.#attached.set(id, attached)
		this.emit('connected', info)

		// Power the controller on; without this it lights up but never reports
		if (endpoints.outEndpoint !== undefined) {
			await device.transferOut(endpoints.outEndpoint, GIP_POWER_ON).catch(() => undefined)
			// Light the Xbox button; the controller forgets this on every reconnect, so set it here
			await device.transferOut(endpoints.outEndpoint, GIP_LED_ON).catch(() => undefined)
		}

		void this.#readLoop(attached, endpoints.inEndpoint, () => running)
	}

	/**
	 * Read reports until the device goes away or the source stops, and re-emit the current state on
	 * a timer. A GIP controller reports only on change, so the read loop just keeps `state` current
	 * while the emit timer repeats it at a steady cadence, as the engine and UI expect. The timer
	 * stops only when the device is gone or the source is stopping, so a quiet controller is never
	 * reported lost; that is left to a failed read.
	 */
	async #readLoop(attached: Attached, inEndpoint: number, running: () => boolean): Promise<void> {
		const id = attached.info.id
		const state = createXboxState()
		const emit = setInterval(() => {
			if (running() && !this.#stopped) this.emit('input', id, xboxInput(state))
		}, EMIT_INTERVAL)

		let goneForGood = false
		while (running() && !this.#stopped && !goneForGood) {
			let result: USBInTransferResult
			try {
				result = await attached.device.transferIn(inEndpoint, REPORT_LENGTH)
			} catch (err) {
				// A read that is cancelled or times out is transient (e.g. the device was briefly
				// touched by a scan); only a vanished device ends the loop.
				if (isDeviceGone(err)) goneForGood = true
				else await delay(TRANSIENT_RETRY)
				continue
			}
			if (!running() || this.#stopped) break
			if (result.status === 'stall') {
				await attached.device.clearHalt('in', inEndpoint).catch(() => undefined)
				continue
			}
			if (result.status !== 'ok' || !result.data || result.data.byteLength === 0) continue

			const data = Buffer.from(result.data.buffer, result.data.byteOffset, result.data.byteLength)
			// TEMP DIAGNOSTIC: log every report's command byte and the raw button field
			if (data[0] === GIP_COMMAND_INPUT_DEBUG) {
				console.log('[gip] input report', data.subarray(0, 8).toString('hex'))
			} else {
				console.log('[gip] other report', data[0]?.toString(16), 'len', data.length)
			}
			// The emit timer carries the state on; the read only keeps it current
			parseXboxReport(data, state)
		}
		clearInterval(emit)
		if (this.#attached.has(id)) void this.#gone(id)
	}

	async #gone(id: string): Promise<void> {
		if (!this.#attached.has(id)) return
		this.emit('lost', id)
		await this.#detach(id)
		this.emit('disconnected', id)
	}

	async #detach(id: string): Promise<void> {
		const attached = this.#attached.get(id)
		if (!attached) return
		this.#attached.delete(id)
		attached.stop()
		// Turn the Xbox button LED off; the controller keeps it lit otherwise. Harmless if the
		// device is already gone (a physical disconnect), where the transfer simply fails.
		if (attached.outEndpoint !== undefined) {
			await attached.device.transferOut(attached.outEndpoint, GIP_LED_OFF).catch(() => undefined)
		}
		await attached.device.close().catch(() => undefined)
	}
}

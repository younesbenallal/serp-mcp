// The background Chrome: a dedicated profile running headless, shared by every server process on the machine.
import { chromium, type Browser } from "playwright-core"
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { existsSync, mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { homedir, platform } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

export const HOME = process.env.SERP_MCP_HOME ?? join(homedir(), ".serp-mcp")
const PROFILE = join(HOME, "chrome-profile")
const PORT = Number(process.env.SERP_MCP_PORT ?? 9555)
const ENDPOINT = `http://127.0.0.1:${PORT}`
const IDLE_CLOSE = 10 * 60_000

const CHROME_PATHS: Record<string, string[]> = {
	darwin: ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium"],
	linux: ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"],
	win32: [
		`${process.env.PROGRAMFILES}\\Google\\Chrome\\Application\\chrome.exe`,
		`${process.env["PROGRAMFILES(X86)"]}\\Google\\Chrome\\Application\\chrome.exe`,
		`${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
	],
}

function chromePath() {
	const found = process.env.CHROME_PATH ?? CHROME_PATHS[platform()]?.find((p) => existsSync(p))
	if (!found) throw new Error("Google Chrome not found. Set CHROME_PATH to the Chrome executable.")
	return found
}

// Headless Chrome says "HeadlessChrome" in its user agent, and Google answers that with a CAPTCHA.
function userAgent(chrome: string) {
	const major = spawnSync(chrome, ["--version"]).stdout?.toString().match(/(\d+)\./)?.[1] ?? "140"
	const os = { darwin: "Macintosh; Intel Mac OS X 10_15_7", win32: "Windows NT 10.0; Win64; x64" }[platform() as string] ?? "X11; Linux x86_64"
	return `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`
}

// Headless Chrome reports an 800x600 screen behind its 1440x900 window, an impossible pair that bot checks look for.
const SCREEN = platform() === "darwin" ? "{0,0 3456x2234 devicePixelRatio=2 workAreaTop=74}" : "{0,0 1920x1080}"

let child: ChildProcess | undefined
let connecting: Promise<Browser> | undefined
let idle: ReturnType<typeof setTimeout> | undefined

function launch(headless: boolean, url?: string) {
	const chrome = chromePath()
	mkdirSync(PROFILE, { recursive: true })
	const args = [
		`--remote-debugging-port=${PORT}`,
		`--user-data-dir=${PROFILE}`,
		"--no-first-run",
		"--no-default-browser-check",
		// Same cookie encryption in headless and visible mode, and no keychain prompt.
		"--use-mock-keychain",
		"--password-store=basic",
		"--window-size=1440,900",
		`--user-agent=${userAgent(chrome)}`,
		...(headless ? ["--headless", `--screen-info=${SCREEN}`] : []),
		...(url ? [url] : []),
	]
	return spawn(chrome, args, { stdio: "ignore" })
}

async function connect() {
	const running = await fetch(`${ENDPOINT}/json/version`).then(
		() => true,
		() => false,
	)
	if (running)
		return chromium.connectOverCDP(ENDPOINT).catch(() => {
			throw new Error(`Could not drive the Chrome on port ${PORT}. If its window is open (bun run open), close it with Cmd+Q, then retry.`)
		})
	child = launch(true)
	for (let i = 0; i < 60; i++) {
		await sleep(250)
		const browser = await chromium.connectOverCDP(ENDPOINT).catch(() => null)
		if (browser) return browser
	}
	throw new Error(`Chrome did not open its debugging port ${PORT}.`)
}

function browser() {
	connecting ??= connect().then(
		(b) => {
			b.on("disconnected", () => (connecting = undefined))
			return b
		},
		(error) => {
			connecting = undefined
			throw error
		},
	)
	return connecting
}

// A background tab: Playwright's newPage() opens a window, and on macOS that brings a visible Chrome to the front.
export async function newTab() {
	const b = await browser()
	const created = b.contexts()[0]!.waitForEvent("page")
	const cdp = await b.newBrowserCDPSession()
	await cdp.send("Target.createTarget", { url: "about:blank", background: true })
	await cdp.detach()
	return created
}

// A Chrome this process started closes after a while without searches, and when the process exits.
export function touch() {
	clearTimeout(idle)
	idle = setTimeout(() => child?.kill(), IDLE_CLOSE).unref()
}
process.on("exit", () => child?.kill())
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => process.exit(0))

export async function closeChrome() {
	const running = await chromium.connectOverCDP(ENDPOINT).catch(() => null)
	if (!running) return false
	const cdp = await running.newBrowserCDPSession()
	await cdp.send("Browser.close").catch(() => {})
	await sleep(500)
	return true
}

// After a CAPTCHA, searches stop for an hour instead of hitting Google again, which would deepen the block.
const BLOCKED = join(HOME, "blocked")
export const blocked = () => Date.now() - (statSync(BLOCKED, { throwIfNoEntry: false })?.mtimeMs ?? 0) < 60 * 60_000
export const markBlocked = () => writeFileSync(BLOCKED, "")

// Opens the same profile in a visible window, to solve a CAPTCHA, sign in to Google or answer the cookie banner.
export async function openVisible() {
	await closeChrome()
	rmSync(BLOCKED, { force: true })
	const visible = launch(false, "https://www.google.com/search?q=google")
	// On macOS, Chrome keeps running after its last window closes: quit it then, so searches go back to headless.
	let opened = false
	const watch = setInterval(async () => {
		const targets = await fetch(`${ENDPOINT}/json/list`)
			.then((r) => r.json() as Promise<{ type: string }[]>)
			.catch(() => null)
		const pages = targets?.some((t) => t.type === "page")
		if (pages) opened = true
		else if (targets && opened) visible.kill()
	}, 1000)
	await new Promise((resolve) => visible.on("exit", resolve))
	clearInterval(watch)
}

// One search at a time on the machine, with a pause between searches, whatever the number of server processes.
const LOCK = join(HOME, "search.lock")
const LAST = join(HOME, "last-search")

export async function exclusive<T>(fn: () => Promise<T>, pause = 2000) {
	mkdirSync(HOME, { recursive: true })
	for (;;) {
		try {
			writeFileSync(LOCK, String(process.pid), { flag: "wx" })
			break
		} catch {
			const age = Date.now() - (statSync(LOCK, { throwIfNoEntry: false })?.mtimeMs ?? Date.now())
			if (age > 120_000) rmSync(LOCK, { force: true })
			else await sleep(300)
		}
	}
	try {
		const last = statSync(LAST, { throwIfNoEntry: false })?.mtimeMs ?? 0
		await sleep(Math.max(0, last + pause + Math.random() * pause - Date.now()))
		return await fn()
	} finally {
		if (existsSync(LAST)) utimesSync(LAST, new Date(), new Date())
		else writeFileSync(LAST, "")
		rmSync(LOCK, { force: true })
	}
}

/**
 * remix.ts — this game's connection to Remix. The game owns this file: read
 * it, keep it, change it when the game needs something else.
 *
 * Three.js draws the game. This file does only what a page cannot know on its
 * own: the host's game info and level, one game over per run, Play Again, the
 * player's sound levels, the safe area, pointer lock, Assets tab registrations,
 * the player's place across Studio's reloads and the authored data Studio can
 * change while the creator plays.
 *
 * Remix injects its host SDK (window.RemixSDK) into every game before this
 * code runs, and that SDK has already told the host the game loaded; never
 * post a raw `ready` or `game_over` beside it. Nothing here runs on import (the
 * Assets tab imports asset modules, and so this file, into its own page).
 * Call remix.ready() at the top of game-main.ts, before any await.
 */
import type {
  AchievementsApi,
  CodesApi,
  LeaderboardApi,
  SavesApi,
  StorageApi,
} from '@remix-gg/three'
import type { Object3D } from 'three'

// Local geometry helpers; no dependency or work at import time.
/** Geometry is in CSS pixels relative to the game viewport, never device pixels. */
export type ContentRect = { x: number; y: number; width: number; height: number }
export type ContentInsets = { top: number; right: number; bottom: number; left: number }
export type ContentExclusion = ContentRect & { id: string; kind: 'control' | 'cutout' }

/** Additive to the legacy rectangular contentSafeAreaInset. Exclusions include padding. */
export type ContentLayout = {
  viewport: { width: number; height: number }
  safeAreaInset: ContentInsets
  exclusions: ContentExclusion[]
}

export const CONTENT_CONTROL_PADDING = 8
export const EMPTY_CONTENT_INSETS: ContentInsets = { top: 0, right: 0, bottom: 0, left: 0 }

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)
const nonnegative = (n: unknown): n is number => finite(n) && n >= 0
const validInsets = (v: unknown): v is ContentInsets => {
  if (!v || typeof v !== 'object') return false
  const i = v as ContentInsets
  return [i.top, i.right, i.bottom, i.left].every(nonnegative)
}

export function isContentLayout(value: unknown): value is ContentLayout {
  if (!value || typeof value !== 'object') return false
  const v = value as ContentLayout
  return !!v.viewport && finite(v.viewport.width) && v.viewport.width > 0 &&
    finite(v.viewport.height) && v.viewport.height > 0 && validInsets(v.safeAreaInset) &&
    Array.isArray(v.exclusions) && v.exclusions.length <= 100 && v.exclusions.every((r) =>
      !!r && typeof r.id === 'string' && (r.kind === 'control' || r.kind === 'cutout') &&
      [r.x, r.y, r.width, r.height].every(nonnegative))
}

/** Host helper: pad hit targets once, then clip them to the viewport. */
export function createContentLayout(
  layout: ContentLayout,
  padding = CONTENT_CONTROL_PADDING,
): ContentLayout {
  const { width, height } = layout.viewport
  const pad = nonnegative(padding) ? padding : CONTENT_CONTROL_PADDING
  return {
    viewport: { width, height },
    safeAreaInset: { ...layout.safeAreaInset },
    exclusions: layout.exclusions.filter((r) => r.width > 0 && r.height > 0).map((r) => {
      const x = Math.max(0, Math.min(width, r.x - pad))
      const y = Math.max(0, Math.min(height, r.y - pad))
      return { ...r, x, y,
        width: Math.max(0, Math.min(width, r.x + r.width + pad) - x),
        height: Math.max(0, Math.min(height, r.y + r.height + pad) - y),
      }
    }).filter((r) => r.width > 0 && r.height > 0),
  }
}

/** New games opt in here; old hosts fall back to their full edge inset. */
export function resolveContentLayout(
  info: { contentLayout?: unknown; contentSafeAreaInset?: ContentInsets } | null | undefined,
  viewport: { width: number; height: number },
): ContentLayout {
  const width = finite(viewport.width) && viewport.width > 0 ? viewport.width : 1
  const height = finite(viewport.height) && viewport.height > 0 ? viewport.height : 1
  const source = info?.contentLayout
  if (!isContentLayout(source)) return {
    viewport: { width, height },
    safeAreaInset: validInsets(info?.contentSafeAreaInset)
      ? { ...info.contentSafeAreaInset } : { ...EMPTY_CONTENT_INSETS },
    exclusions: [],
  }
  const sx = width / source.viewport.width
  const sy = height / source.viewport.height
  return {
    viewport: { width, height },
    safeAreaInset: {
      top: source.safeAreaInset.top * sy, right: source.safeAreaInset.right * sx,
      bottom: source.safeAreaInset.bottom * sy, left: source.safeAreaInset.left * sx,
    },
    exclusions: source.exclusions.map((r) => ({ ...r,
      x: r.x * sx, y: r.y * sy, width: r.width * sx, height: r.height * sy,
    })),
  }
}

/** HUD and touch targets use this; background art remains full bleed. */
export function isContentRectSafe(rect: ContentRect, layout: ContentLayout): boolean {
  if (![rect.x, rect.y, rect.width, rect.height].every(finite) || rect.width <= 0 || rect.height <= 0) return false
  const i = layout.safeAreaInset
  if (rect.x < i.left || rect.y < i.top ||
    rect.x + rect.width > layout.viewport.width - i.right ||
    rect.y + rect.height > layout.viewport.height - i.bottom) return false
  return !layout.exclusions.some((r) => rect.x < r.x + r.width && rect.x + rect.width > r.x &&
    rect.y < r.y + r.height && rect.y + rect.height > r.y)
}



export type SafeArea = { top: number; right: number; bottom: number; left: number }
/** Avatar colors are CSS strings. Unions may gain values: draw an unknown one like the closest. */
export type AvatarStop = { offset: string; color: string; opacity?: string }
export type AvatarFill =
  | { kind: 'solid'; color: string }
  | { kind: 'gradient'; bottom: string; top: string }
  | { kind: 'holographic'; stops: AvatarStop[]; x1: string; y1: string; x2: string; y2: string }
/** The gold kinds carry no colors: draw them as gold. */
export type AvatarBackground =
  | AvatarFill
  | { kind: 'gold-radial'; color: string; stops: AvatarStop[]; cx: string; cy: string; fx: string; fy: string; r: string }
  | { kind: 'season-one' | 'season-one-blue' | 'season-one-gray'; baseBottom: string; baseTop: string }
  | { kind: 'season-one-gold' | 'level-up-gold' }
export type AvatarRarity = 'normal' | 'gold' | 'holographic'
/** A player's Remix avatar, to draw them as their character. eyeStyle/mouthStyle 'none' means none. */
export type AvatarTraits = {
  seed: string; rollType: 'normal' | 'rare' | 'fallback'; dimension: '2d' | '2.5d'; bodyType: 'neck' | 'noNeck'
  bgGradient: AvatarBackground; bodyFill: AvatarFill; outlineGradient: AvatarFill
  clothing: 'none' | 'neo' | 'smith' | 'shirt' | 'suit' | 'john-wick-suit'; clothingColor: string
  eyeStyle: 'none' | 'vertical' | 'horizontal' | 'x' | 'plus'; eyeColor: string
  mouthStyle: 'none' | 'default'; mouthColor: string; hair: 'none' | 'bangs'; teeth: 'none' | 'buck' | 'fangs'
  hasMustache: boolean; /** john-wick-suit only */ dog?: boolean
  rarity: { background: AvatarRarity; body: AvatarRarity; outline: AvatarRarity }
}
/** avatarTraits is absent for players without a Remix avatar: keep a fallback look. */
export type Player = {
  id: string; name: string; purchasedItems: string[]; imageUrl?: string; avatarTraits?: AvatarTraits
}
export type LevelStars = 1 | 2 | 3
/** One level attempt: 1-based levelIndex; stars 0 means failed, 1–3 completed. */
export type LevelAttempt = { levelIndex: number; stars: 0 | LevelStars }
export type HapticType = 'light' | 'medium' | 'hard' | 'success' | 'error'

export type GameInfo = {
  player: Player
  players: Player[]
  /** 'feed' means one card in a scrolling feed: be legible at a glance. */
  viewContext: 'feed' | 'full_screen' | 'challenge' | 'tournament'
  contentSafeAreaInset: SafeArea
  contentLayout?: ContentLayout
  initialGameState: { id: string; gameState: Record<string, unknown> } | null
  /** Level games only. The host owns level selection, unlocks and best stars. */
  levelBased?: {
    levelCount: number
    progress: {
      currentLevelIndex: number
      highestUnlockedLevel: number
      levelStars: Record<string, LevelStars>
    }
  }
}

/** Realtime multiplayer rooms; the multiplayer reference explains how to use them. */
export type RealtimePeer = {
  userId: string
  username: string
  pfp: string | null
  joinedAt: string | null
}
export type RealtimeEndReason = 'left' | 'expired' | 'offline' | 'closed' | 'kicked'
export type RealtimeSendOptions = { reliable?: boolean }
export type RealtimePeerQuality = {
  rttMs: number | null
  lossPct: number | null
  relay: boolean | null
  dropped: number
  samples: number
}
export type RealtimeRoom = {
  readonly roomId: string
  readonly code: string
  readonly selfId: string
  /** True on the game's hosted server: send() reaches the server, messages come from 'server'. */
  readonly server: boolean
  readonly hostUserId: string
  readonly isHost: boolean
  readonly peers: RealtimePeer[]
  readonly ended: boolean
  readonly authorityId: string | null
  readonly isAuthority: boolean
  send(data: unknown, options?: RealtimeSendOptions): boolean
  sendTo(userId: string, data: unknown, options?: RealtimeSendOptions): boolean
  onMessage(callback: (fromUserId: string, data: unknown) => void): () => void
  onPeerJoin(callback: (peer: RealtimePeer) => void): () => void
  onPeerLeave(callback: (peer: RealtimePeer) => void): () => void
  onEnded(callback: (reason: RealtimeEndReason) => void): () => void
  onHostChange(callback: (hostUserId: string) => void): () => void
  electAuthority(): Promise<string>
  onAuthorityChange(callback: (authorityId: string | null) => void): () => void
  quality(userId: string): RealtimePeerQuality | null
  onQuality(callback: (userId: string, quality: RealtimePeerQuality) => void): () => void
  kick(userId: string): void
  onError(callback: (message: string) => void): () => void
  invite(): void
  leave(): void
}
/** What to draw of something remote: blend `from` toward `to` by `alpha`; on 'hold' keep the pose. */
export type RealtimePlaybackFrame<T> = {
  from: T | null
  to: T | null
  alpha: number
  mode: 'empty' | 'early' | 'between' | 'ahead' | 'hold'
  span: number
  time: number
}
export type RealtimePlayback<T> = {
  /** A state and the time it was true on its sender's clock (seconds). */
  push(time: number, state: T, now?: number): boolean
  frame(now?: number): RealtimePlaybackFrame<T>
  reset(): void
  silence(now?: number): number
}
export type RealtimePacer = {
  /** Every frame: has my state changed since the last one sent? Answers the time to stamp it with, or null. */
  due(changed: boolean, now?: number): { time: number; reliable: boolean } | null
  reset(): void
}
export type RealtimeRooms = {
  /** `{ public: true }`: list a room on the game's hosted server in Remix's Live Games. */
  createRoom(options?: { public?: boolean }): Promise<RealtimeRoom>
  joinRoom(code: string): Promise<RealtimeRoom>
  readonly room: RealtimeRoom | null
  onRoom(callback: (room: RealtimeRoom) => void): () => void
  onRoomError(callback: (error: { code: string; message: string }) => void): () => void
  /** Smooth remote motion: one playback per remote thing, a pacer for this player's own sends. */
  playback<T>(options?: { rate?: number; minIntervals?: number; maxIntervals?: number; maxExtrapolation?: number; outage?: number }): RealtimePlayback<T>
  pacer(options?: { rate?: number; idle?: number }): RealtimePacer
}

/** The part of the injected host SDK this file calls. */
export interface RemixHostSdk {
  ready(): Promise<GameInfo>
  onPlayAgain(callback: (data?: { levelIndex?: number }) => void): void
  onToggleMute(callback: (data: { isMuted: boolean }) => void): void
  onGameInfo(callback: (data: GameInfo) => void): void
  /**
   * The player's Sound menu: attaching tells the host this game's sound obeys
   * it. Absent on hosts that offer only mute.
   */
  readonly audio?: {
    attach(adapter: {
      channels: readonly ('music' | 'sfx')[]
      apply(settings: { master: number; muted: boolean; music: number; sfx: number }): void
    }): () => void
  }
  singlePlayer: {
    actions: {
      gameOver(data: { score: number; levelAttempt?: LevelAttempt }): void
      saveGameState(data: { gameState: Record<string, unknown> }): void
      hapticFeedback(type?: HapticType): void
    }
  }
  /** Absent on hosts that predate realtime rooms. */
  readonly realtime?: RealtimeRooms
  /**
   * The platform, for games that declare it in remix.json: named leaderboards,
   * the player's cloud files and JSON save slots, achievements the game
   * unlocks, and secret codes per player (`codes`: reveal one where it is
   * found, check a guess on the server). Types only (erased at build); absent
   * on hosts that predate them.
   */
  readonly leaderboards?: LeaderboardApi
  readonly storage?: StorageApi
  readonly saves?: SavesApi
  readonly achievements?: AchievementsApi
  readonly codes?: CodesApi
}

const NO_INSET: SafeArea = { top: 0, right: 0, bottom: 0, left: 0 }
const LOCAL_PLAYER: Player = { id: 'local', name: 'Player', purchasedItems: [] }
/** What a bare file opened without Remix gets, so it still boots. */
const STANDALONE: GameInfo = {
  player: LOCAL_PLAYER,
  players: [LOCAL_PLAYER],
  viewContext: 'full_screen',
  contentSafeAreaInset: NO_INSET,
  initialGameState: null,
}
/** A press this recent still justifies a pointer lock (the browser's own window). */
const LOCK_PRESS_MS = 5000
const GESTURES = ['pointerdown', 'keydown', 'touchend'] as const

let sdk: RemixHostSdk | null = null
let connecting: Promise<GameInfo> | null = null
let info: GameInfo | null = null
let over = false
let muted = false
/** The player's levels from the host's Sound menu, multiplied over the game's own mix. */
let levels = { master: 1, music: 1, sfx: 1 }
type Sound = { context: AudioContext; output: GainNode; music: GainNode; sfx: GainNode }
/** The graph itself; `sound` is what the game sees, whose music/sfx reads mark a channel used. */
let graph: Sound | null = null
let sound: Sound | null = null
/** Channels the game has routed a sound through, so the menu offers only sliders that work. */
const usedChannels = new Set<'music' | 'sfx'>()
let detachAudio: (() => void) | null = null
const playAgainListeners = new Set<(data?: { levelIndex?: number }) => void>()
const contentLayoutListeners = new Set<(layout: ContentLayout) => void>()
const notifyContentLayout = () => {
  for (const listener of [...contentLayoutListeners]) listener(remix.contentLayout)
}
const muteListeners = new Set<(muted: boolean) => void>()

function findSdk(): RemixHostSdk | null {
  const host = window as unknown as { RemixSDK?: RemixHostSdk; FarcadeSDK?: RemixHostSdk }
  return host.RemixSDK ?? host.FarcadeSDK ?? null
}

/** Remix loads the SDK before the game; a slower host gets two seconds before standalone play. */
function waitForSdk(timeoutMs = 2000): Promise<RemixHostSdk | null> {
  return new Promise((resolve) => {
    const deadline = performance.now() + timeoutMs
    const poll = () => {
      const found = findSdk()
      if (found || performance.now() >= deadline) resolve(found)
      else requestAnimationFrame(poll)
    }
    poll()
  })
}

function applyInfo(next: GameInfo): void {
  info = next
  notifyContentLayout()
  const inset = next.contentSafeAreaInset ?? NO_INSET
  for (const side of ['top', 'right', 'bottom', 'left'] as const)
    document.documentElement.style.setProperty(`--remix-safe-${side}`, `${inset[side]}px`)
}

function applyLevels(): void {
  if (!graph) return
  const now = graph.context.currentTime
  for (const [node, value] of [
    [graph.output, muted ? 0 : levels.master],
    [graph.music, levels.music],
    [graph.sfx, levels.sfx],
  ] as const) {
    // Ramp rather than snap: a hard gain step on a playing sound clicks.
    node.gain.cancelScheduledValues(now)
    node.gain.setValueAtTime(node.gain.value, now)
    node.gain.linearRampToValueAtTime(value, now + 0.05)
  }
}

function setMuted(next: boolean): void {
  const changed = next !== muted
  muted = next
  applyLevels()
  if (changed) for (const listener of [...muteListeners]) listener(next)
}

/** Offer the Sound menu once the game makes sound; re-offer as it routes music or effects. */
let advertising = false
let advertised: string | null = null
function advertiseAudio(): void {
  // One announcement per task, so reading music and sfx at boot offers the menu once.
  if (advertising) return
  advertising = true
  queueMicrotask(() => {
    advertising = false
    const host = sdk?.audio
    if (!sound || !host) return
    const channels = [...usedChannels]
    if (detachAudio && advertised === channels.join()) return
    detachAudio?.()
    detachAudio = null
    try {
      detachAudio = host.attach({
        channels,
        apply(settings) {
          levels = { master: settings.master, music: settings.music, sfx: settings.sfx }
          setMuted(settings.muted)
        },
      })
      advertised = channels.join()
    } catch {
      // Something else already attached an adapter: the host's mute still reaches this file.
    }
  })
}

function attach(host: RemixHostSdk): Promise<GameInfo> {
  sdk = host
  host.onGameInfo(applyInfo)
  host.onToggleMute((data) => setMuted(data.isMuted))
  host.onPlayAgain((data) => {
    over = false // a new run may report its own game over
    for (const listener of [...playAgainListeners]) listener(data)
  })
  advertiseAudio()
  return host.ready().then((answer) => {
    applyInfo(answer)
    return answer
  })
}

// ---- Pointer lock: the browser's, or a stand-in when an embedded view refuses it.

let lastPressAt = Number.NEGATIVE_INFINITY
let lockTarget: HTMLElement | null = null
let lockAttempt: Promise<boolean> | null = null
let lockPressed = false
let standIn = false
let announcedLock = false
let cursorBefore = ''
let watching = false
const lockListeners = new Set<(locked: boolean) => void>()
const lookListeners = new Set<(dx: number, dy: number) => void>()

// != null: iOS WebKit has no Pointer Lock API, so its pointerLockElement is undefined.
const reallyLocked = () => document.pointerLockElement != null
const isLocked = () => reallyLocked() || standIn
const userActive = () =>
  (navigator as { userActivation?: { isActive: boolean } }).userActivation?.isActive === true

function announceLock(): void {
  const next = isLocked()
  if (next === announcedLock) return
  announcedLock = next
  for (const listener of [...lockListeners]) listener(next)
}

function endStandIn(): void {
  if (!standIn) return
  standIn = false
  if (lockTarget) lockTarget.style.cursor = cursorBefore
  announceLock()
}

/** Ask the browser for the real lock: true once held, false however it says no. */
function askBrowser(target: HTMLElement): Promise<boolean> {
  if (document.pointerLockElement === target) return Promise.resolve(true)
  return new Promise((resolve) => {
    const settle = (held: boolean) => {
      document.removeEventListener('pointerlockchange', onChange)
      document.removeEventListener('pointerlockerror', onError)
      resolve(held)
    }
    const onChange = () => settle(document.pointerLockElement === target)
    const onError = () => settle(false)
    document.addEventListener('pointerlockchange', onChange)
    document.addEventListener('pointerlockerror', onError)
    try {
      // Newer browsers answer with a promise; older ones only with the events.
      const answer = target.requestPointerLock() as unknown as Promise<void> | undefined
      answer?.catch?.(() => settle(false))
    } catch {
      settle(false)
    }
  })
}

/** One lock attempt: the browser's lock, or the stand-in when a press asked for it. */
async function attemptLock(target: HTMLElement): Promise<boolean> {
  lockTarget = target
  if (await askBrowser(target)) return true
  if (!lockPressed) return false
  standIn = true
  cursorBefore = target.style.cursor
  target.style.cursor = 'none'
  announceLock()
  return true
}

function watchPointer(): void {
  if (watching) return
  watching = true
  document.addEventListener(
    'pointerdown',
    () => {
      lastPressAt = performance.now()
      // A stand-in asks again on every press: a real lock replaces it once granted.
      if (standIn && lockTarget && !reallyLocked()) void askBrowser(lockTarget)
    },
    true,
  )
  document.addEventListener('pointermove', (event) => {
    if (!isLocked() || (event.movementX === 0 && event.movementY === 0)) return
    for (const listener of [...lookListeners]) listener(event.movementX, event.movementY)
  })
  document.addEventListener('pointerlockchange', () => {
    if (reallyLocked() && standIn && lockTarget) {
      standIn = false // the real lock replaces the stand-in without a second announcement
      lockTarget.style.cursor = cursorBefore
    }
    announceLock()
  })
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') endStandIn()
  })
}

/** Remix Desktop's preview runtime; absent everywhere else. */
type StudioRuntime = {
  keepPlace(hook: { save(): unknown; restore(snapshot: unknown): void }, key: string): boolean
  /** Newer Studio runtimes only. */
  register?(id: string, registration: Editable): (() => void) | null
}

/** A value Studio can edit: a number, a switch, a #rrggbb color, a choice or a point. */
export type EditableValue = number | boolean | string | { x: number; y: number; z: number }

/** One property of an editable object: what it is, and how to read and change it live. */
export type EditableProperty = {
  kind: 'number' | 'boolean' | 'color' | 'enum' | 'vector3'
  min?: number
  max?: number
  choices?: readonly string[]
  get(): EditableValue
  set(value: EditableValue): void
}

/** An object or tunable the creator can change while playing, keyed by a stable id. */
export type Editable = {
  label: string
  /** What the creator sees it as, so Studio can match it to the screen. */
  object?: Object3D
  properties: Record<string, EditableProperty>
}

/** The authored data a game that declares the editor reads at boot (its scene.edit.json). */
export type SceneEdit = {
  entities: Record<string, { factory: string; properties: Record<string, EditableValue> }>
  parameters: Record<string, { value: EditableValue }>
}

let sceneEditRead = false
let sceneEdit: SceneEdit | null = null

export const remix = {
  /** Connects on the first call; resolves with the host's game info (a stand-in when standalone). */
  ready(): Promise<GameInfo> {
    if (!connecting) {
      watchPointer()
      window.addEventListener('resize', notifyContentLayout)
      const found = findSdk()
      connecting = found
        ? attach(found)
        : waitForSdk().then((late) => {
            if (late) return attach(late)
            applyInfo(STANDALONE)
            return STANDALONE
          })
    }
    return connecting
  },

  get info(): GameInfo | null {
    return info
  },

  /**
   * CSS pixels to keep clear of the notch and home indicator. Also set as
   * --remix-safe-top/right/bottom/left on <html> for DOM HUDs; it can change
   * after boot, so read it when you place things rather than once.
   */
  get safeArea(): SafeArea {
    return info?.contentSafeAreaInset ?? NO_INSET
  },

  /** Precise available space. Exclusions already include host padding; legacy hosts fall back to edge insets. */
  get contentLayout(): ContentLayout {
    return resolveContentLayout(info, { width: window.innerWidth, height: window.innerHeight })
  },

  isUiRectSafe(rect: ContentRect): boolean {
    return isContentRectSafe(rect, remix.contentLayout)
  },

  onContentLayout(listener: (layout: ContentLayout) => void): () => void {
    contentLayoutListeners.add(listener)
    if (info) listener(remix.contentLayout)
    return () => contentLayoutListeners.delete(listener)
  },

  /** End the run. The first call per run counts; Play Again re-arms it. Level games pass the attempt. */
  gameOver(score: number, level?: LevelAttempt): void {
    if (over) return
    over = true
    sdk?.singlePlayer.actions.gameOver(level ? { score, levelAttempt: level } : { score })
  },

  /** The host's Play Again, with the level to play in a level game. */
  onPlayAgain(listener: (data?: { levelIndex?: number }) => void): () => void {
    playAgainListeners.add(listener)
    return () => playAgainListeners.delete(listener)
  },

  get muted(): boolean {
    return muted
  },

  onMute(listener: (muted: boolean) => void): () => void {
    muteListeners.add(listener)
    return () => muteListeners.delete(listener)
  },

  /**
   * One AudioContext, made on first use. Connect music to `music`, other effects
   * to `sfx`, and anything else to `output`: all three follow the player's Sound
   * menu (Everything, Music, Game Sounds and Mute), so build no volume settings.
   */
  audio(): Sound {
    if (sound) return sound
    const context = new AudioContext()
    const output = context.createGain()
    const music = context.createGain()
    const sfx = context.createGain()
    output.gain.value = muted ? 0 : levels.master
    music.gain.value = levels.music
    sfx.gain.value = levels.sfx
    music.connect(output)
    sfx.connect(output)
    output.connect(context.destination)
    graph = { context, output, music, sfx }
    const channel = (name: 'music' | 'sfx', node: GainNode) => () => {
      if (!usedChannels.has(name)) {
        usedChannels.add(name)
        advertiseAudio()
      }
      return node
    }
    const musicNode = channel('music', music)
    const sfxNode = channel('sfx', sfx)
    sound = {
      context,
      output,
      get music() {
        return musicNode()
      },
      get sfx() {
        return sfxNode()
      },
    }
    // Browsers keep audio suspended until the player's first gesture.
    const resume = () => {
      if (context.state === 'suspended' && !document.hidden) void context.resume()
    }
    for (const type of GESTURES) window.addEventListener(type, resume, true)
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) void context.suspend()
      else resume()
    })
    advertiseAudio()
    return sound
  },

  /** Persist progress a player would hate to lose; it returns as info.initialGameState. */
  saveState(state: Record<string, unknown>): void {
    sdk?.singlePlayer.actions.saveGameState({ gameState: state })
  },

  /**
   * Studio reloads the game after every code change while the creator plays. Register what
   * to carry across that reload - the player's place, inventory, the current wave - and the
   * new code restores it. Call once, after the first startRun; keep the snapshot JSON-plain.
   * A Restart, Play Again and published play start fresh: then nothing is restored.
   */
  keepPlace<T>(hook: { save(): T; restore(snapshot: T): void }): void {
    const studio = (globalThis as { __remixStudio?: StudioRuntime }).__remixStudio
    studio?.keepPlace(hook as { save(): unknown; restore(snapshot: unknown): void }, 'game')
  },

  /**
   * The game's authored data (scene.edit.json), which the build embeds in the page so it can
   * change without the code changing. Null for a game that declares no editor. Read it at boot
   * and build from it; never import scene.edit.json (the build refuses it).
   */
  sceneEdit(): SceneEdit | null {
    if (sceneEditRead) return sceneEdit
    sceneEditRead = true
    try {
      const text = document.getElementById('remix-scene-edit')?.textContent
      const data = text ? (JSON.parse(text) as Partial<SceneEdit>) : null
      if (data && typeof data.entities === 'object' && typeof data.parameters === 'object') {
        sceneEdit = { entities: data.entities ?? {}, parameters: data.parameters ?? {} }
      }
    } catch {}
    return sceneEdit
  },

  /**
   * Let Studio change this object (or tunable) while the creator plays: a recolor or a new
   * speed lands without a reload. Use the id its scene.edit.json entry has. Does nothing
   * outside Studio. Returns a function that unregisters it; call it when the object goes.
   */
  editable(id: string, editable: Editable): () => void {
    const studio = (globalThis as { __remixStudio?: StudioRuntime }).__remixStudio
    return studio?.register?.(id, editable) ?? (() => {})
  },

  /** A buzz on phones; nothing on desktop. */
  haptic(type?: HapticType): void {
    sdk?.singlePlayer.actions.hapticFeedback(type)
  },

  /**
   * Lock the pointer to `target` for mouse look; call it from a press. Resolves
   * true once locked — by the browser, or by this file standing in when an
   * embedded browser refuses a lock asked for from a press (look then rides
   * movementX, the cursor hides, Escape ends it). False with no press behind it.
   */
  async lockPointer(target: HTMLElement): Promise<boolean> {
    watchPointer()
    if (isLocked()) return true
    // Calls while the browser is still answering (two fingers, a double click)
    // share one attempt. Racing attempts would each save the cursor, the later
    // one saving the stand-in's hidden cursor as the one to restore.
    lockPressed ||= performance.now() - lastPressAt <= LOCK_PRESS_MS || userActive()
    lockAttempt ??= attemptLock(target).finally(() => {
      lockAttempt = null
      lockPressed = false
    })
    return lockAttempt
  },

  unlockPointer(): void {
    if (reallyLocked()) document.exitPointerLock?.()
    else endStandIn()
  },

  get pointerLocked(): boolean {
    return isLocked()
  },

  onPointerLock(listener: (locked: boolean) => void): () => void {
    watchPointer()
    lockListeners.add(listener)
    return () => lockListeners.delete(listener)
  },

  /** Relative mouse motion in CSS pixels while the pointer is locked. */
  onLook(listener: (dx: number, dy: number) => void): () => void {
    watchPointer()
    lookListeners.add(listener)
    return () => lookListeners.delete(listener)
  },

  /** The raw host SDK (remix.sdk?.realtime, ?.leaderboards, ?.saves, ...); null when standalone. */
  get sdk(): RemixHostSdk | null {
    return sdk
  },
}

/** A reusable visual the Assets tab can preview: literal id, name and role, and a fresh object per create(). */
export type AssetDefinition<T extends Object3D = Object3D> = {
  readonly id: string
  readonly name: string
  readonly role: string
  readonly create: () => T
}

/** Export the result as a top-level const; call asset.create() wherever the game needs one. */
export function defineAsset<T extends Object3D>(asset: AssetDefinition<T>): AssetDefinition<T> {
  return Object.freeze({ ...asset })
}

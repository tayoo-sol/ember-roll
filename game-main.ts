// Ember Roll — endless downhill roller. A baby dragon curled into a
// ball rolls down a wide volcanic slope: drag to steer continuously,
// tap to hop lava cracks, bounce on jump pads, grab golden gems.
// Visibly volumetric: angled chase camera, textured scrolling slope
// receding into fog, rounded layered models, parallax hills/trees/
// clouds/volcanoes, shadows. On-screen text near zero (icons+numbers).
// NEVER browser storage: best score via platform saves only.
import { createGame, followRig, shakeRig } from '@remix-gg/three'
import * as THREE from '@remix-gg/three/three'

// ---- Pure ramp / scoring logic (mirrored by smoke-test.mjs) ----
export const SLOPE_HALF = 4.3
export const LAVA_UNLOCK_M = 60
export const PAD_UNLOCK_M = 120
export const WALL_UNLOCK_M = 200
export const LOG_UNLOCK_M = 320
export const GEM_POINTS = 25
export const NEAR_MISS_POINTS = 30
export const HOP_VY = 8.6
export const PAD_VY = 14.5
export const GRAVITY = 23
export function speedAt(dist: number): number { return 11 + Math.min(17, Math.max(0, dist) * 0.022) }
export function spawnIntervalAt(dist: number): number { return Math.max(0.5, 1.25 - Math.max(0, dist) * 0.0011) }
export function canSpawn(type: string, dist: number): boolean {
  if (type === 'lava') return dist >= LAVA_UNLOCK_M
  if (type === 'pad') return dist >= PAD_UNLOCK_M
  if (type === 'wall') return dist >= WALL_UNLOCK_M
  if (type === 'log') return dist >= LOG_UNLOCK_M
  return true
}
export function comboAt(streak: number): number { return Math.max(1, Math.min(8, streak)) }
export function gemPoints(streakAfter: number): number { return GEM_POINTS * comboAt(streakAfter) }
export function nearMissPoints(streakAfter: number): number { return NEAR_MISS_POINTS * comboAt(streakAfter) }
export function phaseZoneAt(dist: number): number { return Math.floor(Math.max(0, dist) / 400) % 3 }
export const ZONE_ICONS = ['☀️', '🌇', '🌙']
/** Continuous steering: exponential approach, capped speed, slope-clamped.
 *  Retargeting mid-move is instant (buffered direction) — rapid
 *  left-right reversals never wait for an animation to finish. */
export function steerStep(x: number, targetX: number, dt: number): number {
  const goal = Math.max(-SLOPE_HALF, Math.min(SLOPE_HALF, targetX))
  const k = 1 - Math.exp(-dt * 16)
  let next = x + (goal - x) * k
  const maxMove = 17 * dt
  if (next - x > maxMove) next = x + maxMove
  if (x - next > maxMove) next = x - maxMove
  return Math.max(-SLOPE_HALF, Math.min(SLOPE_HALF, next))
}
/** Vertical physics step. landed=true exactly once when y returns to 0. */
export function airStep(y: number, vy: number, dt: number): { y: number; vy: number; landed: boolean } {
  if (y <= 0 && vy <= 0) return { y: 0, vy: 0, landed: false }
  const nvy = vy - GRAVITY * dt
  const ny = y + nvy * dt
  if (ny <= 0) return { y: 0, vy: 0, landed: true }
  return { y: ny, vy: nvy, landed: false }
}
/** Does an obstacle at lateral offset dx hit a player at hop height hopY? */
export function obstacleHits(type: string, dx: number, hopY: number, gapX = 0, playerX = 0): boolean {
  const adx = Math.abs(dx)
  if (type === 'boulder') return adx < 1.15 && hopY < 0.95
  if (type === 'lava') return adx < 1.35 && hopY < 0.55
  if (type === 'log') return adx < 1.55 && hopY < 0.85
  if (type === 'wall') return Math.abs(playerX - gapX) > 1.15 && hopY < 1.7
  return false
}
/** Near miss: passed close beside a hazard without touching it. */
export function isNearMiss(type: string, dx: number, hopY: number): boolean {
  const adx = Math.abs(dx)
  if (type === 'boulder') return adx >= 1.15 && adx < 2.05 && hopY < 1.2
  if (type === 'log') return adx >= 1.55 && adx < 2.45 && hopY < 1.1
  if (type === 'lava') return adx >= 1.35 && adx < 2.1 && hopY < 0.8
  return false
}
/** Pure damage step: invulnerability blocks, else -1 heart + combo reset. */
export function applyDamage(lives: number, invulnS: number): { lives: number; hurt: boolean; dead: boolean } {
  if (invulnS > 0 || lives <= 0) return { lives, hurt: false, dead: lives <= 0 }
  const next = lives - 1
  return { lives: next, hurt: true, dead: next <= 0 }
}

type RemixGameLike = Awaited<ReturnType<typeof createGame>>
let G: RemixGameLike | null = null
type Phase = 'menu' | 'play' | 'over'
type ObType = 'boulder' | 'lava' | 'wall' | 'log' | 'pad' | 'gem' | 'heart'
interface Ob {
  type: ObType; group: THREE.Group; x: number; y: number; z: number; prevZ: number
  alive: boolean; resolved: boolean; phase: number; driftDir: number; gapX: number
  spin: THREE.Object3D | null
}
let phase: Phase = 'menu'
let score = 0, best = 0, lives = 3, gems = 0, streak = 0, bestStreak = 0
let distance = 0, zone = 0, renderTime = 0, gameOverSent = false
let playerX = 0, targetX = 0, lean = 0, hopY = 0, vy = 0, hopCd = 0, squashT = 0
let lastHudDist = -1
let invulnT = 0, cheerT = 0, dizzyT = 0, spawnT = 0.9, dustT = 0, redFlashT = 0
let keyDir = 0, airborneFromPad = false
const obs: Ob[] = []
const attemptedUnlocks = new Set<string>()
type AchKey = 'first-gem' | 'air-time' | 'gem-rush' | 'long-roll'
const ACH_NAME: Record<AchKey, string> = {
  'first-gem': 'First Gem', 'air-time': 'Air Time',
  'gem-rush': 'Gem Rush', 'long-roll': 'Long Roll',
}
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))
const rand = (lo: number, hi: number) => lo + Math.random() * (hi - lo)

// ---- Audio: synth marimba groove ~132 BPM + SFX <1s, mute via host bus ----
const BPM = 132, STEP_S = 60 / BPM / 2
let audioCtx: AudioContext | null = null
let masterGain: GainNode | null = null, musicGain: GainNode | null = null, sfxGain: GainNode | null = null
let noiseBuf: AudioBuffer | null = null, muted = false, nextNoteAt = 0, stepIndex = 0
function ensureAudio(): void {
  if (audioCtx) { if (audioCtx.state === 'suspended') void audioCtx.resume(); return }
  const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
  if (!AC) return
  audioCtx = new AC()
  masterGain = audioCtx.createGain(); masterGain.gain.value = muted ? 0 : 1; masterGain.connect(audioCtx.destination)
  musicGain = audioCtx.createGain(); musicGain.gain.value = 0.1; musicGain.connect(masterGain)
  sfxGain = audioCtx.createGain(); sfxGain.gain.value = 0.5; sfxGain.connect(masterGain)
  noiseBuf = audioCtx.createBuffer(1, audioCtx.sampleRate, audioCtx.sampleRate)
  const d = noiseBuf.getChannelData(0)
  for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1
  nextNoteAt = audioCtx.currentTime + 0.1
}
function syncMuteFromBus(b: boolean): void {
  muted = b
  if (masterGain && audioCtx) masterGain.gain.setTargetAtTime(muted ? 0 : 1, audioCtx.currentTime, 0.03)
}
function tone(freq: number, dur: number, type: OscillatorType, vol: number, when = 0, slideTo?: number, dest?: GainNode | null): void {
  if (!audioCtx || !sfxGain) return
  const t0 = audioCtx.currentTime + when
  const osc = audioCtx.createOscillator(); const g = audioCtx.createGain()
  osc.type = type
  osc.frequency.setValueAtTime(freq, t0)
  if (slideTo) osc.frequency.exponentialRampToValueAtTime(slideTo, t0 + dur)
  g.gain.setValueAtTime(0, t0); g.gain.linearRampToValueAtTime(vol, t0 + 0.012)
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur)
  osc.connect(g); g.connect(dest ?? sfxGain); osc.start(t0); osc.stop(t0 + dur + 0.05)
}
function noiseHit(dur: number, vol: number, f0: number, f1: number, when = 0): void {
  if (!audioCtx || !sfxGain || !noiseBuf) return
  const t0 = audioCtx.currentTime + when
  const src = audioCtx.createBufferSource(); src.buffer = noiseBuf; src.loop = true
  const f = audioCtx.createBiquadFilter(); f.type = 'bandpass'
  f.frequency.setValueAtTime(f0, t0); f.frequency.exponentialRampToValueAtTime(Math.max(40, f1), t0 + dur)
  const g = audioCtx.createGain()
  g.gain.setValueAtTime(0, t0); g.gain.linearRampToValueAtTime(vol, t0 + 0.02)
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur)
  src.connect(f); f.connect(g); g.connect(sfxGain); src.start(t0); src.stop(t0 + dur + 0.05)
}
const sfxHop = () => { tone(420, 0.22, 'sine', 0.35, 0, 880) }
const sfxPad = () => { tone(300, 0.4, 'sine', 0.45, 0, 1400); tone(900, 0.3, 'triangle', 0.3, 0.08, 1800) }
const sfxLand = () => { tone(160, 0.16, 'sine', 0.35, 0, 70); noiseHit(0.14, 0.22, 700, 180) }
const sfxGem = () => { tone(1568, 0.14, 'sine', 0.34); tone(2093, 0.2, 'sine', 0.3, 0.05) }
const sfxHeart = () => { [659, 880, 1109].forEach((f, i) => tone(f, 0.2, 'triangle', 0.38, i * 0.09)) }
const sfxNear = () => { noiseHit(0.22, 0.28, 2400, 500) }
const sfxHit = () => { tone(300, 0.35, 'sawtooth', 0.34, 0, 70); noiseHit(0.35, 0.48, 1200, 150) }
const sfxHorn = () => { tone(523, 0.16, 'triangle', 0.3); tone(659, 0.16, 'triangle', 0.3, 0.13); tone(784, 0.3, 'triangle', 0.32, 0.26) }
const sfxAch = () => { tone(1047, 0.12, 'triangle', 0.4); tone(1319, 0.12, 'triangle', 0.4, 0.09); tone(1568, 0.24, 'triangle', 0.42, 0.18) }
const BASS_LINE = [98, 0, 98, 0, 131, 0, 98, 0, 87, 0, 87, 0, 147, 0, 131, 0]
const LEAD_LINE = [784, 0, 659, 0, 880, 0, 784, 659, 587, 0, 659, 0, 784, 0, 0, 0]
function scheduleMusic(): void {
  if (!audioCtx || !musicGain || phase === 'over') return
  while (nextNoteAt < audioCtx.currentTime + 0.18) {
    const i = stepIndex % 16
    const when = Math.max(0, nextNoteAt - audioCtx.currentTime)
    if (BASS_LINE[i]) tone(BASS_LINE[i], STEP_S * 0.95, 'triangle', 0.62, when, undefined, musicGain)
    if (LEAD_LINE[i]) tone(LEAD_LINE[i], STEP_S * 0.92, 'triangle', phase === 'menu' ? 0.3 : 0.42, when, undefined, musicGain)
    if (i % 4 === 2) noiseHit(0.05, 0.08, 6500, 4200, when)
    nextNoteAt += STEP_S; stepIndex++
  }
}

// ---- Materials / helpers ----
const MAT = {
  ground: new THREE.MeshStandardMaterial({ color: 0x7cc45e, roughness: 0.95 }),
  bank: new THREE.MeshStandardMaterial({ color: 0x5da84c, roughness: 0.95 }),
  hill: new THREE.MeshStandardMaterial({ color: 0x4f9e57, roughness: 0.95, flatShading: true }),
  hill2: new THREE.MeshStandardMaterial({ color: 0x69b86a, roughness: 0.95, flatShading: true }),
  rock: new THREE.MeshStandardMaterial({ color: 0x7a6a5e, roughness: 1, flatShading: true }),
  rockDark: new THREE.MeshStandardMaterial({ color: 0x55463c, roughness: 1, flatShading: true }),
  volcano: new THREE.MeshStandardMaterial({ color: 0x6b4a5a, roughness: 1, flatShading: true }),
  trunk: new THREE.MeshStandardMaterial({ color: 0x7a4a26, roughness: 0.95 }),
  leaf: new THREE.MeshStandardMaterial({ color: 0x2e9e4f, roughness: 0.85, flatShading: true }),
  leaf2: new THREE.MeshStandardMaterial({ color: 0x57c46a, roughness: 0.85, flatShading: true }),
  cloud: new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1, transparent: true, opacity: 0.92 }),
  dragon: new THREE.MeshStandardMaterial({ color: 0xff7a3c, roughness: 0.55 }),
  dragonDark: new THREE.MeshStandardMaterial({ color: 0xe85a24, roughness: 0.6 }),
  belly: new THREE.MeshStandardMaterial({ color: 0xffe3b3, roughness: 0.65 }),
  horn: new THREE.MeshStandardMaterial({ color: 0xfff3d6, roughness: 0.45 }),
  wing: new THREE.MeshStandardMaterial({ color: 0xffb03a, emissive: 0x8a4a00, emissiveIntensity: 0.35, roughness: 0.6 }),
  dark: new THREE.MeshStandardMaterial({ color: 0x1c1410, roughness: 0.6 }),
  cheek: new THREE.MeshStandardMaterial({ color: 0xff9eb5, emissive: 0xcc5577, emissiveIntensity: 0.4, roughness: 0.5 }),
  eyeWhite: new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.3 }),
  lava: new THREE.MeshStandardMaterial({ color: 0xff5a1a, emissive: 0xff4400, emissiveIntensity: 1.5, roughness: 0.4 }),
  lavaCore: new THREE.MeshStandardMaterial({ color: 0xffd23f, emissive: 0xffaa00, emissiveIntensity: 1.8, roughness: 0.35 }),
  crust: new THREE.MeshStandardMaterial({ color: 0x3a2a26, roughness: 1, flatShading: true }),
  wall: new THREE.MeshStandardMaterial({ color: 0x8a5a44, roughness: 0.9, flatShading: true }),
  wallTop: new THREE.MeshStandardMaterial({ color: 0xa9744f, roughness: 0.9 }),
  log: new THREE.MeshStandardMaterial({ color: 0x8a5a30, roughness: 0.9 }),
  logEnd: new THREE.MeshStandardMaterial({ color: 0xd9a86a, roughness: 0.85 }),
  pad: new THREE.MeshStandardMaterial({ color: 0x2ec4b6, emissive: 0x0a6e63, emissiveIntensity: 0.7, roughness: 0.45 }),
  padRing: new THREE.MeshStandardMaterial({ color: 0xffd23f, emissive: 0xaa7700, emissiveIntensity: 0.8, roughness: 0.4 }),
  gold: new THREE.MeshStandardMaterial({ color: 0xffe97a, emissive: 0xffaa00, emissiveIntensity: 1, roughness: 0.25 }),
  heart: new THREE.MeshStandardMaterial({ color: 0xff5a8a, emissive: 0xa1123c, emissiveIntensity: 0.7, roughness: 0.45 }),
  rail: new THREE.MeshStandardMaterial({ color: 0xff8c42, emissive: 0xcc4400, emissiveIntensity: 0.9, roughness: 0.5 }),
  blob: new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.28, depthWrite: false }),
}
const ZONE_SKY = [0x8fd8f2, 0xf28a5a, 0x1a1440]
const ZONE_FOG = [0xbfe8f5, 0xf7b183, 0x2a1e52]
const ZONE_GROUND = [0x7cc45e, 0xc97e4e, 0x5a4a6e]
const ZONE_BANK = [0x5da84c, 0xa8643c, 0x463a5c]
function sph(r: number, mat: THREE.Material, x = 0, y = 0, z = 0): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.SphereGeometry(r, 18, 14), mat); m.position.set(x, y, z); m.castShadow = true; return m
}
function box(w: number, h: number, d: number, mat: THREE.Material, x = 0, y = 0, z = 0): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat); m.position.set(x, y, z); m.castShadow = true; m.receiveShadow = true; return m
}
function cyl(rt: number, rb: number, h: number, mat: THREE.Material, x = 0, y = 0, z = 0, seg = 14): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.CylinderGeometry(rt, rb, h, seg), mat); m.position.set(x, y, z); m.castShadow = true; return m
}
function blobShadow(r: number): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.CircleGeometry(r, 20), MAT.blob)
  m.rotation.x = -Math.PI / 2; m.position.y = 0.03; return m
}

// Particles
interface Particle { alive: boolean; x: number; y: number; z: number; vx: number; vy: number; vz: number; life: number; maxLife: number; r: number; g: number; b: number }
const particles: Particle[] = []
let particlePoints: THREE.Points | null = null
let particlePos: Float32Array | null = null, particleCol: Float32Array | null = null
function burst(x: number, y: number, z: number, color: number, n: number, spread: number, up: number, life: number): void {
  const c = new THREE.Color(color)
  let made = 0
  for (const p of particles) {
    if (made >= n) break
    if (p.alive) continue
    p.alive = true; p.life = 0; p.maxLife = life * (0.6 + Math.random() * 0.7)
    p.x = x; p.y = y; p.z = z
    p.vx = (Math.random() * 2 - 1) * spread; p.vy = Math.random() * up - up * 0.2
    p.vz = (Math.random() * 2 - 1) * spread * 0.7
    p.r = c.r; p.g = c.g; p.b = c.b; made++
  }
}
const CONFETTI = [0xffd23f, 0xff5a8a, 0x2ec4e6, 0x3ecf6e, 0xffffff]

// ---- World building ----
let dragon: THREE.Group | null = null
let dragonBall: THREE.Group | null = null
let dragonHead: THREE.Group | null = null
let tail: THREE.Group | null = null
let wingL: THREE.Group | null = null, wingR: THREE.Group | null = null
let eyeL: THREE.Mesh | null = null, eyeR: THREE.Mesh | null = null
let groundTex: THREE.CanvasTexture | null = null
const hills: { g: THREE.Group; speedF: number }[] = []
const bankProps: { g: THREE.Group; speedF: number }[] = []
const clouds: { g: THREE.Group; speedF: number }[] = []
const volcanoes: { g: THREE.Group; speedF: number }[] = []
const swayers: { o: THREE.Object3D; ph: number }[] = []
let sunLight: THREE.DirectionalLight | null = null
let hemiLight: THREE.HemisphereLight | null = null
let stars: THREE.Points | null = null
const GROUND_TILE = 6 // world units per texture tile

/** Procedural slope texture: checker + speckles + lane stripes.
 *  Near-white so the per-phase material tint sets the palette. */
function makeGroundTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas'); c.width = 256; c.height = 256
  const ctx = c.getContext('2d') as CanvasRenderingContext2D
  ctx.fillStyle = '#e8e8e8'; ctx.fillRect(0, 0, 256, 256)
  ctx.fillStyle = '#cfcfcf'
  ctx.fillRect(0, 0, 128, 128); ctx.fillRect(128, 128, 128, 128)
  ctx.fillStyle = 'rgba(255,255,255,0.55)'
  ctx.fillRect(60, 0, 8, 256); ctx.fillRect(188, 0, 8, 256)
  for (let i = 0; i < 900; i++) {
    const v = 150 + Math.floor(Math.random() * 105)
    ctx.fillStyle = `rgba(${v},${v},${v},0.5)`
    ctx.fillRect(Math.random() * 256, Math.random() * 256, 2.5, 2.5)
  }
  const tex = new THREE.CanvasTexture(c)
  tex.wrapS = THREE.RepeatWrapping; tex.wrapT = THREE.RepeatWrapping
  tex.repeat.set(6, 30)
  return tex
}
function makeTree(scale = 1): THREE.Group {
  // Layered volumetric tree: trunk + 3 sphere canopies (no flat cones).
  const t = new THREE.Group()
  t.add(cyl(0.1 * scale, 0.16 * scale, 0.9 * scale, MAT.trunk, 0, 0.45 * scale, 0, 8))
  const c1 = sph(0.72 * scale, MAT.leaf, 0, 1.35 * scale, 0); c1.scale.y = 0.9; t.add(c1)
  const c2 = sph(0.52 * scale, MAT.leaf2, 0.38 * scale, 1.05 * scale, 0.15 * scale); t.add(c2)
  const c3 = sph(0.46 * scale, MAT.leaf2, -0.4 * scale, 1.7 * scale, -0.1 * scale); t.add(c3)
  swayers.push({ o: t, ph: Math.random() * 6.28 })
  return t
}
function makeVolcano(scale: number): THREE.Group {
  // Rounded cone with volume + glowing crater + lava drips.
  const g = new THREE.Group()
  const cone = new THREE.Mesh(new THREE.ConeGeometry(6 * scale, 9 * scale, 11), MAT.volcano)
  cone.position.y = 4.5 * scale; cone.castShadow = true; g.add(cone)
  const shoulder = sph(4.6 * scale, MAT.volcano, 2.6 * scale, 0.4 * scale, 1.2 * scale)
  shoulder.scale.y = 0.42; g.add(shoulder)
  const crater = cyl(1.5 * scale, 1.9 * scale, 0.8 * scale, MAT.crust, 0, 8.9 * scale, 0, 11); g.add(crater)
  const lavaTop = cyl(1.35 * scale, 1.35 * scale, 0.3 * scale, MAT.lava, 0, 9.25 * scale, 0, 11)
  lavaTop.castShadow = false; g.add(lavaTop)
  for (let i = 0; i < 3; i++) {
    const drip = sph(0.42 * scale, MAT.lava, Math.cos(i * 2.2) * 2.4 * scale, (6.4 - i * 0.9) * scale, Math.sin(i * 2.2) * 2.4 * scale)
    drip.scale.set(0.7, 2.4, 0.7); drip.castShadow = false; g.add(drip)
  }
  return g
}
function buildDragon(): THREE.Group {
  const d = new THREE.Group()
  d.add(blobShadow(0.95))
  dragonBall = new THREE.Group(); dragonBall.position.y = 0.82
  const body = sph(0.82, MAT.dragon, 0, 0, 0); dragonBall.add(body)
  // Belly patch + back spots rotate with the ball (rolling read)
  const belly = sph(0.66, MAT.belly, 0, -0.28, 0.34); belly.scale.set(0.85, 0.8, 0.75); dragonBall.add(belly)
  for (let i = 0; i < 7; i++) {
    const a = (i / 7) * Math.PI * 2
    const spot = sph(0.17, MAT.dragonDark, Math.cos(a) * 0.55, Math.sin(a) * 0.72, -0.32)
    spot.scale.set(1, 1, 0.5); dragonBall.add(spot)
  }
  for (let i = 0; i < 4; i++) { // back spikes along the roll axis
    const spike = new THREE.Mesh(new THREE.ConeGeometry(0.16, 0.42, 7), MAT.wing)
    const a = i * (Math.PI / 2) + 0.4
    spike.position.set(0, Math.cos(a) * 0.82, Math.sin(a) * 0.82)
    spike.rotation.x = -a + Math.PI / 2 + Math.PI
    spike.castShadow = true; dragonBall.add(spike)
  }
  d.add(dragonBall)
  // Head peeks back over the top toward the camera, counter-stabilised
  dragonHead = new THREE.Group(); dragonHead.position.set(0, 1.62, 0.42)
  dragonHead.add(sph(0.44, MAT.dragon, 0, 0, 0))
  const snout = sph(0.27, MAT.belly, 0, -0.13, 0.34); snout.scale.set(1.1, 0.75, 0.9); dragonHead.add(snout)
  dragonHead.add(sph(0.055, MAT.dark, -0.11, -0.06, 0.56)); dragonHead.add(sph(0.055, MAT.dark, 0.11, -0.06, 0.56))
  eyeL = sph(0.115, MAT.eyeWhite, -0.19, 0.14, 0.36); dragonHead.add(eyeL)
  eyeR = sph(0.115, MAT.eyeWhite, 0.19, 0.14, 0.36); dragonHead.add(eyeR)
  dragonHead.add(sph(0.06, MAT.dark, -0.19, 0.14, 0.46)); dragonHead.add(sph(0.06, MAT.dark, 0.19, 0.14, 0.46))
  dragonHead.add(sph(0.09, MAT.cheek, -0.36, -0.08, 0.3)); dragonHead.add(sph(0.09, MAT.cheek, 0.36, -0.08, 0.3))
  for (const s of [-1, 1]) {
    const horn = new THREE.Mesh(new THREE.ConeGeometry(0.11, 0.5, 8), MAT.horn)
    horn.position.set(s * 0.27, 0.48, -0.05); horn.rotation.z = s * -0.35; horn.castShadow = true
    dragonHead.add(horn)
    const ear = sph(0.16, MAT.wing, s * 0.46, 0.18, -0.02); ear.scale.set(0.45, 1.15, 0.8)
    ear.rotation.z = s * 0.5; dragonHead.add(ear)
  }
  d.add(dragonHead)
  // Little wings flap at the sides
  function makeWing(s: number): THREE.Group {
    const pivot = new THREE.Group(); pivot.position.set(s * 0.72, 1.25, 0.1)
    const w1 = sph(0.42, MAT.wing, s * 0.34, 0.12, 0); w1.scale.set(1.25, 0.32, 0.75); pivot.add(w1)
    const w2 = sph(0.3, MAT.wing, s * 0.62, -0.05, 0.08); w2.scale.set(1.15, 0.28, 0.65); pivot.add(w2)
    d.add(pivot); return pivot
  }
  wingL = makeWing(-1); wingR = makeWing(1)
  // Curled tail wagging behind
  tail = new THREE.Group(); tail.position.set(0, 0.55, 0.78)
  let px = 0, py = 0, pz = 0
  for (let i = 0; i < 4; i++) {
    const seg = sph(0.24 - i * 0.045, MAT.dragonDark, px, py, pz)
    tail.add(seg); px += 0.1; py += 0.16; pz += 0.24
  }
  const tip = new THREE.Mesh(new THREE.ConeGeometry(0.16, 0.4, 7), MAT.wing)
  tip.position.set(px, py + 0.1, pz); tip.rotation.x = -0.7; tip.castShadow = true; tail.add(tip)
  d.add(tail)
  // Tiny feet paddling
  d.add(sph(0.17, MAT.dragonDark, -0.45, 0.16, 0.55))
  d.add(sph(0.17, MAT.dragonDark, 0.45, 0.16, 0.55))
  return d
}
function buildWorld(game: RemixGameLike): void {
  const scene = game.scene
  scene.background = new THREE.Color(ZONE_SKY[0])
  scene.fog = new THREE.Fog(ZONE_FOG[0], 40, 115)
  hemiLight = new THREE.HemisphereLight(0xd8f4ff, 0x5a7a4a, 1.55); scene.add(hemiLight)
  sunLight = new THREE.DirectionalLight(0xffffff, 2.4)
  sunLight.position.set(9, 16, 7)
  sunLight.castShadow = true
  sunLight.shadow.mapSize.set(1024, 1024)
  sunLight.shadow.camera.left = -16; sunLight.shadow.camera.right = 16
  sunLight.shadow.camera.top = 20; sunLight.shadow.camera.bottom = -20
  sunLight.shadow.camera.far = 55
  scene.add(sunLight); scene.add(sunLight.target)
  // Textured slope plane receding to the foggy horizon; texture scrolls
  groundTex = makeGroundTexture()
  MAT.ground.map = groundTex
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(38, 185), MAT.ground)
  ground.rotation.x = -Math.PI / 2
  ground.position.set(0, 0, -72)
  ground.receiveShadow = true
  scene.add(ground)
  // Raised side banks + glowing ember rails framing the slope
  for (const s of [-1, 1]) {
    const bank = box(7.5, 1.5, 185, MAT.bank, s * 8.6, 0.32, -72)
    bank.rotation.z = s * -0.16; scene.add(bank)
    const rail = box(0.34, 0.34, 185, MAT.rail, s * 5.15, 0.22, -72)
    rail.castShadow = false; scene.add(rail)
  }
  // Bank props at full-ish speed: trees, rocks, ember crystals
  for (let i = 0; i < 30; i++) {
    const side = i % 2 ? -1 : 1
    const g = new THREE.Group()
    const roll = Math.random()
    if (roll < 0.55) g.add(makeTree(rand(0.9, 1.7)))
    else if (roll < 0.8) {
      const rock = new THREE.Mesh(new THREE.DodecahedronGeometry(rand(0.5, 1)), MAT.rock)
      rock.position.y = 0.4; rock.castShadow = true; g.add(rock)
    } else {
      const cry = new THREE.Mesh(new THREE.OctahedronGeometry(rand(0.4, 0.65)), MAT.lavaCore)
      cry.scale.y = 1.9; cry.position.y = 0.75; cry.castShadow = true; g.add(cry)
    }
    g.position.set(side * rand(6.2, 10.5), 0.75, 10 - Math.random() * 122)
    scene.add(g)
    bankProps.push({ g, speedF: rand(0.86, 0.97) })
  }
  // Parallax hills: flattened spheres, slower than the slope
  for (let i = 0; i < 16; i++) {
    const side = i % 2 ? -1 : 1
    const g = new THREE.Group()
    const r = rand(3.5, 7)
    const hill = sph(r, i % 3 ? MAT.hill : MAT.hill2, 0, 0, 0)
    hill.scale.y = rand(0.34, 0.5); hill.castShadow = false; g.add(hill)
    if (Math.random() < 0.7) { const tr = makeTree(rand(1.2, 2)); tr.position.set(rand(-r * 0.4, r * 0.4), r * 0.34, rand(-1, 1)); g.add(tr) }
    g.position.set(side * rand(14, 26), -0.4, 8 - Math.random() * 122)
    scene.add(g)
    hills.push({ g, speedF: rand(0.38, 0.6) })
  }
  // Distant rounded volcanoes (slowest land layer)
  for (let i = 0; i < 5; i++) {
    const v = makeVolcano(rand(0.9, 1.7))
    v.position.set(-46 + i * 23 + rand(-5, 5), -1, -108 - rand(0, 16))
    scene.add(v)
    volcanoes.push({ g: v, speedF: rand(0.1, 0.18) })
  }
  // Clouds
  for (let i = 0; i < 20; i++) {
    const c = new THREE.Group()
    const n = 3 + Math.floor(Math.random() * 3)
    for (let j = 0; j < n; j++) {
      const puff = sph(rand(1.3, 2.6), MAT.cloud, j * rand(1.2, 2) - n * 0.8, rand(-0.3, 0.3), rand(-0.8, 0.8))
      puff.scale.y = 0.48; puff.castShadow = false; c.add(puff)
    }
    c.position.set(rand(-32, 32), rand(9, 17), 8 - Math.random() * 122)
    scene.add(c)
    clouds.push({ g: c, speedF: rand(0.16, 0.3) })
  }
  // Night stars
  const SN = 260, spos = new Float32Array(SN * 3)
  for (let i = 0; i < SN; i++) {
    spos[i * 3] = rand(-70, 70); spos[i * 3 + 1] = rand(9, 46); spos[i * 3 + 2] = rand(-120, -55)
  }
  const sgeo = new THREE.BufferGeometry()
  sgeo.setAttribute('position', new THREE.BufferAttribute(spos, 3))
  stars = new THREE.Points(sgeo, new THREE.PointsMaterial({ size: 0.55, color: 0xffffff, transparent: true, opacity: 0.95, depthWrite: false }))
  stars.visible = false
  scene.add(stars)
  dragon = buildDragon()
  scene.add(dragon)
  // Particles
  const N = 700
  for (let i = 0; i < N; i++) particles.push({ alive: false, x: 0, y: -99, z: 0, vx: 0, vy: 0, vz: 0, life: 0, maxLife: 1, r: 1, g: 1, b: 1 })
  particlePos = new Float32Array(N * 3); particleCol = new Float32Array(N * 3)
  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.BufferAttribute(particlePos, 3))
  geo.setAttribute('color', new THREE.BufferAttribute(particleCol, 3))
  particlePoints = new THREE.Points(geo, new THREE.PointsMaterial({ size: 0.17, vertexColors: true, transparent: true, opacity: 0.95, depthWrite: false }))
  scene.add(particlePoints)
}
function applyZone(): void {
  const prev = zone
  zone = phaseZoneAt(distance)
  const scene = G?.scene
  if (scene) {
    scene.background = new THREE.Color(ZONE_SKY[zone])
    if (scene.fog) (scene.fog as THREE.Fog).color.set(ZONE_FOG[zone])
  }
  MAT.ground.color.set(ZONE_GROUND[zone])
  MAT.bank.color.set(ZONE_BANK[zone])
  MAT.lava.emissiveIntensity = zone === 2 ? 2.2 : 1.5
  if (stars) stars.visible = zone === 2
  if (sunLight) {
    sunLight.color.set(zone === 1 ? 0xffb37a : zone === 2 ? 0xaac4ff : 0xffffff)
    sunLight.intensity = zone === 2 ? 1.15 : 2.4
  }
  if (hemiLight) hemiLight.intensity = zone === 2 ? 0.95 : 1.55
  if (zone !== prev && phase === 'play') { showToast(ZONE_ICONS[zone], 1100); sfxHorn() }
}

// ---- Obstacle / pickup builders ----
function buildOb(type: ObType, gapX: number): { group: THREE.Group; spin: THREE.Object3D | null } {
  const g = new THREE.Group()
  let spin: THREE.Object3D | null = null
  if (type === 'boulder') {
    g.add(blobShadow(0.95))
    spin = new THREE.Group(); spin.position.y = 0.78
    const rock = new THREE.Mesh(new THREE.DodecahedronGeometry(0.85), MAT.rock)
    rock.castShadow = true; spin.add(rock)
    const chip = new THREE.Mesh(new THREE.IcosahedronGeometry(0.4), MAT.rockDark)
    chip.position.set(0.55, 0.42, 0.3); chip.castShadow = true; spin.add(chip)
    const moss = sph(0.4, MAT.leaf2, -0.3, 0.62, -0.2); moss.scale.y = 0.45; spin.add(moss)
    g.add(spin)
  } else if (type === 'lava') {
    const rim = cyl(1.55, 1.75, 0.22, MAT.crust, 0, 0.1, 0, 11); rim.receiveShadow = true; g.add(rim)
    const pool = cyl(1.32, 1.32, 0.16, MAT.lava, 0, 0.18, 0, 18); pool.castShadow = false; g.add(pool)
    spin = cyl(0.72, 0.72, 0.2, MAT.lavaCore, 0, 0.2, 0, 14); spin.castShadow = false; g.add(spin)
    for (let i = 0; i < 4; i++) {
      const a = i * 1.7 + 0.5
      const bub = sph(rand(0.13, 0.22), MAT.lavaCore, Math.cos(a) * 0.85, 0.3, Math.sin(a) * 0.85)
      bub.castShadow = false; g.add(bub)
    }
    g.scale.z = 1.35 // elongated crack-pool along the slope
  } else if (type === 'wall') {
    // Two rounded-topped segments leaving a gap at gapX.
    const gapHalf = 1.15, edge = 5.1
    for (const s of [-1, 1]) {
      const from = s < 0 ? -edge : gapX + gapHalf
      const to = s < 0 ? gapX - gapHalf : edge
      const w = to - from
      if (w <= 0.2) continue
      const cx = (from + to) / 2
      g.add(box(w, 1.7, 0.85, MAT.wall, cx, 0.85, 0))
      const cap = cyl(0.46, 0.46, w, MAT.wallTop, cx, 1.72, 0, 10)
      cap.rotation.z = Math.PI / 2; g.add(cap)
      const n = Math.max(1, Math.floor(w / 1.3))
      for (let i = 0; i < n; i++) {
        const stud = new THREE.Mesh(new THREE.DodecahedronGeometry(0.34), MAT.rockDark)
        stud.position.set(from + (i + 0.5) * (w / n), 1.95, 0); stud.castShadow = true; g.add(stud)
      }
    }
    for (const s of [-1, 1]) { // glowing gap markers
      const post = cyl(0.09, 0.11, 1.9, MAT.rail, gapX + s * gapHalf, 0.95, 0, 8)
      post.castShadow = false; g.add(post)
      g.add(sph(0.17, MAT.gold, gapX + s * gapHalf, 2, 0))
    }
  } else if (type === 'log') {
    g.add(blobShadow(1.5))
    spin = new THREE.Group(); spin.position.y = 0.62
    const trunk = cyl(0.62, 0.62, 3.1, MAT.log, 0, 0, 0, 13)
    trunk.rotation.z = Math.PI / 2; spin.add(trunk)
    for (const s of [-1, 1]) {
      const end = cyl(0.5, 0.5, 0.14, MAT.logEnd, s * 1.56, 0, 0, 13)
      end.rotation.z = Math.PI / 2; spin.add(end)
      const ring = cyl(0.26, 0.26, 0.16, MAT.log, s * 1.57, 0, 0, 11)
      ring.rotation.z = Math.PI / 2; spin.add(ring)
    }
    for (let i = 0; i < 3; i++) {
      const stub = cyl(0.09, 0.13, 0.55, MAT.trunk, -1 + i, 0.62, 0.2, 7)
      stub.rotation.x = 0.5; spin.add(stub)
      const leafBall = sph(0.3, MAT.leaf2, -1 + i, 0.95, 0.32); spin.add(leafBall)
    }
    g.add(spin)
  } else if (type === 'pad') {
    g.add(blobShadow(1.05))
    const base = cyl(1.05, 1.25, 0.34, MAT.pad, 0, 0.17, 0, 18); g.add(base)
    spin = cyl(0.78, 0.78, 0.42, MAT.padRing, 0, 0.22, 0, 18); g.add(spin)
    for (let i = 0; i < 3; i++) {
      const chev = new THREE.Mesh(new THREE.ConeGeometry(0.26, 0.55, 4), MAT.pad)
      chev.position.set(0, 0.55 + i * 0.06, 0.42 - i * 0.42)
      chev.rotation.x = -Math.PI / 2.6; chev.castShadow = true; g.add(chev)
    }
  } else if (type === 'gem') {
    spin = new THREE.Group()
    const core = new THREE.Mesh(new THREE.OctahedronGeometry(0.42), MAT.gold)
    core.scale.set(0.85, 1.3, 0.85); core.castShadow = true; spin.add(core)
    const halo = sph(0.16, MAT.lavaCore, 0, 0.62, 0); halo.castShadow = false; spin.add(halo)
    g.add(spin)
  } else {
    spin = new THREE.Group()
    spin.add(sph(0.34, MAT.heart, -0.29, 0.21, 0)); spin.add(sph(0.34, MAT.heart, 0.29, 0.21, 0))
    const tip = new THREE.Mesh(new THREE.ConeGeometry(0.5, 0.82, 12), MAT.heart)
    tip.rotation.x = Math.PI; tip.position.y = -0.29; tip.scale.z = 0.6; tip.castShadow = true; spin.add(tip)
    g.add(spin)
  }
  return { group: g, spin }
}
function addOb(type: ObType, x: number, y: number, z: number): void {
  const scene = G?.scene; if (!scene) return
  const gapX = type === 'wall' ? rand(-2.9, 2.9) : 0
  const built = buildOb(type, gapX)
  const ob: Ob = {
    type, group: built.group, x: type === 'wall' ? 0 : x, y, z, prevZ: z,
    alive: true, resolved: false, phase: Math.random() * 6.28,
    driftDir: Math.random() < 0.5 ? -1 : 1, gapX, spin: built.spin,
  }
  ob.group.position.set(ob.x, y, z)
  scene.add(ob.group)
  obs.push(ob)
}
function spawnOb(): void {
  const roll = Math.random()
  let type: ObType = 'boulder'
  if (roll < 0.3) type = 'boulder'
  else if (roll < 0.48 && canSpawn('lava', distance)) type = 'lava'
  else if (roll < 0.6 && canSpawn('pad', distance)) type = 'pad'
  else if (roll < 0.74 && canSpawn('wall', distance)) type = 'wall'
  else if (roll < 0.86 && canSpawn('log', distance)) type = 'log'
  else if (roll < 0.97) type = 'gem'
  else type = lives < 3 ? 'heart' : 'gem'
  // Never wall off the slope: too many hazards near spawn depth -> gem.
  const nearHazards = obs.filter((o) => o.alive && o.z < -80 && o.type !== 'gem' && o.type !== 'heart' && o.type !== 'pad').length
  if (nearHazards >= 2 && type !== 'gem' && type !== 'heart') type = 'gem'
  const x = rand(-3.7, 3.7)
  if (type === 'gem') {
    // Gem lines/arcs reward steering (and hopping).
    const arc = Math.random() < 0.4
    const n = 4 + Math.floor(Math.random() * 3)
    for (let i = 0; i < n; i++) {
      const gy = arc ? 0.9 + Math.sin((i / (n - 1)) * Math.PI) * 1.5 : 0.9
      addOb('gem', clamp(x + Math.sin(i * 0.9) * 0.7, -4, 4), gy, -96 - i * 3.2)
    }
    return
  }
  addOb(type, x, type === 'heart' ? 1.1 : 0, -96)
  if (type === 'pad') {
    // Air-gem arc ahead of the pad: launch and collect mid-flight.
    for (let i = 0; i < 5; i++) {
      const gy = 1.4 + Math.sin((i / 4) * Math.PI) * 2.6
      addOb('gem', clamp(x + rand(-0.4, 0.4), -4, 4), gy, -106 - i * 4.5)
    }
  }
}
function removeOb(o: Ob): void {
  o.alive = false
  G?.scene.remove(o.group)
}

// ---- HUD: icons + numbers only, no floating labels ----
let scoreHud: { set(v: number): void } | null = null
let distChip: { set(t: string): void; el: HTMLElement } | null = null
let gemChip: { set(t: string): void; el: HTMLElement } | null = null
let livesChip: { set(t: string): void; el: HTMLElement } | null = null
let comboChip: { set(t: string): void; el: HTMLElement } | null = null
let toastEl: HTMLDivElement | null = null, hintEl: HTMLDivElement | null = null
let popupLayer: HTMLDivElement | null = null, flashEl: HTMLDivElement | null = null
let muteBtn: HTMLButtonElement | null = null, playAgainBtn: HTMLButtonElement | null = null
let jumpBtn: HTMLButtonElement | null = null
let bannerRef: { dismiss(): void } | null = null
let toastTimer: ReturnType<typeof setTimeout> | null = null
function buildHud(game: RemixGameLike): void {
  game.hud.root.style.position = 'fixed'; game.hud.root.style.zIndex = '10'
  const sr = game.viewport.safeRect
  scoreHud = game.hud.score({ anchor: 'top' }); scoreHud?.set(0)
  distChip = game.hud.chip('0m', { anchor: 'top-left' })
  gemChip = game.hud.chip('◆ 0', { anchor: 'top-left' })
  livesChip = game.hud.chip('♥♥♥', { anchor: 'top-right' })
  comboChip = game.hud.chip('', { anchor: 'top-right' })
  const toastLayer = game.hud.layer('center')
  toastEl = document.createElement('div')
  const toastSize = Math.max(26, Math.min(38, Math.floor(sr.width / 14)))
  toastEl.style.cssText = `font-size:${toastSize}px;font-weight:800;color:#fff8e6;text-shadow:0 3px 12px rgba(0,0,0,.6);opacity:0;transition:opacity .25s ease-out,transform .25s ease-out;pointer-events:none;white-space:nowrap;text-align:center;transform:scale(1);`
  toastLayer.appendChild(toastEl)
  hintEl = document.createElement('div')
  hintEl.textContent = 'Drag to roll · tap to hop'
  hintEl.style.cssText = 'font-size:14px;font-weight:600;letter-spacing:.06em;color:rgba(255,255,255,.95);text-shadow:0 1px 6px rgba(0,0,0,.6);pointer-events:none;white-space:nowrap;text-align:center;animation:erpulse 1.4s ease-in-out infinite;'
  toastLayer.appendChild(hintEl)
  const style = document.createElement('style')
  style.textContent = '@keyframes erpulse { 0%,100% { opacity:.65; transform:scale(1);} 50% { opacity:1; transform:scale(1.05);} }'
  game.hud.root.appendChild(style)
  popupLayer = game.hud.layer('center')
  if (popupLayer) { popupLayer.style.position = 'relative'; popupLayer.style.zIndex = '11' }
  flashEl = document.createElement('div')
  flashEl.style.cssText = 'position:fixed;inset:0;background:radial-gradient(ellipse at center,transparent 45%,rgba(255,30,30,.55) 100%);opacity:0;pointer-events:none;z-index:11;transition:opacity .12s ease-out;'
  game.hud.root.appendChild(flashEl)
  muteBtn = game.hud.button('🔊', () => {
    const g = G; if (!g) return
    try {
      g.audio.setMuted(!g.audio.muted); syncMuteFromBus(g.audio.muted)
      if (muteBtn) muteBtn.textContent = g.audio.muted ? '🔇' : '🔊'
    } catch { /* silent */ }
  }, { anchor: 'bottom-right', variant: 'ghost' })
  jumpBtn = game.hud.button('⬆', () => { ensureAudio(); hop() }, { anchor: 'bottom', variant: 'cta' })
  if (jumpBtn) jumpBtn.style.display = 'none'
  playAgainBtn = game.hud.button('▶ Play Again', () => { G?.restart() }, { anchor: 'bottom', variant: 'cta' })
  if (playAgainBtn) playAgainBtn.style.display = 'none'
}
function showToast(text: string, ms = 1200): void {
  if (!toastEl) return
  toastEl.textContent = text; toastEl.style.opacity = '1'; toastEl.style.transform = 'scale(1.12)'
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { if (toastEl) { toastEl.style.opacity = '0'; toastEl.style.transform = 'scale(1)' } }, ms)
}
let lastPopupAt = 0
function spawnPopup(text: string, color: string): void {
  // Minimal numeric popups only (+25), throttled hard.
  if (!popupLayer) return
  const now = performance.now()
  if (now - lastPopupAt < 260) return
  lastPopupAt = now
  const d = document.createElement('div')
  const dx = (Math.random() * 120 - 60).toFixed(0)
  d.textContent = text
  d.style.cssText = `position:absolute;left:calc(50% + ${dx}px);top:42%;transform:translate(-50%,0);font-size:26px;font-weight:900;color:${color};text-shadow:0 2px 8px rgba(0,0,0,.6);opacity:1;transition:transform .7s ease-out,opacity .7s ease-out;pointer-events:none;white-space:nowrap;z-index:11;`
  popupLayer.appendChild(d)
  requestAnimationFrame(() => { d.style.transform = 'translate(-50%,-64px) scale(1.12)'; d.style.opacity = '0' })
  setTimeout(() => d.remove(), 800)
}
function tryUnlock(key: AchKey): void {
  if (attemptedUnlocks.has(key)) return
  attemptedUnlocks.add(key)
  try {
    const g = G; if (!g) return
    const api = g.platform.achievements as unknown as
      | { isUnlocked?: (k: string) => boolean; unlock?: (k: string) => Promise<unknown> } | null | undefined
    if (!api || typeof api.unlock !== 'function') return
    if (typeof api.isUnlocked === 'function' && api.isUnlocked(key)) return
    void api.unlock(key).then((res) => {
      const r = res as { ok?: boolean; unlocked?: boolean } | null
      if (r && r.ok && r.unlocked) { showToast(`🏆 ${ACH_NAME[key]}`); sfxAch() }
    }).catch(() => { /* keep playing */ })
  } catch { /* never crash */ }
}
function updateHud(): void {
  scoreHud?.set(score)
  distChip?.set(`${Math.floor(distance)}m`)
  gemChip?.set(`◆ ${gems}`)
  livesChip?.set(lives > 0 ? '♥'.repeat(lives) : '♥')
  if (comboChip) {
    comboChip.el.style.display = streak >= 2 && phase !== 'over' ? '' : 'none'
    if (streak >= 2) comboChip.set(`🔥 x${comboAt(streak)}`)
  }
}
function checkAchievements(): void {
  if (gems >= 1) tryUnlock('first-gem')
  if (gems >= 20) tryUnlock('gem-rush')
  if (distance >= 700) tryUnlock('long-roll')
}

// ---- Gameplay ----
function hop(): void {
  if (phase !== 'play') return
  if (hopY > 0 || hopCd > 0) return
  vy = HOP_VY; hopY = 0.01; hopCd = 0.55; squashT = -0.18 // stretch up
  burst(playerX, 0.25, 0.7, 0xe8d9b0, 10, 1.4, 1.2, 0.45)
  sfxHop()
  try { G?.platform.haptic?.('light') } catch { /* ignore */ }
}
function launchPad(o: Ob): void {
  vy = PAD_VY; hopY = Math.max(hopY, 0.05); hopCd = 0.8; squashT = -0.25
  airborneFromPad = true
  burst(o.x, 0.6, 0, 0x2ec4b6, 26, 2.6, 3.4, 0.7)
  burst(o.x, 0.6, 0, 0xffd23f, 16, 2, 4, 0.6)
  sfxPad()
  tryUnlock('air-time')
  try { rig.shake(0.18) } catch { /* ignore */ }
  try { G?.platform.haptic?.('medium') } catch { /* ignore */ }
}
function collectGem(o: Ob): void {
  gems++; streak++; bestStreak = Math.max(bestStreak, streak)
  const pts = gemPoints(streak)
  score += pts
  cheerT = 0.45
  burst(o.x, o.y, 0, 0xffe97a, 16, 1.8, 2.6, 0.6)
  spawnPopup(`+${pts}`, '#ffe97a')
  sfxGem()
  if (score > best) best = score
  checkAchievements()
  updateHud()
}
function nearMiss(o: Ob): void {
  streak++; bestStreak = Math.max(bestStreak, streak)
  const pts = nearMissPoints(streak)
  score += pts
  spawnPopup(`+${pts}`, '#b8f1cc')
  burst(playerX, 0.9 + hopY, 0.4, 0xffffff, 8, 1.6, 1.4, 0.4)
  sfxNear()
  if (score > best) best = score
  updateHud()
}
function hurtPlayer(): void {
  const res = applyDamage(lives, invulnT)
  if (!res.hurt) return
  lives = res.lives; streak = 0; invulnT = 1.4; dizzyT = 1; redFlashT = 0.35
  if (flashEl) flashEl.style.opacity = '1'
  burst(playerX, 1 + hopY, 0, 0xff5a3c, 24, 2.6, 3.2, 0.7)
  sfxHit()
  try { rig.shake(0.55) } catch { /* ignore */ }
  try { G?.platform.haptic?.('medium') } catch { /* ignore */ }
  updateHud()
  if (res.dead) endRun()
}

// Input: drag = continuous steering (high sensitivity), tap upper /
// Space / ⬆ button = hop, arrow/A-D keys steer while held.
let pressX = 360, pressY = 700, lastDragX = 360, pressHeld = false
let pressStartedRun = false, draggedThisPress = false
function pressDown(x: number, y: number): void {
  ensureAudio()
  pressHeld = true; pressStartedRun = false; draggedThisPress = false
  pressX = x; pressY = y; lastDragX = x
  if (phase === 'menu') { pressStartedRun = true; startRun(); if (hintEl) hintEl.style.display = 'none'; return }
  if (phase === 'play' && hintEl) hintEl.style.display = 'none'
}
function bindInput(game: RemixGameLike): void {
  game.input.on('press', (data) => {
    try { void game.audio.unlock() } catch { /* ignore */ }
    pressDown(data.x, data.y)
  })
  game.input.on('drag', (data) => {
    if (phase !== 'play') return
    const dx = data.x - lastDragX
    lastDragX = data.x
    if (Math.abs(data.x - pressX) > 14) draggedThisPress = true
    // High sensitivity: ~180 design px of drag crosses the whole slope.
    targetX = clamp(targetX + dx * 0.048, -SLOPE_HALF, SLOPE_HALF)
  })
  game.input.on('release', (data) => {
    pressHeld = false
    if (pressStartedRun) { pressStartedRun = false; return }
    if (phase !== 'play' || draggedThisPress) return
    const moved = Math.hypot(data.x - pressX, data.y - pressY)
    if (moved > 30) return
    hop() // tap anywhere = hop
  })
  window.addEventListener('keydown', (e) => {
    const k = e.key.toLowerCase()
    if (k === ' ' || k === 'enter' || k === 'arrowup' || k === 'w') {
      e.preventDefault()
      if (phase === 'menu') pressDown(360, 490)
      else if (phase === 'play') hop()
      return
    }
    if (k === 'r' && phase === 'over') { startRun(); return }
    if (k === 'arrowleft' || k === 'a') { if (phase === 'menu') pressDown(360, 490); else keyDir = -1 }
    if (k === 'arrowright' || k === 'd') { if (phase === 'menu') pressDown(360, 490); else keyDir = 1 }
  })
  window.addEventListener('keyup', (e) => {
    const k = e.key.toLowerCase()
    if ((k === 'arrowleft' || k === 'a') && keyDir < 0) keyDir = 0
    if ((k === 'arrowright' || k === 'd') && keyDir > 0) keyDir = 0
  })
}

// Run flow
function clearField(): void {
  for (const o of obs) if (o.alive) G?.scene.remove(o.group)
  obs.length = 0
}
function resetRunState(): void {
  score = 0; lives = 3; gems = 0; streak = 0; bestStreak = 0
  distance = 0; playerX = 0; targetX = 0; lean = 0
  hopY = 0; vy = 0; hopCd = 0; squashT = 0; keyDir = 0; airborneFromPad = false
  invulnT = 0; spawnT = 1; gameOverSent = false
  clearField()
  applyZone()
}
function resetToMenu(): void {
  phase = 'menu'
  resetRunState()
  if (hintEl) hintEl.style.display = ''
  if (playAgainBtn) playAgainBtn.style.display = 'none'
  if (jumpBtn) jumpBtn.style.display = 'none'
  bannerRef?.dismiss(); bannerRef = null
  updateHud()
}
function startRun(): void {
  resetRunState()
  phase = 'play'
  if (playAgainBtn) playAgainBtn.style.display = 'none'
  if (jumpBtn) jumpBtn.style.display = ''
  bannerRef?.dismiss(); bannerRef = null
  ensureAudio(); sfxHorn(); showToast('🔥', 800)
  updateHud()
}
function endRun(): void {
  if (phase === 'over' || gameOverSent) return
  phase = 'over'; gameOverSent = true
  if (score > best) best = score
  burst(playerX, 1.4, 0, 0xff8c42, 40, 3.6, 4.4, 0.9)
  for (const c of CONFETTI) burst(playerX, 2.6, 0, c, 16, 3.2, 4.2, 1.15)
  sfxHit()
  const g = G
  if (g) {
    try {
      g.platform.saveState({ best })
      const saves = g.platform.saves as unknown as
        | { put?: (arg: { slot: string; data: Record<string, unknown> }) => Promise<unknown> } | null | undefined
      if (saves && typeof saves.put === 'function') void saves.put({ slot: 'main', data: { best } }).catch(() => undefined)
    } catch { /* ignore */ }
    try { bannerRef = g.hud.banner('🏁', `Score ${score} · ◆ ${gems} · ${Math.floor(distance)}m · Best ${best}`) } catch { /* ignore */ }
    try { g.gameOver(score) } catch { /* ignore */ }
  }
  if (jumpBtn) jumpBtn.style.display = 'none'
  if (playAgainBtn) playAgainBtn.style.display = ''
  updateHud()
}

// Simulation (fixed-step from createGame)
function updateSim(step: number): void {
  scheduleMusic()
  cheerT = Math.max(0, cheerT - step)
  dizzyT = Math.max(0, dizzyT - step)
  squashT = squashT > 0 ? Math.max(0, squashT - step) : Math.min(0, squashT + step)
  if (redFlashT > 0) { redFlashT -= step; if (redFlashT <= 0 && flashEl) flashEl.style.opacity = '0' }
  const rolling = phase === 'play' || phase === 'menu'
  const speed = phase === 'play' ? speedAt(distance) : 7
  if (phase === 'play') {
    distance += speed * step
    score += Math.floor(speed * step) // distance points trickle
    applyZone()
    checkAchievements()
    invulnT = Math.max(0, invulnT - step)
    hopCd = Math.max(0, hopCd - step)
    if (keyDir !== 0) targetX = clamp(targetX + keyDir * step * 11, -SLOPE_HALF, SLOPE_HALF)
    spawnT -= step
    if (spawnT <= 0) { spawnOb(); spawnT = spawnIntervalAt(distance) * rand(0.85, 1.2) }
    if (Math.floor(distance) !== lastHudDist) { lastHudDist = Math.floor(distance); updateHud() }
  }
  // Continuous steering: instant retarget, lean from steering error.
  if (phase === 'play') {
    playerX = steerStep(playerX, targetX, step)
    lean += (clamp((targetX - playerX) * 0.42, -1, 1) - lean) * Math.min(1, step * 22)
  } else {
    lean *= Math.pow(0.001, step)
  }
  // Hop / pad flight physics; landing always resolves with squash.
  if (hopY > 0 || vy > 0) {
    const air = airStep(hopY, vy, step)
    hopY = air.y; vy = air.vy
    if (air.landed) {
      squashT = 0.22
      airborneFromPad = false
      burst(playerX, 0.2, 0.5, 0xe8d9b0, 14, 1.8, 1.4, 0.5)
      sfxLand()
      try { rig.shake(0.1) } catch { /* ignore */ }
    }
  }
  if (!rolling) return
  // Slope texture scroll + parallax layers
  if (groundTex) groundTex.offset.y += (speed * step) / GROUND_TILE
  for (const p of bankProps) {
    p.g.position.z += speed * p.speedF * step
    if (p.g.position.z > 14) { p.g.position.z -= 126; p.g.position.x = (p.g.position.x < 0 ? -1 : 1) * rand(6.2, 10.5) }
  }
  for (const h of hills) {
    h.g.position.z += speed * h.speedF * step
    if (h.g.position.z > 18) { h.g.position.z -= 130; h.g.position.x = (h.g.position.x < 0 ? -1 : 1) * rand(14, 26) }
  }
  for (const v of volcanoes) {
    v.g.position.z += speed * v.speedF * step
    if (v.g.position.z > -70) v.g.position.z -= 55
  }
  for (const c of clouds) {
    c.g.position.z += speed * c.speedF * step
    if (c.g.position.z > 16) { c.g.position.z -= 128; c.g.position.x = rand(-32, 32) }
  }
  // Ember/dust trail behind the rolling dragon
  dustT -= step
  if (dustT <= 0) {
    dustT = 0.055
    burst(playerX + rand(-0.4, 0.4), 0.25 + hopY * 0.5, 0.9, hopY > 0.4 ? 0xffb03a : 0xe8d9b0, 2, 0.7, 1, 0.55)
    if (Math.random() < 0.5) burst(playerX, 0.5 + hopY, 0.8, 0xff7a3c, 1, 0.5, 1.6, 0.7)
  }
  if (phase !== 'play') return
  // Obstacles approach; each resolves exactly once crossing z=0
  // (prevZ<0<=z catches lag frames that jump past the plane).
  for (const o of obs) {
    if (!o.alive) continue
    o.prevZ = o.z
    o.z += speed * step
    if (o.type === 'log') {
      o.x += o.driftDir * step * (1 + distance * 0.0012)
      if (o.x > 3.4) { o.x = 3.4; o.driftDir = -1 }
      if (o.x < -3.4) { o.x = -3.4; o.driftDir = 1 }
    }
    if (o.type === 'gem' && o.z > -7 && o.z < 0.5) {
      const dx = playerX - o.x, dy = 0.85 + hopY - o.y
      if (Math.abs(dx) < 2.3 && Math.abs(dy) < 2.2) { // magnet-ish pull
        o.x += dx * Math.min(1, step * 6)
        o.y += dy * Math.min(1, step * 6)
      }
    }
    o.group.position.x = o.x
    o.group.position.y = o.y
    o.group.position.z = o.z
    if (!o.resolved && o.prevZ < 0 && o.z >= 0 && phase === 'play') {
      o.resolved = true
      const dx = o.x - playerX
      if (o.type === 'pad') {
        if (Math.abs(dx) < 1.3 && (hopY < 0.6 || (hopY < 1.3 && vy < 0))) launchPad(o)
      } else if (o.type === 'boulder' || o.type === 'lava' || o.type === 'log' || o.type === 'wall') {
        if (obstacleHits(o.type, dx, hopY, o.gapX, playerX)) {
          burst(o.type === 'wall' ? playerX : o.x, 0.9, 0, o.type === 'lava' ? 0xff5a1a : 0x9a8a7a, 22, 2.6, 3.2, 0.7)
          hurtPlayer()
        } else if (isNearMiss(o.type, dx, hopY)) {
          nearMiss(o)
        }
      }
    }
    if ((o.type === 'gem' || o.type === 'heart') && !o.resolved && Math.abs(o.z) < 1.15 && phase === 'play') {
      const dx = Math.abs(o.x - playerX)
      const dy = Math.abs(o.y - (0.85 + hopY))
      if (dx < 1.05 && dy < 1.4) {
        o.resolved = true
        if (o.type === 'gem') collectGem(o)
        else {
          lives = Math.min(3, lives + 1)
          burst(o.x, o.y, 0, 0xff5a8a, 22, 2, 3.2, 0.8)
          spawnPopup('♥', '#ffb3c9')
          sfxHeart(); updateHud()
        }
        removeOb(o)
        continue
      }
    }
    if (o.z > 8) removeOb(o) // watchdog despawn
  }
}

// Render: chase camera sways with steering, dragon alive
const camTarget = new THREE.Object3D()
camTarget.position.set(0, 0.7, -11)
const rig = shakeRig(
  followRig(camTarget, { offset: new THREE.Vector3(0, 8.8, 17.5), smoothing: 0.16, fov: 60 }),
  { maxOffset: 0.4, maxRoll: 0.05, decay: 1.9 },
)
function renderFrame(dt: number): void {
  renderTime += dt
  camTarget.position.x = playerX * 0.62
  camTarget.position.y = 0.7 + hopY * 0.35 + Math.sin(renderTime * 2.1) * 0.13 // bob + rise on flight
  const speedF = phase === 'play' ? speedAt(distance) : 7
  if (dragon) {
    dragon.position.set(playerX, hopY, 0)
    dragon.rotation.z = -lean * 0.3
    dragon.rotation.y = -lean * 0.34
    dragon.visible = !(invulnT > 0 && Math.floor(renderTime * 14) % 2 === 0) // invuln blink
    const sq = squashT !== 0 ? Math.sign(squashT) * Math.min(1, Math.abs(squashT) / 0.22) : 0
    dragon.scale.set(1 + sq * 0.16, 1 - sq * 0.2, 1 + sq * 0.16) // squash/stretch
  }
  if (dragonBall) dragonBall.rotation.x -= dt * (speedF / 0.82) * (phase === 'over' ? 0.15 : 1)
  if (dragonHead) {
    dragonHead.rotation.z = -lean * 0.45 + (dizzyT > 0 ? Math.sin(renderTime * 16) * 0.32 * dizzyT : 0)
    dragonHead.rotation.y = lean * 0.4
    dragonHead.position.y = 1.62 + (cheerT > 0 ? Math.abs(Math.sin(renderTime * 14)) * 0.15 : Math.sin(renderTime * 5.2) * 0.045)
    dragonHead.rotation.x = hopY > 0.3 ? -0.28 : Math.sin(renderTime * 3.4) * 0.06 // looks up in flight
  }
  const blink = Math.sin(renderTime * 1.7) > 0.985 ? 0.12 : 1
  if (eyeL) eyeL.scale.y = blink
  if (eyeR) eyeR.scale.y = blink
  const flap = hopY > 0.25 ? Math.sin(renderTime * 22) * 0.75 : Math.sin(renderTime * 6) * 0.18
  if (wingL) wingL.rotation.z = 0.25 + flap
  if (wingR) wingR.rotation.z = -0.25 - flap
  if (tail) tail.rotation.y = Math.sin(renderTime * 7) * 0.4 - lean * 0.6
  for (const s of swayers) s.o.rotation.z = Math.sin(renderTime * 2.2 + s.ph) * 0.05
  for (const o of obs) {
    if (!o.alive) continue
    if (o.type === 'boulder' && o.spin) o.spin.rotation.x += dt * speedF * 0.55
    else if (o.type === 'log' && o.spin) o.spin.rotation.x += dt * speedF * 0.5
    else if (o.type === 'lava' && o.spin) {
      const p = 1 + Math.sin(renderTime * 6 + o.phase) * 0.09
      o.spin.scale.set(p, 1, p)
    } else if (o.type === 'pad' && o.spin) {
      const p = 1 + Math.sin(renderTime * 5 + o.phase) * 0.07
      o.spin.scale.set(p, 1, p)
    } else if ((o.type === 'gem' || o.type === 'heart') && o.spin) {
      o.spin.rotation.y += dt * 3.6
      o.spin.position.y = Math.sin(renderTime * 4 + o.phase) * 0.14
    }
  }
  if (particlePoints && particlePos && particleCol) {
    for (let i = 0; i < particles.length; i++) {
      const pt = particles[i]
      if (pt.alive) {
        pt.life += dt
        if (pt.life >= pt.maxLife) { pt.alive = false; pt.y = -99 }
        else {
          pt.x += pt.vx * dt; pt.y += pt.vy * dt; pt.z += (pt.vz + speedF * 0.55) * dt
          pt.vy -= 5.5 * dt
        }
      }
      particlePos[i * 3] = pt.x; particlePos[i * 3 + 1] = pt.y; particlePos[i * 3 + 2] = pt.z
      particleCol[i * 3] = pt.r; particleCol[i * 3 + 1] = pt.g; particleCol[i * 3 + 2] = pt.b
    }
    particlePoints.geometry.attributes.position.needsUpdate = true
    particlePoints.geometry.attributes.color.needsUpdate = true
  }
}

// Boot
const game = await createGame({
  design: { width: 720, height: 1080 },
  camera: rig,
  fixedStep: 1 / 60,
  setup(g) {
    G = g
    try { buildWorld(g) } catch { /* HUD/menu must still show */ }
    buildHud(g); bindInput(g)
    try {
      const st = g.platform.state
      if (st && typeof st.best === 'number') best = st.best
    } catch { /* ignore */ }
    try {
      const saves = g.platform.saves as unknown as
        | { get?: (slot: string) => Promise<{ data?: Record<string, unknown> } | null> } | null | undefined
      if (saves && typeof saves.get === 'function') {
        void saves.get('main').then((slot) => {
          const b = slot?.data?.best
          if (typeof b === 'number' && b > best) { best = b; updateHud() }
        }).catch(() => undefined)
      }
    } catch { /* ignore */ }
    try {
      g.platform.onToggleMute((m) => {
        syncMuteFromBus(m)
        if (muteBtn) muteBtn.textContent = m ? '🔇' : '🔊'
      })
    } catch { /* ignore */ }
    resetToMenu()
  },
  restart() { startRun() },
  update(_g, step) { updateSim(step) },
  render(_g, dt) { renderFrame(dt) },
})
void game

;(window as unknown as { __erState?: unknown }).__erState = {
  get phase() { return phase },
  get score() { return score },
  get best() { return best },
  get gems() { return gems },
  get hearts() { return lives },
  get lives() { return lives },
  get combo() { return comboAt(streak) },
  get streak() { return streak },
  get distance() { return Math.floor(distance) },
  get playerX() { return playerX },
  get targetX() { return targetX },
  get hopY() { return hopY },
  get speed() { return speedAt(distance) },
  get phaseZone() { return zone },
  get obstacles() { return obs.filter((o) => o.alive).length },
  get achievementsAttempted() { return [...attemptedUnlocks] },
  start() { if (phase === 'menu') startRun() },
  restart() { startRun() },
  steer(x: number) { targetX = clamp(x, -SLOPE_HALF, SLOPE_HALF) },
  hop() { hop() },
}

# Ember Roll

Endless downhill roller: a baby dragon curled into a ball rolls down a
wide volcanic slope. Drag/swipe (or arrow/A-D keys) steers
CONTINUOUSLY (not lanes, instant retarget, lean feedback); tap /
Space / ⬆ button hops (cooldown) to clear lava cracks. Boulders,
lava pools (60m+), jump pads with air-gem arcs (120m+), gap walls
(200m+), sideways-rolling logs (320m+), golden gems (magnet pickup),
rare hearts, near-miss bonus. 3 hearts, invulnerability blink, combo
to x8, speed 11→28 + spawn density ramp, phases every 400m (Green
Hills → Sunset Canyon → Volcano Night). Built free (0 credits) as a
local Remix project for Studio "Import Game". English
name/description/achievements, no "3D" in the title.

Visibly volumetric (fix for Penalty Pup / Sky Tank reading flat/2D):
angled chase camera behind+above (FOV 60, sway/bob/shake, look ahead
down the slope), procedurally TEXTURED scrolling slope receding into
fog, rounded layered models only (sphere-canopy trees, flattened-
sphere hills, rounded volcano cones — no flat triangles), parallax
bank props / hills / volcanoes / clouds, directional shadows + blob
shadows. On-screen text near zero: HUD icons+numbers only, one tiny
hint that hides on first input, numeric popups throttled.

Keep index.html, remix.json and the game-main.ts entry.

## Rules
- lifecycle scored. Best only via platform.saveState + platform.saves —
  NEVER browser storage (Build Security rejects).
- 4 achievements wired via platform.achievements.unlock(key):
  first-gem (1 gem), air-time (jump pad launch), gem-rush (20 gems in
  a run), long-roll (700m). No XP from custom achievements.
- HUD root fixed z-index 10, popup/flash 11, canvas no z-index.
- Music 132 BPM throughout + synth SFX <1s + mute via host bus.
  Alive: rolling spotted ball, head peeking back (blinks, cheers,
  dizzy), wing flap, tail wag, squash/stretch, ember trail, trees
  sway, particles, shake, haptics, red damage flash.
- Controls instant: continuous steering, exponential approach capped
  17 u/s, target retargets mid-move (buffered direction), immediate
  lean, high drag sensitivity (~180px crosses the slope).
- Physics/state machine: every obstacle resolves exactly once
  crossing z=0 (prevZ<0<=z, lag-frame safe) or despawns z>8, hop/pad
  flight always lands (squash), invulnerability 1.4s expires, run
  always ends at 0 hearts, restart resets fully.
- Playtest hook window.__erState (phase/score/best/gems/hearts/combo/
  distance/playerX/hopY/speed/phaseZone + start/restart/steer/hop).

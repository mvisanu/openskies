# PROMPT: Build "OpenSkies" — a Browser-Based Flight Simulator

## Mission

Build a 3D flight simulator in the browser, inspired by Microsoft Flight Simulator. Single-page app, Three.js, no backend. Prioritize flight feel and frame rate over visual fidelity. A playable aircraft over procedurally generated terrain with working instruments beats a photoreal cockpit that stutters.

Work in phases. Each phase must run and be flyable before starting the next. Do not skip ahead.

## Tech Stack (non-negotiable)

- Three.js (latest stable) for rendering
- Vanilla JS or TypeScript — no React, no framework
- Vite for dev/build
- Zero backend, zero paid APIs. All terrain/scenery procedural
- Target 60 FPS on mid-range hardware; degrade gracefully via quality settings

## Phase 1 — Flight Core (must fly before anything else)

### Flight model (simplified but honest physics, not arcade)

- Rigid body with mass, inertia; integrate at fixed timestep (120 Hz physics, decoupled from render)
- Four forces: lift, weight, thrust, drag
  - Lift = 0.5 * rho * V^2 * S * CL, where CL is a function of angle of attack (linear region + stall break at ~15° AoA)
  - Induced + parasitic drag; drag rises sharply past stall
  - Air density rho decreases with altitude (ISA model is fine)
- Control surfaces: elevator (pitch), ailerons (roll), rudder (yaw) — apply moments, not direct rotation
- Throttle 0–100%, engine spool lag (~2s to full)
- Stall behavior: nose drop + buffet (camera shake), recoverable
- Ground handling: gear contact, rolling friction, nosewheel steering below 50 kts, crash detection (vertical speed > 600 fpm at touchdown or terrain collision = crash state + reset)

### Default aircraft

Single-engine GA plane (Cessna 172-class numbers):
- Mass 1,100 kg, wing area 16.2 m², stall ~48 KIAS clean, cruise ~120 KIAS, Vne 163 KIAS, ~180 HP

### Controls

- Keyboard: arrows = pitch/roll, A/D = rudder, W/S or +/- = throttle, G = gear, F = flaps (3 detents), B = brakes, C = camera, P = pause, R = reset
- Gamepad support via Gamepad API (left stick = pitch/roll, triggers = rudder, right stick = camera)
- Mouse-drag free-look in cockpit view

### Cameras

1. Chase cam (default) — smoothed follow with slight lag
2. Cockpit cam — fixed eyepoint with instrument panel visible
3. Free orbit cam
4. Tower/flyby cam

## Phase 2 — World

### Terrain

- Procedural heightmap: layered simplex noise (continent shape + mountain ridges + rolling detail)
- Chunked LOD: quadtree or clipmap, chunks load/unload around aircraft; no hitching — generate in a Web Worker
- Texture by altitude/slope: water (flat blue plane at sea level with animated normal-map shimmer), beach, grassland, forest green, rock, snow caps
- Draw distance ≥ 30 km with fog blending at the far edge
- Scattered low-poly trees (instanced meshes) on forest-classified terrain, density-capped

### Sky & atmosphere

- Gradient sky dome, sun with lens flare, directional light matching sun position
- Day/night cycle (adjustable time-of-day slider; default fixed at 10:00)
- Distance fog tinted to horizon color
- Simple volumetric-look clouds: billboarded sprite clusters at 2 layer altitudes, drift with wind

### Airports

- 3 procedurally placed airports on flat-enough terrain, min 20 km apart
- Each: asphalt runway (1,000 m, numbered ends, centerline + threshold markings), taxiway stub, apron, 2–3 simple hangar boxes, windsock (animates with wind), PAPI lights on runway 1
- Spawn menu lets you pick airport + runway or airborne start (3,000 ft, 100 kts, trimmed)

### Wind

- Steady wind vector (direction + speed, configurable in settings), affects flight model and windsock
- Light turbulence: low-frequency noise added to forces, intensity slider

## Phase 3 — Instruments & HUD

### Cockpit panel (2D canvas overlay or textured plane — pick whichever hits frame rate)

Six-pack, all functional and driven by the flight model:
1. Airspeed indicator (KIAS, with white/green/yellow arcs + redline)
2. Attitude indicator (artificial horizon, pitch ladder, bank marks)
3. Altimeter (three-needle or drum, feet MSL)
4. Turn coordinator
5. Heading indicator (compass card)
6. Vertical speed indicator (fpm)

Plus: tachometer, flap position, gear indicator lights, stall warning light + audio tone

### HUD (toggleable, on in chase cam)

Airspeed, altitude, heading tape, AoA readout, throttle %, wind arrow, mini G-meter

## Phase 4 — Gameplay & Polish

- **Free flight** mode (default)
- **Challenges**: (a) landing challenge — spawn on 3-mile final, scored on touchdown vertical speed + centerline distance + distance from threshold; (b) ring race — fly through 10 floating rings, timed
- Sound: engine loop pitched to RPM, wind rush scaled to airspeed, gear clunk, stall horn, touchdown screech — synthesize with WebAudio or use free CC0 samples embedded as base64/small files
- Settings panel: graphics quality (terrain draw distance, tree density, shadow toggle), controls sensitivity, invert pitch, wind config
- Pause menu with restart / change airport / controls reference card
- Persistent best scores for challenges via localStorage — wrap in try/catch and no-op if unavailable

## Engineering Rules

- Fixed-timestep physics with accumulator; render interpolates. Never tie physics to requestAnimationFrame delta directly
- All heavy generation (terrain chunks, tree placement) in Web Workers
- Object pooling for chunks and instanced meshes; no per-frame allocations in the hot loop
- Single source of truth for aircraft state; instruments/HUD/cameras read from it, never mutate
- Modules: `physics/`, `world/`, `aircraft/`, `instruments/`, `cameras/`, `audio/`, `ui/`, `main.ts`
- FPS counter + physics-step time in a debug overlay (backtick to toggle)
- Every phase ends with: run it, fly a full circuit (takeoff → pattern → landing), fix what breaks, then commit

## Acceptance Test (final)

From spawn at airport 1: taxi, take off, climb to 3,000 ft, cruise to airport 2 (following heading indicator), enter pattern, land with gear down and flaps, come to a stop on the runway — all at ≥ 50 FPS with no console errors, keyboard only.

## Explicitly Out of Scope

Real-world scenery/satellite data, multiplayer, ATC, weather radar, jet aircraft, VR, mobile touch controls. Do not build these even if easy.

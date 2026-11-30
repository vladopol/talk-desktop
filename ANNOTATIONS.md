<!--
  - SPDX-FileCopyrightText: 2026 Vladimir Poluliashenko
  - SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Drawing over a screen share

**Status: prototype, stage 1 written on branch `feat/annotations`, not yet tried in a real call.**
Like everything in [CUSTOM-BUILD.md](CUSTOM-BUILD.md), this is specific to the fork.

## Contents

- [Goal and scope](#goal-and-scope)
- [Architecture](#architecture)
- [Painting into the video](#painting-into-the-video)
- [Protocol](#protocol)
- [Viewer side](#viewer-side)
- [Toolbar](#toolbar)
- [Connecting to Talk](#connecting-to-talk)
- [Implementation status](#implementation-status)
- [Measurements](#measurements)
- [Open questions](#open-questions)
- [Test plan](#test-plan)

## Goal and scope

Every participant of a call can draw over a screen share, mostly the viewers rather than the
presenter, and **everyone sees the drawing**: the presenter, the other viewers, participants in a
browser or on a phone. It works the same whatever is shared: all screens, one screen, or one
window. When the drawing mode is turned on, a toolbar like Kontur.Talk's shows up.

**Requirements:**

- the presenter runs Talk Desktop with this module. It is the presenter's client that puts the
  strokes into the video;
- a participant who draws runs Talk Desktop with this module. In a browser or on a phone you
  see the strokes but cannot draw, because the web Talk on the server is the stock spreed app
  and has no such module.

## Architecture

Two other designs fail the requirements:

| Design | Why not |
|---|---|
| A transparent window over the presenter's screen, captured with it | A window share captures that window only, so the strokes would not be in it |
| Every client paints the strokes over the received video | Browsers and phones run stock spreed and would show nothing |

Instead, **the presenter's Talk Desktop paints the strokes into the frames of the share
before they are encoded**:

```
viewer (Talk Desktop)            presenter (Talk Desktop)                     everyone
 pointer ─► Viewer ──signaling──► Host ─► Scene ─► Compositor ─► WebRTC ─► video with strokes
   │                                │       ▲          ▲
   └─ own stroke over the video     │       │   getUserMedia (screen or window)
      until the video shows it      └─► other drawers (relayed, for erasing and undo)
```

- **Scene** (`src/annotations/scene.ts`): the strokes, keyed by author session and stroke id,
  plus the painting and hit-testing code shared by both sides.
- **Host** (`talk/host.ts`): on the presenter's side. Holds the scene, takes changes from the
  participants who draw, and relays every change to the others who draw.
- **Compositor** (`talk/capture.ts`): wraps `getUserMedia` for screen and window captures and
  sends Talk a generated track instead of the captured one, with the strokes painted into each
  frame.
- **Viewer** (`talk/viewer.ts`): on the drawer's side. Sends strokes, keeps a copy of the scene
  to erase and undo with, and handles undo and redo.
- **AnnotationLayer / AnnotationToolbar / AnnotationCallButton**: the UI over the screen share
  and in the call's bottom bar.

Nothing runs in the main process. Everything is in the Talk window's renderer.

## Painting into the video

`AnnotationCapture.install()` wraps `navigator.mediaDevices.getUserMedia` after the screenshare
indicator has wrapped it. The indicator keeps the getUserMedia it found for the live previews
of the screensharing dialog, so those previews stay unpainted. For a request with
`chromeMediaSource: 'desktop'`:

1. The captured video track goes into a `MediaStreamTrackProcessor`, and Talk gets a
   `MediaStreamTrackGenerator` track instead (Chromium's breakout box, both available on the
   window in Electron 44).
2. While there are no strokes, each frame is passed on unchanged, only with a new timestamp.
3. While there are strokes, the frame is drawn onto an `OffscreenCanvas` with the strokes
   over it. The strokes are kept on a cached overlay canvas, repainted only when they change or
   while a laser fades.
4. When the strokes change and the screen stands still, the last frame is sent again with the
   new strokes, at most 30 times a second.
5. **Keep-alive:** a capture of a still screen may deliver no frames, and a generated track does
   not pass the encoder's requests for a fresh frame on to the capture. So the last frame is
   sent again after 1 s without one. Otherwise a participant joining later would see nothing
   until the screen changes.

**Lifecycle:**

- When Talk calls `stop()` on the generated track, the capture is stopped too. The screenshare
  indicator sees this through its own wrapper of the captured track's `stop()`.
- When the OS ends the capture, the processor's stream ends. The compositor stops and
  dispatches `ended` on the generated track, which is how Talk learns that sharing stopped.

**Effect on the encoding:** a generated track is no longer a screencast to WebRTC.
`contentHint = 'detail'` keeps the encoder preferring resolution over frame rate, as it does
for a screen capture. This is still to be compared in `webrtc-internals`.

The presenter sees the strokes in their own preview of the share in the call view.

## Protocol

Messages go over the call's signaling as `type: 'an'`, `v: 1`, through the same path as the
remote control's `rc` messages: `signaling.emit('message', { …, to })`. The server-set
`from` decides who the author is. Positions are integers 0…10 000 across the frame on both
axes. Widths and font sizes are in thousandths of the frame height. Validation and limits are
in `src/annotations/protocol.ts`.

| op | Direction | Fields | Meaning |
|---|---|---|---|
| `hello` | everyone ↔ everyone | `host`, `re?` | The module is there; `host`: this client shares and takes strokes. Sent to every participant on joining the call, when sharing starts or stops, and on reconnect; every first hello is answered once |
| `sub` | viewer → presenter | `on` | Drawing mode on or off for that share. On: the presenter sends the scene |
| `scene` | presenter → viewer | `list[{a, s, done?}]`, `first` | What is drawn already, in parts of at most 48 KiB |
| `add` | both | `s`, `a?`, `done?` | A whole stroke, new or replacing the one with the same id (shapes while they are being dragged, the first part of a path) |
| `pts` | both | `id`, `p`, `a?`, `done?` | More points of a path stroke, every 50 ms while drawing |
| `del` | both | `ids[[author, id]]` | Erase strokes. Anyone may erase anything, as on a whiteboard |
| `clear` | presenter → viewers | | Everything is gone (the presenter cleared it, or the share ended) |

`a`, the author, is set only by the presenter when it relays. The presenter drops a change that
carries `a`, and drops changes from anyone who has not subscribed or is not a participant of the
call. Viewers take changes only from the presenter they subscribed to.

**Limits:**

| Limit | Value |
|---|---|
| Points per stroke | 4 000 |
| Points per `pts` message | 400 |
| Strokes in total | 1 000 |
| Strokes per author | 300 |
| Text length | 500 characters |
| Messages per second, per sending session | 200 |

The largest stroke as JSON is about 40 KiB, under the 64 KiB limit of the signaling server.

## Viewer side

- **What is shown over the video.** The video shows the strokes after the round trip through
  the presenter and the encoder. Drawing without seeing the line is not possible, so the
  drawer's own strokes are painted over the video while they are drawn and for 1.5 s after.
  By then the video shows them. Other people's strokes come only through the video.
- **Erasing.** The eraser hit-tests the local copy of the scene, about 8 px around the pointer.
- **Undo and redo** cover the drawer's own actions: adding a stroke, erasing (also others'
  strokes), and "Erase everything". Erased strokes come back as the drawer's own copies, because
  the presenter only accepts strokes from their author. A `clear` from the presenter empties
  the history.
- **Shortcuts while the drawing mode is on:**
  - Ctrl/Cmd+Z: undo;
  - Ctrl/Cmd+Shift+Z or Ctrl/Cmd+Y: redo;
  - Esc: back to the cursor.
- **Talk's own zoom.** While drawing, Talk's zoom and pan of the share is paused and its bottom
  bar over the video is hidden, through the same `setControlled` as the remote control.

## Toolbar

In the call's top bar, next to the remote control toolbar, through the same `mountToolbarSlot`,
so that it covers nothing of the shared screen. When the call shows no top bar, it floats over
the screen share, top centre by default, and can be dragged by its handle. The options of a tool
open under its button, attached to `<body>` so that the top bar does not cut them off. Position,
colour and thickness are kept in `localStorage`.

| Button | What it does |
|---|---|
| ⋮⋮ | Drag handle |
| Cursor | The mouse goes to Talk again: zoom, double click |
| Pen | Pen or highlighter |
| Arrow | Arrow or line |
| Shapes | Rectangle or ellipse |
| Text | Click, type, Enter (Shift+Enter for a new line, Esc to cancel) |
| Eraser | Click or drag over strokes |
| Laser | Glowing line that thins and fades from its tail: each point lives 1 s, so it trails the pointer |
| Undo, Redo | |
| Erase everything | |
| Close | Leave the drawing mode |

A second click on an active tool opens its options: the variants of the group, 8 colours, and
3 thicknesses. A coloured dot on the button shows the current colour.

## Connecting to Talk

**No change to spreed.** spreed calls one connector, `OCA.Talk.Desktop.remoteControl`
(`attach`, `mountScreen`, `mountCallButton`, `mountToolbarSlot`).
`src/shared/callModules.ts` puts the remote control and the drawing module behind that
connector:

- `attach` goes to both modules;
- `mountScreen` mounts both layers. The drawing layer is above, and only takes the mouse while
  a drawing tool is picked;
- `mountCallButton` mounts both buttons;
- `mountToolbarSlot` offers the top bar to both toolbars;
- `setControlled` is true while either module needs it.

Each module can be removed from a build: `remoteControl` and `annotations` in
`build/build.config.json`.

## Implementation status

**Stage 1 (written, not yet tried in a real call):**

- [x] Protocol, validation, limits (`protocol.ts`)
- [x] Scene, painting of all tools, hit-testing (`scene.ts`)
- [x] Compositor in the screen share, with keep-alive and the cached overlay (`capture.ts`)
- [x] Presenter: scene, relaying, snapshot for those who start drawing late (`host.ts`)
- [x] Drawer: strokes, text, eraser, undo/redo, erase everything (`viewer.ts`)
- [x] Layer over the share with the own strokes until the video shows them, toolbar, "Draw"
  button in the bottom bar
- [x] Connector shared with the remote control, build switch, Russian strings

**Stage 2:**

- [ ] **The presenter sees the strokes on their real screen and draws there.** A
  click-through transparent window over the shared screen or window, following the window when
  a window is shared.
  - It must be kept out of the capture, as the border is, or the strokes would be doubled in
    the video. That works on Windows only (see `screenshareIndicator.window.ts`). On macOS and
    Linux the window would have to be painted with the strokes left out of the composite,
    which is only correct for screen shares.
  - Transparent windows turn black on some Linux drivers.
  - Until then the presenter sees the strokes in the call's preview of their own share, and
    can turn off what each viewer draws only by stopping the share.
- [ ] A presenter switch "Allow drawing" (`hello.host = false`).
- [ ] Move the compositor into a worker if the main thread turns out to stutter in calls.
- [ ] Names next to the strokes being drawn, as Kontur.Talk does.

## Measurements

These are from the Electron 44 of the build on a Mac. The source is a canvas stream at 30 fps,
the result goes through a WebRTC loopback, and a 10 ms timer measures how late the main thread
is.

| Frame | Strokes | Output fps | Main thread lateness |
|---|---|---|---|
| 1920×1080 | 0 | 30 | 3.6 ms |
| 1920×1080 | 20 | 28 | 2.6 ms |
| 3840×2160 | 0 | 30 | 1.7 ms |
| 3840×2160 | 20 | 29 | 1.7 ms |
| 3840×2160 | 200 × 200 points | 30 | 1.8 ms |

Without the cached overlay, the last row gave 11 fps.

The loopback test also checked that:

- a red stroke arrives in the received video and disappears after a clear;
- a still screen is sent again about once a second;
- `ended` reaches the generated track when the source ends.

The protocol was run between one presenter and three drawers over a fake signaling, and these
cases passed:

- relaying;
- erasing someone else's stroke, undo and redo;
- text;
- the snapshot for a late drawer;
- "Erase everything" and its undo;
- a stranger's stroke being dropped;
- unsubscribing.

## Open questions

- **Encoding.** Does the generated track keep the share sharp, or does WebRTC now lower the
  resolution under load as it does for a camera? Compare `webrtc-internals` with and without
  the module: `qualityLimitationReason`, `frameWidth`.
- **Simulcast and the HPB (Janus).** Probably nothing changes, since Janus sees an ordinary
  video track. To be checked.
- **Real captures.** Behaviour on each OS: WGC on Windows, ScreenCaptureKit on macOS,
  PipeWire or X11 on Linux, and frames with odd sizes or a changing size when a shared window
  is resized.
- **Remote control together with drawing.** While a controller is in a session and turns
  drawing on, the drawing layer takes the mouse. With the cursor tool the mouse goes back to
  the remote control layer.

## Test plan

1. Two Talk Desktop clients with the build, and a browser.
2. A shares the whole screen. B turns on "Draw on the screen" and draws with every tool. Check:
   - A sees the strokes in their preview;
   - the browser participant sees them in the video;
   - B sees their own line without lag.
3. The same with one screen of two, and with a single window. Move and resize the window.
4. B erases, undoes, redoes and erases everything. A third client C joins the call and turns on
   drawing: C sees the scene and can erase B's strokes.
5. A stops sharing: B's toolbar closes and nothing is left over. A shares again: the screen is
   clean.
6. A stops the share from the OS (the macOS menu bar, the Windows share bar). Talk notices.
7. A still screen: a participant joining later sees the picture within about a second.
8. A 4K screen with heavy drawing. Watch the frame rate in `webrtc-internals` and the
   presenter's CPU.
9. With remote control active at the same time.

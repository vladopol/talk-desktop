<!--
  - SPDX-FileCopyrightText: 2026 Vladimir Poluliashenko
  - SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Drawing over a screen share

**Status: prototype on branch `feat/annotations`; build-an-1 to build-an-3 tried in calls, build-an-4 to build-an-8 tested, build-an-9 not yet.**
Like everything in [CUSTOM-BUILD.md](CUSTOM-BUILD.md), this is specific to the fork.

## Contents

- [Goal and scope](#goal-and-scope)
- [Architecture](#architecture)
- [Painting into the video](#painting-into-the-video)
- [Protocol](#protocol)
- [Viewer side](#viewer-side)
- [Toolbar](#toolbar)
- [The presenter's screen](#the-presenters-screen)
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
| `style` | both | `key[author, id]`, `c?`, `w?` | Change the colour or the width of a stroke of anyone (not a laser) |
| `opt` | both | `numbers` | Show or hide the numbers of the strokes, for everyone |
| `move` | both | `key[author, id]`, `dx`, `dy` | Move a stroke of anyone by a distance, every 50 ms while dragged. Every side clamps it the same way to stay in the frame |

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

- **What is shown over the video** (`talk/echo.ts`). The video shows the strokes after the
  round trip through the presenter and the encoder. Drawing without seeing the line is not
  possible, so the newest part of the drawer's own stroke is painted over the video: only the
  part the video does not show yet. The rest is left to the video. The two parts join at the
  last point the video shows, and nothing is there twice. Other people's strokes come only
  through the video.
  - **Pen and laser lines are followed in the video** (`VideoTap.follow`). On every frame the
    worker looks at the points after the last one the video shows, in order, at the spots the
    presenter's smoothed line passes through (the midpoints between the points). The own copy
    starts at the last point found. It goes over to the video in the frame the video element
    shows, matched by the frame's RTP timestamp, not when the worker finds it a few
    milliseconds earlier. Up to 3 points missed in a row are skipped: the codec may blur one.
  - **Everything else is reckoned by time**: the highlighter (its colour in the video is not its
    own), shapes, text, moved strokes. A change counts as shown when the newest frame of the
    video came the video's delay (plus 200 ms) after it. The time of the newest frame is
    taken, not the time now: while the video stands still, nothing goes over to it.
  - Whatever the video shows or not, the own copy of a change goes after 10 s, a laser's after
    its trail.
  - Until build-an-8 everything was reckoned by time, and by the time now. In a real call the
    presenter's video stood still for 0.5 to 4 s whenever someone drew (see build-an-9 below):
    the own copy went meanwhile, and the line had holes until the video caught up.
  - build-an-1 painted the whole own stroke for 1.5 s instead. In the test call the copy over
    the video and the one in the video, a moment behind it, showed as a doubled line.
  - **Measuring the delay.** The colour of the video under a point just drawn is watched frame
    by frame (3×3 pixels) until it turns into the stroke's colour. The point is the newest one
    of a pen or laser line, or the corner a rectangle, line or arrow is dragged from, which
    stays where it is. A probe starts at most every 250 ms. The delay is the longest of the
    last 5 measurements, 600 ms before the first one, clamped to 100…3000 ms. A point whose
    background has a colour like the stroke's is not used. Nor is a frame that came more than
    150 ms after the one before: it tells how long the video stood still, not how long it takes. Neither are the highlighter, whose
    colour in the video is not its own, the ellipse and text.
  - **No pixels are read on the main thread** (`talk/videoTap.ts`). Reading a pixel of a
    `<video>` there makes Chromium copy the whole frame out of the decoder or the GPU first:
    6 ms for 1080p, 15 to 25 ms for a Retina screen, and up to 230 ms while the GPU is busy
    (measured in Electron 44, see [Measurements](#measurements)). Each probe and each frame of
    a dragged shape stuttered, so drawing lagged until build-an-7. A worker gets the decoded
    frames of a clone of the video's track instead (`MediaStreamTrackProcessor`), and reads only
    what it needs: a 3×3 rect with `VideoFrame.copyTo` for a probe, a 640 px copy for the
    shapes. It runs while the drawing mode is on. The newest frame is kept: it tells what is
    under a probe before the stroke comes, also on a still screen that sends a frame a second.
  - **Shapes** are painted into the video while they are dragged, so that everyone sees them
    grow. For the drawer, the video shows the shape a moment behind the pointer: one rectangle
    following the other. The single video is the same for everyone, so the lagging copy cannot
    be kept out of it for the drawer alone. It is cut out on the drawer's side instead
    (`ShapeCovers` in `echo.ts`):
    - Every position of the shape while it is dragged is kept. The ones the video shows now are
      found by the worker, on each new frame, in a small copy of it (640 px wide): at 16 points
      along each copy's line, those no other copy passes near, does the frame have the shape's
      colour? Which copies pass near a pixel is kept in a grid, updated as copies come and go.
      Without a match, the copies around the measured delay are taken. Their neighbours are
      always added.
    - Only thin bands along those copies are cut out (the line plus 8 video pixels). The band of
      the shape where it is now is left out, since the shape is painted there on top. So the
      sides a rectangle keeps while dragged stay live video.
    - The bands are filled from a background kept up to date from the video, wherever no copy
      can be, on every frame. Movement on the shared screen stays visible everywhere but in
      those bands, and there it is a few frames old.
    - "No copy can be" means none of the kept copies, not only the ones found in the frame.
      Until build-an-7 it was the found ones only. The video also shows positions between the
      kept ones, and the copies found are not always right. A copy the background took in then
      showed in the bands later, as stripes along the way a moved stroke took.
    - The author's name next to each copy is cut out with it, as the presenter paints it
      (`labelBox` in `scene.ts`, 15 % wider for another system's font). Kept in the background,
      old names showed along the way of a dragged rectangle. The drawer takes the names from
      the call's participants, the own one from the account.
    - Which copies the video may show is reckoned from the time of its newest frame too: while
      it stands still, the copy it showed then is still cut out.
    - Once the video shows the shape where it was let go, nothing is cut out any more.
    - Earlier versions:
      - build-an-2 kept dragged shapes out of the video, so they appeared out of nowhere for
        everyone.
      - build-an-3 covered the whole area of the drag with a snapshot taken when it started, so
        movement under the shape froze.
- **Erasing.** The eraser hit-tests the local copy of the scene, about 8 px around the pointer.
- **Undo and redo** cover the drawer's own actions: adding a stroke, erasing (also others'
  strokes), moving (also others' strokes), and "Erase everything".
- **Moving** a stroke makes it lag in the video just like a shape being drawn. The mover sees
  it where it is now, and its copies in the video are cut out the same way (`ShapeCovers`, for
  any kind of stroke; text is found by time only). Erased strokes come back as the drawer's own copies, because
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
| Move | Pick a stroke of anyone (a dashed frame, shown to the mover only) and drag it; Delete or Backspace removes it. The options of the button open with it and change the picked stroke's colour and thickness |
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
3 thicknesses. Each tool keeps a colour and a thickness of its own (build-an-2 had one colour for
all of them). The laser is always red and offers thickness only. A coloured dot on a button shows
the colour of its tool.

## The presenter's screen

The presenter sees the strokes on the real screen, not only in Talk's preview of the share. That
preview is behind the "You are sharing a screen" placeholder anyway.

`src/annotations/overlay.main.ts` (main process) and `renderer/annotations.*` (the page):

- The Talk window that shares tells the main process the sourceId (from the getUserMedia
  constraints) and every change of the strokes (`SceneChange`). The main process keeps a copy,
  to fill a window that loads later.
- **The window.** A transparent, frameless, click-through window, always on top, over the
  shared screen or window. It paints the same strokes the video carries. Its place comes from
  the remote control's `injector.sourceRect`, through `getSourceRectGetter`: every 50 ms for a
  window (the window follows it), every second for a screen. It is hidden only while a shared
  window is minimized. Every change is painted at once, not on the next animation frame.
  - In build-an-2 the window was also hidden while there were no strokes. A hidden window does not
    paint, so its canvas kept the last frame of a fading laser, which flashed when it was shown
    again.
- **Kept out of the capture** the same way as the border (`excludeFromCaptureOnWindows`). Where
  the OS does not allow it (macOS with ScreenCaptureKit), the captured window paints the same
  strokes on the same pixels as the compositor: an opaque stroke looks the same, the
  highlighter comes out darker. A shared window is captured alone, so there the window is never
  in the video.
- **Remote control looks through it.** On Windows the window is disabled, which
  `WindowFromPoint` skips. On macOS its CGWindowID is in `passThroughWindowIds`, which the hit
  test skips.
- **Not on Linux**: a screen-sized transparent window turns black there where the compositor or
  the alpha visual is missing (see the screenshare indicator).
- **Not yet:** the presenter drawing in it, and hiding it while another window covers a shared
  window.

## How others do it

Public documentation only (2026-11-30); none of them describe how the strokes travel:

- **Kontur.Talk** ([help](https://kontur.ru/talk/spravka/8696),
  [2023 update](https://kontur.ru/talk/spravka/47026-novye_vozmozhnosti_chtoby_risovat_na_ekrane),
  [2025 update](https://kontur.ru/talk/spravka/82475-rasshirili_vozmozhnosti_risovaniya_na_ekrane)):
  - drawing is started from the desktop app, and only on a share of the **whole screen**;
  - participants in a browser can draw too, on phones they only see the strokes;
  - the 2025 update added text, arrows and moving shapes.
- **Microsoft Teams** ([support](https://support.microsoft.com/office/use-annotation-while-sharing-your-screen-in-microsoft-teams-876ba527-7112-437e-b410-5aec7363c473)):
  - a Microsoft Whiteboard layer over the shared screen;
  - the presenter decides whether everyone may annotate;
  - only for whole-screen shares, started from the desktop client;
  - web users can join in.
- **Webex** ([help](https://help.webex.com/article/ny9hlueb)): a separate transparent layer over
  the shared content.

The restriction to whole-screen shares suggests the usual design: a layer over the presenter's
screen, captured with it. This module paints into the frames instead, which also works for a
single window. The price is that the drawer's own lagging copy has to be dealt with on the
drawer's side.

## Connecting to Talk

**No change to spreed.** spreed calls one connector, `OCA.Talk.Desktop.remoteControl`
(`attach`, `mountScreen`, `mountCallButton`, `mountToolbarSlot`).
`src/shared/callModules.ts` puts the remote control and the drawing module behind that
connector:

- `attach` goes to both modules;
- `mountScreen` mounts both layers. The drawing layer is above, and only takes the mouse while
  a drawing tool is picked;
- `mountCallButton` mounts both buttons, laid out in a row (the mount point was laid out for
  one: in build-an-1 the two buttons stood one above the other);
- `mountToolbarSlot` offers the top bar to both toolbars;
- `setControlled` is true while either module needs it.

Each module can be removed from a build: `remoteControl` and `annotations` in
`build/build.config.json`.

## Implementation status

**Stage 1:**

- [x] Protocol, validation, limits (`protocol.ts`)
- [x] Scene, painting of all tools, hit-testing (`scene.ts`)
- [x] Compositor in the screen share, with keep-alive and the cached overlay (`capture.ts`)
- [x] Presenter: scene, relaying, snapshot for those who start drawing late (`host.ts`)
- [x] Drawer: strokes, text, eraser, undo/redo, erase everything (`viewer.ts`)
- [x] Layer over the share with the own strokes until the video shows them, toolbar, "Draw"
  button in the bottom bar
- [x] Connector shared with the remote control, build switch, Russian strings

**build-an-1, tested in a call on 2026-11-30:** drawing works and the picture stays sharp.
Three problems were found, fixed in build-an-2:

- the two buttons in the bottom bar stood one above the other;
- the own stroke showed doubled for a moment;
- the presenter saw nothing on their own screen.

**build-an-2, tested on 2026-11-30:** everyone sees the strokes, the presenter included, and the
own line is no longer doubled. Fixed in build-an-3:

- dragged shapes appeared out of nowhere;
- a piece of the laser flashed on the presenter's screen after it faded;
- one colour was shared by all tools.

**build-an-3, tested on 2026-11-30:** shapes grow for everyone. But movement on the shared
screen under a shape froze for the drawer while dragging, because the whole area was covered
with a snapshot. build-an-4 cuts out only the lagging copies (see "Shapes" above).

**build-an-5:** strokes can be moved (the Move tool), as in Kontur.Talk since December 2025.

**build-an-6:**

- **Names.** The author's name is shown next to the end of a stroke while it is drawn or moved,
  and for 1.2 s after (fading in 0.5 s). It is painted into the video, so everyone sees it. The
  presenter takes the name from the call's participant list.
- **Changing a stroke.** The colour and the thickness of a picked stroke can be changed.

**Decided against (2026-11-30):**

- a "look here" pointer: the laser does it better;
- clearing the strokes when the picture changes: a switch to another window for a second looks
  the same as a new slide, and the strokes would be lost;
- filled shapes;
- a presenter switch to allow drawing, for now. Teams, Zoom and Kontur.Talk have one.

**build-an-7:**

- **Numbers.** A toolbar button numbers all the strokes, in the order they were drawn. A small
  circle in the stroke's colour sits at the start of each stroke. It is on or off for everyone
  (`opt` op), and off for a new share. The laser is not counted.
- **Laser remnants.** A piece of the laser line appeared on its own after the mouse was let go.
  The drawer's copy over the video covers only what the video does not show yet. With the video's
  delay taken too short, a gap is left, and the video fills it in later. The delay was only
  measured on pen lines, so a laser user kept the default of 600 ms. Now the laser is measured
  too, the delay is the longest of the last 5 measurements (not an average), and the margin is
  200 ms. Taken too long, the two only overlap where they are the same.
- **Drawing lagged** for the drawer. The pixels for measuring the delay and for finding a shape's
  copies were read from a `willReadFrequently` canvas, which copies the whole video frame out of
  the GPU on every read. And after the first measurement, a new one started on nearly every
  pointer move. Now plain canvases are used, only the needed part is read, and a probe starts
  at most every 2 s.

**build-an-8: drawing without lag.** build-an-7 still lagged for the drawer. Measured in a test
bed (two Electron 44 windows, a WebRTC loopback, the real drawing layer, a mouse moving at
250 Hz), the drawer's main thread was busy:

| | Before | After |
|---|---|---|
| Pen, Retina screen | a 14 to 23 ms stall on every frame a probe watched | 3 %, no stalls |
| Rectangle, 1080p / Retina | 54 % / 92 %, frames up to 70 ms | 4 % / 6 % |
| Moving a pen stroke, 1080p | 67 %, frames up to 180 ms | 9 % |
| Laser, 1080p | 25 frames a second, frames up to 300 ms | 60 frames a second |

After the changes no frame took longer than 18 ms, in any of these, at 1080p or Retina size.

- **Pixels in a worker**, see "No pixels are read on the main thread" above. It also measures
  the delay more often (every 250 ms instead of 2 s), and for shapes too.
- **The copies of a shape**: the check which copies pass near a point went over every pair of
  copies and every segment of them, which grew with the square of their number. A grid in the
  worker does it now.
- **The laser** glowed through `shadowBlur` on each of its segments: a blur for each of a few
  hundred segments, on every frame, on the drawer's screen and in the presenter's video. Two
  wider faint layers under the line make the glow now.
- **The frame's position** is read once for each pointer event, not for each of the points
  merged into it: each read may lay out the whole Talk page again.
- Found with the test bed and fixed too: old copies and names of a dragged shape showing in
  stripes, see "Shapes" above.

**build-an-8, tested in a call on 2026-11-30:** "nothing changed". Measured live, through the
DevTools protocol of the Talk window (`--remote-debugging-port`):

- **The drawer's page ran smoothly**: in 3 minutes not one frame took longer than 20 ms. The
  fix of build-an-8 did what it should.
- **The video stood still while someone drew.** The presenter was a laptop with an Intel Core
  i7-3517U (2 cores, 2012) and 4 GB of memory, sharing 1920×1080. Without drawing the video
  came at 12 to 25 frames a second. While the drawer drew, it came at 0 to 2, with pauses of
  up to 4 s, and caught up 1 to 2 s after the drawing stopped. No packet was lost, and the
  server sent on what it got: the presenter sent no frames. The delays measured ran from
  300 ms to 2.5 s.
- **A Mac as the presenter** (3360×2100) sent 29 to 31 frames a second all the time, drawing or
  not, about 10 ms of encoding a frame, the bitrate up to the 2 Mbit/s the server allows. With
  the strokes and without them (after "Erase everything") the encoder worked the same.
- So the presenter's computer could not keep up, and the drawer's own copy went by the clock
  while the video stood still: the line had holes, then caught up in jumps.

**build-an-9:** the drawer's own line is followed in the video, see "What is shown over the
video" above. In the test bed, with the presenter's video standing still 1.5 s out of every 4 s:

| | Points of the line on neither copy | Longest hole | Checks with a visible hole |
|---|---|---|---|
| build-an-8 | 8.7 % | 208 points | 32 of 129 |
| build-an-9 | 0.1 % | 6 points | 1 of 129 |

Also: delay probes across a still video are dropped, and the cut-out of dragged shapes is
reckoned from the time of the newest frame. With the inflated delays a frozen frame's copy of
a rectangle was not cut out.

Still open: a slow presenter sends few frames while someone draws, and every other viewer sees
the strokes come in jumps. To be measured on such a computer.

**Later:**

- a snapshot with the strokes sent to the call's chat;
- the presenter paints the author's name next to the end of a pen line. For the drawer it
  follows the pen with the video's delay. It could be cut out the same way as the copies of a
  shape.

**Stage 2:**

- [x] The presenter sees the strokes on the real screen: see
  [The presenter's screen](#the-presenters-screen) (Windows, macOS)
- [ ] The presenter draws on their own screen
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

**Reading pixels of the received video** on the drawer's main thread, 1080p, Electron 44 on a
Mac (median of 15, worst in brackets):

| How | Main thread |
|---|---|
| `drawImage` of the video into a 3×3 canvas, `getImageData` (build-an-7) | 6.3 ms (18 ms) |
| The same into a 256×256 canvas on the GPU | 5.6 ms (6.6 ms) |
| `new VideoFrame(video)`, `copyTo` of 4×4 pixels | 1.6 ms (4.9 ms) |
| `drawImage` of the video into a GPU canvas, nothing read back | 0.2 ms |

At a Retina size (3024×1964) the first one took 14 ms (23 ms), and up to 230 ms while the laser
kept the GPU busy. In a worker fed by `MediaStreamTrackProcessor` the frames come as I420 in
memory, and `copyTo` of a few pixels in RGBA costs next to nothing there.

**Frames of the received video**: `VideoFrame.metadata().rtpTimestamp` of a frame read with
`MediaStreamTrackProcessor` is the same as `rtpTimestamp` of `requestVideoFrameCallback` when
the video element shows it, 2 to 15 ms later. The `timestamp` of the two is not comparable.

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

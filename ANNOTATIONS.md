<!--
  - SPDX-FileCopyrightText: 2026 Vladimir Poluliashenko
  - SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Drawing over a screen share

**Status: in the custom build since build-29 (change 11 in [CUSTOM-BUILD.md](CUSTOM-BUILD.md)); build-an-1 to build-an-3 tried in calls, build-an-4 to build-an-13 built and tested; diamond, Whiteboard's laser icon and cursor, tool keys since build-30; the laser drawn as in Whiteboard since build-31.**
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
6. **Frame stamps** (build-an-10). Each frame's timestamp is the time it is sent, set back by
   0 to 8 ms at random. Every 50 ms each drawer is told, for the frames sent meanwhile, the
   timestamp and the number of that drawer's last change the frame carries (`fr`). While anyone
   draws over the video, every frame goes through the canvas, strokes or not: WebRTC takes the
   RTP timestamp of a frame from the canvas from its timestamp, but of a frame passed on as
   captured from the capture time. It smooths the difference over some 100 frames, so a switch
   between the two threw the RTP timestamps off the frame timestamps for seconds (190 ms after
   "Erase everything" in the test bed). See [Viewer side](#viewer-side).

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
| `hello` | everyone ↔ everyone | `host`, `re?`, `b?` | The module is there; `host`: this client shares and takes strokes; `b`: it takes `adds` and sends `scene.next`. Sent to every participant on joining the call, when sharing starts or stops, and on reconnect; every first hello is answered once |
| `sub` | viewer → presenter | `on` | Drawing mode on or off for that share. On: the presenter sends the scene |
| `scene` | presenter → viewer | `list[{a, s, done?}]`, `first`, `next?` | What is drawn already, in parts of at most 48 KiB (bytes, with the envelope). `next`, in the first part: the lowest stroke id the viewer has never used on this screen, erased strokes included. With `first: false` it also passes on strokes put back by `adds` |
| `adds` | drawer → presenter | `list[{a?, s}]` | Put finished strokes back at once (an undone erase, "erase all" undone). `a`: the author the stroke had; it keeps its author and id. Taken only where no stroke has that key, and only ids the author used. Sent only to a presenter that said `b` |
| `add` | both | `s`, `a?`, `done?` | A whole stroke, new or replacing the one with the same id (shapes while they are being dragged, the first part of a path) |
| `pts` | both | `id`, `p`, `a?`, `done?` | More points of a path stroke, every 50 ms while drawing |
| `del` | both | `ids[[author, id]]` | Erase strokes. Anyone may erase anything, as on a whiteboard |
| `clear` | presenter → viewers | | Everything is gone (the presenter cleared it, or the share ended) |
| `style` | both | `key[author, id]`, `c?`, `w?` | Change the colour or the width of a stroke of anyone (not a laser) |
| `opt` | both | `numbers` | Show or hide the numbers of the strokes, for everyone |
| `fr` | presenter → drawer | `f` | The frames sent lately: triples of the timestamp in µs, the drawer's last change `n` the frame carries, and 1 if it went through the canvas. Every 50 ms, at most 100 frames |
| `move` | both | `key[author, id]`, `dx`, `dy` | Move a stroke of anyone by a distance, every 50 ms while dragged. Every side clamps it the same way to stay in the frame |

`n` (build-an-10): every change a drawer sends (`add`, `adds`, `pts`, `del`, `move`, `style`, `opt`)
is numbered from 1. The presenter does not relay it. Clients without it still work: the
drawer then reckons what the video shows by time.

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
| Messages per second a drawer sends; more wait in a queue, in order | 50 |
| A laser not finished, without new points, is dropped after | 5 s |

The largest stroke as JSON is about 40 KiB, under the 64 KiB limit of the signaling server.

## Viewer side

- **What is shown over the video** (`talk/echo.ts`). The video shows the strokes after the
  round trip through the presenter and the encoder. Drawing without seeing the line is not
  possible, so the newest part of the drawer's own stroke is painted over the video: only the
  part the video does not show yet. The rest is left to the video. The two parts join at the
  last point the video shows, and nothing is there twice. Other people's strokes come only
  through the video.
  - **What the video shows is told by the presenter** (`talk/videoSync.ts`, build-an-10). The
    presenter paints the strokes into each frame itself, so it knows which of the drawer's
    changes a frame carries, and tells the drawer with the frame's timestamp (`fr`). The video
    element gives the RTP timestamp of each frame it shows (`requestVideoFrameCallback`).
    WebRTC derives the RTP timestamp from the frame's timestamp: the two differ by an offset
    that stays the same within 1 to 2 ms (see [Measurements](#measurements)). The offset is not
    known up front - the RTP timestamps start at random and the server shifts them - so it is
    found by matching the two series: of all pairs of a frame shown and a frame told within 3 s
    of each other, the difference most of them share, within 1 ms. The random 0 to 8 ms the
    presenter sets each timestamp back by make the pattern unique; with the frames 33 ms apart,
    a shift by one frame matches by chance only. 8 matches, twice as many as any other offset,
    are needed. Then every frame shown is matched to its stamp within 3 ms, and the offset
    follows the matches slowly. A stamp may come after its frame: when it comes, the frames
    still without one are matched. After 15 painted frames without a match in a row the offset
    is looked for again.
  - So the drawer knows which own change the frame on the screen carries, and the own changes
    sent are kept with how they left each stroke (`Viewer.sent`). A path is painted from the
    last point the video shows; a shape, text or a moved stroke until the video shows it as it
    is now. A video that stands still shows the same frame, and nothing goes over to it. No
    time, delay or margin is guessed.
  - Until the frames are matched (the first ~0.5 s of drawing), or with a presenter that does
    not tell, it is reckoned by time: a change counts as shown when the newest frame came
    800 ms (plus 200 ms) after it.
  - Whatever the video shows or not, the own copy of a change goes after 10 s, a laser's after
    its trail.
  - Earlier versions:
    - build-an-1 painted the whole own stroke for 1.5 s. The copy over the video and the one in
      the video, a moment behind it, showed as a doubled line.
    - Up to build-an-8 everything was reckoned by time, and by the time now, with the delay
      measured by watching the colour under a new point frame by frame. In a real call the
      presenter's video stood still for 0.5 to 4 s whenever someone drew: the own copy went
      meanwhile, and the line had holes until the video caught up.
    - build-an-8 read those pixels in a worker (`MediaStreamTrackProcessor` on a clone of the
      track) instead of the main thread, where reading a pixel of a `<video>` copies the whole
      frame: 6 ms for 1080p, 15 to 25 ms for a Retina screen, up to 230 ms while the GPU was
      busy. build-an-9 followed pen and laser lines in the video's pixels, frame by frame. All
      of that is gone in build-an-10: no pixel of the video is read any more.
  - **Shapes** are painted into the video while they are dragged, so that everyone sees them
    grow. For the drawer, the video shows the shape a moment behind the pointer: one rectangle
    following the other. The single video is the same for everyone, so the lagging copy cannot
    be kept out of it for the drawer alone. It is cut out on the drawer's side instead
    (`ShapeCovers` in `echo.ts`):
    - Every position of the shape sent to the presenter is kept (`Viewer.sent`). The one the
      video shows is known from the frame stamps, and so is the next one: the compositor may
      show the next frame before the video element tells about it. Those two are cut out. The
      positions before the one shown are in no frame to come and are dropped.
    - Only thin bands along those copies are cut out (the line plus 8 video pixels). The band of
      the shape where it is now is left out, since the shape is painted there on top. So the
      sides a rectangle keeps while dragged stay live video.
    - The bands are filled from a background kept up to date from the video, wherever no copy
      can be, on every frame. Movement on the shared screen stays visible everywhere but in
      those bands, and there it is a few frames old. Only the area of the copies is redrawn,
      not the whole frame. A moved stroke was in the video where it starts from, so the video
      never showed what is under it: its band in the background is filled with the background
      shifted across it.
    - "No copy can be" means none of the kept copies, not only the ones found in the frame.
      Until build-an-7 it was the found ones only. The video also shows positions between the
      kept ones, and the copies found are not always right. A copy the background took in then
      showed in the bands later, as stripes along the way a moved stroke took.
    - The author's name next to each copy is cut out with it, as the presenter paints it
      (`labelBox` in `scene.ts`, 15 % wider for another system's font). Kept in the background,
      old names showed along the way of a dragged rectangle. The drawer takes the names from
      the call's participants, the own one from the account.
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
  - Esc: back to the cursor;
  - a letter for each tool, mostly as in Excalidraw (Nextcloud Whiteboard): S move, P pen,
    H highlighter, A arrow, L line, R rectangle, D diamond, O ellipse, T text, E eraser, K laser.
    Dashed line and triangle have none. Keys are matched by their place (`event.code`), so they
    work in the Russian layout too, and are shown in the buttons' tooltips. Talk's own keys in a
    call (M microphone, V camera, F full screen, C chat, Space push to talk) are not used and
    stay Talk's; R is taken from raising the hand while the drawing mode is on, as in Excalidraw
    (the handler listens in the capture phase and stops the event only for a tool key). While
    the remote control layer has the keyboard focus the keys go to the presenter's computer
    instead, as before.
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
| Arrow | Arrow, line or dashed line |
| Shapes | Rectangle, diamond, ellipse or triangle. The diamond's corners are in the middle of the sides of the rectangle dragged. The triangle's top is in the middle of the side where the drag starts: dragged upwards, it points down |
| Text | Click, type; Enter starts a new line, Ctrl/Cmd+Enter or a click beside it places the text, Esc cancels. The field grows to the right as typed, one line high until Enter, up to the frame's right edge; there it scrolls, it does not wrap |
| Eraser | Click or drag over strokes |
| Laser | As in Excalidraw (Nextcloud Whiteboard) since build-31: a thin solid red line, smoothed (streamline 0.4), that narrows near its tail and vanishes. Each point lives 1 s, and the line tapers over the last 0.83 s of moving (Excalidraw: last 50 points; counted in time here, the points are many more). Thicknesses 3/5/8 thousandths of the frame height. Up to build-30 it was a glowing line in three layers that faded in opacity. Icon and mouse cursor are Excalidraw's (MIT); the cursor has its white back, the shared screen may be dark |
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
- **Kept out of the capture** while the presenter does not draw (`applyCaptureExclusion`):
  `setContentProtection(true)`, on Windows also the display
  affinity of the border (`excludeFromCaptureOnWindows`). On macOS this works too: measured on
  2026-11-30 with Electron 44 on macOS (Darwin 27), a content-protected window, opaque or a
  transparent panel like this one, is not in a `getUserMedia` capture of the screen, while an
  unprotected one is. Should an older macOS put it into the capture anyway, it paints the same
  strokes on the same pixels as the compositor: an opaque stroke looks the same, the
  highlighter comes out darker. A shared window is captured alone, so there the window is never
  in the video.
- **Remote control looks through it.** On Windows the window is disabled, which
  `WindowFromPoint` skips. On macOS its CGWindowID is in `passThroughWindowIds`, which the hit
  test skips.
- **Linux** (build-an-10, `linux.main.ts`), as Kontur.Talk does it:
  - In a Wayland session (the default of Ubuntu 24.04) the app runs as an X11 client of
    XWayland (`--ozone-platform=x11`, set before the app is ready, unless the command line sets
    a platform or `TALK_DESKTOP_NATIVE_WAYLAND` is set; only when `DISPLAY` is there). A
    Wayland client can neither put a window at a place of the screen nor keep it on top; an X11
    client can. The screen is captured through the portal and PipeWire all the same
    (`WebRTCPipeWireCapturer`): Chromium picks that by the session. The flatpak gets
    `--socket=x11` next to `--socket=wayland` for it.
  - The window needs a compositor: without one a screen-sized transparent window turns black.
    Under XWayland the Wayland compositor composes; in an X11 session the owner of
    `_NET_WM_CM_S<screen>` is looked up through libX11.
  - Where: a shared screen by `display_id`; the portal gives none, so the only display, or the
    only one of the size of the captured frames (the Talk window sends it with the share). A
    shared window only in an X11 session, through the remote control's X11 lookup; the portal
    tells nothing about where a window is.
  - It cannot be kept out of the capture there: its strokes are on the same pixels as the
    compositor's (the highlighter comes out darker), and while the presenter draws, the toolbar
    is in the video. It is not cut out of the frames: whatever is put in its place goes stale
    as soon as the screen changes.
  - An X11 window that lets the mouse through gets no mouse moves (`forward` is macOS and
    Windows only). While the presenter draws, the main process looks up the pointer every
    50 ms and gives the window the mouse over the toolbar and its menus, whose places the page
    sends (`annotations:controls`).
  - Where none of this works (a window shared under Wayland, no compositor, several screens of
    the same size), the presenter draws over a preview, see below.
- **The presenter draws in it** (build-an-10). "Draw on your screen" in the
  call's bottom bar, shown while sharing (`AnnotationCallButton`, `ownScreen` in
  `talk/index.ts`), turns it on through the main process. The window then loads the same
  drawing layer and toolbar as a drawer over a video (`renderer/ownDrawing.ts`), without a
  video: it paints all the strokes itself. Its `Viewer` talks to the `Host` in the Talk window
  over IPC (`annotations:fromOverlay` / `annotations:toOverlay`, checked against the sending
  window in the main process), as a subscriber under the own session id: the presenter's
  changes are applied as the presenter's own, and everyone else's reach the window as they
  reach any drawer. No frame stamps are sent to it.
  - The mouse: with the cursor tool the window lets clicks through to the screen
    (`setIgnoreMouseEvents(true, { forward: true })`), but takes them over the toolbar, its
    menus and the text field: the moves still come to the page, which tells the main process
    where the pointer is. With a drawing tool it takes the mouse everywhere. While drawing the
    window can take focus (keys: Esc, undo, Delete, text) and on Windows is enabled.
  - Closing the toolbar, leaving the call or stopping the share turns it off.
  - While the presenter draws, the window is not kept out of the capture (since build-an-11),
    the same on all systems: the viewers see the toolbar where the presenter sees it, as on
    Linux, where it cannot be kept out. Its strokes are then on the same pixels as the painted
    ones (the highlighter comes out darker). It starts at the top centre of the shared screen or window, below the menu bar
    or a taskbar at the top, and can be dragged by its handle. Its place is kept apart from the
    place of the toolbar over someone else's share.
- **Drawing over a preview of the own share** (`talk/ownPreview.ts`, build-an-10), only where
  there is no window over the screen (the main process tells the Talk window,
  `annotations:overlayAvailable`). "Draw on your screen" then covers the Talk window with a panel: the toolbar docked
  at its top, below it a clone of the captured track, without the strokes, and the same drawing
  layer over it (`paintAll`: it paints all the strokes itself, at once). Its `Viewer` talks to
  the `Host` in the same window. The toolbar is not in the video. Sharing the whole screen, the
  panel is on it and so in the video, with the screen in it once more; sharing another window
  avoids that.
- **Logged** (build-an-10): when a share starts, `annotations.log` in the app's log directory
  gets where the presenter will draw, and on Linux the session type, `WAYLAND_DISPLAY`,
  `DISPLAY`, the desktop, the Ozone platform and whether it is the flatpak. The Nextcloud
  server cannot tell: Chromium's user agent says "X11; Linux" under Wayland too.
- **Not yet:** hiding it while another window covers a shared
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
- **Kontur.Talk desktop 3.8.0**, as its Electron app shows (macOS bundle, 2026-11-30): its web
  app opens windows through the wrapper with `setIgnoreMouseEvents`, `setFocusable`,
  `setAlwaysOnTop`, `setAsOverlayWindow(targetWindowId)` (follows a shared window, macOS and
  Windows only) and `setProtected` (content protection, macOS and Windows only). So the
  drawing is a transparent window over the screen there too; on Linux it is not kept out of the
  capture and does not follow a window, and nothing in it handles Wayland. The screen is
  captured through PipeWire (`WebRTCPipeWireCapturer`).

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

- **Pixels in a worker** (gone in build-an-10, see "Earlier versions" above). It also measured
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

**build-an-10:** no pixel of the video is read to know what it shows: the presenter tells which
own changes each frame carries, and the drawer finds the frame it shows by its RTP timestamp
(see "Viewer side"). The worker, the delay probes, the search for copies of a shape and its grid
are gone. In the test bed (1920×1080, WebRTC loopback):

| | Frames shown matched | Points of the line on neither copy |
|---|---|---|
| pen, video standing still 1.5 s of 4 s, build-an-9 | (followed in pixels) | 0.1 % |
| pen, the same, build-an-10 | 197 of 226 (the rest before the offset was found) | 0.08 %, longest hole 6 points |
| pen, move, pen, rectangle in a row, build-an-10 | 952 of 967, the offset found once | 0.09 % |

The presenter draws on the own screen too, see "The presenter's screen".

**build-an-11** (after build-an-10 was tested, 2026-12-01):

- While the presenter draws on the own screen, the window is in the capture on Windows and
  macOS too, toolbar and all, as on Linux: the same on all systems, and the toolbar can be
  moved aside.
- The text field grows to the right as typed; Enter starts a new line, Ctrl/Cmd+Enter places
  the text. The server's styles had given it a fixed width a few letters wide.
- Windows fitted the window over the screen into the work area, without the taskbar: its strokes
  were squeezed by the taskbar's height against the same strokes in the video, which showed as
  soon as the window was in the video (seen in build-an-11). build-an-12 puts the window over the
  whole screen with `SetWindowPos` when its bounds differ (`fitOverlay`), logged once as
  `overlay-fitted` in `annotations.log`.
- An author's name stayed in the video on macOS until the next stroke. The presenter stopped
  repainting when the encoder was busy at a frame of the fade, and did not paint the frame
  after the fade had ended; on a still screen no new frame came to clear it.

**Later:**

- a snapshot with the strokes sent to the call's chat;
- the presenter paints the author's name next to the end of a pen line. For the drawer it
  follows the pen with the video's delay. It could be cut out the same way as the copies of a
  shape.

**Stage 2:**

- [x] The presenter sees the strokes on the real screen: see
  [The presenter's screen](#the-presenters-screen) (Windows, macOS)
- [x] The presenter draws on their own screen (build-an-10, tested in a call)
- [ ] A presenter switch "Allow drawing" (`hello.host = false`).
- [ ] Move the compositor into a worker if the main thread turns out to stutter in calls.
- [ ] Names next to the strokes being drawn, as Kontur.Talk does.

### Hardening (after build-an-12)

From the improvement plan of 2026-12-01: the fixes that need no change of behaviour between
clients, and the caching of the painting. Covered by Node tests of the Viewer, the Host and the
compositor over a fake signaling (session scratchpad `antest/`, `logic.test.ts` and
`capture.test.ts`), which fail on build-an-12 and pass now, and by the Electron loopback bed.

- **Ids.** A drawer's stroke ids go on from where they were: the presenter's panel keeps its
  counter while closed, and the Host tells the next id in `scene.next`, deleted strokes
  included. Reopening the panel replaced the earlier strokes before.
- **History.** Undo and redo keep a stroke's author and id: an erased stroke of anyone comes
  back under its key (`adds`), so a move or a restyle in the history still finds it. With a
  presenter of an older build it comes back as an own stroke and the history follows its new
  key. Undoing a restyle restores only what it changed.
- **Putting back many strokes.** Undoing "erase all" sends the strokes in `adds` messages of up
  to 48 KiB, under their authors (1 000 strokes of four authors come back whole). Every drawer
  sends at most 50 messages a second, the rest wait in order: the presenter dropped what was
  over its limit before (198 of 300).
- **Ending gestures.** Closing the panel finishes the stroke or drag as it is; the presenter
  leaving or stopping drops it and empties the copy and the history; a drawer leaving finishes
  their strokes at the presenter, so their name does not stay. A new drag no longer carries
  distance from an earlier one.
- **Laser.** Lasers gone are dropped from the drawer's copy over another's video too (it filled
  up to 300 and new ones stopped showing), with what is kept about them; a laser whose end was
  lost goes after 5 s.
- **Frames not missed.** A change while the encoder is busy is sent right when it takes frames
  again (it waited for the keep-alive, up to a second, before).
- **Painting in layers.** The finished strokes are kept painted (`LayeredPainter`): the video,
  the window over the presenter's screen and the presenter's panel paint again only what is
  drawn, a laser and the names. A name held still causes no repaints until it fades. Nothing
  is kept when the scene is empty.
- **Fewer points.** Pointer events merged by the browser go in at once; a path grows in place
  and the versions sent are its lengths. On a straight stretch the points in between are left
  out (within 3 units of 10 000, checked against all of them). A line longer than 4 000 points
  goes on as a new stroke, undone together with it.
- **Tools.** The head of an arrow can be picked, a text's width is measured as painted, strokes
  are checked by their bounds first, and the eraser checks the way between two pointer events.
  The gesture belongs to one pointer; its last position counts, `pointercancel` and a change
  of tool finish it.
- **Text field.** It stays at its place in the frame when the window is resized, ends at the
  frame's edge, has the line spacing of the video, its letters start where the video paints
  them, and keys of an input method composing a word are left alone.

- **More shapes.** A dashed line (in the Arrow group) and a triangle (in Shapes): new kinds
  `dashed` and `triangle`. A client of an older build does not know them: it drops such a stroke,
  and before this version it dropped a whole part of the scene with one in it; from this version
  on a part of the scene loses only the strokes it does not know. Everyone drawing needs this
  build.
- **Diamond** in Shapes: new kind `diamond`, added at the end of `TOOLS`; older builds drop such
  a stroke only (see above). **Laser** with Excalidraw's icon and cursor, named just "Laser
  pointer". **Tool keys**, see Shortcuts.
- **Tool options closed on a click beside them** again: the options' ref sat inside `v-for` and
  was a list, so the check threw.

**Left for discussion before any work** (they change what clients of different builds do):
the presenter confirming each change to its author and a defined order of conflicting edits
(plan items 7–8), confirmed changes apart from frames shown (9), a versioned scene with gaps
detected (10), sending the captured track as it is while nothing is drawn (13), frame stamps
only while a drawer waits for the video (14), a byte budget and priorities for the presenter's
relaying (15), and the marker painted twice where the window over the screen is in a capture of
the whole screen (20: needs each OS and capture mode tried on real machines). The z-order of a
stroke put back is not kept: it comes back on top.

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

**RTP timestamps and frame timestamps** (build-an-10). A canvas at 30 fps went through a
`MediaStreamTrackGenerator` with the timestamps written by the page, over a WebRTC loopback;
the receiver read the frame number from the pixels and the RTP timestamp from the same
`VideoFrame`, 40 s:

| Sender | RTP/90 − timestamp/1000, spread after the first second | Interval error, p1…p99 |
|---|---|---|
| idle | 1 ms | −0.9…+0.8 ms |
| main thread blocked 0 to 150 ms at random | about 5 ms, slowly | −0.9…+1.4 ms |

In the first second the difference moves by up to 20 ms (more under load), and frames passed
on with the capture's own timestamp have another one: see "Frame stamps" in
[Painting into the video](#painting-into-the-video).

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

# Sanket PTT — Latch Mic (standalone)

Standalone web client for the Sanket PTT relay (https://relay.canberravision.com), channel VIRTUAL (RM-HLQW).
It uses the relay's normal public API and socket.io/WebRTC protocol like any other client. No relay code is changed.

- Big **Push to Talk** button: hold to talk (normal mic processing).
- Small **Latch Mic** button beside it: tap to lock the mic on, tap again to unlock. Uses plain mic mode
  (echo cancellation, noise suppression and auto gain off) so it can hear audio playing from the same phone's speaker.
- The relay caps one transmission at the channel limit (VIRTUAL: 60 s), so while latched the page ends each
  segment just before the limit, saves the clip, and takes the floor again.
- Incoming channel audio is never played on this page.
- Latch auto-releases after 10 minutes by default (configurable in Settings).

Modules: `js/config.js`, `js/api.js` (REST), `js/sender.js` (outbound WebRTC), `js/capture.js` (MediaRecorder + clip save),
`js/latch.js` (floor/segment state machine), `js/meter.js`, `js/app.js` (UI). `vendor/socket.mjs` is socket.io-client 4.8.1.

No credentials are stored in this repo. The login token is kept only in sessionStorage.

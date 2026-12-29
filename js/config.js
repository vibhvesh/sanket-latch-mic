// Static configuration. No credentials here.
export const RELAY = 'https://relay.canberravision.com';
export const DEFAULT_CHANNEL = 'VIRTUAL';
export const DEFAULT_MAX_MINUTES = 10;
export const TOKEN_KEY = 'latchmic_token';
export const USER_KEY = 'latchmic_user';
export const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];
// Relay revokes the floor after the channel's maxPttSeconds (VIRTUAL: 60 s).
// A segment is ended this many seconds before that limit so the clip is saved cleanly,
// then the floor is requested again while the latch stays on.
export const SEGMENT_MARGIN_S = 3;
export const BUSY_RETRY_MS = [1000, 2500];

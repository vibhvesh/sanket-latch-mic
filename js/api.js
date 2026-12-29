// REST calls to the relay, same shape as the relay web client (JSON + Bearer token).
import { RELAY } from './config.js';

export class ApiError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

export async function api(path, { method = 'GET', token, body } = {}) {
  const res = await fetch(RELAY + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = (data && data.error && data.error.message) || ('Request failed (HTTP ' + res.status + ')');
    throw new ApiError(msg, res.status);
  }
  return data;
}

export async function login(email, password) {
  return api('/api/auth/login', { method: 'POST', body: { email, password } });
}

export async function me(token) {
  return api('/api/auth/me', { token });
}

export async function listRooms(token) {
  const data = await api('/api/rooms', { token });
  return data.rooms || [];
}

export async function findRoom(token, name) {
  const rooms = await listRooms(token);
  const want = String(name || '').trim().toUpperCase();
  return rooms.find((r) => String(r.roomName || '').toUpperCase() === want)
    || rooms.find((r) => String(r.roomId || '').toUpperCase() === want)
    || null;
}

// Resolve a channel by name even if it is not in the account's room list.
export async function resolveChannel(token, key) {
  try {
    const data = await api('/api/channels/resolve?key=' + encodeURIComponent(key), { token });
    return data.room || null;
  } catch (e) { return null; }
}

export async function roomDetail(token, roomId) {
  try {
    const data = await api('/api/rooms/' + encodeURIComponent(roomId), { token });
    return data.room || null;
  } catch (e) { return null; }
}

export async function joinRoomRest(token, roomId) {
  return api('/api/rooms/' + encodeURIComponent(roomId) + '/join', { method: 'POST', token, body: {} });
}

export async function saveClip(token, roomId, body) {
  return api('/api/rooms/' + encodeURIComponent(roomId) + '/clips', { method: 'POST', token, body });
}

export async function transcribeClip(token, audioBase64, mimeType) {
  return api('/api/transcription', { method: 'POST', token, body: { audioBase64, mimeType } });
}

// Live transcript panel: lists the channel's saved clips (everyone's), newest first.
// Polls GET /api/rooms/{roomId}/clips every few seconds and refreshes right away on socket 'clip:saved'.
// Clips without text yet show "transcribing…" and are updated in place when the text arrives.
import { RELAY } from './config.js';
import { log } from './log.js';

const POLL_MS = 4000;
const MAX_ITEMS = 50;
const PENDING_GIVEUP_MS = 3 * 60 * 1000;

export class Transcripts {
  constructor({ socket, roomId, token, listEl, stateEl }) {
    this.socket = socket;
    this.roomId = roomId;
    this.token = token;
    this.listEl = listEl;
    this.stateEl = stateEl;
    this.timer = null;
    this.busy = false;
    this.items = new Map(); // clipId -> clip
    this.socket.on('clip:saved', () => this.refresh());
    this.socket.on('clip:deleted', (p) => { if (p && p.clipId) { this.items.delete(p.clipId); this.render(); } });
  }

  start() {
    this.refresh();
    clearInterval(this.timer);
    this.timer = setInterval(() => this.refresh(), POLL_MS);
  }
  stop() { clearInterval(this.timer); this.timer = null; }

  async refresh() {
    if (this.busy) return;
    this.busy = true;
    try {
      const res = await fetch(RELAY + '/api/rooms/' + encodeURIComponent(this.roomId) + '/clips', {
        headers: { Authorization: 'Bearer ' + this.token },
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      for (const c of data.clips || []) this.items.set(c.clipId, c);
      if (this.stateEl) this.stateEl.textContent = '';
      this.render();
    } catch (e) {
      if (this.stateEl) this.stateEl.textContent = 'Could not load transcripts (' + e.message + ')';
      log('transcript poll failed', e.message);
    } finally {
      this.busy = false;
    }
  }

  sorted() {
    return [...this.items.values()]
      .sort((a, b) => new Date(b.startedAt || 0) - new Date(a.startedAt || 0))
      .slice(0, MAX_ITEMS);
  }

  render() {
    if (!this.listEl) return;
    const clips = this.sorted();
    if (!clips.length) {
      this.listEl.innerHTML = '<li class="tx-empty muted">No transmissions yet.</li>';
      return;
    }
    const existing = new Map([...this.listEl.querySelectorAll('li[data-id]')].map((li) => [li.dataset.id, li]));
    const frag = document.createDocumentFragment();
    for (const c of clips) {
      let li = existing.get(c.clipId);
      if (!li) {
        li = document.createElement('li');
        li.dataset.id = c.clipId;
        li.className = 'tx-item';
        li.innerHTML = '<div class="tx-head"><span class="tx-user"></span><span class="tx-time"></span></div><div class="tx-text"></div><div class="tx-trans muted"></div>';
      }
      li.querySelector('.tx-user').textContent = c.username || 'Unknown';
      li.querySelector('.tx-time').textContent = fmtTime(c.startedAt);
      const textEl = li.querySelector('.tx-text');
      const text = String(c.transcript || '').trim();
      const status = String(c.transcriptionStatus || '').toLowerCase();
      if (c.transcriptHidden) {
        textEl.textContent = '(transcript hidden)';
        textEl.className = 'tx-text muted';
      } else if (text) {
        textEl.textContent = text;
        textEl.className = 'tx-text';
      } else if (status === 'failed' || status === 'error' || Date.now() - new Date(c.startedAt || 0).getTime() > PENDING_GIVEUP_MS) {
        textEl.textContent = '(no transcript)';
        textEl.className = 'tx-text muted';
      } else {
        textEl.textContent = 'transcribing…';
        textEl.className = 'tx-text pending';
      }
      const tr = li.querySelector('.tx-trans');
      const translation = String(c.translation || '').trim();
      tr.textContent = translation && translation !== text ? translation : '';
      frag.appendChild(li);
    }
    this.listEl.replaceChildren(frag);
  }
}

function fmtTime(v) {
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

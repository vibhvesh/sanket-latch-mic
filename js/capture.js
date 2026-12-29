// Local recording of the mic stream (MediaRecorder), copied from the relay web client's capture.js.
function pickMime() {
  if (typeof MediaRecorder === 'undefined') return '';
  for (const m of ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg']) {
    if (MediaRecorder.isTypeSupported(m)) return m;
  }
  return '';
}

export function blobToBase64(blob) {
  return blob.arrayBuffer().then((buffer) => {
    const bytes = new Uint8Array(buffer);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  });
}

export function startVoiceCapture(stream) {
  const chunks = [];
  let recorder = null;
  let resolveBlob = () => {};
  const blobPromise = new Promise((r) => { resolveBlob = r; });
  let settled = false;
  const settle = () => {
    if (settled) return;
    settled = true;
    const type = String((recorder && recorder.mimeType) || 'audio/webm').split(';')[0] || 'audio/webm';
    resolveBlob({ blob: chunks.length ? new Blob(chunks, { type }) : null, mimeType: type });
  };
  const chosen = pickMime();
  if (stream && typeof MediaRecorder !== 'undefined') {
    try {
      recorder = new MediaRecorder(stream, chosen ? { mimeType: chosen } : undefined);
      recorder.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
      recorder.onerror = settle;
      recorder.onstop = settle;
      recorder.start(200);
    } catch (e) { recorder = null; settle(); }
  } else settle();
  return {
    stop() {
      if (recorder && recorder.state !== 'inactive') {
        try { recorder.requestData(); } catch (e) {}
        try { recorder.stop(); } catch (e) { settle(); }
      } else settle();
      return { blob: blobPromise };
    },
  };
}

// Same as the relay client: ask the relay to transcribe, never fail the save.
export async function transcriptForClip(token, { audioBase64, mimeType }, transcribeClip) {
  try {
    const result = await transcribeClip(token, audioBase64, mimeType);
    const transcript = String((result && result.text) || '').replace(/\s+/g, ' ').trim();
    if (!transcript) return { transcript: '', transcriptLang: null };
    const lang = String((result && result.language) || '').trim().toLowerCase().replaceAll('_', '-').slice(0, 2);
    return { transcript, transcriptLang: lang || null };
  } catch (e) {
    return { transcript: '', transcriptLang: null };
  }
}

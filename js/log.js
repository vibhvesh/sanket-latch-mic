// Tiny debug logger: keeps the last lines in the Debug log box and in memory.
const lines = [];
let el = null;
export function attachLog(element) { el = element; }
export function log(...args) {
  const t = new Date().toLocaleTimeString('en-GB', { hour12: false });
  const text = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  lines.push(t + ' ' + text);
  if (lines.length > 300) lines.shift();
  if (el) { el.textContent = lines.join('\n'); el.scrollTop = el.scrollHeight; }
  console.log('[latchmic]', text);
}
export function getLog() { return lines.slice(); }

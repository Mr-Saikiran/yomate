// Live voice chat: shared rules for the Node server and the Cloudflare Worker.
// Audio goes directly between browsers (WebRTC, one connection per pair of
// people). The server only passes the setup messages ("signals") along.
//
// Client -> server:
//   { t: 'voice-join' }                      join the room's voice chat
//   { t: 'voice-leave' }
//   { t: 'voice-signal', to: <id>, data }    WebRTC offer/answer/ICE candidate
// Server -> client:
//   { t: 'voice-joined', you: <id>, peers: [{ id, user }] }
//   { t: 'voice-state', participants: [{ id, user }] }
//   { t: 'voice-signal', from: <id>, user, data }

export const MAX_VOICE = 8;

// Public STUN servers help browsers find a direct path to each other.
// A TURN server can be added with ICE_SERVERS for very strict networks.
const STUN = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];

export function iceServers(extraJson) {
  if (!extraJson) return STUN;
  try {
    const extra = JSON.parse(extraJson);
    return Array.isArray(extra) ? [...STUN, ...extra] : STUN;
  } catch {
    return STUN;
  }
}

// A signal must be a small object with an SDP description or an ICE candidate.
export function cleanSignal(data) {
  if (!data || typeof data !== 'object') return null;
  if (data.sdp && typeof data.sdp === 'object' && ['offer', 'answer'].includes(data.sdp.type) && typeof data.sdp.sdp === 'string' && data.sdp.sdp.length < 20000) {
    return { sdp: { type: data.sdp.type, sdp: data.sdp.sdp } };
  }
  if (data.candidate && typeof data.candidate === 'object' && typeof data.candidate.candidate === 'string' && data.candidate.candidate.length < 1000) {
    const { candidate, sdpMid, sdpMLineIndex, usernameFragment } = data.candidate;
    return { candidate: { candidate, sdpMid: sdpMid ?? null, sdpMLineIndex: sdpMLineIndex ?? null, usernameFragment: usernameFragment ?? null } };
  }
  return null;
}

export function newPeerId() {
  return [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

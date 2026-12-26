// Push rules shared by the Node server and the Cloudflare Worker. No Node APIs.

// Hosts of the browser push services. Subscriptions to any other host are
// refused, so a client cannot make this server send requests elsewhere.
const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/, // Chrome, Edge, Android
  /^updates\.push\.services\.mozilla\.com$/, // Firefox
  /(^|\.)push\.apple\.com$/, // Safari, iOS
  /(^|\.)notify\.windows\.com$/, // old Edge
];

export function isPushEndpoint(endpoint) {
  try {
    const url = new URL(endpoint);
    return url.protocol === 'https:' && !url.port && PUSH_HOSTS.some((re) => re.test(url.hostname));
  } catch {
    return false;
  }
}

// The notification for a new chat message.
export function notificationFor(message) {
  const caption = message.text ? `: ${message.text}` : '';
  const labels = { image: '📷 Photo', video: '🎬 Video', audio: '🎤 Voice message' };
  const body = labels[message.kind] ? `${labels[message.kind]}${caption}` : message.text;
  return { title: `${message.user} in #${message.room}`, body: body.slice(0, 180), room: message.room, id: message.id };
}

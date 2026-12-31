// Yomate chat client. Plain JavaScript, no build step.

const $ = (id) => document.getElementById(id);

const els = {
  joinScreen: $('join-screen'),
  joinForm: $('join-form'),
  joinName: $('join-name'),
  joinRoom: $('join-room'),
  joinPass: $('join-pass'),
  joinError: $('join-error'),
  chatScreen: $('chat-screen'),
  roomTitle: $('room-title'),
  onlineToggle: $('online-toggle'),
  onlineList: $('online-list'),
  copyLink: $('copy-link'),
  leave: $('leave'),
  status: $('status'),
  messages: $('messages'),
  loadMore: $('load-more'),
  typing: $('typing'),
  tray: $('tray'),
  composer: $('composer'),
  fileInput: $('file-input'),
  text: $('text'),
  send: $('send'),
  drop: $('drop'),
  lightbox: $('lightbox'),
  lightboxImg: $('lightbox-img'),
  toast: $('toast'),
};

const ACCEPTED = ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'video/mp4', 'video/quicktime', 'video/webm'];
const ROOM_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

const state = {
  ws: null,
  user: localStorage.getItem('yomate.name') || '',
  room: '',
  password: '',
  joined: false,
  retry: 0,
  retryTimer: null,
  ids: new Set(),
  oldestId: null,
  newestId: null,
  hasMore: false,
  loadingOlder: false,
  lastRendered: null, // { user, day } of the newest rendered message
  pending: [], // files in the tray
  sending: false,
  unread: 0,
  typingTimer: null,
  lastTypingSent: 0,
};

// ---------- join ----------

els.joinForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const name = els.joinName.value.trim().replace(/\s+/g, ' ');
  const room = els.joinRoom.value.trim().toLowerCase();
  if (!name || name.length > 32) return showJoinError('Pick a name of 1 to 32 characters.');
  if (!ROOM_RE.test(room)) return showJoinError('Room names use a-z, 0-9, - and _ (max 32).');
  const password = els.joinPass.value;
  if ([...password].length < 4 || password.length > 128) return showJoinError('Room passwords are 4 to 128 characters.');
  start(name, room, password);
});

// Passwords are remembered per room on this device, so reconnects and the
// next visit go straight in. "Switch room" from the chat forgets nothing;
// a refused password is forgotten.
const passKey = (room) => `yomate.pass.${room}`;
const savedPassword = (room) => localStorage.getItem(passKey(room)) || '';

function fillSavedPassword() {
  const room = els.joinRoom.value.trim().toLowerCase();
  els.joinPass.value = ROOM_RE.test(room) ? savedPassword(room) : '';
}
els.joinRoom.addEventListener('change', fillSavedPassword);

$('join-pass-show').addEventListener('click', (e) => {
  const btn = e.currentTarget;
  const show = els.joinPass.type === 'password';
  els.joinPass.type = show ? 'text' : 'password';
  btn.setAttribute('aria-pressed', String(show));
  btn.title = show ? 'Hide password' : 'Show password';
});

function showJoinError(text) {
  els.joinError.textContent = text;
  els.joinError.hidden = false;
}

function start(name, room, password) {
  state.user = name;
  state.room = room;
  state.password = password;
  localStorage.setItem('yomate.name', name);
  localStorage.setItem('yomate.room', room);
  history.replaceState(null, '', `#${room}`);
  els.joinError.hidden = true;
  els.joinScreen.hidden = true;
  els.chatScreen.hidden = false;
  els.roomTitle.textContent = `#${room}`;
  const roomAvatar = $('room-avatar');
  roomAvatar.textContent = room.replace(/[^a-z0-9]/g, '').slice(0, 1) || '#';
  roomAvatar.style.setProperty('--hue', hueFor(room));
  document.title = `#${room} · Yomate`;
  resetMessages();
  connect();
  refreshNotifyButton();
  if (sharedLaunch) takeSharedFiles();
  els.text.focus();
}

function disconnect() {
  leaveVoice();
  cancelRecording();
  state.joined = false;
  clearTimeout(state.retryTimer);
  if (state.ws) {
    state.ws.onclose = null;
    state.ws.close();
    state.ws = null;
  }
}

els.leave.addEventListener('click', () => {
  disconnect();
  clearTray();
  els.chatScreen.hidden = true;
  els.joinScreen.hidden = false;
  els.joinRoom.focus();
});

window.addEventListener('hashchange', () => {
  const room = decodeURIComponent(location.hash.slice(1)).toLowerCase();
  if (ROOM_RE.test(room) && room !== state.room && state.user) {
    disconnect();
    const password = savedPassword(room);
    if (password) return start(state.user, room, password);
    // A new room link: ask for its password.
    els.leave.click();
    els.joinRoom.value = room;
    updateJoinLink();
    els.joinPass.value = '';
    els.joinPass.focus();
  }
});

// ---------- connection ----------

function connect() {
  clearTimeout(state.retryTimer);
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${location.host}/ws?room=${encodeURIComponent(state.room)}`);
  state.ws = ws;

  ws.onopen = () => {
    state.retry = 0;
    send({ t: 'join', room: state.room, user: state.user, password: state.password });
  };
  ws.onmessage = (e) => {
    let data;
    try {
      data = JSON.parse(e.data);
    } catch {
      return;
    }
    handle(data);
  };
  ws.onclose = () => {
    state.joined = false;
    closeAllPeers(); // voice.wanted stays, so the call resumes after reconnecting
    state.ws = null;
    setStatus('Connection lost. Reconnecting…');
    const delay = Math.min(10000, 500 * 2 ** state.retry++) + Math.random() * 500;
    state.retryTimer = setTimeout(connect, delay);
  };
}

// Keep the connection open through proxies that drop quiet sockets.
setInterval(() => send({ t: 'ping' }), 25000);

function send(payload) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(payload));
    return true;
  }
  return false;
}

function setStatus(text) {
  els.status.textContent = text || '';
  els.status.hidden = !text;
}

function handle(data) {
  switch (data.t) {
    case 'joined':
      state.joined = true;
      setStatus('');
      localStorage.setItem(passKey(state.room), state.password);
      if (data.created) toast('Room created and locked with your password. Share the link, and tell people the password separately.');
      onJoined(data);
      break;
    case 'message':
      addNewMessages([data.message]);
      if (data.message.user !== state.user) clearTyping(data.message.user);
      if (document.hidden && data.message.user !== state.user) {
        state.unread++;
        document.title = `(${state.unread}) #${state.room} · Yomate`;
      }
      break;
    case 'history':
      onOlder(data);
      break;
    case 'presence':
      renderOnline(data.online);
      break;
    case 'typing':
      showTyping(data.user);
      break;
    case 'voice-joined':
      onVoiceJoined(data);
      break;
    case 'voice-state':
      onVoiceState(data.participants);
      break;
    case 'voice-signal':
      onVoiceSignal(data);
      break;
    case 'error':
      if (!state.joined) {
        // A join was refused: go back to the join form.
        const room = state.room;
        els.leave.click();
        els.joinRoom.value = room;
        updateJoinLink();
        if (data.code === 'bad-password' || data.code === 'need-password') {
          localStorage.removeItem(passKey(room));
          els.joinPass.value = '';
          els.joinPass.focus();
        }
        showJoinError(data.error);
      } else {
        toast(data.error);
      }
      break;
  }
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    state.unread = 0;
    document.title = `#${state.room} · Yomate`;
  }
});

// ---------- messages ----------

function resetMessages() {
  state.ids.clear();
  state.oldestId = null;
  state.newestId = null;
  state.hasMore = false;
  state.lastRendered = null;
  els.messages.replaceChildren(els.loadMore);
  els.loadMore.hidden = true;
}

function onJoined(data) {
  renderOnline(data.online);
  onVoiceState(data.voice || []);
  if (voice.wanted) send({ t: 'voice-join' }); // back after a reconnect
  const msgs = data.messages;
  // After a reconnect, keep what is on screen if the new page joins up with it.
  const joinsUp = msgs.some((m) => state.ids.has(m.id));
  if (!joinsUp) {
    resetMessages();
    state.hasMore = data.hasMore;
    if (!msgs.length) showEmpty();
  }
  addNewMessages(msgs, true);
}

function showEmpty() {
  const box = document.createElement('div');
  box.className = 'empty';
  box.id = 'empty';
  const p = document.createElement('p');
  p.textContent = 'No messages yet. Say hello, or invite people by sending them this room\'s link:';
  const code = document.createElement('code');
  code.textContent = inviteLink(state.room);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'primary invite-now';
  btn.textContent = 'Invite people';
  btn.addEventListener('click', () => shareInvite(state.room));
  box.append(p, code, document.createElement('br'), btn);
  els.messages.append(box);
}

function addNewMessages(msgs, forceScroll = false) {
  const fresh = msgs.filter((m) => !state.ids.has(m.id));
  if (!fresh.length) return;
  $('empty')?.remove();
  const nearBottom = els.messages.scrollHeight - els.messages.scrollTop - els.messages.clientHeight < 120;
  for (const m of fresh) {
    els.messages.append(...renderMessage(m, state.lastRendered));
    state.lastRendered = { user: m.user, day: dayKey(m.ts) };
    state.ids.add(m.id);
    if (state.oldestId === null || m.id < state.oldestId) state.oldestId = m.id;
    if (state.newestId === null || m.id > state.newestId) state.newestId = m.id;
  }
  const mine = fresh.some((m) => m.user === state.user);
  if (forceScroll || nearBottom || mine) scrollToBottom();
}

function onOlder(data) {
  state.loadingOlder = false;
  els.loadMore.hidden = true;
  state.hasMore = data.hasMore;
  const msgs = data.messages.filter((m) => !state.ids.has(m.id));
  if (!msgs.length) return;

  // Re-render the first existing message so its name/day header is right.
  const firstExisting = els.messages.querySelector('.msg');
  const before = els.messages.scrollHeight;
  const frag = document.createDocumentFragment();
  let prev = null;
  for (const m of msgs) {
    frag.append(...renderMessage(m, prev));
    prev = { user: m.user, day: dayKey(m.ts) };
    state.ids.add(m.id);
    if (m.id < state.oldestId) state.oldestId = m.id;
  }
  // Drop the day divider of the old first message if it is the same day.
  const firstDivider = els.loadMore.nextElementSibling;
  if (firstDivider?.classList.contains('day') && firstDivider.dataset.day === prev.day) firstDivider.remove();
  if (firstExisting && firstExisting.dataset.user === prev.user && firstExisting.dataset.day === prev.day) {
    firstExisting.classList.remove('first');
    firstExisting.querySelector('.who')?.remove();
    firstExisting.querySelector('.avatar')?.remove();
  }
  els.loadMore.after(frag);
  els.messages.scrollTop += els.messages.scrollHeight - before;
}

els.messages.addEventListener('scroll', () => {
  if (els.messages.scrollTop < 80 && state.hasMore && !state.loadingOlder && state.oldestId) {
    if (send({ t: 'history', before: state.oldestId })) {
      state.loadingOlder = true;
      els.loadMore.hidden = false;
    }
  }
});

function scrollToBottom() {
  requestAnimationFrame(() => {
    els.messages.scrollTop = els.messages.scrollHeight;
  });
}

function dayKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

function dayLabel(ts) {
  const d = new Date(ts);
  const today = new Date();
  const yesterday = new Date(Date.now() - 86400000);
  if (dayKey(ts) === dayKey(today)) return 'Today';
  if (dayKey(ts) === dayKey(yesterday)) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
}

function renderMessage(m, prev) {
  const out = [];
  const day = dayKey(m.ts);
  if (!prev || prev.day !== day) {
    const divider = document.createElement('div');
    divider.className = 'day';
    divider.dataset.day = day;
    divider.textContent = dayLabel(m.ts);
    out.push(divider);
  }
  const mine = m.user === state.user;
  const first = !prev || prev.user !== m.user || prev.day !== day;

  const wrap = document.createElement('div');
  wrap.className = `msg${mine ? ' mine' : ' theirs'}${first ? ' first' : ''}`;
  wrap.style.setProperty('--hue', hueFor(m.user));
  wrap.dataset.id = m.id;
  wrap.dataset.user = m.user;
  wrap.dataset.day = day;

  if (first && !mine) {
    const who = document.createElement('div');
    who.className = 'who';
    who.textContent = m.user;
    const avatar = document.createElement('span');
    avatar.className = 'avatar';
    avatar.setAttribute('aria-hidden', 'true');
    avatar.textContent = initials(m.user);
    wrap.append(who, avatar);
  }

  const bubble = document.createElement('div');
  bubble.className = 'bubble';

  if (m.kind === 'audio') {
    bubble.classList.add('voice');
    bubble.append(voicePlayer(m.media.url));
    if (m.text) {
      const caption = document.createElement('div');
      caption.className = 'caption';
      appendLinkified(caption, m.text);
      bubble.append(caption);
    }
  } else if (m.kind === 'image' || m.kind === 'video') {
    bubble.classList.add('media');
    if (m.kind === 'image') {
      const img = document.createElement('img');
      img.src = m.media.url;
      img.alt = m.media.name || 'Image';
      img.loading = 'lazy';
      img.addEventListener('click', () => openLightbox(m.media.url, img.alt));
      img.addEventListener('load', () => {
        if (wrap === els.messages.lastElementChild) scrollIfNearBottom();
      });
      bubble.append(img);
    } else {
      const video = document.createElement('video');
      video.src = m.media.url;
      video.controls = true;
      video.preload = 'metadata';
      video.playsInline = true;
      video.title = m.media.name || 'Video';
      bubble.append(video);
    }
    if (m.text) {
      const caption = document.createElement('div');
      caption.className = 'caption';
      appendLinkified(caption, m.text);
      bubble.append(caption);
    }
  } else {
    appendLinkified(bubble, m.text);
  }

  const time = document.createElement('time');
  time.className = 'time';
  time.dateTime = new Date(m.ts).toISOString();
  time.textContent = new Date(m.ts).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  bubble.append(time);

  wrap.append(bubble);
  out.push(wrap);
  return out;
}

function scrollIfNearBottom() {
  const gap = els.messages.scrollHeight - els.messages.scrollTop - els.messages.clientHeight;
  if (gap < 400) scrollToBottom();
}

// Turn http(s) links into <a> elements. Everything else stays plain text.
function appendLinkified(parent, text) {
  const re = /\bhttps?:\/\/[^\s<>"']+/g;
  let last = 0;
  for (const match of text.matchAll(re)) {
    let url = match[0].replace(/[.,;:!?)\]]+$/, '');
    if (match.index > last) parent.append(text.slice(last, match.index));
    const a = document.createElement('a');
    a.href = url;
    a.textContent = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    parent.append(a);
    last = match.index + url.length;
  }
  if (last < text.length) parent.append(text.slice(last));
}

// ---------- presence and typing ----------

function renderOnline(names) {
  els.onlineToggle.textContent = `${names.length} online`;
  els.onlineList.replaceChildren(
    ...names.map((n) => {
      const li = document.createElement('li');
      li.textContent = n === state.user ? `${n} (you)` : n;
      return li;
    }),
  );
}

els.onlineToggle.addEventListener('click', () => {
  const open = els.onlineList.hidden;
  els.onlineList.hidden = !open;
  els.onlineToggle.setAttribute('aria-expanded', String(open));
});
document.addEventListener('click', (e) => {
  if (!els.onlineList.hidden && !els.onlineList.contains(e.target) && e.target !== els.onlineToggle) {
    els.onlineList.hidden = true;
    els.onlineToggle.setAttribute('aria-expanded', 'false');
  }
});

const typers = new Map(); // user -> timeout
function showTyping(user) {
  clearTimeout(typers.get(user));
  typers.set(user, setTimeout(() => clearTyping(user), 4000));
  renderTyping();
}
function clearTyping(user) {
  clearTimeout(typers.get(user));
  typers.delete(user);
  renderTyping();
}
function renderTyping() {
  const names = [...typers.keys()];
  els.typing.textContent =
    names.length === 0 ? '' : names.length === 1 ? `${names[0]} is typing…` : names.length === 2 ? `${names[0]} and ${names[1]} are typing…` : 'Several people are typing…';
}

// ---------- composer ----------

els.text.addEventListener('input', () => {
  autosize();
  const now = Date.now();
  if (els.text.value.trim() && now - state.lastTypingSent > 2500) {
    state.lastTypingSent = now;
    send({ t: 'typing' });
  }
});

els.text.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    els.composer.requestSubmit();
  }
});

function autosize() {
  els.text.style.height = 'auto';
  els.text.style.height = `${Math.min(els.text.scrollHeight, 160)}px`;
}

els.composer.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (state.sending) return;
  if (rec.phase === 'recording') return stopRecording(); // stop first, then review
  if (rec.phase === 'review') return sendRecording();
  const text = els.text.value.trim();
  if (!text && !state.pending.length) return;
  if (!state.joined) return toast('Not connected yet. Try again in a moment.');

  if (!state.pending.length) {
    if (send({ t: 'msg', text, cid: cid() })) {
      els.text.value = '';
      autosize();
    }
    return;
  }

  state.sending = true;
  els.send.disabled = true;
  const files = [...state.pending];
  const caption = files.length === 1 ? text : '';
  try {
    if (files.length > 1 && text) {
      send({ t: 'msg', text, cid: cid() });
    }
    els.text.value = '';
    autosize();
    for (const item of files) {
      try {
        const result = await upload(item);
        send({ t: 'media', url: result.url, name: item.file.name, text: caption, cid: cid() });
        removeFromTray(item);
      } catch (err) {
        item.el.querySelector('progress')?.remove();
        toast(`${item.file.name}: ${err.message}`);
      }
    }
  } finally {
    state.sending = false;
    els.send.disabled = false;
  }
});

function cid() {
  return Math.random().toString(36).slice(2, 12);
}

function upload(item, { voiceMessage = false } = {}) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const bar = document.createElement('progress');
    bar.max = 100;
    bar.value = 0;
    item.el?.querySelector('.badge')?.remove();
    item.el?.append(bar);
    xhr.open('POST', voiceMessage ? '/api/upload?type=voice' : '/api/upload');
    xhr.setRequestHeader('Content-Type', item.file.type || 'application/octet-stream');
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) bar.value = Math.round((e.loaded / e.total) * 100);
    };
    xhr.onload = () => {
      let body = {};
      try {
        body = JSON.parse(xhr.responseText);
      } catch {}
      if (xhr.status === 201) resolve(body);
      else reject(new Error(body.error || `Upload failed (${xhr.status})`));
    };
    xhr.onerror = () => reject(new Error('Upload failed. Check your connection.'));
    xhr.send(item.file);
  });
}

// ---------- attachments tray ----------

els.fileInput.addEventListener('change', () => {
  addFiles(els.fileInput.files);
  els.fileInput.value = '';
});

els.text.addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files || [])];
  if (files.length) {
    e.preventDefault();
    addFiles(files);
  }
});

let dragDepth = 0;
els.chatScreen.addEventListener('dragenter', (e) => {
  if (![...e.dataTransfer.types].includes('Files')) return;
  dragDepth++;
  els.drop.hidden = false;
});
els.chatScreen.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) els.drop.hidden = true;
});
els.chatScreen.addEventListener('dragover', (e) => e.preventDefault());
els.chatScreen.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  els.drop.hidden = true;
  addFiles(e.dataTransfer.files);
});

function addFiles(list) {
  for (const file of list) {
    if (!ACCEPTED.includes(file.type)) {
      toast(`${file.name}: only photos (JPEG, PNG, GIF, WebP) and videos (MP4, MOV, WebM) can be sent.`);
      continue;
    }
    if (state.pending.length >= 10) {
      toast('You can send up to 10 files at once.');
      break;
    }
    const url = URL.createObjectURL(file);
    const el = document.createElement('div');
    el.className = 'tray-item';
    let preview;
    if (file.type.startsWith('image/')) {
      preview = document.createElement('img');
      preview.alt = file.name;
    } else {
      preview = document.createElement('video');
      preview.muted = true;
      preview.preload = 'metadata';
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = '▶ video';
      el.append(badge);
    }
    preview.src = url;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'remove';
    remove.textContent = '×';
    remove.title = `Remove ${file.name}`;
    const item = { file, url, el };
    remove.addEventListener('click', () => {
      if (!state.sending) removeFromTray(item);
    });
    el.prepend(preview);
    el.append(remove);
    els.tray.append(el);
    state.pending.push(item);
  }
  els.tray.hidden = state.pending.length === 0;
  els.text.focus();
}

function removeFromTray(item) {
  URL.revokeObjectURL(item.url);
  item.el.remove();
  state.pending = state.pending.filter((p) => p !== item);
  els.tray.hidden = state.pending.length === 0;
}

function clearTray() {
  for (const item of [...state.pending]) removeFromTray(item);
}

// ---------- small things ----------

function openLightbox(src, alt) {
  els.lightboxImg.src = src;
  els.lightboxImg.alt = alt;
  els.lightbox.hidden = false;
}
els.lightbox.addEventListener('click', () => {
  els.lightbox.hidden = true;
  els.lightboxImg.removeAttribute('src');
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !els.lightbox.hidden) els.lightbox.click();
});

// ---------- invites ----------

function inviteLink(room) {
  return `${location.origin}/#${room}`;
}

// On phones, open the share sheet (WhatsApp, SMS...). Elsewhere, copy the link.
async function shareInvite(room) {
  const url = inviteLink(room);
  const coarse = matchMedia('(pointer: coarse)').matches;
  if (navigator.share && coarse) {
    try {
      await navigator.share({ title: `Join #${room} on Yomate`, text: `Chat with me in #${room} on Yomate. Ask me for the room password.`, url });
      return;
    } catch (err) {
      if (err.name === 'AbortError') return;
    }
  }
  try {
    await navigator.clipboard.writeText(url);
    toast('Invite link copied. Send it on WhatsApp, SMS or email, and tell people the password separately.');
  } catch {
    toast(url);
  }
}

els.copyLink.addEventListener('click', () => shareInvite(state.room));

function updateJoinLink() {
  const room = els.joinRoom.value.trim().toLowerCase();
  $('join-link').textContent = inviteLink(ROOM_RE.test(room) ? room : 'your-room');
}
els.joinRoom.addEventListener('input', updateJoinLink);
$('join-copy').addEventListener('click', () => {
  const room = els.joinRoom.value.trim().toLowerCase();
  if (!ROOM_RE.test(room)) return showJoinError('Room names use a-z, 0-9, - and _ (max 32).');
  shareInvite(room);
});

let toastTimer;
function toast(text) {
  els.toast.textContent = text;
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (els.toast.hidden = true), 4000);
}

// ---------- installable app ----------

let swRegistration = null;
if ('serviceWorker' in navigator) {
  navigator.serviceWorker
    .register('/sw.js')
    .then((reg) => {
      swRegistration = reg;
      refreshNotifyButton();
    })
    .catch((err) => console.warn('Service worker not registered:', err));
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data?.t === 'open-room' && ROOM_RE.test(e.data.room)) location.hash = e.data.room;
  });
}

const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
let installPrompt = null;

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
  showInstallButtons(true);
});
window.addEventListener('appinstalled', () => {
  installPrompt = null;
  showInstallButtons(false);
  toast('Yomate is installed. Open it from your home screen.');
});
if (isIOS && !standalone) showInstallButtons(true);

function showInstallButtons(show) {
  $('install').hidden = !show;
  $('install-join').hidden = !show;
}

async function install() {
  if (installPrompt) {
    installPrompt.prompt();
    await installPrompt.userChoice;
    installPrompt = null;
    showInstallButtons(false);
  } else if (isIOS) {
    toast('In Safari, tap Share, then "Add to Home Screen".');
  }
}
$('install').addEventListener('click', install);
$('install-join').addEventListener('click', install);

// ---------- push notifications ----------

const notifyBtn = $('notify');
const pushSupported = 'PushManager' in window && 'Notification' in window && 'serviceWorker' in navigator;

async function currentSubscription() {
  if (!swRegistration) return null;
  return swRegistration.pushManager.getSubscription();
}

async function refreshNotifyButton() {
  if (!pushSupported && !(isIOS && !standalone)) return;
  notifyBtn.hidden = false;
  let on = false;
  try {
    const sub = await currentSubscription();
    if (sub && state.room && Notification.permission === 'granted') {
      const res = await postJson('/api/push/status', { endpoint: sub.endpoint, room: state.room, password: state.password });
      on = Boolean(res.subscribed);
    }
  } catch {}
  setNotifyState(on);
}

function setNotifyState(on) {
  notifyBtn.setAttribute('aria-pressed', String(on));
  notifyBtn.title = on ? `Notifications are on for #${state.room}. Click to turn off.` : `Turn on notifications for #${state.room}`;
}

notifyBtn.addEventListener('click', async () => {
  if (!pushSupported) {
    toast('To get notifications on iPhone, first add Yomate to your home screen (Share → Add to Home Screen), then open it from there.');
    return;
  }
  const on = notifyBtn.getAttribute('aria-pressed') === 'true';
  try {
    if (on) {
      const sub = await currentSubscription();
      if (sub) await postJson('/api/push/unsubscribe', { endpoint: sub.endpoint, room: state.room });
      setNotifyState(false);
      toast(`Notifications off for #${state.room}`);
      return;
    }
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      toast('Notifications are blocked. Allow them in your browser settings for this site.');
      return;
    }
    const reg = swRegistration || (await navigator.serviceWorker.ready);
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      const { publicKey } = await (await fetch('/api/push/key')).json();
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64UrlToBytes(publicKey) });
    }
    const res = await postJson('/api/push/subscribe', { subscription: sub.toJSON(), room: state.room, user: state.user, password: state.password });
    if (res.error) throw new Error(res.error);
    setNotifyState(true);
    toast(`You'll get a notification for new messages in #${state.room}.`);
  } catch (err) {
    toast(`Could not turn on notifications: ${err.message}`);
  }
});

async function postJson(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return res.json().catch(() => ({}));
}

function base64UrlToBytes(str) {
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (str.length % 4)) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

// ---------- files shared from other apps ----------

async function takeSharedFiles() {
  if (!('caches' in window)) return;
  try {
    const cache = await caches.open('yomate-share');
    const meta = await cache.match('/__share/meta');
    if (!meta) return;
    const { count, text } = await meta.json();
    const files = [];
    for (let i = 0; i < count; i++) {
      const res = await cache.match(`/__share/${i}`);
      if (!res) continue;
      const blob = await res.blob();
      files.push(new File([blob], decodeURIComponent(res.headers.get('X-Name') || 'shared'), { type: blob.type }));
    }
    await caches.delete('yomate-share');
    if (files.length) addFiles(files);
    if (text && !els.text.value) {
      els.text.value = text;
      autosize();
    }
    toast(`Ready to send to #${state.room}. Tap send.`);
  } catch (err) {
    console.warn('Could not read shared files', err);
  }
}

// ---------- voice messages ----------
// Tap the mic to record, tap stop to listen back, then Send or Delete.

const rec = { phase: 'idle', recorder: null, stream: null, chunks: [], started: 0, timer: null, file: null, url: null, discard: false };
const micBtn = $('mic');
const recBar = $('rec-bar');

function pickAudioType() {
  if (!window.MediaRecorder) return null;
  for (const type of ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/webm']) {
    if (MediaRecorder.isTypeSupported(type)) return type;
  }
  return '';
}

micBtn.addEventListener('click', () => (rec.phase === 'recording' ? stopRecording() : startRecording()));
$('rec-delete').addEventListener('click', () => cancelRecording());

async function startRecording() {
  if (rec.phase !== 'idle') return;
  if (!state.joined) return toast('Not connected yet. Try again in a moment.');
  const type = pickAudioType();
  if (type === null || !navigator.mediaDevices?.getUserMedia) return toast('This browser cannot record audio.');
  try {
    rec.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  } catch {
    return toast('Microphone access was blocked. Allow it in your browser settings for this site.');
  }
  rec.phase = 'recording';
  rec.discard = false;
  rec.chunks = [];
  rec.recorder = new MediaRecorder(rec.stream, type ? { mimeType: type, audioBitsPerSecond: 32000 } : undefined);
  rec.recorder.ondataavailable = (e) => e.data.size && rec.chunks.push(e.data);
  rec.recorder.onstop = onRecordingStopped;
  rec.recorder.start(1000);
  rec.started = Date.now();
  rec.timer = setInterval(updateRecTime, 250);
  updateRecTime();
  els.text.hidden = true;
  els.composer.classList.add('rec-mode');
  recBar.hidden = false;
  $('rec-live').hidden = false;
  $('rec-review').hidden = true;
  micBtn.classList.add('recording');
  micBtn.title = 'Stop and listen';
}

function updateRecTime() {
  const secs = Math.floor((Date.now() - rec.started) / 1000);
  $('rec-time').textContent = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
  if (secs >= 300) stopRecording(); // 5 minutes at most
}

function stopRecording() {
  if (rec.phase !== 'recording') return;
  if (rec.recorder.state !== 'inactive') rec.recorder.stop();
  else onRecordingStopped();
}

// Delete: throws away a recording in progress or one being reviewed.
function cancelRecording() {
  if (rec.phase === 'recording') {
    rec.discard = true;
    stopRecording();
  } else if (rec.phase === 'review') {
    resetRecorder();
  }
}

function resetRecorder() {
  clearInterval(rec.timer);
  rec.stream?.getTracks().forEach((t) => t.stop());
  if (rec.url) URL.revokeObjectURL(rec.url);
  Object.assign(rec, { phase: 'idle', recorder: null, stream: null, chunks: [], file: null, url: null });
  $('rec-review').replaceChildren();
  els.composer.classList.remove('rec-mode');
  els.text.hidden = false;
  recBar.hidden = true;
  micBtn.hidden = false;
  micBtn.classList.remove('recording');
  micBtn.title = 'Record a voice message';
}

function onRecordingStopped() {
  const recorder = rec.recorder;
  clearInterval(rec.timer);
  rec.stream?.getTracks().forEach((t) => t.stop());
  rec.stream = null;
  const duration = (Date.now() - rec.started) / 1000;
  if (rec.discard || !recorder) return resetRecorder();
  if (duration < 0.7) {
    resetRecorder();
    return toast('Too short. Tap the mic, speak, then tap stop.');
  }
  const type = (recorder.mimeType || rec.chunks[0]?.type || 'audio/webm').split(';')[0];
  const blob = new Blob(rec.chunks, { type });
  const ext = type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : 'webm';
  rec.file = new File([blob], `voice-message.${ext}`, { type });
  rec.url = URL.createObjectURL(blob);
  rec.phase = 'review';
  // Review: play it back, then Send or Delete.
  $('rec-live').hidden = true;
  const review = $('rec-review');
  review.replaceChildren(voicePlayer(rec.url));
  review.hidden = false;
  micBtn.hidden = true;
  micBtn.classList.remove('recording');
  els.send.title = 'Send voice message';
}

async function sendRecording() {
  if (rec.phase !== 'review' || !rec.file) return;
  const file = rec.file;
  state.sending = true;
  els.send.disabled = true;
  try {
    const result = await upload({ file }, { voiceMessage: true });
    send({ t: 'media', url: result.url, name: 'Voice message', cid: cid() });
    resetRecorder();
    els.send.title = 'Send';
  } catch (err) {
    toast(`Voice message not sent: ${err.message}`);
  } finally {
    state.sending = false;
    els.send.disabled = false;
  }
}

// An <audio> player. Recordings from Chrome have no length in their header,
// so the browser is nudged to find it before the first play.
function voicePlayer(url) {
  const audio = document.createElement('audio');
  audio.src = url;
  audio.controls = true;
  audio.preload = 'metadata';
  audio.addEventListener('loadedmetadata', function fixDuration() {
    if (audio.duration !== Infinity) return;
    audio.removeEventListener('loadedmetadata', fixDuration);
    audio.currentTime = 1e101;
    audio.addEventListener('timeupdate', function reset() {
      audio.removeEventListener('timeupdate', reset);
      audio.currentTime = 0;
    });
  });
  return audio;
}

// ---------- live voice chat (WebRTC) ----------

const voice = {
  wanted: false, // the user is in the call (survives reconnects)
  you: null,
  stream: null,
  muted: false,
  peers: new Map(), // id -> { pc, user, audio, pending: [] }
  participants: [],
  ice: null,
};
const voiceBtn = $('voice-btn');
const voiceBar = $('voice-bar');

voiceBtn.addEventListener('click', () => (voice.wanted ? leaveVoice() : joinVoice()));
$('voice-action').addEventListener('click', () => (voice.wanted ? leaveVoice() : joinVoice()));
$('voice-mute').addEventListener('click', () => {
  voice.muted = !voice.muted;
  voice.stream?.getAudioTracks().forEach((t) => (t.enabled = !voice.muted));
  renderVoice();
});

async function iceConfig() {
  if (!voice.ice) {
    try {
      voice.ice = (await (await fetch('/api/voice/ice')).json()).iceServers;
    } catch {
      voice.ice = [{ urls: 'stun:stun.cloudflare.com:3478' }];
    }
  }
  return voice.ice;
}

async function joinVoice() {
  if (!state.joined) return toast('Not connected yet. Try again in a moment.');
  if (!navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection) return toast('This browser does not support voice chat.');
  try {
    voice.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch {
    return toast('Microphone access was blocked. Allow it in your browser settings for this site.');
  }
  await iceConfig();
  voice.wanted = true;
  voice.muted = false;
  send({ t: 'voice-join' });
  renderVoice();
}

function leaveVoice() {
  if (!voice.wanted) return;
  voice.wanted = false;
  send({ t: 'voice-leave' });
  closeAllPeers();
  voice.stream?.getTracks().forEach((t) => t.stop());
  voice.stream = null;
  voice.you = null;
  renderVoice();
}

function closeAllPeers() {
  for (const id of [...voice.peers.keys()]) closePeer(id);
}

function closePeer(id) {
  const peer = voice.peers.get(id);
  if (!peer) return;
  peer.pc.close();
  peer.audio.remove();
  voice.peers.delete(id);
}

function onVoiceJoined({ you, peers }) {
  if (!voice.wanted) return send({ t: 'voice-leave' });
  voice.you = you;
  // The newcomer calls everyone already in the voice chat.
  for (const p of peers) createPeer(p.id, p.user, true);
  renderVoice();
}

function onVoiceState(participants) {
  voice.participants = participants;
  const ids = new Set(participants.map((p) => p.id));
  for (const id of [...voice.peers.keys()]) if (!ids.has(id)) closePeer(id);
  renderVoice();
}

function createPeer(id, user, initiator) {
  const pc = new RTCPeerConnection({ iceServers: voice.ice || [] });
  const audio = document.createElement('audio');
  audio.autoplay = true;
  audio.playsInline = true;
  $('voice-audio').append(audio);
  const peer = { pc, user, audio, pending: [] };
  voice.peers.set(id, peer);

  voice.stream?.getTracks().forEach((t) => pc.addTrack(t, voice.stream));
  pc.onicecandidate = (e) => {
    if (e.candidate) send({ t: 'voice-signal', to: id, data: { candidate: e.candidate.toJSON() } });
  };
  pc.ontrack = (e) => {
    audio.srcObject = e.streams[0];
    audio.play().catch(() => {});
  };
  pc.onconnectionstatechange = () => {
    renderVoice();
    if (pc.connectionState === 'failed') pc.restartIce?.();
  };
  if (initiator) {
    pc.onnegotiationneeded = async () => {
      try {
        await pc.setLocalDescription(await pc.createOffer());
        send({ t: 'voice-signal', to: id, data: { sdp: pc.localDescription.toJSON() } });
      } catch (err) {
        console.warn('voice offer failed', err);
      }
    };
  }
  return peer;
}

async function onVoiceSignal({ from, user, data }) {
  if (!voice.wanted || from === voice.you) return;
  const peer = voice.peers.get(from) || createPeer(from, user, false);
  const { pc } = peer;
  try {
    if (data.sdp) {
      await pc.setRemoteDescription(data.sdp);
      for (const c of peer.pending.splice(0)) await pc.addIceCandidate(c).catch(() => {});
      if (data.sdp.type === 'offer') {
        await pc.setLocalDescription(await pc.createAnswer());
        send({ t: 'voice-signal', to: from, data: { sdp: pc.localDescription.toJSON() } });
      }
    } else if (data.candidate) {
      if (pc.remoteDescription) await pc.addIceCandidate(data.candidate).catch(() => {});
      else peer.pending.push(data.candidate);
    }
  } catch (err) {
    console.warn('voice signal failed', err);
  }
}

function renderVoice() {
  const people = voice.participants;
  voiceBtn.setAttribute('aria-pressed', String(voice.wanted));
  voiceBtn.title = voice.wanted ? 'Leave the voice chat' : 'Start or join the voice chat in this room';
  if (!voice.wanted && !people.length) {
    voiceBar.hidden = true;
    return;
  }
  voiceBar.hidden = false;
  voiceBar.classList.toggle('idle', !voice.wanted);
  $('voice-title').textContent = voice.wanted ? (voice.muted ? 'In voice chat · muted' : 'In voice chat') : 'Voice chat is on';
  const list = $('voice-people');
  list.replaceChildren();
  const names = people.length ? people : voice.wanted ? [{ id: voice.you, user: state.user }] : [];
  names.forEach((p, i) => {
    const span = document.createElement('span');
    span.className = 'peer';
    const peer = voice.peers.get(p.id);
    const st = peer?.pc.connectionState;
    if (p.id === voice.you) span.textContent = 'You';
    else {
      span.textContent = p.user;
      if (voice.wanted && st !== 'connected') span.classList.add(st === 'failed' ? 'failed' : 'connecting');
      if (st) span.dataset.state = st;
    }
    list.append(span);
    if (i < names.length - 1) list.append(', ');
  });
  if (voice.wanted && people.length <= 1) list.append(' · waiting for others to join');
  $('voice-mute').hidden = !voice.wanted;
  $('voice-mute').textContent = voice.muted ? 'Unmute' : 'Mute';
  const action = $('voice-action');
  action.textContent = voice.wanted ? 'Leave' : 'Join voice';
  action.className = voice.wanted ? 'ghost small' : 'primary small';
}

window.addEventListener('pagehide', () => {
  if (voice.wanted) send({ t: 'voice-leave' });
});

// ---------- look ----------

// A stable colour for each name, so people are easy to tell apart.
function hueFor(name) {
  let h = 0;
  for (const ch of String(name)) h = (h * 31 + ch.codePointAt(0)) % 360;
  return h;
}

function initials(name) {
  const parts = String(name).trim().split(/\s+/).filter(Boolean);
  const letters = parts.length > 1 ? [parts[0], parts[parts.length - 1]] : [parts[0] || '?'];
  return letters.map((p) => [...p][0]).join('').toUpperCase();
}

// Offer the Android app on Android phones, unless we are already inside it.
{
  const inApp = standalone || document.referrer.startsWith('android-app://');
  if (/Android/i.test(navigator.userAgent) && !inApp) $('android-download').hidden = false;
}

// ---------- start (last, so everything above is defined) ----------

const params = new URLSearchParams(location.search);
const sharedLaunch = params.has('share');
if (sharedLaunch) history.replaceState(null, '', '/');
const roomFromHash = decodeURIComponent(location.hash.slice(1)).toLowerCase();
const savedRoom = localStorage.getItem('yomate.room') || '';
const firstRoom = ROOM_RE.test(roomFromHash) ? roomFromHash : ROOM_RE.test(savedRoom) ? savedRoom : '';
if (firstRoom) els.joinRoom.value = firstRoom;
updateJoinLink();
fillSavedPassword();
els.joinName.value = state.user;
if (state.user && firstRoom && els.joinPass.value) {
  start(state.user, firstRoom, els.joinPass.value);
} else {
  (!state.user ? els.joinName : firstRoom ? els.joinPass : els.joinRoom).focus();
}

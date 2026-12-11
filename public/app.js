// BolTalka PWA client — part 1: state, auth, socket
const $ = (id) => document.getElementById(id);
let token = localStorage.getItem('bt_token') || '';
let me = localStorage.getItem('bt_me') || '';
let socket = null;
let currentPeer = null;
const chats = {}; // peer -> {lastText, unread}

function showAuth() {
  $('auth-screen').classList.remove('hidden');
  $('chats-screen').classList.add('hidden');
  $('chat-screen').classList.add('hidden');
}
function showChats() {
  $('auth-screen').classList.add('hidden');
  $('chats-screen').classList.remove('hidden');
  $('chat-screen').classList.add('hidden');
  $('me-name').textContent = me;
  $('me-avatar').textContent = me[0].toUpperCase();
  renderChatList();
}

let authMode = 'login';
$('auth-toggle').onclick = () => {
  authMode = authMode === 'login' ? 'register' : 'login';
  $('auth-btn').textContent = authMode === 'login' ? 'Войти' : 'Регистрация';
  $('auth-error').textContent = '';
};

$('auth-btn').onclick = async () => {
  const username = $('auth-login').value.trim().toLowerCase();
  const password = $('auth-password').value;
  $('auth-error').textContent = '';
  try {
    const res = await fetch(authMode === 'login' ? '/api/login' : '/api/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    const data = await res.json();
    if (data.error) { $('auth-error').textContent = data.error; return; }
    token = data.token; me = username;
    localStorage.setItem('bt_token', token);
    localStorage.setItem('bt_me', me);
    connectSocket();
    showChats();
  } catch (e) {
    $('auth-error').textContent = 'Сервер недоступен';
  }
};

$('logout-btn').onclick = () => {
  localStorage.removeItem('bt_token');
  localStorage.removeItem('bt_me');
  if (socket) socket.disconnect();
  token = ''; me = ''; currentPeer = null;
  showAuth();
};

// ---------- Socket ----------
function connectSocket() {
  socket = io({ auth: { token } });
  socket.on('connect', () => { $('conn-status').textContent = 'онлайн'; $('conn-status').className = 'online'; });
  socket.on('disconnect', () => { $('conn-status').textContent = 'офлайн'; $('conn-status').className = 'offline'; });
  socket.on('connect_error', () => { $('conn-status').textContent = 'нет связи'; $('conn-status').className = 'offline'; });
  socket.on('new_message', onIncoming);
  socket.on('typing', ({ from }) => {
    if (currentPeer === from) {
      $('typing-hint').textContent = from + ' печатает...';
      clearTimeout(typingTimer);
      typingTimer = setTimeout(() => { $('typing-hint').textContent = ''; }, 2000);
    }
  });
}
let typingTimer = null;

function onIncoming(msg) {
  const peer = msg.from === me ? msg.to : msg.from;
  if (!chats[peer]) chats[peer] = { lastText: '', unread: 0 };
  chats[peer].lastText = msg.type === 'text' ? msg.content : '[файл]';
  chats[peer].ts = msg.ts;
  if (currentPeer === peer) {
    appendMessage(msg, true);
  } else {
    chats[peer].unread++;
  }
  renderChatList();
}

function renderChatList() {
  const list = $('chat-list');
  list.innerHTML = '';
  const peers = Object.keys(chats).sort((a, b) => (chats[b].ts || 0) - (chats[a].ts || 0));
  if (!peers.length) {
    list.innerHTML = '<div class="empty-hint">Пока нет чатов. Отправьте сообщение — просто напишите собеседнику.</div>';
    return;
  }
  for (const peer of peers) {
    const item = document.createElement('div');
    item.className = 'chat-item';
    item.innerHTML = '<div class="chat-avatar"></div><div class="chat-info"><div class="chat-name"></div><div class="chat-last"></div></div>' + (chats[peer].unread ? '<div class="chat-badge"></div>' : '');
    item.querySelector('.chat-avatar').textContent = peer[0].toUpperCase();
    item.querySelector('.chat-name').textContent = peer;
    item.querySelector('.chat-last').textContent = chats[peer].lastText;
    const badge = item.querySelector('.chat-badge');
    if (badge) badge.textContent = chats[peer].unread;
    item.onclick = () => openChat(peer);
    list.appendChild(item);
  }
}

// ---------- Открытие чата ----------
async function openChat(peer) {
  currentPeer = peer;
  if (chats[peer]) chats[peer].unread = 0;
  renderChatList();
  $('auth-screen').classList.add('hidden');
  $('chats-screen').classList.add('hidden');
  $('chat-screen').classList.remove('hidden');
  $('peer-name').textContent = peer;
  $('peer-avatar').textContent = peer[0].toUpperCase();
  $('peer-status').textContent = '';
  $('messages').innerHTML = '';
  if (socket) socket.emit('join_chat', peer);
  try {
    const res = await fetch('/api/history/' + encodeURIComponent(peer) + '?token=' + encodeURIComponent(token));
    if (res.status === 401) { $('auth-error').textContent = 'Сессия истекла, войдите заново'; showAuth(); return; }
    const history = await res.json();
    for (const m of history) appendMessage(m, false);
    scrollDown();
  } catch (e) { /* история не загрузилась — не критично */ }
}

$('back-btn').onclick = () => { currentPeer = null; renderChatList(); showChats(); };

function scrollDown() {
  const box = $('messages');
  box.scrollTop = box.scrollHeight;
}

function appendMessage(msg, mine) {
  const div = document.createElement('div');
  div.className = 'msg ' + (mine ? 'mine' : 'their');
  if (msg.type === 'text') {
    div.textContent = msg.content;
  } else if (msg.type === 'image') {
    const img = document.createElement('img');
    img.src = msg.content;
    img.className = 'msg-image';
    img.onclick = () => window.open(msg.content, '_blank');
    div.appendChild(img);
  } else if (msg.type === 'audio') {
    const audio = document.createElement('audio');
    audio.controls = true;
    audio.src = msg.content;
    div.appendChild(audio);
  } else {
    const a = document.createElement('a');
    a.href = msg.content;
    a.target = '_blank';
    a.rel = 'noopener';
    a.textContent = '📎 ' + (msg.fileName || 'файл');
    div.appendChild(a);
  }
  $('messages').appendChild(div);
  scrollDown();
}

// ---------- Отправка ----------
function askPeer() {
  const peer = prompt('Кому написать? (логин собеседника)');
  if (peer) openChat(peer.trim().toLowerCase());
}
$('new-chat-btn').onclick = askPeer;

$('send-btn').onclick = sendText;
$('msg-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendText(); }
});

let typingThrottle = 0;
$('msg-input').addEventListener('input', () => {
  if (!currentPeer || !socket) return;
  const now = Date.now();
  if (now - typingThrottle > 1500) {
    typingThrottle = now;
    socket.emit('typing', currentPeer);
  }
});

function sendText() {
  const input = $('msg-input');
  const text = input.value.trim();
  if (!text || !currentPeer) return;
  if (!socket) { alert('Нет соединения с сервером'); return; }
  socket.emit('send_message', { to: currentPeer, type: 'text', content: text.slice(0, 4000) });
  input.value = '';
}

// ---------- Файлы ----------
$('attach-btn').onclick = () => $('file-input').click();
$('file-input').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file || !currentPeer) return;
  if (file.size > 20 * 1024 * 1024) { alert('Файл больше 20 МБ'); return; }
  try {
    const dataUrl = await new Promise((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(r.result.split(',')[1]);
      r.onerror = rej;
      r.readAsDataURL(file);
    });
    const res = await fetch('/api/upload-base64', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-token': token },
      body: JSON.stringify({ name: file.name, data: dataUrl }),
    });
    const data = await res.json();
    if (data.error) { alert(data.error); return; }
    let type = 'file';
    if (file.type.startsWith('image/')) type = 'image';
    else if (file.type.startsWith('audio/')) type = 'audio';
    socket.emit('send_message', { to: currentPeer, type, content: data.url });
  } catch (err) {
    alert('Не удалось отправить файл');
  }
});

// ---------- Старт ----------
if (token && me) {
  connectSocket();
  showChats();
} else {
  showAuth();
}
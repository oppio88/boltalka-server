// BolTalka — сервер для 1-1 чата с передачей файлов
// Хранение для MVP: JSON-файлы (потом легко заменим на SQLite/Postgres)

const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const cors = require('cors');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const DATA_DIR = path.join(__dirname, 'data');
const UPLOADS_DIR = path.join(__dirname, 'uploads');

for (const dir of [DATA_DIR, UPLOADS_DIR]) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

// ---------- Простое хранилище (JSON-файлы) ----------
function loadJSON(name, fallback) {
  try {
    return JSON.parse(fs.readFileSync(path.join(DATA_DIR, name), 'utf8'));
  } catch {
    return fallback;
  }
}
function saveJSON(name, data) {
  fs.writeFileSync(path.join(DATA_DIR, name), JSON.stringify(data, null, 2));
}

const users = loadJSON('users.json', {});        // username -> {salt, hash, token}
const messages = loadJSON('messages.json', []);  // [{id, room, from, to, type, content, url, ts}]

// ---------- Auth ----------
function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

function registerUser(username, password) {
  username = String(username || '').trim().toLowerCase();
  if (!/^[a-z0-9_]{3,20}$/.test(username)) {
    return { error: 'Логин: 3-20 символов, латиница, цифры, _' };
  }
  if (!password || password.length < 4) {
    return { error: 'Пароль: минимум 4 символа' };
  }
  if (users[username]) return { error: 'Такой логин уже занят' };
  const salt = crypto.randomBytes(16).toString('hex');
  users[username] = { salt, hash: hashPassword(password, salt), token: crypto.randomBytes(24).toString('hex') };
  saveJSON('users.json', users);
  return { token: users[username].token };
}

function loginUser(username, password) {
  username = String(username || '').trim().toLowerCase();
  const u = users[username];
  if (!u) return { error: 'Пользователь не найден' };
  if (hashPassword(password, u.salt) !== u.hash) return { error: 'Неверный пароль' };
  u.token = crypto.randomBytes(24).toString('hex');
  saveJSON('users.json', users);
  return { token: u.token, username };
}

function userByToken(token) {
  for (const [name, u] of Object.entries(users)) {
    if (u.token && u.token === token) return name;
  }
  return null;
}

// ---------- HTTP ----------
const app = express();
app.use(cors());
app.use(express.json({ limit: '150mb' }));
app.use('/uploads', express.static(UPLOADS_DIR));
app.use(express.static(path.join(__dirname, 'public')));

app.post('/api/register', (req, res) => {
  const result = registerUser(req.body.username, req.body.password);
  if (result.error) return res.status(400).json({ error: result.error });
  res.json(result);
});

app.post('/api/login', (req, res) => {
  const result = loginUser(req.body.username, req.body.password);
  if (result.error) return res.status(401).json({ error: result.error });
  res.json(result);
});

// Загрузка файла: multipart-поле "file" + query-параметры to, type
const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOADS_DIR,
    filename: (req, file, cb) => {
      const id = crypto.randomBytes(8).toString('hex');
      const ext = path.extname(file.originalname || '').slice(0, 10);
      cb(null, `${id}${ext}`);
    },
  }),
  limits: { fileSize: 100 * 1024 * 1024 }, // 100 МБ
});

app.post('/api/upload', upload.single('file'), (req, res) => {
  const username = userByToken(req.body.token || req.headers['x-token']);
  if (!username) return res.status(401).json({ error: 'Не авторизован' });
  if (!req.file) return res.status(400).json({ error: 'Файл не получен' });
  const url = `/uploads/${req.file.filename}`;
  res.json({ url, name: req.file.originalname, size: req.file.size });
});

// Загрузка файла как base64 в JSON — обход limitations нативного fetch в RN
app.post('/api/upload-base64', (req, res) => {
  const username = userByToken(req.headers['x-token']);
  if (!username) return res.status(401).json({ error: 'Не авторизован' });
  const { name, data } = req.body || {};
  if (!data || typeof data !== 'string') return res.status(400).json({ error: 'Файл не получен' });
  try {
    const buf = Buffer.from(data, 'base64');
    if (buf.length > 100 * 1024 * 1024) return res.status(413).json({ error: 'Файл слишком большой' });
    const ext = path.extname(String(name || '')).slice(0, 10).replace(/[^.\w]/g, '');
    const filename = `${crypto.randomBytes(8).toString('hex')}${ext}`;
    fs.writeFileSync(path.join(UPLOADS_DIR, filename), buf);
    res.json({ url: `/uploads/${filename}`, name: name || 'file', size: buf.length });
  } catch (e) {
    res.status(500).json({ error: 'Не удалось сохранить файл' });
  }
});

// Проверка живости (для пробуждения бесплатного тарифа Render)
app.get('/ping', (req, res) => res.json({ ok: true, time: Date.now() }));

// История переписки с конкретным собеседником
app.get('/api/history/:peer', (req, res) => {
  const username = userByToken(req.query.token);
  if (!username) return res.status(401).json({ error: 'Не авторизован' });
  const room = [username, req.params.peer].sort().join(':');
  const history = messages.filter((m) => m.room === room).slice(-200);
  res.json(history);
});

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

// ---------- Socket.io ----------
// Сокет аутентифицируется по токену при подключении
io.use((socket, next) => {
  const username = userByToken(socket.handshake.auth && socket.handshake.auth.token);
  if (!username) return next(new Error('unauthorized'));
  socket.data.username = username;
  next();
});

function roomFor(a, b) {
  return [a, b].sort().join(':');
}

io.on('connection', (socket) => {
  const me = socket.data.username;
  socket.join(`user:${me}`);
  console.log(`+ ${me} подключился`);

  // Подписка на чат с конкретным человеком
  socket.on('join_chat', (peer) => {
    if (typeof peer !== 'string') return;
    peer = peer.trim().toLowerCase();
    if (!peer || peer === me) return;
    socket.join(roomFor(me, peer));
  });

  // Новое сообщение
  socket.on('send_message', (msg) => {
    if (!msg || typeof msg.to !== 'string') return;
    const to = msg.to.trim().toLowerCase();
    if (!to || to === me) return;

    let content = '';
    if (msg.type === 'file' || msg.type === 'image' || msg.type === 'audio') {
      content = String(msg.content || '');
      if (!content.startsWith('/uploads/')) return; // принимаем только наши файлы
    } else {
      content = String(msg.content || '').slice(0, 4000);
    }

    const record = {
      id: crypto.randomBytes(8).toString('hex'),
      room: roomFor(me, to),
      from: me,
      to,
      type: ['text', 'file', 'image', 'audio', 'link'].includes(msg.type) ? msg.type : 'text',
      content,
      ts: Date.now(),
    };
    messages.push(record);
    // Не даём файлу исчезнуть из памяти при перезагрузке — сохраняем пачками
    if (messages.length % 50 === 0) saveJSON('messages.json', messages);

    io.to(roomFor(me, to)).emit('new_message', record);
  });

  // Индикатор "печатает..."
  socket.on('typing', (peer) => {
    if (typeof peer !== 'string') return;
    socket.to(roomFor(me, peer.trim().toLowerCase())).emit('typing', { from: me });
  });

  socket.on('disconnect', () => console.log(`- ${me} отключился`));
});

setInterval(() => saveJSON('messages.json', messages), 10_000);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`BolTalka сервер запущен на порту ${PORT}`);
  console.log(`Мобильное приложение должно подключаться к http://<IP-этого-компьютера>:${PORT}`);
});
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const sqlite3 = require('sqlite3').verbose();
const multer = require('multer'); 
const fs = require('fs');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

if (!fs.existsSync('./uploads')) fs.mkdirSync('./uploads');

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, './uploads/'),
  filename: (req, file, cb) => {
    const ext = file.originalname.includes('.webm') ? '.webm' : (file.originalname.includes('.') ? path.extname(file.originalname) : '.jpg');
    cb(null, 'media_' + Date.now() + ext);
  }
});
const upload = multer({ storage: storage });
app.use('/uploads', express.static(__dirname + '/uploads'));

const db = new sqlite3.Database('./telegram.db');

db.serialize(() => {
  db.run("CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT, senderName TEXT, text TEXT, imageUrl TEXT, audioUrl TEXT, videoUrl TEXT, time TEXT, replyToSender TEXT, replyToText TEXT)");
  db.run("CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE, password TEXT, avatarUrl TEXT, bio TEXT)");
  db.run("CREATE TABLE IF NOT EXISTS contacts (id INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT, contact TEXT, UNIQUE(owner, contact))");
  db.run("CREATE TABLE IF NOT EXISTS friend_requests (id INTEGER PRIMARY KEY AUTOINCREMENT, sender TEXT, receiver TEXT, UNIQUE(sender, receiver))");
  db.run("CREATE TABLE IF NOT EXISTS groups (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, invite_code TEXT UNIQUE, owner TEXT)");
  db.run("CREATE TABLE IF NOT EXISTS group_members (group_id INTEGER, username TEXT, role TEXT, UNIQUE(group_id, username))");
});

app.get('/', (req, res) => { res.sendFile(__dirname + '/index.html'); });
app.post('/upload', upload.single('media'), (req, res) => {
  if (!req.file) return res.status(400).json({ success: false });
  res.json({ success: true, fileUrl: '/uploads/' + req.file.filename });
});

io.on('connection', (socket) => {
  
  function sendMyContacts(username, targetSocket) {
    db.all(`SELECT c.contact, u.avatarUrl FROM contacts c JOIN users u ON c.contact = u.username WHERE c.owner = ?`, [username], (err, rows) => {
      if (!err && rows) targetSocket.emit('contacts update', rows);
    });
  }
  function sendMyRequests(username, targetSocket) {
    db.all("SELECT sender FROM friend_requests WHERE receiver = ?", [username], (err, rows) => {
      if (!err && rows) targetSocket.emit('requests update', rows.map(r => r.sender));
    });
  }
  function sendMyGroups(username, targetSocket) {
    db.all(`SELECT g.id, g.name, g.invite_code, g.owner FROM groups g JOIN group_members m ON g.id = m.group_id WHERE m.username = ?`, [username], (err, rows) => {
      if (!err && rows) targetSocket.emit('groups update', rows);
    });
  }

  socket.on('register', (data) => {
    db.run("INSERT INTO users (username, password, bio) VALUES (?, ?, ?)", [data.username, data.password, "Привет! Я использую этот мессенджер."], function(err) {
      if (err) socket.emit('register_response', { success: false, message: 'Имя уже занято!' });
      else socket.emit('register_response', { success: true });
    });
  });

  socket.on('login', (data) => {
    db.get("SELECT * FROM users WHERE username = ? AND password = ?", [data.username, data.password], (err, row) => {
      if (row) {
        socket.emit('login_response', { success: true, username: row.username, userId: row.id, avatarUrl: row.avatarUrl, bio: row.bio });
        sendMyContacts(row.username, socket); sendMyRequests(row.username, socket); sendMyGroups(row.username, socket);
      } else socket.emit('login_response', { success: false, message: 'Неверный логин или пароль!' });
    });
  });

  socket.on('get user profile', (targetUsername) => {
    db.get("SELECT id, username, avatarUrl, bio FROM users WHERE username = ?", [targetUsername], (err, row) => {
      if (row) socket.emit('show profile', row);
    });
  });

  socket.on('update my profile', (data) => {
    db.run("UPDATE users SET bio = ?, avatarUrl = ? WHERE username = ?", [data.bio, data.avatarUrl, data.username], () => {
      socket.emit('profile updated', data); io.emit('check contacts'); 
    });
  });

  socket.on('create group', (data) => {
    const inviteCode = 'G-' + Math.random().toString(36).substr(2, 6).toUpperCase();
    db.run("INSERT INTO groups (name, invite_code, owner) VALUES (?, ?, ?)", [data.groupName, inviteCode, data.username], function(err) {
      if (!err) {
        const groupId = this.lastID;
        db.run("INSERT INTO group_members (group_id, username, role) VALUES (?, ?, 'owner')", [groupId, data.username], () => {
          sendMyGroups(data.username, socket);
          socket.emit('system alert', `Группа создана! Код: ${inviteCode}`);
        });
      }
    });
  });

  socket.on('join group by code', (data) => {
    db.get("SELECT id, name FROM groups WHERE invite_code = ?", [data.inviteCode], (err, group) => {
      if (group) {
        db.run("INSERT OR IGNORE INTO group_members (group_id, username, role) VALUES (?, ?, 'member')", [group.id, data.username], () => {
          sendMyGroups(data.username, socket);
          socket.emit('system alert', `Вы вступили в группу: ${group.name}!`);
        });
      } else socket.emit('system alert', 'Группа не найдена!');
    });
  });

  socket.on('get group info', (data) => {
    db.get("SELECT * FROM groups WHERE id = ?", [data.groupId], (err, group) => {
      if (group) {
        db.all("SELECT username, role FROM group_members WHERE group_id = ?", [data.groupId], (err, members) => {
          if (err || !members) return;
          const myRecord = members.find(m => m.username === data.username);
          socket.emit('show group info', { group: group, members: members, myRole: myRecord ? myRecord.role : 'member' });
        });
      }
    });
  });

  socket.on('change member role', (data) => {
    db.get("SELECT role FROM group_members WHERE group_id = ? AND username = ?", [data.groupId, data.requester], (err, row) => {
      if (row && row.role === 'owner') {
        db.run("UPDATE group_members SET role = ? WHERE group_id = ? AND username = ?", [data.newRole, data.groupId, data.targetUser], () => {
          socket.emit('refresh group modal', data.groupId);
        });
      }
    });
  });

  socket.on('rename group', (data) => {
    db.run("UPDATE groups SET name = ? WHERE id = ?", [data.newName, data.groupId], () => io.emit('force update groups'));
  });

  socket.on('delete group', (data) => {
    db.run("DELETE FROM groups WHERE id = ?", [data.groupId]); db.run("DELETE FROM group_members WHERE group_id = ?", [data.groupId]);
    db.run("DELETE FROM messages WHERE room = ?", ["group_"+data.groupId]); io.emit('force update groups');
  });

  socket.on('leave group', (data) => {
    db.run("DELETE FROM group_members WHERE group_id = ? AND username = ?", [data.groupId, data.username], () => {
      sendMyGroups(data.username, socket); socket.emit('kicked from group'); 
    });
  });

  // ИСПРАВЛЕННАЯ ЛОГИКА ДОБАВЛЕНИЯ В ДРУЗЬЯ
  socket.on('send friend request', (data) => {
    const target = data.target.trim(); 
    const sender = data.owner;

    if (target.toLowerCase() === sender.toLowerCase()) {
      socket.emit('system alert', `❌ Нельзя добавить самого себя!`);
      return;
    }

    // Ищем пользователя (нечувствительно к регистру букв)
    db.get("SELECT username FROM users WHERE username LIKE ? OR id = ?", [target, target], (err, row) => {
      if (row) {
        // Проверяем, не в друзьях ли они уже
        db.get("SELECT * FROM contacts WHERE owner = ? AND contact = ?", [sender, row.username], (err, contactRow) => {
          if (contactRow) {
            socket.emit('system alert', `❌ Пользователь "${row.username}" уже есть в ваших контактах!`);
          } else {
            // Проверяем, не отправлена ли заявка ранее
            db.get("SELECT * FROM friend_requests WHERE sender = ? AND receiver = ?", [sender, row.username], (err, reqRow) => {
              if (reqRow) {
                socket.emit('system alert', `⏳ Вы уже отправляли заявку пользователю "${row.username}". Ожидайте ответа.`);
              } else {
                // Отправляем заявку
                db.run("INSERT INTO friend_requests (sender, receiver) VALUES (?, ?)", [sender, row.username], () => {
                  socket.emit('system alert', `✅ Заявка отправлена пользователю "${row.username}"!`);
                  io.emit('check requests'); // Говорим всем клиентам проверить заявки
                });
              }
            });
          }
        });
      } else {
        socket.emit('system alert', `❌ Пользователь "${target}" не найден в базе! Возможно, вы ошиблись именем.`);
      }
    });
  });

  socket.on('get my requests', (myUsername) => sendMyRequests(myUsername, socket));
  
  socket.on('accept request', (data) => { 
    db.run("DELETE FROM friend_requests WHERE sender = ? AND receiver = ?", [data.sender, data.receiver], () => { 
      db.run("INSERT OR IGNORE INTO contacts (owner, contact) VALUES (?, ?)", [data.receiver, data.sender]); 
      db.run("INSERT OR IGNORE INTO contacts (owner, contact) VALUES (?, ?)", [data.sender, data.receiver], () => { 
        io.emit('check contacts'); 
        sendMyRequests(data.receiver, socket); 
      }); 
    }); 
  });
  
  socket.on('reject request', (data) => { 
    db.run("DELETE FROM friend_requests WHERE sender = ? AND receiver = ?", [data.sender, data.receiver], () => {
      sendMyRequests(data.receiver, socket); 
    }); 
  });

  socket.on('get my contacts', (myUsername) => sendMyContacts(myUsername, socket));
  socket.on('request groups update', (username) => sendMyGroups(username, socket));

  socket.on('join room', (roomName) => {
    Array.from(socket.rooms).forEach(r => { if(r !== socket.id) socket.leave(r); }); socket.join(roomName);
    db.all("SELECT id, room, senderName, text, imageUrl, audioUrl, videoUrl, time, replyToSender, replyToText FROM messages WHERE room = ?", [roomName], (err, rows) => {
      if (!err && rows) socket.emit('chat history', rows);
    });
  });

  socket.on('chat message', (data) => {
    const timeString = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    db.run("INSERT INTO messages (room, senderName, text, imageUrl, audioUrl, videoUrl, time, replyToSender, replyToText) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", 
    [data.room, data.username, data.text, data.imageUrl || null, data.audioUrl || null, data.videoUrl || null, timeString, data.replyToSender || null, data.replyToText || null], function(err) {
      if (!err) { data.time = timeString; data.id = this.lastID; data.senderName = data.username; io.to(data.room).emit('chat message', data); }
    });
  });

  socket.on('typing', (data) => { socket.to(data.room).emit('typing', data.username); });
  socket.on('stop typing', (room) => { socket.to(room).emit('stop typing'); });
  socket.on('delete message', (data) => { db.run("DELETE FROM messages WHERE id = ? AND room = ?", [data.id, data.room], () => { io.to(data.room).emit('message deleted', data.id); }); });
  socket.on('edit message', (data) => { db.run("UPDATE messages SET text = ? WHERE id = ? AND room = ?", [data.newText, data.id, data.room], () => { io.to(data.room).emit('message edited', { id: data.id, newText: data.newText }); }); });

  socket.on('call-user', (data) => { socket.to(data.room).emit('call-made', { offer: data.offer, callerName: data.callerName, callType: data.callType }); });
  socket.on('make-answer', (data) => { socket.to(data.room).emit('answer-made', { answer: data.answer }); });
  socket.on('ice-candidate', (data) => { socket.to(data.room).emit('ice-candidate-received', data.candidate); });
  socket.on('end-call', (roomName) => { socket.to(roomName).emit('call-ended'); });

}); 

// Для Render:
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => { console.log('Сервер запущен на порту ' + PORT); });
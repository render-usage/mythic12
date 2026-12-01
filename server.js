const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' },
});

const NEXUSX_ROOT = __dirname;
const PUBLIC_DIR = path.join(NEXUSX_ROOT, 'public');
const NID_UPLOAD_DIR = path.join(NEXUSX_ROOT, 'uploads', 'nid');
const FACE_UPLOAD_DIR = path.join(NEXUSX_ROOT, 'uploads', 'faces');

fs.mkdirSync(PUBLIC_DIR, { recursive: true });
fs.mkdirSync(NID_UPLOAD_DIR, { recursive: true });
fs.mkdirSync(FACE_UPLOAD_DIR, { recursive: true });

app.use(express.json());
app.use(express.static(PUBLIC_DIR));

const OTP_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_OTP_ATTEMPTS = 5;

const otpStore = new Map();
const verifiedPhones = new Set();
const users = [];
const groups = new Map();

groups.set('nexusx-general', {
  id: 'nexusx-general',
  name: 'NexusX Verified Lounge',
  members: new Set(),
  messages: [],
});

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    if (file.fieldname === 'faceScan') {
      cb(null, FACE_UPLOAD_DIR);
    } else {
      cb(null, NID_UPLOAD_DIR);
    }
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || '.jpg') || '.jpg';
    const unique = `nexusx-${file.fieldname}-${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`;
    cb(null, unique);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 },
});

// 1. Send OTP with 5-minute expiry
app.post('/api/send-otp', (req, res) => {
  const phone = (req.body.phone || '').trim();
  if (!phone || phone.length < 6) {
    return res.status(400).json({ error: 'Enter a valid phone number.' });
  }

  const duplicatePhone = users.find((u) => u.phone === phone && u.kycStatus !== 'rejected');
  if (duplicatePhone) {
    return res.status(409).json({ error: 'An account already exists with this phone number.' });
  }

  const code = Math.floor(100000 + Math.random() * 900000).toString();
  const expiresAt = Date.now() + OTP_TTL_MS;

  verifiedPhones.delete(phone);
  otpStore.set(phone, {
    code,
    expiresAt,
    attempts: 0,
  });

  res.json({
    message: 'OTP sent. Valid for 5 minutes.',
    expiresInSeconds: OTP_TTL_MS / 1000,
    demoOtp: code,
  });
});

// 2. Verify OTP with expiry & attempt limit
app.post('/api/verify-otp', (req, res) => {
  const phone = (req.body.phone || '').trim();
  const otp = (req.body.otp || '').trim();
  const record = otpStore.get(phone);

  if (!record) {
    return res.status(400).json({ error: 'No OTP found. Request a new code.' });
  }

  if (Date.now() > record.expiresAt) {
    otpStore.delete(phone);
    return res.status(400).json({ error: 'OTP expired. Request a new code.' });
  }

  if (record.attempts >= MAX_OTP_ATTEMPTS) {
    otpStore.delete(phone);
    return res.status(429).json({ error: 'Too many invalid attempts. Request a new OTP.' });
  }

  if (record.code !== otp) {
    record.attempts += 1;
    const left = MAX_OTP_ATTEMPTS - record.attempts;
    return res.status(400).json({ error: `Invalid OTP. ${left} attempt(s) left.` });
  }

  otpStore.delete(phone);
  verifiedPhones.add(phone);
  res.json({ message: 'Phone number verified.' });
});

// 3. Submit KYC (NID Front + NID Back + Live Face Scan)
app.post(
  '/api/register-kyc',
  upload.fields([
    { name: 'nidFront', maxCount: 1 },
    { name: 'nidBack', maxCount: 1 },
    { name: 'faceScan', maxCount: 1 },
  ]),
  (req, res) => {
    const phone = (req.body.phone || '').trim();
    const nidNumber = (req.body.nidNumber || '').trim();
    const livenessPassed = req.body.livenessPassed === 'true' || req.body.livenessPassed === true;

    if (!verifiedPhones.has(phone)) {
      return res.status(400).json({ error: 'Verify your phone number with OTP first.' });
    }

    if (!nidNumber) {
      return res.status(400).json({ error: 'Enter your NID number.' });
    }

    if (!livenessPassed) {
      return res.status(400).json({ error: 'Complete the live face liveness check.' });
    }

    const nidFront = req.files?.nidFront?.[0];
    const nidBack = req.files?.nidBack?.[0];
    const faceScan = req.files?.faceScan?.[0];

    if (!nidFront || !nidBack || !faceScan) {
      return res.status(400).json({
        error: 'NID front, NID back, and live face scan are all required.',
      });
    }

    const duplicate = users.find(
      (u) => (u.phone === phone || u.nidNumber === nidNumber) && u.kycStatus !== 'rejected'
    );
    if (duplicate) {
      return res.status(409).json({
        error: 'An account or application already exists with this phone number or NID.',
      });
    }

    const user = {
      id: `nx_u_${Date.now()}`,
      phone,
      nidNumber,
      nidFront: nidFront.filename,
      nidBack: nidBack.filename,
      faceScan: faceScan.filename,
      livenessPassed: true,
      kycStatus: 'pending_review',
    };

    users.push(user);
    verifiedPhones.delete(phone);

    res.status(201).json({
      message: 'KYC submitted successfully. Pending verification.',
      user: {
        id: user.id,
        phone: user.phone,
        kycStatus: user.kycStatus,
      },
    });
  }
);

// 4. Check User Status
app.get('/api/user-status', (req, res) => {
  const phone = (req.query.phone || '').trim();
  const user = users.find((u) => u.phone === phone);
  if (!user) {
    return res.status(404).json({ error: 'Account not found.' });
  }
  res.json({
    id: user.id,
    phone: user.phone,
    kycStatus: user.kycStatus,
  });
});

// 5. Verify KYC (Admin / Test Mode)
app.post('/api/admin/verify-kyc', (req, res) => {
  const { userId, status } = req.body;
  const user = users.find((u) => u.id === userId);
  if (!user) {
    return res.status(404).json({ error: 'User not found.' });
  }
  if (!['verified', 'rejected'].includes(status)) {
    return res.status(400).json({ error: 'Status must be verified or rejected.' });
  }

  user.kycStatus = status;
  res.json({
    message: `KYC status updated to '${status}'.`,
    user: { id: user.id, phone: user.phone, kycStatus: user.kycStatus },
  });
});

// 6. List Groups (Verified Users Only)
app.get('/api/groups', (req, res) => {
  const phone = (req.query.phone || '').trim();
  const user = users.find((u) => u.phone === phone && u.kycStatus === 'verified');
  if (!user) {
    return res.status(403).json({ error: 'KYC verification is required to view groups.' });
  }

  const list = Array.from(groups.values()).map((g) => ({
    id: g.id,
    name: g.name,
    memberCount: g.members.size,
  }));
  res.json({ groups: list });
});

// 7. Create Group (Verified Users Only)
app.post('/api/groups', (req, res) => {
  const phone = (req.body.phone || '').trim();
  const name = (req.body.name || '').trim();
  const user = users.find((u) => u.phone === phone && u.kycStatus === 'verified');

  if (!user) {
    return res.status(403).json({ error: 'KYC verification is required to create a group.' });
  }
  if (!name) {
    return res.status(400).json({ error: 'Enter a group name.' });
  }

  const groupId = `nx_grp_${Date.now()}`;
  const group = {
    id: groupId,
    name,
    members: new Set([user.id]),
    messages: [],
  };
  groups.set(groupId, group);

  res.status(201).json({
    message: 'Group created.',
    group: { id: group.id, name: group.name, memberCount: group.members.size },
  });
});

// 8. Real-Time Group Chat (Socket.io)
io.on('connection', (socket) => {
  socket.on('join_group', ({ phone, groupId }) => {
    const cleanPhone = (phone || '').trim();
    const user = users.find((u) => u.phone === cleanPhone && u.kycStatus === 'verified');
    const group = groups.get(groupId);

    if (!user) {
      socket.emit('chat_error', 'Your account is not KYC verified yet.');
      return;
    }
    if (!group) {
      socket.emit('chat_error', 'Group not found.');
      return;
    }

    socket.join(groupId);
    group.members.add(user.id);
    socket.data.user = user;
    socket.data.groupId = groupId;

    socket.emit('group_history', {
      groupId: group.id,
      groupName: group.name,
      messages: group.messages,
    });

    socket.to(groupId).emit('system_message', {
      text: `${user.phone} joined the group.`,
      time: new Date().toLocaleTimeString(),
    });
  });

  socket.on('send_group_message', ({ text }) => {
    const user = socket.data.user;
    const groupId = socket.data.groupId;
    const cleanText = (text || '').trim();

    if (!user || user.kycStatus !== 'verified' || !groupId || !cleanText) {
      return;
    }

    const group = groups.get(groupId);
    if (!group) return;

    const msg = {
      id: `nx_m_${Date.now()}`,
      senderPhone: user.phone,
      text: cleanText,
      time: new Date().toLocaleTimeString(),
    };

    group.messages.push(msg);
    io.to(groupId).emit('receive_group_message', msg);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`nexusX server running on port ${PORT}`);
});

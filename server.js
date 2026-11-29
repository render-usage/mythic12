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

// প্রয়োজনীয় ফোল্ডার না থাকলে তৈরি করে নেওয়া
fs.mkdirSync(PUBLIC_DIR, { recursive: true });
fs.mkdirSync(NID_UPLOAD_DIR, { recursive: true });
fs.mkdirSync(FACE_UPLOAD_DIR, { recursive: true });

app.use(express.json());
app.use(express.static(PUBLIC_DIR));

// মেমোরি স্টোরেজ (বাস্তব প্রোডাকশনে ডেটাবেস ব্যবহার করবেন)
const otpStore = new Map(); // phone -> { code, verified }
const users = []; // { id, phone, nidNumber, nidFront, nidBack, faceScan, livenessPassed, kycStatus }
const groups = new Map(); // groupId -> { id, name, members: Set, messages: [] }

// NexusX-এর প্রাথমিক গ্রুপ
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
  limits: { fileSize: 5 * 1024 * 1024 }, // সর্বোচ্চ 5MB
});

// ১. মোবাইল নম্বরে OTP পাঠানো
app.post('/api/send-otp', (req, res) => {
  const phone = (req.body.phone || '').trim();
  if (!phone || phone.length < 6) {
    return res.status(400).json({ error: 'সঠিক মোবাইল নম্বর দিন।' });
  }

  const duplicatePhone = users.find((u) => u.phone === phone && u.kycStatus !== 'rejected');
  if (duplicatePhone) {
    return res.status(409).json({ error: 'এই মোবাইল নম্বর দিয়ে NexusX-এ ইতিমধ্যে অ্যাকাউন্ট রয়েছে।' });
  }

  const code = Math.floor(100000 + Math.random() * 900000).toString();
  otpStore.set(phone, { code, verified: false });

  res.json({
    message: 'OTP পাঠানো হয়েছে।',
    demoOtp: code, // শুধু টেস্টের জন্য; লাইভ অ্যাপে এটি রেসপন্সে দেবেন না
  });
});

// ২. OTP যাচাই করা
app.post('/api/verify-otp', (req, res) => {
  const phone = (req.body.phone || '').trim();
  const otp = (req.body.otp || '').trim();
  const record = otpStore.get(phone);

  if (!record || record.code !== otp) {
    return res.status(400).json({ error: 'OTP সঠিক নয়।' });
  }

  record.verified = true;
  res.json({ message: 'মোবাইল নম্বর ভেরিফাই হয়েছে।' });
});

// ৩. NID (২ পাশ) + লাইভ ফেস স্ক্যান সহ রেজিস্ট্রেশন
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

    const otpInfo = otpStore.get(phone);
    if (!otpInfo || !otpInfo.verified) {
      return res.status(400).json({ error: 'আগে মোবাইল নম্বরের OTP ভেরিফাই করুন।' });
    }

    if (!nidNumber) {
      return res.status(400).json({ error: 'NID নম্বর দিন।' });
    }

    if (!livenessPassed) {
      return res.status(400).json({ error: 'লাইভ ফেস স্ক্যান নিশ্চিত করুন।' });
    }

    const nidFront = req.files?.nidFront?.[0];
    const nidBack = req.files?.nidBack?.[0];
    const faceScan = req.files?.faceScan?.[0];

    if (!nidFront || !nidBack || !faceScan) {
      return res.status(400).json({
        error: 'NID-এর সামনের অংশ, পেছনের অংশ এবং লাইভ ফেস স্ক্যান—সবগুলোই প্রয়োজন।',
      });
    }

    // একই ফোন বা NID দিয়ে একাধিক অ্যাকাউন্ট ঠেকানো
    const duplicate = users.find(
      (u) => (u.phone === phone || u.nidNumber === nidNumber) && u.kycStatus !== 'rejected'
    );
    if (duplicate) {
      return res.status(409).json({
        error: 'এই মোবাইল নম্বর বা NID দিয়ে ইতিমধ্যে আবেদন/অ্যাকাউন্ট রয়েছে। ডুপ্লিকেট অ্যাকাউন্ট অনুমোদিত নয়।',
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
    res.status(201).json({
      message: 'NexusX KYC জমা হয়েছে। অনুমোদনের অপেক্ষায় আছে।',
      user: {
        id: user.id,
        phone: user.phone,
        kycStatus: user.kycStatus,
      },
    });
  }
);

// ৪. ইউজার স্ট্যাটাস দেখা
app.get('/api/user-status', (req, res) => {
  const phone = (req.query.phone || '').trim();
  const user = users.find((u) => u.phone === phone);
  if (!user) {
    return res.status(404).json({ error: 'অ্যাকাউন্ট পাওয়া যায়নি।' });
  }
  res.json({
    id: user.id,
    phone: user.phone,
    kycStatus: user.kycStatus,
  });
});

// ৫. KYC ভেরিফাই করা (টেস্ট/অ্যাডমিন)
app.post('/api/admin/verify-kyc', (req, res) => {
  const { userId, status } = req.body;
  const user = users.find((u) => u.id === userId);
  if (!user) {
    return res.status(404).json({ error: 'ইউজার পাওয়া যায়নি।' });
  }
  if (!['verified', 'rejected'].includes(status)) {
    return res.status(400).json({ error: 'স্ট্যাটাস verified বা rejected হতে হবে।' });
  }

  user.kycStatus = status;
  res.json({
    message: `KYC স্ট্যাটাস '${status}' হয়েছে।`,
    user: { id: user.id, phone: user.phone, kycStatus: user.kycStatus },
  });
});

// ৬. গ্রুপ তালিকা (শুধু verified ইউজারের জন্য)
app.get('/api/groups', (req, res) => {
  const phone = (req.query.phone || '').trim();
  const user = users.find((u) => u.phone === phone && u.kycStatus === 'verified');
  if (!user) {
    return res.status(403).json({ error: 'গ্রুপ দেখতে KYC ভেরিফায়েড হতে হবে।' });
  }

  const list = Array.from(groups.values()).map((g) => ({
    id: g.id,
    name: g.name,
    memberCount: g.members.size,
  }));
  res.json({ groups: list });
});

// ৭. নতুন গ্রুপ তৈরি (শুধু verified ইউজারের জন্য)
app.post('/api/groups', (req, res) => {
  const phone = (req.body.phone || '').trim();
  const name = (req.body.name || '').trim();
  const user = users.find((u) => u.phone === phone && u.kycStatus === 'verified');

  if (!user) {
    return res.status(403).json({ error: 'গ্রুপ তৈরি করতে KYC ভেরিফায়েড হতে হবে।' });
  }
  if (!name) {
    return res.status(400).json({ error: 'গ্রুপের নাম দিন।' });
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
    message: 'নতুন গ্রুপ তৈরি হয়েছে।',
    group: { id: group.id, name: group.name, memberCount: group.members.size },
  });
});

// ৮. রিয়েল-টাইম গ্রুপ চ্যাট (Socket.io)
io.on('connection', (socket) => {
  socket.on('join_group', ({ phone, groupId }) => {
    const cleanPhone = (phone || '').trim();
    const user = users.find((u) => u.phone === cleanPhone && u.kycStatus === 'verified');
    const group = groups.get(groupId);

    if (!user) {
      socket.emit('chat_error', 'আপনার অ্যাকাউন্ট এখনও KYC ভেরিফায়েড নয়।');
      return;
    }
    if (!group) {
      socket.emit('chat_error', 'গ্রুপটি পাওয়া যায়নি।');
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
      text: `${user.phone} গ্রুপে যুক্ত হয়েছেন।`,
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
  console.log(`nexusX সার্ভার চলছে পোর্ট ${PORT}-এ`);
});
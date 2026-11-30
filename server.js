const OTP_TTL_MS = 5 * 60 * 1000; // ৫ মিনিট (300,000 ms)
const MAX_OTP_ATTEMPTS = 5;

// ১. মোবাইল নম্বরে OTP পাঠানো (৫ মিনিট মেয়াদসহ)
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

  otpStore.set(phone, {
    code,
    expiresAt,
    attempts: 0,
    verified: false,
  });

  res.json({
    message: 'OTP sent. Valid for 5 minutes.',
    expiresInSeconds: OTP_TTL_MS / 1000,
    demoOtp: code, // For testing only; remove in production
  });
});

// ২. OTP যাচাই করা (মেয়াদ ও চেষ্টা চেকসহ)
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

  record.verified = true;
  otpStore.delete(phone); // একবার সফল হলে পুরনো কোড বাতিল
  res.json({ message: 'Phone number verified.' });
});

// routes/auth.js — Registration, Login, Logout (single-device)

'use strict';

const router  = require('express').Router();
const bcrypt  = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const { query, transaction } = require('../utils/db');
const { generateToken, authenticate } = require('../middleware/auth');

// ── POST /auth/register ──────────────────────────────────────
router.post('/register', async (req, res, next) => {
  try {
    const { email, password, name, phone } = req.body;
    if (!email || !password) return res.status(400).json({ error: 'Email and password required' });
    if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });

    const existing = await query('SELECT id FROM users WHERE email=$1', [email.toLowerCase().trim()]);
    if (existing.rows.length) return res.status(409).json({ error: 'Email already registered' });

    const hash = await bcrypt.hash(password, 12);
    const user = await query(
      `INSERT INTO users (email, password_hash, name, phone, provider)
       VALUES ($1,$2,$3,$4,'email') RETURNING id, email, name`,
      [email.toLowerCase().trim(), hash, name, phone]
    );

    // Auto-create free subscription
    await query(
      `INSERT INTO subscriptions (user_id, plan, status) VALUES ($1,'free','active')`,
      [user.rows[0].id]
    );

    res.status(201).json({ success: true, message: 'Account created. Please log in.' });
  } catch (err) { next(err); }
});

// ── POST /auth/login ─────────────────────────────────────────
router.post('/login', async (req, res, next) => {
  try {
    const { email, password, device_id, device_name } = req.body;
    if (!email || !password) return res.status(400).json({ error: 'Email and password required' });

    const userQ = await query(
      'SELECT id, email, name, password_hash, is_active FROM users WHERE email=$1',
      [email.toLowerCase().trim()]
    );
    if (!userQ.rows.length) return res.status(401).json({ error: 'Invalid email or password' });

    const user = userQ.rows[0];
    if (!user.is_active) return res.status(403).json({ error: 'Account deactivated' });

    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) return res.status(401).json({ error: 'Invalid email or password' });

    // Create new session (this deactivates all other sessions — single device)
    const token = await createSession(user.id, device_id, device_name, req.ip, req.headers['user-agent']);

    // Get companies
    const companies = await query(
      'SELECT id, name, gstin FROM companies WHERE user_id=$1 ORDER BY created_at',
      [user.id]
    );

    res.json({
      token,
      user: { id: user.id, email: user.email, name: user.name },
      companies: companies.rows,
    });
  } catch (err) { next(err); }
});

// ── POST /auth/oauth ─────────────────────────────────────────
// Called after OAuth verification on the frontend
router.post('/oauth', async (req, res, next) => {
  try {
    const { provider, provider_id, email, name, photo_url, device_id, device_name } = req.body;
    if (!provider || !email) return res.status(400).json({ error: 'provider and email required' });

    let user = await query(
      'SELECT id, email, name FROM users WHERE email=$1',
      [email.toLowerCase().trim()]
    );

    if (!user.rows.length) {
      // Create new user
      user = await query(
        `INSERT INTO users (email, name, photo_url, provider, provider_id)
         VALUES ($1,$2,$3,$4,$5) RETURNING id, email, name`,
        [email.toLowerCase().trim(), name, photo_url, provider, provider_id]
      );
      await query('INSERT INTO subscriptions (user_id, plan, status) VALUES ($1,\'free\',\'active\')', [user.rows[0].id]);
    }

    const token = await createSession(user.rows[0].id, device_id, device_name, req.ip, req.headers['user-agent']);

    const companies = await query(
      'SELECT id, name, gstin FROM companies WHERE user_id=$1 ORDER BY created_at',
      [user.rows[0].id]
    );

    res.json({
      token,
      user: { id: user.rows[0].id, email: user.rows[0].email, name: user.rows[0].name },
      companies: companies.rows,
    });
  } catch (err) { next(err); }
});

// ── POST /auth/logout ────────────────────────────────────────
router.post('/logout', authenticate, async (req, res, next) => {
  try {
    await query('UPDATE sessions SET is_active=FALSE WHERE token=$1', [req.token]);
    res.json({ success: true });
  } catch (err) { next(err); }
});

// ── GET /auth/me ─────────────────────────────────────────────
router.get('/me', authenticate, async (req, res, next) => {
  try {
    const user = await query('SELECT id, email, name, phone, photo_url, provider, created_at FROM users WHERE id=$1', [req.user.id]);
    const sub  = await query('SELECT plan, expires_at, status FROM subscriptions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1', [req.user.id]);
    res.json({ user: user.rows[0], subscription: sub.rows[0] });
  } catch (err) { next(err); }
});

// ── GET /auth/session/check ──────────────────────────────────
// Frontend polls this every 8 seconds to detect kick-out
router.get('/session/check', authenticate, (req, res) => {
  res.json({ valid: true, user_id: req.user.id });
});

// ── POST /auth/change-password ───────────────────────────────
router.post('/change-password', authenticate, async (req, res, next) => {
  try {
    const { current_password, new_password } = req.body;
    if (!current_password || !new_password) return res.status(400).json({ error: 'Both passwords required' });
    if (new_password.length < 6) return res.status(400).json({ error: 'New password too short' });

    const user = await query('SELECT password_hash FROM users WHERE id=$1', [req.user.id]);
    const valid = await bcrypt.compare(current_password, user.rows[0].password_hash);
    if (!valid) return res.status(401).json({ error: 'Current password incorrect' });

    const hash = await bcrypt.hash(new_password, 12);
    await query('UPDATE users SET password_hash=$1 WHERE id=$2', [hash, req.user.id]);

    // Invalidate all other sessions (security)
    await query('UPDATE sessions SET is_active=FALSE WHERE user_id=$1 AND token!=$2', [req.user.id, req.token]);

    res.json({ success: true, message: 'Password changed. Other devices logged out.' });
  } catch (err) { next(err); }
});

// ── Helper: create session (single-device) ───────────────────
async function createSession(userId, deviceId, deviceName, ip, ua) {
  // Deactivate ALL previous sessions for this user (single device enforcement)
  await query('UPDATE sessions SET is_active=FALSE WHERE user_id=$1', [userId]);

  // Generate token
  const sessionId = uuidv4();
  const token = generateToken(userId, sessionId);

  const expires = new Date();
  expires.setDate(expires.getDate() + 30); // 30 days

  await query(`
    INSERT INTO sessions (id, user_id, token, device_id, device_name, ip_address, is_active, expires_at)
    VALUES ($1,$2,$3,$4,$5,$6,TRUE,$7)
  `, [sessionId, userId, token, deviceId || null, deviceName || 'Unknown Device', ip, expires]);

  return token;
}

module.exports = router;

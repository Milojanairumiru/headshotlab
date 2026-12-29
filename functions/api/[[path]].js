import { createClient } from '@libsql/client/web';

const CLIENT_COOKIE = 'hl_session';
const ADMIN_COOKIE = 'hl_admin';
const CLIENT_SESSION_TTL = 7 * 24 * 60 * 60 * 1000;
const ADMIN_SESSION_TTL = 8 * 60 * 60 * 1000;
const PBKDF2_ITERATIONS = 100000;

let schemaInitialized = false;

function getDb(env) {
  let url = (env.TURSO_DATABASE_URL || '').trim();
  const authToken = (env.TURSO_AUTH_TOKEN || '').trim() || undefined;

  if (!url) {
    throw new Error(
      'Database not configured. Add TURSO_DATABASE_URL and TURSO_AUTH_TOKEN in Cloudflare Pages → Settings → Environment variables.'
    );
  }
  if (!url.startsWith('http://') && !url.startsWith('https://') && !url.startsWith('libsql://')) {
    url = 'https://' + url;
  }

  return createClient({ url, authToken });
}

function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function bytesToHex(bytes) {
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

function base64Url(bytes) {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

async function sha256Hex(text) {
  const data = new TextEncoder().encode(String(text));
  const digest = await crypto.subtle.digest('SHA-256', data);
  return bytesToHex(new Uint8Array(digest));
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const derived = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    keyMaterial,
    256
  );
  return ['pbkdf2', PBKDF2_ITERATIONS, bytesToBase64(salt), bytesToBase64(new Uint8Array(derived))].join('$');
}

async function verifyPassword(password, storedHash) {
  if (!password || !storedHash) return false;

  if (storedHash.startsWith('pbkdf2$')) {
    const parts = storedHash.split('$');
    if (parts.length !== 4) return false;
    const iterations = parseInt(parts[1], 10);
    const salt = base64ToBytes(parts[2]);
    const expected = base64ToBytes(parts[3]);
    const keyMaterial = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(password),
      'PBKDF2',
      false,
      ['deriveBits']
    );
    const derived = new Uint8Array(
      await crypto.subtle.deriveBits(
        { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
        keyMaterial,
        expected.length * 8
      )
    );
    return timingSafeEqual(derived, expected);
  }

  // Compatibility with existing scrypt$ hashes created on Node/Netlify (requires nodejs_compat flag)
  if (storedHash.startsWith('scrypt$')) {
    try {
      const nodeCrypto = await import('node:crypto');
      const parts = storedHash.split('$');
      if (parts.length !== 6) return false;
      const salt = base64ToBytes(parts[4]);
      const expected = base64ToBytes(parts[5]);
      const derived = nodeCrypto.scryptSync(password, salt, expected.length, {
        N: parseInt(parts[1], 10),
        r: parseInt(parts[2], 10),
        p: parseInt(parts[3], 10),
        maxmem: 64 * 1024 * 1024
      });
      return timingSafeEqual(new Uint8Array(derived), expected);
    } catch (err) {
      console.warn('scrypt verification unavailable:', err.message);
      return false;
    }
  }

  // Legacy SHA-256 fallback
  const legacy = await sha256Hex(password);
  return legacy.toLowerCase() === storedHash.toLowerCase();
}

async function ensureSchema(db) {
  if (schemaInitialized) return;
  await db.execute(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT DEFAULT 'client',
      type TEXT DEFAULT 'individual',
      company_name TEXT DEFAULT '',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await db.execute(`
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      package TEXT NOT NULL,
      order_date TEXT NOT NULL,
      eta TEXT DEFAULT 'In ~48 hours',
      status_text TEXT DEFAULT 'In Production (AI & Master Retouching)',
      status_class TEXT DEFAULT 'in-progress',
      current_step INTEGER DEFAULT 3,
      total_members INTEGER DEFAULT 1,
      completed_count INTEGER DEFAULT 0,
      in_progress_count INTEGER DEFAULT 1,
      waiting_count INTEGER DEFAULT 0,
      invite_url TEXT DEFAULT '',
      backdrop TEXT DEFAULT 'Editorial Studio Gray',
      wardrobe TEXT DEFAULT 'Tailored Suit',
      notes TEXT DEFAULT '',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await db.execute(`
    CREATE TABLE IF NOT EXISTS order_steps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id TEXT NOT NULL,
      step_index INTEGER NOT NULL,
      title TEXT NOT NULL,
      desc TEXT NOT NULL,
      completed INTEGER DEFAULT 0,
      active INTEGER DEFAULT 0
    );
  `);
  await db.execute(`
    CREATE TABLE IF NOT EXISTS order_photos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id TEXT NOT NULL,
      title TEXT NOT NULL,
      tag TEXT NOT NULL,
      url TEXT NOT NULL,
      ready INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await db.execute(`
    CREATE TABLE IF NOT EXISTS roster_members (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id TEXT NOT NULL,
      name TEXT NOT NULL,
      role TEXT NOT NULL,
      email TEXT NOT NULL,
      status TEXT DEFAULT 'In Lab',
      status_class TEXT DEFAULT 'in-lab',
      photo_url TEXT DEFAULT 'hero_person_nobg.png',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await db.execute(`
    CREATE TABLE IF NOT EXISTS contacts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      package_interest TEXT DEFAULT '',
      message TEXT NOT NULL,
      status TEXT DEFAULT 'new',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await db.execute(`
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      user_id INTEGER,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
  `);
  schemaInitialized = true;
}

function jsonResponse(status, body, extraHeaders = {}) {
  const headers = new Headers({
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    ...extraHeaders
  });
  return new Response(JSON.stringify(body), { status, headers });
}

function buildCookie(name, value, maxAgeSeconds, request) {
  const url = new URL(request.url);
  const isLocal = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  const secure = isLocal ? '' : '; Secure';
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`;
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  cookieHeader.split(';').forEach(pair => {
    const idx = pair.indexOf('=');
    if (idx < 0) return;
    const key = pair.slice(0, idx).trim();
    const value = pair.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(value);
  });
  return out;
}

async function createSession(db, kind, userId, ttlMs) {
  const token = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const tokenHash = await sha256Hex(token);
  const now = Date.now();
  const expires = now + ttlMs;
  await db.execute({
    sql: 'INSERT INTO sessions (token_hash, kind, user_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
    args: [tokenHash, kind, userId || null, now, expires]
  });
  return token;
}

async function getSession(db, request, kind) {
  const cookies = parseCookies(request.headers.get('cookie'));
  const token = cookies[kind === 'admin' ? ADMIN_COOKIE : CLIENT_COOKIE];
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  const res = await db.execute({
    sql: 'SELECT * FROM sessions WHERE token_hash = ? AND expires_at > ?',
    args: [tokenHash, Date.now()]
  });
  if (!res.rows || res.rows.length === 0) return null;
  const session = res.rows[0];
  if (session.kind !== kind) return null;
  return session;
}

async function loadOrderWithDetails(db, userId) {
  const orderRes = await db.execute({
    sql: 'SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC LIMIT 1',
    args: [userId]
  });
  if (!orderRes.rows || orderRes.rows.length === 0) return null;
  const order = { ...orderRes.rows[0] };
  const steps = await db.execute({ sql: 'SELECT * FROM order_steps WHERE order_id = ? ORDER BY step_index ASC', args: [order.id] });
  order.steps = steps.rows;
  const photos = await db.execute({ sql: 'SELECT * FROM order_photos WHERE order_id = ?', args: [order.id] });
  order.photos = photos.rows;
  const roster = await db.execute({ sql: 'SELECT * FROM roster_members WHERE order_id = ?', args: [order.id] });
  order.roster = roster.rows;
  return order;
}

function stripPassword(user) {
  const copy = { ...user };
  delete copy.password_hash;
  return copy;
}

export async function onRequest(context) {
  const { request, env } = context;
  const method = request.method.toUpperCase();

  if (method === 'OPTIONS') {
    return jsonResponse(204, {});
  }

  const url = new URL(request.url);
  let pathname = url.pathname;
  if (pathname.length > 1 && pathname.endsWith('/')) {
    pathname = pathname.slice(0, -1);
  }

  const ADMIN_PASSCODE = env.ADMIN_PASSCODE || env.HL_ADMIN_PASSCODE || 'admin123';

  let db;
  try {
    db = getDb(env);
    await ensureSchema(db);
  } catch (err) {
    console.error('Database initialization error:', err);
    return jsonResponse(500, { success: false, error: err.message || 'Database connection failed' });
  }

  let body = {};
  if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
    try {
      const raw = await request.text();
      if (raw) body = JSON.parse(raw);
    } catch (e) {
      body = {};
    }
  }

  try {
    // 0. HEALTH CHECK
    if (method === 'GET' && pathname === '/api/health') {
      await db.execute('SELECT 1');
      return jsonResponse(200, { success: true, runtime: 'cloudflare-pages', database: 'connected' });
    }

    // 1. AUTH ME
    if (method === 'GET' && pathname === '/api/auth/me') {
      const session = await getSession(db, request, 'client');
      if (!session || !session.user_id) {
        return jsonResponse(401, { success: false, error: 'Not authenticated' });
      }
      const userRes = await db.execute({
        sql: 'SELECT id, name, email, role, type, company_name, created_at FROM users WHERE id = ?',
        args: [session.user_id]
      });
      if (!userRes.rows || userRes.rows.length === 0) {
        return jsonResponse(401, { success: false, error: 'User not found' });
      }
      const user = userRes.rows[0];
      const order = await loadOrderWithDetails(db, user.id);
      return jsonResponse(200, { success: true, user, order });
    }

    // 2. REGISTER
    if (method === 'POST' && pathname === '/api/auth/register') {
      const { name, email, password, type = 'individual', companyName = '', orderDetails } = body;
      const cleanEmail = String(email || '').trim().toLowerCase();
      if (!cleanEmail) return jsonResponse(400, { success: false, error: 'Email is required' });
      if (!password || String(password).length < 8) {
        return jsonResponse(400, { success: false, error: 'Password must be at least 8 characters.' });
      }

      const existing = await db.execute({ sql: 'SELECT * FROM users WHERE email = ?', args: [cleanEmail] });
      let userId;
      let user;

      if (existing.rows && existing.rows.length > 0) {
        user = existing.rows[0];
        const ok = await verifyPassword(password, user.password_hash);
        if (!ok) {
          return jsonResponse(409, {
            success: false,
            error: 'An account with this email already exists. Please sign in or use the matching password.'
          });
        }
        userId = user.id;
      } else {
        const passwordHash = await hashPassword(password);
        const role = type === 'team' ? 'team_lead' : 'client';
        const res = await db.execute({
          sql: 'INSERT INTO users (name, email, password_hash, role, type, company_name) VALUES (?, ?, ?, ?, ?, ?)',
          args: [name || cleanEmail.split('@')[0], cleanEmail, passwordHash, role, type, companyName]
        });
        userId = Number(res.lastInsertRowid);
        const fetchUser = await db.execute({
          sql: 'SELECT id, name, email, role, type, company_name, created_at FROM users WHERE id = ?',
          args: [userId]
        });
        user = fetchUser.rows[0] || {
          id: userId,
          name: name || cleanEmail.split('@')[0],
          email: cleanEmail,
          role,
          type,
          company_name: companyName
        };
      }

      let order = null;
      if (orderDetails) {
        const isTeam = type === 'team' || orderDetails.tier === 'team' || orderDetails.tier === 'custom';
        const orderId = 'HL-' + (isTeam ? 'TEAM' : 'IND') + '-' + Math.floor(1000 + Math.random() * 9000);

        await db.execute({
          sql: `INSERT INTO orders (id, user_id, package, order_date, eta, status_text, status_class, current_step, total_members, completed_count, in_progress_count, waiting_count, invite_url, backdrop, wardrobe, notes)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            orderId,
            userId,
            orderDetails.package || (isTeam ? 'Enterprise Team Headshots Pack' : 'Executive Studio Headshot Pack'),
            new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
            'In ~48 hours',
            'In Production (AI & Master Retouching)',
            'in-progress',
            3,
            isTeam ? 10 : 1,
            isTeam ? 6 : 0,
            isTeam ? 3 : 1,
            isTeam ? 1 : 0,
            isTeam ? 'https://headshotlab.us/upload?team=' + orderId : '',
            orderDetails.backdrop || 'Editorial Studio Gray',
            orderDetails.wardrobe || 'Tailored Suit',
            orderDetails.notes || ''
          ]
        });

        await db.execute({ sql: 'INSERT INTO order_steps (order_id, step_index, title, desc, completed, active) VALUES (?, ?, ?, ?, ?, ?)', args: [orderId, 1, 'Photos Received', 'Raw selfie uploaded & backed up securely.', 1, 0] });
        await db.execute({ sql: 'INSERT INTO order_steps (order_id, step_index, title, desc, completed, active) VALUES (?, ?, ?, ?, ?, ?)', args: [orderId, 2, 'Quality & Lighting Check', 'Approved for production by senior retoucher.', 1, 0] });
        await db.execute({ sql: 'INSERT INTO order_steps (order_id, step_index, title, desc, completed, active) VALUES (?, ?, ?, ?, ?, ?)', args: [orderId, 3, 'AI Synthesis & Retouching', 'Preserving skin natural texture & lighting.', 0, 1] });
        await db.execute({ sql: 'INSERT INTO order_steps (order_id, step_index, title, desc, completed, active) VALUES (?, ?, ?, ?, ?, ?)', args: [orderId, 4, 'Editorial Gallery Delivery', 'High-res 4K files ready for download.', 0, 0] });

        if (orderDetails.photoUrl) {
          await db.execute({ sql: 'INSERT INTO order_photos (order_id, title, tag, url, ready) VALUES (?, ?, ?, ?, ?)', args: [orderId, 'Raw Photo Upload', 'Upload Verified', orderDetails.photoUrl, 1] });
        }

        order = await loadOrderWithDetails(db, userId);
      }

      const token = await createSession(db, 'client', userId, CLIENT_SESSION_TTL);
      return jsonResponse(
        201,
        { success: true, user: stripPassword(user), order },
        { 'Set-Cookie': buildCookie(CLIENT_COOKIE, token, CLIENT_SESSION_TTL / 1000, request) }
      );
    }

    // 3. LOGIN
    if (method === 'POST' && pathname === '/api/auth/login') {
      const { email, password } = body;
      const cleanEmail = String(email || '').trim().toLowerCase();
      if (!cleanEmail || !password) {
        return jsonResponse(400, { success: false, error: 'Email and password are required.' });
      }
      const res = await db.execute({ sql: 'SELECT * FROM users WHERE email = ?', args: [cleanEmail] });
      if (!res.rows || res.rows.length === 0) {
        return jsonResponse(401, { success: false, error: 'No account found with this email.' });
      }
      const user = res.rows[0];
      const ok = await verifyPassword(password, user.password_hash);
      if (!ok) {
        return jsonResponse(401, { success: false, error: 'Incorrect password.' });
      }

      const order = await loadOrderWithDetails(db, user.id);
      const token = await createSession(db, 'client', user.id, CLIENT_SESSION_TTL);
      return jsonResponse(
        200,
        { success: true, user: stripPassword(user), order },
        { 'Set-Cookie': buildCookie(CLIENT_COOKIE, token, CLIENT_SESSION_TTL / 1000, request) }
      );
    }

    // 4. LOGOUT
    if (method === 'POST' && pathname === '/api/auth/logout') {
      return jsonResponse(200, { success: true }, { 'Set-Cookie': buildCookie(CLIENT_COOKIE, '', 0, request) });
    }

    // 5. USER & ORDER FETCH
    if (method === 'GET' && pathname === '/api/user/order') {
      const email = url.searchParams.get('email');
      const userId = url.searchParams.get('userId');

      let user;
      if (userId) {
        const uRes = await db.execute({ sql: 'SELECT id, name, email, role, type, company_name FROM users WHERE id = ?', args: [userId] });
        user = uRes.rows[0];
      } else if (email) {
        const uRes = await db.execute({ sql: 'SELECT id, name, email, role, type, company_name FROM users WHERE email = ?', args: [email.trim().toLowerCase()] });
        user = uRes.rows[0];
      }
      if (!user) return jsonResponse(404, { success: false, error: 'User not found' });

      const order = await loadOrderWithDetails(db, user.id);
      return jsonResponse(200, { success: true, user, order });
    }

    // 6. CONTACT FORM
    if (method === 'POST' && pathname === '/api/contact') {
      const { name, email, packageInterest = '', message } = body;
      if (!name || !email || !message) {
        return jsonResponse(400, { success: false, error: 'Name, email, and message are required' });
      }
      const res = await db.execute({
        sql: 'INSERT INTO contacts (name, email, package_interest, message) VALUES (?, ?, ?, ?)',
        args: [name, email, packageInterest, message]
      });

      let emailSent = false;
      if (env.RESEND_API_KEY) {
        try {
          const emailRes = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${env.RESEND_API_KEY}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              from: env.RESEND_FROM_EMAIL || 'HeadshotLab <inquiry@headshotlab.us>',
              to: [env.CONTACT_TO_EMAIL || 'contact@headshotlab.us'],
              reply_to: email,
              subject: `New Inquiry from ${name} (${packageInterest || 'General'})`,
              text: `Name: ${name}\nEmail: ${email}\nPackage: ${packageInterest}\n\nMessage:\n${message}`
            })
          });
          emailSent = emailRes.ok;
          if (!emailRes.ok) {
            console.warn('Resend API error:', emailRes.status, await emailRes.text());
          }
        } catch (emailErr) {
          console.warn('Resend email error:', emailErr);
        }
      }

      return jsonResponse(201, { success: true, contactId: Number(res.lastInsertRowid), emailSent });
    }

    // 7. ROSTER ADD
    if (method === 'POST' && pathname === '/api/orders/roster') {
      const { orderId, member } = body;
      if (!orderId || !member || !member.name || !member.email) {
        return jsonResponse(400, { success: false, error: 'Order ID, member name, and email are required' });
      }

      const res = await db.execute({
        sql: 'INSERT INTO roster_members (order_id, name, role, email, status, status_class, photo_url) VALUES (?, ?, ?, ?, ?, ?, ?)',
        args: [orderId, member.name, member.role || 'Team Member', member.email, member.status || 'In Lab', member.statusClass || 'in-lab', member.photoUrl || 'hero_person_nobg.png']
      });

      await db.execute({
        sql: 'UPDATE orders SET total_members = total_members + 1, in_progress_count = in_progress_count + 1 WHERE id = ?',
        args: [orderId]
      });

      return jsonResponse(201, { success: true, memberId: Number(res.lastInsertRowid) });
    }

    // 8. ADMIN LOGIN
    if (method === 'POST' && pathname === '/api/admin/login') {
      const { passcode } = body;
      if (passcode && passcode === ADMIN_PASSCODE) {
        const token = await createSession(db, 'admin', null, ADMIN_SESSION_TTL);
        return jsonResponse(200, { success: true }, { 'Set-Cookie': buildCookie(ADMIN_COOKIE, token, ADMIN_SESSION_TTL / 1000, request) });
      }
      return jsonResponse(401, { success: false, error: 'Incorrect admin passcode.' });
    }

    // 9. ADMIN ME
    if (method === 'GET' && pathname === '/api/admin/me') {
      const session = await getSession(db, request, 'admin');
      if (!session) return jsonResponse(401, { success: false, error: 'Unauthorized' });
      return jsonResponse(200, { success: true });
    }

    // 10. ADMIN LOGOUT
    if (method === 'POST' && pathname === '/api/admin/logout') {
      return jsonResponse(200, { success: true }, { 'Set-Cookie': buildCookie(ADMIN_COOKIE, '', 0, request) });
    }

    // 11. ADMIN STATS & DATA
    if (method === 'GET' && pathname === '/api/admin/data') {
      const session = await getSession(db, request, 'admin');
      if (!session) return jsonResponse(401, { success: false, error: 'Unauthorized' });

      const usersRes = await db.execute('SELECT id, name, email, role, type, company_name, created_at FROM users ORDER BY created_at DESC');
      const ordersRes = await db.execute('SELECT o.*, u.name as user_name, u.email as user_email FROM orders o LEFT JOIN users u ON o.user_id = u.id ORDER BY o.created_at DESC');
      const contactsRes = await db.execute('SELECT * FROM contacts ORDER BY created_at DESC');

      const totalUsers = usersRes.rows.filter(u => u.role !== 'admin').length;
      const totalOrders = ordersRes.rows.length;
      const activeOrders = ordersRes.rows.filter(o => o.status_class === 'in-progress').length;
      const completedOrders = ordersRes.rows.filter(o => o.status_class === 'ready').length;
      const newContacts = contactsRes.rows.filter(c => c.status === 'new').length;

      return jsonResponse(200, {
        success: true,
        users: usersRes.rows,
        orders: ordersRes.rows,
        contacts: contactsRes.rows,
        stats: { totalUsers, totalOrders, activeOrders, completedOrders, totalContacts: contactsRes.rows.length, newContacts }
      });
    }

    // 12. ADMIN UPDATE ORDER
    if (method === 'PUT' && pathname === '/api/admin/order') {
      const session = await getSession(db, request, 'admin');
      if (!session) return jsonResponse(401, { success: false, error: 'Unauthorized' });

      const { orderId, statusText, statusClass, currentStep, eta } = body;
      if (!orderId) return jsonResponse(400, { success: false, error: 'Order ID is required' });

      await db.execute({
        sql: 'UPDATE orders SET status_text = COALESCE(?, status_text), status_class = COALESCE(?, status_class), current_step = COALESCE(?, current_step), eta = COALESCE(?, eta) WHERE id = ?',
        args: [statusText || null, statusClass || null, currentStep || null, eta || null, orderId]
      });

      return jsonResponse(200, { success: true });
    }

    // 13. ADMIN UPDATE CONTACT
    if (method === 'PUT' && pathname === '/api/admin/contact') {
      const session = await getSession(db, request, 'admin');
      if (!session) return jsonResponse(401, { success: false, error: 'Unauthorized' });

      const { id, status } = body;
      if (!id || !status) return jsonResponse(400, { success: false, error: 'ID and status required' });
      await db.execute({ sql: 'UPDATE contacts SET status = ? WHERE id = ?', args: [status, id] });
      return jsonResponse(200, { success: true });
    }

    // 14. ADMIN EXPORT
    if (method === 'GET' && pathname === '/api/admin/export') {
      const session = await getSession(db, request, 'admin');
      if (!session) return jsonResponse(401, { success: false, error: 'Unauthorized' });

      const users = (await db.execute('SELECT id, name, email, role, type, company_name, created_at FROM users')).rows;
      const orders = (await db.execute('SELECT * FROM orders')).rows;
      const contacts = (await db.execute('SELECT * FROM contacts')).rows;

      return new Response(
        JSON.stringify({ users, orders, contacts, exportedAt: new Date().toISOString() }, null, 2),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Content-Disposition': `attachment; filename="headshotlab-backup-${Date.now()}.json"`
          }
        }
      );
    }

    return jsonResponse(404, { success: false, error: 'API endpoint not found: ' + pathname });
  } catch (err) {
    console.error('API error:', err);
    return jsonResponse(500, { success: false, error: err.message || 'Internal server error' });
  }
}

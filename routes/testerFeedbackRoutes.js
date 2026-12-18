const express = require('express');
const cors = require('cors');
const { protect } = require('../middleware/authMiddleware');
const { createRateLimiter } = require('../middleware/rateLimitMiddleware');
const { sendError } = require('../lib/http');

// Tester feedback: the form on the test-apps site sends problems, experiences
// and suggestions here, with up to 4 screenshots; the admin site's Tester
// feedback page lists them. Testers do not sign in, so the public side only
// ever creates a report and never reads one back.

const TABLE = 'tester_feedback';
const BUCKET = 'tester-feedback';
const MAX_SCREENSHOTS = 4;
const LINK_SECONDS = 60 * 60;
const KINDS = ['problem', 'experience', 'suggestion'];
const APPS = ['parent', 'driver', 'both', 'other'];
const STATUSES = ['new', 'seen', 'done'];
const IMAGE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

const database = () => require('../config/supabase').supabaseAdmin;
const fail = (status, message) => Object.assign(new Error(message), { status });

const text = (value, label, { required = false, max }) => {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) {
    if (required) throw fail(400, `Please fill in "${label}".`);
    return null;
  }
  if (trimmed.length > max) throw fail(400, `"${label}" is too long (${max} characters at most).`);
  return trimmed;
};

const parseReport = (body = {}) => {
  if (!KINDS.includes(body.kind)) throw fail(400, 'Choose what you are sending: a problem, your experience or a suggestion.');
  if (!APPS.includes(body.app)) throw fail(400, 'Choose which app this is about.');
  let rating = null;
  if (body.rating !== undefined && body.rating !== null && body.rating !== '') {
    rating = Number(body.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw fail(400, 'The rating must be 1 to 5 stars.');
  }
  const screenshots = Array.isArray(body.screenshots) ? body.screenshots : [];
  if (screenshots.length > MAX_SCREENSHOTS) throw fail(400, `Attach ${MAX_SCREENSHOTS} screenshots at most.`);
  if (screenshots.some((type) => !IMAGE_TYPES[type])) throw fail(400, 'Screenshots must be JPEG, PNG or WebP pictures.');
  return {
    row: {
      kind: body.kind,
      app: body.app,
      rating,
      summary: text(body.summary, 'Short title', { required: true, max: 200 }),
      details: text(body.details, 'Details', { required: true, max: 5000 }),
      steps: text(body.steps, 'What you did', { max: 3000 }),
      phone_model: text(body.phoneModel, 'Phone model', { max: 100 }),
      tester_name: text(body.name, 'Your name', { max: 100 }),
      tester_contact: text(body.contact, 'Email or WhatsApp', { max: 200 })
    },
    screenshots
  };
};

// ---- Public side: the tester site's form ----
const allowedOrigins = () => (process.env.TESTER_SITE_URLS || 'https://kidride-test-apps.vercel.app')
  .split(',').map((origin) => origin.trim().replace(/\/+$/, '')).filter(Boolean);

const publicRouter = express.Router();
publicRouter.use(cors({ origin: (origin, callback) => callback(null, !origin || allowedOrigins().includes(origin)), methods: ['POST'], maxAge: 600 }));
publicRouter.use(express.json({ limit: '32kb' }));
const limiter = createRateLimiter({ windowMs: 60 * 60 * 1000, max: 20, keyPrefix: 'tester-feedback', message: 'You have sent a lot of reports in a short time. Please wait a while and try again.' });

publicRouter.post('/', limiter, async (req, res) => {
  try {
    // A hidden field people never see: forms filled in by bots get a polite "thanks" and are dropped.
    if (typeof req.body?.website === 'string' && req.body.website.trim()) return res.status(201).json({ id: null, uploads: [] });
    const { row, screenshots } = parseReport(req.body);
    const userAgent = String(req.get('user-agent') || '').slice(0, 300) || null;
    const { data, error } = await database().from(TABLE).insert({ ...row, user_agent: userAgent }).select('id').single();
    if (error) throw error;
    const paths = screenshots.map((type, index) => `${data.id}/${index + 1}.${IMAGE_TYPES[type]}`);
    const uploads = [];
    for (const [index, path] of paths.entries()) {
      const { data: signed, error: signError } = await database().storage.from(BUCKET).createSignedUploadUrl(path);
      if (signError) throw signError;
      uploads.push({ path, signedUrl: signed.signedUrl, contentType: screenshots[index] });
    }
    if (paths.length) {
      const { error: pathError } = await database().from(TABLE).update({ screenshot_paths: paths }).eq('id', data.id);
      if (pathError) throw pathError;
    }
    return res.status(201).json({ id: data.id, uploads });
  } catch (error) {
    return sendError(res, error, 'Unable to send your report');
  }
});

// ---- Admin side: the admin site's Tester feedback page ----
const admin = express.Router();
const requireAdmin = (req, res, next) => (req.user.role === 'admin' ? next() : res.status(403).json({ message: 'Admin required' }));

const toItem = (row, links) => ({
  id: row.id,
  createdAt: row.created_at,
  kind: row.kind,
  app: row.app,
  rating: row.rating,
  summary: row.summary,
  details: row.details,
  steps: row.steps,
  phoneModel: row.phone_model,
  name: row.tester_name,
  contact: row.tester_contact,
  userAgent: row.user_agent,
  status: row.status,
  adminNote: row.admin_note,
  screenshots: row.screenshot_paths.map((path) => links.get(path)).filter(Boolean)
});

admin.get('/', protect, requireAdmin, async (req, res) => {
  try {
    let query = database().from(TABLE).select('*').order('created_at', { ascending: false }).limit(300);
    if (STATUSES.includes(req.query.status)) query = query.eq('status', req.query.status);
    if (KINDS.includes(req.query.kind)) query = query.eq('kind', req.query.kind);
    const { data, error } = await query;
    if (error) throw error;
    const paths = data.flatMap((row) => row.screenshot_paths);
    const links = new Map();
    if (paths.length) {
      // A screenshot the tester's phone never finished sending has no file, so it simply gets no link.
      const { data: signed } = await database().storage.from(BUCKET).createSignedUrls(paths, LINK_SECONDS);
      for (const entry of signed || []) if (entry.signedUrl && !entry.error) links.set(entry.path, entry.signedUrl);
    }
    const { data: counts, error: countError } = await database().from(TABLE).select('status');
    if (countError) throw countError;
    const totals = Object.fromEntries(STATUSES.map((status) => [status, counts.filter((row) => row.status === status).length]));
    return res.json({ items: data.map((row) => toItem(row, links)), totals });
  } catch (error) {
    return sendError(res, error, 'Unable to load tester feedback');
  }
});

admin.patch('/:id', protect, requireAdmin, async (req, res) => {
  try {
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) throw fail(400, 'Unknown report');
    const changes = { updated_at: new Date().toISOString() };
    if (req.body.status !== undefined) {
      if (!STATUSES.includes(req.body.status)) throw fail(400, 'Unknown status');
      changes.status = req.body.status;
    }
    if (req.body.adminNote !== undefined) changes.admin_note = text(req.body.adminNote, 'Note', { max: 2000 });
    const { data, error } = await database().from(TABLE).update(changes).eq('id', req.params.id).select('id, status, admin_note').maybeSingle();
    if (error) throw error;
    if (!data) throw fail(404, 'Report not found');
    return res.json({ id: data.id, status: data.status, adminNote: data.admin_note });
  } catch (error) {
    return sendError(res, error, 'Unable to update the report');
  }
});

module.exports = { publicRouter, admin, parseReport };

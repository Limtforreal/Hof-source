'use strict';

const crypto = require('node:crypto');

const OWNER = 'Limtforreal';
const REPO = 'Hof-source';
const BASE_BRANCH = 'main';
const GITHUB_API = 'https://api.github.com';
const MAX_FILE_BYTES = 3 * 1024 * 1024;
const MAX_FILES = 100;

function fail(message, status = 400) {
  const error = new Error(message);
  error.statusCode = status;
  throw error;
}

function send(res, status, payload) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  return res.status(status).json(payload);
}

function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') {
    try { return JSON.parse(req.body); } catch { fail('بيانات الطلب غير صالحة.'); }
  }
  return {};
}

function authenticate(req) {
  const expected = process.env.UPDATE_ADMIN_KEY;
  if (!expected) fail('إعداد UPDATE_ADMIN_KEY غير موجود في Vercel.', 503);

  const header = req.headers.authorization || '';
  const supplied = header.startsWith('Bearer ') ? header.slice(7) : '';
  const a = Buffer.from(supplied);
  const b = Buffer.from(expected);

  if (!supplied || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    fail('كلمة مرور مركز التحديثات غير صحيحة.', 401);
  }

  if (!process.env.GITHUB_TOKEN) {
    fail('إعداد GITHUB_TOKEN غير موجود في Vercel.', 503);
  }
}

function validatePath(path) {
  if (typeof path !== 'string' || path.length > 240) fail('مسار ملف غير صالح.');
  if (path.includes('\\') || path.includes('\0') || path.startsWith('/')) fail('مسار ملف غير مسموح.');
  const parts = path.split('/');
  if (parts[0] !== 'extracted' || parts.length < 2 || parts.some(p => !p || p === '.' || p === '..')) {
    fail('كل الملفات يجب أن تكون داخل مجلد extracted/.');
  }
  if (
    path === 'extracted/update.html' ||
    path.startsWith('extracted/api/') ||
    path === 'extracted/api' ||
    path.startsWith('extracted/.')
  ) {
    fail('هذا مسار محمي ولا يمكن استبداله من مركز التحديثات.');
  }
  if (/\.(env|pem|key)$/i.test(path) || /(^|\/)\.git(\/|$)/i.test(path)) {
    fail('لا يمكن رفع ملفات إعدادات أو أسرار.');
  }
  return path;
}

async function github(path, options = {}) {
  const response = await fetch(`${GITHUB_API}${path}`, {
    ...options,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'HOF-Update-Center',
      ...(options.headers || {}),
      ...(options.body ? { 'Content-Type': 'application/json' } : {})
    },
    body: options.body ? JSON.stringify(options.body) : undefined
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = data.message || `GitHub API returned ${response.status}.`;
    const status = response.status === 403 || response.status === 429 ? 503 : 502;
    fail(`تعذر إكمال العملية مع GitHub: ${message}`, status);
  }
  return data;
}

async function createBlob(body) {
  const path = validatePath(body.path);
  const contentBase64 = body.contentBase64;

  if (typeof contentBase64 !== 'string' ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(contentBase64)) {
    fail('محتوى الملف غير صالح.');
  }

  if (contentBase64.length > Math.ceil(MAX_FILE_BYTES / 3) * 4 + 8) {
    fail('حجم الملف أكبر من الحد المسموح (3 MB).');
  }

  const bytes = Buffer.from(contentBase64, 'base64');
  if (bytes.length > MAX_FILE_BYTES || bytes.toString('base64') !== contentBase64) {
    fail('حجم الملف أو ترميز Base64 غير صالح.');
  }

  const blob = await github(`/repos/${OWNER}/${REPO}/git/blobs`, {
    method: 'POST',
    body: { content: contentBase64, encoding: 'base64' }
  });

  return { path, sha: blob.sha, size: bytes.length };
}

async function createPullRequest(body) {
  if (!Array.isArray(body.files) || body.files.length < 1 || body.files.length > MAX_FILES) {
    fail(`عدد الملفات يجب أن يكون بين 1 و${MAX_FILES}.`);
  }

  const seen = new Set();
  const treeEntries = body.files.map(file => {
    const path = validatePath(file.path);
    if (seen.has(path)) fail(`الملف مكرر داخل التحديث: ${path}`);
    seen.add(path);
    if (typeof file.sha !== 'string' || !/^[a-f0-9]{40}$/i.test(file.sha)) {
      fail(`تعذر التحقق من الملف: ${path}`);
    }
    return { path, mode: '100644', type: 'blob', sha: file.sha };
  });

  const ref = await github(`/repos/${OWNER}/${REPO}/git/ref/heads/${BASE_BRANCH}`);
  const parentSha = ref.object.sha;
  const parent = await github(`/repos/${OWNER}/${REPO}/git/commits/${parentSha}`);

  const tree = await github(`/repos/${OWNER}/${REPO}/git/trees`, {
    method: 'POST',
    body: { base_tree: parent.tree.sha, tree: treeEntries }
  });

  const title = String(body.title || 'HOF game update')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, 100) || 'HOF game update';

  const commit = await github(`/repos/${OWNER}/${REPO}/git/commits`, {
    method: 'POST',
    body: {
      message: title,
      tree: tree.sha,
      parents: [parentSha]
    }
  });

  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const branch = `hof-update/${stamp}-${crypto.randomBytes(3).toString('hex')}`;

  await github(`/repos/${OWNER}/${REPO}/git/refs`, {
    method: 'POST',
    body: { ref: `refs/heads/${branch}`, sha: commit.sha }
  });

  const fileList = treeEntries.map(entry => `- \`${entry.path}\``).join('\n');
  const description = String(body.description || '').trim().slice(0, 3000);
  const pr = await github(`/repos/${OWNER}/${REPO}/pulls`, {
    method: 'POST',
    body: {
      title,
      head: branch,
      base: BASE_BRANCH,
      body: [
        '## HOF Update Center',
        '',
        'تم إنشاء هذا التحديث تلقائياً من صفحة HOF UPDATE CENTER.',
        '',
        description,
        '',
        '### الملفات المرفوعة',
        fileList,
        '',
        'يرجى انتظار فحص Vercel Preview وتجربة النسخة قبل النشر على اللعبة الأساسية.'
      ].filter(Boolean).join('\n')
    }
  });

  return {
    number: pr.number,
    url: pr.html_url,
    branch,
    commit: commit.sha,
    files: treeEntries.length
  };
}

async function publishPullRequest(body) {
  const number = Number(body.pullNumber);
  if (!Number.isInteger(number) || number <= 0) fail('رقم Pull Request غير صالح.');
  if (body.confirmPublish !== true) fail('يجب تأكيد رغبتك في نشر التحديث.');

  const pr = await github(`/repos/${OWNER}/${REPO}/pulls/${number}`);
  if (pr.state !== 'open' || pr.base?.ref !== BASE_BRANCH ||
      pr.head?.repo?.full_name?.toLowerCase() !== `${OWNER}/${REPO}`.toLowerCase() ||
      !String(pr.head?.ref || '').startsWith('hof-update/')) {
    fail('هذا الطلب ليس تحديثاً صالحاً تم إنشاؤه من HOF UPDATE CENTER.', 403);
  }

  if (pr.mergeable === false) {
    fail('يوجد تعارض في الملفات. افتح Pull Request وحل التعارض قبل النشر.', 409);
  }

  const checks = await github(`/repos/${OWNER}/${REPO}/commits/${pr.head.sha}/check-runs?per_page=100`);
  const runs = checks.check_runs || [];
  const vercelRuns = runs.filter(run =>
    /vercel/i.test(run.name || '') ||
    /vercel/i.test(run.app?.name || '') ||
    /vercel/i.test(run.app?.slug || '')
  );

  if (!vercelRuns.length) {
    fail('لم يظهر فحص Vercel Preview بعد. انتظر اكتمال المعاينة ثم حاول النشر مرة أخرى.', 409);
  }

  const pending = runs.filter(run => run.status !== 'completed');
  const failed = runs.filter(run =>
    run.status === 'completed' &&
    !['success', 'neutral', 'skipped'].includes(run.conclusion)
  );
  const vercelFailed = vercelRuns.some(run =>
    run.status !== 'completed' || run.conclusion !== 'success'
  );

  if (pending.length || failed.length || vercelFailed) {
    fail('فحوصات التحديث لم تنجح كلها بعد. لا يمكن نشره على اللعبة الأساسية.', 409);
  }

  const result = await github(`/repos/${OWNER}/${REPO}/pulls/${number}/merge`, {
    method: 'PUT',
    body: { merge_method: 'squash' }
  });

  if (!result.merged) fail('GitHub لم يؤكد دمج التحديث.', 409);

  return {
    merged: true,
    sha: result.sha,
    message: 'تم دمج التحديث. سيبدأ Vercel نشر النسخة الجديدة على اللعبة الأساسية.'
  };
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return send(res, 405, { error: 'استخدم POST فقط.' });
  }

  try {
    authenticate(req);
    const body = readBody(req);
    const action = String(req.query?.action || body.action || '');

    if (action === 'blob') return send(res, 200, await createBlob(body));
    if (action === 'commit') return send(res, 200, await createPullRequest(body));
    if (action === 'publish') return send(res, 200, await publishPullRequest(body));

    return send(res, 404, { error: 'عملية غير معروفة.' });
  } catch (error) {
    return send(res, error.statusCode || 500, {
      error: error.message || 'حدث خطأ غير متوقع.'
    });
  }
};

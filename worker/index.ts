import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { verifyIdToken } from './auth';
import { FirestoreRestClient, firestoreServerTimestamp } from './firestore-rest';
import { ResendProvider } from './providers/email';
import { BootstrapController, timingSafeMatch } from '../src/server/bootstrap-service';
import { authorizeAndResolveNotificationDispatch, HttpError } from '../src/server/notification-guard';
import { SlidingWindowRateLimiter } from '../src/server/rate-limiter';
import { ReminderWorker } from '../src/server/reminder-worker';
import { emitStructuredLog } from '../src/server/logger';
import type { DbClient } from '../src/server/firestore-types';

type Bindings = {
  PROJECT_ID: string;
  FIRESTORE_DATABASE_ID?: string;
  FIREBASE_SERVICE_ACCOUNT_JSON?: string;
  RESEND_API_KEY?: string;
  EMAIL_FROM?: string;
  WHATSAPP_CLOUD_ACCESS_TOKEN?: string;
  WHATSAPP_API_VERSION?: string;
  SUPER_ADMIN_BOOTSTRAP_TOKEN?: string;
  SUPER_ADMIN_BOOTSTRAP_EMAIL?: string;
  CRON_SECRET?: string;
  ASSETS?: { fetch(request: Request): Promise<Response> };
};
type Variables = { user: { uid: string; email: string; emailVerified: boolean } };
type WorkerEnv = { Bindings: Bindings; Variables: Variables };
type WorkerExecutionContext = { waitUntil(promise: Promise<unknown>): void };
type WorkerScheduledEvent = { cron: string; scheduledTime: number };
type Runtime = {
  db: DbClient | null;
  rateLimiter: SlidingWindowRateLimiter;
  bootstrap: BootstrapController;
  reminderWorker: ReminderWorker;
  emailConfigured: boolean;
  whatsappConfigured: boolean;
  bootstrapToken: string;
  bootstrapEmail: string;
  resend?: ResendProvider;
};

const runtimeCache = new WeakMap<object, Runtime>();

function createRuntime(env: Bindings): Runtime {
  let db: DbClient | null = null;
  if (env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    try {
      const account = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON) as {
        project_id: string; client_email: string; private_key: string;
      };
      if (account.project_id !== env.PROJECT_ID) throw new Error('Service account project_id does not match PROJECT_ID.');
      db = new FirestoreRestClient(account, env.FIRESTORE_DATABASE_ID || '(default)');
    } catch (error) {
      emitStructuredLog('error', 'cloudflare-worker', 'firestore_config_invalid', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const emailConfigured = Boolean(env.RESEND_API_KEY && env.EMAIL_FROM);
  const whatsappConfigured = Boolean(env.WHATSAPP_CLOUD_ACCESS_TOKEN);
  const resend = emailConfigured ? new ResendProvider(env.RESEND_API_KEY!, env.EMAIL_FROM!) : undefined;

  const sendEmail = async (input: { to: string; subject: string; text: string; fromName?: string }) => {
    if (!resend) return { delivered: false, errorDetails: 'Email is not configured. Set RESEND_API_KEY and EMAIL_FROM.' };
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.to.trim())) return { delivered: false, errorDetails: 'Invalid recipient email address.' };
    const result = await resend.sendEmail(input.to.trim(), input.subject.slice(0, 180), input.text, input.fromName);
    return { ...result, ...(result.delivered ? { sentAt: new Date().toISOString() } : {}) };
  };

  const sendWhatsApp = async (input: {
    phone: string; phoneNumberId?: string; templateName?: string; templateParams?: string[]; messageText: string;
  }) => {
    const token = env.WHATSAPP_CLOUD_ACCESS_TOKEN?.trim();
    const phoneNumberId = input.phoneNumberId?.trim();
    if (!token) return { delivered: false, errorDetails: 'WHATSAPP_CLOUD_ACCESS_TOKEN is not configured.' };
    if (!phoneNumberId) return { delivered: false, errorDetails: 'Gym WhatsApp Phone Number ID is missing.' };
    const digits = input.phone.replace(/\D/g, '');
    if (digits.length < 10 || digits.length > 15) return { delivered: false, errorDetails: 'Invalid WhatsApp phone number.' };
    const version = env.WHATSAPP_API_VERSION?.trim() || 'v20.0';
    const endpoint = `https://graph.facebook.com/${encodeURIComponent(version)}/${encodeURIComponent(phoneNumberId)}/messages`;
    const payload = input.templateName?.trim() ? {
      messaging_product: 'whatsapp', to: digits, type: 'template',
      template: {
        name: input.templateName.trim(), language: { code: 'en' },
        ...(input.templateParams?.length ? { components: [{
          type: 'body', parameters: input.templateParams.slice(0, 6).map((value) => ({ type: 'text', text: String(value).slice(0, 200) })),
        }] } : {}),
      },
    } : { messaging_product: 'whatsapp', to: digits, type: 'text', text: { body: input.messageText.slice(0, 1000) } };
    try {
      const response = await fetch(endpoint, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const result = await response.json().catch(() => ({})) as { messages?: { id?: string }[]; error?: { message?: string } };
      if (!response.ok) return { delivered: false, errorDetails: result.error?.message || `WhatsApp Graph API HTTP ${response.status}` };
      return { delivered: true, providerMessageId: result.messages?.[0]?.id || `wa_${Date.now()}`, sentAt: new Date().toISOString() };
    } catch (error) {
      return { delivered: false, errorDetails: error instanceof Error ? error.message : 'WhatsApp Cloud API request failed.' };
    }
  };

  return {
    db,
    rateLimiter: new SlidingWindowRateLimiter(),
    bootstrap: new BootstrapController(),
    reminderWorker: new ReminderWorker({
      db, sendEmail, sendWhatsApp, serverTimestamp: firestoreServerTimestamp, intervalMinutes: 0, orderByField: 'id',
    }),
    emailConfigured, whatsappConfigured,
    bootstrapToken: env.SUPER_ADMIN_BOOTSTRAP_TOKEN?.trim() || '',
    bootstrapEmail: env.SUPER_ADMIN_BOOTSTRAP_EMAIL?.trim().toLowerCase() || '',
    resend,
  };
}

function getRuntime(env: Bindings): Runtime {
  const key = env as object;
  const cached = runtimeCache.get(key);
  if (cached) return cached;
  const runtime = createRuntime(env);
  runtimeCache.set(key, runtime);
  return runtime;
}

async function authenticate(c: any, next: () => Promise<void>) {
  const match = /^Bearer\s+(.+)$/i.exec(c.req.header('Authorization') || '');
  if (!match) return c.json({ error: 'Verified Firebase authentication is required.' }, 401);
  try {
    const user = await verifyIdToken(match[1].trim(), c.env.PROJECT_ID);
    c.set('user', { uid: user.uid, email: user.email || '', emailVerified: user.email_verified });
    await next();
  } catch (error) {
    emitStructuredLog('warn', 'cloudflare-worker', 'authentication_rejected', {
      error: error instanceof Error ? error.message : String(error),
    });
    return c.json({ error: 'Unauthorized. Sign in with a verified email address.' }, 401);
  }
}

const app = new Hono<WorkerEnv>();
app.use('*', async (c, next) => {
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Frame-Options', 'SAMEORIGIN');
  c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
  await next();
});
app.use('/api/*', bodyLimit({ maxSize: 512 * 1024 }));

app.get('/healthz', (c) => {
  const runtime = getRuntime(c.env);
  return c.json({
    status: 'ok',
    capabilities: {
      emailConfigured: runtime.emailConfigured,
      whatsappConfigured: runtime.whatsappConfigured,
      adminFirestoreConfigured: Boolean(runtime.db),
      adminBootstrapConfigured: runtime.bootstrap.isWebBootstrapEnabled(runtime.bootstrapToken, runtime.bootstrapEmail),
      bootstrapCompleted: runtime.bootstrap.isCompleted,
      cronConfigured: Boolean(c.env.CRON_SECRET),
    },
    reminderWorker: runtime.reminderWorker.getStatus(),
  });
});
app.get('/api/health', (c) => c.json({ status: 'ok' }));

app.get('/api/notifications/capabilities', async (c) => {
  const runtime = getRuntime(c.env);
  await runtime.bootstrap.syncFromDatabase(runtime.db);
  return c.json({
    emailConfigured: runtime.emailConfigured,
    whatsappConfigured: runtime.whatsappConfigured,
    adminFirestoreConfigured: Boolean(runtime.db),
    adminBootstrapConfigured: runtime.bootstrap.isWebBootstrapEnabled(runtime.bootstrapToken, runtime.bootstrapEmail),
    cronConfigured: Boolean(c.env.CRON_SECRET),
    smtpFrom: runtime.emailConfigured ? c.env.EMAIL_FROM || '' : '',
  });
});

app.post('/api/notifications/send', authenticate, async (c) => {
  const runtime = getRuntime(c.env);
  let authorized;
  try {
    const body = await c.req.json().catch(() => ({}));
    authorized = await authorizeAndResolveNotificationDispatch({
      db: runtime.db, rateLimiter: runtime.rateLimiter, actor: c.get('user'),
      body: body as Record<string, unknown>, serverTimestamp: firestoreServerTimestamp,
    });
  } catch (error) {
    if (error instanceof HttpError) return c.json({
      delivered: false, code: error.code, errorDetails: error.message,
    }, error.status as any);
    emitStructuredLog('error', 'notification-send', 'authorization_error', {
      error: error instanceof Error ? error.message : String(error),
    });
    return c.json({ delivered: false, errorDetails: 'Failed to authorize notification request.' }, 500);
  }

  if (authorized.channel === 'EMAIL') {
    const outcome = runtime.resend
      ? await runtime.resend.sendEmail(authorized.recipient, authorized.subject, authorized.message, authorized.fromName)
      : { delivered: false, errorDetails: 'Email is not configured.' };
    return c.json({ ...outcome, ...(outcome.delivered ? { sentAt: new Date().toISOString() } : {}) });
  }

  const token = c.env.WHATSAPP_CLOUD_ACCESS_TOKEN?.trim();
  if (!token || !authorized.whatsappPhoneNumberId) return c.json({
    delivered: false, errorDetails: 'WhatsApp Cloud API is not configured.',
  });
  const digits = authorized.recipient.replace(/\D/g, '');
  const version = c.env.WHATSAPP_API_VERSION?.trim() || 'v20.0';
  const endpoint = `https://graph.facebook.com/${encodeURIComponent(version)}/${encodeURIComponent(authorized.whatsappPhoneNumberId)}/messages`;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messaging_product: 'whatsapp', to: digits, type: 'template',
      template: {
        name: authorized.whatsappApprovedTemplate, language: { code: 'en' },
        ...(authorized.whatsappTemplateParams?.length ? { components: [{
          type: 'body', parameters: authorized.whatsappTemplateParams.map((value) => ({ type: 'text', text: String(value).slice(0, 200) })),
        }] } : {}),
      },
    }),
  });
  const result = await response.json().catch(() => ({})) as { messages?: { id?: string }[]; error?: { message?: string } };
  if (!response.ok) return c.json({
    delivered: false, errorDetails: result.error?.message || `WhatsApp Graph API HTTP ${response.status}`,
  });
  return c.json({ delivered: true, providerMessageId: result.messages?.[0]?.id || `wa_${Date.now()}`, sentAt: new Date().toISOString() });
});

app.post('/api/admin/bootstrap', authenticate, async (c) => {
  const runtime = getRuntime(c.env);
  const body = await c.req.json().catch(() => ({})) as { bootstrapToken?: string; displayName?: string };
  try {
    await runtime.bootstrap.syncFromDatabase(runtime.db);
    const result = await runtime.bootstrap.executeWebBootstrap({
      db: runtime.db, rateLimiter: runtime.rateLimiter,
      clientIp: c.req.header('CF-Connecting-IP') || 'unknown', actor: c.get('user'),
      displayName: body.displayName, bootstrapToken: body.bootstrapToken,
      configuredToken: runtime.bootstrapToken, configuredEmail: runtime.bootstrapEmail,
      serverTimestamp: firestoreServerTimestamp,
      onSuccessInvalidateSecrets: () => { runtime.bootstrapToken = ''; runtime.bootstrapEmail = ''; },
    });
    return c.json({ ok: true, uid: result.uid, email: result.email });
  } catch (error) {
    if (error instanceof HttpError) return c.json({ ok: false, code: error.code, error: error.message }, error.status as any);
    emitStructuredLog('error', 'admin-bootstrap', 'bootstrap_error', {
      error: error instanceof Error ? error.message : String(error),
    });
    return c.json({ ok: false, error: error instanceof Error ? error.message : 'Failed to initialize Super Admin.' }, 500);
  }
});

app.post('/api/cron/reminders', async (c) => {
  const secret = c.env.CRON_SECRET?.trim() || '';
  if (!secret) return c.json({ ok: false, error: 'CRON_SECRET is not configured.' }, 403);
  const match = /^Bearer\s+(.+)$/i.exec(c.req.header('Authorization') || '');
  if (!match || !timingSafeMatch(match[1].trim(), secret)) return c.json({ ok: false, error: 'Invalid cron authorization token.' }, 401);
  try {
    return c.json({ ok: true, ...await getRuntime(c.env).reminderWorker.sweep() });
  } catch (error) {
    emitStructuredLog('error', 'cron-reminders', 'sweep_failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return c.json({ ok: false, error: error instanceof Error ? error.message : 'Cron sweep failed.' }, 500);
  }
});

app.notFound((c) => c.json({ error: 'Not found' }, 404));

export default {
  async fetch(request: Request, env: Bindings, ctx: WorkerExecutionContext): Promise<Response> {
    const response = await app.fetch(request, env, ctx);
    if (response.status === 404 && env.ASSETS && !new URL(request.url).pathname.startsWith('/api/')) {
      return env.ASSETS.fetch(request);
    }
    return response;
  },
  scheduled(_event: WorkerScheduledEvent, env: Bindings, ctx: WorkerExecutionContext): void {
    ctx.waitUntil(getRuntime(env).reminderWorker.sweep().catch((error) => {
      emitStructuredLog('error', 'cron-reminders', 'scheduled_sweep_failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }));
  },
};

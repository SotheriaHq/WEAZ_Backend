import { isNonLocalEnvironment, resolveWebAppBaseUrl } from './web-app-url';

function resolveAuthLinkBaseUrl(): string {
  return resolveWebAppBaseUrl().replace(/\/+$/, '');
}

function resolveMobileAuthLinkBaseUrl(): string {
  const configured = String(process.env.MOBILE_APP_URL ?? '').trim();
  const base = configured || 'wiezmobile://';
  return base.endsWith('/') ? base : `${base}/`;
}

function readAbsoluteHttpUrl(
  rawValue: string | undefined,
  label: string,
): string | null {
  const trimmed = String(rawValue ?? '')
    .trim()
    .replace(/^['"]|['"]$/g, '')
    .trim();
  if (!trimmed) return null;

  if (!/^https?:\/\/[^/\s]+/i.test(trimmed)) {
    console.error(
      `[auth-links] ${label} is not an absolute http(s) URL and was ignored. ` +
        `Received a value starting with "${trimmed.slice(0, 24)}". ` +
        `Auth emails will fall back to the web app link.`,
    );
    return null;
  }

  return trimmed.replace(/\/+$/, '');
}

export function resolveMobileAppBridgeBaseUrl(req?: {
  host?: string | null;
  protocol?: string | null;
  forwardedProto?: string | null;
}): string {
  const configured = readAbsoluteHttpUrl(
    process.env.APP_PUBLIC_URL,
    'APP_PUBLIC_URL',
  );
  if (configured) return configured;

  if (isNonLocalEnvironment()) return '';

  const host = String(req?.host ?? '').trim();
  if (!host) return '';

  const proto =
    String(req?.forwardedProto ?? '')
      .split(',')[0]
      ?.trim() ||
    String(req?.protocol ?? '').trim() ||
    'http';
  return `${proto}://${host}`;
}

function encodeToken(token: string): string {
  return encodeURIComponent(String(token));
}

const ANDROID_APP_PACKAGE = 'com.wiez.wiez';

export function buildMobileSchemeAuthLink(
  route: 'verify-email' | 'reset-password',
  token: string,
  nextPath?: string | null,
): string {
  const sanitizedNextPath =
    route === 'verify-email' ? sanitizeAuthNextPath(nextPath) : null;
  const nextQuery = sanitizedNextPath
    ? `&next=${encodeURIComponent(sanitizedNextPath)}`
    : '';
  const query = `token=${encodeToken(token)}${nextQuery}`;
  const base = resolveMobileAuthLinkBaseUrl();
  if (!/^https?:\/\//i.test(base)) {
    return `${base}${route}/${encodeToken(token)}?${query}`;
  }
  return `${base}${route}?${query}`;
}

const SAME_ORIGIN_PROBE = 'https://wiez.invalid';

export function sanitizeAuthNextPath(nextPath?: string | null): string | null {
  const candidate = String(nextPath ?? '').trim();
  if (!candidate.startsWith('/') || /[\\\u0000-\u001f\u007f]/.test(candidate)) {
    return null;
  }

  try {
    const parsed = new URL(candidate, SAME_ORIGIN_PROBE);
    if (parsed.origin !== SAME_ORIGIN_PROBE) return null;
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return null;
  }
}

export function buildPasswordResetLink(
  token: string,
  options?: { mobile?: boolean; bridgeBaseUrl?: string | null },
): string {
  const query = `token=${encodeToken(token)}`;

  if (options?.mobile) {
    const bridgeBase = readAbsoluteHttpUrl(
      options.bridgeBaseUrl ?? undefined,
      'bridgeBaseUrl',
    );
    if (bridgeBase) {
      return `${bridgeBase}/auth/app-link/reset-password?${query}`;
    }
    if (/^https?:\/\//i.test(String(process.env.MOBILE_APP_URL ?? '').trim())) {
      return `${resolveMobileAuthLinkBaseUrl()}reset-password?${query}`;
    }
    return `${resolveAuthLinkBaseUrl()}/reset-password?${query}`;
  }

  return `${resolveAuthLinkBaseUrl()}/reset-password?${query}`;
}

export function buildAdminPasswordResetLink(token: string): string {
  return `${resolveAuthLinkBaseUrl()}/admin/reset-password?token=${encodeToken(token)}`;
}

export function buildEmailVerificationLink(
  token: string,
  nextPath?: string | null,
  options?: { mobile?: boolean; bridgeBaseUrl?: string | null },
): string {
  const sanitizedNextPath = sanitizeAuthNextPath(nextPath);
  const nextQuery = sanitizedNextPath
    ? `&next=${encodeURIComponent(sanitizedNextPath)}`
    : '';
  const query = `token=${encodeToken(token)}${nextQuery}`;

  if (options?.mobile) {
    const bridgeBase = readAbsoluteHttpUrl(
      options.bridgeBaseUrl ?? undefined,
      'bridgeBaseUrl',
    );
    if (bridgeBase) {
      return `${bridgeBase}/auth/app-link/verify-email?${query}`;
    }

    const configuredMobileBase = String(process.env.MOBILE_APP_URL ?? '').trim();
    if (/^https?:\/\//i.test(configuredMobileBase)) {
      return `${resolveMobileAuthLinkBaseUrl()}verify-email?${query}`;
    }
    return `${resolveAuthLinkBaseUrl()}/verify-email?${query}`;
  }

  return `${resolveAuthLinkBaseUrl()}/verify-email?${query}`;
}

export function buildEmailChangeConfirmationLink(token: string): string {
  return `${resolveAuthLinkBaseUrl()}/change-email/confirm?token=${encodeToken(token)}`;
}

function escapeHtmlAttr(value: string): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildAndroidIntentUrl(schemeUrl: string, fallbackUrl: string): string {
  const withoutScheme = schemeUrl.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  const scheme = (schemeUrl.match(/^([a-z][a-z0-9+.-]*):\/\//i)?.[1] ??
    'wiezmobile') as string;
  return `intent://${withoutScheme}#Intent;scheme=${scheme};package=${ANDROID_APP_PACKAGE};S.browser_fallback_url=${encodeURIComponent(
    fallbackUrl,
  )};end`;
}

export function buildAppLinkBridgeHtml(
  route: 'verify-email' | 'reset-password',
  params: { token: string; next?: string | null },
): string {
  const schemeUrl = buildMobileSchemeAuthLink(route, params.token, params.next);
  const webUrl =
    route === 'verify-email'
      ? buildEmailVerificationLink(params.token, params.next)
      : buildPasswordResetLink(params.token);
  const title =
    route === 'verify-email' ? 'Confirm your email' : 'Reset your password';
  const primaryLabel =
    route === 'verify-email' ? 'Confirm my email' : 'Reset my password';
  const intentUrl = buildAndroidIntentUrl(schemeUrl, webUrl);
  const webAttr = escapeHtmlAttr(webUrl);
  const schemeJson = JSON.stringify(schemeUrl);
  const intentJson = JSON.stringify(intentUrl);
  const webJson = JSON.stringify(webUrl);

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<title>ARU — ${title}</title>
<style>
  :root { color-scheme: dark; }
  body { margin:0; background:#0f0a14; color:#fff; font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif; display:flex; min-height:100vh; align-items:center; justify-content:center; padding:24px; }
  .card { max-width:420px; width:100%; text-align:center; }
  .logo { font-size:30px; font-weight:800; letter-spacing:3px; color:#a855f7; margin-bottom:8px; }
  h1 { font-size:20px; margin:8px 0; }
  p { color:#b8b0c2; font-size:14px; line-height:1.5; }
  .btn { display:block; margin:20px auto 0; padding:15px 28px; background:#a855f7; color:#fff; text-decoration:none; border-radius:14px; font-weight:700; letter-spacing:0.5px; font-size:15px; }
  .alt { display:inline-block; margin-top:16px; padding:10px 14px; color:#c4b5fd; font-size:13px; text-decoration:underline; background:none; border:0; font-family:inherit; cursor:pointer; }
</style>
</head>
<body>
  <div class="card">
    <div class="logo">ARU</div>
    <h1>${title}</h1>
    <p>We are opening the ARU app. If it does not open, use the button below — it works right here in your browser.</p>
    <a class="btn" href="${webAttr}">${primaryLabel}</a>
    <button class="alt" type="button" id="open-app">Open in the ARU app instead</button>
  </div>
  <script>
    (function () {
      var scheme = ${schemeJson};
      var intent = ${intentJson};
      var web = ${webJson};
      var isAndroid = /android/i.test(navigator.userAgent || '');
      var appTarget = isAndroid ? intent : scheme;

      function openApp() {
        try { window.location.href = appTarget; } catch (e) {}
      }

      document.getElementById('open-app').addEventListener('click', openApp);

      openApp();

      // The app taking over backgrounds this page. If we are still visible, it
      // did not — finish the job on the web rather than stranding the user.
      setTimeout(function () {
        if (document.hidden || document.visibilityState === 'hidden') return;
        window.location.replace(web);
      }, 1400);
    })();
  </script>
</body>
</html>`;
}

import { runInNewContext } from 'node:vm';
import {
  buildAdminPasswordResetLink,
  buildAppLinkBridgeHtml,
  buildEmailChangeConfirmationLink,
  buildEmailVerificationLink,
  buildPasswordResetLink,
  resolveMobileAppBridgeBaseUrl,
  sanitizeAuthNextPath,
} from './auth-links';

const ORIGINAL_ENV = process.env;

function resetEnv(overrides: NodeJS.ProcessEnv = {}) {
  process.env = {
    ...ORIGINAL_ENV,
    APP_ENV: undefined,
    DEPLOY_ENV: undefined,
    NODE_ENV: 'test',
    WEB_APP_URL: 'https://app.wiez.test/',
    FRONTEND_URL: undefined,
    WEB_APP_USE_HTTPS: undefined,
    WEB_APP_HOST: undefined,
    WEB_APP_PORT: undefined,
    ...overrides,
  };
}

describe('auth link builders', () => {
  beforeEach(() => {
    resetEnv();
  });

  afterAll(() => {
    process.env = ORIGINAL_ENV;
  });

  it('builds a password reset URL from WEB_APP_URL', () => {
    expect(buildPasswordResetLink('raw token/+')).toBe(
      'https://app.wiez.test/email/reset#token=raw%20token%2F%2B',
    );
  });

  it('builds an admin password reset URL from WEB_APP_URL', () => {
    expect(buildAdminPasswordResetLink('admin token/+')).toBe(
      'https://app.wiez.test/admin/reset-password#token=admin%20token%2F%2B',
    );
  });

  it('builds an email verification URL with a safe next path', () => {
    expect(
      buildEmailVerificationLink('verify token/+', '/profile?tab=Account'),
    ).toBe(
      'https://app.wiez.test/email/verify#token=verify%20token%2F%2B&next=%2Fprofile%3Ftab%3DAccount',
    );
  });

  it('drops unsafe or empty email verification next paths', () => {
    expect(buildEmailVerificationLink('token', '')).toBe(
      'https://app.wiez.test/email/verify#token=token',
    );
    expect(buildEmailVerificationLink('token', '//evil.com')).toBe(
      'https://app.wiez.test/email/verify#token=token',
    );
    expect(buildEmailVerificationLink('token', 'https://evil.com/reset')).toBe(
      'https://app.wiez.test/email/verify#token=token',
    );
    expect(buildEmailVerificationLink('token', 'http://evil.com/reset')).toBe(
      'https://app.wiez.test/email/verify#token=token',
    );
  });

  it('keeps browser email verification on the web host regardless of native link configuration', () => {
    resetEnv({
      MOBILE_APP_URL: 'https://links.wiez.test/',
      APP_PUBLIC_URL: 'https://api.wiez.test/',
    });
    expect(buildEmailVerificationLink('tok')).toBe('https://app.wiez.test/email/verify#token=tok');
    expect(buildPasswordResetLink('tok', { mobile: true })).toBe(
      'https://app.wiez.test/email/reset#token=tok',
    );
  });

  describe('mobile password reset links', () => {
    it('use the HTTPS bridge when known and otherwise keep the web fallback', () => {
      expect(buildPasswordResetLink('tok', { mobile: true, bridgeBaseUrl: 'https://api.wiez.test/' }))
        .toBe('https://api.wiez.test/auth/app-link/reset-password#token=tok');
      resetEnv({ MOBILE_APP_URL: 'wiezmobile://' });
      expect(buildPasswordResetLink('tok', { mobile: true }))
        .toBe('https://app.wiez.test/email/reset#token=tok');
    });

    it('ignores a malformed bridge base carrying its own key', () => {
      expect(buildPasswordResetLink('tok', {
        mobile: true,
        bridgeBaseUrl: '"APP_PUBLIC_URL=https://api.wiez.test"',
      })).toBe('https://app.wiez.test/email/reset#token=tok');
    });

    it('rejects a WEB_APP_URL that carries its own key', () => {
      resetEnv({ WEB_APP_URL: 'WEB_APP_URL=https://app.wiez.test' });
      expect(buildEmailVerificationLink('tok')).toBe(
        'http://localhost:3000/email/verify#token=tok',
      );
    });
  });

  describe('open-in-app bridge page', () => {
    function executeBridge(hash: string, legacy?: string, agent='Android') {
      const html=buildAppLinkBridgeHtml('reset-password',{token:legacy});
      const script=html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
      const location={hash,pathname:'/auth/app-link/reset-password',href:'',replace:jest.fn()};
      const history={state:{},replaceState:jest.fn()};
      const elements={'web-reset':{href:'',hidden:false},'open-app':{hidden:false,addEventListener:jest.fn()},'invalid-link':{hidden:true}};
      const timers:Array<()=>void>=[];
      runInNewContext(script!,{URLSearchParams,window:{location,history},navigator:{userAgent:agent},document:{hidden:false,visibilityState:'visible',getElementById:(id:keyof typeof elements)=>elements[id]},setTimeout:(cb:()=>void)=>timers.push(cb)});
      return {html,location,history,elements,timers};
    }
    it('reads a fragment locally and hands off to the legacy installed app without an HTTP token request',()=>{
      const {html,location,history,elements,timers}=executeBridge('#token=tok');
      expect(html).not.toContain('#token=tok');
      expect(history.replaceState).toHaveBeenCalledWith({},'','/auth/app-link/reset-password');
      expect(location.href).toContain('intent://reset-password/tok?token=tok#Intent;scheme=wiezmobile;package=com.wiez.wiez;');
      expect(location.href).toContain('S.browser_fallback_url='+encodeURIComponent('https://app.wiez.test/email/reset#token=tok'));
      expect(elements['web-reset'].href).toBe('https://app.wiez.test/email/reset#token=tok');
      timers[0]();
      expect(location.replace).toHaveBeenCalledWith('https://app.wiez.test/email/reset#token=tok');
    });
    it('preserves old query links and uses the same scrubbed fragment browser fallback',()=>{
      const {location,history,elements}=executeBridge('','old-fixture','iOS');
      expect(location.href).toBe('wiezmobile://reset-password/old-fixture?token=old-fixture');
      expect(elements['web-reset'].href).toBe('https://app.wiez.test/email/reset#token=old-fixture');
      expect(history.replaceState).toHaveBeenCalledTimes(1);
    });
    it('rejects conflicts and absent tokens without app or browser navigation',()=>{
      for(const [hash,legacy] of [['#token=a&token=b',undefined],['#token=a','b'],['',undefined]] as const){
        const {location,elements,timers}=executeBridge(hash,legacy);
        expect(location.href).toBe(''); expect(timers).toHaveLength(0);
        expect(elements['web-reset'].hidden).toBe(true); expect(elements['invalid-link'].hidden).toBe(false);
      }
    });
    it('keeps a configured HTTPS mobile origin from receiving a new query token',()=>{
      resetEnv({MOBILE_APP_URL:'https://links.wiez.test/'});
      const {location,elements}=executeBridge('#token=a%2F%2B');
      expect(location.href).toContain('intent://reset-password/a%2F%2B#Intent;scheme=wiezmobile;');
      expect(elements['web-reset'].href).toBe('https://app.wiez.test/email/reset#token=a%2F%2B');
    });
  });

  it('builds the public email change confirmation route', () => {
    expect(buildEmailChangeConfirmationLink('email token/+')).toBe(
      'https://app.wiez.test/change-email/confirm#token=email%20token%2F%2B',
    );
  });

  it('sanitizes next paths to same-app absolute paths only', () => {
    expect(sanitizeAuthNextPath('/profile')).toBe('/profile');
    expect(sanitizeAuthNextPath(' /settings?tab=account-security ')).toBe(
      '/settings?tab=account-security',
    );
    expect(sanitizeAuthNextPath('')).toBeNull();
    expect(sanitizeAuthNextPath('profile')).toBeNull();
    expect(sanitizeAuthNextPath('//evil.com')).toBeNull();
    expect(sanitizeAuthNextPath('https://evil.com/profile')).toBeNull();
    expect(sanitizeAuthNextPath('http://evil.com/profile')).toBeNull();
  });

  it('rejects next paths a browser would read as another site', () => {
    for (const attack of [
      '/\\evil.com',
      '/\\/evil.com',
      '/\t/evil.com',
      '/\n/evil.com',
      '/\r/evil.com',
      '///evil.com',
      'javascript:alert(1)',
    ]) {
      expect(sanitizeAuthNextPath(attack)).toBeNull();
    }
  });

  it('keeps a same-site next path as the parser reads it', () => {
    expect(sanitizeAuthNextPath('/orders/abc?tab=open#top')).toBe(
      '/orders/abc?tab=open#top',
    );
    expect(sanitizeAuthNextPath('/a/../profile')).toBe('/profile');
    expect(sanitizeAuthNextPath('/%2F%2Fevil.com')).toBe('/%2F%2Fevil.com');
    expect(sanitizeAuthNextPath('/%00/evil.com')).toBe('/%00/evil.com');
  });

  describe('bridge base never comes from request headers outside local dev', () => {
    const forged = {
      host: 'evil.example',
      protocol: 'https',
      forwardedProto: 'https',
    };

    it('ignores a forged host on SIT and production', () => {
      for (const APP_ENV of ['sit', 'production']) {
        resetEnv({ APP_ENV, APP_PUBLIC_URL: undefined });
        expect(resolveMobileAppBridgeBaseUrl(forged)).toBe('');
      }
    });

    it('uses the configured public URL whatever the request says', () => {
      resetEnv({ APP_ENV: 'sit', APP_PUBLIC_URL: 'https://api.wiez.test' });
      expect(resolveMobileAppBridgeBaseUrl(forged)).toBe(
        'https://api.wiez.test',
      );
    });

    it('sends a forged-host mobile reset to the web link, not the forged host', () => {
      resetEnv({ APP_ENV: 'sit', APP_PUBLIC_URL: undefined });
      const link = buildPasswordResetLink('tok', {
        mobile: true,
        bridgeBaseUrl: resolveMobileAppBridgeBaseUrl(forged),
      });
      expect(link).toBe('https://app.wiez.test/email/reset#token=tok');
    });

    it('still derives the LAN host in local development', () => {
      resetEnv({ APP_PUBLIC_URL: undefined });
      expect(resolveMobileAppBridgeBaseUrl({ host: '192.168.1.5:3040' })).toBe(
        'http://192.168.1.5:3040',
      );
    });
  });
});

import { AuthController } from './auth.controller';

describe('Legacy email verification link', () => {
  it('redirects an HTML navigation with an eligible token without consulting auth', () => {
    const verifyEmailByToken = jest.fn();
    const controller = Object.assign(Object.create(AuthController.prototype), {
      authService: { verifyEmailByToken },
    }) as AuthController;
    const response = { set: jest.fn().mockReturnThis(), redirect: jest.fn() };
    const token = 'b'.repeat(59);

    controller.redirectLegacyVerificationGet(token, {
      headers: { accept: 'text/html,application/xhtml+xml' },
    } as any, response as any);

    expect(verifyEmailByToken).not.toHaveBeenCalled();
    expect(response.redirect).toHaveBeenCalledWith(302, expect.any(String));
    const [, target] = response.redirect.mock.calls[0];
    expect(new URL(target).pathname).toBe('/email/verify');
    expect(new URL(target).hash).toBe('#token=' + token);
    expect(response.set).toHaveBeenCalledWith(expect.objectContaining({ 'Cache-Control': 'no-store' }));
  });

  it.each([
    { token: 'b'.repeat(59), accept: 'application/json, text/plain, */*' },
    { token: undefined, accept: 'text/html' },
  ])('does not write or report success to an unsupported legacy GET client', ({ token, accept }) => {
    const verifyEmailByToken = jest.fn();
    const controller = Object.assign(Object.create(AuthController.prototype), {
      authService: { verifyEmailByToken },
    }) as AuthController;
    const response = { set: jest.fn().mockReturnThis(), redirect: jest.fn() };

    expect(() => controller.redirectLegacyVerificationGet(token, {
      headers: { accept },
    } as any, response as any)).toThrow(/verification link/);
    expect(verifyEmailByToken).not.toHaveBeenCalled();
    expect(response.redirect).not.toHaveBeenCalled();
  });

  it('only redirects to the browser; a link preview cannot consume the token', () => {
    const verifyEmailByToken = jest.fn();
    const controller = Object.assign(Object.create(AuthController.prototype), {
      authService: { verifyEmailByToken },
    }) as AuthController;
    const response = { set: jest.fn().mockReturnThis(), redirect: jest.fn() };

    controller.redirectLegacyEmailVerification('test-token', '/profile', response as any);

    expect(verifyEmailByToken).not.toHaveBeenCalled();
    expect(response.set).toHaveBeenCalledWith({
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    });
    expect(response.redirect).toHaveBeenCalledWith(
      302,
      expect.stringMatching(/\/email\/verify#token=test-token&next=%2Fprofile$/),
    );
  });
});

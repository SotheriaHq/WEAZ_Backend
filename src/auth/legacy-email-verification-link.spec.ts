import { AuthController } from './auth.controller';

describe('Legacy email verification link', () => {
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

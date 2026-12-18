import * as crypto from 'crypto';
import { AuthService } from './auth.service';

describe('AuthService.hashResetToken', () => {
  it('produit un sha256 hex déterministe, différent du jeton', () => {
    const token = crypto.randomBytes(32).toString('hex');
    const h = AuthService.hashResetToken(token);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(h).not.toBe(token);
    expect(AuthService.hashResetToken(token)).toBe(h);
    expect(AuthService.hashResetToken(token + 'x')).not.toBe(h);
  });
});

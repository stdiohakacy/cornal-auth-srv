import { RecoveryCodeHasher } from './recovery-codes.js';

describe('RecoveryCodeHasher', () => {
  const hasher = new RecoveryCodeHasher('k'.repeat(32));

  it('generates 10 distinct codes in xxxxx-xxxxx form', () => {
    const codes = hasher.generate(10);

    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) expect(code).toMatch(/^[a-z2-7]{5}-[a-z2-7]{5}$/);
  });

  it('normalizes recovery code input', () => {
    const stored = hasher.hash('abcde-fghij');

    for (const spelling of ['ABCDE-FGHIJ', 'abcdefghij', ' abcde fghij ']) {
      expect(hasher.hash(spelling).equals(stored)).toBe(true);
    }
    expect(hasher.hash('abcde-fghik').equals(stored)).toBe(false);
  });

  it('depends on the server key', () => {
    const other = new RecoveryCodeHasher('o'.repeat(32));

    expect(other.hash('abcde-fghij').equals(hasher.hash('abcde-fghij'))).toBe(
      false,
    );
  });
});

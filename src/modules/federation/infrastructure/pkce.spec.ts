import { nodeOidcSecrets } from './pkce.js';

describe('nodeOidcSecrets', () => {
  it('derives the S256 challenge of RFC 7636 Appendix B', () => {
    expect(
      nodeOidcSecrets.challengeOf(
        'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
      ),
    ).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });

  it('random() is 32 bytes of base64url (43 chars), never repeated', () => {
    const a = nodeOidcSecrets.random();

    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(nodeOidcSecrets.random()).not.toBe(a);
  });

  it('hash() is hex sha256', () => {
    expect(nodeOidcSecrets.hash('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });
});

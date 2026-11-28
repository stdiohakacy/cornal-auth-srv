import { isFailClosed, normalizePath } from './feed-policy.js';

describe('feed policy', () => {
  const prefixes = ['/admin', '/finance'];

  it('normalizes paths before matching fail-closed prefixes', () => {
    for (const path of [
      '/admin',
      '/admin/',
      '/admin/x?y=1',
      '//admin/x',
      '/Admin/x',
      '/%61dmin/x',
      '/admin#frag',
      '/finance/invoices',
    ]) {
      expect({ path, closed: isFailClosed(path, prefixes) }).toEqual({
        path,
        closed: true,
      });
    }
    for (const path of ['/administrator', '/orders', '/', '/finances']) {
      expect({ path, closed: isFailClosed(path, prefixes) }).toEqual({
        path,
        closed: false,
      });
    }
  });

  it('keeps an undecodable path as-is instead of throwing', () => {
    expect(normalizePath('/admin/%E0%A4%A')).toBe('/admin/%e0%a4%a');
  });
});

import type { ArgumentsHost } from '@nestjs/common';
import { RequestContext } from '../request-context/request-context.js';
import { AppExceptionFilter } from './app-exception.filter.js';

describe('AppExceptionFilter', () => {
  it('rethrows outside HTTP instead of writing an HTTP response', () => {
    const filter = new AppExceptionFilter(new RequestContext());
    const switchToHttp = vi.fn<() => unknown>();
    const host = {
      getType: () => 'rpc',
      switchToHttp,
    } as unknown as ArgumentsHost;
    const error = new Error('rpc failure');

    expect(() => filter.catch(error, host)).toThrow(error);
    expect(switchToHttp).not.toHaveBeenCalled();
  });

  it('a database outage is a 503 with Retry-After, not a 500', () => {
    const filter = new AppExceptionFilter(new RequestContext());
    const res = {
      headers: {} as Record<string, string>,
      body: undefined as unknown,
      statusCode: 0,
      getHeader: () => undefined,
      setHeader(name: string, value: string) {
        this.headers[name.toLowerCase()] = value;
      },
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      type() {
        return this;
      },
      json(body: unknown) {
        this.body = body;
        return this;
      },
    };
    const host = {
      getType: () => 'http',
      switchToHttp: () => ({
        getRequest: () => ({ originalUrl: '/auth/login' }),
        getResponse: () => res,
      }),
    } as unknown as ArgumentsHost;

    filter.catch(
      Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), {
        code: 'ECONNREFUSED',
      }),
      host,
    );

    expect(res.statusCode).toBe(503);
    expect(res.headers['retry-after']).toBe('1');
    expect(res.body).toMatchObject({ code: 'COMMON.SERVICE_UNAVAILABLE' });
  });
});

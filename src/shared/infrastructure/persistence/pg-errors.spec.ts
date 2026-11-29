import { QueryFailedError } from 'typeorm';
import { isDatabaseUnavailable } from './pg-errors.js';

const queryFailed = (driver: { code?: string; message: string }) =>
  new QueryFailedError(
    'SELECT 1',
    [],
    Object.assign(new Error(driver.message), driver),
  );
const withCode = (code: string, message = code) =>
  Object.assign(new Error(message), { code });

describe('isDatabaseUnavailable', () => {
  it('recognises the shapes seen when PostgreSQL stops or is unreachable', () => {
    for (const error of [
      queryFailed({
        code: '57P01',
        message: 'terminating connection due to administrator command',
      }),
      queryFailed({ message: 'Connection terminated unexpectedly' }),
      withCode('ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:5432'),
      withCode('ETIMEDOUT'),
      new Error('timeout exceeded when trying to connect'),
      queryFailed({
        code: '57P03',
        message: 'the database system is starting up',
      }),
      queryFailed({ code: '08006', message: 'connection failure' }),
      // TypeORM may wrap the driver error one level down
      Object.assign(new Error('transaction failed'), {
        cause: withCode('ECONNREFUSED'),
      }),
    ])
      expect(isDatabaseUnavailable(error)).toBe(true);
  });

  it('does not treat query and constraint errors as an outage', () => {
    for (const error of [
      queryFailed({ code: '23505', message: 'duplicate key value' }),
      queryFailed({ code: '42P01', message: 'relation does not exist' }),
      new Error('something else'),
      'not an error',
      undefined,
    ])
      expect(isDatabaseUnavailable(error)).toBe(false);
  });
});

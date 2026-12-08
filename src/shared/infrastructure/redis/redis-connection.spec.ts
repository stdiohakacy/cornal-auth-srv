import { redisOptionsFrom } from './redis-connection.js';

describe('redisOptionsFrom', () => {
  it('without sentinels → the plain URL', () => {
    expect(redisOptionsFrom({ REDIS_URL: 'redis://localhost:6379/2' })).toEqual(
      {
        url: 'redis://localhost:6379/2',
      },
    );
  });

  it('with sentinels → sentinel options; db and password come from REDIS_URL', () => {
    expect(
      redisOptionsFrom({
        REDIS_URL: 'redis://:s3cret@ignored-host:6379/3',
        REDIS_SENTINELS: 'sentinel-0:26379, sentinel-1:26379,sentinel-2',
        REDIS_SENTINEL_NAME: 'auth',
      }),
    ).toEqual({
      options: {
        sentinels: [
          { host: 'sentinel-0', port: 26379 },
          { host: 'sentinel-1', port: 26379 },
          { host: 'sentinel-2', port: 26379 },
        ],
        name: 'auth',
        db: 3,
        password: 's3cret',
      },
    });
  });
});

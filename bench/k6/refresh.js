// Refresh at 250 RPS for 60s. Each VU owns one refresh chain (tokens minted by the runner) and
// rotates it sequentially, so no request races its own sibling (no 409 by construction).
import http from 'k6/http';
import exec from 'k6/execution';
import { check } from 'k6';
import { SharedArray } from 'k6/data';

const tokens = new SharedArray('tokens', () =>
  JSON.parse(open('/results/refresh-tokens.json')),
);
let current; // this VU's latest refresh token

export const options = {
  scenarios: {
    refresh: {
      executor: 'constant-arrival-rate',
      rate: 250,
      timeUnit: '1s',
      duration: '60s',
      preAllocatedVUs: 200,
      maxVUs: 400, // = REFRESH_SESSIONS in run-auth-bench.mjs
    },
  },
  thresholds: {
    http_req_duration: ['p(99)<100'],
    http_req_failed: ['rate<0.001'],
  },
  summaryTrendStats: ['avg', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

export default function () {
  current ??= tokens[(exec.vu.idInTest - 1) % tokens.length];
  const i = exec.scenario.iterationInTest;
  const res = http.post(
    `${__ENV.BASE_URL}/auth/refresh`,
    JSON.stringify({ refreshToken: current }),
    {
      headers: {
        'content-type': 'application/json',
        'x-client-type': 'mobile',
        'x-forwarded-for': `10.${Math.floor(i / 62_500) % 250}.${Math.floor(i / 250) % 250}.${(i % 250) + 1}`,
      },
    },
  );
  if (check(res, { 'status 200': (r) => r.status === 200 }))
    current = res.json('refreshToken');
}

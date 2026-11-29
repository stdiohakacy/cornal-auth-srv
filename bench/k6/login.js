// Login at 150 RPS for 60s (SD: p99 < 300 ms). Reported, not gated: one laptop runs everything.
// Every request comes from its own synthetic client IP and the users rotate, so the per-IP and
// per-email limits never trigger: this measures Argon2 + the login path, not the limiter.
import http from 'k6/http';
import exec from 'k6/execution';
import { check } from 'k6';
import { SharedArray } from 'k6/data';

const users = new SharedArray('users', () => JSON.parse(open('/results/users.json')));
const PASSWORD = 'bench-password-correct-horse';

export const options = {
  scenarios: {
    login: {
      executor: 'constant-arrival-rate',
      rate: 150,
      timeUnit: '1s',
      duration: '60s',
      preAllocatedVUs: 100,
      maxVUs: 400,
    },
  },
  thresholds: {
    http_req_duration: ['p(99)<300'],
    http_req_failed: ['rate<0.001'],
  },
  summaryTrendStats: ['avg', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

export const ipOf = (i) =>
  `10.${Math.floor(i / 62_500) % 250}.${Math.floor(i / 250) % 250}.${(i % 250) + 1}`;

export default function () {
  const i = exec.scenario.iterationInTest;
  const res = http.post(
    `${__ENV.BASE_URL}/auth/login`,
    JSON.stringify({ email: users[i % users.length], password: PASSWORD }),
    {
      headers: {
        'content-type': 'application/json',
        'x-client-type': 'mobile',
        'x-forwarded-for': ipOf(i),
      },
    },
  );
  check(res, { 'status 200': (r) => r.status === 200 });
}

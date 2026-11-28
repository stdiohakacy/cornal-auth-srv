// Shared k6 options: 10k requests/s for 30s against one URL with one bearer token.
import http from 'k6/http';
import { check } from 'k6';

export const scenario = {
  executor: 'constant-arrival-rate',
  rate: 10000,
  timeUnit: '1s',
  duration: '30s',
  preAllocatedVUs: 200,
  maxVUs: 1000,
};

export function hit(url) {
  const res = http.get(url, {
    headers: { authorization: `Bearer ${__ENV.TOKEN}` },
  });
  check(res, { 'status 200': (r) => r.status === 200 });
}

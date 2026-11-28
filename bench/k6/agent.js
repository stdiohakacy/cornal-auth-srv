// The authz-agent alone (TCP): the SD target is p99 < 30ms at 10k RPS (expected ~2ms).
import { hit, scenario } from './common.js';

export const options = {
  scenarios: { agent: scenario },
  thresholds: {
    http_req_duration: ['p(99)<30'],
    http_req_failed: ['rate<0.001'],
    checks: ['rate>0.999'],
  },
};

export default function () {
  hit('http://authz-agent-tcp:9191/orders');
}

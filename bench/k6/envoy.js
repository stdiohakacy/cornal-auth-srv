// Whole hop: Envoy → ext_authz over UDS → agent → echo upstream. Reported, not gated.
import { hit, scenario } from './common.js';

export const options = {
  scenarios: { envoy: scenario },
  thresholds: {
    http_req_duration: ['p(99)<30'],
    checks: ['rate>0.999'],
  },
};

export default function () {
  hit('http://envoy:8080/orders');
}

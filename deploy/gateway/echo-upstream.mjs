// Stand-in for a downstream service behind the gateway: answers with what it received.
import { createServer } from 'node:http';

createServer((req, res) => {
  const body = JSON.stringify({
    method: req.method,
    path: req.url,
    headers: req.headers,
  });
  res.writeHead(200, { 'content-type': 'application/json' }).end(body);
}).listen(8080);

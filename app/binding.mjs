import { request } from 'node:http';

// Connect to the private Docker network; never derive the destination or
// origin headers from the incoming Host, forwarded headers or query string.
export function blogBinding(token, host = 'blog-backend-1', port = 8080) {
  return function blog(search, body) {
    if (search && !search.startsWith('?')) throw Error('Invalid query');
    return new Promise((resolve, reject) => {
      const requestBody = Buffer.from(body, 'utf8');
      const req = request({
        host, port, method: 'POST', path: '/api/wechat/mp' + search,
        signal: AbortSignal.timeout(3650),
        headers: {
          Host: 'origin.imsuk.cn',
          'X-Origin-Auth': token,
          'Content-Type': 'text/xml; charset=UTF-8',
          'Content-Length': requestBody.length,
        },
      }, (res) => {
        const chunks = [];
        let size = 0;
        res.on('error', reject);
        res.on('data', chunk => {
          size += chunk.length;
          if (size > 128 * 1024) res.destroy(Error('Long response'));
          else chunks.push(chunk);
        });
        res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', reject);
      req.end(requestBody);
    });
  };
}

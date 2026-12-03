import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';

const [filename, setting = '0'] = process.argv.slice(2);
const port = Number(setting);
if (!filename || !Number.isInteger(port) || port < 0 || port > 65535) throw new Error('需要资料路径和有效端口');
const input = JSON.parse(await readFile(filename, 'utf8'));

function reply(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  if (url.pathname === '/observations' && request.method === 'GET') {
    const stream = url.searchParams.get('stream');
    const cursor = url.searchParams.get('cursor') ?? '0';
    const size = url.searchParams.get('size') ?? '50';
    const events = stream && Object.hasOwn(input, stream) && input[stream];
    const start = Number(cursor);
    const limit = Number(size);
    if (!Array.isArray(events) || !/^\d+$/.test(cursor) || !/^\d+$/.test(size) ||
        !Number.isSafeInteger(start) || start > events.length || limit < 1 || limit > 100) {
      reply(response, 400, { error: '来件流或游标范围错误' });
      return;
    }
    const records = events.slice(start, start + limit);
    const next = start + records.length;
    reply(response, 200, { records, next, complete: next === events.length });
    return;
  }
  if (url.pathname === '/receipt' && request.method === 'POST') {
    try {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of request) {
        bytes += chunk.length;
        if (bytes > 64 * 1024) throw new Error('报文过长');
        chunks.push(chunk);
      }
      const wire = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!wire || Array.isArray(wire) || typeof wire !== 'object' ||
          typeof wire.id !== 'string' || !wire.id || !Object.hasOwn(wire, 'payload')) {
        throw new Error('缺少 id 或 payload');
      }
      console.log(JSON.stringify({ received: wire }));
      reply(response, 202, { id: wire.id, kind: 'received' });
    } catch (error) {
      reply(response, 400, { error: error.message });
    }
    return;
  }
  reply(response, 404, { error: '无此地址' });
});
server.listen(port, '127.0.0.1', () => console.log(JSON.stringify({ port: server.address().port })));


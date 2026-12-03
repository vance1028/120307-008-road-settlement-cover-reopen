// 回填交接与车道开放办理窗口。
//
// 用法：node tools/backfill-office.mjs <来件终端地址> [本机端口]
//   来件终端地址即 tools/local-site.mjs 启动后打印的 http://127.0.0.1:端口。
//
// 新建工程经仓库本地来件协议办理：先 POST /receipt 申报来件，再从
// GET /observations 拉取全部资料流建账。本窗口只办理与记录，不控制实际
// 交通设施；现场隔离与开放以道路岗位事实（traffic、dividers 流）为准。

import { createServer } from 'node:http';
import { BackfillProject, OfficeError, STREAM_NAMES } from '../src/office.mjs';

const [terminal, setting = '0'] = process.argv.slice(2);
const port = Number(setting);
let base = null;
try { base = new URL(terminal).origin; } catch { /* 地址无效 */ }
if (!base || !Number.isInteger(port) || port < 0 || port > 65535) throw new Error('需要来件终端地址和有效端口');

const projects = new Map();

function reply(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
}

async function readBody(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 64 * 1024) throw new OfficeError('报文过长', [], 400);
    chunks.push(chunk);
  }
  try {
    const wire = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (!wire || Array.isArray(wire) || typeof wire !== 'object') throw new Error('不是对象');
    return wire;
  } catch {
    throw new OfficeError('报文不是有效 JSON 对象', [], 400);
  }
}

// 从来件终端分页拉完一个资料流；游标只反映传输位置。
async function pullStream(stream) {
  const records = [];
  let cursor = 0;
  for (;;) {
    const response = await fetch(`${base}/observations?stream=${stream}&cursor=${cursor}&size=100`);
    if (!response.ok) throw new OfficeError(`终端流 ${stream} 读取失败`, [], 502);
    const page = await response.json();
    records.push(...page.records);
    cursor = page.next;
    if (page.complete) return records;
  }
}

// 向终端投递来件；202 回执仅证明字节已收到。
async function fileDocument(id, payload) {
  try {
    const response = await fetch(`${base}/receipt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, payload }),
    });
    return response.status === 202;
  } catch {
    return false;
  }
}

const ACTIONS = {
  instruments: (project, body) => project.updateInstruments(body.readings),
  references: (project, body) => project.registerReferences(body.references),
  dividers: (project, body) => project.updateDividers(body.dividers),
  receive: (project, body) => project.receive(body),
  recompaction: (project, body) => project.applyRecompaction(body),
  issue: (project, body) => project.issue(body),
  lift: (project, body) => project.lift(body),
  reopen: (project, body) => project.reopen(body),
  'barrier-confirm': (project, body) => project.confirmBarrier(body),
};

const server = createServer(async (request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  const parts = url.pathname.split('/').filter(Boolean);
  try {
    // 新建回填工程：拉流建账后经本地来件协议申报，收讫才立项。
    if (request.method === 'POST' && parts.length === 1 && parts[0] === 'projects') {
      const body = await readBody(request);
      if (typeof body.id !== 'string' || !body.id) throw new OfficeError('缺少工程 id', [], 400);
      if (projects.has(body.id)) throw new OfficeError('工程已存在', [body.id]);
      const streams = Object.fromEntries(await Promise.all(STREAM_NAMES.map(async name => [name, await pullStream(name)])));
      const project = new BackfillProject(body.id, streams);
      const filed = await fileDocument(body.id, {
        type: 'backfill-project', project: body.id,
        streams: Object.fromEntries(STREAM_NAMES.map(name => [name, streams[name].length])),
      });
      if (!filed) throw new OfficeError('新建来件未获终端收讫', [], 502);
      projects.set(body.id, project);
      reply(response, 201, project.status());
      return;
    }
    if (parts[0] === 'projects' && parts.length >= 2) {
      const project = projects.get(parts[1]);
      if (!project) {
        reply(response, 404, { error: '无此工程' });
        return;
      }
      if (request.method === 'GET' && parts.length === 3 && parts[2] === 'status') {
        reply(response, 200, project.status());
        return;
      }
      if (request.method === 'GET' && parts.length === 3 && parts[2] === 'dispatch') {
        reply(response, 200, project.dispatch());
        return;
      }
      if (request.method === 'GET' && parts.length === 4 && parts[2] === 'credentials') {
        const view = project.credentialView(parts[3]);
        if (!view) {
          reply(response, 404, { error: '无此凭据' });
          return;
        }
        reply(response, 200, view);
        return;
      }
      if (request.method === 'GET' && parts.length === 3 && parts[2] === 'entry') {
        const from = url.searchParams.get('from');
        const lane = url.searchParams.get('lane');
        const load = url.searchParams.get('load');
        if (!from || !lane || !load) throw new OfficeError('进入判定需要 from、lane、load', [], 400);
        reply(response, 200, project.entry({ from, lane, load }));
        return;
      }
      if (request.method === 'POST' && parts.length === 3 && ACTIONS[parts[2]]) {
        const body = await readBody(request);
        const result = ACTIONS[parts[2]](project, body);
        // 办理结果向终端报备（尽力而为，回执仅证明字节收到）
        const filed = await fileDocument(`${parts[1]}:${parts[2]}:${project.seq}`, {
          type: `office-${parts[2]}`, project: parts[1], result,
        });
        reply(response, 200, { ...(Array.isArray(result) ? { result } : result), filed });
        return;
      }
    }
    reply(response, 404, { error: '无此地址' });
  } catch (error) {
    if (error instanceof OfficeError) {
      reply(response, error.status, { error: error.message, reasons: error.reasons });
    } else {
      console.error(error);
      reply(response, 500, { error: '窗口内部错误' });
    }
  }
});
server.listen(port, '127.0.0.1', () => console.log(JSON.stringify({ port: server.address().port })));

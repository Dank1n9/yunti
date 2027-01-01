import net from 'node:net';
import dgram from 'node:dgram';
import { bridgeTcp } from './bridge.js';
import { PROTO } from './mux.js';
import { log, warn, describeError } from './util.js';

/**
 * 本地端口转发：本地 listen ↔ 通过 yunti 到 agent 的 target
 * --proto tcp（默认）或 udp
 */
export function startForward(connector, { listenHost, listenPort, target, proto = 'tcp' }) {
  if (proto === 'udp') return startUdpForward(connector, listenHost, listenPort, target);
  return startTcpForward(connector, listenHost, listenPort, target);
}

function startTcpForward(connector, host, port, target) {
  const server = net.createServer({ allowHalfOpen: true }, async (socket) => {
    socket.on('error', () => {});
    const from = `${socket.remoteAddress}:${socket.remotePort}`;
    let stream;
    try {
      stream = await connector.openStream({ proto: PROTO.TCP, target });
    } catch (e) {
      log(`[forward] ${from} 打开失败：${describeError(e)}`);
      try { socket.destroy(); } catch {}
      return;
    }
    log(`[forward] ${from} → ${target}（${stream.link.kind}）`);
    bridgeTcp(stream, socket);
  });
  server.on('error', (e) => {
    console.error(`端口转发监听失败：${describeError(e)}`);
    process.exitCode = 1;
  });
  server.listen(port, host, () => log(`端口转发（TCP）已监听 ${host}:${port} → ${target}`));
  return server;
}

function startUdpForward(connector, host, port, target) {
  const udp = dgram.createSocket(net.isIPv6(host) ? 'udp6' : 'udp4');
  const flows = new Map(); // 来源地址 → flow

  udp.on('message', (msg, rinfo) => {
    const key = `${rinfo.address}:${rinfo.port}`;
    let flow = flows.get(key);
    if (!flow) {
      flow = { stream: null, queue: [], last: Date.now(), clientAddr: rinfo };
      flows.set(key, flow);
      connector.openStream({ proto: PROTO.UDP, target }).then((stream) => {
        flow.stream = stream;
        stream.on('data', (data) => {
          flow.last = Date.now();
          try { udp.send(data, flow.clientAddr.port, flow.clientAddr.address); } catch {}
        });
        const endFlow = () => {
          if (flows.get(key) === flow) flows.delete(key);
        };
        stream.on('close', endFlow);
        stream.on('abort', endFlow);
        stream.on('end', endFlow);
        for (const q of flow.queue.splice(0)) stream.sendData(q).catch(() => {});
      }).catch((e) => {
        flows.delete(key);
        log(`[forward] ${key} 打开 UDP 失败：${describeError(e)}`);
      });
    }
    flow.last = Date.now();
    flow.clientAddr = rinfo;
    if (flow.stream) {
      flow.stream.sendData(msg).catch(() => {});
    } else {
      flow.queue.push(msg);
      if (flow.queue.length > 64) flow.queue.shift();
    }
  });
  udp.on('error', (e) => {
    console.error(`UDP 端口转发错误：${describeError(e)}`);
    process.exitCode = 1;
  });
  udp.bind(port, host, () => log(`端口转发（UDP）已监听 ${host}:${port} → ${target}`));

  const idle = setInterval(() => {
    const now = Date.now();
    for (const [k, f] of flows) {
      if (now - f.last > 60000) {
        try { f.stream?.abort(); } catch {}
        flows.delete(k);
      }
    }
  }, 10000);
  return udp;
}

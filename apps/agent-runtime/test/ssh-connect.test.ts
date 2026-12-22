import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Server as SshServer, utils } from "ssh2";
import type { ServerInfo } from "@qone/protocol";
import { connect, exec, openSocket, SshPool } from "../src/servers/ssh";
import { ServerRegistry } from "../src/servers/server-registry";

function listen(server: net.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject).listen(0, "127.0.0.1", () => {
      resolve((server.address() as net.AddressInfo).port);
    });
  });
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 200);
    server.close(() => { clearTimeout(timer); resolve(); });
  });
}

test("openSocket pauses winner immediately so an instant SSH banner is never lost across async handoff", async () => {
  const banner = "SSH-2.0-OpenSSH_9.9_banner_preserved\r\n";
  const server = net.createServer((socket) => {
    socket.write(banner);
  });
  const port = await listen(server);
  try {
    const sock = await openSocket("127.0.0.1", port, { staggerMs: 500, maxAttempts: 2, deadlineMs: 2_000 });
    // 模拟 connect() 交接给 ssh2 前的事件循环延迟
    await Bun.sleep(40);
    const received = await new Promise<string>((resolve) => {
      sock.once("data", (chunk: Buffer) => resolve(chunk.toString("utf8")));
      sock.resume();
    });
    expect(received).toBe(banner);
    sock.destroy();
  } finally {
    await closeServer(server);
  }
});

test("openSocket caps concurrent attempts and rejects cleanly on refused ports", async () => {
  const probe = net.createServer();
  const unusedPort = await listen(probe);
  await closeServer(probe);
  await expect(openSocket("127.0.0.1", unusedPort, { staggerMs: 20, maxAttempts: 3, deadlineMs: 1_000 })).rejects.toThrow();
});

test("connect recovers automatically when the first TCP flow stalls during SSH handshake", async () => {
  const hostPair = utils.generateKeyPairSync("ed25519");
  const userPair = utils.generateKeyPairSync("ed25519");
  const parsedUserKey = utils.parseKey(userPair.public);
  if (parsedUserKey instanceof Error) throw parsedUserKey;
  const expectedPub = parsedUserKey.getPublicSSH();

  const sshServer = new SshServer({ hostKeys: [hostPair.private] }, (client) => {
    client.on("authentication", (ctx) => {
      if (ctx.method === "publickey" && ctx.key.data.equals(expectedPub)) ctx.accept();
      else ctx.reject(["publickey"]);
    });
    client.on("ready", () => {
      client.on("session", (accept) => {
        const session = accept();
        session.on("exec", (acceptExec) => {
          const stream = acceptExec();
          stream.write("ok");
          stream.exit(0);
          stream.end();
        });
      });
    });
  });
  const sshPort = await listen(sshServer as unknown as net.Server);

  // 前端代理：第 1 条连接接受 TCP 后故意黑洞不转发（复现首云握手超时），第 2 条正常转发给真实 sshServer
  let incoming = 0;
  const sockets: net.Socket[] = [];
  const proxy = net.createServer((clientSock) => {
    incoming += 1;
    sockets.push(clientSock);
    if (incoming === 1) return;
    const upstream = net.connect({ host: "127.0.0.1", port: sshPort });
    sockets.push(upstream);
    clientSock.pipe(upstream).pipe(clientSock);
    clientSock.on("error", () => upstream.destroy());
    upstream.on("error", () => clientSock.destroy());
  });
  const proxyPort = await listen(proxy);

  try {
    const client = await connect(
      { host: "127.0.0.1", port: proxyPort, username: "root" },
      { privateKey: userPair.private },
      undefined,
      undefined,
      { readyTimeoutMs: 300, handshakeAttempts: 2, staggerMs: 500 },
    );
    expect(incoming).toBe(2);
    client.end();
  } finally {
    for (const socket of sockets) socket.destroy();
    await closeServer(proxy);
    await closeServer(sshServer as unknown as net.Server);
  }
});

test("testing a server makes a fresh SSH connection without disconnecting the pooled client", async () => {
  let connections = 0;
  let exitCode = 0;
  const ssh = new SshServer({ hostKeys: [utils.generateKeyPairSync("ed25519").private] }, (client) => {
    connections++;
    client.on("error", () => {});
    client.on("authentication", (ctx) => ctx.accept());
    client.on("session", (accept) => accept().on("exec", (start) => {
      const stream = start();
      stream.write("test system");
      stream.exit(exitCode);
      stream.end();
    }));
  });
  const port = await listen(ssh as unknown as net.Server);
  const server: ServerInfo = { id: "test", host: "127.0.0.1", port, name: "local", username: "test", auth: { kind: "agent" }, status: "offline", createdAt: 0 };
  let list = [server];
  const pool = new SshPool(() => {});
  const registry = new ServerRegistry({ get: () => list, set: (_key: string, value: ServerInfo[]) => { list = value; } } as never, pool);
  try {
    const active = await pool.get(server);
    expect(await registry.test(server.id)).toMatchObject({ status: "ready", system: "test system" });
    expect(connections).toBe(2);
    exitCode = 1;
    expect((await registry.test(server.id)).status).toBe("error");
    registry.update(server.id, { hostKey: "different" });
    expect((await registry.test(server.id)).status).toBe("host-key-changed");
    expect(await pool.get(server)).toBe(active);
    exitCode = 0;
    expect((await exec(active, "echo ok")).exit_code).toBe(0);
  } finally {
    pool.dropAll();
    await closeServer(ssh as unknown as net.Server);
  }
});

test("connect and SshPool reject promptly when peer closes silently before handshake and never retry auth failures", async () => {
  // 1. 握手前对端直接关闭 TCP FIN：connect 与 SshPool 必须立刻 reject 且清理连接池
  let silentCount = 0;
  const silentServer = net.createServer((socket) => {
    silentCount += 1;
    socket.end();
    socket.destroy();
  });
  const silentPort = await listen(silentServer);
  try {
    await expect(
      connect(
        { host: "127.0.0.1", port: silentPort, username: "root" },
        { privateKey: utils.generateKeyPairSync("ed25519").private },
        undefined,
        undefined,
        { readyTimeoutMs: 2_000, handshakeAttempts: 1, staggerMs: 500 },
      ),
    ).rejects.toThrow();
    expect(silentCount).toBe(1);
  } finally {
    await closeServer(silentServer);
  }

  // 2. 认证失败（私钥不匹配）：绝不重试，防止误触发服务端封禁
  const hostPair = utils.generateKeyPairSync("ed25519");
  const wrongKey = utils.generateKeyPairSync("ed25519");
  const dir = mkdtempSync(path.join(os.tmpdir(), "qone-ssh-auth-"));
  const wrongKeyPath = path.join(dir, "wrong_id");
  writeFileSync(wrongKeyPath, wrongKey.private, { mode: 0o600 });
  let authConnections = 0;
  const authClients: { end(): void }[] = [];
  const authServer = new SshServer({ hostKeys: [hostPair.private] }, (client) => {
    authConnections += 1;
    authClients.push(client);
    client.on("authentication", (ctx) => ctx.reject(["publickey"]));
  });
  const authPort = await listen(authServer as unknown as net.Server);
  try {
    await expect(
      connect(
        { host: "127.0.0.1", port: authPort, username: "root" },
        { privateKey: wrongKey.private },
        undefined,
        undefined,
        { readyTimeoutMs: 2_000, handshakeAttempts: 2, staggerMs: 500 },
      ),
    ).rejects.toThrow();
    expect(authConnections).toBe(1);

    // 验证 SshPool 在失败后会清空缓存项而非永久挂死
    const pool = new SshPool(() => {});
    const fakeServer: ServerInfo = {
      id: "s-auth",
      name: "AuthFail",
      host: "127.0.0.1",
      port: authPort,
      username: "root",
      status: "ready",
      auth: { kind: "key", keyPath: wrongKeyPath, dedicated: false },
      createdAt: 0,
    };
    await expect(pool.get(fakeServer)).rejects.toThrow();
    await expect(pool.get(fakeServer)).rejects.toThrow();
    expect(authConnections).toBe(3);
  } finally {
    for (const c of authClients) c.end();
    await closeServer(authServer as unknown as net.Server);
    rmSync(dir, { recursive: true, force: true });
  }
});

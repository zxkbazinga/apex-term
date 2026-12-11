import test from "node:test";
import assert from "node:assert/strict";
import { parseSshConfig, parseSshConfigBlocks } from "../src/lib/sshConfig.ts";

const CONFIG = `# 全局默认值
Host *
  User deploy
  Port 2200
  ServerAliveInterval 60

Host web-01 web-01.prod
    HostName 10.0.0.11
    User=root
    Port 2222
    IdentityFile ~/.ssh/id_ed25519

Host db
  HostName db.internal
  # 注释行
  ProxyJump bastion

Host *.example.com
  HostName should-not-import.example.com

Match exec "test -f /tmp/x"
  HostName matched.example.com
`;

test("分块：Match 之后的配置不再归属上一个 Host", () => {
  const blocks = parseSshConfigBlocks(CONFIG);
  assert.deepEqual(blocks.map((block) => block.patterns), [
    ["*"], ["web-01", "web-01.prod"], ["db"], ["*.example.com"],
  ]);
  assert.equal(blocks[2].values.proxyjump, "bastion");
});

test("导入具体 Host、别名、Key=Value 与默认端口", () => {
  const profiles = parseSshConfig(CONFIG);
  assert.deepEqual(profiles.map((p) => [p.name, p.host, p.port, p.username]), [
    ["web-01", "10.0.0.11", 2222, "root"],
    ["web-01.prod", "10.0.0.11", 2222, "root"],
    ["db", "db.internal", 2200, "deploy"],
  ]);
  assert.ok(profiles.every((p) => p.id.startsWith("ssh-config:")));
});

test("跳过通配符、取反模式与 Match 块", () => {
  const profiles = parseSshConfig("Host !bad *.example.com good\n  HostName 1.2.3.4\n");
  assert.deepEqual(profiles.map((p) => p.name), ["good"]);
  assert.equal(profiles[0].host, "1.2.3.4");
  assert.equal(profiles[0].port, 22);
});

test("非法端口回退 22，同一参数首次出现生效", () => {
  const profiles = parseSshConfig("Host a\n  Port 99999\n  Port 8022\n  HostName first.example.com\n  HostName second.example.com\n");
  assert.equal(profiles[0].port, 22);
  assert.equal(profiles[0].host, "first.example.com");
});

test("空输入与无 Host 输入返回空数组", () => {
  assert.deepEqual(parseSshConfig(""), []);
  assert.deepEqual(parseSshConfig("User someone\nPort 22\n"), []);
});

import test from "node:test";
import assert from "node:assert/strict";
import { SessionLogBuffer, stripAnsi } from "../src/lib/sessionLog.ts";

test("剥离 CSI / OSC / 单字符转义，保留可见文本", () => {
  const raw = "\x1b[32mOK\x1b[0m \x1b]0;title\x07done\r\n\x1b[2Jnext";
  assert.equal(stripAnsi(raw), "OK done\r\nnext");
  assert.equal(stripAnsi("plain text"), "plain text");
});

test("缓冲按序累积，clear 后归零", () => {
  const log = new SessionLogBuffer();
  log.append("hello ");
  log.append("world");
  assert.equal(log.length, 11);
  assert.equal(stripAnsi(log.text()), "hello world");
  log.clear();
  assert.equal(log.length, 0);
  assert.equal(log.text(), "");
});

test("超过上限时丢弃最早输出并标注裁剪", () => {
  const log = new SessionLogBuffer(20);
  log.append("1234567890");
  log.append("abcdefghij");
  log.append("XYZ");
  assert.ok(log.length <= 20);
  assert.ok(log.text().startsWith("[日志已裁剪"));
  assert.ok(log.text().endsWith("XYZ"));
});

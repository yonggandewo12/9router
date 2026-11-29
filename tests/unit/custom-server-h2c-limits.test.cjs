const assert = require("node:assert/strict");
const http = require("node:http");
const { EventEmitter } = require("node:events");
const test = require("node:test");

const CUSTOM_SERVER = require.resolve("../../custom-server.js");

function fakeUpgrade({ contentLength = 10, head = Buffer.alloc(0), env = {} } = {}) {
  const previous = {};
  for (const [key, value] of Object.entries(env)) {
    previous[key] = process.env[key];
    process.env[key] = value;
  }
  const originalCreateServer = http.createServer;
  delete require.cache[CUSTOM_SERVER];
  require(CUSTOM_SERVER);
  const server = http.createServer(() => {});
  const socket = new EventEmitter();
  socket.destroyCalls = 0;
  socket.resume = () => {};
  socket.destroy = () => {
    socket.destroyCalls++;
    socket.emit("close");
  };
  return {
    socket,
    emit: () => server.emit("upgrade", {
      method: "POST",
      url: "/v1/chat/completions",
      headers: { upgrade: "h2c", "content-length": String(contentLength) },
    }, socket, head),
    restore() {
      http.createServer = originalCreateServer;
      delete require.cache[CUSTOM_SERVER];
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    },
  };
}

test("h2c rejects a declared body larger than the configured proxy limit", () => {
  const fixture = fakeUpgrade({
    contentLength: 1025,
    env: { NINEROUTER_PROXY_CLIENT_MAX_BODY_SIZE: "1kb" },
  });
  try {
    fixture.emit();
    assert.equal(fixture.socket.destroyCalls, 1);
    assert.equal(fixture.socket.listenerCount("data"), 0);
  } finally {
    fixture.restore();
  }
});

test("h2c rejects bytes already buffered above the body limit", () => {
  const fixture = fakeUpgrade({
    contentLength: 10,
    head: Buffer.alloc(11),
    env: { NINEROUTER_PROXY_CLIENT_MAX_BODY_SIZE: "10b" },
  });
  try {
    fixture.emit();
    assert.equal(fixture.socket.destroyCalls, 1);
    assert.equal(fixture.socket.listenerCount("data"), 0);
  } finally {
    fixture.restore();
  }
});

test("h2c destroys a stalled body socket after the receive timeout", async () => {
  const fixture = fakeUpgrade({
    contentLength: 10,
    env: { NINEROUTER_H2C_BODY_TIMEOUT_MS: "20" },
  });
  try {
    fixture.emit();
    assert.equal(fixture.socket.listenerCount("data"), 1);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(fixture.socket.destroyCalls, 1);
    assert.equal(fixture.socket.listenerCount("data"), 0);
  } finally {
    fixture.restore();
  }
});

for (const event of ["close", "error"]) {
  test(`h2c removes its body listener and timer on socket ${event}`, async () => {
    const fixture = fakeUpgrade({
      contentLength: 10,
      env: { NINEROUTER_H2C_BODY_TIMEOUT_MS: "1000" },
    });
    try {
      fixture.emit();
      assert.equal(fixture.socket.listenerCount("data"), 1);
      fixture.socket.emit(event, new Error("peer gone"));
      assert.equal(fixture.socket.listenerCount("data"), 0);
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(fixture.socket.destroyCalls, 0);
    } finally {
      fixture.restore();
    }
  });
}

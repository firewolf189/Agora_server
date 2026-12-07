import crypto from "node:crypto";
import http from "node:http";

function encodeClientFrame(text, opcode = 0x1) {
  const payload = Buffer.from(text, "utf8");
  const mask = crypto.randomBytes(4);
  let header;
  if (payload.length < 126) {
    header = Buffer.alloc(2);
    header[1] = payload.length;
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  header[0] = 0x80 | opcode;
  header[1] |= 0x80;
  for (let index = 0; index < payload.length; index += 1) payload[index] ^= mask[index % 4];
  return Buffer.concat([header, mask, payload]);
}

function parseServerFrames(onFrame) {
  let buffer = Buffer.alloc(0);
  return (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 2) return;
      const opcode = buffer[0] & 0x0f;
      let length = buffer[1] & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        length = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      if (buffer.length < offset + length) return;
      const payload = buffer.subarray(offset, offset + length);
      buffer = buffer.subarray(offset + length);
      if (opcode === 0x1) onFrame(JSON.parse(payload.toString("utf8")));
      if (opcode === 0x8) onFrame({ type: "__close" });
    }
  };
}

export function connectDaemonSocket(app, apiKey) {
  const { port } = app.server.address();
  const key = crypto.randomBytes(16).toString("base64");
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: "127.0.0.1",
      port,
      path: "/daemon/connect",
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Key": key,
        "Sec-WebSocket-Version": "13",
        ...apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      },
    });
    request.once("upgrade", (response, socket, head) => {
      request.setTimeout(0);
      if (response.statusCode !== 101) {
        socket.destroy();
        const error = new Error(`daemon upgrade failed with HTTP ${response.statusCode}`);
        error.statusCode = response.statusCode;
        reject(error);
        return;
      }
      const frames = [];
      const parse = parseServerFrames((frame) => {
        if (frame.type !== "__close") frames.push(frame);
      });
      socket.on("data", parse);
      if (head?.length) parse(head);
      socket.on("error", () => {});
      const closed = new Promise((resolveClose) => socket.once("close", resolveClose));
      resolve({
        frames,
        closed,
        send(frame) {
          socket.write(encodeClientFrame(typeof frame === "string" ? frame : JSON.stringify(frame)));
        },
        close() {
          if (!socket.destroyed) socket.end(encodeClientFrame("", 0x8));
          return closed;
        },
      });
    });
    request.once("response", (response) => {
      response.resume();
      const error = new Error(`daemon upgrade failed with HTTP ${response.statusCode}`);
      error.statusCode = response.statusCode;
      reject(error);
    });
    request.once("error", reject);
    request.setTimeout(2_000, () => request.destroy(new Error("daemon upgrade timed out")));
    request.end();
  });
}

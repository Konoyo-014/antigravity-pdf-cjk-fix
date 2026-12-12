import { EventEmitter } from 'node:events';

const MAX_PARTIAL_FRAME_BYTES = 16 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10000;

export function connectCdpPipe(input, output, { timeoutMs = DEFAULT_TIMEOUT_MS, onProtocolError = null } = {}) {
  const pending = new Map();
  const events = new EventEmitter();
  let nextId = 0;
  let closedError = null;
  let buffer = '';

  function close(reason) {
    if (closedError) return;
    closedError = reason instanceof Error ? reason : new Error(String(reason || 'CDP pipe closed'));
    buffer = '';
    for (const finish of pending.values()) {
      finish(closedError);
    }
    pending.clear();
    events.emit('disconnect', closedError);
  }

  input.on('error', (err) => close(err));
  input.once('close', () => close(new Error('CDP input pipe closed')));
  output.on('error', (err) => close(err));
  output.once('end', () => close(new Error('CDP pipe ended')));
  output.once('close', () => close(new Error('CDP output pipe closed')));

  output.setEncoding('utf8').on('data', (chunk) => {
    if (closedError) return;
    if (Buffer.byteLength(chunk, 'utf8') > MAX_PARTIAL_FRAME_BYTES * 2) {
      close(new Error('CDP pipe chunk exceeded hard limit'));
      return;
    }
    buffer += chunk;
    let boundary;
    while ((boundary = buffer.indexOf('\0')) !== -1) {
      const raw = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 1);
      if (!raw) continue;
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch (err) {
        close(new Error(`Invalid CDP JSON message: ${err.message}`));
        return;
      }
      if (msg.id !== undefined) {
        const finish = pending.get(msg.id);
        if (finish) {
          finish(msg.error ? new Error(msg.error.message || 'CDP command failed') : null, msg.result);
        }
      } else if (msg.method) {
        try {
          events.emit('message', msg);
        } catch (err) {
          if (onProtocolError) onProtocolError(err);
        }
      }
    }
    if (!closedError && Buffer.byteLength(buffer, 'utf8') > MAX_PARTIAL_FRAME_BYTES) {
      close(new Error('CDP incomplete frame exceeded buffer limit'));
    }
  });

  function send(method, params = {}, sessionId, options = {}) {
    const cmdTimeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : timeoutMs;
    return new Promise((resolve, reject) => {
      if (closedError) {
        reject(closedError);
        return;
      }
      const id = ++nextId;
      const finish = (err, result) => {
        clearTimeout(timer);
        pending.delete(id);
        if (err) reject(err);
        else resolve(result);
      };
      const timer = setTimeout(() => {
        finish(new Error(`CDP command timed out (${method})`));
      }, cmdTimeoutMs);
      pending.set(id, finish);
      const payload = sessionId !== undefined
        ? { id, method, params, sessionId }
        : { id, method, params };
      try {
        input.write(JSON.stringify(payload) + '\0');
      } catch (err) {
        finish(err);
      }
    });
  }

  return { send, events, close };
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Tarun Choudhary
// This file is part of webcompiler.online and is licensed under the GNU Affero
// General Public License, version 3 or (at your option) any later version.
// Full text: LICENSE in this folder. Third party components keep their own
// licences: see THIRD-PARTY.md.
/* ============================================================================
   webcompiler · RISC-V engine
   ----------------------------------------------------------------------------
   ENGINE API — the whole surface the UI may use:

     const engine = new RiscvEngine({ onOutput, onStatus, onState, onInput, onNoInput });
     await engine.init();
     const built = await engine.load(source);     // assemble, reset the machine
     const result = await engine.run({ breakpoints, deadlineMs });
     const one = await engine.step();
     await engine.reset();
     const memory = await engine.dump(addr, len);
     engine.feed(line);   engine.eof();   engine.stop();   engine.dispose();
     engine.ready, engine.info

   The assembler and the simulator live in the Worker. This file only speaks
   the protocol, owns the shared input buffer and replaces the Worker when a
   program has to be stopped from outside.
   ========================================================================== */

const WORKER_URL = new URL('./riscv-worker.js', import.meta.url);
const IDLE_MS = 12000;
const INPUT_BYTES = 65536;

export class RiscvEngine {
  #worker = null;
  #seq = 0;
  #pending = new Map();
  #ready = false;
  #busy = false;
  #source = '';
  #buffer = null;
  #writer = null;
  #idleTimer = null;
  #timedOut = false;
  #handlers;

  constructor(handlers = {}) {
    this.#handlers = handlers;
  }

  get ready() { return this.#ready; }
  get busy() { return this.#busy; }
  get loaded() { return Boolean(this.#source); }
  get info() { return { engine: 'webcompiler RV32IM', runtime: 'assembler and simulator, plain JavaScript in a Worker' }; }

  async init() {
    this.#handlers.onStatus?.('starting');
    await this.#startWorker();
    this.#ready = true;
    this.#handlers.onStatus?.('ready');
  }

  #startWorker() {
    this.#worker?.terminate();
    this.#worker = new Worker(WORKER_URL, { type: 'module', name: 'webcompiler-riscv' });
    this.#worker.onmessage = (event) => {
      const data = event.data || {};
      if (data.type === 'out') { this.#handlers.onOutput?.(data.text, 'stdout'); return; }
      if (data.type === 'flush') return;
      if (data.type === 'state') { this.#handlers.onState?.(data.state); return; }
      if (data.type === 'input') { this.#arm(); this.#handlers.onInput?.(); return; }
      if (data.type === 'no-input') { this.#handlers.onNoInput?.(); return; }
      const entry = this.#pending.get(data.id);
      if (!entry) return;
      this.#pending.delete(data.id);
      if (data.ok) entry.resolve(data);
      else entry.reject(Object.assign(new Error(data.error || 'the RISC-V engine failed'), { detail: data }));
    };
    this.#worker.onerror = (event) => {
      const error = new Error(event.message || 'the RISC-V worker crashed');
      for (const entry of this.#pending.values()) entry.reject(error);
      this.#pending.clear();
    };
    return this.#request({ type: 'init' });
  }

  #request(message) {
    const id = ++this.#seq;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#worker.postMessage({ ...message, id });
    });
  }

  async load(source) {
    if (!this.#ready) throw new Error('engine is not ready');
    if (this.#busy) throw new Error('engine is busy');
    this.#busy = true;
    this.#source = source;
    try {
      return await this.#request({ type: 'load', source });
    } finally {
      this.#busy = false;
    }
  }

  async run({ breakpoints = [], deadlineMs = 5000 } = {}) {
    if (!this.#ready) throw new Error('engine is not ready');
    if (this.#busy) throw new Error('engine is busy');
    if (!this.#source) throw new Error('nothing is loaded');
    this.#busy = true;
    this.#timedOut = false;
    const buffer = this.#makeBuffer();
    this.#arm();
    try {
      const reply = await this.#request({ type: 'run', breakpoints, deadlineMs, buffer });
      if (this.#timedOut) {
        return {
          status: 'timeout', error: { message: `stopped after ${Math.round(IDLE_MS / 1000)} s without finishing or asking for input` },
          steps: 0, durationMs: 0, state: null,
        };
      }
      return reply.result;
    } finally {
      this.#disarm();
      this.#writer = null;
      this.#buffer = null;
      this.#busy = false;
    }
  }

  async step() {
    if (!this.#ready) throw new Error('engine is not ready');
    if (this.#busy) throw new Error('engine is busy');
    if (!this.#source) throw new Error('nothing is loaded');
    this.#busy = true;
    this.#timedOut = false;
    const buffer = this.#makeBuffer();
    this.#arm();
    try {
      const reply = await this.#request({ type: 'step', buffer });
      if (this.#timedOut) {
        return { status: 'timeout', error: { message: 'the step did not finish' }, state: null };
      }
      return reply;
    } finally {
      this.#disarm();
      this.#writer = null;
      this.#buffer = null;
      this.#busy = false;
    }
  }

  async reset() {
    if (!this.#ready) throw new Error('engine is not ready');
    if (this.#busy) throw new Error('engine is busy');
    return this.#request({ type: 'reset' });
  }

  async dump(addr, len) {
    if (!this.#ready) throw new Error('engine is not ready');
    return this.#request({ type: 'dump', addr, len });
  }

  #makeBuffer() {
    if (typeof SharedArrayBuffer !== 'function' || !self.crossOriginIsolated) return null;
    if (!this.#buffer) {
      this.#buffer = new SharedArrayBuffer(16 + INPUT_BYTES);
      this.#writer = ringWriter(this.#buffer);
    }
    return this.#buffer;
  }

  feed(text) {
    if (!this.#writer) return false;
    this.#arm();
    return this.#writer.write(text);
  }

  eof() {
    this.#writer?.eof();
  }

  stop() {
    this.eof();
    this.#worker?.postMessage({ type: 'stop' });
    return true;
  }

  /* The main thread's watchdog. A Worker parked on Atomics.wait cannot read a
     message, so the only way out of a hung run is a fresh Worker. */
  #arm() {
    this.#disarm();
    this.#idleTimer = setTimeout(async () => {
      this.#timedOut = true;
      await this.#restart();
    }, IDLE_MS);
  }

  #disarm() {
    if (this.#idleTimer) { clearTimeout(this.#idleTimer); this.#idleTimer = null; }
  }

  async #restart() {
    for (const entry of this.#pending.values()) entry.reject(new Error('the run was stopped'));
    this.#pending.clear();
    this.#ready = false;
    this.#writer = null;
    this.#buffer = null;
    try {
      await this.#startWorker();
      this.#ready = true;
      if (this.#source) await this.#request({ type: 'load', source: this.#source });
    } catch {
      this.#ready = false;
    }
    this.#handlers.onStatus?.(this.#ready ? 'ready' : 'failed');
  }

  dispose() {
    this.#disarm();
    this.#worker?.terminate();
    this.#worker = null;
    this.#ready = false;
  }
}

function ringWriter(buffer) {
  const ctrl = new Int32Array(buffer, 0, 4);
  const buf = new Uint8Array(buffer, 16);
  const cap = buf.byteLength;
  const encoder = new TextEncoder();
  return {
    write(text) {
      const bytes = encoder.encode(text);
      if (Atomics.load(ctrl, 2)) return false;
      const read = Atomics.load(ctrl, 0);
      const write = Atomics.load(ctrl, 1);
      if (bytes.length > cap - (write - read)) return false;
      const start = write % cap;
      const first = Math.min(bytes.length, cap - start);
      buf.set(bytes.subarray(0, first), start);
      if (first < bytes.length) buf.set(bytes.subarray(first), 0);
      Atomics.store(ctrl, 1, write + bytes.length);
      Atomics.notify(ctrl, 1);
      return true;
    },
    eof() { Atomics.store(ctrl, 2, 1); Atomics.notify(ctrl, 1); },
  };
}

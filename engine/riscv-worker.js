// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Tarun Choudhary
// This file is part of webcompiler.online and is licensed under the GNU Affero
// General Public License, version 3 or (at your option) any later version.
// Full text: LICENSE in this folder. Third party components keep their own
// licences: see THIRD-PARTY.md.
/* ============================================================================
   The RISC-V Worker. engine/index.js owns the protocol and the ring buffer;
   this file assembles, runs the machine in short slices so Stop can land, and
   parks on a shared buffer when a program asks for a line of input.
   ========================================================================== */

import { assemble, MEM_SIZE, REG_NAMES } from './assembler.js';
import { Machine, RiscvError } from './simulator.js';

const OUTPUT_LIMIT = 65536;
const STEP_LIMIT = 20000000;     // instructions before a run is called a runaway
const SLICE_MS = 8;              // yield this often so a stop message can arrive
const IDLE_MS = 12000;           // the main thread replaces the Worker after this

let machine = null;
let program = null;
let output = '';
let outputSent = 0;
let stopRequested = false;
let inputBuffer = null;
let noInputNoted = false;

function flushOutput(force = false) {
  if (!output) return;
  if (outputSent >= OUTPUT_LIMIT) { output = ''; return; }
  const room = OUTPUT_LIMIT - outputSent;
  const text = output.length > room ? output.slice(0, room) : output;
  output = output.slice(text.length);
  outputSent += text.length;
  self.postMessage({ type: 'out', text });
  if (force) self.postMessage({ type: 'flush' });
}

/* ---- input ------------------------------------------------------------- */
function readLine() {
  if (!inputBuffer) {
    if (!noInputNoted) {
      noInputNoted = true;
      self.postMessage({ type: 'no-input' });
    }
    // No shared buffer means this page is not cross-origin isolated, so there is
    // no way to hand the program a line. Stop at the read: carrying on with end
    // of input would run the rest of the program on an empty answer.
    throw new Error('the program reads input, and this page cannot supply it: the run stopped at the read');
  }
  const ctrl = new Int32Array(inputBuffer, 0, 4);
  const data = new Uint8Array(inputBuffer, 16);
  const cap = data.byteLength;
  const decoder = new TextDecoder();
  const bytes = [];
  for (;;) {
    const write = Atomics.load(ctrl, 1);
    const read = Atomics.load(ctrl, 0);
    if (read < write) {
      const byte = data[read % cap];
      Atomics.store(ctrl, 0, read + 1);
      if (byte === 10) return decoder.decode(new Uint8Array(bytes));
      bytes.push(byte);
      continue;
    }
    if (Atomics.load(ctrl, 2)) {
      return bytes.length ? decoder.decode(new Uint8Array(bytes)) : null;
    }
    // The read call has not retired yet: show the instruction that is waiting.
    self.postMessage({ type: 'state', state: { ...machine.state(), pc: machine.pc - 4 } });
    self.postMessage({ type: 'input' });
    flushOutput(true);
    // Park until the main thread writes a line or end of input. The main
    // thread's watchdog is what ends a program that waits forever.
    Atomics.wait(ctrl, 1, write, 60000);
  }
}

const host = {
  write(text) {
    output += text;
    if (output.length > 8192) flushOutput();
  },
  readLine,
};

/* ---- protocol ---------------------------------------------------------- */
self.onmessage = async (event) => {
  const data = event.data || {};
  const id = data.id;
  try {
    if (data.type === 'init') {
      self.postMessage({ id, ok: true, version: 'RV32IM', memSize: MEM_SIZE, registers: REG_NAMES.length });
      return;
    }

    if (data.type === 'load') {
      const built = assemble(data.source);
      program = built;
      if (!built.ok) {
        machine = null;
        self.postMessage({
          id, ok: true, assembled: false, diagnostics: built.diagnostics, errorCount: built.errorCount,
        });
        return;
      }
      machine = new Machine(built, host);
      output = '';
      outputSent = 0;
      noInputNoted = false;
      self.postMessage({
        id, ok: true, assembled: true,
        listing: built.listing,
        labels: built.symbols,
        textEnd: built.textEnd,
        dataStart: built.dataStart,
        dataEnd: built.dataEnd,
        entry: built.entry,
        state: machine.state(),
      });
      return;
    }

    if (data.type === 'reset') {
      if (!machine) { self.postMessage({ id, ok: false, error: 'nothing is loaded' }); return; }
      machine.reset();
      output = '';
      outputSent = 0;
      noInputNoted = false;
      self.postMessage({ id, ok: true, state: machine.state() });
      return;
    }

    if (data.type === 'step') {
      if (!machine) { self.postMessage({ id, ok: false, error: 'nothing is loaded' }); return; }
      inputBuffer = data.buffer || null;
      let status = 'ok';
      let error = null;
      try {
        const result = machine.step();
        status = result.status;
      } catch (err) {
        error = describe(err);
        if (error.pc != null) machine.pc = error.pc;
        machine.halted = true;
      }
      flushOutput();
      self.postMessage({
        id, ok: true, status: error ? 'error' : status, error,
        state: machine.state(),
        write: machine.lastWrite,
      });
      return;
    }

    if (data.type === 'run') {
      if (!machine) { self.postMessage({ id, ok: false, error: 'nothing is loaded' }); return; }
      inputBuffer = data.buffer || null;
      stopRequested = false;
      const breakpoints = new Set((data.breakpoints || []).map(a => a | 0));
      const deadline = performance.now() + (data.deadlineMs || 5000);
      const started = performance.now();
      let activeMs = 0;
      let status = 'ok';
      let error = null;
      let slices = 0;

      for (;;) {
        const sliceStart = performance.now();
        const sliceEnd = sliceStart + SLICE_MS;
        try {
          while (performance.now() < sliceEnd) {
            machine.step();
            if (machine.halted) break;
            if (breakpoints.size && machine.steps > 0 && breakpoints.has(machine.pc)) {
              status = 'breakpoint';
              machine.halted = true;
              machine.stopReason = 'breakpoint';
              break;
            }
          }
        } catch (err) {
          error = describe(err);
          if (error.pc != null) machine.pc = error.pc;
          machine.halted = true;
          status = 'error';
        }
        activeMs += performance.now() - sliceStart;
        if (status === 'error' || status === 'breakpoint') break;
        if (machine.halted) {
          status = machine.stopReason === 'ebreak' ? 'ebreak' : 'ok';
          break;
        }
        if (stopRequested) { status = 'stopped'; machine.halted = true; machine.stopReason = 'stopped'; break; }
        if (machine.steps > STEP_LIMIT) {
          status = 'timeout';
          machine.halted = true;
          machine.stopReason = 'step limit';
          break;
        }
        if (performance.now() > deadline) {
          status = 'timeout';
          machine.halted = true;
          machine.stopReason = 'deadline';
          break;
        }
        flushOutput();
        slices++;
        if (slices % 4 === 0) self.postMessage({ type: 'state', state: machine.state() });
        await new Promise(resolve => setTimeout(resolve, 0));
      }

      flushOutput();
      self.postMessage({
        id, ok: true, status, error,
        result: {
          status, error, steps: machine.steps,
          durationMs: activeMs,
          wallMs: performance.now() - started,
          state: machine.state(),
        },
      });
      return;
    }

    if (data.type === 'stop') {
      stopRequested = true;
      self.postMessage({ id, ok: true });
      return;
    }

    if (data.type === 'dump') {
      if (!machine) { self.postMessage({ id, ok: false, error: 'nothing is loaded' }); return; }
      const { addr, bytes } = machine.dump(data.addr, data.len);
      self.postMessage({ id, ok: true, addr, bytes, written: Array.from(machine.written).slice(0, 4096) });
      return;
    }

    self.postMessage({ id, ok: false, error: 'unknown request' });
  } catch (error) {
    self.postMessage({ id, ok: false, error: describe(error).message });
  }
};

function describe(error) {
  if (error instanceof RiscvError) {
    return { message: error.message, pc: error.pc };
  }
  return { message: String(error && error.message ? error.message : error), pc: null };
}

export { IDLE_MS };

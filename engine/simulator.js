// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Tarun Choudhary
// This file is part of webcompiler.online and is licensed under the GNU Affero
// General Public License, version 3 or (at your option) any later version.
// Full text: LICENSE in this folder. Third party components keep their own
// licences: see THIRD-PARTY.md.
/* ============================================================================
   webcompiler · RV32IM simulator
   ----------------------------------------------------------------------------
   One flat 512 KiB memory, 32 registers and a program counter. step() runs one
   instruction; the Worker owns the run loop, the clock and the input buffer.
   The host object is the only way out of here:

     host.write(text)        program output
     host.readLine()         one line of input, or null for end of input
     host.exit(code)         not called; exit comes back as a status

   Runtime faults throw RiscvError with the faulting address or pc.
   ========================================================================== */

import { MEM_SIZE, STACK_TOP, GP_VALUE } from './assembler.js';

export class RiscvError extends Error {
  constructor(message, pc) {
    super(message);
    this.name = 'RiscvError';
    this.pc = pc;
  }
}

export const SYSCALLS = [
  { num: 1, name: 'print_int', args: 'a0' },
  { num: 4, name: 'print_string', args: 'a0' },
  { num: 5, name: 'read_int', args: 'returns a0' },
  { num: 8, name: 'read_string', args: 'a0 buffer, a1 length' },
  { num: 10, name: 'exit', args: '' },
  { num: 11, name: 'print_char', args: 'a0' },
  { num: 12, name: 'read_char', args: 'returns a0' },
  { num: 17, name: 'exit2', args: 'a0 code' },
  { num: 34, name: 'print_hex', args: 'a0' },
  { num: 93, name: 'exit', args: 'a0 code' },
];

export class Machine {
  constructor(program, host) {
    this.program = program;
    this.host = host || {};
    this.mem = new Uint8Array(MEM_SIZE);
    this.view = new DataView(this.mem.buffer);
    this.regs = new Uint32Array(32);
    this.reset();
  }

  reset() {
    this.mem.fill(0);
    this.regs.fill(0);
    const p = this.program;
    if (p.textBytes) this.mem.set(p.textBytes, 0);
    for (const seg of p.dataSegments || []) {
      if (seg.addr + seg.bytes.length <= MEM_SIZE) this.mem.set(seg.bytes, seg.addr);
    }
    this.regs[2] = STACK_TOP;      // sp
    this.regs[3] = GP_VALUE;       // gp
    this.pc = p.entry || 0;
    this.steps = 0;
    this.halted = false;
    this.exitCode = 0;
    this.stopReason = null;
    this.written = new Set();      // addresses written since reset, for the memory panel
    this.lastWrite = null;
  }

  get instCount() {
    return (this.program.textEnd || 0) / 4;
  }

  state() {
    return {
      pc: this.pc,
      regs: Array.from(this.regs),
      steps: this.steps,
      halted: this.halted,
      exitCode: this.exitCode,
      stopReason: this.stopReason,
    };
  }

  dump(addr, len) {
    const start = Math.max(0, Math.min(MEM_SIZE - 1, addr | 0));
    const end = Math.min(MEM_SIZE, start + len);
    return { addr: start, bytes: Array.from(this.mem.subarray(start, end)) };
  }

  /* ---------------- memory helpers ---------------- */

  #check(addr, size) {
    if (addr < 0 || addr + size > MEM_SIZE) {
      throw new RiscvError(`load or store outside memory at 0x${(addr >>> 0).toString(16)}`, this.pc);
    }
  }

  readByte(addr) {
    this.#check(addr, 1);
    return this.mem[addr];
  }

  writeByte(addr, value) {
    this.#check(addr, 1);
    this.mem[addr] = value & 0xff;
    this.written.add(addr);
    this.lastWrite = addr;
  }

  readString(addr, limit = 4096) {
    let out = '';
    for (let i = 0; i < limit; i++) {
      const byte = this.mem[addr + i];
      if (byte === undefined) break;
      if (byte === 0) break;
      out += String.fromCharCode(byte);
    }
    return out;
  }

  /* ---------------- execution ---------------- */

  step() {
    if (this.halted) return { status: 'halted' };
    const pc = this.pc;
    if (pc & 3) throw new RiscvError(`instruction address 0x${pc.toString(16)} is not 4 byte aligned`, pc);
    if (pc + 4 > MEM_SIZE) throw new RiscvError(`instruction address 0x${pc.toString(16)} is outside memory`, pc);
    const word = this.view.getUint32(pc, true);
    this.pc = pc + 4;
    this.steps++;
    try {
      this.execute(word, pc);
    } catch (error) {
      if (error instanceof RiscvError && error.pc === undefined) error.pc = pc;
      throw error;
    }
    return { status: this.halted ? 'halt' : 'ok' };
  }

  execute(word, pc) {
    const opcode = word & 0x7f;
    const rd = (word >>> 7) & 31;
    const f3 = (word >>> 12) & 7;
    const rs1 = (word >>> 15) & 31;
    const rs2 = (word >>> 20) & 31;
    const f7 = (word >>> 25) & 0x7f;
    const r = this.regs;
    const immI = (word >> 20) << 20 >> 20;                        // sign extended 12 bit
    const immS = (((word >> 25) & 0x7f) << 5) | ((word >>> 7) & 31);
    const immB = (((word >> 31) & 1) << 12) | (((word >> 7) & 1) << 11) |
      (((word >> 25) & 0x3f) << 5) | (((word >> 8) & 0xf) << 1);
    const immU = (word & 0xfffff000) >>> 0;
    const immJ = (((word >> 31) & 1) << 20) | (((word >> 12) & 0xff) << 12) |
      (((word >> 20) & 1) << 11) | (((word >> 21) & 0x3ff) << 1);
    const signB = immB & 0x1000 ? immB - 0x2000 : immB;
    const signJ = immJ & 0x100000 ? immJ - 0x200000 : immJ;
    const write = (value) => { if (rd !== 0) r[rd] = value >>> 0; };

    switch (opcode) {
      case 0x37: write(immU); return;                              // lui
      case 0x17: write((pc + immU) >>> 0); return;                 // auipc
      case 0x6f: {                                                 // jal
        const target = (pc + signJ) >>> 0;
        write(pc + 4);
        this.pc = target;
        return;
      }
      case 0x67: {                                                 // jalr
        if (f3 !== 0) throw new RiscvError('invalid jalr encoding', pc);
        const target = ((r[rs1] + immI) & 0xfffffffe) >>> 0;
        write(pc + 4);
        this.pc = target;
        return;
      }
      case 0x63: {                                                 // branches
        const a = r[rs1], b = r[rs2];
        let taken = false;
        switch (f3) {
          case 0: taken = a === b; break;
          case 1: taken = a !== b; break;
          case 4: taken = (a | 0) < (b | 0); break;
          case 5: taken = (a | 0) >= (b | 0); break;
          case 6: taken = a < b; break;
          case 7: taken = a >= b; break;
          default: throw new RiscvError(`invalid branch encoding (funct3 ${f3})`, pc);
        }
        if (taken) this.pc = (pc + signB) >>> 0;
        return;
      }
      case 0x03: {                                                 // loads
        const addr = (r[rs1] + immI) >>> 0;
        let value;
        switch (f3) {
          case 0: value = (this.readByte(addr) << 24) >> 24; break;
          case 1: this.#check(addr, 2); if (addr & 1) throw misaligned('halfword load', addr, pc);
            value = this.view.getInt16(addr, true); break;
          case 2: this.#check(addr, 4); if (addr & 3) throw misaligned('word load', addr, pc);
            value = this.view.getInt32(addr, true); break;
          case 4: value = this.readByte(addr); break;
          case 5: this.#check(addr, 2); if (addr & 1) throw misaligned('halfword load', addr, pc);
            value = this.view.getUint16(addr, true); break;
          default: throw new RiscvError(`invalid load encoding (funct3 ${f3})`, pc);
        }
        write(value);
        return;
      }
      case 0x23: {                                                 // stores
        const addr = (r[rs1] + immS) >>> 0;
        const value = r[rs2];
        switch (f3) {
          case 0: this.writeByte(addr, value); return;
          case 1: this.#check(addr, 2); if (addr & 1) throw misaligned('halfword store', addr, pc);
            this.view.setUint16(addr, value & 0xffff, true); this.written.add(addr); this.lastWrite = addr; return;
          case 2: this.#check(addr, 4); if (addr & 3) throw misaligned('word store', addr, pc);
            this.view.setUint32(addr, value, true); this.written.add(addr); this.lastWrite = addr; return;
          default: throw new RiscvError(`invalid store encoding (funct3 ${f3})`, pc);
        }
      }
      case 0x13: {                                                 // immediate arithmetic
        const a = r[rs1];
        const shamt = immI & 31;
        switch (f3) {
          case 0: write(a + immI); return;
          case 2: write((a | 0) < immI ? 1 : 0); return;
          case 3: write(a < (immI >>> 0) ? 1 : 0); return;
          case 4: write(a ^ immI); return;
          case 6: write(a | immI); return;
          case 7: write(a & immI); return;
          case 1:
            if (f7 !== 0) throw new RiscvError('invalid slli encoding', pc);
            write(a << shamt);
            return;
          case 5:
            if (f7 === 0x00) { write(a >>> shamt); return; }
            if (f7 === 0x20) { write((a | 0) >> shamt); return; }
            throw new RiscvError('invalid shift encoding', pc);
          default: throw new RiscvError(`invalid immediate arithmetic (funct3 ${f3})`, pc);
        }
      }
      case 0x33: {                                                 // register arithmetic
        const a = r[rs1], b = r[rs2];
        const sh = b & 31;
        if (f7 === 0x00) {
          switch (f3) {
            case 0: write(a + b); return;
            case 1: write(a << sh); return;
            case 2: write((a | 0) < (b | 0) ? 1 : 0); return;
            case 3: write(a < b ? 1 : 0); return;
            case 4: write(a ^ b); return;
            case 5: write(a >>> sh); return;
            case 6: write(a | b); return;
            case 7: write(a & b); return;
            default: break;
          }
        } else if (f7 === 0x20 && f3 === 0) { write(a - b); return; }
        else if (f7 === 0x20 && f3 === 5) { write((a | 0) >> sh); return; }
        else if (f7 === 0x01) {
          switch (f3) {
            case 0: write(Math.imul(a | 0, b | 0)); return;
            case 1: write(mulHigh(BigInt(a | 0), BigInt(b | 0))); return;
            case 2: write(mulHigh(BigInt(a | 0), BigInt(b >>> 0))); return;
            case 3: write(mulHigh(BigInt(a >>> 0), BigInt(b >>> 0))); return;
            case 4: write(divideSigned(a | 0, b | 0)); return;
            case 5: write(b === 0 ? 0xffffffff : Math.floor((a >>> 0) / (b >>> 0))); return;
            case 6: write(remainderSigned(a | 0, b | 0)); return;
            case 7: write(b === 0 ? a : (a >>> 0) % (b >>> 0)); return;
            default: break;
          }
        }
        throw new RiscvError(`invalid register arithmetic (funct7 0x${f7.toString(16)}, funct3 ${f3})`, pc);
      }
      case 0x0f: return;                                           // fence: nothing to order here
      case 0x73: {                                                 // ecall / ebreak
        if (word === 0x00000073) { this.syscall(); return; }
        if (word === 0x00100073) { this.halt('ebreak'); return; }
        throw new RiscvError('invalid system instruction', pc);
      }
      default:
        throw new RiscvError(`unknown instruction 0x${(word >>> 0).toString(16).padStart(8, '0')}`, pc);
    }
  }

  halt(reason, code) {
    this.halted = true;
    this.stopReason = reason;
    if (code !== undefined) this.exitCode = code | 0;
  }

  /* ---------------- system calls ----------------
     Number in a7, argument in a0 (and a1). The numbers follow the RARS
     conventions students already know from their lab sheets. */
  syscall() {
    const r = this.regs;
    const num = r[17];
    const a0 = r[10];
    switch (num) {
      case 1: this.host.write?.(String(a0 | 0)); return;
      case 4: this.host.write?.(this.readString(a0)); return;
      case 11: this.host.write?.(String.fromCharCode(a0 & 0xff)); return;
      case 34: this.host.write?.(`0x${(a0 >>> 0).toString(16)}`); return;
      case 5: {
        const line = this.host.readLine?.();
        if (line === null || line === undefined) { r[10] = 0; return; }
        const value = parseInt(String(line).trim(), 10);
        r[10] = Number.isFinite(value) ? value >>> 0 : 0;
        return;
      }
      case 8: {
        const line = this.host.readLine?.();
        const buffer = a0 >>> 0;
        const limit = Math.max(1, r[11] >>> 0);
        const text = line === null || line === undefined ? '' : String(line);
        let i = 0;
        for (; i < text.length && i < limit - 1; i++) this.writeByte(buffer + i, text.charCodeAt(i));
        this.writeByte(buffer + i, 0);
        return;
      }
      case 12: {
        const line = this.host.readLine?.();
        r[10] = line === null || line === undefined || String(line).length === 0 ? 0 : String(line).charCodeAt(0);
        return;
      }
      case 10: this.halt('exit', 0); return;
      case 17:
      case 93: this.halt('exit', a0); return;
      default:
        throw new RiscvError(`unknown system call ${num} in a7`, this.pc);
    }
  }
}

function misaligned(what, addr, pc) {
  return new RiscvError(`${what} at 0x${(addr >>> 0).toString(16)} is not aligned`, pc);
}

function mulHigh(a, b) {
  const product = a * b;
  return Number((product >> 32n) & 0xffffffffn);
}

function divideSigned(a, b) {
  if (b === 0) return 0xffffffff;
  if (a === -2147483648 && b === -1) return 0x80000000;
  return (a / b) | 0;
}

function remainderSigned(a, b) {
  if (b === 0) return a;
  if (a === -2147483648 && b === -1) return 0;
  return (a % b) | 0;
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Tarun Choudhary
// This file is part of webcompiler.online and is licensed under the GNU Affero
// General Public License, version 3 or (at your option) any later version.
// Full text: LICENSE in this folder. Third party components keep their own
// licences: see THIRD-PARTY.md.
/* ============================================================================
   webcompiler · RV32IM assembler
   ----------------------------------------------------------------------------
   Two passes. Pass one lays out .text and .data and records every symbol, pass
   two encodes words and resolves labels. Everything the simulator needs comes
   back in one object: the instruction list with source lines, the data image,
   the symbol table and any diagnostics.

   Supported: RV32I base, RV32M multiply and divide, the common pseudo
   instructions (li, la, mv, not, neg, seqz, snez, sltz, sgtz, beqz, bnez,
   blez, bgez, bltz, bgtz, bgt, ble, bgtu, bleu, j, jr, ret, call, tail, nop),
   and the directives .text .data .rodata .bss .section .globl .global .word
   .half .byte .asciz .string .ascii .align .balign .space .zero .equ .set.
   Registers may be written x5, t0 or $t0.
   ========================================================================== */

export const MEM_SIZE = 0x80000;      // 512 KiB flat memory
export const TEXT_BASE = 0x00000000;  // program starts here
export const STACK_TOP = MEM_SIZE;    // sp starts here, 16 byte aligned
export const GP_VALUE = 0x00000000;

const REG_ALIASES = {
  zero: 0, ra: 1, sp: 2, gp: 3, tp: 4, t0: 5, t1: 6, t2: 7, s0: 8, fp: 8, s1: 9,
  a0: 10, a1: 11, a2: 12, a3: 13, a4: 14, a5: 15, a6: 16, a7: 17,
  s2: 18, s3: 19, s4: 20, s5: 21, s6: 22, s7: 23, s8: 24, s9: 25, s10: 26, s11: 27,
  t3: 28, t4: 29, t5: 30, t6: 31,
};

export const REG_NAMES = ['zero', 'ra', 'sp', 'gp', 'tp', 't0', 't1', 't2', 's0', 's1',
  'a0', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 's2', 's3', 's4', 's5', 's6', 's7',
  's8', 's9', 's10', 's11', 't3', 't4', 't5', 't6'];

const R_OPS = {
  add: [0, 0x00], sub: [0, 0x20], sll: [1, 0x00], slt: [2, 0x00], sltu: [3, 0x00],
  xor: [4, 0x00], srl: [5, 0x00], sra: [5, 0x20], or: [6, 0x00], and: [7, 0x00],
  mul: [0, 0x01], mulh: [1, 0x01], mulhsu: [2, 0x01], mulhu: [3, 0x01],
  div: [4, 0x01], divu: [5, 0x01], rem: [6, 0x01], remu: [7, 0x01],
};
const I_OPS = { addi: 0, slti: 2, sltiu: 3, xori: 4, ori: 6, andi: 7 };
const SHIFT_OPS = { slli: [1, 0x000], srli: [5, 0x000], srai: [5, 0x400] };
const LOAD_OPS = { lb: 0, lh: 1, lw: 2, lbu: 4, lhu: 5 };
const STORE_OPS = { sb: 0, sh: 1, sw: 2 };
const BRANCH_OPS = { beq: 0, bne: 1, blt: 4, bge: 5, bltu: 6, bgeu: 7 };

// Directives that carry no bytes and no layout meaning here.
const NOOP_DIRECTIVES = new Set(['.globl', '.global', '.local', '.end', '.type', '.size',
  '.option', '.attribute', '.file', '.ident', '.p2align', '.cfi_startproc', '.cfi_endproc']);

const ALIASES = {
  nop: ['addi', ['zero', 'zero', '0']],
  mv: ['addi', null],
  not: ['xori', null],
  neg: ['sub', null],
  seqz: ['sltiu', null],
  snez: ['sltu', null],
  sltz: ['slt', null],
  sgtz: ['slt', null],
  beqz: ['beq', null], bnez: ['bne', null], blez: ['bge', null], bgez: ['bge', null],
  bltz: ['blt', null], bgtz: ['blt', null], bgt: ['blt', null], ble: ['bge', null],
  bgtu: ['bltu', null], bleu: ['bgeu', null],
  j: ['jal', null], jr: ['jalr', null], ret: ['jalr', ['zero', 'ra', '0']],
};

/* ---------------- text helpers ---------------- */

function stripComment(line) {
  let out = '';
  let inStr = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inStr) {
      out += c;
      if (c === '\\') { out += line[++i] || ''; continue; }
      if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === '#' || (c === '/' && line[i + 1] === '/')) break;
    out += c;
  }
  return out;
}

function splitOperands(text) {
  const parts = [];
  let depth = 0, cur = '', inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      cur += c;
      if (c === '\\') { cur += text[++i] || ''; continue; }
      if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; cur += c; continue; }
    if (c === '(') depth++;
    if (c === ')') depth--;
    if (c === ',' && depth === 0) { parts.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  if (cur.trim() !== '') parts.push(cur.trim());
  return parts;
}

function unescapeString(body) {
  const bytes = [];
  for (let i = 0; i < body.length; i++) {
    let c = body[i];
    if (c !== '\\') { bytes.push(...new TextEncoder().encode(c)); continue; }
    c = body[++i];
    if (c === 'n') bytes.push(10);
    else if (c === 't') bytes.push(9);
    else if (c === 'r') bytes.push(13);
    else if (c === '0') bytes.push(0);
    else if (c === '\\') bytes.push(92);
    else if (c === '"') bytes.push(34);
    else if (c === "'") bytes.push(39);
    else if (c === 'x') {
      const hex = body.slice(i + 1, i + 3);
      bytes.push(parseInt(hex, 16) & 0xff);
      i += 2;
    } else if (c === 'e') bytes.push(27);
    else bytes.push(...new TextEncoder().encode('\\' + c));
  }
  return bytes;
}

function stringLiterals(text) {
  const out = [];
  const re = /"((?:[^"\\]|\\.)*)"/g;
  let m;
  while ((m = re.exec(text))) out.push(m[1]);
  return out;
}

/* ---------------- expressions ---------------- */

function parseTerm(term, symbols) {
  const t = term.trim();
  if (!t) return null;
  if (/^0[xX][0-9a-fA-F]+$/.test(t)) return parseInt(t.slice(2), 16);
  if (/^0[bB][01]+$/.test(t)) return parseInt(t.slice(2), 2);
  if (/^-?\d+$/.test(t)) return parseInt(t, 10);
  const ch = t.match(/^'(\\?.)'$/);
  if (ch) {
    const body = ch[1];
    if (body.startsWith('\\')) return unescapeString(body)[0];
    return body.charCodeAt(0);
  }
  const name = t.replace(/^%/, '');
  if (Object.prototype.hasOwnProperty.call(symbols, name)) return symbols[name];
  return null;
}

function evalExpr(expr, symbols) {
  const s = String(expr).trim();
  if (!s) return null;
  const tokens = s.match(/[+-]|[^+-]+/g);
  if (!tokens) return null;
  let total = 0, sign = 1;
  for (const tok of tokens) {
    if (tok === '+') { sign = 1; continue; }
    if (tok === '-') { sign = -sign; continue; }
    const value = parseTerm(tok, symbols);
    if (value === null) return null;
    total += sign * value;
    sign = 1;
  }
  return total;
}

/* ---------------- operand helpers ---------------- */

function regNumber(token) {
  if (token == null) return -1;
  const t = String(token).trim().replace(/^\$/, '').toLowerCase();
  if (/^x([0-9]|[12][0-9]|3[01])$/.test(t)) return parseInt(t.slice(1), 10);
  if (Object.prototype.hasOwnProperty.call(REG_ALIASES, t)) return REG_ALIASES[t];
  return -1;
}

// "8(sp)", "-4(s0)", "(a0)" and bare "label" forms
function parseMemOperand(token) {
  const t = String(token).trim();
  const m = t.match(/^(.*?)\(\s*([^)]+)\s*\)$/);
  if (!m) return null;
  return { offset: m[1].trim(), base: m[2].trim() };
}

/* ---------------- statement model ---------------- */

function parseStatements(source) {
  const rawLines = String(source).replace(/\r\n?/g, '\n').split('\n');
  const statements = [];
  let section = 'text';

  rawLines.forEach((raw, index) => {
    const line = stripComment(raw).trim();
    if (!line) return;
    let rest = line;
    const labels = [];
    // leading labels, possibly several on one line
    for (;;) {
      const m = rest.match(/^([A-Za-z_.$][\w.$]*|\d+):\s*/);
      if (!m) break;
      labels.push(m[1]);
      rest = rest.slice(m[0].length);
    }
    if (labels.length) statements.push({ kind: 'labels', labels, line: index + 1, section });
    if (!rest) return;
    const sp = rest.match(/^(\S+)\s*(.*)$/);
    const head = sp[1];
    const tail = sp[2] || '';
    if (head.startsWith('.')) {
      const dir = head.toLowerCase();
      if (dir === '.text' || dir === '.data' || dir === '.rodata' || dir === '.bss' || dir === '.section') {
        const name = (tail || dir.slice(1)).trim().toLowerCase().replace(/^\./, '');
        section = name.startsWith('rodata') ? 'data' : name.startsWith('data') ? 'data' : name.startsWith('bss') ? 'bss' : 'text';
        statements.push({ kind: 'section', section, line: index + 1 });
        return;
      }
      statements.push({ kind: 'directive', dir, args: splitOperands(tail), text: tail.trim(), line: index + 1, section });
      return;
    }
    statements.push({
      kind: 'instr', mnem: head.toLowerCase(), ops: splitOperands(tail),
      text: (head + (tail ? ' ' + tail : '')).replace(/\s+/g, ' ').trim(),
      line: index + 1, section,
    });
  });
  return statements;
}

/* ---------------- pass one: expansion and layout ---------------- */

function expandInstruction(mnem, ops, line, errors) {
  const out = [];
  const fail = message => { errors.push({ line, severity: 'error', message }); return out; };

  if (ALIASES[mnem]) {
    const [target, fixed] = ALIASES[mnem];
    let mapped;
    switch (mnem) {
      case 'mv': mapped = ['addi', [ops[0], ops[1], '0']]; break;
      case 'not': mapped = ['xori', [ops[0], ops[1], '-1']]; break;
      case 'neg': mapped = ['sub', [ops[0], 'zero', ops[1]]]; break;
      case 'seqz': mapped = ['sltiu', [ops[0], ops[1], '1']]; break;
      case 'snez': mapped = ['sltu', [ops[0], 'zero', ops[1]]]; break;
      case 'sltz': mapped = ['slt', [ops[0], ops[1], 'zero']]; break;
      case 'sgtz': mapped = ['slt', [ops[0], 'zero', ops[1]]]; break;
      case 'beqz': mapped = ['beq', [ops[0], 'zero', ops[1]]]; break;
      case 'bnez': mapped = ['bne', [ops[0], 'zero', ops[1]]]; break;
      case 'blez': mapped = ['bge', ['zero', ops[0], ops[1]]]; break;
      case 'bgez': mapped = ['bge', [ops[0], 'zero', ops[1]]]; break;
      case 'bltz': mapped = ['blt', [ops[0], 'zero', ops[1]]]; break;
      case 'bgtz': mapped = ['blt', ['zero', ops[0], ops[1]]]; break;
      case 'bgt': mapped = ['blt', [ops[1], ops[0], ops[2]]]; break;
      case 'ble': mapped = ['bge', [ops[1], ops[0], ops[2]]]; break;
      case 'bgtu': mapped = ['bltu', [ops[1], ops[0], ops[2]]]; break;
      case 'bleu': mapped = ['bgeu', [ops[1], ops[0], ops[2]]]; break;
      case 'j': mapped = ['jal', ['zero', ops[0]]]; break;
      case 'jr': mapped = ['jalr', ['zero', ops[0], '0']]; break;
      default: mapped = [target, fixed ? fixed.slice() : ops];
    }
    return expandInstruction(mapped[0], mapped[1], line, errors);
  }

  if (mnem === 'li') {
    const rd = ops[0];
    const value = evalExpr(ops[1], {});
    if (ops.length !== 2) return fail('li needs two operands: li rd, value');
    if (value === null) {
      // Symbols resolve in pass two; keep two words so layout is stable.
      out.push({ m: 'lui', ops: [rd, '0'], liSymbol: ops[1] });
      out.push({ m: 'addi', ops: [rd, rd, '0'], liSymbol: ops[1] });
      return out;
    }
    const signed = value | 0;
    if (signed >= -2048 && signed <= 2047) {
      out.push({ m: 'addi', ops: [rd, 'zero', String(signed)] });
      return out;
    }
    const hi = ((signed + 0x800) >> 12) & 0xfffff;
    const lo = signed - (hi << 12);
    out.push({ m: 'lui', ops: [rd, String(hi)] });
    out.push({ m: 'addi', ops: [rd, rd, String(lo)] });
    return out;
  }

  if (mnem === 'la') {
    if (ops.length !== 2) return fail('la needs two operands: la rd, symbol');
    const hi = { m: 'auipc', ops: [ops[0], '0'], reloc: 'pcrel_hi', symbol: ops[1] };
    const lo = { m: 'addi', ops: [ops[0], ops[0], '0'], reloc: 'pcrel_lo', symbol: ops[1], hiDesc: hi };
    out.push(hi, lo);
    return out;
  }

  if (mnem === 'call' || mnem === 'tail') {
    if (ops.length !== 1) return fail(`${mnem} needs one operand: ${mnem} symbol`);
    const rd = mnem === 'call' ? 'ra' : 't6';
    const hi = { m: 'auipc', ops: [rd, '0'], reloc: 'pcrel_hi', symbol: ops[0] };
    const lo = { m: 'jalr', ops: [rd, rd, '0'], reloc: 'pcrel_lo', symbol: ops[0], hiDesc: hi };
    out.push(hi, lo);
    return out;
  }

  // lw rd, label  /  sw rs, label  (address relocation, MARS style)
  if ((LOAD_OPS[mnem] !== undefined || STORE_OPS[mnem] !== undefined) && ops.length === 2 && !parseMemOperand(ops[1])) {
    const isLoad = LOAD_OPS[mnem] !== undefined;
    const rd = ops[0];
    const tmp = isLoad ? rd : 't6';
    const hi = { m: 'auipc', ops: [tmp, '0'], reloc: 'pcrel_hi', symbol: ops[1] };
    const lo = isLoad
      ? { m: mnem, ops: [rd, `0(${tmp})`], reloc: 'pcrel_lo_mem', symbol: ops[1], hiDesc: hi, pseudo: `${mnem} ${ops.join(', ')}` }
      : { m: mnem, ops: [rd, `0(${tmp})`], reloc: 'pcrel_lo_mem', symbol: ops[1], hiDesc: hi };
    out.push(hi, lo);
    return out;
  }

  out.push({ m: mnem, ops });
  return out;
}

/* ---------------- pass two: encoding ---------------- */

const enc = {
  r: (f7, rs2, rs1, f3, rd, op) => ((f7 & 0x7f) << 25) | ((rs2 & 31) << 20) | ((rs1 & 31) << 15) | ((f3 & 7) << 12) | ((rd & 31) << 7) | (op & 0x7f),
  i: (imm, rs1, f3, rd, op) => ((imm & 0xfff) << 20) | ((rs1 & 31) << 15) | ((f3 & 7) << 12) | ((rd & 31) << 7) | (op & 0x7f),
  s: (imm, rs2, rs1, f3, op) => (((imm >> 5) & 0x7f) << 25) | ((rs2 & 31) << 20) | ((rs1 & 31) << 15) | ((f3 & 7) << 12) | ((imm & 31) << 7) | (op & 0x7f),
  b: (imm, rs2, rs1, f3, op) => (((imm >> 12) & 1) << 31) | (((imm >> 5) & 0x3f) << 25) | ((rs2 & 31) << 20) | ((rs1 & 31) << 15) | ((f3 & 7) << 12) | (((imm >> 1) & 0xf) << 8) | (((imm >> 11) & 1) << 7) | (op & 0x7f),
  u: (imm, rd, op) => ((imm & 0xfffff) << 12) | ((rd & 31) << 7) | (op & 0x7f),
  j: (imm, rd, op) => (((imm >> 20) & 1) << 31) | (((imm >> 1) & 0x3ff) << 21) | (((imm >> 11) & 1) << 20) | (((imm >> 12) & 0xff) << 12) | ((rd & 31) << 7) | (op & 0x7f),
};

export function assemble(source) {
  const errors = [];
  const symbols = Object.create(null);
  const statements = parseStatements(source);
  const instructions = [];   // {addr, word, text, line, section}
  const dataSegments = [];   // {addr, bytes}
  const equ = Object.create(null);

  /* --- pass one: symbols and layout --- */
  let pc = TEXT_BASE;
  const layout = [];         // per statement: {addr} or {words:[descs]} etc.
  const dataQueue = [];

  for (const st of statements) {
    if (st.kind === 'labels') {
      for (const name of st.labels) {
        if (symbols[name] !== undefined) errors.push({ line: st.line, severity: 'error', message: `duplicate label "${name}"` });
        symbols[name] = st.section === 'text' ? pc : null;   // data labels filled below
        if (st.section !== 'text') dataQueue.push({ label: name, stmt: st });
      }
      continue;
    }
    if (st.kind === 'section') continue;
    if (st.kind === 'directive') {
      const dir = st.dir;
      if (NOOP_DIRECTIVES.has(dir)) continue;
      if (dir === '.equ' || dir === '.set') {
        const words = st.args.length === 1 ? st.args[0].split(/\s+/) : st.args;
        const name = (words[0] || '').trim();
        const value = evalExpr(words.slice(1).join(' '), { ...equ, ...symbols });
        if (!name) errors.push({ line: st.line, severity: 'error', message: `${dir} needs a name` });
        else if (value === null) errors.push({ line: st.line, severity: 'error', message: `cannot evaluate ${dir} value` });
        else equ[name] = value | 0;
        continue;
      }
      if (st.section === 'text') {
        if (dir === '.word' || dir === '.half' || dir === '.byte') {
          const unit = dir === '.word' ? 4 : dir === '.half' ? 2 : 1;
          for (const arg of st.args) {
            instructions.push({ addr: pc, word: null, text: `${dir} ${arg}`, line: st.line, raw: { dir, arg, unit } });
            pc += unit;
          }
          continue;
        }
        if (dir === '.align' || dir === '.balign') {
          const n = evalExpr(st.args[0] || '4', { ...equ, ...symbols });
          const align = n && n > 0 ? n : 4;
          pc = Math.ceil(pc / align) * align;
          continue;
        }
        if (dir === '.space' || dir === '.zero') {
          const n = evalExpr(st.args[0] || '0', { ...equ, ...symbols }) || 0;
          pc += Math.max(0, n);
          continue;
        }
        errors.push({ line: st.line, severity: 'error', message: `${dir} is only allowed in .data or .bss` });
        continue;
      }
      dataQueue.push({ stmt: st, dir });
      continue;
    }
    if (st.kind === 'instr') {
      if (st.section === 'text') {
        const descs = expandInstruction(st.mnem, st.ops, st.line, errors);
        for (const d of descs) {
          instructions.push({ addr: pc, word: null, text: d.pseudo || renderText(d), line: st.line, desc: d, sourceText: st.text });
          pc += 4;
        }
        continue;
      }
      // an instruction outside .text is an error the simulator cannot run
      errors.push({ line: st.line, severity: 'error', message: `${st.mnem} must be in .text, not .${st.section}` });
      continue;
    }
  }

  const textEnd = pc;
  let dataPc = Math.ceil(textEnd / 4) * 4;

  /* --- data layout --- */
  for (const item of dataQueue) {
    if (item.label) {
      symbols[item.label] = dataPc;
      continue;
    }
    const st = item.stmt;
    const dir = item.dir;
    if (dir === '.align' || dir === '.balign') {
      const n = evalExpr(st.args[0] || '4', { ...equ, ...symbols });
      const align = n && n > 0 ? n : 4;
      dataPc = Math.ceil(dataPc / align) * align;
      continue;
    }
    if (dir === '.space' || dir === '.zero') {
      const n = evalExpr(st.args[0] || '0', { ...equ, ...symbols }) || 0;
      if (st.section === 'bss') continue;   // zero filled, no image needed
      dataSegments.push({ addr: dataPc, bytes: new Uint8Array(Math.max(0, n)) });
      dataPc += Math.max(0, n);
      continue;
    }
    if (dir === '.asciz' || dir === '.string' || dir === '.ascii') {
      const bytes = [];
      for (const lit of stringLiterals(st.text)) bytes.push(...unescapeString(lit));
      if (dir !== '.ascii') bytes.push(0);
      dataSegments.push({ addr: dataPc, bytes: new Uint8Array(bytes) });
      dataPc += bytes.length;
      continue;
    }
    if (dir === '.word' || dir === '.half' || dir === '.byte') {
      const unit = dir === '.word' ? 4 : dir === '.half' ? 2 : 1;
      const bytes = new Uint8Array(unit * st.args.length);
      const view = new DataView(bytes.buffer);
      st.args.forEach((arg, i) => {
        const value = evalExpr(arg, { ...equ, ...symbols });
        if (value === null) {
          errors.push({ line: st.line, severity: 'error', message: `unknown symbol in "${arg}"` });
          return;
        }
        const at = i * unit;
        if (unit === 4) view.setUint32(at, value >>> 0, true);
        else if (unit === 2) view.setUint16(at, value & 0xffff, true);
        else view.setUint8(at, value & 0xff);
      });
      if (st.section !== 'bss') dataSegments.push({ addr: dataPc, bytes });
      dataPc += bytes.length;
      continue;
    }
    errors.push({ line: st.line, severity: 'error', message: `${dir} is not a data directive` });
  }

  /* --- pass two: encode text --- */
  const allSymbols = { ...symbols, ...equ };
  const listing = [];
  for (const item of instructions) {
    const addr = item.addr;
    if (item.raw) {
      const { dir, arg, unit } = item.raw;
      const value = evalExpr(arg, allSymbols);
      if (value === null) {
        errors.push({ line: item.line, severity: 'error', message: `unknown symbol in "${arg}"` });
        item.word = 0;
      } else {
        item.word = value >>> 0;
        item.size = unit;
      }
      listing.push({ addr, word: item.word, text: item.text, line: item.line, size: unit, section: 'text' });
      continue;
    }
    item.desc.addr = addr;
    const word = encodeOne(item.desc, addr, allSymbols, errors, item.line);
    item.word = word >>> 0;
    listing.push({
      addr, word: item.word, text: item.text, line: item.line, size: 4,
      source: item.sourceText, section: 'text',
    });
  }

  const textBytes = new Uint8Array(textEnd);
  for (const item of instructions) {
    const size = item.size || 4;
    for (let i = 0; i < size && item.addr + i < textEnd; i++) {
      textBytes[item.addr + i] = (item.word >>> (8 * i)) & 0xff;
    }
  }
  const entry = allSymbols._start !== undefined ? allSymbols._start : TEXT_BASE;
  const dataStart = Math.ceil(textEnd / 4) * 4;

  return {
    ok: errors.length === 0,
    diagnostics: errors.slice(0, 25),
    errorCount: errors.length,
    listing,
    textBytes,
    textEnd,
    dataStart,
    dataEnd: dataPc,
    dataSegments,
    symbols: allSymbols,
    entry,
  };
}

function renderText(desc) {
  if (desc.reloc === 'pcrel_hi') return `${desc.m} ${desc.ops[0]}, %pcrel_hi(${desc.symbol})`;
  if (desc.reloc === 'pcrel_lo') return `${desc.m} ${desc.ops[0]}, ${desc.ops[1]}, %pcrel_lo(${desc.symbol})`;
  if (desc.reloc === 'pcrel_lo_mem') return `${desc.m} ${desc.ops[0]}, %pcrel_lo(${desc.symbol})(${desc.ops[1].replace(/^[^(]*\(|\)$/g, '')})`;
  return `${desc.m} ${desc.ops.join(', ')}`;
}

function encodeOne(desc, addr, symbols, errors, line) {
  const m = desc.m;
  const ops = desc.ops || [];
  const fail = message => { errors.push({ line, severity: 'error', message }); return 0; };
  const reg = (tok, role) => {
    const r = regNumber(tok);
    if (r < 0) { fail(`${role} must be a register, got "${tok}"`); return 0; }
    return r;
  };
  const imm = (tok, what) => {
    const v = evalExpr(tok, symbols);
    if (v === null) { fail(`${what} must be a number or a known label, got "${tok}"`); return 0; }
    return v;
  };

  if (desc.liSymbol) {
    const value = evalExpr(desc.liSymbol, symbols);
    if (value === null) return fail(`unknown symbol "${desc.liSymbol}"`);
    const signed = value | 0;
    const rd = reg(ops[0], 'rd');
    if (desc.m === 'lui') return enc.u(((signed + 0x800) >> 12) & 0xfffff, rd, 0x37);
    const lo = signed - ((((signed + 0x800) >> 12) & 0xfffff) << 12);
    return enc.i(lo, rd, 0, rd, 0x13);
  }
  if (desc.reloc === 'pcrel_hi') {
    const target = evalExpr(desc.symbol, symbols);
    if (target === null) return fail(`unknown label "${desc.symbol}"`);
    const rd = reg(ops[0], 'rd');
    const delta = target - addr;
    return enc.u(((delta + 0x800) >> 12) & 0xfffff, rd, 0x17);
  }
  if (desc.reloc === 'pcrel_lo' || desc.reloc === 'pcrel_lo_mem') {
    const target = evalExpr(desc.symbol, symbols);
    if (target === null) return fail(`unknown label "${desc.symbol}"`);
    const hiAddr = desc.hiDesc.addr !== undefined ? desc.hiDesc.addr : addr - 4;
    const delta = target - hiAddr;
    const lo = delta - (((delta + 0x800) >> 12) << 12);
    if (desc.reloc === 'pcrel_lo') {
      const rd = reg(ops[0], 'rd');
      const rs1 = reg(ops[1], 'rs1');
      const opcode = desc.m === 'jalr' ? 0x67 : 0x13;   // call and tail are jalr, la is addi
      return enc.i(lo, rs1, 0, rd, opcode);
    }
    const rd = reg(ops[0], 'rd');
    const mem = parseMemOperand(ops[1]);
    const base = reg(mem.base, 'base register');
    if (LOAD_OPS[m] !== undefined) return enc.i(lo, base, LOAD_OPS[m], rd, 0x03);
    return enc.s(lo, rd, base, STORE_OPS[m], 0x23);
  }

  if (R_OPS[m]) {
    if (ops.length !== 3) return fail(`${m} needs three operands`);
    const [f3, f7] = R_OPS[m];
    return enc.r(f7, reg(ops[2], 'rs2'), reg(ops[1], 'rs1'), f3, reg(ops[0], 'rd'), 0x33);
  }
  if (I_OPS[m] !== undefined) {
    if (ops.length !== 3) return fail(`${m} needs three operands: ${m} rd, rs1, imm`);
    const value = imm(ops[2], 'immediate');
    if (value < -2048 || value > 2047) return fail(`immediate ${value} does not fit in 12 bits`);
    return enc.i(value, reg(ops[1], 'rs1'), I_OPS[m], reg(ops[0], 'rd'), 0x13);
  }
  if (SHIFT_OPS[m] !== undefined) {
    if (ops.length !== 3) return fail(`${m} needs three operands: ${m} rd, rs1, shamt`);
    const shamt = imm(ops[2], 'shift amount');
    if (shamt < 0 || shamt > 31) return fail(`shift amount ${shamt} must be 0 to 31`);
    const [f3, funct7] = SHIFT_OPS[m];
    return enc.i(funct7 | shamt, reg(ops[1], 'rs1'), f3, reg(ops[0], 'rd'), 0x13);
  }
  if (LOAD_OPS[m] !== undefined) {
    if (ops.length !== 2) return fail(`${m} needs two operands: ${m} rd, offset(rs1)`);
    const mem = parseMemOperand(ops[1]);
    if (!mem) return fail(`${m} needs an address like 0(sp) or 8(s0)`);
    const value = imm(mem.offset || '0', 'offset');
    if (value < -2048 || value > 2047) return fail(`offset ${value} does not fit in 12 bits`);
    return enc.i(value, reg(mem.base, 'base register'), LOAD_OPS[m], reg(ops[0], 'rd'), 0x03);
  }
  if (STORE_OPS[m] !== undefined) {
    if (ops.length !== 2) return fail(`${m} needs two operands: ${m} rs2, offset(rs1)`);
    const mem = parseMemOperand(ops[1]);
    if (!mem) return fail(`${m} needs an address like 0(sp) or 8(s0)`);
    const value = imm(mem.offset || '0', 'offset');
    if (value < -2048 || value > 2047) return fail(`offset ${value} does not fit in 12 bits`);
    return enc.s(value, reg(ops[0], 'rs2'), reg(mem.base, 'base register'), STORE_OPS[m], 0x23);
  }
  if (BRANCH_OPS[m] !== undefined) {
    if (ops.length !== 3) return fail(`${m} needs three operands: ${m} rs1, rs2, label`);
    const target = evalExpr(ops[2], symbols);
    if (target === null) return fail(`unknown label "${ops[2]}"`);
    const offset = target - addr;
    if (offset < -4096 || offset > 4094) return fail(`branch to "${ops[2]}" is out of range`);
    if (offset % 2) return fail(`branch to "${ops[2]}" is not 2 byte aligned`);
    return enc.b(offset, reg(ops[1], 'rs2'), reg(ops[0], 'rs1'), BRANCH_OPS[m], 0x63);
  }
  if (m === 'lui' || m === 'auipc') {
    if (ops.length !== 2) return fail(`${m} needs two operands: ${m} rd, imm`);
    let value = imm(ops[1], 'immediate');
    if (value > 0xfffff) return fail(`immediate ${value} does not fit in 20 bits`);
    return enc.u(value & 0xfffff, reg(ops[0], 'rd'), m === 'lui' ? 0x37 : 0x17);
  }
  if (m === 'jal') {
    if (ops.length !== 2) return fail('jal needs two operands: jal rd, label');
    const target = evalExpr(ops[1], symbols);
    if (target === null) return fail(`unknown label "${ops[1]}"`);
    const offset = target - addr;
    if (offset < -(1 << 20) || offset > (1 << 20) - 2) return fail(`jump to "${ops[1]}" is out of range`);
    if (offset % 2) return fail(`jump to "${ops[1]}" is not 2 byte aligned`);
    return enc.j(offset, reg(ops[0], 'rd'), 0x6f);
  }
  if (m === 'jalr') {
    if (ops.length < 2) return fail('jalr needs at least two operands: jalr rd, offset(rs1)');
    if (ops.length === 2 && parseMemOperand(ops[1])) {
      const mem = parseMemOperand(ops[1]);
      const value = imm(mem.offset || '0', 'offset');
      return enc.i(value, reg(mem.base, 'base register'), 0, reg(ops[0], 'rd'), 0x67);
    }
    const value = ops[2] !== undefined ? imm(ops[2], 'offset') : 0;
    return enc.i(value, reg(ops[1], 'rs1'), 0, reg(ops[0], 'rd'), 0x67);
  }
  if (m === 'ecall') return 0x00000073;
  if (m === 'ebreak') return 0x00100073;
  if (m === 'fence' || m === 'fence.i') return 0x0ff0000f;
  return fail(`unknown instruction "${m}"`);
}

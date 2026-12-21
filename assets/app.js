// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Tarun Choudhary
// This file is part of webcompiler.online and is licensed under the GNU Affero
// General Public License, version 3 or (at your option) any later version.
// Full text: LICENSE in this folder. Third party components keep their own
// licences: see THIRD-PARTY.md.
// webcompiler RISC-V — the front end.
// This file only draws and listens. Assembling, stepping and running live
// behind engine/index.js: init, load, run, step, reset, dump, feed, stop.
import { RiscvEngine } from '../engine/index.js';
import { createEditor } from './editor.bundle.js';

const $ = id => document.getElementById(id);
const els = {
  runBtn: $('runBtn'), runLabel: $('runLabel'), stepBtn: $('stepBtn'), resetBtn: $('resetBtn'),
  stopBtn: $('stopBtn'), duration: $('duration'), output: $('output'), bootNote: $('bootNote'),
  bootMsg: $('bootMsg'), themeToggle: $('themeToggle'), snippetSelect: $('snippetSelect'),
  cursorPos: $('cursorPos'), inputBar: $('inputBar'), stdinInput: $('stdinInput'), eofBtn: $('eofBtn'),
  listing: $('listing'), listingEmpty: $('listingEmpty'), listingMeta: $('listingMeta'),
  listingScroll: $('listingScroll'), regBody: $('regBody'), regPc: $('regPc'), regSteps: $('regSteps'),
  memRows: $('memRows'), memAddr: $('memAddr'), memNote: $('memNote'),
};

const ISOLATED = self.crossOriginIsolated === true && typeof SharedArrayBuffer === 'function';
const HEX = value => '0x' + (value >>> 0).toString(16).padStart(8, '0');
const HEX4 = value => '0x' + (value >>> 0).toString(16).padStart(4, '0');

const REG_ABI = ['zero', 'ra', 'sp', 'gp', 'tp', 't0', 't1', 't2', 's0', 's1',
  'a0', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 's2', 's3', 's4', 's5', 's6', 's7',
  's8', 's9', 's10', 's11', 't3', 't4', 't5', 't6'];

const EXAMPLES = {
  hello: `# Hello, world on RV32IM.
# a7 carries the system call number, a0 the argument.
#   1 print int   4 print string   11 print char   10 exit

    .text
    .globl _start
_start:
    la   a0, message
    li   a7, 4              # print string
    ecall

    li   a0, 42
    li   a7, 1              # print int
    ecall

    li   a0, '\\n'
    li   a7, 11             # print char
    ecall

    li   a7, 10             # exit
    ecall

    .data
message: .asciz "Hello, RISC-V!\\n"
`,
  sum: `# Add 1 to 10 with a counted loop.

    .text
    .globl _start
_start:
    li   t0, 0              # total
    li   t1, 1              # i
    li   t2, 10             # last value

loop:
    add  t0, t0, t1
    addi t1, t1, 1
    ble  t1, t2, loop       # repeat while i <= 10

    mv   a0, t0
    li   a7, 1              # print int
    ecall

    li   a0, '\\n'
    li   a7, 11
    ecall

    li   a7, 10             # exit
    ecall
`,
  fib: `# Fibonacci by recursion, with a real stack frame.
# fib(10) = 55.

    .text
    .globl _start
_start:
    li   a0, 10
    call fib
    li   a7, 1              # print int
    ecall
    li   a7, 10             # exit
    ecall

fib:                        # a0 in, a0 out
    addi sp, sp, -16
    sw   ra, 12(sp)
    sw   s0, 8(sp)
    sw   s1, 4(sp)

    li   t0, 2
    blt  a0, t0, fib_base

    mv   s0, a0
    addi a0, s0, -1
    call fib
    mv   s1, a0
    addi a0, s0, -2
    call fib
    add  a0, a0, s1
    j    fib_done

fib_base:
    mv   a0, a0

fib_done:
    lw   ra, 12(sp)
    lw   s0, 8(sp)
    lw   s1, 4(sp)
    addi sp, sp, 16
    ret
`,
  sort: `# Bubble sort five words in memory, then print them.
# Watch .data change in the Memory panel while you step.

    .data
arr:    .word 5, 3, 9, 1, 7
count:  .word 5

    .text
    .globl _start
_start:
    la   s0, arr
    lw   s1, count
    li   t0, 0              # i

outer:
    addi t1, s1, -1
    bge  t0, t1, done
    li   t2, 0              # j

inner:
    addi t3, s1, -1
    sub  t3, t3, t0
    bge  t2, t3, next

    slli t4, t2, 2
    add  t4, s0, t4
    lw   t5, 0(t4)
    lw   t6, 4(t4)
    ble  t5, t6, noswap
    sw   t6, 0(t4)          # swap the pair
    sw   t5, 4(t4)

noswap:
    addi t2, t2, 1
    j    inner

next:
    addi t0, t0, 1
    j    outer

done:
    li   t0, 0

print:
    bge  t0, s1, finish
    slli t1, t0, 2
    add  t1, s0, t1
    lw   a0, 0(t1)
    li   a7, 1
    ecall
    li   a0, ' '
    li   a7, 11
    ecall
    addi t0, t0, 1
    j    print

finish:
    li   a7, 10
    ecall
`,
  input: `# Input during the run: the program pauses and the input bar opens.
#   5 read int   8 read string   12 read char

    .text
    .globl _start
_start:
    la   a0, ask_name
    li   a7, 4
    ecall

    la   a0, name
    li   a1, 32
    li   a7, 8              # read a line into name
    ecall

    la   a0, greeting
    li   a7, 4
    ecall
    la   a0, name
    li   a7, 4
    ecall

    la   a0, ask_count
    li   a7, 4
    ecall
    li   a7, 5              # read an int
    ecall
    mv   t2, a0

    li   t0, 1
count:
    bgt  t0, t2, done
    mv   a0, t0
    li   a7, 1
    ecall
    li   a0, ' '
    li   a7, 11
    ecall
    addi t0, t0, 1
    j    count

done:
    li   a0, '\\n'
    li   a7, 11
    ecall
    li   a7, 10
    ecall

    .data
ask_name:  .asciz "Your name? "
greeting:  .asciz "\\nHello, "
ask_count: .asciz "! Count to: "
name:      .space 32
`,
  error: `# A word store must sit on a 4 byte boundary.
# The store below is two bytes off, so the simulator stops with a fault.

    .text
    .globl _start
_start:
    la   a0, opening
    li   a7, 4
    ecall

    li   t0, 1024           # somewhere in .data
    li   t1, 7
    sw   t1, 2(t0)          # 1026 is not a multiple of 4

    la   a0, never
    li   a7, 4
    ecall
    li   a7, 10
    ecall

    .data
opening: .asciz "Writing a word two bytes off...\\n"
never:   .asciz "this line is never reached\\n"
`,
};

const DOC_KEY = 'wc-doc-riscv';

/* ---------------- theme ---------------- */
const rootEl = document.documentElement;
let dark = localStorage.getItem('wc-theme') !== 'light';
function applyTheme() {
  rootEl.dataset.theme = dark ? 'dark' : 'light';
  editor?.setDark(dark);
  localStorage.setItem('wc-theme', dark ? 'dark' : 'light');
}
els.themeToggle.addEventListener('click', () => { dark = !dark; applyTheme(); });

/* ---------------- editor ---------------- */
const editor = createEditor({
  parent: $('editor'),
  doc: localStorage.getItem(DOC_KEY) || EXAMPLES.hello,
  language: 'riscv',
  dark,
  onChange: text => { localStorage.setItem(DOC_KEY, text); markStale(); },
  onCursor: ({ line, col }) => { els.cursorPos.textContent = `Ln ${line}, Col ${col}`; },
  onRun: () => runCode(),
});
applyTheme();

els.snippetSelect.addEventListener('change', () => {
  const key = els.snippetSelect.value;
  if (key && EXAMPLES[key]) editor.setDoc(EXAMPLES[key]);
  els.snippetSelect.value = '';
});

/* ---------------- panes ---------------- */
document.querySelectorAll('.ptab').forEach(tab => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.ptab').forEach(t => t.classList.toggle('active', t === tab));
    document.querySelectorAll('.pane').forEach(p => p.classList.toggle('active', p.id === 'pane-' + tab.dataset.pane));
    if (tab.dataset.pane === 'memory') refreshMemory();
  });
});
function showPane(name) {
  document.querySelector(`.ptab[data-pane="${name}"]`)?.click();
}
const paneVisible = name => $(`pane-${name}`)?.classList.contains('active');

/* ---------------- output ---------------- */
/* The echo of a typed line belongs under the prompt that asked for it, never
   above it. The prompt is printed by the program, so when the output so far
   still ends with a newline the prompt has not reached the page yet: the echo
   is held and printed after the next piece of output, which is the prompt. */
let outEndsWithNewline = true;
let pendingEcho = null;

function appendOutput(text, cls) {
  if (pendingEcho !== null) {
    const held = pendingEcho;
    pendingEcho = null;
    rawAppend(text, cls);
    rawAppend(held, 'out-stdin');
    outEndsWithNewline = true;
    return;
  }
  rawAppend(text, cls);
  outEndsWithNewline = /\n$/.test(text);
}

function echoTypedLine(value, cls) {
  const line = value + '\n';
  if (outEndsWithNewline === false) { rawAppend(line, cls || 'out-stdin'); return; }
  pendingEcho = line;
  setTimeout(() => {
    if (pendingEcho === null) return;
    const held = pendingEcho;
    pendingEcho = null;
    rawAppend(held, cls || 'out-stdin');
    outEndsWithNewline = true;
  }, 2500);
}

function rawAppend(text, cls) {
  const span = document.createElement('span');
  if (cls) span.className = cls;
  span.textContent = text;
  els.output.appendChild(span);
  els.output.scrollTop = els.output.scrollHeight;
}
function clearOutput() { els.output.textContent = ''; pendingEcho = null; outEndsWithNewline = true; }

/* ---------------- live input ---------------- */
let liveActive = false;
function showInputBar(show) {
  liveActive = show;
  els.inputBar.hidden = !show;
  if (show) els.stdinInput.focus();
}
let noInputNoted = false;
function noteInputSupport() {
  if (ISOLATED || noInputNoted) return;
  noInputNoted = true;
  appendOutput(
    '# this page is not cross-origin isolated: it did not receive\n' +
    '# Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp.\n' +
    '# Without them a running program cannot pause for a line, so a program that reads input\n' +
    '# stops at the read. This app has no stdin tab, so the site has to send those headers.\n',
    'out-warn',
  );
}

els.inputBar.addEventListener('submit', (event) => {
  event.preventDefault();
  if (!liveActive) return;
  const value = els.stdinInput.value;
  if (engine.feed(value + '\n')) {
    echoTypedLine(value);
    els.stdinInput.value = '';
    showInputBar(false);
  } else {
    appendOutput('# input not sent: the buffer is full or input is closed\n', 'out-warn');
  }
});

els.eofBtn.addEventListener('click', () => {
  engine.eof();
  showInputBar(false);
  appendOutput('# end of input sent\n', 'out-meta');
});

/* ---------------- engine ---------------- */
const engine = new RiscvEngine({
  onOutput: text => appendOutput(text, 'out-stdout'),
  onState: state => { if (busy) renderState(state); },
  onInput: () => {
    if (ISOLATED) showInputBar(true);
    else noteInputSupport();
  },
  onNoInput: () => noteInputSupport(),
});

let ready = false;
let busy = false;
let built = null;          // last successful assemble reply
let stale = false;         // source changed since the last assemble
let breakpoints = new Set();
let lastState = null;
let focusAddr = 0;

function renderStatus() {
  els.runBtn.disabled = !ready || busy;
  els.stepBtn.disabled = !ready || busy;
  els.resetBtn.disabled = !ready || busy || !built;
  els.stopBtn.disabled = !busy;
}
function setBusy(next) { busy = next; renderStatus(); }

async function boot() {
  els.runLabel.textContent = 'Loading…';
  els.runBtn.classList.add('loading');
  try {
    await engine.init();
    ready = true;
    els.runBtn.classList.remove('loading');
    els.runLabel.textContent = 'Run';
    renderStatus();
    els.bootNote.style.display = 'none';
    appendOutput('# engine ready: RV32IM assembler and simulator, 512 KiB of memory\n', 'out-meta');
    appendOutput('# Run or Ctrl+Enter runs to the end, Step runs one instruction.\n\n', 'out-meta');
    await assemble();
  } catch (error) {
    els.runBtn.classList.remove('loading');
    els.runLabel.textContent = 'Failed';
    els.runBtn.disabled = true;
    els.bootMsg.innerHTML = '<strong>Engine failed to start</strong>';
    const detail = document.createElement('div');
    detail.textContent = error.message;
    els.bootMsg.appendChild(detail);
    els.bootNote.querySelector('.spinner').style.display = 'none';
  }
}

/* ---------------- assemble ---------------- */
function markStale() {
  if (!built) return;
  stale = true;
  els.listingMeta.textContent = 'edited: press Run or Step to rebuild';
}

async function assemble({ quiet = false } = {}) {
  if (!ready) return false;
  const source = editor.getDoc();
  try {
    const reply = await engine.load(source);
    if (!reply.assembled) {
      built = null;
      stale = false;
      renderListingEmpty('Assembly failed. The diagnostics are in the Output panel.');
      els.listingMeta.textContent = `${reply.errorCount} error${reply.errorCount === 1 ? '' : 's'}`;
      if (!quiet) {
        clearOutput();
        appendOutput(`# assembling main.s\n`, 'out-meta');
        for (const d of reply.diagnostics) {
          appendOutput(`✗ main.s:${d.line}: ${d.message}\n`, 'out-err');
        }
        showPane('output');
      }
      lastState = null;
      renderRegisters(null);
      renderStatus();
      return false;
    }
    built = reply;
    stale = false;
    renderListing(reply);
    lastState = reply.state;
    renderState(reply.state);
    focusAddr = reply.dataStart && reply.dataStart < 0x80000 ? reply.dataStart : 0;
    els.listingMeta.textContent = `${reply.listing.length} instructions · text ${HEX4(0)} to ${HEX4(reply.textEnd - 1)} · data ${HEX4(reply.dataStart)}`;
    renderStatus();
    return true;
  } catch (error) {
    appendOutput(`\n[engine] ${error.message}\n`, 'out-warn');
    return false;
  }
}

/* ---------------- listing ---------------- */
function renderListingEmpty(message) {
  els.listing.innerHTML = '';
  els.listingEmpty.hidden = false;
  els.listingEmpty.textContent = message;
}

function renderListing(reply) {
  els.listingEmpty.hidden = true;
  const frag = document.createDocumentFragment();
  for (const item of reply.listing) {
    const row = document.createElement('div');
    row.className = 'lst-row';
    row.dataset.addr = String(item.addr);
    row.innerHTML = `<span class="lst-bp" title="Toggle breakpoint"></span>` +
      `<span class="lst-addr">${HEX4(item.addr)}</span>` +
      `<span class="lst-word">${(item.word >>> 0).toString(16).padStart(8, '0')}</span>` +
      `<span class="lst-text"></span>` +
      `<span class="lst-line" title="Go to source line">${item.line}</span>`;
    row.querySelector('.lst-text').textContent = item.text;
    row.addEventListener('click', (event) => {
      if (event.target.classList.contains('lst-line')) { editor.goto(item.line); return; }
      toggleBreakpoint(item.addr, row);
    });
    frag.appendChild(row);
  }
  els.listing.innerHTML = '';
  els.listing.appendChild(frag);
  highlightPc(lastState ? lastState.pc : 0, false);
}

function toggleBreakpoint(addr, row) {
  if (breakpoints.has(addr)) breakpoints.delete(addr); else breakpoints.add(addr);
  row.classList.toggle('has-bp', breakpoints.has(addr));
}

function highlightPc(pc, scroll = true) {
  const previous = els.listing.querySelector('.lst-row.current');
  if (previous) previous.classList.remove('current');
  const row = els.listing.querySelector(`.lst-row[data-addr="${pc}"]`);
  if (!row) return;
  row.classList.add('current');
  if (scroll) row.scrollIntoView({ block: 'nearest' });
}

/* ---------------- registers ---------------- */
function renderRegisters(state, changed = new Set()) {
  if (!state) {
    els.regBody.innerHTML = '';
    els.regPc.textContent = '0x00000000';
    els.regSteps.textContent = '0 instructions';
    return;
  }
  const half = (from, to) => {
    const table = document.createElement('table');
    table.className = 'regs';
    const body = document.createElement('tbody');
    for (let i = from; i < to; i++) {
      const tr = document.createElement('tr');
      if (changed.has(i)) tr.className = 'changed';
      const value = state.regs[i] >>> 0;
      tr.innerHTML = `<td class="name">x${i}</td><td class="alias">${REG_ABI[i]}</td>` +
        `<td class="val">${HEX(value)}</td><td class="dec">${(value | 0)}</td>`;
      body.appendChild(tr);
    }
    table.appendChild(body);
    return table;
  };
  els.regBody.innerHTML = '';
  const grid = document.createElement('div');
  grid.className = 'reg-grid';
  grid.append(half(0, 16), half(16, 32));
  els.regBody.appendChild(grid);
  els.regPc.textContent = HEX(state.pc);
  els.regSteps.textContent = `${state.steps} instruction${state.steps === 1 ? '' : 's'}`;
}

function renderState(state) {
  const changed = new Set();
  if (lastState && state) {
    for (let i = 0; i < 32; i++) if (lastState.regs[i] !== state.regs[i]) changed.add(i);
  }
  lastState = state;
  renderRegisters(state, changed);
  highlightPc(state.pc);
  if (paneVisible('memory')) refreshMemory();
}

/* ---------------- memory ---------------- */
async function refreshMemory() {
  if (!built) { els.memRows.innerHTML = ''; els.memNote.textContent = 'Press Run to assemble first.'; return; }
  const base = focusAddr & ~15;
  try {
    const reply = await engine.dump(base, 128);
    const written = new Set(reply.written || []);
    const frag = document.createDocumentFragment();
    for (let row = 0; row < 8; row++) {
      const start = base + row * 16;
      const div = document.createElement('div');
      div.className = 'mem-row';
      const addr = document.createElement('span');
      addr.className = 'addr';
      addr.textContent = HEX4(start);
      const bytes = document.createElement('span');
      bytes.className = 'bytes';
      let ascii = '';
      for (let i = 0; i < 16; i++) {
        const value = reply.bytes[row * 16 + i] ?? 0;
        const byte = document.createElement('i');
        byte.textContent = value.toString(16).padStart(2, '0');
        if (written.has(start + i)) byte.className = 'hot';
        bytes.appendChild(byte);
        if (i === 3 || i === 7 || i === 11) bytes.appendChild(document.createTextNode('  '));
        else if (i < 15) bytes.appendChild(document.createTextNode(' '));
        ascii += value >= 32 && value < 127 ? String.fromCharCode(value) : '.';
      }
      const text = document.createElement('span');
      text.className = 'ascii';
      text.textContent = ascii;
      div.append(addr, bytes, text);
      frag.appendChild(div);
    }
    els.memRows.innerHTML = '';
    els.memRows.appendChild(frag);
    els.memAddr.value = HEX4(base);
    els.memNote.textContent = `${HEX4(base)} to ${HEX4(base + 127)} · ` +
      `.text 0x0000-${HEX4(built.textEnd - 1)} · .data ${HEX4(built.dataStart)}-${HEX4(built.dataEnd - 1)} · stack top ${HEX4(0x80000)}`;
  } catch (error) {
    els.memNote.textContent = `could not read memory: ${error.message}`;
  }
}

document.querySelectorAll('[data-focus]').forEach(button => {
  button.addEventListener('click', () => {
    const which = button.dataset.focus;
    if (which === 'data') focusAddr = built ? built.dataStart : 0;
    else if (which === 'sp') focusAddr = lastState ? lastState.regs[2] : 0;
    else if (which === 'pc') focusAddr = lastState ? lastState.pc : 0;
    refreshMemory();
  });
});

els.memAddr.addEventListener('change', () => {
  const text = els.memAddr.value.trim();
  const value = /^0x/i.test(text) ? parseInt(text.slice(2), 16) : parseInt(text, 10);
  if (Number.isFinite(value) && value >= 0) { focusAddr = value; refreshMemory(); }
  else els.memAddr.value = HEX4(focusAddr);
});

/* ---------------- run / step / reset / stop ---------------- */
async function ensureBuilt() {
  if (!built || stale) return assemble();
  return true;
}

async function runCode() {
  if (!ready || busy) {
    if (!ready) appendOutput('# the engine is still starting\n', 'out-meta');
    else appendOutput('# a program is still running: press Stop first\n', 'out-warn');
    return;
  }
  clearOutput();
  els.duration.textContent = '';
  setBusy(true);
  showPane('output');
  showInputBar(false);
  try {
    if (!(await ensureBuilt())) return;
    appendOutput(`# running ${built.listing.length} instructions from ${HEX(built.entry)}\n`, 'out-meta');
    const result = await engine.run({ breakpoints: Array.from(breakpoints) });
    renderState(result.state || lastState);
    appendResult(result);
    if (result.status === 'timeout') { await engine.reset(); }
  } catch (error) {
    appendOutput(`\n[engine] ${error.message}\n`, 'out-warn');
  } finally {
    showInputBar(false);
    setBusy(false);
  }
}

async function stepOnce() {
  if (!ready || busy) return;
  setBusy(true);
  try {
    if (!(await ensureBuilt())) return;
    if (lastState && lastState.halted) await engine.reset();
    const reply = await engine.step();
    if (reply.status === 'timeout') {
      appendOutput(`\n⏱ ${reply.error?.message || 'the step did not finish'}\n`, 'out-warn');
      await engine.reset();
      return;
    }
    renderState(reply.state);
    showPane('registers');
    if (reply.status === 'error') {
      appendOutput(`\n✗ ${reply.error.message} · pc ${HEX(reply.error.pc ?? reply.state.pc)}\n`, 'out-err');
      showPane('output');
    } else if (reply.status === 'halt') {
      appendOutput(`\n✓ the program stopped (${reply.state.stopReason || 'halt'}) after ${reply.state.steps} instructions\n`, 'out-ok');
    }
  } catch (error) {
    appendOutput(`\n[engine] ${error.message}\n`, 'out-warn');
  } finally {
    setBusy(false);
  }
}

function appendResult(result) {
  const state = result.state || {};
  if (result.status === 'ok') {
    appendOutput(`\n✓ done · ${result.steps} instructions · ${Math.round(result.durationMs)} ms\n`, 'out-ok');
    if (state.exitCode) appendOutput(`exit code ${state.exitCode}\n`, 'out-meta');
  } else if (result.status === 'ebreak') {
    appendOutput(`\n✓ stopped by ebreak at ${HEX(state.pc)} · ${result.steps} instructions\n`, 'out-ok');
  } else if (result.status === 'breakpoint') {
    appendOutput(`\n⏸ breakpoint at ${HEX(state.pc)} · ${result.steps} instructions\n`, 'out-accent');
  } else if (result.status === 'stopped') {
    appendOutput(`\n■ stopped at ${HEX(state.pc)} · ${result.steps} instructions\n`, 'out-warn');
  } else if (result.status === 'timeout') {
    appendOutput(`\n⏱ ${result.error?.message || 'stopped: the program did not finish'}\n`, 'out-warn');
  } else {
    appendOutput(`\n✗ ${result.error?.message || 'the program failed'}` +
      `${result.error?.pc != null ? ` · pc ${HEX(result.error.pc)}` : ''}\n`, 'out-err');
  }
  els.duration.textContent = result.steps ? `${result.steps} instr · ${Math.round(result.durationMs)} ms` : '';
}

els.runBtn.addEventListener('click', runCode);
els.stepBtn.addEventListener('click', stepOnce);

els.resetBtn.addEventListener('click', async () => {
  if (!ready || busy) return;
  try {
    if (!built || stale) { await assemble(); return; }
    const reply = await engine.reset();
    clearOutput();
    appendOutput(`# machine reset · pc ${HEX(reply.state.pc)} · sp ${HEX(reply.state.regs[2])}\n`, 'out-meta');
    renderState(reply.state);
    showPane('output');
  } catch (error) {
    appendOutput(`\n[engine] ${error.message}\n`, 'out-warn');
  }
});

els.stopBtn.addEventListener('click', () => {
  appendOutput('\n# stop requested\n', 'out-meta');
  engine.stop();
  showInputBar(false);
});

/* ---------------- go ---------------- */
renderRegisters(null);
boot();

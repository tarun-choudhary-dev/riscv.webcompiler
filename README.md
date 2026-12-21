# webcompiler RISC-V

> **This folder is one language of the site, not a standalone app.** It needs the
> shared `assets/` folder that sits one level above it: the editor bundle, the
> stylesheet and the fonts live there and are used by every language. Deploy the
> whole tree, or copy `assets/` alongside this folder, and it works.

RV32IM assembly in the browser. The assembler and the simulator are the
project's own code, plain JavaScript in a Web Worker: no WebAssembly, no
compiler download, nothing to fetch. Registers, memory and a disassembly
listing update while the program runs or steps one instruction at a time.
Nothing typed here leaves the visitor's browser and no request goes to a third
party.

## What it is

- **Assembles RV32IM**: the RV32I base, the M extension (mul, div, rem and the
  high multiplies) and the pseudo instructions students actually write (`li`,
  `la`, `mv`, `ble`, `bgt`, `call`, `ret`, and so on). Directives: `.text`,
  `.data`, `.rodata`, `.bss`, `.word`, `.half`, `.byte`, `.asciz`, `.string`,
  `.ascii`, `.align`, `.space`, `.zero`, `.equ`.
- **Runs and steps**: Run goes to the end, Step runs one instruction, Reset puts
  the machine back at the entry point, Stop ends a runaway program. Click a row
  in the disassembly to set a breakpoint; Run then stops there.
- **Three panels**: Output (the program's own text, plus the timing line),
  Registers (pc, all 32 registers with their ABI names, hex and decimal, changed
  values highlighted) and Memory (a 128 byte window, buttons for `.data`, `sp`
  and `pc`, and bytes written since reset picked out in the accent colour).
- **A disassembly listing** under the editor: address, machine code word,
  instruction and the source line it came from, with the current pc marked and
  a click on the line number jumping back to the source.
- **Input during the run**, never before it: a program that issues a read system
  call pauses, the prompt it printed stays on screen and the input bar opens
  under the output. See "Live input and hosting" below.
- **Errors that name the place**: assembler errors come back as
  `main.s:12: unknown instruction "frobnicate"`, runtime faults as
  `word store at 0x402 is not aligned · pc 0x00000018`.
- **A deadline** so a runaway loop cannot hang the tab: 5 seconds of execution
  per Run, and a 12 second watchdog while a program waits for input.
- Dark theme Obsidian Gold and a light theme, remembered in `localStorage`. The
  editor text is remembered too.

## Layout

```
index.html                 the app shell
assets/app.css             all styles; every colour is a CSS variable
assets/app.js              UI only: it talks to the engine API and nothing else
assets/editor.bundle.js    vendored CodeMirror 6, no CDN
assets/fonts/              Inter and JetBrains Mono, self hosted
engine/index.js            THE ENGINE API: init, load, run, step, reset, dump, feed, stop, dispose
engine/riscv-worker.js     the Worker: assemble, run in slices, park for input
engine/assembler.js        two pass RV32IM assembler
engine/simulator.js        RV32IM interpreter, memory, system calls
_headers                   cross-origin isolation for live input
.nojekyll                  keeps GitHub Pages from dropping folders
```

`assets/app.js` imports only `engine/index.js`. The engine is one folder; a
different runtime behind the same API would not change the front end.

## Run locally

```
cd webcompiler-riscv
python3 -m http.server 8080
# open http://localhost:8080
```

`file://` does not work: Workers need HTTP. Any static server works, including
from a subdirectory.

## Live input and hosting

Input is asked for while the program runs, never before it. When the program
reaches a read system call, the run pauses, the prompt it printed stays in the
output and the input bar opens under it; the visitor types, presses Enter and
the program continues with that line. The bar is hidden until the program asks
and closes once it has the line. There is no stdin tab in this app.

That pause works through `SharedArrayBuffer`, which browsers only expose to a
**cross-origin isolated** page. The bundled `_headers` file sets the two headers
it needs:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

- **Hosts that honour `_headers`:** Cloudflare Pages and Netlify send both
  automatically. On nginx they are two `add_header` lines; on any host with a
  headers panel, add them there.
- **Hosts that do not:** GitHub Pages, plain object storage and anything that
  ignores `_headers` cannot send them. There the browser withholds
  `SharedArrayBuffer`, a running program cannot be paused, and the app says so
  in the console instead of failing silently: it prints that live input needs
  the two headers, and a program that reaches a read stops there with an error
  rather than carrying on with an empty answer.

## System calls

`a7` holds the number, `a0` the first argument, `a1` the second. The numbers
follow the RARS conventions, so a lab sheet written for RARS works here.

| a7 | call | arguments | result |
|---|---|---|---|
| 1 | print int | a0 | prints a0 as a signed decimal |
| 4 | print string | a0 | prints the NUL terminated string at a0 |
| 5 | read int | | a0 = the number typed, 0 at end of input |
| 8 | read string | a0 buffer, a1 length | stores the line at a0 with a NUL, at most a1 bytes |
| 10 | exit | | stops the program |
| 11 | print char | a0 | prints the low byte of a0 |
| 12 | read char | | a0 = the first character typed, 0 at end of input |
| 17, 93 | exit with code | a0 | stops the program, a0 is the exit code |
| 34 | print hex | a0 | prints a0 as `0x...` |

## Memory

One flat 512 KiB region. `.text` starts at `0x00000000`, `.data` follows the
text, and the stack pointer starts at `0x00080000` and grows down. Loads and
stores outside the region, and misaligned halfword and word accesses, stop the
program with a fault.

## Limits

- 5 seconds of execution per Run, 20 million instructions, whichever comes
  first. Output is capped at 64 KB per run.
- Step executes exactly one instruction; a fault leaves the pc on the faulting
  instruction so the listing shows where it happened.
- No compressed instructions, no floating point, no CSRs, no `sbrk`: the heap
  is whatever the program reserves in `.data` or on the stack.
- One file per run. There is no `.include`.

## Licence

The front end, the assembler and the simulator are the project's own code under
the GNU Affero General Public License, version 3 or later: see `LICENSE`.
CodeMirror, Lezer and the two fonts keep their own licences, listed with their
notices in `THIRD-PARTY.md`.

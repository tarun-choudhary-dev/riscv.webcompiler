# Third party components — webcompiler-riscv

The code in this folder written for webcompiler.online is licensed under the
GNU Affero General Public License, version 3 or later (see `LICENSE`). That does
not replace the licences of the components below, which keep their own terms and
notices and are redistributed unmodified.

| Component | Licence | Copyright | Where | Notice |
|---|---|---|---|---|
| CodeMirror 6 and Lezer, with the legacy modes used for the RISC-V syntax | MIT | Marijn Haverbeke | `assets/editor.bundle.js` | this file |
| Inter | SIL OFL 1.1 | The Inter Project Authors | `assets/fonts/` | this file |
| JetBrains Mono | SIL OFL 1.1 | JetBrains s.r.o. | `assets/fonts/` | this file |

## The engine is the project's own code

`engine/assembler.js`, `engine/simulator.js`, `engine/riscv-worker.js` and
`engine/index.js` are written for this app and carry the same AGPL header as the
front end. No third party assembler, simulator or WebAssembly module is bundled,
so there is no engine licence to carry beyond the editor and the fonts.

## CodeMirror 6 and Lezer

MIT License, Copyright (c) 2018-2026 Marijn Haverbeke and others.

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER
IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## Fonts

Inter and JetBrains Mono are used under the SIL Open Font License, version 1.1,
as latin subsets. The full licence text ships with each upstream release
(https://github.com/rsms/inter, https://github.com/JetBrains/JetBrainsMono).

## Nothing loads from a third party at runtime

Every byte this app needs is in this folder. No CDN, no analytics, no fonts from
a font service.

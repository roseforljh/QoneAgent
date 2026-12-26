# Third-party notices

## pi-web-access

The SSRF address classification and manual redirect validation in `apps/agent-runtime/src/web-fetch-security.ts` are adapted from [nicobailon/pi-web-access](https://github.com/nicobailon/pi-web-access), revision `f50da6e440f6a53f85c3b8087f4da45dc9c63c7b`. The upstream project is licensed under the MIT License. Copyright (c) 2025 Nico Bailon.

## Runtime dependencies

`undici` and `proxy-from-env` are used under their respective MIT licenses.

### [Koffi](https://github.com/Koromix/koffi) (`@koromix/koffi-win32-x64`)

MIT License

Copyright (C) 2026  Niels Martignène <niels.martignene@protonmail.com>

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the “Software”), to deal in
the Software without restriction, including without limitation the rights to use,
copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the
Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED “AS IS”, WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES
OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT
HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR
OTHER DEALINGS IN THE SOFTWARE.

## Office previews

Word previews use [docx-preview](https://github.com/VolodymyrBaydalka/docxjs) (Apache License 2.0, Copyright Volodymyr Baydalka) and its dependency JSZip (MIT). Spreadsheet previews use the SheetJS Community Edition `xlsx` package from `cdn.sheetjs.com` (Apache License 2.0, Copyright SheetJS LLC); embedded Excel charts are read with [@xmldom/xmldom](https://github.com/xmldom/xmldom) (MIT).

## Ponytail default global instructions

The Ponytail section in `apps/agent-runtime/src/default-global-instructions.md` is adapted from [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail/blob/c982cd411abb53323c4baa1baa3c2f020b8d0b08/.agents/rules/ponytail.md) under the MIT License (Copyright (c) 2026 DietrichGebert), with Qone additions for document heading and built-in skill enablement scope.

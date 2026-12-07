# Third-party notices

## pi-web-access

The SSRF address classification and manual redirect validation in `apps/agent-runtime/src/web-fetch-security.ts` are adapted from [nicobailon/pi-web-access](https://github.com/nicobailon/pi-web-access), revision `f50da6e440f6a53f85c3b8087f4da45dc9c63c7b`. The upstream project is licensed under the MIT License. Copyright (c) 2025 Nico Bailon.

## Runtime dependencies

`defuddle`, `linkedom`, `turndown`, `undici`, and `proxy-from-env` are used under their respective MIT licenses. Defuddle is used with `useAsync: false`, so its optional third-party extraction fallback is disabled.

## Office previews

Word previews use [docx-preview](https://github.com/VolodymyrBaydalka/docxjs) (Apache License 2.0, Copyright Volodymyr Baydalka) and its dependency JSZip (MIT). Spreadsheet previews use the SheetJS Community Edition `xlsx` package from `cdn.sheetjs.com` (Apache License 2.0, Copyright SheetJS LLC); embedded Excel charts are read with [@xmldom/xmldom](https://github.com/xmldom/xmldom) (MIT).

## Ponytail default global instructions

The Ponytail section in `apps/agent-runtime/src/default-global-instructions.md` is adapted from [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail/blob/c982cd411abb53323c4baa1baa3c2f020b8d0b08/.agents/rules/ponytail.md) under the MIT License (Copyright (c) 2026 DietrichGebert), with Qone additions for document heading and built-in skill enablement scope.

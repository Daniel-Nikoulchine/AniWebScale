# Third-party notices

This project includes and modifies software and generated shader data from:

- [Anime4K](https://github.com/bloc97/Anime4K), Copyright (c) 2019 bloc97.
- [Anime4K-WebGPU](https://github.com/Anime4KWebBoost/Anime4K-WebGPU), Copyright (c) 2012-2023 Scott Chacon and others.
- [Anime4K-WebExtension](https://github.com/chenmozhijin/Anime4K-WebExtension), Copyright (c) 2025 沉默の金.

Each project is distributed under the MIT License:

> Permission is hereby granted, free of charge, to any person obtaining a copy
> of this software and associated documentation files (the "Software"), to deal
> in the Software without restriction, including without limitation the rights
> to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
> copies of the Software, and to permit persons to whom the Software is
> furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all
> copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
> IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
> FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
> AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
> LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
> OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
> SOFTWARE.

The generated WGSL kernels in `src/shared/generated-kernels.ts` retain the
Anime4K model descriptions and weights and are covered by the Anime4K notice
above. Magpie code and
binaries are not included.

## Lucide theme icons

The settings header uses the Sun and Moon icons from
[Lucide Static](https://lucide.dev/), version 1.24.0.

ISC License

Copyright (c) 2026 Lucide Icons and Contributors

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY
SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION
OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN
CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

The Moon icon is derived from the Feather project and is additionally covered
by the MIT License:

Copyright (c) 2013-present Cole Bemis

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## M PLUS fonts

The website uses M PLUS Rounded 1c and M PLUS 2 from the
[M+ FONTS Project](https://github.com/coz-m/MPLUS_FONTS), licensed under the
SIL Open Font License, Version 1.1. The license text ships with the fonts in
`website/public/vendor/mplus/OFL.txt`. The extension popup uses M PLUS Rounded 1c
from `src/ui/fonts/` and ships the same license text as `fonts/OFL.txt`.

## Marya Morevna Demo footage

The comparison images in `public/preview/` and the comparison images, the
comparison video and the link preview image in `website/public/assets/` are
derived from "The Beautiful Queen Marya Morevna:
Demo" by the [Morevna Project](https://morevnaproject.org/demo). The footage
without music is licensed under
[Creative Commons Attribution 3.0](https://creativecommons.org/licenses/by/3.0/),
as [stated by the authors](https://morevnaproject.org/2013/07/16/license-issues-of-morevna-project-demo/).
Changes: cropped, scaled down to 480 by 212 pixels and upscaled four times with
RealESR-AnimeVideo-v3. No audio is included.

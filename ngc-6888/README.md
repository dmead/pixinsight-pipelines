# NGC 6888 (Crescent Nebula) — Hα / O3 + luminance pipeline

`ngc6888_pipeline.js` is the Bubble pipeline (`../bubble-nebula/bubble_pipeline.js`) adapted to the Crescent
data, as one PixInsight JavaScript file. Copy `ngc6888_pipeline.local.example.json` to `ngc6888_pipeline.local.json`
and set your folders, the master flats of each night and the stack input folders in it, then run it the same way:

```powershell
PixInsight.exe -n=3 --automation-mode --no-startup-scripts --force-exit -r="<path>/ngc6888_pipeline.js"
```

The work folder needs about 200 GB free: the stack of ~2,500 subs writes that much in intermediates.

## The data

| | Subs | Time | Notes |
|---|---|---|---|
| Hα | 33 × 300 s + 21 × 600 s | 6 h 15 min | 2025-04-28 … 2026-05-09, gain 0, mostly cooled; the cull keeps 49 (5 h 30 min) |
| O3 | 4 × 600 s | 40 min | 2025-06-02, uncooled (+14 °C) |
| S2 | 1 × 600 s | 10 min | not used (a stack needs 3 frames) |
| L3 (luminance) | 1,609 × 60 s | 26 h 49 min | 2024, calibrated by WBPP |
| R / G / B | 349 / 276 / 216 × 60 s | | 2024, for star colour and plate solving |

The 2024 filter wheel misbehaved and the filter names were corrected by hand in the FITS headers, so the file
names (and some folder contents) are wrong: the pipeline takes the filter from the `FILTER` keyword.

## Differences from the Bubble pipeline

- `calibrate`: one master-flat folder per night; gain-0 bias.
- `stack`: several source folders; filter from the header; WBPP-trimmed frames (3008 × 3010) copied as they are;
  `cropped_` prefixes dropped; captures that sit in two folders used once; files named `_shit_` skipped.
  Groups under 15 frames use Winsorized sigma clipping (percentile clipping left zero holes on 4-frame groups).
- Registration reference: the best Hα sub of April 2025 (`refGroup` / `refNight`). The previous pick, from
  2025-10-16, was shot rotated about 40° from every other session. Drizzling all stacks onto it left an
  octagonal common area and a 4276 × 4130 crop. On the April frame the crop is 5862 × 5798 of 6016 × 6022.
- Focus varies by month (median FWHM 3.1–4.9″, only 6 subs worse than 6″). No sub is dropped for being soft:
  integration weights by PSF signal, and BlurXTerminator sharpens the stacks harder (non-stellar Hα 0.8,
  luminance 0.75; O3 stays at 0.4 because it is too noisy).
- `process`: the narrowband stretch is linked from `stretchRef`; the broadband luminance (`Lum`) is processed like
  a narrowband channel but stretched on its own.
  Trimmed frames are written with explicit XISF hints (`writeXisf`): `ImageWindow.saveAs` once picked up garbage
  XISF options (zstd level 45, checksum 0xffffffff), failed, and held the run on a modal dialog for 25 minutes.
- `crop`: each drizzle weight map is blurred (σ 4 px) before the threshold. The 4-frame O3 drizzle has low-weight
  speckle (1.5 % of pixels under 0.6× median) all over the field, so no edge row ever reached 99.9 % cover and
  the loop never ended; it now stops with an error if the rectangle collapses.
- `colour`: without S2 the mix runs with S = Hα: R = H, G = 0.4 H + 0.6 O, B = O (HOO). O3 is scaled to 0.55× the
  Hα bright-gas level (`kO`): at 1.0 the 40 minutes of uncooled O3 turned the shell blue and washed the sky.
  The lightness detail comes from `CONFIG.colour.detail`: the broadband luminance (0.35) and O3 at 0.2 — O3's
  dark-sky noise is 7× the luminance's, and above the threshold it adds the west ridge but also star-remnant dots.
- `detail` (new): what each detail line adds to the Hα lightness — overlay, Hα-only vs superluminance at 100 %,
  and an 8-panel step sheet per line — in `<work>/proc/colour/detail`.

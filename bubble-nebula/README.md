# Bubble Nebula (NGC 7635) — SHO pipeline

`bubble_pipeline.js` is the whole pipeline behind the Bubble Nebula SHO releases (v3, 2026-11-24: 50 h 35 min of
Hα / O3 / S2 plus RGB for star colour), as one PixInsight JavaScript (PJSR) file. It replaces a dozen earlier
per-run scripts, which used two script engines, patched copies of ImageSolver and AnnotateImage, and a separate SPCC
curve file.

Every pixel-changing step is a PixInsight process, a blur, or one PixelMath expression applied the same way to every
pixel: no local edits, no masks drawn by hand, no Python.

## Workflow

The pipeline is ten stages, run in order. The first chart shows them all; the next three open up `stack`, `process`
and `colour`, where the narrowband and RGB data take separate paths and meet again in the colour image. Blue boxes
are stages, brown ones are data.

### Stages

```mermaid
flowchart TD
    raw[("Raw subs<br/>one folder per night")]
    cal["<b>calibrate</b><br/>bias + flat, no darks"]
    blink["<b>blink</b><br/>grade the new subs"]
    filing["<b>file</b><br/>keep or reject each sub"]
    stk["<b>stack</b><br/>align, normalise, integrate, drizzle"]
    cropst["<b>crop</b><br/>common well-covered area"]
    proc["<b>process</b><br/>clean, sharpen, stretch, remove stars"]
    col["<b>colour</b><br/>lightness + SHO colour + RGB stars"]
    fin["<b>finish</b><br/>review copies"]
    rel["<b>release</b><br/>XISF, annotated render, crops"]
    raw --> cal --> blink --> filing --> stk --> cropst --> proc --> col --> fin --> rel

    classDef stage fill:#1f3a5f,stroke:#7fb3ff,color:#ffffff
    classDef data fill:#3b2f1a,stroke:#ffb347,color:#ffffff
    class cal,blink,filing,stk,cropst,proc,col,fin,rel stage
    class raw data
```

### stack — per filter: Hα, O3, S2, R, G, B

```mermaid
flowchart TD
    subgraph REG["register"]
        direction LR
        trim["overscan trim"] --> cull["measure + cull<br/>SubframeSelector"] --> align["StarAlignment<br/>with drizzle data"]
    end
    subgraph INT["integrate"]
        direction LR
        lnorm["LocalNormalization<br/>best 12 as reference"] --> integ["ImageIntegration<br/>PSF signal weights"] --> driz["DrizzleIntegration 2×"]
    end
    subs[/"calibrated subs"/] --> REG --> INT --> masters[/"drizzled masters"/]

    classDef data fill:#3b2f1a,stroke:#ffb347,color:#ffffff
    class subs,masters data
```

### process

```mermaid
flowchart TD
    cropped[/"drizzled masters, cropped"/]
    subgraph NB["narrowband: Hα, O3, S2"]
        direction TB
        nblin["ABE · BlurXTerminator<br/>NoiseXTerminator"] --> nbstr["linked stretch from O3<br/>an Hα copy, stretched alone,<br/>becomes the lightness"] --> nbsxt["StarXTerminator"]
    end
    subgraph RGB["broadband: R, G, B"]
        direction TB
        rgblin["ABE · combine RGB<br/>BlurXTerminator on stars"] --> solve["plate solve<br/>ImageSolver + Gaia DR3"] --> spcc["SPCC colour calibration"] --> stars["stretch · StarXTerminator"]
    end
    cropped --> NB
    cropped --> RGB
    NB --> nbout[/"linear Hα, O3, S2<br/>stretched starless Hα, O3, S2<br/>Hα lightness"/]
    RGB --> rgbout[/"RGB star layer<br/>plate solution"/]

    classDef data fill:#3b2f1a,stroke:#ffb347,color:#ffffff
    class cropped,nbout,rgbout data
```

### colour

```mermaid
flowchart TD
    in1[/"stretched starless Hα, O3, S2<br/>Hα lightness"/] --> sup["superluminance<br/>Hα + O3 ×0.4 + S2 ×0.25 detail (1.5–25 px)<br/>soft-thresholded, tone-matched"]
    in2[/"linear Hα, O3, S2<br/>stars removed"/] --> cmap["SHO colour map, quarter resolution<br/>R ≈ S · G ≈ H · B ≈ O<br/>purple desaturated, blue → azure"]
    sup --> lrgb["LRGBCombination<br/>lightness + colour"]
    cmap --> lrgb
    lrgb --> scr["screen the RGB stars on"]
    in3[/"RGB star layer"/] --> scr
    scr --> out[/"colour image<br/>→ finish, release"/]

    classDef data fill:#3b2f1a,stroke:#ffb347,color:#ffffff
    class in1,in2,in3,out data
```

## Run it

```powershell
PixInsight.exe -n=3 --automation-mode --no-startup-scripts --force-exit -r="<path>/bubble_pipeline.js"
```

- First copy `bubble_pipeline.local.example.json` to `bubble_pipeline.local.json` next to the script and set your
  data, calibration, Gaia and output folders in it. The script merges it over `CONFIG` at start-up and stops if a
  `<placeholder>` is still unset; the file is git-ignored, so your folders stay on your machine.
- The stages run are `CONFIG.run`, unless the script gets arguments: `-r="<path>/bubble_pipeline.js,crop,colour"`.
- Each stage skips work whose outputs already exist, so a stage can be re-run after deleting its outputs.
- Progress and errors go to `<work>/pipeline.log`.
- Use instance slot 3 or 4. Their settings have a swap folder and the ImageSolver catalogue settings; a fresh slot
  stops on the "Risky Temporary Folders" dialog and exits silently. If another headless run holds the slot,
  PixInsight shows "The requested application instance # ..." and nothing runs.

## Stages

| Stage | Does | Writes |
|---|---|---|
| `calibrate` | New nights (`CONFIG.calibrate.nights`): master bias + master flat, no darks, cosmetic high σ 10, f32, auto pedestal | `<nightsDir>/<night>/*_c.xisf` |
| `blink` | SubframeSelector metrics of the new subs against the last stack's medians, contact sheet with flags (trailed / soft / few stars / noisy). Read-only | `<nightsDir>/blink-<night>/blink.csv`, `blink.jpg` |
| `file` | Kept subs → `all-calibrated-lights`; the verdicts in `CONFIG.file.rejects` → `all-rejected-lights` | |
| `stack` | Overscan trim → measure + cull → StarAlignment (drizzle data) → LN references (best 12) → LocalNormalization 1024 → ImageIntegration (LN, PSF signal weight; ESD / Winsorized / percentile by frame count) → DrizzleIntegration 2× | `<work>/stack/masters` |
| `crop` | Common area where every narrowband drizzle weight ≥ 0.6× its median (RGB 0.3×), 24 px margin | `<work>/proc/crop.json` |
| `process` | Narrowband: crop, ABE 1, BlurXTerminator, NoiseXTerminator, linked stretch from O3, StarXTerminator. RGB: crop, ABE 2, BlurXTerminator (stars), plate solve (ImageSolver library, local Gaia DR3), SPCC broadband, star layer | `<work>/proc/linear`, `stretched` |
| `colour` | Superluminance: Hα + O3 / S2 1.5–25 px detail, soft-thresholded at 2× dark-sky noise, tone-matched. Colour map: R = 0.9 S + 0.1 H, G = H + 0.12 S, B = 0.95 O + 0.05 S at quarter resolution, purple desaturated, hue curve, chroma faded into the sky. LRGBCombination, SPCC stars screened on | `<work>/proc/colour` |
| `finish` | Plate solution attached, 2048 px PNG + JPG, 100 % crops (review copies) | `<work>/proc/final` |
| `release` | Plate-solved full + starless XISF, annotated render (grid, named stars, circles, labels), social 2048, plain / labelled / starless crops | `<releaseDir>/<name>` |

## Requirements

- PixInsight 1.9.x. The script includes the ImageSolver and AnnotateImage scripts that ship with PixInsight
  (`src/scripts/` in the install folder) as libraries; the `#include` lines assume the default install location.
- RC-Astro BlurXTerminator, NoiseXTerminator, StarXTerminator.
- Local Gaia DR3 and DR3/SP databases, master bias and master flats: paths in `bubble_pipeline.local.json`.

## Editing notes

- The file uses the V8 engine (`#engine v8`): process constants are class-level (`PixelMath.RGB`, not
  `PixelMath.prototype.RGB`), and table parameters need every column (SubframeSelector rows are
  `[enabled, path, "", ""]`).
- PixInsight's preprocessor reads a slash-star inside a `//` comment as the start of a block comment, and the
  file then fails to compile with no message in automation mode.
- In library mode ImageSolver needs `SETTINGS_MODULE` defined by the including script.
- PixelMath misreads `x - -0.5`: negative constants go in parentheses.
- Never `tail -f` a log the script is writing: the open handle makes the write fail and kills the run.

## v4 (2026-11-27)

Same stacks as v3 (2026-11-23), re-processed from `crop` on:

- BlurXTerminator non-stellar Ha 0.8 / S2 0.6 / O3 0.5 (v3: 0.7 / 0.5 / 0.4).
- BlurXTerminator on the star layer now runs on the combined linear RGB, not on R, G and B one by one. Per channel it
  could not match the channels' star profiles, and the triplet's soft red left warm halos round bright stars: on the
  Bubble's blue gas the halo of BD+60 2522 showed as a purple glow (halo red excess 0.033 -> 0.012 at 12-16 px).
  The pale blue that remains round that star is real O3: StarXTerminator leaves 0.0 % of the O3 flux under the nine
  other brightest stars but 2.8 % there, with Ha slightly below its surroundings (the hot star's high-ionisation zone).
- The hue curve now leans blue toward azure (pure blue 0.667 -> 0.625, was 0.645): next to the cyan-blue gas the pale
  O3 round BD+60 2522 still read lavender. It moves 0.3 % of the Bubble crop's pixels by more than 6 / 255 (max 22),
  and the blue-violet Lobster Claw gas most (max 32).
